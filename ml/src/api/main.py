"""Standalone hardened FastAPI inference service for Smart Khata (Phase 6C.1–6D.2).

Run locally from `ml/` (bind to loopback/private network only; disable reload
outside local development):
    $env:ML_INTERNAL_API_KEY = "replace-with-strong-random-secret"
    uvicorn src.api.main:app --host 127.0.0.1 --port 8000

Endpoints:
    GET  /health   — operational health & synthetic model readiness (no auth; no paths/secrets).
    POST /predict  — protected by `X-Internal-ML-Key` shared-secret auth (constant-time).

Hardening & safety:
- Fail-closed internal service authentication via `ML_INTERNAL_API_KEY` and
  `X-Internal-ML-Key` header using `hmac.compare_digest`.
- Request body size limit via streaming ASGI middleware (`ML_MAX_REQUEST_BODY_BYTES`,
  default 16 KiB) returning HTTP 413 for oversized payloads.
- Sanitized 400/422 validation errors that never echo raw input values.
- Safe 401/403/500/503 responses with zero stack traces, paths, secrets, or exceptions.
- No permissive CORS enabled (intended as an internal backend service).
- No request-body, feature-value, secret, header, or stack-trace logging.
- No MongoDB access, prediction persistence, or Express integration.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import hmac
import logging
import math
import os
from pathlib import Path
from typing import AsyncIterator

from fastapi import Depends, FastAPI, HTTPException, Request, Security, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.security import APIKeyHeader
import numpy as np
import pandas as pd

from .model_loader import LoadedModelBundle, ModelLoadError, load_selected_model
from .schemas import (
    HealthResponse,
    PredictionRequest,
    PredictionResponse,
    SYNTHETIC_ADVISORY_WARNING,
    classify_risk_category,
)

logger = logging.getLogger(__name__)

DEFAULT_MAX_REQUEST_BODY_BYTES = 16 * 1024  # 16 KiB
ENV_MAX_REQUEST_BODY_BYTES = "ML_MAX_REQUEST_BODY_BYTES"
ENV_INTERNAL_API_KEY = "ML_INTERNAL_API_KEY"
INTERNAL_API_KEY_HEADER = "X-Internal-ML-Key"

_api_key_scheme = APIKeyHeader(name=INTERNAL_API_KEY_HEADER, auto_error=False)

SYNTHETIC_NOTICE = (
    "Synthetic demonstration model only — trained exclusively on artificially "
    "generated data and not validated for real-world repayment prediction."
)


class _BodyTooLargeError(Exception):
    """Internal control-flow exception raised when streamed request body exceeds limit."""


def _resolve_max_request_body_bytes(override: int | None = None) -> int:
    if override is not None:
        if isinstance(override, bool) or not isinstance(override, int) or override <= 0:
            raise ValueError("max_request_body_bytes must be a positive integer.")
        return override

    raw = os.environ.get(ENV_MAX_REQUEST_BODY_BYTES, "").strip()
    if not raw:
        return DEFAULT_MAX_REQUEST_BODY_BYTES
    try:
        parsed = int(raw)
    except ValueError as exc:
        raise ValueError(
            f"{ENV_MAX_REQUEST_BODY_BYTES} must be a positive integer."
        ) from exc
    if parsed <= 0:
        raise ValueError(f"{ENV_MAX_REQUEST_BODY_BYTES} must be a positive integer.")
    return parsed


def _resolve_internal_api_key(override: str | None = None) -> str | None:
    """Resolve internal API key from override or env without hardcoded fallback."""
    raw = os.environ.get(ENV_INTERNAL_API_KEY, "") if override is None else override
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    return cleaned if cleaned else None


def _is_malformed_header_value(value: str) -> bool:
    if not value or value != value.strip():
        return True
    # Reject ASCII control characters and internal whitespace
    return any(ord(ch) < 33 or ord(ch) == 127 for ch in value)


def verify_internal_api_key(
    request: Request,
    _header_doc: str | None = Security(_api_key_scheme),
) -> None:
    """Fail-closed constant-time shared-secret guard for internal ML endpoints."""
    expected_key: str | None = getattr(request.app.state, "internal_api_key", None)
    if not expected_key:
        logger.error(
            "Prediction request rejected: internal authentication is not configured."
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Prediction service authentication is not configured.",
        )

    header_values = request.headers.getlist(INTERNAL_API_KEY_HEADER)
    if len(header_values) != 1:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        )

    provided_key = header_values[0]
    if _is_malformed_header_value(provided_key):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        )

    try:
        provided_bytes = provided_key.encode("utf-8")
        expected_bytes = expected_key.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        ) from exc

    if not hmac.compare_digest(provided_bytes, expected_bytes):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid authentication credentials.",
        )


class RequestBodySizeLimitMiddleware:
    """ASGI middleware enforcing maximum request body size without buffering large payloads."""

    def __init__(self, app, max_body_bytes: int):
        self.app = app
        self.max_body_bytes = max_body_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {
            k.decode("latin-1").lower(): v.decode("latin-1")
            for k, v in scope.get("headers", [])
        }
        content_length_raw = headers.get("content-length")
        if content_length_raw is not None:
            try:
                content_length = int(content_length_raw.strip())
            except ValueError:
                response = JSONResponse(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    content={"detail": "Invalid Content-Length header."},
                )
                await response(scope, receive, send)
                return

            if content_length < 0:
                response = JSONResponse(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    content={"detail": "Invalid Content-Length header."},
                )
                await response(scope, receive, send)
                return

            if content_length > self.max_body_bytes:
                response = JSONResponse(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    content={"detail": "Request body exceeds maximum allowed size."},
                )
                await response(scope, receive, send)
                return

        bytes_seen = 0

        async def limited_receive():
            nonlocal bytes_seen
            message = await receive()
            if message.get("type") == "http.request":
                chunk = message.get("body", b"") or b""
                bytes_seen += len(chunk)
                if bytes_seen > self.max_body_bytes:
                    raise _BodyTooLargeError()
            return message

        try:
            await self.app(scope, limited_receive, send)
        except _BodyTooLargeError:
            response = JSONResponse(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                content={"detail": "Request body exceeds maximum allowed size."},
            )
            await response(scope, receive, send)


def _extract_positive_class_probability(
    bundle: LoadedModelBundle, features_df: pd.DataFrame
) -> float:
    """Predict probability of class `1` (late repayment), checking `classes_` order."""
    estimator = bundle.pipeline.named_steps["model"]
    classes = list(getattr(estimator, "classes_", []))
    if 1 not in classes:
        raise RuntimeError("Loaded classifier does not define positive class 1.")

    pos_index = classes.index(1)
    probabilities = bundle.pipeline.predict_proba(features_df)
    prob = float(probabilities[0, pos_index])
    if not math.isfinite(prob) or not (0.0 <= prob <= 1.0):
        raise RuntimeError("Model returned an invalid probability value.")
    return prob


def _request_to_dataframe(
    payload: PredictionRequest, feature_columns: tuple[str, ...]
) -> pd.DataFrame:
    """Convert validated request into a 1-row DataFrame in canonical column order."""
    ordered = payload.to_ordered_feature_dict()
    row = {
        col: (np.nan if ordered[col] is None else float(ordered[col]))
        for col in feature_columns
    }
    return pd.DataFrame([row], columns=list(feature_columns))


def _sanitize_validation_errors(errors: list[dict]) -> tuple[bool, list[dict]]:
    """Strip raw `input` and `ctx` from Pydantic errors to avoid echoing PII/values."""
    is_json_error = False
    sanitized: list[dict] = []
    for err in errors:
        err_type = str(err.get("type", "validation_error"))
        if err_type == "json_invalid":
            is_json_error = True
        sanitized.append(
            {
                "loc": [str(part) for part in err.get("loc", ())],
                "msg": str(err.get("msg", "Invalid value.")),
                "type": err_type,
            }
        )
    return is_json_error, sanitized


def create_app(
    *,
    metadata_path: str | Path | None = None,
    artifact_path: str | Path | None = None,
    max_request_body_bytes: int | None = None,
    internal_api_key: str | None = None,
) -> FastAPI:
    """Create the hardened FastAPI app loading model and auth configuration via lifespan."""
    body_limit = _resolve_max_request_body_bytes(max_request_body_bytes)
    configured_api_key = _resolve_internal_api_key(internal_api_key)

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        application.state.internal_api_key = configured_api_key
        if configured_api_key is None:
            logger.warning(
                "ML_INTERNAL_API_KEY is not configured; POST /predict will fail closed (503)."
            )
        logger.info("Starting Smart Khata ML service (max_body_bytes=%d).", body_limit)
        try:
            bundle: LoadedModelBundle = load_selected_model(
                metadata_path=metadata_path,
                artifact_path=artifact_path,
            )
            application.state.model_bundle = bundle
            logger.info(
                "Loaded model '%s' (version=%s, synthetic=%s).",
                bundle.model_name,
                bundle.model_version,
                bundle.is_synthetic_model,
            )
        except ModelLoadError:
            application.state.model_bundle = None
            logger.error(
                "Failed to load selected ML model artifact; service will report unhealthy (503)."
            )
        yield
        application.state.model_bundle = None
        application.state.internal_api_key = None
        logger.info("Shutting down Smart Khata ML service.")

    application = FastAPI(
        title="Smart Khata ML Service",
        version="0.4.0",
        debug=False,
        description=(
            "Standalone FastAPI inference service for Smart Khata repayment intelligence.\n\n"
            "**Synthetic-only notice:** The loaded Logistic Regression artifact (`Phase 6B.6`) "
            "was trained exclusively on artificially generated synthetic data. It is **not** "
            "validated for real-world creditworthiness decisions.\n\n"
            "**Risk categories disclaimer:** `low` (`< 0.25`), `medium` (`0.25` to `< 0.40`), "
            "and `high` (`>= 0.40`) are advisory demonstration buckets aligned with the "
            "validation-selected threshold (`0.40`), **not** calibrated credit-risk tiers. "
            "Never automatically reject or restrict customers based on these scores.\n\n"
            "**Service authentication:** `POST /predict` requires the `X-Internal-ML-Key` "
            "shared secret matching `ML_INTERNAL_API_KEY` (fails closed with HTTP `503` if unset). "
            "Bind strictly to internal/local networking; no permissive CORS is enabled."
        ),
        lifespan=lifespan,
    )

    @application.exception_handler(RequestValidationError)
    async def handle_request_validation_error(
        _request: Request, exc: RequestValidationError
    ):
        is_json_error, sanitized = _sanitize_validation_errors(list(exc.errors()))
        if is_json_error:
            return JSONResponse(
                status_code=status.HTTP_400_BAD_REQUEST,
                content={"detail": "Malformed JSON request body."},
            )
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            content={"detail": sanitized},
        )

    @application.exception_handler(Exception)
    async def handle_unexpected_error(_request: Request, _exc: Exception):
        logger.error("Unhandled internal service error.")
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={"detail": "Internal server error."},
        )

    application.add_middleware(
        RequestBodySizeLimitMiddleware, max_body_bytes=body_limit
    )

    @application.get(
        "/health",
        response_model=HealthResponse,
        responses={
            status.HTTP_200_OK: {
                "description": "Service is healthy and synthetic model artifact is loaded."
            },
            status.HTTP_503_SERVICE_UNAVAILABLE: {
                "model": HealthResponse,
                "description": "Service is running, but selected model artifact failed to load.",
            },
        },
        tags=["health"],
    )
    async def health(request: Request):
        bundle: LoadedModelBundle | None = getattr(
            request.app.state, "model_bundle", None
        )
        if bundle is None:
            payload = HealthResponse(
                status="unhealthy",
                model_loaded=False,
                model_name=None,
                model_version=None,
                is_synthetic_model=True,
                synthetic_notice=SYNTHETIC_NOTICE,
                feature_count=None,
                selected_threshold=None,
            )
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content=payload.model_dump(),
            )

        return HealthResponse(
            status="ok",
            model_loaded=True,
            model_name=bundle.model_name,
            model_version=bundle.model_version,
            is_synthetic_model=bundle.is_synthetic_model,
            synthetic_notice=SYNTHETIC_NOTICE,
            feature_count=len(bundle.feature_columns),
            selected_threshold=bundle.selected_threshold,
        )

    @application.post(
        "/predict",
        response_model=PredictionResponse,
        dependencies=[Depends(verify_internal_api_key)],
        description=(
            "Compute an advisory late-repayment probability and demonstration risk bucket "
            "from the exact 10 anonymized numerical features. Requires `X-Internal-ML-Key`.\n\n"
            "**Invalid request examples (rejected with 400/401/403/413/422):**\n"
            "- Missing/malformed `X-Internal-ML-Key` (`401`) or wrong secret (`403`).\n"
            "- Missing any of the 10 required feature keys (`422`).\n"
            "- Sending PII (`customer_name`, `phone`, `email`), IDs (`customer_id`, `shop_id`, `debt_id`), "
            "or client overrides (`model_name`, `threshold`) (`422`).\n"
            "- Sending `NaN`/`Infinity`, strings instead of numbers, negative `debt_amount`, "
            "or mismatched balance/ratio (`422`).\n"
            "- Sending malformed JSON (`400`) or an oversized body (`413`)."
        ),
        responses={
            status.HTTP_200_OK: {
                "description": "Advisory synthetic prediction generated successfully."
            },
            status.HTTP_400_BAD_REQUEST: {
                "description": "Malformed JSON body or invalid Content-Length header."
            },
            status.HTTP_401_UNAUTHORIZED: {
                "description": "Missing or malformed X-Internal-ML-Key header."
            },
            status.HTTP_403_FORBIDDEN: {
                "description": "Invalid X-Internal-ML-Key credentials."
            },
            status.HTTP_413_CONTENT_TOO_LARGE: {
                "description": "Request body exceeds configured maximum size."
            },
            status.HTTP_422_UNPROCESSABLE_CONTENT: {
                "description": "Schema or domain validation failed (raw input values omitted)."
            },
            status.HTTP_500_INTERNAL_SERVER_ERROR: {
                "description": "Unexpected inference error (safe generic message)."
            },
            status.HTTP_503_SERVICE_UNAVAILABLE: {
                "description": "Model artifact is not loaded or internal auth key is unconfigured."
            },
        },
        tags=["inference"],
    )
    async def predict(payload: PredictionRequest, request: Request):
        bundle: LoadedModelBundle | None = getattr(
            request.app.state, "model_bundle", None
        )
        if bundle is None:
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={
                    "detail": "Prediction service unavailable: model is not loaded."
                },
            )

        try:
            features_df = _request_to_dataframe(payload, bundle.feature_columns)
            probability = _extract_positive_class_probability(bundle, features_df)
            threshold = bundle.selected_threshold
            label = 1 if probability >= threshold else 0
            risk_category = classify_risk_category(probability, threshold=threshold)

            return PredictionResponse(
                prediction_probability=probability,
                prediction_label=label,
                risk_category=risk_category,
                model_name=bundle.model_name,
                model_version=bundle.model_version,
                selected_threshold=threshold,
                is_synthetic_model=True,
                warning=SYNTHETIC_ADVISORY_WARNING,
            )
        except Exception:
            logger.error("Unexpected inference error while scoring a request.")
            return JSONResponse(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                content={"detail": "Unable to generate prediction at this time."},
            )

    return application


app = create_app()
