# Smart Khata Phase 6B — Synthetic ML Experimentation Report (Phase 6B.6 Temporal Corrections)

> **DISCLAIMER (SYNTHETIC EXPERIMENTATION ONLY):** All datasets, metrics, confusion matrices, and feature importances below were produced strictly on **artificially generated synthetic data** (`seed=42`). They do **not** represent real-world Smart Khata customer behavior or production predictive accuracy. Feature importance and correlations do **not** establish causation.

## 1. Synthetic Dataset Summary
- **Generated ledgers:** `1816` debts, `2595` payments across `20` shops and `180` customers
- **Labeled rows (post Phase 6A.2 + 6B.6 pipeline & validator):** `1673`
- **Excluded rows (non-target status / censored):** `143` (`{'pending_confirmation': 53, 'disputed': 46, 'cancelled': 44}`)
- **Class distribution (pre-purge):** `0 (on-time) = 1084`, `1 (late) = 589` (`late rate = 0.3521`)
- **Observation cutoff (`as_of_date`):** `2026-08-31T23:59:59Z` | `grace_days`: `0` | `timezone`: `Asia/Kolkata`
- **Feature availability rule:** Completed payments included only when `created_at <= prediction_cutoff_at` (recorded-in-app time); target labels continue to use actual `paid_at` when available.

## 2. Chronological Train / Validation / Test Split (with Label-Maturity Purge)
| Split | Original Rows | Purged | Retained Rows | Retained On-time (0) | Retained Late (1) | Retained Late Rate | Cutoff Range (UTC) | Max `outcome_known_at` |
|---|---:|---:|---:|---:|---:|---:|---|---|
| train | 1004 | 70 | 934 | 633 | 301 | 0.3223 | `2025-01-05` – `2025-08-10` | `2025-08-13` |
| validation | 334 | 54 | 280 | 197 | 83 | 0.2964 | `2025-08-13` – `2025-10-31` | `2025-11-03` |
| test | 335 | 0 | 335 | 218 | 117 | 0.3493 | `2025-11-03` – `2026-06-30` | `2026-07-17` |

- **Total purged across splits:** `124` (from `1673` → `1549` retained rows)
- **Integrity checks:** `{'disjoint_debt_ids': True, 'train_max_le_val_min_cutoff': True, 'val_max_le_test_min_cutoff': True, 'all_splits_have_both_classes': True, 'train_labels_mature_by_val_start': True, 'val_labels_mature_by_test_start': True, 'test_labels_mature_by_as_of': True}`
- **Customer overlap (retained):** train∩val=`157`, train∩test=`109`, unseen in test=`0`

## 3. Evaluation Metrics (Default Threshold = `0.50`)
| Model | Split | Accuracy | Precision | Recall | F1 | ROC-AUC | PR-AUC | CM `[[TN,FP],[FN,TP]]` |
|---|---|---:|---:|---:|---:|---:|---:|---|
| `baseline_dummy_prior` | val | 0.7036 | 0.0 | 0.0 | 0.0 | 0.5 | 0.2964 | `[[197, 0], [83, 0]]` |
| `baseline_dummy_prior` | test | 0.6507 | 0.0 | 0.0 | 0.0 | 0.5 | 0.3493 | `[[218, 0], [117, 0]]` |
| `logistic_regression` | val | 0.7393 | 0.5658 | 0.5181 | 0.5409 | 0.7877 | 0.5989 | `[[164, 33], [40, 43]]` |
| `logistic_regression` | test | 0.7552 | 0.7612 | 0.4359 | 0.5543 | 0.8178 | 0.656 | `[[202, 16], [66, 51]]` |
| `random_forest` | val | 0.6821 | 0.47 | 0.5663 | 0.5137 | 0.7415 | 0.5634 | `[[144, 53], [36, 47]]` |
| `random_forest` | test | 0.7313 | 0.6047 | 0.6667 | 0.6341 | 0.803 | 0.6528 | `[[167, 51], [39, 78]]` |

## 4. Validation-Selected Thresholds (Maximizing Validation F1)
| Model | Threshold | Test Precision | Test Recall | Test F1 | Test CM `[[TN,FP],[FN,TP]]` |
|---|---:|---:|---:|---:|---|
| `logistic_regression` | 0.4 | 0.7048 | 0.6325 | 0.6667 | `[[187, 31], [43, 74]]` |
| `random_forest` | 0.45 | 0.5434 | 0.8034 | 0.6483 | `[[139, 79], [23, 94]]` |

