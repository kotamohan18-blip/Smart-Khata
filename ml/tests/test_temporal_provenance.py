"""Phase 6E.5 tests: temporal provenance policies, settled_recorded_at, and status reconstruction (artificial data only)."""

from __future__ import annotations

import pandas as pd

from src.features import FEATURE_COLUMNS, build_feature_dataset, reconstruct_status_at_cutoff
from src.labeling import label_debt
from src.split import compute_outcome_known_at_map
from src.validation import validate_debts_df, validate_payments_df


def test_strict_policy_excludes_legacy_and_user_reported_payments() -> None:
    debts = pd.DataFrame(
        [
            {
                "debt_id": "P6E5-D1",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 1000.0,
                "status": "settled",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
                "prediction_cutoff_at": "2026-01-06T00:00:00Z",
            }
        ]
    )
    legacy_pay = pd.DataFrame(
        [
            {
                "payment_id": "P6E5-P1",
                "debt_id": "P6E5-D1",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 1000.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-05T00:00:00Z",
            }
        ]
    )

    # Default (strict) excludes legacy payment lacking paid_at / paid_at_source
    feats, excl = build_feature_dataset(debts, legacy_pay, as_of_date="2026-01-20T00:00:00Z")
    assert feats.empty
    assert excl.iloc[0]["exclusion_reason"] == "unverified_payment_provenance"

    # reported_inclusive also excludes legacy_unknown payment without paid_at
    feats_ri, excl_ri = build_feature_dataset(
        debts,
        legacy_pay,
        as_of_date="2026-01-20T00:00:00Z",
        feature_policy="reported_inclusive",
    )
    assert feats_ri.empty
    assert excl_ri.iloc[0]["exclusion_reason"] == "unverified_payment_provenance"

    # user_reported payment rejected under strict, accepted under reported_inclusive
    user_reported_pay = pd.DataFrame(
        [
            {
                "payment_id": "P6E5-P2",
                "debt_id": "P6E5-D1",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 1000.0,
                "payment_method": "upi",
                "status": "completed",
                "created_at": "2026-01-05T00:00:00Z",
                "paid_at": "2026-01-04T00:00:00Z",
                "paid_at_source": "user_reported",
            }
        ]
    )
    f_strict, e_strict = build_feature_dataset(
        debts, user_reported_pay, as_of_date="2026-01-20T00:00:00Z", feature_policy="strict"
    )
    assert f_strict.empty
    assert e_strict.iloc[0]["exclusion_reason"] == "unverified_payment_provenance"

    f_ri, e_ri = build_feature_dataset(
        debts,
        user_reported_pay,
        as_of_date="2026-01-20T00:00:00Z",
        feature_policy="reported_inclusive",
    )
    assert len(f_ri) == 1
    assert e_ri.empty
    assert list(FEATURE_COLUMNS) == list(f_ri.columns[6:-1])


def test_late_entered_payment_and_backdated_settled_recorded_at_do_not_leak() -> None:
    debts = pd.DataFrame(
        [
            {
                "debt_id": "P6E5-PRIOR",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 500.0,
                "status": "settled",
                "created_at": "2025-12-01T00:00:00Z",
                "due_date": "2025-12-10T00:00:00Z",
                "settled_at": "2025-12-08T00:00:00Z",
                "settled_recorded_at": "2026-01-15T00:00:00Z",
                "settled_at_source": "recorded_now",
                "prediction_cutoff_at": "2025-12-02T00:00:00Z",
            },
            {
                "debt_id": "P6E5-TARGET",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 1000.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-20T00:00:00Z",
                "prediction_cutoff_at": "2026-01-10T00:00:00Z",
            },
        ]
    )
    pays = pd.DataFrame(
        [
            {
                "payment_id": "P6E5-LATE-ENT",
                "debt_id": "P6E5-TARGET",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 300.0,
                "payment_method": "cash",
                "status": "completed",
                "paid_at": "2026-01-06T00:00:00Z",
                "paid_at_source": "recorded_now",
                "created_at": "2026-01-12T00:00:00Z",
            }
        ]
    )

    feats, _ = build_feature_dataset(
        debts, pays, as_of_date="2026-02-01T00:00:00Z", feature_policy="strict"
    )
    target = feats.set_index("debt_id").loc["P6E5-TARGET"]
    # Prior backdated settlement was not recorded until 2026-01-15 -> excluded at 2026-01-10
    assert target["previous_settled_debt_count"] == 0
    # Target payment was entered after cutoff -> excluded at 2026-01-10
    assert target["payment_count_at_cutoff"] == 0

    # outcome_known_at_map MUST respect settled_recorded_at
    valid_debts = validate_debts_df(debts)
    valid_pays = validate_payments_df(pays)
    known_map = compute_outcome_known_at_map(valid_debts, valid_pays, as_of_date="2026-02-01T00:00:00Z")
    assert known_map["P6E5-PRIOR"] == pd.Timestamp("2026-01-15T00:00:00Z")


