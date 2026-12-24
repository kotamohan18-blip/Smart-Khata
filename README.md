# Smart Khata — Digital Credit and Repayment Management System

Smart Khata is a full-stack MERN application with an optional FastAPI ML advisory service for retail shopkeepers to manage customers, credit entries (debts), OTP-verified debt confirmations, disputes, append-only payments and reversals, automated reminder scheduling, and live operational dashboards.

> **Important ML Disclaimer:** The repayment-risk advisory model in `ml/` was trained exclusively on **artificially generated synthetic data**. It is **not** validated for real-world repayment prediction and must **not** be used for credit approval, debt creation, customer eligibility, or payment decisions.

---

## 1. Feature Overview

### Implemented & Verified
- **Shopkeeper Authentication:** Email/password registration and login (`bcrypt`), Google Sign-In / Google registration / password-confirmed Google account linking, recovery email OTP verification, forgot-password OTP reset, and `tokenVersion` session revocation.
- **Session & Web Security:** `HttpOnly` JWT cookie (`smart_khata_auth`), double-submit CSRF cookie + `X-CSRF-Token` header (`smart_khata_csrf`), `Origin`/`Referer` validation, `Helmet` headers, explicit `CORS_ALLOWED_ORIGINS` allowlist, rate limiting, and global payload sanitization (`__proto__`, `constructor`, `prototype`, `$`-prefixed operators, depth `> 10`).
- **Tenant Isolation:** Every shopkeeper-protected query and mutation is scoped to `req.shopId` derived from the verified session. Cross-shop access returns `404`.
- **Customer Management & Ledger:** Shop-scoped customer directory, search, summaries, and per-customer credit/payment ledgers.
- **Debt Lifecycle & Confirmation:** Server-generated `transactionId`, shop-local calendar due dates (default `Asia/Kolkata`), public customer OTP confirmation (`/confirm`), public dispute submission (`/dispute`), shopkeeper dispute resolution, and unpaid debt cancellation.
- **Payments & Append-Only Reversals:** Integer-paise calculations, multi-document MongoDB transactions on replica set `rs0`, shop-scoped `Idempotency-Key` replay protection, partial/full repayments, append-only `PaymentReversal` records, and automatic `settled <-> confirmed` reconciliation.
- **Operational Dashboard & Reminders:** Live backend-authoritative dashboard metrics, configurable reminder intervals and opt-in consent rules, idempotent reminder job scheduling, and atomic worker claiming (`dev_console` SMS/email blocked in production).
- **Advisory ML Service (Optional):** Standalone FastAPI service protected by `X-Internal-ML-Key` (`hmac.compare_digest`), exposing `GET /health` and `POST /predict` over the canonical 10-feature numeric contract with zero PII. The main MERN application operates fully even if the ML service is offline (`/repayment-advisory` returns `503`).

---

## 2. Architecture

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

## 3. Technology Stack

- **Frontend:** React 19, Vite 8, React Router 7, JavaScript (no TypeScript)
- **Backend:** Node.js (ES Modules), Express 5, Mongoose 9, `bcrypt`, `jsonwebtoken`, `helmet`, `cors`, `google-auth-library`, `nodemailer`
- **Database:** MongoDB 7 (replica set `rs0` for multi-document ACID transactions)
- **ML Service (optional):** Python 3.12, FastAPI, Pydantic v2, scikit-learn, pandas, NumPy, joblib
- **Containers:** Docker & Docker Compose (`docker-compose.yml` for local dev, `docker-compose.prod.yml` single-host template)

---

## 4. Local Development Setup (Windows PowerShell)

### Prerequisites
- Node.js (LTS recommended)
- Docker Desktop
- Python 3.12 (only needed for the optional ML service)

### Step 1 — Environment Files
Copy the example files (never commit real `.env` files):

```powershell
Copy-Item .env.example .env
Copy-Item backend\.env.example backend\.env
Copy-Item frontend\.env.example frontend\.env
```

Update `backend\.env` with a strong random `JWT_SECRET` (at least 32 characters) and optional `GOOGLE_CLIENT_ID`, `EMAIL_PROVIDER`, and `ML_*` settings.

### Step 2 — Start MongoDB (Replica Set `rs0`)

```powershell
docker compose up -d
docker compose ps
```

The compose healthcheck automatically initializes replica set `rs0` on `127.0.0.1:27017` using persistent volume `mongodb_data`.

### Step 3 — Start Backend (`http://localhost:5000`)

```powershell
Set-Location backend
npm install
npm run dev
```

### Step 4 — Start Frontend (`http://localhost:5173`)

```powershell
Set-Location frontend
npm install
npm run dev -- --port 5173
```

### Step 5 — Optional FastAPI ML Service (`http://127.0.0.1:8000`)

```powershell
Set-Location ml
python -m pip install -r requirements.txt
$env:ML_INTERNAL_API_KEY = "replace-with-random-secret-matching-backend"
uvicorn src.api.main:app --host 127.0.0.1 --port 8000
```

Set matching `ML_SERVICE_URL=http://127.0.0.1:8000` and `ML_INTERNAL_API_KEY` in `backend\.env`.

---

## 5. Environment Variables

See:
- Root MongoDB Docker settings: [`.env.example`](.env.example)
- Backend API & security settings: [`backend/.env.example`](backend/.env.example)
- Frontend build settings (public only — never place secrets in `VITE_*`): [`frontend/.env.example`](frontend/.env.example)
- FastAPI ML service settings: [`ml/.env.example`](ml/.env.example)

