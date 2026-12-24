"""Tests for the Phase 6C.1 standalone FastAPI `GET /health` endpoint."""

from __future__ import annotations

import json
from pathlib import Path
import shutil

from fastapi.testclient import TestClient

from src.api.main import create_app
from src.api.model_loader import DEFAULT_METADATA_PATH


def test_health_endpoint_returns_ok_with_synthetic_notice_and_no_paths() -> None:
    app = create_app()
    with TestClient(app) as client:
        res = client.get("/health")

    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["model_loaded"] is True
    assert body["model_name"] == "logistic_regression"
    assert isinstance(body["model_version"], str) and body["model_version"].startswith(
        "phase-"
    )
    assert body["is_synthetic_model"] is True
    assert "synthetic" in body["synthetic_notice"].lower()
    assert body["feature_count"] == 10
    assert 0.0 < body["selected_threshold"] < 1.0

    serialized = json.dumps(body)
    assert "C:\\" not in serialized
    assert "Users" not in serialized
    assert ".joblib" not in serialized
    assert "artifacts" not in serialized.lower()


def test_health_endpoint_returns_safe_503_when_artifact_missing(
    tmp_path: Path,
) -> None:
    meta = json.loads(DEFAULT_METADATA_PATH.read_text(encoding="utf-8"))
    meta["artifacts"] = {"logistic_regression": "nonexistent.joblib"}
    meta_path = tmp_path / "metadata.json"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")

    app = create_app(metadata_path=meta_path)
    with TestClient(app) as client:
        res = client.get("/health")

    assert res.status_code == 503
    body = res.json()
    assert body["status"] == "unhealthy"
    assert body["model_loaded"] is False
    assert body["model_name"] is None
    assert body["model_version"] is None
    assert body["is_synthetic_model"] is True
    assert "synthetic" in body["synthetic_notice"].lower()

    serialized = json.dumps(body)
    assert str(tmp_path) not in serialized
    assert "nonexistent.joblib" not in serialized
    assert "Traceback" not in serialized


def test_health_endpoint_returns_safe_503_for_incompatible_metadata(
    tmp_path: Path,
) -> None:
    bad_meta = tmp_path / "metadata.json"
    bad_meta.write_text(json.dumps({"selected_model": "random_forest"}), encoding="utf-8")

    app = create_app(metadata_path=bad_meta)
    with TestClient(app) as client:
        res = client.get("/health")

    assert res.status_code == 503
    body = res.json()
    assert body["status"] == "unhealthy"
    assert body["model_loaded"] is False
    assert "random_forest" not in json.dumps(body)


def test_expected_routes_registered_without_mongodb_dependency() -> None:
    app = create_app()
    route_paths = {route.path for route in app.routes}
    assert "/health" in route_paths
    assert "/predict" in route_paths
