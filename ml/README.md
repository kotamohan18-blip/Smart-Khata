# Smart Khata ML Advisory Service

This directory contains the offline repayment-risk ML experimentation pipeline and the standalone **FastAPI inference service** used by Smart Khata's optional advisory endpoint (`GET /api/debts/:debtId/repayment-advisory`).

> **Synthetic-Data Disclaimer:** The bundled model artifact (`logistic_regression_synthetic_phase6b.joblib`) was trained exclusively on **artificially generated synthetic data** (`seed=42`). Scores are demonstration outputs only — they do **not** reflect real-world repayment probability and must **never** be used for credit approval, customer eligibility, debt creation, or payment decisions.

---

## 1. What the ML Service Does

- Validates and engineers **10 strictly numeric, non-PII repayment features** from debt and payment histories (`ml/src/features.py`, `ml/src/validation.py`, `ml/src/labeling.py`).
- Serves a pre-trained **scikit-learn Logistic Regression** pipeline over HTTP via FastAPI (`ml/src/api/main.py`).
- Loads the model once during startup, validates metadata and optional SHA-256 integrity before `joblib.load()`, and never connects to MongoDB or stores request data.
- Operates strictly as an **optional internal service**; Smart Khata's core MERN application continues working normally if the ML service is offline.

---

## 2. Current Model & Artifact Status

