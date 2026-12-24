"""Explainability helpers for Smart Khata Phase 6B synthetic models.

IMPORTANT: Feature importance, standardized coefficients, and synthetic
correlations DO NOT establish real-world causation.
"""

from __future__ import annotations

from typing import Any

from sklearn.inspection import permutation_importance
from sklearn.pipeline import Pipeline

from .features import FEATURE_COLUMNS
from .modeling import get_feature_matrix, get_preprocessed_feature_names

FEATURE_GLOSSARY: dict[str, str] = {
    "debt_amount": "Total INR value of the confirmed credit transaction.",
    "repayment_term_days": "Days from confirmation (or creation if unconfirmed at cutoff) until the due date.",
    "payment_count_at_cutoff": "Number of completed payments recorded on or before the prediction cutoff.",
    "amount_paid_at_cutoff": "Cumulative INR paid via completed payments on or before the cutoff.",
    "outstanding_balance_at_cutoff": "Remaining INR still owed at the prediction cutoff.",
    "repayment_ratio_at_cutoff": "Fraction of debt_amount already paid by the prediction cutoff (0 to 1).",
    "days_until_due": "Days remaining from prediction cutoff until due date (negative if already overdue).",
    "previous_settled_debt_count": "Prior settled debts for the same customer inside the same shop before cutoff.",
    "previous_late_repayment_rate": "Share of prior settled debts paid late (missing/null for cold-start customers).",
    "previous_on_time_repayment_rate": "Share of prior settled debts paid on time (missing/null for cold-start customers).",
    "is_missing__previous_late_repayment_rate": "Binary indicator: 1 when the customer had no prior settled debts at cutoff (cold start).",
    "is_missing__previous_on_time_repayment_rate": "Binary indicator: 1 when the customer had no prior settled debts at cutoff (cold start).",
}


def extract_logistic_coefficients(pipeline: Pipeline) -> list[dict[str, Any]]:
    """Extract standardized Logistic Regression coefficients sorted by absolute magnitude."""
    names = get_preprocessed_feature_names(pipeline)
    coefs = pipeline.named_steps["model"].coef_[0]

    rows = []
    for name, coef in zip(names, coefs):
        c_val = float(coef)
        rows.append(
            {
                "feature": name,
                "standardized_coef": round(c_val, 4),
                "abs_coef": round(abs(c_val), 4),
                "direction": (
                    "increases_late_risk" if c_val > 0 else "decreases_late_risk"
                ),
                "description": FEATURE_GLOSSARY.get(name, ""),
            }
        )
    return sorted(rows, key=lambda r: r["abs_coef"], reverse=True)


def extract_random_forest_importances(pipeline: Pipeline) -> list[dict[str, Any]]:
    """Extract Random Forest impurity-based feature importances sorted descending."""
    names = get_preprocessed_feature_names(pipeline)
    importances = pipeline.named_steps["model"].feature_importances_

    rows = [
        {
            "feature": name,
            "importance": round(float(imp), 4),
            "description": FEATURE_GLOSSARY.get(name, ""),
        }
        for name, imp in zip(names, importances)
    ]
    return sorted(rows, key=lambda r: r["importance"], reverse=True)


def compute_heldout_permutation_importance(
    pipeline: Pipeline,
    heldout_df,
    *,
    target_col: str = "late_repayment",
    scoring: str = "average_precision",
    n_repeats: int = 15,
    random_state: int = 42,
) -> list[dict[str, Any]]:
    """Compute permutation importance on held-out validation data across the 10 raw features."""
    x_val = get_feature_matrix(heldout_df)
    y_val = heldout_df[target_col].astype(int).to_numpy()

    perm = permutation_importance(
        pipeline,
        x_val,
        y_val,
        scoring=scoring,
        n_repeats=n_repeats,
        random_state=random_state,
        n_jobs=1,
    )

    rows = [
        {
            "feature": feat,
            "importance_mean": round(float(mean), 4),
            "importance_std": round(float(std), 4),
            "description": FEATURE_GLOSSARY.get(feat, ""),
        }
        for feat, mean, std in zip(
            FEATURE_COLUMNS, perm.importances_mean, perm.importances_std
        )
    ]
    return sorted(rows, key=lambda r: r["importance_mean"], reverse=True)
