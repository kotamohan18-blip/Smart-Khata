# Smart Khata — Digital Credit and Repayment Management System

Smart Khata is a full-stack MERN application with an optional FastAPI ML advisory service for small retail shops that extend informal credit (*khata*) to regular customers.

> **Synthetic ML Disclaimer:** The optional repayment-risk advisory service in `ml/` uses a model trained exclusively on **artificially generated synthetic data**. It is **not** validated for real-world repayment prediction and must **not** be used for credit approval, debt creation, customer eligibility, or payment decisions.

---

## Problem Statement

Neighborhood retail shopkeepers routinely track customer credit in paper notebooks, leading to missed entries, disputed balances, unclear repayment histories, and forgotten follow-ups. Smart Khata serves two primary users:

- **Shopkeepers:** Create shop-scoped customer records, record credit entries and partial/full repayments, resolve disputes, review append-only reversal history, manage reminders, and monitor live outstanding balances.
- **Customers:** Confirm credit entries via OTP (`/confirm`) and raise disputes against inaccurate entries (`/dispute`) without needing a shopkeeper account.

Digital transaction confirmation, immutable payment/reversal tracking, and transparent dispute histories reduce ambiguity between both parties.

---

## Key Features

- **Shopkeeper Authentication:** Email/password registration and login (`bcrypt`), Google Sign-In / Google registration / password-confirmed Google account linking, recovery email OTP verification, forgot-password OTP reset, and `tokenVersion`-based session revocation.
- **Customer Management & Ledgers:** Shop-scoped customer directory, search, summaries, and per-customer credit/payment ledgers.
- **Debt Lifecycle & Confirmation:** Server-generated `transactionId`, shop-local calendar due dates (default `Asia/Kolkata`), public OTP confirmation (`/confirm`), public dispute submission (`/dispute`), shopkeeper dispute resolution, and unpaid debt cancellation.
- **Payments & Append-Only Reversals:** Partial and full repayments, shop-scoped `Idempotency-Key` replay protection, append-only `PaymentReversal` records, and automatic `settled <-> confirmed` reconciliation.
- **Live Dashboard & Reminders:** Backend-authoritative summary metrics, reminder opt-in/consent checks, configurable intervals, idempotent job scheduling, and a standalone worker (`backend/src/worker.js`).
- **Optional Advisory ML Service:** Standalone FastAPI service (`GET /health`, `POST /predict`) accepting strictly 10 numeric, non-PII features over an internal shared-secret header (`X-Internal-ML-Key`). The core MERN application operates normally even if the ML service is stopped.

---

## Application Screenshots

> *All screenshots below use fictional demo data (`Deccan Provisions (Demo)`, RFC 2606 `.example` emails, and `9000000xxx` placeholder phone numbers).*

### Desktop & Mobile Dashboard

| Desktop Dashboard (`1280×800`) | Mobile Dashboard (`390×844`) |
| :---: | :---: |
| <img src="docs/screenshots/dashboard-desktop.png" alt="Smart Khata desktop shopkeeper dashboard showing KPI cards, quick actions, recent activity with reversed and pending statuses, and Needs Attention Today panel" width="600" /> | <img src="docs/screenshots/dashboard-mobile.png" alt="Smart Khata mobile shopkeeper dashboard at 390x844 showing stacked KPI cards, top header with API Online status, and fixed 4-tab bottom navigation" width="210" /> |
| Live KPIs (outstanding balance, monthly collections, pending OTPs, overdue), Counter Quick Actions, Recent Activity, and Needs Attention Today. | Responsive mobile layout with compact top header, stacked KPI cards, and fixed bottom navigation (`Home`, `Customers`, `Payments`, `Disputes`). |

### Core Shopkeeper Workflows (Desktop)

| Customers Directory | Payments & Reversal Statuses |
| :---: | :---: |
| <img src="docs/screenshots/customers-desktop.png" alt="Smart Khata customers list showing search, filters, sorting, active status, outstanding balances, and overdue indicator" width="440" /> | <img src="docs/screenshots/payments-desktop.png" alt="Smart Khata payments history showing Completed, Partial reversal, and Reversed statuses with effective and reversed amounts" width="440" /> |
| Shop-scoped customer directory with search, status filters, sorting, outstanding balances, and overdue counts. | Payment history displaying `Completed`, `Partial reversal`, and `Reversed` (`₹0.00` effective) badges alongside reversed amounts. |

