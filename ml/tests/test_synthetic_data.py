"""Tests for Phase 6B synthetic dataset generation, reproducibility, and safety."""

from __future__ import annotations

from pathlib import Path

import pandas as pd

from src.features import FEATURE_COLUMNS
from src.synthetic_data import (
    generate_and_save_synthetic_dataset,
    generate_synthetic_ledgers,
)
from src.validation import (
    ALLOWED_DEBT_COLUMNS,
    ALLOWED_PAYMENT_COLUMNS,
    load_and_validate_training_dataset_csv,
)


def test_synthetic_generator_is_reproducible_with_fixed_seed() -> None:
    d1, p1 = generate_synthetic_ledgers(
        seed=123, num_shops=2, customers_per_shop=4
    )
    d2, p2 = generate_synthetic_ledgers(
        seed=123, num_shops=2, customers_per_shop=4
    )
    pd.testing.assert_frame_equal(d1, d2)
    pd.testing.assert_frame_equal(p1, p2)


def test_synthetic_generator_produces_no_pii_or_hidden_target_columns() -> None:
    debts, payments = generate_synthetic_ledgers(
        seed=7, num_shops=2, customers_per_shop=5
    )
    assert set(debts.columns).issubset(ALLOWED_DEBT_COLUMNS)
    assert set(payments.columns).issubset(ALLOWED_PAYMENT_COLUMNS)
    assert "archetype" not in debts.columns
    assert "late_prob" not in debts.columns
    assert "is_late" not in debts.columns
    assert "cust_propensity" not in debts.columns
    assert debts["shop_ref"].str.startswith("SYN-SHOP-").all()
    assert debts["customer_ref"].str.startswith("SYN-CUST-").all()


def test_synthetic_dataset_passes_phase6a2_pipeline_and_has_both_classes(
    tmp_path: Path,
) -> None:
    summary = generate_and_save_synthetic_dataset(
        tmp_path, seed=42, num_shops=3, customers_per_shop=5
    )
    assert summary["synthetic"] is True
    assert summary["labeled_rows"] > 40
    assert set(summary["class_counts"].keys()) == {"0", "1"}

    training = load_and_validate_training_dataset_csv(
        summary["files"]["training_csv"], require_label=True
    )
    assert set(FEATURE_COLUMNS).issubset(training.columns)
    assert set(training["late_repayment"].unique()) == {0, 1}