Configuration lives in [`artifacts/metadata.json`](artifacts/metadata.json) using portable filenames (resolved relative to `metadata.json`'s parent directory in `src/api/model_loader.py`):

| File | Role | Git Status |
|---|---|---|
| `artifacts/metadata.json` | Canonical feature contract, `selected_model`, `selected_threshold_validation: 0.4`, `synthetic_experiment_only: true` | Tracked |
| `artifacts/logistic_regression_synthetic_phase6b.joblib` | **Served by FastAPI** (2.8 KB) | Tracked |
| `artifacts/random_forest_synthetic_phase6b.joblib` | Offline synthetic comparison artifact (not loaded by FastAPI) | Ignored locally via `.gitignore` |

Offline evaluation outputs are stored in `ml/reports/phase6b_synthetic_evaluation.json` and `ml/reports/phase6b_synthetic_evaluation.md`.

---

## 3. Synthetic Dataset Limitations

All datasets under `ml/data/` are **100% artificial fixtures**:
- `ml/data/sample_*.csv`: small unit-test fixtures.
- `ml/data/synthetic/synthetic_*.csv`: reproducible synthetic dataset generated with `seed=42` (`ml/src/synthetic_data.py`).

No real shopkeeper or customer records are used, and no real-world predictive accuracy is claimed.

---

## 4. FastAPI Endpoints

### `GET /health` (unauthenticated)
Operational health and model readiness check. Never exposes filesystem paths, secrets, or stack traces.
- **`200 OK`:** Model loaded (`status: "ok"`, `model_loaded: true`, `model_name: "logistic_regression"`, path-free `model_version`, `is_synthetic_model: true`, `synthetic_notice`, `feature_count: 10`, `selected_threshold: 0.4`).
- **`503 Service Unavailable`:** Model failed to load (`status: "unhealthy"`, `model_loaded: false`).

### `POST /predict` (protected by `X-Internal-ML-Key`)
Accepts strictly the **10 canonical numeric `FEATURE_COLUMNS`** (`extra="forbid"`, `strict=True`, `allow_inf_nan=False`). Rejects PII (`customer_name`, `phone`, `email`), IDs (`customer_id`, `shop_id`, `debt_id`), free text, model selectors, and threshold overrides.

1. `debt_amount` (`> 0`, finite INR, `<= 2` decimals)
2. `repayment_term_days` (`>= 0`, finite)
3. `payment_count_at_cutoff` (strict `int >= 0`)
4. `amount_paid_at_cutoff` (`>= 0`, finite INR, `<= 2` decimals, `<= debt_amount`)
5. `outstanding_balance_at_cutoff` (`>= 0`, finite INR, `<= 2` decimals; `paid + outstanding == debt_amount` in integer paise)
6. `repayment_ratio_at_cutoff` (`0.0 <= x <= 1.0`, finite; matches `amount_paid_at_cutoff / debt_amount` within `1e-4`)
7. `days_until_due` (finite float; negative when overdue)
8. `previous_settled_debt_count` (strict `int >= 0`)
9. `previous_late_repayment_rate` (`null` when count `== 0`; otherwise finite `[0.0, 1.0]`)
10. `previous_on_time_repayment_rate` (`null` when count `== 0`; otherwise finite `[0.0, 1.0]`, summing with late rate to `1.0`)

Response fields: `prediction_probability` (`[0.0, 1.0]`), `prediction_label` (`0` or `1` using threshold `0.4`), `risk_category` (`low` `< 0.25`, `medium` `0.25–<0.40`, `high` `>= 0.40`), `model_name`, `model_version`, `selected_threshold`, `is_synthetic_model: true`, and `warning`.

---

## 5. Authentication & How Express Communicates With FastAPI

- **`POST /predict` requires the `X-Internal-ML-Key` header**, compared against `ML_INTERNAL_API_KEY` using constant-time `hmac.compare_digest` **before** request validation runs.
- In Express, `backend/src/controllers/repaymentAdvisoryController.js` scopes the debt lookup to `req.shopId`, extracts the 10 non-PII features via `backend/src/services/mlFeatureService.js`, and calls `POST /predict` via `backend/src/services/mlClient.js` with `X-Internal-ML-Key` and a conservative timeout (`ML_TIMEOUT_MS`).
- In `docker-compose.prod.yml`, `ml` runs **only** on the internal Docker bridge network `ml_net` (`internal: true`) — zero host ports published, no access to MongoDB, and no outbound internet access.

---

## 6. Environment Configuration & Local Startup

See [`.env.example`](.env.example):
- `ML_INTERNAL_API_KEY` (**required**, fail-closed): shared secret matching `ML_INTERNAL_API_KEY` in `backend/.env`.
- `ML_MAX_REQUEST_BODY_BYTES` (optional, default `16384` bytes / `16 KiB`).
- `ML_METADATA_PATH` / `ML_MODEL_ARTIFACT_PATH` (optional overrides).
- `ML_EXPECTED_ARTIFACT_SHA256` (optional, recommended in production): lowercase 64-hex SHA-256 digest checked **before** `joblib.load()`. Because `joblib.load()` uses pickle deserialization (which can execute arbitrary code on untrusted files), always treat model artifacts as trusted build inputs and verify integrity via `ML_EXPECTED_ARTIFACT_SHA256` before loading.

### Start locally with a virtual environment

> **Environment loading note:** `docker-compose.prod.yml` loads `ml/.env` via its `env_file` configuration. Running FastAPI locally with `uvicorn` does **not** automatically read `ml/.env` (no `python-dotenv` dependency), so `ML_INTERNAL_API_KEY` must be exported in the shell environment. Keep `uvicorn --reload` restricted to local development — do not enable it in production.

**Windows PowerShell:**
```powershell
Set-Location "<project-root>\ml"
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
$env:ML_INTERNAL_API_KEY = "replace-with-random-secret-matching-backend"
uvicorn src.api.main:app --host 127.0.0.1 --port 8000
```

**macOS / Linux (bash):**
```bash
cd "<project-root>/ml"
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
export ML_INTERNAL_API_KEY="replace-with-random-secret-matching-backend"
uvicorn src.api.main:app --host 127.0.0.1 --port 8000
```

### Example authenticated `/predict` call (PowerShell)

Use the same secret value configured as `ML_INTERNAL_API_KEY` (never hardcode or commit real keys). If you run this command in a separate terminal, set `$env:ML_INTERNAL_API_KEY` in that terminal first:

```powershell
$headers = @{
  "X-Internal-ML-Key" = $env:ML_INTERNAL_API_KEY  # must match server ML_INTERNAL_API_KEY
}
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

Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8000/predict" `
  -Headers $headers -ContentType "application/json" -Body $body
```

---

## 7. Expected Validation & Authentication Failures

| Status | Cause |
|---|---|
| `400` | Malformed JSON or invalid `Content-Length` header |
| `401` | Missing, empty, whitespace-padded, or duplicate `X-Internal-ML-Key` header |
| `403` | Invalid `X-Internal-ML-Key` value |
| `413` | Request body exceeds `ML_MAX_REQUEST_BODY_BYTES` (default `16 KiB`) |
| `422` | Schema or domain validation error (missing/extra/PII field, invalid balance ratio, NaN/Inf) |
| `500` | Safe generic inference error (no filesystem paths or tracebacks) |
| `503` | `ML_INTERNAL_API_KEY` not configured (fail closed) or model artifact unavailable |

Errors never echo raw request inputs, secrets, incoming auth headers, filesystem paths, or stack traces.

---

## 8. Running Tests

With `ml/.venv` activated (no MongoDB or Docker required):

```bash
pytest -q
```

Verified with **Python 3.12** (`14` test modules under `ml/tests/`).

---

## 9. Offline Data Validation & Target Labeling Rules

### Exact CSV Column Allowlists (`ml/src/validation.py`)
Validators enforce strict column allowlists (rejecting PII, credentials, and unexpected columns with `DatasetValidationError`):
- **`ALLOWED_DEBT_COLUMNS`:** required `debt_id`, `shop_ref`, `customer_ref`, `amount`, `status`, `created_at`, `due_date`; optional `confirmed_at`, `settled_at`, `settled_recorded_at`, `prediction_cutoff_at`, `settled_at_source`.
- **`ALLOWED_PAYMENT_COLUMNS`:** required `payment_id`, `debt_id`, `shop_ref`, `customer_ref`, `amount`, `payment_method`, `status`, `created_at`; optional `paid_at`, `paid_at_source`.
- **`ALLOWED_TRAINING_COLUMNS`:** required `debt_id`, `shop_ref`, `customer_ref`, `created_at`, `due_date`, `prediction_cutoff_at`, and all 10 `FEATURE_COLUMNS` (`debt_amount`, `repayment_term_days`, `payment_count_at_cutoff`, `amount_paid_at_cutoff`, `outstanding_balance_at_cutoff`, `repayment_ratio_at_cutoff`, `days_until_due`, `previous_settled_debt_count`, `previous_late_repayment_rate`, `previous_on_time_repayment_rate`); optional target `late_repayment` (required when `require_label=True`).

### Target Label Rules (`late_repayment`, `ml/src/labeling.py`)
- **Deadline convention:** Default timezone is `Asia/Kolkata` (configurable per shop via `timezone_name`). A debt's deadline is the **end of `due_date` in `Asia/Kolkata` (`23:59:59.999999+05:30`) plus `grace_days` calendar days**, converted to **UTC** for all comparisons.
- **`0` (on-time):** Fully settled on or before `deadline_at`.
- **`1` (late):** Fully settled strictly after `deadline_at`, **or** still unresolved when `as_of_date > deadline_at`.
- **Excluded (`None`):** `pending_confirmation`, `cancelled`, and `disputed` debts, plus **right-censored** unresolved debts where `as_of_date <= deadline_at` (never labeled as on-time).

---

## 10. Project Layout

```text
ml/
├── artifacts/         # metadata.json + served logistic_regression_synthetic_phase6b.joblib
├── data/              # Sample fixtures + synthetic CSVs
├── reports/           # Synthetic evaluation outputs (JSON + Markdown)
├── src/
│   ├── api/           # main.py, model_loader.py, schemas.py
│   └── *.py           # validation, labeling, features, split, modeling, evaluation, explainability, synthetic_data, run_experiment
├── tests/             # 14 pytest modules
├── Dockerfile         # Non-root python:3.12-slim container with BuildKit pip cache
├── requirements.txt
└── .env.example
```

---

## 11. Advisory-Only Policy

Smart Khata displays ML outputs purely as **synthetic demonstration advisories**. Because the model has never been trained or validated on real repayment outcomes, its predictions must never block debts, modify credit terms, restrict customers, or affect payment workflows.