| Debt Detail & Payment Reversals | Dispute Review & Audit History |
| :---: | :---: |
| <img src="docs/screenshots/debt-detail-reversals-desktop.png" alt="Smart Khata debt detail page for SK-DEMO-006 showing original, paid, and outstanding balances with partial and full payment reversals and cancellation guard" width="440" /> | <img src="docs/screenshots/dispute-detail-desktop.png" alt="Smart Khata disputed debt detail page for SK-DEMO-003 showing dispute resolution form and append-only audit event DSP-DEMO-001" width="440" /> |
| Confirmed debt view showing reversal-adjusted balances (`₹2,800.00` original, `₹750.00` paid, `₹2,050.00` outstanding), payment history, cancellation guard, and reminder status. | Disputed entry view locking OTP/payments while presenting the shopkeeper resolution form and append-only dispute audit history (`DSP-DEMO-001`). |

---

## Key Engineering Decisions

- **Integer paise arithmetic:** Monetary calculations convert INR amounts (`<= 2` decimal places, capped at `1_000_000_000` INR per single entry) to exact integer paise (`1 INR = 100 paise`) to eliminate floating-point rounding drift.
- **MongoDB replica-set ACID transactions:** Multi-document writes for payments, reversals, dispute resolutions, and cancellations run inside transactions on replica set `rs0` (`REQUIRE_DB_TRANSACTIONS` defaults to `true` in production).
- **Append-only financial & audit history:** `PaymentReversal` and `DebtDisputeEvent` collections block updates/deletions via Mongoose middleware, and debt status changes append to `statusHistory` rather than overwriting past states.
- **Shop-scoped idempotency:** Payment and reversal creation require/support `Idempotency-Key` scoped to `req.shopId`; identical retries replay the original result (`200`), while mismatched payloads under the same key are rejected (`409`).
- **`HttpOnly` cookie sessions + CSRF protection:** Auth JWTs are issued solely in the `HttpOnly` `smart_khata_auth` cookie (never returned in JSON or stored in Web Storage; `Authorization: Bearer` fallback is disabled). State-changing requests verify the double-submit `smart_khata_csrf` / `X-CSRF-Token` pair and `Origin`/`Referer` against `CORS_ALLOWED_ORIGINS`.
- **Tenant isolation & authorization boundaries:** Every shopkeeper-protected endpoint derives `req.shopId` and `req.userId` exclusively from the verified session and validates nested resource ownership chains (`Payment` → `Debt` → `Shop`). Cross-shop lookups return `404`.
- **Synthetic-only ML isolation:** Real customer repayment history is currently insufficient to train a validated model. The ML service runs on a private internal Docker network (`ml_net`), accepts zero PII, and returns advisory-only outputs clearly marked as synthetic demonstrations.

---

## Architecture

```mermaid
flowchart LR
  Browser["Browser (React + Vite SPA)"]
  Proxy["TLS Reverse Proxy (Nginx / Caddy / Host)"]
  API["Express Backend API (:5000)"]
  DB[("MongoDB Replica Set rs0 (:27017, private)")]
  ML["FastAPI ML Service (:8000, private, optional)"]
  Ext["Google Identity / SMTP / Resend"]

  Browser -->|HTTPS + HttpOnly Cookie + X-CSRF-Token| Proxy
  Proxy --> API
  API -->|ACID Transactions| DB
  API -->|X-Internal-ML-Key, non-PII 10 features| ML
  API -->|Token verify / OTP email| Ext
```

---

## Project Structure

