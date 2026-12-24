"""Tests for point-in-time feature engineering, round-trip validation, and leakage prevention (artificial data only)."""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

from src.features import FEATURE_COLUMNS, build_feature_dataset
from src.validation import (
    DatasetValidationError,
    load_and_validate_debts_csv,
    load_and_validate_payments_csv,
    validate_training_dataset_df,
)

DATA_DIR = Path(__file__).resolve().parent.parent / "data"


def test_feature_calculation_and_round_trip_validator_compatibility() -> None:
    debts = load_and_validate_debts_csv(DATA_DIR / "sample_debts.csv")
    payments = load_and_validate_payments_csv(DATA_DIR / "sample_payments.csv")

    features_df, excluded_df = build_feature_dataset(
        debts,
        payments,
        as_of_date="2026-02-20T00:00:00Z",
        grace_days=0,
        include_labels=True,
        feature_policy="legacy_reporting",
    )

    # Every valid output row MUST pass validate_training_dataset_df
    revalidated = validate_training_dataset_df(features_df, require_label=True)
    assert len(revalidated) == 3

    # Also test unlabeled round-trip
    unlabeled_df, _ = build_feature_dataset(
        debts,
        payments,
        as_of_date="2026-02-20T00:00:00Z",
        grace_days=0,
        include_labels=False,
        feature_policy="legacy_reporting",
    )
    validate_training_dataset_df(unlabeled_df, require_label=False)

    assert set(FEATURE_COLUMNS).issubset(features_df.columns)
    assert list(features_df["debt_id"]) == [
        "ART-DEBT-001",
        "ART-DEBT-002",
        "ART-DEBT-003",
    ]

    excluded_map = dict(zip(excluded_df["debt_id"], excluded_df["exclusion_reason"]))
    assert excluded_map == {
        "ART-DEBT-004": "right_censored",
        "ART-DEBT-005": "pending_confirmation",
        "ART-DEBT-006": "disputed",
        "ART-DEBT-007": "cancelled",
    }

    d1 = features_df.set_index("debt_id").loc["ART-DEBT-001"]
    assert d1["debt_amount"] == 1000.0
    assert d1["payment_count_at_cutoff"] == 1
    assert d1["amount_paid_at_cutoff"] == 400.0
    assert d1["outstanding_balance_at_cutoff"] == 600.0
    assert d1["repayment_ratio_at_cutoff"] == 0.4
    assert d1["days_until_due"] == 6.0
    assert d1["previous_settled_debt_count"] == 0
    assert pd.isna(d1["previous_late_repayment_rate"])
    assert pd.isna(d1["previous_on_time_repayment_rate"])
    assert d1["late_repayment"] == 0

    d2 = features_df.set_index("debt_id").loc["ART-DEBT-002"]
    assert d2["payment_count_at_cutoff"] == 1
    assert d2["amount_paid_at_cutoff"] == 500.0
    assert d2["outstanding_balance_at_cutoff"] == 1500.0
    assert d2["repayment_ratio_at_cutoff"] == 0.25
    assert d2["previous_settled_debt_count"] == 1
    assert d2["previous_late_repayment_rate"] == 0.0
    assert d2["previous_on_time_repayment_rate"] == 1.0
    assert d2["late_repayment"] == 1

    d3 = features_df.set_index("debt_id").loc["ART-DEBT-003"]
    assert d3["payment_count_at_cutoff"] == 1
    assert d3["amount_paid_at_cutoff"] == 300.0
    assert d3["outstanding_balance_at_cutoff"] == 1200.0
    assert d3["repayment_ratio_at_cutoff"] == 0.2
    assert d3["previous_settled_debt_count"] == 2
    assert d3["previous_late_repayment_rate"] == 0.5
    assert d3["previous_on_time_repayment_rate"] == 0.5
    assert d3["late_repayment"] == 1


