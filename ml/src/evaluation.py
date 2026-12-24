"""Evaluation metrics, threshold analysis, and overfitting checks for Phase 6B.

Note: All metrics reported by this module on Phase 6B outputs describe
**synthetic experimentation ONLY** — never real-world Smart Khata performance.
"""

from __future__ import annotations

from typing import Any

import numpy as np
from sklearn.metrics import (
    accuracy_score,
    average_precision_score,
    confusion_matrix,
    f1_score,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.pipeline import Pipeline

from .modeling import get_feature_matrix

DEFAULT_THRESHOLDS = (0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70)
OVERFITTING_GAP_WARNING = 0.08


def compute_classification_metrics(
    y_true: np.ndarray,
    y_prob: np.ndarray,
    *,
    threshold: float = 0.50,
) -> dict[str, Any]:
    """Compute binary classification metrics and confusion matrix at `threshold`."""
    if not (0.0 < threshold < 1.0):
        raise ValueError("threshold must be strictly between 0 and 1")

    y_true_arr = np.asarray(y_true, dtype=int)
    y_prob_arr = np.asarray(y_prob, dtype=float)
    y_pred = (y_prob_arr >= threshold).astype(int)

    tn, fp, fn, tp = confusion_matrix(y_true_arr, y_pred, labels=[0, 1]).ravel()
    unique_classes = np.unique(y_true_arr)
    has_both = len(unique_classes) == 2

    roc_auc = float(roc_auc_score(y_true_arr, y_prob_arr)) if has_both else None
    pr_auc = float(average_precision_score(y_true_arr, y_prob_arr)) if has_both else None

    return {
        "threshold": round(float(threshold), 4),
        "sample_count": int(len(y_true_arr)),
        "actual_positive_rate": round(float(y_true_arr.mean()), 4),
        "predicted_positive_rate": round(float(y_pred.mean()), 4),
        "accuracy": round(float(accuracy_score(y_true_arr, y_pred)), 4),
        "precision": round(float(precision_score(y_true_arr, y_pred, zero_division=0)), 4),
        "recall": round(float(recall_score(y_true_arr, y_pred, zero_division=0)), 4),
        "f1": round(float(f1_score(y_true_arr, y_pred, zero_division=0)), 4),
        "roc_auc": round(roc_auc, 4) if roc_auc is not None else None,
        "pr_auc": round(pr_auc, 4) if pr_auc is not None else None,
        "confusion_matrix": {
            "tn": int(tn),
            "fp": int(fp),
            "fn": int(fn),
            "tp": int(tp),
            "matrix": [[int(tn), int(fp)], [int(fn), int(tp)]],
        },
    }


def evaluate_threshold_sweep(
    y_true: np.ndarray,
    y_prob: np.ndarray,
    thresholds: tuple[float, ...] = DEFAULT_THRESHOLDS,
) -> list[dict[str, Any]]:
    """Sweep probability thresholds on validation data to expose precision-recall trade-offs."""
    rows: list[dict[str, Any]] = []
    for t in thresholds:
        m = compute_classification_metrics(y_true, y_prob, threshold=t)
        rows.append(
            {
                "threshold": m["threshold"],
                "precision": m["precision"],
                "recall": m["recall"],
                "f1": m["f1"],
                "fp": m["confusion_matrix"]["fp"],
                "fn": m["confusion_matrix"]["fn"],
                "predicted_positive_rate": m["predicted_positive_rate"],
            }
        )
    return rows


def select_best_f1_threshold(sweep_rows: list[dict[str, Any]]) -> float:
    """Pick the threshold maximizing F1 on validation (tie-break: higher recall, closer to 0.5)."""
    best = max(
        sweep_rows,
        key=lambda r: (r["f1"], r["recall"], -abs(r["threshold"] - 0.5)),
    )
    return float(best["threshold"])


def evaluate_model_splits(
    model: Pipeline,
    *,
    train_df,
    val_df,
    test_df,
    target_col: str = "late_repayment",
    is_baseline: bool = False,
) -> dict[str, Any]:
    """Evaluate a fitted pipeline on train, validation, and final test splits."""
    x_train, y_train = get_feature_matrix(train_df), train_df[target_col].astype(int).to_numpy()
    x_val, y_val = get_feature_matrix(val_df), val_df[target_col].astype(int).to_numpy()
    x_test, y_test = get_feature_matrix(test_df), test_df[target_col].astype(int).to_numpy()

    p_train = model.predict_proba(x_train)[:, 1]
    p_val = model.predict_proba(x_val)[:, 1]
    p_test = model.predict_proba(x_test)[:, 1]

    train_m = compute_classification_metrics(y_train, p_train, threshold=0.50)
    val_m = compute_classification_metrics(y_val, p_val, threshold=0.50)
    test_m = compute_classification_metrics(y_test, p_test, threshold=0.50)

    roc_gap = (
        round(train_m["roc_auc"] - val_m["roc_auc"], 4)
        if train_m["roc_auc"] is not None and val_m["roc_auc"] is not None
        else None
    )
    pr_gap = (
        round(train_m["pr_auc"] - val_m["pr_auc"], 4)
        if train_m["pr_auc"] is not None and val_m["pr_auc"] is not None
        else None
    )
    f1_gap = round(train_m["f1"] - val_m["f1"], 4)

    result: dict[str, Any] = {
        "train_at_0_50": train_m,
        "validation_at_0_50": val_m,
        "test_at_0_50": test_m,
        "overfitting_check": {
            "train_minus_val_roc_auc": roc_gap,
            "train_minus_val_pr_auc": pr_gap,
            "train_minus_val_f1": f1_gap,
            "overfitting_warning": bool(
                (roc_gap is not None and roc_gap > OVERFITTING_GAP_WARNING)
                or f1_gap > OVERFITTING_GAP_WARNING
            ),
        },
    }

    if not is_baseline:
        sweep = evaluate_threshold_sweep(y_val, p_val)
        best_threshold = select_best_f1_threshold(sweep)
        result["validation_threshold_sweep"] = sweep
        result["validation_selected_threshold"] = best_threshold
        result["validation_at_selected_threshold"] = compute_classification_metrics(
            y_val, p_val, threshold=best_threshold
        )
        result["test_at_selected_threshold"] = compute_classification_metrics(
            y_test, p_test, threshold=best_threshold
        )

    return result