```text
smart-khatha/
├── backend/
│   ├── src/
│   │   ├── config/          # db.js, cookies.js, security.js
│   │   ├── controllers/     # Route handlers (auth, customer, debt, payment, reversal, dispute, reminder, advisory, shop, health)
│   │   ├── middleware/      # authMiddleware, csrfMiddleware, inputSanitizer, rateLimiter, errorHandler
│   │   ├── models/          # Mongoose schemas (User, Shop, Customer, Debt, Payment, PaymentReversal, DebtDisputeEvent, ReminderJob, etc.)
│   │   ├── routes/          # Express route definitions
│   │   ├── services/        # balanceService, ledgerService, emailService, smsService, googleAuthService, reminderService, mlClient, mlFeatureService
│   │   ├── utils/           # financialLock, reminderWorkerPolicy, shopValidation, temporalValidation
│   │   ├── app.js           # Express app wiring
│   │   ├── server.js        # Web API entrypoint
│   │   └── worker.js        # Dedicated single-instance reminder worker entrypoint
│   ├── scripts/             # Local dev password recovery script (env-configured, blocked in production)
│   ├── tests/               # 34 Node test suites (unit + integration + E2E)
│   ├── Dockerfile
│   └── .env.example
├── frontend/
│   ├── src/
│   │   ├── components/      # AppShell, ProtectedRoute, PublicOnlyRoute, RecordPaymentForm, RecordReversalForm, GoogleSignInButton
│   │   ├── context/         # AuthContext (cookie session + single-flight logout)
│   │   ├── pages/           # Dashboard, Customers, Debts, Payments, Settings, Login, Register, ForgotPassword, /confirm, /dispute
│   │   ├── services/        # api.js, tokenStorage.js (in-memory CSRF only)
│   │   └── utils/           # dashboardView.js, formatters.js, paymentBalance.js, routeParams.js
│   ├── tests/               # Frontend unit tests
│   └── .env.example
├── ml/
│   ├── artifacts/           # metadata.json + served logistic_regression_synthetic_phase6b.joblib
│   ├── data/                # Sample fixtures + reproducible synthetic CSVs
│   ├── reports/             # Synthetic evaluation reports
│   ├── src/                 # Pipeline modules + FastAPI service (src/api/)
│   ├── tests/               # 14 pytest modules
│   ├── Dockerfile
│   ├── README.md            # Detailed ML & FastAPI service guide
│   └── .env.example
├── docker-compose.yml       # Local MongoDB 7 replica set (rs0)
├── docker-compose.prod.yml  # Single-host production-style Compose template
└── .env.example             # Root Docker MongoDB settings
```

---

## Representative API Overview

Protected routes require the `smart_khata_auth` `HttpOnly` cookie (and `X-CSRF-Token` on state-changing methods).

| Area | Method | Path | Access |
|---|---|---|---|
| Operations | `GET` | `/api/health` | Public (liveness) |
| Operations | `GET` | `/api/ready` | Public (DB & transaction readiness) |
| Auth | `POST` | `/api/auth/register` | Public (rate-limited) |
| Auth | `POST` | `/api/auth/login` | Public (rate-limited) |
| Auth | `POST` | `/api/auth/logout` | Public / cookie + CSRF |
| Auth | `GET` | `/api/auth/me` | Shopkeeper |
| Auth | `POST` | `/api/auth/google` | Public (rate-limited) |
| Auth | `POST` | `/api/auth/google/link` | Shopkeeper |
| Auth | `POST` | `/api/auth/forgot-password` | Public (rate-limited) |
| Shop | `GET` | `/api/shops/me/dashboard` | Shopkeeper |
| Shop | `PATCH` | `/api/shops/me` | Shopkeeper |
| Customers | `GET` / `POST` | `/api/customers` | Shopkeeper |
| Customers | `GET` | `/api/customers/:id/ledger` | Shopkeeper |
| Debts | `GET` / `POST` | `/api/debts` | Shopkeeper |
| Debts | `POST` | `/api/debts/:id/request-confirmation` | Shopkeeper |
| Debts | `POST` | `/api/debts/confirm` | Public (OTP + rate-limited) |
| Debts | `POST` | `/api/debts/dispute` | Public (phone + rate-limited) |
| Debts | `POST` | `/api/debts/:id/resolve-dispute` | Shopkeeper |
| Debts | `POST` | `/api/debts/:id/cancel` | Shopkeeper |
| Debts | `GET` | `/api/debts/:debtId/balance` | Shopkeeper |
| Debts | `GET` | `/api/debts/:debtId/repayment-advisory` | Shopkeeper (optional ML) |
| Payments | `GET` / `POST` | `/api/payments` | Shopkeeper (`Idempotency-Key` supported) |
| Payments | `GET` / `POST` | `/api/payments/:paymentId/reversals` | Shopkeeper (`Idempotency-Key` required on POST) |
| Reminders | `GET` | `/api/reminders` | Shopkeeper |
| Reminders | `POST` | `/api/reminders/run` | Shopkeeper |

