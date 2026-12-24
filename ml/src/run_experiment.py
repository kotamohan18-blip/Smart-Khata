"""End-to-end reproducible runner for Smart Khata Phase 6B synthetic experimentation.

Usage (from `ml/`):
    python -m src.run_experiment
    python -m src.run_experiment --skip-generate

Outputs (all clearly labeled SYNTHETIC — NOT real-world performance):
    ml/data/synthetic/*.csv
    ml/artifacts/*.joblib + metadata.json
    ml/reports/phase6b_synthetic_evaluation.json
    ml/reports/phase6b_synthetic_evaluation.md
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import joblib
import pandas as pd

from .evaluation import evaluate_model_splits
from .explainability import (
    FEATURE_GLOSSARY,
    compute_heldout_permutation_importance,
    extract_logistic_coefficients,
    extract_random_forest_importances,
)
from .features import FEATURE_COLUMNS
from .modeling import DEFAULT_RANDOM_STATE, train_models
from .split import (
    chronological_train_val_test_split,
    compute_outcome_known_at_map,
)
from .synthetic_data import (
    DEFAULT_AS_OF_DATE,
    DEFAULT_CUSTOMERS_PER_SHOP,
    DEFAULT_NUM_SHOPS,
    DEFAULT_OUTPUT_DIR,
    DEFAULT_SEED,
    generate_and_save_synthetic_dataset,
)
from .validation import (
    load_and_validate_debts_csv,
    load_and_validate_payments_csv,
    load_and_validate_training_dataset_csv,
)

ML_ROOT = Path(__file__).resolve().parent.parent
ARTIFACTS_DIR = ML_ROOT / "artifacts"
REPORTS_DIR = ML_ROOT / "reports"


def _select_model(evaluations: dict[str, Any]) -> tuple[str, str]:
    """Select between candidate models using held-out validation PR-AUC & F1 (never accuracy alone)."""
    candidates = ("logistic_regression", "random_forest")
    ranked = sorted(
        candidates,
        key=lambda name: (
            evaluations[name]["validation_at_0_50"]["pr_auc"] or 0.0,
            evaluations[name]["validation_at_selected_threshold"]["f1"],
            -(evaluations[name]["overfitting_check"]["train_minus_val_roc_auc"] or 0.0),
        ),
        reverse=True,
    )
    winner = ranked[0]
    other = ranked[1]
    w_val = evaluations[winner]["validation_at_0_50"]
    o_val = evaluations[other]["validation_at_0_50"]
    w_gap = evaluations[winner]["overfitting_check"]["train_minus_val_roc_auc"]
    o_gap = evaluations[other]["overfitting_check"]["train_minus_val_roc_auc"]

    justification = (
        f"Selected '{winner}' on synthetic held-out validation metrics: "
        f"PR-AUC={w_val['pr_auc']} vs {o_val['pr_auc']}, "
        f"ROC-AUC={w_val['roc_auc']} vs {o_val['roc_auc']}, "
        f"F1@0.50={w_val['f1']} vs {o_val['f1']}, "
        f"train-val ROC-AUC gap={w_gap} vs {o_gap}. "
        "Selection does NOT rely on accuracy alone and reflects synthetic data only."
    )
    return winner, justification


def _render_markdown_report(report: dict[str, Any]) -> str:
    ds = report["dataset"]
    raw_sp = report["split"]["raw_splits"]
    sp = report["split"]["splits"]
    pc = report["split"]["purged_counts"]
    ov = report["split"]["customer_overlap_note"]
    ev = report["evaluations"]
    ex = report["explainability"]

    lines = [
        "# Smart Khata Phase 6B — Synthetic ML Experimentation Report (Phase 6B.6 Temporal Corrections)",
        "",
        "> **DISCLAIMER (SYNTHETIC EXPERIMENTATION ONLY):** All datasets, metrics, confusion matrices, and feature importances below were produced strictly on **artificially generated synthetic data** (`seed={seed}`). They do **not** represent real-world Smart Khata customer behavior or production predictive accuracy. Feature importance and correlations do **not** establish causation.".format(
            seed=ds["seed"]
        ),
        "",
        "## 1. Synthetic Dataset Summary",
        f"- **Generated ledgers:** `{ds['total_debts_generated']}` debts, `{ds['total_payments_generated']}` payments across `{ds['distinct_shops']}` shops and `{ds['distinct_customers']}` customers",
        f"- **Labeled rows (post Phase 6A.2 + 6B.6 pipeline & validator):** `{ds['labeled_rows']}`",
        f"- **Excluded rows (non-target status / censored):** `{ds['excluded_rows']}` (`{ds['exclusion_counts']}`)",
        f"- **Class distribution (pre-purge):** `0 (on-time) = {ds['class_counts'].get('0', 0)}`, `1 (late) = {ds['class_counts'].get('1', 0)}` (`late rate = {ds['positive_rate_late']}`)",
        f"- **Observation cutoff (`as_of_date`):** `{ds['as_of_date']}` | `grace_days`: `{ds['grace_days']}` | `timezone`: `{ds['timezone_name']}`",
        f"- **Feature availability rule:** Completed payments included only when `created_at <= prediction_cutoff_at` (recorded-in-app time); target labels continue to use actual `paid_at` when available.",
        "",
        "## 2. Chronological Train / Validation / Test Split (with Label-Maturity Purge)",
        "| Split | Original Rows | Purged | Retained Rows | Retained On-time (0) | Retained Late (1) | Retained Late Rate | Cutoff Range (UTC) | Max `outcome_known_at` |",
        "|---|---:|---:|---:|---:|---:|---:|---|---|",
    ]
    purge_key = {
        "train": "train_purged",
        "validation": "validation_purged",
        "test": "test_purged",
    }
    for name in ("train", "validation", "test"):
        rs = raw_sp[name]
        s = sp[name]
        max_k = s["max_outcome_known_at"][:10] if s["max_outcome_known_at"] else "n/a"
        lines.append(
            f"| {name} | {rs['count']} | {pc[purge_key[name]]} | {s['count']} | "
            f"{s['class_0_on_time']} | {s['class_1_late']} | {s['late_rate']} | "
            f"`{s['min_cutoff_at'][:10]}` – `{s['max_cutoff_at'][:10]}` | `{max_k}` |"
        )
    lines.extend(
        [
            "",
            f"- **Total purged across splits:** `{pc['total_purged']}` (from `{report['split']['total_rows_before_purge']}` → `{report['split']['total_rows']}` retained rows)",
            f"- **Integrity checks:** `{report['split']['integrity_checks']}`",
            f"- **Customer overlap (retained):** train∩val=`{ov['train_and_val_shared_customers']}`, train∩test=`{ov['train_and_test_shared_customers']}`, unseen in test=`{ov['unseen_customers_in_test']}`",
            "",
            "## 3. Evaluation Metrics (Default Threshold = `0.50`)",
            "| Model | Split | Accuracy | Precision | Recall | F1 | ROC-AUC | PR-AUC | CM `[[TN,FP],[FN,TP]]` |",
            "|---|---|---:|---:|---:|---:|---:|---:|---|",
        ]
    )
    for model_name in ("baseline_dummy_prior", "logistic_regression", "random_forest"):
        for split_key, split_label in (
            ("validation_at_0_50", "val"),
            ("test_at_0_50", "test"),
        ):
            m = ev[model_name][split_key]
            lines.append(
                f"| `{model_name}` | {split_label} | {m['accuracy']} | {m['precision']} | "
                f"{m['recall']} | {m['f1']} | {m['roc_auc']} | {m['pr_auc']} | "
                f"`{m['confusion_matrix']['matrix']}` |"
            )

    lines.extend(
        [
            "",
            "## 4. Validation-Selected Thresholds (Maximizing Validation F1)",
            "| Model | Threshold | Test Precision | Test Recall | Test F1 | Test CM `[[TN,FP],[FN,TP]]` |",
            "|---|---:|---:|---:|---:|---|",
        ]
    )
    for model_name in ("logistic_regression", "random_forest"):
        t = ev[model_name]["validation_selected_threshold"]
        tm = ev[model_name]["test_at_selected_threshold"]
        lines.append(
            f"| `{model_name}` | {t} | {tm['precision']} | {tm['recall']} | {tm['f1']} | "
            f"`{tm['confusion_matrix']['matrix']}` |"
        )

    lines.extend(
        [
            "",
            "## 5. Overfitting Diagnostics (Train − Validation Gaps)",
            "| Model | Train ROC-AUC | Val ROC-AUC | ROC-AUC Gap | Train F1 | Val F1 | F1 Gap | Warning |",
            "|---|---:|---:|---:|---:|---:|---:|---|",
        ]
    )
    for model_name in ("logistic_regression", "random_forest"):
        tr = ev[model_name]["train_at_0_50"]
        va = ev[model_name]["validation_at_0_50"]
        oc = ev[model_name]["overfitting_check"]
        lines.append(
            f"| `{model_name}` | {tr['roc_auc']} | {va['roc_auc']} | {oc['train_minus_val_roc_auc']} | "
            f"{tr['f1']} | {va['f1']} | {oc['train_minus_val_f1']} | `{oc['overfitting_warning']}` |"
        )

    lines.extend(
        [
            "",
            "## 6. Selected Model",
            f"- **Winner:** `{report['selection']['selected_model']}`",
            f"- **Justification:** {report['selection']['justification']}",
            "",
            "## 7. Known Synthetic Limitation: Linear Log-Odds Data Generation",
            "- The synthetic generator samples repayment outcomes using an additive linear log-odds formula over debt amount, advance payment ratio, term length, and prior late rate (plus Gaussian noise and latent customer propensity). That functional form naturally favors linear models (`logistic_regression`) over tree-based ensembles (`random_forest`), so relative model ranking here should **not** be extrapolated to real Smart Khata data.",
            "",
            "## 8. Explainability (Correlations on Synthetic Data Only — Not Causation)",
            "### Top Logistic Regression Standardized Coefficients",
            "| Feature | Standardized Coef | Direction |",
            "|---|---:|---|",
        ]
    )
    for row in ex["logistic_regression_coefficients"][:8]:
        lines.append(
            f"| `{row['feature']}` | {row['standardized_coef']} | {row['direction']} |"
        )

    lines.extend(
        [
            "",
            "### Top Random Forest Impurity Importances",
            "| Feature | Importance |",
            "|---|---:|",
        ]
    )
    for row in ex["random_forest_impurity_importance"][:8]:
        lines.append(f"| `{row['feature']}` | {row['importance']} |")

    lines.extend(
        [
            "",
            "### Permutation Importance on Held-Out Validation Set (PR-AUC)",
            "| Feature | LR Mean Drop (Std) | RF Mean Drop (Std) |",
            "|---|---:|---:|",
        ]
    )
    rf_perm = {
        r["feature"]: r for r in ex["random_forest_permutation_importance_val"]
    }
    for row in ex["logistic_regression_permutation_importance_val"]:
        r2 = rf_perm[row["feature"]]
        lines.append(
            f"| `{row['feature']}` | {row['importance_mean']} ({row['importance_std']}) | "
            f"{r2['importance_mean']} ({r2['importance_std']}) |"
        )

    return "\n".join(lines) + "\n"


def run_experiment(
    *,
    seed: int = DEFAULT_SEED,
    num_shops: int = DEFAULT_NUM_SHOPS,
    customers_per_shop: int = DEFAULT_CUSTOMERS_PER_SHOP,
    as_of_date: str = DEFAULT_AS_OF_DATE,
    grace_days: int = 0,
    output_data_dir: Path = DEFAULT_OUTPUT_DIR,
    artifacts_dir: Path = ARTIFACTS_DIR,
    reports_dir: Path = REPORTS_DIR,
    skip_generate: bool = False,
) -> dict[str, Any]:
    """Run full Phase 6B.1–6B.6 offline synthetic experiment and persist artifacts/reports."""
    if skip_generate:
        debts_csv = output_data_dir / "synthetic_debts.csv"
        payments_csv = output_data_dir / "synthetic_payments.csv"
        training_csv = output_data_dir / "synthetic_training_dataset.csv"
        debts_valid = load_and_validate_debts_csv(debts_csv)
        payments_valid = load_and_validate_payments_csv(payments_csv)
        training_df = load_and_validate_training_dataset_csv(
            training_csv, require_label=True
        )
        class_counts = (
            training_df["late_repayment"].value_counts().sort_index().to_dict()
        )
        excluded_count = int(len(debts_valid) - len(training_df))
        excluded_status_counts = (
            debts_valid[
                debts_valid["status"].isin(
                    ["pending_confirmation", "disputed", "cancelled"]
                )
            ]["status"]
            .value_counts()
            .to_dict()
        )
        dataset_summary = {
            "synthetic": True,
            "seed": seed,
            "as_of_date": as_of_date,
            "grace_days": grace_days,
            "timezone_name": "Asia/Kolkata",
            "files": {
                "debts_csv": str(debts_csv),
                "payments_csv": str(payments_csv),
                "training_csv": str(training_csv),
            },
            "total_debts_generated": int(len(debts_valid)),
            "total_payments_generated": int(len(payments_valid)),
            "labeled_rows": int(len(training_df)),
            "excluded_rows": excluded_count,
            "exclusion_counts": {
                str(k): int(v) for k, v in excluded_status_counts.items()
            },
            "class_counts": {str(k): int(v) for k, v in class_counts.items()},
            "positive_rate_late": round(
                float(training_df["late_repayment"].mean()), 4
            ),
            "distinct_shops": int(training_df["shop_ref"].nunique()),
            "distinct_customers": int(training_df["customer_ref"].nunique()),
        }
    else:
        dataset_summary = generate_and_save_synthetic_dataset(
            output_data_dir,
            seed=seed,
            num_shops=num_shops,
            customers_per_shop=customers_per_shop,
            as_of_date=as_of_date,
            grace_days=grace_days,
        )
        debts_valid = load_and_validate_debts_csv(dataset_summary["files"]["debts_csv"])
        payments_valid = load_and_validate_payments_csv(
            dataset_summary["files"]["payments_csv"]
        )
        training_df = load_and_validate_training_dataset_csv(
            dataset_summary["files"]["training_csv"], require_label=True
        )

    outcome_known_at_map = compute_outcome_known_at_map(
        debts_valid,
        payments_valid,
        as_of_date=as_of_date,
        grace_days=grace_days,
    )
    split = chronological_train_val_test_split(
        training_df,
        outcome_known_at_map=outcome_known_at_map,
        evaluation_as_of_date=as_of_date,
    )

    models = train_models(split.train_df, random_state=seed)

    evaluations = {
        "baseline_dummy_prior": evaluate_model_splits(
            models["baseline_dummy_prior"],
            train_df=split.train_df,
            val_df=split.val_df,
            test_df=split.test_df,
            is_baseline=True,
        ),
        "logistic_regression": evaluate_model_splits(
            models["logistic_regression"],
            train_df=split.train_df,
            val_df=split.val_df,
            test_df=split.test_df,
        ),
        "random_forest": evaluate_model_splits(
            models["random_forest"],
            train_df=split.train_df,
            val_df=split.val_df,
            test_df=split.test_df,
        ),
    }

    selected_model, justification = _select_model(evaluations)

    explainability = {
        "disclaimer": (
            "Feature importance and synthetic correlations do NOT establish causation "
            "or real-world Smart Khata repayment drivers."
        ),
        "logistic_regression_coefficients": extract_logistic_coefficients(
            models["logistic_regression"]
        ),
        "random_forest_impurity_importance": extract_random_forest_importances(
            models["random_forest"]
        ),
        "logistic_regression_permutation_importance_val": compute_heldout_permutation_importance(
            models["logistic_regression"], split.val_df, random_state=seed
        ),
        "random_forest_permutation_importance_val": compute_heldout_permutation_importance(
            models["random_forest"], split.val_df, random_state=seed
        ),
        "feature_glossary": {k: FEATURE_GLOSSARY[k] for k in FEATURE_COLUMNS},
    }

    artifacts_dir.mkdir(parents=True, exist_ok=True)
    reports_dir.mkdir(parents=True, exist_ok=True)

    artifact_paths: dict[str, str] = {}
    for name, pipe in models.items():
        if name == "baseline_dummy_prior":
            continue
        out_file = artifacts_dir / f"{name}_synthetic_phase6b.joblib"
        joblib.dump(pipe, out_file)
        artifact_paths[name] = str(out_file)

    metadata = {
        "synthetic_experiment_only": True,
        "phase": "6B.6",
        "seed": seed,
        "feature_columns": list(FEATURE_COLUMNS),
        "feature_availability_rule": "created_at <= prediction_cutoff_at",
        "label_maturity_purged": True,
        "selected_model": selected_model,
        "selected_threshold_validation": evaluations[selected_model][
            "validation_selected_threshold"
        ],
        "artifacts": artifact_paths,
        "warning": (
            "DO NOT deploy these synthetic artifacts to production or claim "
            "real-world Smart Khata prediction accuracy."
        ),
    }
    (artifacts_dir / "metadata.json").write_text(
        json.dumps(metadata, indent=2), encoding="utf-8"
    )

    report = {
        "synthetic_experiment_only": True,
        "phase": "6B.6",
        "disclaimer": (
            "Synthetic offline experimentation only. Metrics do NOT represent "
            "real-world Smart Khata repayment prediction performance."
        ),
        "dataset": dataset_summary,
        "split": split.summary,
        "evaluations": evaluations,
        "selection": {
            "selected_model": selected_model,
            "justification": justification,
        },
        "explainability": explainability,
        "artifacts": artifact_paths,
    }

    json_report = reports_dir / "phase6b_synthetic_evaluation.json"
    md_report = reports_dir / "phase6b_synthetic_evaluation.md"
    json_report.write_text(json.dumps(report, indent=2), encoding="utf-8")
    md_report.write_text(_render_markdown_report(report), encoding="utf-8")

    return report


def main() -> None:
    skip_generate = "--skip-generate" in sys.argv[1:]
    report = run_experiment(skip_generate=skip_generate)
    print(json.dumps(report["selection"], indent=2))
    print(
        f"Saved synthetic dataset, artifacts, and reports under {ML_ROOT}"
    )


if __name__ == "__main__":
    main()
