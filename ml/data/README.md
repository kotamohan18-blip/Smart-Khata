# Artificial Fixture Data Only

**IMPORTANT:** Every CSV file in this directory contains **100% ARTIFICIAL, HAND-CRAFTED FIXTURE DATA** created solely for automated schema validation and feature-pipeline testing in Phase 6A.

- None of these rows come from MongoDB or real Smart Khata customers/shops.
- No PII (names, phones, emails, shop names, addresses, or free-text notes) is included.
- Do **not** train a production model on these tiny fixture files or report accuracy metrics from them.
- Live Smart Khata MongoDB data currently has only 3 debts, 2 partial payments, and 0 settled/late labels, which is insufficient for model training.

## Files
- `sample_debts.csv` — artificial debt rows covering on-time settled, late settled, partial/overdue, right-censored, pending, disputed, and cancelled cases.
- `sample_payments.csv` — artificial payment rows corresponding to `sample_debts.csv` (includes partial, multiple, reversed, and post-cutoff payments to demonstrate cutoff handling).
- `sample_training_dataset.csv` — artificial pre-computed feature rows formatted for `load_and_validate_training_dataset_csv`.
- `synthetic/` — separately stored synthetic datasets generated for Phase 6B offline experimentation (`python -m src.run_experiment`).
