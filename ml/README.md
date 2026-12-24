# Smart Khata ML Data Foundation (Phase 6A / 6A.2)

This directory contains the offline **data validation, labeling, and point-in-time feature engineering foundation** for Smart Khata's planned AI Repayment Intelligence module.

> **Important:** Live Smart Khata MongoDB currently contains only 3 debts, 2 partial payments, and zero settled/late repayment labels. **No model has been trained yet**, and this phase reports **zero accuracy or performance claims**. All CSV files under `ml/data/` are **100% artificial fixtures** used only for automated testing.

## Project Structure

```text
ml/
├── data/
│   ├── README.md
│   ├── sample_debts.csv              # Artificial test fixture
│   ├── sample_payments.csv           # Artificial test fixture
│   └── sample_training_dataset.csv   # Artificial pre-computed feature fixture
├── src/
│   ├── __init__.py
│   ├── validation.py                 # Strict allowlists, INR/type/date checks, PII guardrails
│   ├── labeling.py                   # Asia/Kolkata EOD deadline & `late_repayment` target
│   └── features.py                   # Point-in-time feature builder with zero leakage
├── tests/
│   ├── __init__.py
│   ├── test_validation.py
│   ├── test_labeling.py
│   └── test_features.py
├── requirements.txt
└── README.md
```

This package has **no database drivers** and never connects directly to production MongoDB.

## Units & Precision
- External CSV/DataFrame monetary amounts (`amount`, `debt_amount`, `amount_paid_at_cutoff`, `outstanding_balance_at_cutoff`) are in **INR (rupees)** with **at most 2 decimal places** (`>2` decimal places are strictly rejected — never silently rounded).
- Internal balance and settlement calculations use **exact integer paise** (`1 INR = 100 paise`).

## Strict Column Allowlists & PII Protection
Every validator enforces an exact **column allowlist** (not a denylist). Any unexpected column — including personal data (`cust_name`, `mob`, `owner_mobile`, `whatsapp_number`, `customer_addr`, `pan_number`, `aadhar_number`), credentials, or free-text fields (`description`, `note`) — is rejected with `DatasetValidationError`:

- **Debts CSV (`ALLOWED_DEBT_COLUMNS`):** required `debt_id`, `shop_ref`, `customer_ref`, `amount`, `status`, `created_at`, `due_date`; optional `confirmed_at`, `settled_at`, `prediction_cutoff_at`.
- **Payments CSV (`ALLOWED_PAYMENT_COLUMNS`):** required `payment_id`, `debt_id`, `shop_ref`, `customer_ref`, `amount`, `payment_method`, `status`, `created_at`; optional `paid_at`.
- **Training CSV (`ALLOWED_TRAINING_COLUMNS`):** `debt_id`, `shop_ref`, `customer_ref`, `created_at`, `due_date`, `prediction_cutoff_at`, all 10 feature columns, and `late_repayment` (when `require_label=True`).

Identifier columns (`debt_id`, `payment_id`, `shop_ref`, `customer_ref`) also reject email addresses and Indian mobile numbers — including formatted variants (`+91 98765 43210`, `98765-43210`, `98765 43210`, `09876543210`, `(98765) 43210`). Valid 24-hex MongoDB ObjectIds are explicitly exempted so hex strings containing 10 consecutive digits are never falsely rejected.

## Target Label Definition: `late_repayment`

### Deadline Convention (`Asia/Kolkata`)
Smart Khata stores date-only due dates (`YYYY-MM-DD`). For the current India-focused application, `compute_repayment_deadline(due_date, grace_days=0, timezone_name="Asia/Kolkata")` defines the repayment deadline as:
- **End of `due_date` in `Asia/Kolkata` (`23:59:59.999999+05:30`) + `grace_days` calendar days**, converted to **UTC** for all comparisons.
- A payment made anytime on the due date is **on time (`0`)** when `grace_days=0`.
- A payment made anytime on the last grace-period day is **on time (`0`)**.
- Any payment strictly after that instant (e.g., `00:00:00 IST` the following day) is **late (`1`)**.
- *Future multi-timezone note:* supporting shops outside India requires storing a per-shop IANA timezone field on the `Shop` model and passing it via `timezone_name`.