def test_grace_days_propagates_to_labels_and_previous_customer_rates() -> None:
    debts = pd.DataFrame(
        [
            # Settled 2 days past due_date -> late at grace=0, on-time at grace=3
            {
                "debt_id": "ART-GR-1",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "settled",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
                "prediction_cutoff_at": "2026-01-05T00:00:00Z",
            },
            {
                "debt_id": "ART-GR-2",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "status": "settled",
                "created_at": "2026-01-15T00:00:00Z",
                "due_date": "2026-01-25T00:00:00Z",
                "prediction_cutoff_at": "2026-01-20T00:00:00Z",
            },
        ]
    )
    payments = pd.DataFrame(
        [
            {
                "payment_id": "GRP-1",
                "debt_id": "ART-GR-1",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "payment_method": "upi",
                "status": "completed",
                "created_at": "2026-01-12T10:00:00Z",
            },
            {
                "payment_id": "GRP-2",
                "debt_id": "ART-GR-2",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-27T10:00:00Z",
            },
        ]
    )

    f0, _ = build_feature_dataset(
        debts, payments, as_of_date="2026-02-01T00:00:00Z", grace_days=0, feature_policy="legacy_reporting"
    )
    f3, _ = build_feature_dataset(
        debts, payments, as_of_date="2026-02-01T00:00:00Z", grace_days=3, feature_policy="legacy_reporting"
    )

    idx0 = f0.set_index("debt_id")
    idx3 = f3.set_index("debt_id")

    assert idx0.loc["ART-GR-1", "late_repayment"] == 1
    assert idx0.loc["ART-GR-2", "late_repayment"] == 1
    assert idx0.loc["ART-GR-2", "previous_late_repayment_rate"] == 1.0
    assert idx0.loc["ART-GR-2", "previous_on_time_repayment_rate"] == 0.0

    assert idx3.loc["ART-GR-1", "late_repayment"] == 0
    assert idx3.loc["ART-GR-2", "late_repayment"] == 0
    assert idx3.loc["ART-GR-2", "previous_late_repayment_rate"] == 0.0
    assert idx3.loc["ART-GR-2", "previous_on_time_repayment_rate"] == 1.0


def test_confirmed_at_after_cutoff_falls_back_to_created_at() -> None:
    debts = pd.DataFrame(
        [
            {
                "debt_id": "ART-CONF-LATE",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "confirmed_at": "2026-01-04T00:00:00Z",  # AFTER cutoff (Jan 2)!
                "due_date": "2026-01-11T00:00:00Z",
                "prediction_cutoff_at": "2026-01-02T00:00:00Z",
            }
        ]
    )
    features_df, _ = build_feature_dataset(
        debts, pd.DataFrame(), as_of_date="2026-01-20T00:00:00Z", grace_days=0
    )
    # Must use created_at (Jan 1 -> Jan 11 = 10 days), NOT confirmed_at (Jan 4 -> Jan 11 = 7 days)
    assert features_df.loc[0, "repayment_term_days"] == 10.0