def test_unknown_settlement_source_excluded_from_labels() -> None:
    debt = pd.Series(
        {
            "debt_id": "P6E5-UNK",
            "shop_ref": "P6E5-S1",
            "customer_ref": "P6E5-C1",
            "amount": 500.0,
            "status": "settled",
            "created_at": pd.Timestamp("2026-01-01T00:00:00Z"),
            "due_date": pd.Timestamp("2026-01-10T00:00:00Z"),
            "settled_at": pd.Timestamp("2026-01-05T00:00:00Z"),
            "settled_at_source": "unknown",
        }
    )
    res = label_debt(debt, pd.DataFrame(), as_of_date="2026-01-20T00:00:00Z", feature_policy="strict")
    assert res.late_repayment is None
    assert res.exclusion_reason == "unknown_settlement_timing"


def test_status_history_reconstruction_never_fabricates_legacy_status() -> None:
    history = [
        {"to_status": "pending_confirmation", "changed_at": "2026-01-01T00:00:00Z"},
        {"to_status": "confirmed", "changed_at": "2026-01-03T00:00:00Z"},
        {"to_status": "disputed", "changed_at": "2026-01-15T00:00:00Z"},
    ]
    assert (
        reconstruct_status_at_cutoff(history, pd.Timestamp("2026-01-02T00:00:00Z"))
        == "pending_confirmation"
    )
    assert (
        reconstruct_status_at_cutoff(history, pd.Timestamp("2026-01-10T00:00:00Z"))
        == "confirmed"
    )
    assert (
        reconstruct_status_at_cutoff(history, pd.Timestamp("2026-01-20T00:00:00Z"))
        == "disputed"
    )
    assert reconstruct_status_at_cutoff(None, pd.Timestamp("2026-01-10T00:00:00Z")) is None

    debts = pd.DataFrame(
        [
            {
                "debt_id": "P6E5-HIST-OK",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 500.0,
                "status": "disputed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
                "prediction_cutoff_at": "2026-01-05T00:00:00Z",
            },
            {
                "debt_id": "P6E5-HIST-NONE",
                "shop_ref": "P6E5-S1",
                "customer_ref": "P6E5-C1",
                "amount": 500.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
                "prediction_cutoff_at": "2026-01-05T00:00:00Z",
            },
        ]
    )
    # At cutoff 2026-01-05, P6E5-HIST-OK was 'confirmed' (disputed later on Jan 15).
    # P6E5-HIST-NONE has no history and MUST be excluded rather than assumed 'confirmed'.
    feats, excl = build_feature_dataset(
        debts,
        pd.DataFrame(),
        as_of_date="2026-01-20T00:00:00Z",
        feature_policy="strict",
        status_history_by_debt={"P6E5-HIST-OK": history},
    )
    assert list(feats["debt_id"]) == ["P6E5-HIST-OK"]
    assert list(excl["debt_id"]) == ["P6E5-HIST-NONE"]
    assert list(excl["exclusion_reason"]) == ["missing_status_history"]