---

## Technology Stack

- **Frontend:** React 19, Vite 8, React Router 7, JavaScript
- **Backend:** Node.js (ES Modules), Express 5, Mongoose 9, `bcrypt`, `jsonwebtoken`, `helmet`, `cors`, `google-auth-library`, `nodemailer`
- **Database:** MongoDB 7 (replica set `rs0` for multi-document ACID transactions)
- **ML Service (optional):** Python 3.12, FastAPI, Pydantic v2, scikit-learn, pandas, NumPy, joblib
- **Containers:** Docker & Docker Compose

---

## Local Development Setup

### Prerequisites
- Node.js (LTS recommended)
- Docker Desktop (or Docker Engine + Compose plugin)
- Python 3.12 (required only for the optional ML service and the backend repayment-advisory E2E test)

### Step 1 — Environment Files

Copy the example templates (never commit real `.env` files):

**Windows PowerShell:**
```powershell
Copy-Item .env.example .env
Copy-Item backend\.env.example backend\.env
Copy-Item frontend\.env.example frontend\.env
Copy-Item ml\.env.example ml\.env
```

**macOS / Linux (bash):**
```bash
cp .env.example .env
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
cp ml/.env.example ml/.env
```

Update `backend/.env` with a strong random `JWT_SECRET` (at least 32 characters). For local development without `CORS_ALLOWED_ORIGINS` set, defaults allow `http://localhost:5173` and `http://127.0.0.1:5173`. Set `ML_INTERNAL_API_KEY` to the same random secret in both `backend/.env` and `ml/.env` if running the ML service or `docker-compose.prod.yml`.

### Step 2 — Start MongoDB (Replica Set `rs0`)

```bash
docker compose up -d
docker compose ps
```

The Compose healthcheck initializes replica set `rs0` on `127.0.0.1:27017` using persistent volume `mongodb_data`.

### Step 3 — Start Backend (`http://localhost:5000`)

```bash
cd backend
npm install
npm run dev
```

### Step 4 — Start Frontend (`http://localhost:5173`)

```bash
cd frontend
npm install
npm run dev -- --port 5173
```

### Step 5 — Optional FastAPI ML Service (`http://127.0.0.1:8000`)

Use a Python virtual environment so dependencies stay isolated. See [`ml/README.md`](ml/README.md) for full details.

> **Environment loading note:** `docker-compose.prod.yml` loads `ml/.env` via `env_file`. When running FastAPI locally with `uvicorn`, `ml/requirements.txt` does not include `python-dotenv`, so `ML_INTERNAL_API_KEY` must be exported directly in your shell environment. Keep `--reload` disabled outside local development.

**Windows PowerShell:**
```powershell
Set-Location ml
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
$env:ML_INTERNAL_API_KEY = "replace-with-random-secret-matching-backend"
uvicorn src.api.main:app --host 127.0.0.1 --port 8000
```

**macOS / Linux (bash):**
```bash
cd ml
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
export ML_INTERNAL_API_KEY="replace-with-random-secret-matching-backend"
uvicorn src.api.main:app --host 127.0.0.1 --port 8000
```

---

## Environment Variables

- Root MongoDB Docker settings: [`.env.example`](.env.example)
- Backend API & security settings: [`backend/.env.example`](backend/.env.example)
- Frontend build settings (public only — never place secrets in `VITE_*`): [`frontend/.env.example`](frontend/.env.example)
- FastAPI ML service settings: [`ml/.env.example`](ml/.env.example)