## 5. Overfitting Diagnostics (Train − Validation Gaps)
| Model | Train ROC-AUC | Val ROC-AUC | ROC-AUC Gap | Train F1 | Val F1 | F1 Gap | Warning |
|---|---:|---:|---:|---:|---:|---:|---|
| `logistic_regression` | 0.7656 | 0.7877 | -0.0221 | 0.6051 | 0.5409 | 0.0642 | `False` |
| `random_forest` | 0.8248 | 0.7415 | 0.0833 | 0.6509 | 0.5137 | 0.1372 | `True` |

## 6. Selected Model
- **Winner:** `logistic_regression`
- **Justification:** Selected 'logistic_regression' on synthetic held-out validation metrics: PR-AUC=0.5989 vs 0.5634, ROC-AUC=0.7877 vs 0.7415, F1@0.50=0.5409 vs 0.5137, train-val ROC-AUC gap=-0.0221 vs 0.0833. Selection does NOT rely on accuracy alone and reflects synthetic data only.

## 7. Known Synthetic Limitation: Linear Log-Odds Data Generation
- The synthetic generator samples repayment outcomes using an additive linear log-odds formula over debt amount, advance payment ratio, term length, and prior late rate (plus Gaussian noise and latent customer propensity). That functional form naturally favors linear models (`logistic_regression`) over tree-based ensembles (`random_forest`), so relative model ranking here should **not** be extrapolated to real Smart Khata data.

## 8. Explainability (Correlations on Synthetic Data Only — Not Causation)
### Top Logistic Regression Standardized Coefficients
| Feature | Standardized Coef | Direction |
|---|---:|---|
| `repayment_ratio_at_cutoff` | -0.5802 | decreases_late_risk |
| `previous_late_repayment_rate` | 0.3581 | increases_late_risk |
| `previous_on_time_repayment_rate` | -0.3581 | decreases_late_risk |
| `previous_settled_debt_count` | -0.3478 | decreases_late_risk |
| `repayment_term_days` | -0.2853 | decreases_late_risk |
| `days_until_due` | 0.2184 | increases_late_risk |
| `outstanding_balance_at_cutoff` | 0.1725 | increases_late_risk |
| `debt_amount` | 0.1722 | increases_late_risk |

### Top Random Forest Impurity Importances
| Feature | Importance |
|---|---:|
| `repayment_ratio_at_cutoff` | 0.1745 |
| `previous_on_time_repayment_rate` | 0.1269 |
| `previous_late_repayment_rate` | 0.123 |
| `outstanding_balance_at_cutoff` | 0.1147 |
| `debt_amount` | 0.1046 |
| `amount_paid_at_cutoff` | 0.0976 |
| `payment_count_at_cutoff` | 0.0762 |
| `previous_settled_debt_count` | 0.0662 |

### Permutation Importance on Held-Out Validation Set (PR-AUC)
| Feature | LR Mean Drop (Std) | RF Mean Drop (Std) |
|---|---:|---:|
| `repayment_term_days` | 0.053 (0.0107) | -0.0105 (0.0028) |
| `previous_late_repayment_rate` | 0.0523 (0.0176) | 0.0652 (0.0304) |
| `previous_on_time_repayment_rate` | 0.0523 (0.0176) | 0.058 (0.0277) |
| `repayment_ratio_at_cutoff` | 0.0519 (0.0236) | 0.0178 (0.018) |
| `previous_settled_debt_count` | 0.0197 (0.0176) | 0.0182 (0.0251) |
| `payment_count_at_cutoff` | 0.0016 (0.0058) | -0.0094 (0.0119) |
| `amount_paid_at_cutoff` | -0.0016 (0.002) | -0.001 (0.0125) |
| `days_until_due` | -0.0346 (0.0131) | -0.0193 (0.0032) |
| `debt_amount` | -0.0501 (0.0143) | -0.0043 (0.0076) |
| `outstanding_balance_at_cutoff` | -0.0506 (0.0154) | -0.0063 (0.0087) |
