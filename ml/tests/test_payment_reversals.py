"""Phase 6E.6 tests: append-only payment reversals, point-in-time rules, and legacy ambiguity (artificial data only)."""

from __future__ import annotations

import pandas as pd
import pytest

from src.features import FEATURE_COLUMNS, build_feature_dataset
from src.labeling import label_debt
from src.validation import DatasetValidationError, validate_reversals_df


def _base_debt() -> pd.DataFrame:
    return pd.DataFrame(
        [
            {
                "debt_id": "RV-D1",
                "shop_ref": "RV-S1",
                "customer_ref": "RV-C1",
                "amount": 1000.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-20T00:00:00Z",
                "prediction_cutoff_at": "2026-01-10T00:00:00Z",
            }
        ]
    )


def _base_payment() -> pd.DataFrame:
    return pd.DataFrame(
        [
            {
                "payment_id": "RV-P1",
                "debt_id": "RV-D1",
                "shop_ref": "RV-S1",
                "customer_ref": "RV-C1",
                "amount": 800.0,
                "payment_method": "upi",
                "status": "completed",
                "paid_at": "2026-01-03T00:00:00Z",
                "paid_at_source": "recorded_now",
                "created_at": "2026-01-03T00:00:00Z",
            }
        ]
    )


def test_reversals_point_in_time_four_quadrants() -> None:
    revs = pd.DataFrame(
        [
            {   # Q1: active at T=Jan 10 (reduces by 200)
                "reversal_id": "R1", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 200.0,
                "effective_at": "2026-01-05T00:00:00Z", "effective_at_source": "recorded_now",
                "created_at": "2026-01-05T00:00:00Z",
            },
            {   # Q2: backdated effective_at <= T, recorded AFTER T -> excluded at T
                "reversal_id": "R2", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 150.0,
                "effective_at": "2026-01-06T00:00:00Z", "effective_at_source": "recorded_now",
                "created_at": "2026-01-12T00:00:00Z",
            },
            {   # Q3: effective_at > T, created_at <= T -> excluded at T
                "reversal_id": "R3", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 100.0,
                "effective_at": "2026-01-15T00:00:00Z", "effective_at_source": "recorded_now",
                "created_at": "2026-01-08T00:00:00Z",
            },
            {   # Q4: both after T -> excluded at T
                "reversal_id": "R4", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 50.0,
                "effective_at": "2026-01-16T00:00:00Z", "effective_at_source": "recorded_now",
                "created_at": "2026-01-14T00:00:00Z",
            },
        ]
    )
    feats, excl = build_feature_dataset(
        _base_debt(), _base_payment(),
        as_of_date="2026-01-25T00:00:00Z",
        include_labels=False,
        feature_policy="strict",
        reversals_df=revs,
    )
    assert excl.empty
    row = feats.iloc[0]
    assert row["payment_count_at_cutoff"] == 1
    assert row["amount_paid_at_cutoff"] == 600.0
    assert row["outstanding_balance_at_cutoff"] == 400.0
    assert row["repayment_ratio_at_cutoff"] == 0.6
    assert tuple(feats.columns[6:]) == FEATURE_COLUMNS


def test_full_reversal_zeros_contribution_and_payment_count() -> None:
    revs = pd.DataFrame(
        [
            {
                "reversal_id": "R-FULL", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 800.0,
                "effective_at": "2026-01-05T00:00:00Z", "effective_at_source": "recorded_now",
                "created_at": "2026-01-05T00:00:00Z",
            }
        ]
    )
    feats, _ = build_feature_dataset(
        _base_debt(), _base_payment(),
        as_of_date="2026-01-25T00:00:00Z",
        include_labels=False,
        feature_policy="strict",
        reversals_df=revs,
    )
    row = feats.iloc[0]
    assert row["payment_count_at_cutoff"] == 0
    assert row["amount_paid_at_cutoff"] == 0.0
    assert row["outstanding_balance_at_cutoff"] == 1000.0


def test_reversal_validation_over_reversal_orphan_isolation_and_pii_rejection() -> None:
    # Over-reversal rejected
    over = pd.DataFrame(
        [
            {
                "reversal_id": "R-OV", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 900.0,
                "effective_at": "2026-01-05T00:00:00Z", "effective_at_source": "recorded_now",
                "created_at": "2026-01-05T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError, match="exceed original payment amount"):
        build_feature_dataset(
            _base_debt(), _base_payment(),
            as_of_date="2026-01-25T00:00:00Z", include_labels=False, reversals_df=over,
        )

    # PII column rejected by strict allowlist
    pii = over.copy()
    pii["reason"] = "Should not be allowed in ML reversals"
    with pytest.raises(DatasetValidationError, match="Unexpected/disallowed column"):
        validate_reversals_df(pii)

    # Cross-shop reversal rejected
    cross = over.copy()
    cross.loc[0, "amount"] = 100.0
    cross.loc[0, "shop_ref"] = "RV-OTHER-SHOP"
    with pytest.raises(DatasetValidationError, match="isolation violation"):
        build_feature_dataset(
            _base_debt(), _base_payment(),
            as_of_date="2026-01-25T00:00:00Z", include_labels=False, reversals_df=cross,
        )


def test_legacy_reversed_payment_and_provenance_excluded_under_strict() -> None:
    legacy_pay = _base_payment()
    legacy_pay.loc[0, "status"] = "reversed"
    feats, excl = build_feature_dataset(
        _base_debt(), legacy_pay,
        as_of_date="2026-01-25T00:00:00Z",
        feature_policy="strict",
    )
    assert feats.empty
    assert excl.iloc[0]["exclusion_reason"] == "legacy_reversed_payment"

    # label_debt also excludes legacy reversed payment under strict
    lbl = label_debt(
        _base_debt().iloc[0], legacy_pay,
        as_of_date="2026-01-25T00:00:00Z",
        feature_policy="strict",
    )
    assert lbl.late_repayment is None
    assert lbl.exclusion_reason == "legacy_reversed_payment"

    # user_reported reversal rejected under strict
    ur_rev = pd.DataFrame(
        [
            {
                "reversal_id": "R-UR", "payment_id": "RV-P1", "debt_id": "RV-D1",
                "shop_ref": "RV-S1", "customer_ref": "RV-C1", "amount": 100.0,
                "effective_at": "2026-01-05T00:00:00Z", "effective_at_source": "user_reported",
                "created_at": "2026-01-05T00:00:00Z",
            }
        ]
    )
    f_s, e_s = build_feature_dataset(
        _base_debt(), _base_payment(),
        as_of_date="2026-01-25T00:00:00Z",
        include_labels=False,
        feature_policy="strict",
        reversals_df=ur_rev,
    )
    assert f_s.empty
    assert e_s.iloc[0]["exclusion_reason"] == "unverified_payment_provenance"
