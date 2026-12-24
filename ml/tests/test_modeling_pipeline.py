"""Tests for Phase 6B modeling pipelines, evaluation metrics, explainability, and reproducibility."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from src.evaluation import (
    compute_classification_metrics,
    evaluate_model_splits,
    evaluate_threshold_sweep,
    select_best_f1_threshold,
)
from src.explainability import (
    compute_heldout_permutation_importance,
    extract_logistic_coefficients,
    extract_random_forest_importances,
)
from src.features import FEATURE_COLUMNS
from src.modeling import (
    get_preprocessed_feature_names,
    train_models,
)
from src.split import chronological_train_val_test_split


def _make_synthetic_feature_frame(n: int = 180, seed: int = 42) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    start = pd.Timestamp("2025-01-01T00:00:00Z")
    rows = []
    for i in range(n):
        created = start + pd.Timedelta(days=i * 2)
        term = float(rng.choice([10, 15, 30, 45]))
        due = created + pd.Timedelta(days=term)
        cutoff = created + pd.Timedelta(days=term * 0.4)
        amt = float(rng.integers(500, 10000))
        ratio = float(rng.uniform(0.0, 0.7))
        paid = round(amt * ratio, 2)
        count = 0 if paid == 0 else 1
        prev_cnt = int(rng.integers(0, 6))
        if prev_cnt == 0:
            prev_late = np.nan
            prev_on_time = np.nan
        else:
            prev_late = round(float(rng.integers(0, prev_cnt + 1)) / prev_cnt, 6)
            prev_on_time = round(1.0 - prev_late, 6)

        risk = (amt / 10000.0) - ratio + (0.0 if np.isnan(prev_late) else prev_late)
        label = int(rng.random() < (1.0 / (1.0 + np.exp(-2.0 * (risk - 0.5)))))
        rows.append(
            {
                "debt_id": f"SYN-M-{i:04d}",
                "shop_ref": f"SYN-S-{i % 4:02d}",
                "customer_ref": f"SYN-C-{i % 20:02d}",
                "created_at": created,
                "due_date": due,
                "prediction_cutoff_at": cutoff,
                "debt_amount": amt,
                "repayment_term_days": term,
                "payment_count_at_cutoff": count,
                "amount_paid_at_cutoff": paid,
                "outstanding_balance_at_cutoff": round(amt - paid, 2),
                "repayment_ratio_at_cutoff": round(paid / amt, 6),
                "days_until_due": round((due - cutoff).total_seconds() / 86400.0, 4),
                "previous_settled_debt_count": prev_cnt,
                "previous_late_repayment_rate": prev_late,
                "previous_on_time_repayment_rate": prev_on_time,
                "late_repayment": label,
            }
        )
    return pd.DataFrame(rows)


def test_models_train_with_missing_rate_indicators_and_no_leakage() -> None:
    df = _make_synthetic_feature_frame(180, seed=42)
    split = chronological_train_val_test_split(df)

    # Confirm cold-start NaN rows exist in train
    assert split.train_df["previous_late_repayment_rate"].isna().any()

    models = train_models(split.train_df, random_state=42)
    lr = models["logistic_regression"]
    rf = models["random_forest"]

    lr_names = get_preprocessed_feature_names(lr)
    assert "is_missing__previous_late_repayment_rate" in lr_names
    assert "is_missing__previous_on_time_repayment_rate" in lr_names
    # Base 10 features + 2 missingness indicators
    assert len(lr_names) == 12

    # Imputer median MUST equal strictly training-split median (not full dataset!)
    train_median_late = split.train_df["previous_late_repayment_rate"].median()
    imputer_stats = lr.named_steps["imputer"].statistics_
    late_idx = FEATURE_COLUMNS.index("previous_late_repayment_rate")
    assert imputer_stats[late_idx] == pytest.approx(train_median_late)

    # Reproducibility: identical seed produces identical probabilities
    models_repeat = train_models(split.train_df, random_state=42)
    x_test = split.test_df[list(FEATURE_COLUMNS)].astype(float)
    np.testing.assert_allclose(
        lr.predict_proba(x_test),
        models_repeat["logistic_regression"].predict_proba(x_test),
    )
    np.testing.assert_allclose(
        rf.predict_proba(x_test),
        models_repeat["random_forest"].predict_proba(x_test),
    )


def test_evaluation_metrics_confusion_matrix_and_threshold_sweep() -> None:
    y_true = np.array([0, 0, 1, 1, 1, 0])
    y_prob = np.array([0.1, 0.4, 0.45, 0.8, 0.9, 0.6])

    m = compute_classification_metrics(y_true, y_prob, threshold=0.50)
    assert m["confusion_matrix"]["matrix"] == [[2, 1], [1, 2]]
    assert m["accuracy"] == pytest.approx(4 / 6, abs=1e-4)
    assert m["precision"] == pytest.approx(2 / 3, abs=1e-4)
    assert m["recall"] == pytest.approx(2 / 3, abs=1e-4)
    assert m["f1"] == pytest.approx(2 / 3, abs=1e-4)
    assert m["roc_auc"] is not None
    assert m["pr_auc"] is not None

    sweep = evaluate_threshold_sweep(y_true, y_prob, thresholds=(0.40, 0.50, 0.70))
    assert len(sweep) == 3
    best_t = select_best_f1_threshold(sweep)
    assert best_t in (0.40, 0.50, 0.70)


def test_evaluate_splits_and_explainability_outputs() -> None:
    df = _make_synthetic_feature_frame(180, seed=7)
    split = chronological_train_val_test_split(df)
    models = train_models(split.train_df, random_state=7)

    eval_lr = evaluate_model_splits(
        models["logistic_regression"],
        train_df=split.train_df,
        val_df=split.val_df,
        test_df=split.test_df,
    )
    assert "validation_threshold_sweep" in eval_lr
    assert "test_at_selected_threshold" in eval_lr
    assert "overfitting_check" in eval_lr

    coefs = extract_logistic_coefficients(models["logistic_regression"])
    assert len(coefs) == 12
    assert all("direction" in r and "description" in r for r in coefs)

    rf_imp = extract_random_forest_importances(models["random_forest"])
    assert len(rf_imp) == 12
    assert sum(r["importance"] for r in rf_imp) == pytest.approx(1.0, abs=1e-2)

    perm = compute_heldout_permutation_importance(
        models["logistic_regression"], split.val_df, n_repeats=5, random_state=7
    )
    assert len(perm) == len(FEATURE_COLUMNS)
    assert {r["feature"] for r in perm} == set(FEATURE_COLUMNS)