def test_unrecorded_payment_excluded_from_features_while_label_uses_paid_at() -> None:
    debts = pd.DataFrame(
        [
            # Prior debt paid before target cutoff, but NOT recorded until after cutoff
            {
                "debt_id": "ART-HIST-UNREC",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "status": "settled",
                "created_at": "2025-12-20T00:00:00Z",
                "due_date": "2025-12-30T00:00:00Z",
                "prediction_cutoff_at": "2025-12-22T00:00:00Z",
            },
            # Target debt: one payment recorded before cutoff (included in features),
            # one cash payment made before cutoff but recorded after cutoff (excluded from features),
            # and final settlement paid on due date but entered 2 days late (label uses paid_at -> 0!).
            {
                "debt_id": "ART-PAIDAT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "settled",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-15T00:00:00Z",
                "prediction_cutoff_at": "2026-01-05T00:00:00Z",
            },
        ]
    )
    payments = pd.DataFrame(
        [
            {
                "payment_id": "HU-1",
                "debt_id": "ART-HIST-UNREC",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-06T00:00:00Z",  # recorded AFTER target cutoff (Jan 5)
                "paid_at": "2025-12-29T10:00:00Z",     # paid BEFORE target cutoff
            },
            {
                "payment_id": "PA-REC",
                "debt_id": "ART-PAIDAT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 200.0,
                "payment_method": "upi",
                "status": "completed",
                "created_at": "2026-01-03T00:00:00Z",  # recorded before cutoff -> INCLUDED
                "paid_at": "2026-01-03T00:00:00Z",
            },
            {
                "payment_id": "PA-UNREC",
                "debt_id": "ART-PAIDAT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 300.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-08T00:00:00Z",  # recorded AFTER cutoff -> EXCLUDED from features
                "paid_at": "2026-01-04T00:00:00Z",     # paid before cutoff
            },
            {
                "payment_id": "PA-FINAL",
                "debt_id": "ART-PAIDAT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-17T10:00:00Z",  # entered 2 days late
                "paid_at": "2026-01-15T10:00:00Z",     # actually paid ON due date -> on-time (0)!
            },
        ]
    )
    features_df, _ = build_feature_dataset(
        debts, payments, as_of_date="2026-01-20T00:00:00Z", feature_policy="legacy_reporting"
    )
    row = features_df.set_index("debt_id").loc["ART-PAIDAT"]
    # Only PA-REC (200.00, created_at <= Jan 5) enters features; PA-UNREC does NOT!
    assert row["payment_count_at_cutoff"] == 1
    assert row["amount_paid_at_cutoff"] == 200.0
    assert row["outstanding_balance_at_cutoff"] == 800.0
    assert row["repayment_ratio_at_cutoff"] == 0.2
    # Unrecorded prior settlement must NOT leak into customer history either!
    assert row["previous_settled_debt_count"] == 0
    assert pd.isna(row["previous_late_repayment_rate"])
    assert pd.isna(row["previous_on_time_repayment_rate"])
    # Target label STILL uses actual `paid_at` (settled Jan 15 10:00 UTC on due date -> 0)
    assert row["late_repayment"] == 0


def test_default_cutoff_parameter_is_applied_when_row_cutoff_absent() -> None:
    debts = pd.DataFrame(
        [
            {
                "debt_id": "ART-DEFCUT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-11T00:00:00Z",
            }
        ]
    )
    payments = pd.DataFrame(
        [
            {
                "payment_id": "DC-1",
                "debt_id": "ART-DEFCUT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 200.0,
                "payment_method": "upi",
                "status": "completed",
                "created_at": "2026-01-03T00:00:00Z",
            },
            {
                "payment_id": "DC-2",
                "debt_id": "ART-DEFCUT",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 300.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-07T00:00:00Z",  # after default_cutoff
            },
        ]
    )
    features_df, _ = build_feature_dataset(
        debts,
        payments,
        as_of_date="2026-01-20T00:00:00Z",
        default_cutoff="2026-01-05T00:00:00Z",
        feature_policy="legacy_reporting",
    )
    row = features_df.iloc[0]
    assert row["prediction_cutoff_at"] == pd.Timestamp("2026-01-05T00:00:00Z")
    assert row["days_until_due"] == 6.0
    assert row["payment_count_at_cutoff"] == 1
    assert row["amount_paid_at_cutoff"] == 200.0


