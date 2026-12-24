"""Tests for the Phase 6C.1 model loader (read-only loading, validation, no retraining)."""

from __future__ import annotations

import json
from pathlib import Path
import shutil

import joblib
import pytest
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline

from src.api.model_loader import (
    DEFAULT_ARTIFACTS_DIR,
    DEFAULT_METADATA_PATH,
    ModelLoadError,
    load_selected_model,
)
from src.features import FEATURE_COLUMNS


def _copy_valid_bundle(tmp_path: Path) -> tuple[Path, Path]:
    artifact_src = DEFAULT_ARTIFACTS_DIR / "logistic_regression_synthetic_phase6b.joblib"
    artifact_dst = tmp_path / "logistic_regression_synthetic_phase6b.joblib"
    shutil.copy2(artifact_src, artifact_dst)

    meta = json.loads(DEFAULT_METADATA_PATH.read_text(encoding="utf-8"))
    # Store portable basename only (no Windows path)
    meta["artifacts"] = {
        "logistic_regression": artifact_dst.name,
    }
    meta_dst = tmp_path / "metadata.json"
    meta_dst.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return meta_dst, artifact_dst


def test_loads_existing_selected_logistic_regression_artifact_without_retraining(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def forbid_fit(*_args, **_kwargs):
        raise AssertionError("Model loader must NEVER call fit() / retrain on startup")

    monkeypatch.setattr(Pipeline, "fit", forbid_fit)
    monkeypatch.setattr(LogisticRegression, "fit", forbid_fit)

    bundle = load_selected_model()

    assert bundle.model_name == "logistic_regression"
    assert bundle.is_synthetic_model is True
    assert bundle.feature_columns == tuple(FEATURE_COLUMNS)
    assert 0.0 < bundle.selected_threshold < 1.0
    assert bundle.model_version.startswith("phase-")
    assert isinstance(bundle.pipeline, Pipeline)
    assert set(("imputer", "scaler", "model")).issubset(bundle.pipeline.named_steps)


def test_missing_artifact_fails_clearly_without_falling_back(tmp_path: Path) -> None:
    meta = json.loads(DEFAULT_METADATA_PATH.read_text(encoding="utf-8"))
    # Include a valid random_forest artifact in the folder to verify loader does NOT fall back
    rf_src = DEFAULT_ARTIFACTS_DIR / "random_forest_synthetic_phase6b.joblib"
    shutil.copy2(rf_src, tmp_path / "random_forest_synthetic_phase6b.joblib")
    meta["artifacts"] = {
        "logistic_regression": "does_not_exist.joblib",
        "random_forest": "random_forest_synthetic_phase6b.joblib",
    }
    meta_path = tmp_path / "metadata.json"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")

    with pytest.raises(ModelLoadError, match="missing"):
        load_selected_model(metadata_path=meta_path)


def test_missing_or_corrupt_metadata_fails_clearly(tmp_path: Path) -> None:
    with pytest.raises(ModelLoadError, match="metadata file is missing"):
        load_selected_model(metadata_path=tmp_path / "missing_metadata.json")

    bad_json = tmp_path / "metadata.json"
    bad_json.write_text("{not valid json", encoding="utf-8")
    with pytest.raises(ModelLoadError, match="invalid JSON"):
        load_selected_model(metadata_path=bad_json)


def test_incompatible_metadata_feature_order_or_model_name_rejected(
    tmp_path: Path,
) -> None:
    meta_path, _ = _copy_valid_bundle(tmp_path)
    meta = json.loads(meta_path.read_text(encoding="utf-8"))

    # Swapped feature order
    swapped = list(FEATURE_COLUMNS)
    swapped[0], swapped[1] = swapped[1], swapped[0]
    bad_feat_meta = {**meta, "feature_columns": swapped}
    meta_path.write_text(json.dumps(bad_feat_meta), encoding="utf-8")
    with pytest.raises(ModelLoadError, match="feature_columns"):
        load_selected_model(metadata_path=meta_path)

    # Wrong selected_model
    bad_model_meta = {**meta, "selected_model": "random_forest"}
    meta_path.write_text(json.dumps(bad_model_meta), encoding="utf-8")
    with pytest.raises(ModelLoadError, match="selected_model"):
        load_selected_model(metadata_path=meta_path)

    # Missing synthetic_experiment_only boolean
    bad_syn_meta = {**meta, "synthetic_experiment_only": "yes"}
    meta_path.write_text(json.dumps(bad_syn_meta), encoding="utf-8")
    with pytest.raises(ModelLoadError, match="synthetic_experiment_only"):
        load_selected_model(metadata_path=meta_path)


def test_rejects_unfitted_or_wrong_artifact_type(tmp_path: Path) -> None:
    meta_path, artifact_path = _copy_valid_bundle(tmp_path)

    # Replace artifact with non-Pipeline object
    joblib.dump({"not": "a pipeline"}, artifact_path)
    with pytest.raises(ModelLoadError, match="not a scikit-learn Pipeline"):
        load_selected_model(metadata_path=meta_path)

    # Replace artifact with an unfitted Pipeline matching step names
    from sklearn.impute import SimpleImputer
    from sklearn.preprocessing import StandardScaler

    unfitted = Pipeline(
        [
            ("imputer", SimpleImputer(strategy="median")),
            ("scaler", StandardScaler()),
            ("model", LogisticRegression()),
        ]
    )
    joblib.dump(unfitted, artifact_path)
    with pytest.raises(ModelLoadError, match="not fitted"):
        load_selected_model(metadata_path=meta_path)


def test_portable_loading_with_env_vars(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    meta_path, artifact_path = _copy_valid_bundle(tmp_path)
    monkeypatch.setenv("ML_METADATA_PATH", str(meta_path))
    monkeypatch.setenv("ML_MODEL_ARTIFACT_PATH", str(artifact_path))

    bundle = load_selected_model()
    assert bundle.model_name == "logistic_regression"
    assert bundle.is_synthetic_model is True
