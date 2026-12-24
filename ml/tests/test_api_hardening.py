"""Tests for Phase 6C.4 FastAPI security, reliability, and operational hardening."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import logging
from pathlib import Path
import shutil

from fastapi.testclient import TestClient
import joblib
import pytest

from src.api.main import INTERNAL_API_KEY_HEADER, create_app

TEST_INTERNAL_KEY = "test-internal-ml-key-for-hardening-tests"
AUTH_HEADERS = {INTERNAL_API_KEY_HEADER: TEST_INTERNAL_KEY}
from src.api.model_loader import (
    DEFAULT_ARTIFACTS_DIR,
    DEFAULT_METADATA_PATH,
    ModelLoadError,
    load_selected_model,
)


def _valid_payload(**overrides) -> dict:
    payload: dict = {
        "debt_amount": 2500.0,
        "repayment_term_days": 20.0,
        "payment_count_at_cutoff": 1,
        "amount_paid_at_cutoff": 500.0,
        "outstanding_balance_at_cutoff": 2000.0,
        "repayment_ratio_at_cutoff": 0.2,
        "days_until_due": 10.0,
        "previous_settled_debt_count": 3,
        "previous_late_repayment_rate": 0.666667,
        "previous_on_time_repayment_rate": 0.333333,
    }
    payload.update(overrides)
    return payload


def test_oversized_request_body_rejected_with_413() -> None:
    app = create_app(max_request_body_bytes=1024, internal_api_key=TEST_INTERNAL_KEY)
    huge_payload = json.dumps(_valid_payload() | {"padding": "x" * 2048})
    with TestClient(app) as client:
        res = client.post(
            "/predict",
            content=huge_payload,
            headers={"Content-Type": "application/json", **AUTH_HEADERS},
        )
    assert res.status_code == 413
    assert "exceeds maximum allowed size" in res.json()["detail"].lower()


def test_invalid_content_length_header_rejected_with_400() -> None:
    app = create_app(max_request_body_bytes=1024, internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        res = client.post(
            "/predict",
            content=json.dumps(_valid_payload()),
            headers={
                "Content-Type": "application/json",
                "Content-Length": "not-a-number",
                **AUTH_HEADERS,
            },
        )
    assert res.status_code == 400
    assert "content-length" in res.json()["detail"].lower()


def test_malformed_json_returns_safe_400_without_echoing_input() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    raw = '{"debt_amount": 100, "customer_name": "SecretPerson", broken}'
    with TestClient(app) as client:
        res = client.post(
            "/predict",
            content=raw,
            headers={"Content-Type": "application/json", **AUTH_HEADERS},
        )
    assert res.status_code == 400
    assert "SecretPerson" not in res.text
    assert "Traceback" not in res.text


def test_validation_error_422_strips_raw_pii_and_feature_inputs() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    payload = _valid_payload(
        customer_name="DoNotEchoMe",
        phone="9876543210",
    )
    with TestClient(app) as client:
        res = client.post("/predict", json=payload, headers=AUTH_HEADERS)

    assert res.status_code == 422
    assert "DoNotEchoMe" not in res.text
    assert "9876543210" not in res.text
    assert '"input"' not in res.text


def test_no_permissive_cors_headers_and_debug_disabled() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    assert app.debug is False
    with TestClient(app) as client:
        res = client.get("/health", headers={"Origin": "https://evil.example"})
    assert res.status_code == 200
    assert "access-control-allow-origin" not in {
        k.lower() for k in res.headers.keys()
    }


def test_startup_shutdown_logging_is_safe_and_omits_secrets_or_features(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with caplog.at_level(logging.INFO):
        with TestClient(app) as client:
            res = client.post("/predict", json=_valid_payload(debt_amount=7777.55, outstanding_balance_at_cutoff=7277.55, repayment_ratio_at_cutoff=round(500.0 / 7777.55, 6)), headers=AUTH_HEADERS)
            assert res.status_code == 200

    assert "Starting Smart Khata ML service" in caplog.text
    assert "Loaded model 'logistic_regression'" in caplog.text
    assert "Shutting down Smart Khata ML service" in caplog.text
    assert "7777.55" not in caplog.text
    assert "C:\\" not in caplog.text
    assert ".joblib" not in caplog.text


def test_concurrent_predict_requests_are_deterministic_and_stateless() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    payloads = [
        _valid_payload(
            debt_amount=float(1000 + i * 500),
            amount_paid_at_cutoff=0.0,
            outstanding_balance_at_cutoff=float(1000 + i * 500),
            payment_count_at_cutoff=0,
            repayment_ratio_at_cutoff=0.0,
        )
        for i in range(6)
    ]

    with TestClient(app) as client:
        expected = [client.post("/predict", json=p, headers=AUTH_HEADERS).json() for p in payloads]

        with ThreadPoolExecutor(max_workers=6) as pool:
            futures = [
                pool.submit(client.post, "/predict", json=payloads[i % len(payloads)], headers=AUTH_HEADERS)
                for i in range(18)
            ]
            results = [f.result() for f in futures]

    assert all(r.status_code == 200 for r in results)
    for i, r in enumerate(results):
        assert r.json() == expected[i % len(payloads)]


def test_openapi_documents_synthetic_notice_codes_and_examples() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        spec = client.get("/openapi.json").json()

    assert "synthetic" in spec["info"]["description"].lower()
    assert "not** calibrated" in spec["info"]["description"].lower() or "calibrated" in spec["info"]["description"].lower()

    predict_responses = spec["paths"]["/predict"]["post"]["responses"]
    for code in ("200", "400", "413", "422", "500", "503"):
        assert code in predict_responses

    req_schema = spec["components"]["schemas"]["PredictionRequest"]
    assert "examples" in req_schema and len(req_schema["examples"]) >= 2


def test_env_max_request_body_bytes_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ML_MAX_REQUEST_BODY_BYTES", "not-an-int")
    with pytest.raises(ValueError, match="ML_MAX_REQUEST_BODY_BYTES"):
        create_app()

    monkeypatch.setenv("ML_MAX_REQUEST_BODY_BYTES", "0")
    with pytest.raises(ValueError, match="ML_MAX_REQUEST_BODY_BYTES"):
        create_app()


def test_sha256_integrity_verification_blocks_tampered_artifact_before_joblib_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    artifact_src = DEFAULT_ARTIFACTS_DIR / "logistic_regression_synthetic_phase6b.joblib"
    artifact_dst = tmp_path / "logistic_regression_synthetic_phase6b.joblib"
    shutil.copy2(artifact_src, artifact_dst)

    meta = json.loads(DEFAULT_METADATA_PATH.read_text(encoding="utf-8"))
    meta["artifacts"] = {"logistic_regression": artifact_dst.name}
    meta_dst = tmp_path / "metadata.json"
    meta_dst.write_text(json.dumps(meta), encoding="utf-8")

    # Wrong SHA-256 must abort BEFORE joblib.load() is ever invoked
    def forbid_load(*_args, **_kwargs):
        raise AssertionError("joblib.load must NOT run on SHA-256 mismatch")

    monkeypatch.setattr(joblib, "load", forbid_load)
    monkeypatch.setenv("ML_EXPECTED_ARTIFACT_SHA256", "0" * 64)
    with pytest.raises(ModelLoadError, match="SHA-256 mismatch"):
        load_selected_model(metadata_path=meta_dst)

    # Matching SHA-256 succeeds normally once joblib.load is restored
    actual_sha = hashlib.sha256(artifact_dst.read_bytes()).hexdigest()
    monkeypatch.setenv("ML_EXPECTED_ARTIFACT_SHA256", actual_sha)
    monkeypatch.undo()
    monkeypatch.setenv("ML_EXPECTED_ARTIFACT_SHA256", actual_sha)
    bundle = load_selected_model(metadata_path=meta_dst)
    assert bundle.model_name == "logistic_regression"