Key production-critical variables in `backend/.env`:
- `NODE_ENV=production`
- `MONGO_URI` (replica set URI; `REQUIRE_DB_TRANSACTIONS` defaults to `true` in production)
- `JWT_SECRET` (`>= 32` random characters; startup fails closed otherwise)
- `CORS_ALLOWED_ORIGINS` (explicit comma-separated origins; replaces obsolete `CLIENT_URL`; wildcard `*` rejected)
- `COOKIE_SAME_SITE` (`lax`, `strict`, or `none`; validated at production startup) & `COOKIE_SECURE=true` (forced `true` in production)
- `TRUST_PROXY` (set to exact hop count e.g. `1` only behind a trusted reverse proxy)

---

## 6. Security Overview

- **Authentication:** Cookie-only (`smart_khata_auth`, `HttpOnly`, `SameSite=Lax` default, `Secure` forced in production). `Authorization: Bearer` fallback is disabled. JWTs are never returned in JSON bodies or stored in `localStorage`/`sessionStorage`.
- **CSRF Protection:** Double-submit `smart_khata_csrf` cookie matched via `crypto.timingSafeEqual` against `X-CSRF-Token`, plus `Origin`/`Referer` validation against `CORS_ALLOWED_ORIGINS`.
- **Single-Flight Logout:** Concurrent logout triggers send at most one `POST /api/auth/logout`, and navigation waits for logout completion to prevent redirect-induced `401` races.
- **Financial Integrity:** Integer-paise arithmetic, `MAX_MONETARY_AMOUNT_INR = 1_000_000_000`, ACID transactions required in production, shop-scoped `Idempotency-Key` replay checks, and append-only `PaymentReversal` / `DebtDisputeEvent` collections.
- **Input Hardening:** Explicit controller field allowlists, `typeof` checks before Mongoose casting, `100kb` JSON body limit, and rejection of `__proto__`, `constructor`, `prototype`, `$`-prefixed operators, and nesting depth `> 10`.
- **Operational Logging:** Unhandled errors log only error name/message and return generic `500` JSON with no stack traces or credentials.

---

## 7. Testing & Verification Commands

```powershell
# Backend (run sequentially so FastAPI cold-start in E2E test does not collide)
Set-Location backend; npm test -- --test-concurrency=1

# Frontend unit tests & production build
Set-Location frontend; npm test; npm run build

# ML Python tests
Set-Location ml; pytest -q
```

**Latest verified totals (Phase 6H.7):**
- Backend: `203/203` passed across `31` suites (`fail: 0`, `cancelled: 0`, `skipped: 0`)
- Frontend: `4/4` unit tests passed; production build succeeded (`49` modules)
- ML: `177` passed (`2` Starlette/FastAPI deprecation warnings)
- Dependency audit (`npm audit`): `0` vulnerabilities in both `backend/` and `frontend/`

---

## 8. Deployment Preparation

A single-host production-style Compose template is provided in [`docker-compose.prod.yml`](docker-compose.prod.yml) using non-root containers (`backend/Dockerfile` and `ml/Dockerfile`). Neither MongoDB (`27017`) nor FastAPI (`8000`) is published outside the internal Docker bridge network; `backend` binds to `127.0.0.1:5000` for placement behind a TLS reverse proxy.

> **Do not treat `docker-compose.prod.yml` as high-availability production infrastructure.** A single-node MongoDB replica set provides transactions, not failover or durability against host loss.

### Known Limitations & Production Blockers
- **Single-node MongoDB:** Replace with a managed 3-node replica set (e.g., MongoDB Atlas) with automated backups before storing real financial records.
- **In-memory rate limiting:** `backend/src/middleware/rateLimiter.js` uses process-local `Map` buckets; use a shared store (e.g., Redis) before running multiple backend instances.
- **Real SMS provider not integrated:** `SMS_PROVIDER=dev_console` is blocked in production (`503`). A production SMS gateway is required for live customer OTP confirmations and SMS reminders.
- **In-process reminder scheduler:** In production, `shouldStartReminderWorker()` keeps the scheduler **disabled by default** on web replicas; run exactly one dedicated worker (`node src/worker.js` with `REMINDER_WORKER_ENABLED=true`, as configured in `docker-compose.prod.yml`).
- **Same-site vs cross-site cookies:** Deploy frontend and API on the same site/domain (`COOKIE_SAME_SITE=lax`) whenever possible. Cross-site (`SameSite=None; Secure`) cookies are subject to third-party cookie blocking in some browsers.
- **Synthetic ML model only:** Do not treat `/repayment-advisory` scores as real-world credit risk predictions. The FastAPI serving API loads `ml/artifacts/logistic_regression_synthetic_phase6b.joblib` (verified via `ML_EXPECTED_ARTIFACT_SHA256`); `ml/artifacts/random_forest_synthetic_phase6b.joblib` is a local offline comparison artifact excluded from Git.
- **Health vs Readiness endpoints:** `GET /api/health` is a liveness check (returns `200`). `GET /api/ready` is a readiness check (pings MongoDB, requires replica-set transactions when `REQUIRE_DB_TRANSACTIONS` is enabled, and returns `503` when unready without exposing credentials or internal details). `backend/Dockerfile` checks `/api/ready`.
