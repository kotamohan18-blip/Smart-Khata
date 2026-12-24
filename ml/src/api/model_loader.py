"""Reusable, read-only model loader for the selected Smart Khata ML artifact.

Guarantees:
- Never retrains the model on startup.
- Never silently falls back to another model if the selected artifact is missing.
- Never hardcodes machine-specific paths; defaults resolve relative to `ml/`.
- Validates metadata JSON, exact `FEATURE_COLUMNS` order, fitted sklearn Pipeline
  structure (`SimpleImputer` -> `StandardScaler` -> `LogisticRegression`), and
  compatibility before returning the loaded bundle.

Trust boundary note:
  `joblib.load()` relies on Python pickle deserialization, which is unsafe for
  untrusted files. Only load artifacts from trusted, write-protected storage.
  Optionally set `ML_EXPECTED_ARTIFACT_SHA256` to enforce exact SHA-256
  verification BEFORE `joblib.load()` is ever called.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
from typing import Any

import joblib
from sklearn.exceptions import NotFittedError
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.utils.validation import check_is_fitted

from ..features import FEATURE_COLUMNS

ML_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_ARTIFACTS_DIR = ML_ROOT / "artifacts"
DEFAULT_METADATA_PATH = DEFAULT_ARTIFACTS_DIR / "metadata.json"
EXPECTED_SELECTED_MODEL = "logistic_regression"

ENV_METADATA_PATH = "ML_METADATA_PATH"
ENV_MODEL_ARTIFACT_PATH = "ML_MODEL_ARTIFACT_PATH"
ENV_EXPECTED_ARTIFACT_SHA256 = "ML_EXPECTED_ARTIFACT_SHA256"


class ModelLoadError(RuntimeError):
    """Raised when model metadata or artifact is missing, invalid, or incompatible."""


@dataclass(frozen=True)
class LoadedModelBundle:
    pipeline: Pipeline
    model_name: str
    model_version: str
    phase: str
    is_synthetic_model: bool
    feature_columns: tuple[str, ...]
    selected_threshold: float


def _sha256_hex(file_path: Path) -> str:
    digest = hashlib.sha256()
    with file_path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _verify_expected_sha256(artifact_path: Path) -> str:
    actual_sha256 = _sha256_hex(artifact_path)
    expected = os.environ.get(ENV_EXPECTED_ARTIFACT_SHA256, "").strip().lower()
    if expected:
        if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected):
            raise ModelLoadError(
                "Configured ML_EXPECTED_ARTIFACT_SHA256 must be a 64-character hex digest."
            )
        if actual_sha256 != expected:
            raise ModelLoadError(
                "Model artifact integrity check failed (SHA-256 mismatch)."
            )
    return actual_sha256[:12]


def resolve_config_paths(
    *,
    metadata_path: str | Path | None = None,
    artifact_path: str | Path | None = None,
) -> tuple[Path, Path | None]:
    """Resolve metadata and optional explicit artifact paths safely without hardcoded OS paths."""
    env_meta = os.environ.get(ENV_METADATA_PATH, "").strip()
    env_art = os.environ.get(ENV_MODEL_ARTIFACT_PATH, "").strip()

    resolved_meta = (
        Path(metadata_path).expanduser()
        if metadata_path is not None
        else Path(env_meta).expanduser()
        if env_meta
        else DEFAULT_METADATA_PATH
    )
    resolved_art = (
        Path(artifact_path).expanduser()
        if artifact_path is not None
        else Path(env_art).expanduser()
        if env_art
        else None
    )
    return resolved_meta, resolved_art


def _load_and_validate_metadata(metadata_path: Path) -> dict[str, Any]:
    if not metadata_path.is_file():
        raise ModelLoadError("Model metadata file is missing.")

    try:
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ModelLoadError("Model metadata file is unreadable or invalid JSON.") from exc

    if not isinstance(metadata, dict):
        raise ModelLoadError("Model metadata must be a JSON object.")

    selected_model = metadata.get("selected_model")
    if selected_model != EXPECTED_SELECTED_MODEL:
        raise ModelLoadError(
            f"Incompatible selected_model in metadata (expected '{EXPECTED_SELECTED_MODEL}')."
        )

    feature_columns = metadata.get("feature_columns")
    if not isinstance(feature_columns, list) or tuple(feature_columns) != tuple(
        FEATURE_COLUMNS
    ):
        raise ModelLoadError(
            "Model metadata feature_columns do not match the expected feature contract."
        )

    is_synthetic = metadata.get("synthetic_experiment_only")
    if not isinstance(is_synthetic, bool):
        raise ModelLoadError(
            "Model metadata must declare boolean 'synthetic_experiment_only'."
        )

    phase = metadata.get("phase")
    if not isinstance(phase, str) or not phase.strip():
        raise ModelLoadError("Model metadata is missing a valid 'phase' field.")

    threshold = metadata.get("selected_threshold_validation")
    if (
        isinstance(threshold, bool)
        or not isinstance(threshold, (int, float))
        or not (0.0 < float(threshold) < 1.0)
    ):
        raise ModelLoadError(
            "Model metadata 'selected_threshold_validation' must be a float in (0, 1)."
        )

    return metadata


def _resolve_artifact_file(
    metadata: dict[str, Any],
    metadata_path: Path,
    explicit_artifact_path: Path | None,
) -> Path:
    if explicit_artifact_path is not None:
        return explicit_artifact_path

    artifacts_map = metadata.get("artifacts")
    if not isinstance(artifacts_map, dict):
        raise ModelLoadError("Model metadata is missing a valid 'artifacts' mapping.")

    recorded_entry = artifacts_map.get(EXPECTED_SELECTED_MODEL)
    if not isinstance(recorded_entry, str) or not recorded_entry.strip():
        raise ModelLoadError(
            f"Model metadata does not specify an artifact for '{EXPECTED_SELECTED_MODEL}'."
        )

    # Resolve portably via basename inside metadata_path.parent so cross-platform
    # metadata generated on another OS never breaks loading (no fallback to other models).
    basename = Path(recorded_entry.replace("\\", "/")).name
    if not basename or basename in {".", ".."}:
        raise ModelLoadError("Invalid artifact filename in metadata.")

    candidate = metadata_path.parent / basename
    try:
        resolved_candidate = candidate.resolve()
        resolved_parent = metadata_path.resolve().parent
    except OSError as exc:
        raise ModelLoadError("Invalid artifact path resolution.") from exc

    if resolved_candidate.parent != resolved_parent:
        raise ModelLoadError("Artifact path escapes the configured artifacts directory.")

    return candidate


def _validate_loaded_pipeline(artifact: object) -> Pipeline:
    if not isinstance(artifact, Pipeline):
        raise ModelLoadError("Loaded artifact is not a scikit-learn Pipeline.")

    for step_name, expected_cls in (
        ("imputer", SimpleImputer),
        ("scaler", StandardScaler),
        ("model", LogisticRegression),
    ):
        step = artifact.named_steps.get(step_name)
        if not isinstance(step, expected_cls):
            raise ModelLoadError(
                f"Loaded Pipeline is missing expected '{step_name}' step "
                f"({expected_cls.__name__})."
            )
        try:
            check_is_fitted(step)
        except NotFittedError as exc:
            raise ModelLoadError(
                f"Loaded Pipeline step '{step_name}' is not fitted."
            ) from exc

    imputer: SimpleImputer = artifact.named_steps["imputer"]
    expected_count = len(FEATURE_COLUMNS)
    if getattr(imputer, "n_features_in_", None) != expected_count:
        raise ModelLoadError(
            "Loaded Pipeline feature count does not match the expected feature contract."
        )

    feature_names_in = getattr(imputer, "feature_names_in_", None)
    if feature_names_in is not None and tuple(feature_names_in.tolist()) != tuple(
        FEATURE_COLUMNS
    ):
        raise ModelLoadError(
            "Loaded Pipeline feature names/order do not match the expected feature contract."
        )

    return artifact


def load_selected_model(
    *,
    metadata_path: str | Path | None = None,
    artifact_path: str | Path | None = None,
) -> LoadedModelBundle:
    """Load and validate the saved Logistic Regression artifact without retraining."""
    resolved_meta, explicit_art = resolve_config_paths(
        metadata_path=metadata_path, artifact_path=artifact_path
    )
    metadata = _load_and_validate_metadata(resolved_meta)
    resolved_art = _resolve_artifact_file(metadata, resolved_meta, explicit_art)

    if not resolved_art.is_file():
        raise ModelLoadError("Selected model artifact file is missing.")

    # Verify optional SHA-256 integrity BEFORE unsafe pickle/joblib deserialization.
    sha_prefix = _verify_expected_sha256(resolved_art)

    try:
        loaded = joblib.load(resolved_art)
    except Exception as exc:
        raise ModelLoadError("Failed to deserialize the model artifact.") from exc

    pipeline = _validate_loaded_pipeline(loaded)
    phase = metadata["phase"].strip()
    version_id = f"phase-{phase}-{sha_prefix}"

    return LoadedModelBundle(
        pipeline=pipeline,
        model_name=EXPECTED_SELECTED_MODEL,
        model_version=version_id,
        phase=phase,
        is_synthetic_model=bool(metadata["synthetic_experiment_only"]),
        feature_columns=tuple(FEATURE_COLUMNS),
        selected_threshold=float(metadata["selected_threshold_validation"]),
    )
