"""Tests for Phase 6C.3 `POST /predict` inference endpoint."""

from __future__ import annotations

import json
import logging
from pathlib import Path

from fastapi.testclient import TestClient
import numpy as np
import pytest
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline

from src.api import main as api_main
from src.api.main import INTERNAL_API_KEY_HEADER, create_app
from src.api.model_loader import DEFAULT_METADATA_PATH
from src.api.schemas import classify_risk_category

TEST_INTERNAL_KEY = "test-internal-ml-key-for-predict-tests"
AUTH_HEADERS = {INTERNAL_API_KEY_HEADER: TEST_INTERNAL_KEY}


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


def test_predict_returns_valid_synthetic_response_and_is_deterministic() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        r1 = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())
        r2 = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())

    assert r1.status_code == 200
    body = r1.json()
    assert r2.json() == body

    prob = body["prediction_probability"]
    threshold = body["selected_threshold"]
    assert 0.0 <= prob <= 1.0
    assert threshold == 0.4
    assert body["prediction_label"] == (1 if prob >= threshold else 0)
    assert body["risk_category"] == classify_risk_category(prob, threshold=threshold)
    assert body["model_name"] == "logistic_regression"
    assert body["model_version"].startswith("phase-")
    assert body["is_synthetic_model"] is True
    assert "synthetic" in body["warning"].lower()

    serialized = json.dumps(body)
    assert "C:\\" not in serialized
    assert ".joblib" not in serialized


def test_predict_handles_cold_start_null_historical_rates() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    cold_payload = _valid_payload(
        payment_count_at_cutoff=0,
        amount_paid_at_cutoff=0.0,
        outstanding_balance_at_cutoff=2500.0,
        repayment_ratio_at_cutoff=0.0,
        previous_settled_debt_count=0,
        previous_late_repayment_rate=None,
        previous_on_time_repayment_rate=None,
    )
    with TestClient(app) as client:
        res = client.post("/predict", headers=AUTH_HEADERS, json=cold_payload)

    assert res.status_code == 200
    body = res.json()
    assert 0.0 <= body["prediction_probability"] <= 1.0
    assert body["prediction_label"] in (0, 1)


def test_predict_reuses_loaded_model_without_reloading_or_retraining(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        def forbid_call(*_args, **_kwargs):
            raise AssertionError("Must not reload or retrain model per request")

        monkeypatch.setattr(api_main, "load_selected_model", forbid_call)
        monkeypatch.setattr(Pipeline, "fit", forbid_call)
        monkeypatch.setattr(LogisticRegression, "fit", forbid_call)

        res = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())

    assert res.status_code == 200


def test_predict_verifies_class_1_column_order_instead_of_assuming_index() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        bundle = app.state.model_bundle
        estimator = bundle.pipeline.named_steps["model"]
        original_classes = estimator.classes_.copy()
        original_predict_proba = bundle.pipeline.predict_proba

        try:
            # Reverse class order: class 1 is now at index 0, class 0 at index 1
            estimator.classes_ = np.array([1, 0])
            bundle.pipeline.predict_proba = lambda _df: np.array([[0.73, 0.27]])
            res = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())
        finally:
            estimator.classes_ = original_classes
            bundle.pipeline.predict_proba = original_predict_proba

    assert res.status_code == 200
    body = res.json()
    assert body["prediction_probability"] == pytest.approx(0.73)
    assert body["prediction_label"] == 1
    assert body["risk_category"] == "high"


@pytest.mark.parametrize(
    "mock_prob,expected_label,expected_risk",
    [
        (0.10, 0, "low"),
        (0.2499, 0, "low"),
        (0.25, 0, "medium"),
        (0.3999, 0, "medium"),
        (0.40, 1, "high"),
        (0.85, 1, "high"),
    ],
)
def test_predict_applies_metadata_threshold_and_risk_categories(
    mock_prob: float, expected_label: int, expected_risk: str
) -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        bundle = app.state.model_bundle
        original_predict_proba = bundle.pipeline.predict_proba
        try:
            bundle.pipeline.predict_proba = lambda _df: np.array(
                [[1.0 - mock_prob, mock_prob]]
            )
            res = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())
        finally:
            bundle.pipeline.predict_proba = original_predict_proba

    assert res.status_code == 200
    body = res.json()
    assert body["prediction_label"] == expected_label
    assert body["risk_category"] == expected_risk


def test_predict_returns_503_when_model_unavailable(tmp_path: Path) -> None:
    meta = json.loads(DEFAULT_METADATA_PATH.read_text(encoding="utf-8"))
    meta["artifacts"] = {"logistic_regression": "missing_secret_model.joblib"}
    meta_path = tmp_path / "metadata.json"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")

    app = create_app(metadata_path=meta_path, internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        res = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())

    assert res.status_code == 503
    text = res.text
    assert str(tmp_path) not in text
    assert "missing_secret_model.joblib" not in text


def test_predict_returns_422_for_invalid_or_pii_payloads() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        missing = _valid_payload()
        missing.pop("debt_amount")
        assert client.post("/predict", headers=AUTH_HEADERS, json=missing).status_code == 422

        with_pii = _valid_payload(customer_name="Synthetic", phone="9876543210")
        assert client.post("/predict", headers=AUTH_HEADERS, json=with_pii).status_code == 422

        with_override = _valid_payload(threshold=0.1)
        assert client.post("/predict", headers=AUTH_HEADERS, json=with_override).status_code == 422

        bad_balance = _valid_payload(outstanding_balance_at_cutoff=1999.0)
        assert client.post("/predict", headers=AUTH_HEADERS, json=bad_balance).status_code == 422


def test_predict_returns_safe_500_without_leaking_internal_details() -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    with TestClient(app) as client:
        bundle = app.state.model_bundle
        original_predict_proba = bundle.pipeline.predict_proba
        try:
            def boom(_df):
                raise RuntimeError("secret internal path C:\\private\\model.joblib")

            bundle.pipeline.predict_proba = boom
            res = client.post("/predict", headers=AUTH_HEADERS, json=_valid_payload())
        finally:
            bundle.pipeline.predict_proba = original_predict_proba

    assert res.status_code == 500
    assert "C:\\private" not in res.text
    assert "model.joblib" not in res.text
    assert "Traceback" not in res.text
    assert res.json() == {"detail": "Unable to generate prediction at this time."}


def test_predict_does_not_log_request_feature_values(
    caplog: pytest.LogCaptureFixture,
) -> None:
    app = create_app(internal_api_key=TEST_INTERNAL_KEY)
    payload = _valid_payload(
        debt_amount=12345.67,
        amount_paid_at_cutoff=2345.67,
        outstanding_balance_at_cutoff=10000.0,
        repayment_ratio_at_cutoff=round(2345.67 / 12345.67, 6),
    )
    with caplog.at_level(logging.DEBUG):
        with TestClient(app) as client:
            res = client.post("/predict", headers=AUTH_HEADERS, json=payload)

    assert res.status_code == 200
    assert "12345.67" not in caplog.text
    assert "2345.67" not in caplog.text