Production startup (`NODE_ENV=production`) fails closed if `JWT_SECRET` (`< 32` chars), `MONGO_URI`, `CORS_ALLOWED_ORIGINS` (empty or `*`), or `COOKIE_SAME_SITE` (must be `lax`, `strict`, or `none`) is missing or invalid. `REQUIRE_DB_TRANSACTIONS` defaults to `true` in production.

---

## Testing & Verification

### Prerequisites
- **Backend tests (`npm test -- --test-concurrency=1`):** Require Docker MongoDB replica set `rs0` running on `127.0.0.1:27017` (`docker compose up -d`). The `repaymentAdvisoryE2E.test.js` suite also requires Python 3.12 with `ml/requirements.txt` installed to spawn FastAPI.
- **Frontend tests & build:** Require only Node.js and `frontend/node_modules`.
- **ML tests:** Require Python 3.12 with `ml/requirements.txt` installed (no MongoDB or Docker needed).

### Commands

```bash
# Backend (run sequentially so FastAPI cold-start in E2E test does not collide)
cd backend && npm test -- --test-concurrency=1

# Frontend unit tests & production build
cd frontend && npm test && npm run build

# ML Python tests (inside activated ml/.venv)
cd ml && pytest -q
```

**Latest verified totals:**
- Backend: **`213/213`** passed across **`34`** suites (`fail: 0`, `cancelled: 0`, `skipped: 0`)
- Frontend: **`19/19`** unit tests passed across **`4`** suites; production build succeeded (`51` modules)
- ML: **`177`** passed (`2` Starlette/FastAPI deprecation warnings; previously verified — `ml/` unchanged during Phases 1–4.1)
- Dependency audit (`npm audit`): `0` vulnerabilities in both `backend/` and `frontend/`

---

## Deployment Preparation & Known Limitations

[`docker-compose.prod.yml`](docker-compose.prod.yml) provides a single-host production-style Compose template with non-root containers (`backend/Dockerfile`, `ml/Dockerfile`) and two isolated networks:
- `db_net`: `mongodb`, `backend`, `reminder-worker` (`mongodb` publishes zero host ports)
- `ml_net` (`internal: true`): `ml`, `backend` (`ml` publishes zero host ports and has no access to MongoDB or outbound internet)
- `backend` binds to `127.0.0.1:5000` for placement behind a TLS reverse proxy and sets `REMINDER_WORKER_ENABLED: "false"`. A single `reminder-worker` container runs `node src/worker.js` with `REMINDER_WORKER_ENABLED: "true"`.

> **Do not treat `docker-compose.prod.yml` as high-availability production infrastructure.** A single-node MongoDB replica set enables transactions but provides no failover or protection against host loss.

### Known Blockers Before Handling Real Financial Data
- **Single-node MongoDB:** Replace with a managed 3-node replica set with automated backups and monitoring.
- **In-memory rate limiting:** `backend/src/middleware/rateLimiter.js` uses process-local `Map` buckets; adopt a shared store (e.g., Redis) before running multiple backend instances.
- **Production SMS gateway:** `SMS_PROVIDER=dev_console` is blocked in production (`503`). A live SMS provider is required for customer OTP confirmations and SMS reminders.
- **Reverse proxy & OAuth setup:** Terminate TLS in front of `127.0.0.1:5000`, set `TRUST_PROXY` to the exact hop count, configure `EMAIL_PROVIDER` (`resend` or `gmail_smtp`), and authorize the production origin in Google Cloud Console.
- **Synthetic ML model only:** Serving artifact is `ml/artifacts/logistic_regression_synthetic_phase6b.joblib` (verified via `ML_EXPECTED_ARTIFACT_SHA256`). `ml/artifacts/random_forest_synthetic_phase6b.joblib` is an offline comparison artifact excluded from Git.
- **Health vs Readiness probes:** `GET /api/health` is a liveness check (`200`). `GET /api/ready` pings MongoDB, verifies transaction support when required, and returns `503` when unready (`backend/Dockerfile` checks `/api/ready`).