### Cumulative Settlement Timestamp
When a debt has multiple `completed` payments, they are sorted chronologically by `(_effective_ts, payment_id)` (preferring `paid_at` over `created_at`), and `settlement_at` is the timestamp of the payment at which the **cumulative completed total in integer paise first reaches `debt.amount`**. Reversed payments are excluded.

### Binary Label Rules
- **`0` (on-time):** Fully settled with `settlement_at <= deadline_at` and `settlement_at <= as_of_date`.
- **`1` (late / delinquent):** Fully settled with `settlement_at > deadline_at`, **or** still unresolved when `as_of_date > deadline_at`.
- **Excluded (returned in `excluded_df`):** `pending_confirmation`, `cancelled`, `disputed`, and **right-censored** unresolved debts where `as_of_date <= deadline_at` (never labeled `0`).
- **Consistency:** A debt with `status == 'settled'` lacking both full completed payment history and `settled_at` raises an error rather than being silently censored. A debt with `status == 'confirmed'` whose completed payments already equal `debt.amount` is classified using its cumulative settlement timestamp.

## Data-Integrity & Cross-Table Rules
`build_feature_dataset()` rejects:
- Orphan payments (referencing nonexistent `debt_id`).
- Cross-shop or cross-customer payment mismatches.
- Payments timestamped earlier than their parent debt's `created_at`.
- Total completed payments exceeding `debt.amount`.
- Settled debts with incomplete payments or missing `settled_at` without payment history.
- Sub-paisa monetary amounts (`>2` decimal places).

`validate_training_dataset_df()` additionally cross-checks:
- Exact integer-paise balance equality (`amount_paid_at_cutoff + outstanding_balance_at_cutoff == debt_amount`) and `amount_paid_at_cutoff <= debt_amount`.
- `payment_count_at_cutoff == 0` iff `amount_paid_at_cutoff == 0`.
- `repayment_ratio_at_cutoff` matches `amount_paid_at_cutoff / debt_amount`.
- `days_until_due` matches `(due_date - prediction_cutoff_at)` in days.
- Historical rates are null/NaN when `previous_settled_debt_count == 0`, and populated summing to `1.0` when `previous_settled_debt_count > 0`.

## Prediction Cutoff, Leakage Prevention & Known Limitations
1. **No future payments:** Only `completed` payments with effective timestamp `<= prediction_cutoff_at` enter payment-progress features.
2. **No future confirmation timestamp:** `confirmed_at` is used as the term start only when `confirmed_at <= prediction_cutoff_at`; otherwise `created_at` is used.
3. **No target-debt or future-history leakage:** Historical customer stats exclude the target `debt_id`, other shops, and any debt not settled strictly before `prediction_cutoff_at`. `grace_days` is applied consistently to both target labels and historical customer rates.
4. **`default_cutoff`:** Used only when a debt row lacks `prediction_cutoff_at` (otherwise row cutoff takes precedence; if both are absent, falls back to `confirmed_at` or `created_at`).
5. **Known limitations (unchanged by design in Phase 6A.2):**
   - **Overdue unsettled prior debts:** Intentionally excluded from `previous_settled_debt_count` / `previous_late_repayment_rate` / `previous_on_time_repayment_rate` so those 10 features strictly measure settled history. A future feature phase may propose adding a separate `previous_overdue_unsettled_count` delinquency feature.
   - **Final status vs cutoff status:** Excluding `pending_confirmation`, `cancelled`, and `disputed` debts uses the debt's recorded status in `debts_df` because historical status-transition logs do not yet exist in MongoDB.
   - **`paid_at` availability:** `paid_at` is preferred over `created_at` when present, but the live `Payment` schema currently stores only `createdAt`.
   - **Public interface addition:** Optional `timezone_name: str = "Asia/Kolkata"` was added to `compute_repayment_deadline`, `label_debt`, and `build_feature_dataset` (backward-compatible default).

