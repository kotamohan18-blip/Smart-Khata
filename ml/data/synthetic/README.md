# Synthetic Experimentation Data Only

**IMPORTANT:** Every CSV in this directory was **artificially generated** by `ml/src/synthetic_data.py` (`seed=42`) strictly for **Phase 6B offline experimentation**.

- Zero records come from MongoDB or real Smart Khata customers/shops.
- Zero PII is included (synthetic IDs only: `SYN-SHOP-*`, `SYN-CUST-*`, `SYN-DEBT-*`, `SYN-PAY-*`).
- Latent simulator variables (customer archetype, hidden late propensity) are **never** exported or used as model features.
- Synthetic correlations do **not** represent real-world Smart Khata customer behavior.
- Kept strictly separate from the small Phase 6A hand-crafted unit-test fixtures (`../sample_*.csv`).

## Files
- `synthetic_debts.csv` — artificial chronological debt ledgers (`1,816` rows at `seed=42`).
- `synthetic_payments.csv` — artificial partial, final, and occasional reversed payments.
- `synthetic_training_dataset.csv` — Phase 6A.2 validated feature/label output (`1,673` labeled rows).
