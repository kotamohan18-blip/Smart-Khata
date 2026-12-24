"""Tests for chronological train/validation/test splitting and leakage guards."""

from __future__ import annotations

import pandas as pd
import pytest

from src.split import (
    chronological_train_val_test_split,
    compute_outcome_known_at_map,
)


def _make_dated_dataset(n: int = 30) -> pd.DataFrame:
    rows = []
    start = pd.Timestamp("2025-01-01T00:00:00Z")
    for i in range(n):
        created = start + pd.Timedelta(days=i * 3)
        cutoff = created + pd.Timedelta(days=2)
        rows.append(
            {
                "debt_id": f"SYN-SP-{i:03d}",
                "shop_ref": "SYN-SHOP-01",
                "customer_ref": f"SYN-CUST-{i % 5:02d}",
                "created_at": created,
                "due_date": created + pd.Timedelta(days=10),
                "prediction_cutoff_at": cutoff,
                "late_repayment": i % 2,
            }
        )
    return pd.DataFrame(rows)


def test_chronological_split_ordering_disjoint_ids_and_both_classes() -> None:
    df = _make_dated_dataset(30)
    # Shuffle input order to confirm splitter sorts chronologically
    shuffled = df.sample(frac=1.0, random_state=99).reset_index(drop=True)

    result = chronological_train_val_test_split(shuffled)

    train_ids = set(result.train_df["debt_id"])
    val_ids = set(result.val_df["debt_id"])
    test_ids = set(result.test_df["debt_id"])

    assert len(train_ids & val_ids) == 0
    assert len(train_ids & test_ids) == 0
    assert len(val_ids & test_ids) == 0
    assert len(train_ids) + len(val_ids) + len(test_ids) == 30

    assert (
        result.train_df["prediction_cutoff_at"].max()
        <= result.val_df["prediction_cutoff_at"].min()
    )
    assert (
        result.val_df["prediction_cutoff_at"].max()
        <= result.test_df["prediction_cutoff_at"].min()
    )
    assert result.summary["integrity_checks"]["all_splits_have_both_classes"] is True
    assert result.summary["splits"]["train"]["class_0_on_time"] > 0
    assert result.summary["splits"]["train"]["class_1_late"] > 0
    assert result.summary["splits"]["test"]["class_0_on_time"] > 0
    assert result.summary["splits"]["test"]["class_1_late"] > 0


def test_split_fails_loudly_when_a_split_misses_a_class() -> None:
    df = _make_dated_dataset(30)
    # Make all final test rows class 0 -> must raise ValueError instead of silent fallback
    df.loc[df.index >= 24, "late_repayment"] = 0

    with pytest.raises(ValueError, match="does not contain both classes"):
        chronological_train_val_test_split(df)


def test_split_rejects_duplicate_debt_ids_and_tiny_datasets() -> None:
    df = _make_dated_dataset(30)
    dup = pd.concat([df, df.iloc[[0]]], ignore_index=True)
    with pytest.raises(ValueError, match="Duplicate debt_id"):
        chronological_train_val_test_split(dup)

    with pytest.raises(ValueError, match="too small"):
        chronological_train_val_test_split(df.iloc[:8])