## Installation & Testing

Verified with **Python 3.12.10**:

```powershell
Set-Location "<project-root>\ml"
python -m pip install -r requirements.txt
python -m pytest -v
```

---

## Phase 6B — Offline Synthetic ML Experimentation

> **Warning:** Phase 6B runs strictly on **artificially generated synthetic data** (`seed=42`) saved under `ml/data/synthetic/`. Synthetic results do **not** represent real-world Smart Khata predictive accuracy, and feature importances / correlations do **not** establish causation. No FastAPI integration is included in this phase.

### Additional Structure
```text
ml/
├── data/synthetic/                   # Generated synthetic CSVs (separate from sample fixtures)
│   ├── README.md
│   ├── synthetic_debts.csv
│   ├── synthetic_payments.csv
│   └── synthetic_training_dataset.csv
├── src/
│   ├── synthetic_data.py             # Reproducible synthetic ledger generator (fixed seed)
│   ├── split.py                      # Strict chronological train/validation/test split
│   ├── modeling.py                   # Dummy baseline, Logistic Regression & Random Forest pipelines
│   ├── evaluation.py                 # Metrics, confusion matrix, threshold sweep, overfitting check
│   ├── explainability.py             # LR coefficients, RF importances, permutation importance
│   └── run_experiment.py             # End-to-end reproducible runner
├── artifacts/                        # Saved .joblib pipelines + metadata.json (synthetic only)
├── reports/                          # phase6b_synthetic_evaluation.{json,md}
└── tests/
    ├── test_synthetic_data.py
    ├── test_split.py
    └── test_modeling_pipeline.py
```

### Exact Commands to Reproduce
```powershell
Set-Location "<project-root>\ml"
python -m pip install -r requirements.txt
python -m src.run_experiment
python -m pytest -v
```

### Phase 6B.6 Temporal Evaluation Corrections
- **Prediction-time feature availability:** Completed payments enter cutoff features and prior settled customer history **only when recorded in Smart Khata** (`created_at <= prediction_cutoff_at`). Target outcome labeling (`late_repayment`) continues to use actual `paid_at` when present (falling back to `created_at`).
- **Cross-split label-maturity purging:**
  - Training rows must satisfy `outcome_known_at <= validation_start_cutoff`.
  - Validation rows must satisfy `outcome_known_at <= test_start_cutoff`.
  - Test rows must satisfy `outcome_known_at <= evaluation_as_of_date`.
  - Original, purged, and retained row counts and class distributions are reported in `phase6b_synthetic_evaluation.{json,md}`.
- **Synthetic linear-log-odds limitation:** Because the synthetic simulator generates repayment probabilities from an additive linear log-odds formula, linear models (`logistic_regression`) naturally align closely with the synthetic data-generating process compared to tree ensembles (`random_forest`). Do not generalize this synthetic ranking to real Smart Khata customer behavior.

---

## Phase 6C.1 — Standalone FastAPI Inference Service Foundation

> **Warning:** The loaded `logistic_regression` model artifact was trained **exclusively on synthetic data** (`Phase 6B.6`, `seed=42`). It is **not** a production credit-risk model and must not be represented as real-world Smart Khata prediction accuracy.

### Service Structure
```text
ml/src/api/
├── __init__.py
├── schemas.py          # Pydantic HealthResponse schema (no paths/secrets/exceptions)
├── model_loader.py     # Portable read-only artifact loader with strict contract validation
└── main.py             # Standalone FastAPI app exposing GET /health only
ml/tests/
├── test_model_loader.py
└── test_api_health.py
```

- Completely independent from MongoDB, Express, and the React frontend.
- Does **not** retrain the model on startup and does **not** fall back to another model if the selected artifact is missing.
- No `/predict` endpoint or Express integration is included in Phase 6C.1.