def test_future_payment_leakage_is_impossible() -> None:
    debt_base = pd.DataFrame(
        [
            {
                "debt_id": "ART-LEAK-001",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-11T00:00:00Z",
                "prediction_cutoff_at": "2026-01-05T00:00:00Z",
            }
        ]
    )
    debt_settled_later = debt_base.copy()
    debt_settled_later.loc[0, "status"] = "settled"

    base_payments = pd.DataFrame(
        [
            {
                "payment_id": "P-BEFORE",
                "debt_id": "ART-LEAK-001",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 200.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-04T00:00:00Z",
            }
        ]
    )
    with_future_payment = pd.concat(
        [
            base_payments,
            pd.DataFrame(
                [
                    {
                        "payment_id": "P-AFTER",
                        "debt_id": "ART-LEAK-001",
                        "shop_ref": "ART-SHOP-01",
                        "customer_ref": "ART-CUST-01",
                        "amount": 800.0,
                        "payment_method": "upi",
                        "status": "completed",
                        "created_at": "2026-01-06T00:00:00Z",
                    }
                ]
            ),
        ],
        ignore_index=True,
    )

    f_base, _ = build_feature_dataset(
        debt_base, base_payments, as_of_date="2026-01-20T00:00:00Z", include_labels=False, feature_policy="legacy_reporting"
    )
    f_future, _ = build_feature_dataset(
        debt_settled_later,
        with_future_payment,
        as_of_date="2026-01-20T00:00:00Z",
        include_labels=False,
        feature_policy="legacy_reporting",
    )

    for col in FEATURE_COLUMNS:
        v1 = f_base.loc[0, col]
        v2 = f_future.loc[0, col]
        if pd.isna(v1) and pd.isna(v2):
            continue
        assert v1 == v2, f"Future payment/status leaked into feature '{col}'"


def test_customer_history_excludes_target_debt_future_settlements_overdue_unsettled_and_other_shops() -> None:
    debts = pd.DataFrame(
        [
            # Settled strictly BEFORE target cutoff (on time) -> SHOULD count
            {
                "debt_id": "ART-HIST-PRIOR",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "status": "settled",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
                "prediction_cutoff_at": "2026-01-02T00:00:00Z",
            },
            # Overdue unsettled prior debt -> intentionally excluded from settled-history features
            {
                "debt_id": "ART-HIST-OVERDUE",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 300.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-05T00:00:00Z",
                "prediction_cutoff_at": "2026-01-02T00:00:00Z",
            },
            # Target debt (itself settled late) -> MUST NOT count in its own history
            {
                "debt_id": "ART-HIST-TARGET",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "settled",
                "created_at": "2026-01-12T00:00:00Z",
                "due_date": "2026-01-22T00:00:00Z",
                "prediction_cutoff_at": "2026-01-15T00:00:00Z",
            },
            # Another debt settled AFTER target cutoff -> MUST NOT leak into target history
            {
                "debt_id": "ART-HIST-FUTURE",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 700.0,
                "status": "settled",
                "created_at": "2026-01-05T00:00:00Z",
                "due_date": "2026-01-14T00:00:00Z",
                "prediction_cutoff_at": "2026-01-06T00:00:00Z",
            },
            # Same customer_ref in a DIFFERENT shop -> MUST NOT leak across shops
            {
                "debt_id": "ART-HIST-OTHERSHOP",
                "shop_ref": "ART-SHOP-02",
                "customer_ref": "ART-CUST-01",
                "amount": 900.0,
                "status": "settled",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-05T00:00:00Z",
                "prediction_cutoff_at": "2026-01-02T00:00:00Z",
            },
        ]
    )
    payments = pd.DataFrame(
        [
            {
                "payment_id": "HP-1",
                "debt_id": "ART-HIST-PRIOR",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-08T00:00:00Z",
            },
            {
                "payment_id": "HP-2",
                "debt_id": "ART-HIST-TARGET",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "payment_method": "upi",
                "status": "completed",
                "created_at": "2026-01-25T00:00:00Z",
            },
            {
                "payment_id": "HP-3",
                "debt_id": "ART-HIST-FUTURE",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 700.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-18T00:00:00Z",
            },
            {
                "payment_id": "HP-4",
                "debt_id": "ART-HIST-OTHERSHOP",
                "shop_ref": "ART-SHOP-02",
                "customer_ref": "ART-CUST-01",
                "amount": 900.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-09T00:00:00Z",
            },
        ]
    )

    features_df, _ = build_feature_dataset(
        debts, payments, as_of_date="2026-02-01T00:00:00Z", grace_days=0, feature_policy="legacy_reporting"
    )
    target = features_df.set_index("debt_id").loc["ART-HIST-TARGET"]

    assert target["previous_settled_debt_count"] == 1
    assert target["previous_on_time_repayment_rate"] == 1.0
    assert target["previous_late_repayment_rate"] == 0.0
    assert target["late_repayment"] == 1