def test_label_maturity_purge_removes_immature_rows_and_preserves_invariants() -> None:
    df = _make_dated_dataset(30)
    # By default every row's outcome is known right at cutoff + 1 day (mature for all earlier rows)
    known_map = {
        row["debt_id"]: row["prediction_cutoff_at"] + pd.Timedelta(days=1)
        for _, row in df.iterrows()
    }
    # Make 2 train rows mature AFTER val starts (row 18 cutoff) and 2 val rows mature AFTER test starts (row 24 cutoff)
    val_start = df.loc[18, "prediction_cutoff_at"]
    test_start = df.loc[24, "prediction_cutoff_at"]
    eval_as_of = df.loc[29, "prediction_cutoff_at"] + pd.Timedelta(days=5)

    known_map["SYN-SP-016"] = val_start + pd.Timedelta(days=4)
    known_map["SYN-SP-017"] = val_start + pd.Timedelta(days=6)
    known_map["SYN-SP-022"] = test_start + pd.Timedelta(days=3)
    known_map["SYN-SP-023"] = test_start + pd.Timedelta(days=5)
    known_map["SYN-SP-029"] = eval_as_of + pd.Timedelta(days=2)

    res = chronological_train_val_test_split(
        df,
        outcome_known_at_map=known_map,
        evaluation_as_of_date=eval_as_of,
    )

    assert res.summary["purged_counts"] == {
        "train_purged": 2,
        "validation_purged": 2,
        "test_purged": 1,
        "total_purged": 5,
    }
    assert res.summary["raw_splits"]["train"]["count"] == 18
    assert res.summary["splits"]["train"]["count"] == 16
    assert res.summary["raw_splits"]["validation"]["count"] == 6
    assert res.summary["splits"]["validation"]["count"] == 4
    assert res.summary["raw_splits"]["test"]["count"] == 6
    assert res.summary["splits"]["test"]["count"] == 5

    assert "SYN-SP-016" not in set(res.train_df["debt_id"])
    assert "SYN-SP-017" not in set(res.train_df["debt_id"])
    assert "SYN-SP-022" not in set(res.val_df["debt_id"])
    assert "SYN-SP-023" not in set(res.val_df["debt_id"])
    assert "SYN-SP-029" not in set(res.test_df["debt_id"])

    checks = res.summary["integrity_checks"]
    assert checks["train_labels_mature_by_val_start"] is True
    assert checks["val_labels_mature_by_test_start"] is True
    assert checks["test_labels_mature_by_as_of"] is True
    assert checks["disjoint_debt_ids"] is True
    assert checks["all_splits_have_both_classes"] is True


def test_label_maturity_purge_fails_honestly_when_class_removed() -> None:
    df = _make_dated_dataset(30)
    known_map = {
        row["debt_id"]: row["prediction_cutoff_at"] + pd.Timedelta(days=1)
        for _, row in df.iterrows()
    }
    val_start = df.loc[18, "prediction_cutoff_at"]
    # Push ALL class-1 rows in validation past test_start so validation retains only class 0
    test_start = df.loc[24, "prediction_cutoff_at"]
    for i in range(18, 24):
        if int(df.loc[i, "late_repayment"]) == 1:
            known_map[df.loc[i, "debt_id"]] = test_start + pd.Timedelta(days=10)

    with pytest.raises(ValueError, match="does not contain both classes"):
        chronological_train_val_test_split(
            df,
            outcome_known_at_map=known_map,
            evaluation_as_of_date=test_start + pd.Timedelta(days=30),
        )


def test_compute_outcome_known_at_map_uses_recorded_time_for_settled_and_deadline_for_unsettled() -> None:
    debts = pd.DataFrame(
        [
            {
                "debt_id": "D-SET",
                "shop_ref": "S1",
                "customer_ref": "C1",
                "amount": 500.0,
                "status": "settled",
                "created_at": pd.Timestamp("2026-01-01T00:00:00Z"),
                "due_date": pd.Timestamp("2026-01-10T00:00:00Z"),
                "settled_at": pd.NaT,
            },
            {
                "debt_id": "D-OVR",
                "shop_ref": "S1",
                "customer_ref": "C1",
                "amount": 500.0,
                "status": "confirmed",
                "created_at": pd.Timestamp("2026-01-01T00:00:00Z"),
                "due_date": pd.Timestamp("2026-01-10T00:00:00Z"),
                "settled_at": pd.NaT,
            },
        ]
    )
    payments = pd.DataFrame(
        [
            {
                "payment_id": "P1",
                "debt_id": "D-SET",
                "shop_ref": "S1",
                "customer_ref": "C1",
                "amount": 500.0,
                "payment_method": "cash",
                "status": "completed",
                "created_at": pd.Timestamp("2026-01-12T08:00:00Z"),  # recorded late
                "paid_at": pd.Timestamp("2026-01-10T10:00:00Z"),     # paid on time
            }
        ]
    )
    known = compute_outcome_known_at_map(
        debts, payments, as_of_date="2026-01-31T00:00:00Z", grace_days=0
    )
    assert known["D-SET"] == pd.Timestamp("2026-01-12T08:00:00Z")
    assert known["D-OVR"] == pd.Timestamp("2026-01-10T18:29:59.999999Z")
