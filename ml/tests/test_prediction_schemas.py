"""Tests for Phase 6C.2 strict PredictionRequest / PredictionResponse schemas."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from src.api.schemas import (
    DEFAULT_SELECTED_THRESHOLD,
    PredictionRequest,
    PredictionResponse,
    SYNTHETIC_ADVISORY_WARNING,
    classify_risk_category,
)
from src.features import FEATURE_COLUMNS


def _valid_payload(**overrides) -> dict:
    payload: dict = {
        "debt_amount": 2000.0,
        "repayment_term_days": 30.0,
        "payment_count_at_cutoff": 1,
        "amount_paid_at_cutoff": 500.0,
        "outstanding_balance_at_cutoff": 1500.0,
        "repayment_ratio_at_cutoff": 0.25,
        "days_until_due": 12.5,
        "previous_settled_debt_count": 4,
        "previous_late_repayment_rate": 0.25,
        "previous_on_time_repayment_rate": 0.75,
    }
    payload.update(overrides)
    return payload


def _valid_response(**overrides) -> dict:
    payload: dict = {
        "prediction_probability": 0.42,
        "prediction_label": 1,
        "risk_category": "high",
        "model_name": "logistic_regression",
        "model_version": "phase-6B.6-60c9b05f7b0e",
        "selected_threshold": DEFAULT_SELECTED_THRESHOLD,
        "is_synthetic_model": True,
        "warning": SYNTHETIC_ADVISORY_WARNING,
    }
    payload.update(overrides)
    return payload


def test_request_schema_matches_exact_feature_columns_order() -> None:
    req = PredictionRequest(**_valid_payload())
    ordered = req.to_ordered_feature_dict()
    assert tuple(ordered.keys()) == tuple(FEATURE_COLUMNS)
    assert len(ordered) == 10


def test_valid_cold_start_and_boundary_requests_pass() -> None:
    # Cold start: previous_settled_debt_count == 0 with explicit nulls
    cold = PredictionRequest(
        **_valid_payload(
            payment_count_at_cutoff=0,
            amount_paid_at_cutoff=0.0,
            outstanding_balance_at_cutoff=2000.0,
            repayment_ratio_at_cutoff=0.0,
            repayment_term_days=0.0,
            days_until_due=-3.5,  # negative allowed (overdue)
            previous_settled_debt_count=0,
            previous_late_repayment_rate=None,
            previous_on_time_repayment_rate=None,
        )
    )
    assert cold.previous_late_repayment_rate is None
    assert cold.previous_on_time_repayment_rate is None
    assert cold.days_until_due == -3.5

    # Exact full-paid boundary (ratio = 1.0, outstanding = 0.0)
    full = PredictionRequest(
        **_valid_payload(
            debt_amount=1000.0,
            amount_paid_at_cutoff=1000.0,
            outstanding_balance_at_cutoff=0.0,
            repayment_ratio_at_cutoff=1.0,
        )
    )
    assert full.repayment_ratio_at_cutoff == 1.0

    # JSON integer accepted for float fields (e.g., 2000 instead of 2000.0)
    int_amt = PredictionRequest(
        **_valid_payload(
            debt_amount=2000,
            amount_paid_at_cutoff=500,
            outstanding_balance_at_cutoff=1500,
        )
    )
    assert int_amt.debt_amount == 2000


@pytest.mark.parametrize("missing_key", list(FEATURE_COLUMNS))
def test_rejects_every_missing_feature(missing_key: str) -> None:
    payload = _valid_payload()
    payload.pop(missing_key)
    with pytest.raises(ValidationError):
        PredictionRequest(**payload)


@pytest.mark.parametrize(
    "forbidden_field,value",
    [
        ("customer_name", "Synthetic Name"),
        ("phone", "9876543210"),
        ("email", "person@example.invalid"),
        ("customer_id", "SYN-CUST-001"),
        ("shop_id", "SYN-SHOP-001"),
        ("debt_id", "SYN-DEBT-001"),
        ("model_name", "random_forest"),
        ("threshold", 0.2),
        ("unexpected_field", 123),
    ],
)
def test_rejects_unknown_pii_id_and_client_override_fields(
    forbidden_field: str, value
) -> None:
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(**{forbidden_field: value}))


@pytest.mark.parametrize(
    "non_null_field",
    [
        "debt_amount",
        "repayment_term_days",
        "payment_count_at_cutoff",
        "amount_paid_at_cutoff",
        "outstanding_balance_at_cutoff",
        "repayment_ratio_at_cutoff",
        "days_until_due",
        "previous_settled_debt_count",
    ],
)
def test_rejects_null_for_non_nullable_features(non_null_field: str) -> None:
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(**{non_null_field: None}))


@pytest.mark.parametrize("bad_float", [float("nan"), float("inf"), float("-inf")])
def test_rejects_nan_and_infinity(bad_float: float) -> None:
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(debt_amount=bad_float))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(days_until_due=bad_float))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(repayment_ratio_at_cutoff=bad_float))


def test_rejects_invalid_numeric_types_and_domain_violations() -> None:
    # String / boolean rejected by strict mode
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(debt_amount="2000.0"))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(payment_count_at_cutoff=True))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(payment_count_at_cutoff=1.0))

    # Non-positive debt_amount & >2 decimal places
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(debt_amount=0.0))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(debt_amount=-50.0))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(debt_amount=100.005))

    # Negative term / counts / ratio out of [0, 1]
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(repayment_term_days=-1.0))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(payment_count_at_cutoff=-1))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(repayment_ratio_at_cutoff=1.01))
    with pytest.raises(ValidationError):
        PredictionRequest(**_valid_payload(previous_late_repayment_rate=-0.01))

    # Balance / ratio / count cross-field inconsistencies
    with pytest.raises(ValidationError, match="must equal debt_amount"):
        PredictionRequest(**_valid_payload(outstanding_balance_at_cutoff=1400.0))
    with pytest.raises(ValidationError, match="payment_count_at_cutoff is 0"):
        PredictionRequest(**_valid_payload(payment_count_at_cutoff=0))
    with pytest.raises(ValidationError, match="repayment_ratio_at_cutoff"):
        PredictionRequest(**_valid_payload(repayment_ratio_at_cutoff=0.5))

    # Cold-start vs non-cold-start rate consistency
    with pytest.raises(ValidationError, match="must be null"):
        PredictionRequest(
            **_valid_payload(
                previous_settled_debt_count=0,
                previous_late_repayment_rate=0.0,
                previous_on_time_repayment_rate=1.0,
            )
        )
    with pytest.raises(ValidationError, match="must be provided"):
        PredictionRequest(
            **_valid_payload(
                previous_settled_debt_count=2,
                previous_late_repayment_rate=None,
                previous_on_time_repayment_rate=None,
            )
        )
    with pytest.raises(ValidationError, match="sum to 1.0"):
        PredictionRequest(
            **_valid_payload(
                previous_settled_debt_count=2,
                previous_late_repayment_rate=0.4,
                previous_on_time_repayment_rate=0.4,
            )
        )


def test_prediction_response_schema_bounds_and_consistency() -> None:
    resp = PredictionResponse(**_valid_response())
    assert resp.is_synthetic_model is True
    assert resp.selected_threshold == 0.40
    assert resp.risk_category == "high"
    assert resp.prediction_label == 1

    # Risk bucket boundaries aligned to selected_threshold = 0.40
    assert classify_risk_category(0.0) == "low"
    assert classify_risk_category(0.2499) == "low"
    assert classify_risk_category(0.25) == "medium"
    assert classify_risk_category(0.3999) == "medium"
    assert classify_risk_category(0.40) == "high"
    assert classify_risk_category(1.0) == "high"

    # Probability & threshold bounds
    with pytest.raises(ValidationError):
        PredictionResponse(**_valid_response(prediction_probability=1.05))
    with pytest.raises(ValidationError):
        PredictionResponse(**_valid_response(prediction_probability=-0.01))
    with pytest.raises(ValidationError):
        PredictionResponse(**_valid_response(prediction_probability=float("nan")))
    with pytest.raises(ValidationError):
        PredictionResponse(**_valid_response(selected_threshold=0.0))
    with pytest.raises(ValidationError):
        PredictionResponse(**_valid_response(selected_threshold=1.0))

    # Inconsistent label / risk bucket / non-synthetic flag rejected
    with pytest.raises(ValidationError, match="prediction_label"):
        PredictionResponse(**_valid_response(prediction_label=0))
    with pytest.raises(ValidationError, match="risk_category"):
        PredictionResponse(**_valid_response(risk_category="low"))
    with pytest.raises(ValidationError):
        PredictionResponse(**_valid_response(is_synthetic_model=False))