def test_overdue_cutoff_yields_negative_days_until_due() -> None:
    debts = pd.DataFrame(
        [
            {
                "debt_id": "ART-OVR-001",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 1000.0,
                "status": "confirmed",
                "created_at": "2026-01-01T00:00:00Z",
                "due_date": "2026-01-10T00:00:00Z",
                "prediction_cutoff_at": "2026-01-13T00:00:00Z",
            }
        ]
    )
    features_df, _ = build_feature_dataset(
        debts, pd.DataFrame(), as_of_date="2026-01-15T00:00:00Z", grace_days=0
    )
    row = features_df.iloc[0]
    assert row["days_until_due"] == -3.0
    assert row["outstanding_balance_at_cutoff"] == 1000.0
    assert row["late_repayment"] == 1


def test_rejects_overpayment_orphan_early_payment_cross_shop_and_bad_settled() -> None:
    base_debt = pd.DataFrame(
        [
            {
                "debt_id": "ART-INT-001",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 500.0,
                "status": "confirmed",
                "created_at": "2026-01-05T00:00:00Z",
                "due_date": "2026-01-15T00:00:00Z",
                "prediction_cutoff_at": "2026-01-08T00:00:00Z",
            }
        ]
    )

    # Overpayment
    overpay = pd.DataFrame(
        [
            {
                "payment_id": "P-OVP",
                "debt_id": "ART-INT-001",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 600.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-06T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError, match="exceed debt amount"):
        build_feature_dataset(base_debt, overpay, as_of_date="2026-01-20T00:00:00Z", feature_policy="legacy_reporting")

    # Orphan payment
    orphan = pd.DataFrame(
        [
            {
                "payment_id": "P-ORP",
                "debt_id": "DOES-NOT-EXIST",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 100.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-06T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError, match="orphan payment"):
        build_feature_dataset(base_debt, orphan, as_of_date="2026-01-20T00:00:00Z", feature_policy="legacy_reporting")

    # Payment timestamp before debt created_at
    early = pd.DataFrame(
        [
            {
                "payment_id": "P-EARLY",
                "debt_id": "ART-INT-001",
                "shop_ref": "ART-SHOP-01",
                "customer_ref": "ART-CUST-01",
                "amount": 100.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-01T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError, match="earlier than debt"):
        build_feature_dataset(base_debt, early, as_of_date="2026-01-20T00:00:00Z", feature_policy="legacy_reporting")

    # Cross-shop mismatch
    cross_shop_pay = pd.DataFrame(
        [
            {
                "payment_id": "P-BAD",
                "debt_id": "ART-INT-001",
                "shop_ref": "ART-SHOP-02",
                "customer_ref": "ART-CUST-01",
                "amount": 100.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": "2026-01-06T00:00:00Z",
            }
        ]
    )
    with pytest.raises(DatasetValidationError, match="isolation violation"):
        build_feature_dataset(base_debt, cross_shop_pay, as_of_date="2026-01-20T00:00:00Z", feature_policy="legacy_reporting")

    # Settled without payments or settled_at
    bad_settled = base_debt.copy()
    bad_settled.loc[0, "status"] = "settled"
    with pytest.raises(DatasetValidationError, match="without completed payment history"):
        build_feature_dataset(bad_settled, pd.DataFrame(), as_of_date="2026-01-20T00:00:00Z")

    # Cutoff after as_of_date
    with pytest.raises(DatasetValidationError, match="after as_of_date"):
        build_feature_dataset(base_debt, pd.DataFrame(), as_of_date="2026-01-06T00:00:00Z")