### Configuration (Optional Environment Variables)
Defaults resolve portably relative to `ml/artifacts/`:
- `ML_METADATA_PATH` — path to `metadata.json` (default: `ml/artifacts/metadata.json`)
- `ML_MODEL_ARTIFACT_PATH` — optional explicit path to the `.joblib` artifact (default: artifact basename resolved inside `metadata.json`'s parent directory, avoiding hardcoded machine-specific paths)

### Model Artifact Requirements
- Valid `metadata.json` with `selected_model == "logistic_regression"`, exact `feature_columns` matching `FEATURE_COLUMNS`, boolean `synthetic_experiment_only`, valid `phase`, and `selected_threshold_validation` in `(0, 1)`.
- Fitted scikit-learn `Pipeline` with steps `imputer` (`SimpleImputer`), `scaler` (`StandardScaler`), and `model` (`LogisticRegression`) matching the 10-feature contract.

### Start Service & Check `/health`
```powershell
Set-Location "<project-root>\ml"
python -m pip install -r requirements.txt
uvicorn src.api.main:app --host 127.0.0.1 --port 8000
```

Then request:
```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

Returns HTTP `200` when the synthetic Logistic Regression artifact loads cleanly (`status: "ok"`, `model_loaded: true`, `model_name: "logistic_regression"`, path-free `model_version`, `is_synthetic_model: true`, `synthetic_notice`, `feature_count: 10`, `selected_threshold: 0.4`), or HTTP `503` (`status: "unhealthy"`, `model_loaded: false`) without leaking filesystem paths or internal exceptions.

---

## Phase 6C.2 — Prediction API Schemas & Validation

No `POST /predict` endpoint or Express integration exists yet. Contracts live in `ml/src/api/schemas.py`.

### Request Contract (`PredictionRequest`)
Accepts **strictly** the 10 canonical `FEATURE_COLUMNS` (exact order, `extra="forbid"`, `strict=True`, `allow_inf_nan=False`). Rejects PII (`customer_name`, `phone`, `email`), IDs (`customer_id`, `shop_id`, `debt_id`), free text, client-selected models, and arbitrary threshold overrides.

1. `debt_amount` (`> 0`, finite INR, `<= 2` decimals)
2. `repayment_term_days` (`>= 0`, finite)
3. `payment_count_at_cutoff` (strict `int >= 0`)
4. `amount_paid_at_cutoff` (`>= 0`, finite INR, `<= 2` decimals, `<= debt_amount`)
5. `outstanding_balance_at_cutoff` (`>= 0`, finite INR, `<= 2` decimals; `paid + outstanding == debt_amount` in integer paise)
6. `repayment_ratio_at_cutoff` (`0.0 <= x <= 1.0`, finite; matches `amount_paid_at_cutoff / debt_amount` within `1e-4`)
7. `days_until_due` (finite float; negative when overdue)
8. `previous_settled_debt_count` (strict `int >= 0`)
9. `previous_late_repayment_rate` (explicit `null` when count `== 0`; otherwise finite `[0.0, 1.0]`)
10. `previous_on_time_repayment_rate` (explicit `null` when count `== 0`; otherwise finite `[0.0, 1.0]`, summing with late rate to `1.0`)

### Response Contract (`PredictionResponse`)
Fields: `prediction_probability` (`[0.0, 1.0]`), `prediction_label` (`0` or `1`), `risk_category`, `model_name`, `model_version`, `selected_threshold` (`0.40` from Phase 6B.6 validation metadata), `is_synthetic_model: true`, `warning`.

Documented advisory risk buckets (aligned to `selected_threshold = 0.40`):
- `low`: `0.00 <= probability < 0.25`
- `medium`: `0.25 <= probability < 0.40`
- `high`: `0.40 <= probability <= 1.00` (matches `prediction_label == 1`)

> **Advisory notice:** Scores are synthetic demonstration outputs only — not real creditworthiness assessments — and must **never** be used to automatically reject or restrict customers. Request feature values are not logged or persisted.

---

## Phase 6C.3 — `POST /predict` Inference Endpoint

Implemented in `ml/src/api/main.py` using the pre-loaded synthetic `logistic_regression` artifact (no per-request loading or retraining, no MongoDB, no logging/persistence of feature values, no Express integration yet).

- **Endpoint:** `POST /predict`
- **Input:** strict `PredictionRequest` (exact 10 canonical `FEATURE_COLUMNS`; no PII, IDs, model selector, or threshold override).
- **Output:** `PredictionResponse` with probability for verified class `1` (`classes_.index(1)`), `prediction_label` using metadata-selected threshold (`0.40`), advisory `risk_category`, path-free `model_version`, `is_synthetic_model: true`, and `warning`.
- **Status codes:** `200` (prediction), `422` (validation failure), `503` (model unavailable), `500` (safe generic inference error with no paths or tracebacks).

Example PowerShell call:
```powershell
$body = @{
  debt_amount = 2500.0
  repayment_term_days = 20.0
  payment_count_at_cutoff = 1
  amount_paid_at_cutoff = 500.0
  outstanding_balance_at_cutoff = 2000.0
  repayment_ratio_at_cutoff = 0.2
  days_until_due = 10.0
  previous_settled_debt_count = 3
  previous_late_repayment_rate = 0.666667
  previous_on_time_repayment_rate = 0.333333
} | ConvertTo-Json

Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/predict -ContentType "application/json" -Body $body
```

---

## Phase 6C.4 — Security, Reliability & Operational Hardening

- **Request body limit:** Streaming ASGI middleware (`RequestBodySizeLimitMiddleware`) rejects payloads exceeding `ML_MAX_REQUEST_BODY_BYTES` (default `16384` bytes / `16 KiB`) with HTTP `413` and invalid `Content-Length` headers with HTTP `400`.
- **Sanitized errors:** `RequestValidationError` returns `400` for malformed JSON and `422` for schema/domain errors with raw `input`/`ctx` stripped so PII or feature values are never echoed back. Unhandled errors return safe `500` with no paths or stack traces.
- **Artifact integrity:** `ML_EXPECTED_ARTIFACT_SHA256` optionally verifies exact SHA-256 digest **before** `joblib.load()` (pickle deserialization is unsafe on untrusted files). Artifact basename resolution refuses paths escaping `metadata.json`'s parent directory.
- **Operational defaults:** `debug=False`, no permissive CORS enabled, safe startup/shutdown/error logging without bodies/features/secrets/stack traces. Keep `--reload` disabled outside local development.
- **Deferred:** Authentication / shared-secret middleware will be added during the Express-to-FastAPI integration phase.

---

## Phase 6D.2 — Internal Service Authentication

`POST /predict` is protected by fail-closed shared-secret authentication:
- **Environment variable:** `ML_INTERNAL_API_KEY` (no hardcoded fallback).
- **Required header:** `X-Internal-ML-Key` (verified via constant-time `hmac.compare_digest` before Pydantic validation runs).
- **Behavior:**
  - Missing/empty `ML_INTERNAL_API_KEY` on the server → HTTP `503` (fail closed).
  - Missing, empty, whitespace-padded, or duplicate `X-Internal-ML-Key` header → HTTP `401`.
  - Wrong secret → HTTP `403`.
  - `GET /health` remains unauthenticated for operational health checks and reveals no secrets, paths, or sensitive configuration.
- Neither secrets nor incoming auth headers are logged or returned.
- Always bind FastAPI to loopback (`127.0.0.1`) or a private internal Docker network; never expose directly to public traffic or browsers.

Example authenticated call:
```powershell
$env:ML_INTERNAL_API_KEY = "replace-with-strong-random-secret"
uvicorn src.api.main:app --host 127.0.0.1 --port 8000

# In another terminal:
$headers = @{ "X-Internal-ML-Key" = $env:ML_INTERNAL_API_KEY }
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/predict -Headers $headers -ContentType "application/json" -Body $body
```
