import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import { FEATURE_COLUMNS } from '../src/services/mlFeatureService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ML_DIR = path.resolve(__dirname, '..', '..', 'ml');

const SHOP_A_EMAIL = 'advisory.e2e.a@smartkhata-e2e-test.local';
const SHOP_B_EMAIL = 'advisory.e2e.b@smartkhata-e2e-test.local';
const E2E_ML_SECRET = 'e2e-ephemeral-internal-ml-key-phase-6d6';

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close((err) => {
        if (err) reject(err);
        else resolve(addr.port);
      });
    });
  });

const readRawBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

const waitForFastApiHealth = async (healthUrl, childProc, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not ready';

  while (Date.now() < deadline) {
    if (childProc.exitCode !== null) {
      throw new Error(
        `FastAPI process exited early with code ${childProc.exitCode}`
      );
    }
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
      if (res.status === 200) {
        const body = await res.json();
        if (body.status === 'ok' && body.model_loaded === true) {
          return body;
        }
        lastError = `health returned status=${body.status} model_loaded=${body.model_loaded}`;
      } else {
        lastError = `health returned HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err.name || 'connection pending';
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  throw new Error(`FastAPI did not become healthy within ${timeoutMs}ms (${lastError})`);
};

const stopProcessCleanly = async (childProc) => {
  if (!childProc || childProc.exitCode !== null || childProc.killed) {
    return;
  }

  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (childProc.exitCode === null) {
        try {
          if (process.platform === 'win32' && childProc.pid) {
            spawn('taskkill', ['/pid', String(childProc.pid), '/T', '/F'], {
              stdio: 'ignore',
            });
          } else {
            childProc.kill('SIGKILL');
          }
        } catch {
          // Process already exited
        }
      }
      resolve();
    }, 3000);

    childProc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });

    try {
      childProc.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
};

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

const makeDaysFromNow = (days) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

const expectedRiskBucket = (prob, threshold) => {
  if (prob < 0.25) return 'low';
  if (prob < threshold) return 'medium';
  return 'high';
};

describe('Phase 6D.6: End-to-End Express -> Real FastAPI -> Model Integration', () => {
  let appServer;
  let baseUrl;
  let fastApiProc;
  let fastApiPort;
  let fastApiBaseUrl;
  let proxyServer;
  let proxyBaseUrl;
  let proxyCaptures = [];
  let faultServer;
  let faultBaseUrl;
  let faultHandler;
  let originalEnv = {};

  let userAId;
  let shopAId;
  let tokenA;
  let customerA1Id; // has prior settled debt + confirmed target debt
  let customerA2Id; // cold-start customer (no prior settled debts)

  let userBId;
  let shopBId;
  let tokenB;
  let customerB1Id;

  let confirmedDebtA1Id;
  let settledDebtA1Id;
  let coldStartDebtA2Id;
  let debtB1Id;

  const request = async (urlPath, { token, method = 'GET', body } = {}) => {
    const headers = {};
    if (token !== undefined) {
      Object.assign(headers, buildCookieAuthHeaders(token));
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = JSON.parse(text);
    return { status: res.status, data, rawText: text, token: extractAuthSession(res, data).authToken };
  };

  const cleanupResources = async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await stopProcessCleanly(fastApiProc);
    fastApiProc = null;

    const closeServer = (srv) =>
      srv
        ? new Promise((resolve) => {
            srv.close(() => resolve());
          })
        : Promise.resolve();

    await Promise.all([
      closeServer(proxyServer),
      closeServer(faultServer),
      closeServer(appServer),
    ]);
    proxyServer = null;
    faultServer = null;
    appServer = null;
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');

    originalEnv = {
      ML_SERVICE_URL: process.env.ML_SERVICE_URL,
      ML_INTERNAL_API_KEY: process.env.ML_INTERNAL_API_KEY,
      ML_TIMEOUT_MS: process.env.ML_TIMEOUT_MS,
    };

    try {
      await connectDB();
      assert.equal(
        mongoose.connection.readyState,
        1,
        'MongoDB must be running before running E2E tests'
      );

      await Promise.all([
        User.init(),
        Shop.init(),
        Customer.init(),
        Debt.init(),
        Payment.init(),
      ]);
      await cleanupTestData();

      // 1. Spawn the REAL FastAPI application with the real synthetic model artifact
      fastApiPort = await getFreePort();
      fastApiBaseUrl = `http://127.0.0.1:${fastApiPort}`;
      const pythonBin = process.env.PYTHON_BIN || 'python';

      fastApiProc = spawn(
        pythonBin,
        [
          '-m',
          'uvicorn',
          'src.api.main:app',
          '--host',
          '127.0.0.1',
          '--port',
          String(fastApiPort),
          '--no-access-log',
          '--log-level',
          'warning',
        ],
        {
          cwd: ML_DIR,
          env: {
            ...process.env,
            ML_INTERNAL_API_KEY: E2E_ML_SECRET,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );

      // Buffer only minimal exit info (never logs secrets or feature values)
      let stderrTail = '';
      fastApiProc.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-500);
      });

      process.once('exit', () => {
        if (fastApiProc && fastApiProc.exitCode === null) {
          try {
            fastApiProc.kill();
          } catch {
            // ignore
          }
        }
      });

      const health = await waitForFastApiHealth(
        `${fastApiBaseUrl}/health`,
        fastApiProc,
        25000
      ).catch((err) => {
        throw new Error(`${err.message}${stderrTail ? ` | stderr: ${stderrTail.trim()}` : ''}`);
      });

      assert.equal(health.model_name, 'logistic_regression');
      assert.equal(health.is_synthetic_model, true);
      assert.equal(health.feature_count, 10);

      // 2. Start a transparent pass-through loopback proxy to inspect wire payloads
      //    without mocking or altering FastAPI behavior.
      proxyServer = http.createServer(async (req, res) => {
        try {
          const rawBody = await readRawBody(req);
          proxyCaptures.push({
            method: req.method,
            url: req.url,
            headers: { ...req.headers },
            rawBody: rawBody.toString('utf8'),
          });

          const upstreamRes = await fetch(`${fastApiBaseUrl}${req.url}`, {
            method: req.method,
            headers: {
              'Content-Type': req.headers['content-type'] || 'application/json',
              Accept: req.headers.accept || 'application/json',
              ...(req.headers['x-internal-ml-key'] !== undefined
                ? { 'X-Internal-ML-Key': req.headers['x-internal-ml-key'] }
                : {}),
            },
            body: req.method === 'POST' ? rawBody : undefined,
          });
          const upstreamBuf = Buffer.from(await upstreamRes.arrayBuffer());
          res.writeHead(upstreamRes.status, {
            'Content-Type':
              upstreamRes.headers.get('content-type') || 'application/json',
          });
          res.end(upstreamBuf);
        } catch {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Proxy forwarding failed' }));
        }
      });
      await new Promise((resolve) =>
        proxyServer.listen(0, '127.0.0.1', resolve)
      );
      proxyBaseUrl = `http://127.0.0.1:${proxyServer.address().port}`;

      // 3. Dedicated local fault-injection server ONLY for timeout & invalid-upstream tests
      faultServer = http.createServer((req, res) => faultHandler(req, res));
      await new Promise((resolve) =>
        faultServer.listen(0, '127.0.0.1', resolve)
      );
      faultBaseUrl = `http://127.0.0.1:${faultServer.address().port}`;

      // 4. Start the real Express app
      appServer = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => appServer.once('listening', resolve));
      baseUrl = `http://127.0.0.1:${appServer.address().port}`;

      // 5. Seed isolated Shop A & Shop B fixtures
      const regA = await request('/api/auth/register', {
        method: 'POST',
        body: {
          name: 'E2E Owner A',
          email: SHOP_A_EMAIL,
          phone: '9876581001',
          password: 'StrongPassword#123',
          shopName: 'E2E Shop A',
          shopPhone: '9876581002',
          address: '100 Integration Ave, Hyderabad',
        },
      });
      assert.equal(regA.status, 201);
      tokenA = regA.token;
      userAId = regA.data.user.id;
      shopAId = regA.data.shop.id;

      const regB = await request('/api/auth/register', {
        method: 'POST',
        body: {
          name: 'E2E Owner B',
          email: SHOP_B_EMAIL,
          phone: '9876582001',
          password: 'StrongPassword#123',
          shopName: 'E2E Shop B',
          shopPhone: '9876582002',
          address: '200 Isolation Road, Vijayawada',
        },
      });
      assert.equal(regB.status, 201);
      tokenB = regB.token;
      userBId = regB.data.user.id;
      shopBId = regB.data.shop.id;

      const custA1 = await Customer.create({
        name: 'E2E Private Customer A1',
        phone: '9876570111',
        email: 'e2e.private.a1@example.local',
        shopId: shopAId,
      });
      customerA1Id = custA1._id;

      const custA2 = await Customer.create({
        name: 'E2E ColdStart Customer A2',
        phone: '9876570222',
        email: 'e2e.private.a2@example.local',
        shopId: shopAId,
      });
      customerA2Id = custA2._id;

      const custB1 = await Customer.create({
        name: 'E2E CrossShop Customer B1',
        phone: '9876570333',
        shopId: shopBId,
      });
      customerB1Id = custB1._id;

      const now = Date.now();
      const tenDaysAgo = new Date(now - 10 * 86_400_000);
      const fourDaysAgo = new Date(now - 4 * 86_400_000);
      const threeDaysAgo = new Date(now - 3 * 86_400_000);
      const twoDaysAgo = new Date(now - 2 * 86_400_000);
      const oneDayAgo = new Date(now - 1 * 86_400_000);
      const inTenDays = makeDaysFromNow(10);

      // Prior settled debt for Customer A1 (paid 1 day before due date -> on time)
      const priorSettled = await Debt.create({
        transactionId: 'SK-E2E-PRIOR-001',
        shopId: shopAId,
        customerId: customerA1Id,
        amount: 600,
        description: 'Prior confidential ledger note',
        dueDate: threeDaysAgo,
        status: 'settled',
        confirmedAt: tenDaysAgo,
        settledAt: fourDaysAgo,
        settledRecordedAt: fourDaysAgo,
        settledAtSource: 'recorded_now',
        statusHistory: [
          { fromStatus: null, toStatus: 'pending_confirmation', changedAt: tenDaysAgo, changedBy: userAId, method: 'api_create' },
          { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: tenDaysAgo, changedBy: null, method: 'otp_sms' },
          { fromStatus: 'confirmed', toStatus: 'settled', changedAt: fourDaysAgo, changedBy: userAId, method: 'payment_settlement' },
        ],
        createdBy: userAId,
        createdAt: tenDaysAgo,
      });
      settledDebtA1Id = priorSettled._id;

      await Payment.create({
        paymentId: 'PAY-E2E-PRIOR-001',
        shopId: shopAId,
        debtId: settledDebtA1Id,
        customerId: customerA1Id,
        amount: 600,
        paymentMethod: 'cash',
        note: 'Prior private payment note',
        status: 'completed',
        paidAt: fourDaysAgo,
        paidAtSource: 'recorded_now',
        recordedBy: userAId,
        createdAt: fourDaysAgo,
      });

      // Active confirmed target debt for Customer A1 with 1 partial payment
      const targetDebt = await Debt.create({
        transactionId: 'SK-E2E-TARGET-001',
        shopId: shopAId,
        customerId: customerA1Id,
        amount: 1000,
        description: 'Confidential retail credit item',
        dueDate: inTenDays,
        status: 'confirmed',
        confirmedAt: twoDaysAgo,
        confirmationMethod: 'otp_sms',
        statusHistory: [
          { fromStatus: null, toStatus: 'pending_confirmation', changedAt: threeDaysAgo, changedBy: userAId, method: 'api_create' },
          { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: twoDaysAgo, changedBy: null, method: 'otp_sms' },
        ],
        createdBy: userAId,
        createdAt: threeDaysAgo,
      });
      confirmedDebtA1Id = targetDebt._id;

      await Payment.create({
        paymentId: 'PAY-E2E-TARGET-001',
        shopId: shopAId,
        debtId: confirmedDebtA1Id,
        customerId: customerA1Id,
        amount: 300,
        paymentMethod: 'upi',
        note: 'Confidential UPI partial note',
        status: 'completed',
        paidAt: oneDayAgo,
        paidAtSource: 'recorded_now',
        recordedBy: userAId,
        createdAt: oneDayAgo,
      });

      // Cold-start confirmed debt for Customer A2 (zero prior settled debts, zero payments)
      const coldStartDebt = await Debt.create({
        transactionId: 'SK-E2E-COLD-001',
        shopId: shopAId,
        customerId: customerA2Id,
        amount: 750,
        description: 'Cold start customer debt',
        dueDate: inTenDays,
        status: 'confirmed',
        confirmedAt: oneDayAgo,
        confirmationMethod: 'otp_sms',
        statusHistory: [
          { fromStatus: null, toStatus: 'pending_confirmation', changedAt: twoDaysAgo, changedBy: userAId, method: 'api_create' },
          { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: oneDayAgo, changedBy: null, method: 'otp_sms' },
        ],
        createdBy: userAId,
        createdAt: twoDaysAgo,
      });
      coldStartDebtA2Id = coldStartDebt._id;

      // Cross-shop debt in Shop B
      const debtB = await Debt.create({
        transactionId: 'SK-E2E-SHOPB-001',
        shopId: shopBId,
        customerId: customerB1Id,
        amount: 900,
        description: 'Shop B private debt',
        dueDate: inTenDays,
        status: 'confirmed',
        confirmedAt: twoDaysAgo,
        statusHistory: [
          { fromStatus: null, toStatus: 'pending_confirmation', changedAt: threeDaysAgo, changedBy: userBId, method: 'api_create' },
          { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: twoDaysAgo, changedBy: null, method: 'otp_sms' },
        ],
        createdBy: userBId,
        createdAt: threeDaysAgo,
      });
      debtB1Id = debtB._id;
    } catch (err) {
      await cleanupTestData().catch(() => {});
      await cleanupResources();
      if (mongoose.connection.readyState === 1) {
        await mongoose.disconnect().catch(() => {});
      }
      throw err;
    }
  });

  beforeEach(() => {
    proxyCaptures = [];
    process.env.ML_SERVICE_URL = proxyBaseUrl;
    process.env.ML_INTERNAL_API_KEY = E2E_ML_SECRET;
    process.env.ML_TIMEOUT_MS = '3000';
    faultHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{invalid-json');
    };
  });

  after(async () => {
    await cleanupTestData();
    await cleanupResources();
    await mongoose.disconnect();
  });

  it('completes full Express -> real FastAPI -> real model advisory flow with zero PII and unchanged DB', async () => {
    const beforeCustomers = await Customer.find({ shopId: shopAId }).sort({ _id: 1 }).lean();
    const beforeDebts = await Debt.find({ shopId: shopAId }).sort({ _id: 1 }).lean();
    const beforePayments = await Payment.find({ shopId: shopAId }).sort({ _id: 1 }).lean();

    const res = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );

    assert.equal(res.status, 200);
    assert.equal(proxyCaptures.length, 1);

    // Inspect exact HTTP payload forwarded to the REAL FastAPI process
    const capture = proxyCaptures[0];
    assert.equal(capture.method, 'POST');
    assert.equal(capture.url, '/predict');
    assert.equal(capture.headers['x-internal-ml-key'], E2E_ML_SECRET);

    const sentPayload = JSON.parse(capture.rawBody);
    assert.deepEqual(Object.keys(sentPayload), [...FEATURE_COLUMNS]);
    assert.equal(sentPayload.debt_amount, 1000);
    assert.equal(sentPayload.payment_count_at_cutoff, 1);
    assert.equal(sentPayload.amount_paid_at_cutoff, 300);
    assert.equal(sentPayload.outstanding_balance_at_cutoff, 700);
    assert.equal(sentPayload.repayment_ratio_at_cutoff, 0.3);
    assert.equal(sentPayload.previous_settled_debt_count, 1);
    assert.equal(sentPayload.previous_late_repayment_rate, 0);
    assert.equal(sentPayload.previous_on_time_repayment_rate, 1);

    for (const forbidden of [
      'E2E Private Customer A1',
      '9876570111',
      'e2e.private.a1@example.local',
      'Confidential retail credit item',
      'Confidential UPI partial note',
      'SK-E2E-TARGET-001',
      String(confirmedDebtA1Id),
      String(customerA1Id),
      String(shopAId),
      E2E_ML_SECRET,
    ]) {
      assert.equal(
        capture.rawBody.includes(forbidden),
        false,
        `Forbidden value leaked in FastAPI payload`
      );
    }

    // Validate real model advisory response contract
    assert.equal(res.data.advisoryAvailable, true);
    assert.equal(res.data.advisoryOnly, true);
    assert.equal(res.data.syntheticDemonstration, true);
    assert.equal(res.data.isSyntheticModel, true);
    assert.equal(res.data.status, 'synthetic_demonstration');
    assert.equal(res.data.debtId, String(confirmedDebtA1Id));
    assert.equal(res.data.transactionId, 'SK-E2E-TARGET-001');
    assert.equal(res.data.modelName, 'logistic_regression');
    assert.ok(res.data.modelVersion.startsWith('phase-6B.6-'));
    assert.equal(res.data.selectedThreshold, 0.4);
    assert.ok(
      Number.isFinite(res.data.predictionProbability) &&
        res.data.predictionProbability >= 0 &&
        res.data.predictionProbability <= 1
    );
    assert.equal(
      res.data.predictionLabel,
      res.data.predictionProbability >= res.data.selectedThreshold ? 1 : 0
    );
    assert.equal(
      res.data.riskCategory,
      expectedRiskBucket(res.data.predictionProbability, res.data.selectedThreshold)
    );
    assert.ok(Number.isFinite(Date.parse(res.data.predictionCutoffAt)));
    assert.ok(
      typeof res.data.warning === 'string' &&
        res.data.warning.toLowerCase().includes('synthetic')
    );
    assert.ok(
      typeof res.data.disclaimer === 'string' &&
        res.data.disclaimer.toLowerCase().includes('synthetic')
    );
    assert.ok(Array.isArray(res.data.dataLimitations) && res.data.dataLimitations.length >= 2);
    assert.equal(res.rawText.includes(E2E_ML_SECRET), false);
    assert.equal(res.rawText.includes('E2E Private Customer A1'), false);

    // Strictly read-only DB guarantee
    const afterCustomers = await Customer.find({ shopId: shopAId }).sort({ _id: 1 }).lean();
    const afterDebts = await Debt.find({ shopId: shopAId }).sort({ _id: 1 }).lean();
    const afterPayments = await Payment.find({ shopId: shopAId }).sort({ _id: 1 }).lean();
    assert.deepEqual(afterCustomers, beforeCustomers);
    assert.deepEqual(afterDebts, beforeDebts);
    assert.deepEqual(afterPayments, beforePayments);
  });

  it('scores cold-start customer with null historical rates against the real FastAPI model', async () => {
    const res = await request(
      `/api/debts/${coldStartDebtA2Id}/repayment-advisory`,
      { token: tokenA }
    );

    assert.equal(res.status, 200);
    assert.equal(proxyCaptures.length, 1);

    const sentPayload = JSON.parse(proxyCaptures[0].rawBody);
    assert.deepEqual(Object.keys(sentPayload), [...FEATURE_COLUMNS]);
    assert.equal(sentPayload.payment_count_at_cutoff, 0);
    assert.equal(sentPayload.amount_paid_at_cutoff, 0);
    assert.equal(sentPayload.outstanding_balance_at_cutoff, 750);
    assert.equal(sentPayload.repayment_ratio_at_cutoff, 0);
    assert.equal(sentPayload.previous_settled_debt_count, 0);
    assert.equal(sentPayload.previous_late_repayment_rate, null);
    assert.equal(sentPayload.previous_on_time_repayment_rate, null);
    assert.equal(res.data.isSyntheticModel, true);
    assert.equal(res.data.advisoryAvailable, true);
  });

  it('excludes target debt from historical customer features even when target debt is settled', async () => {
    const res = await request(
      `/api/debts/${settledDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );

    assert.equal(res.status, 200);
    assert.equal(proxyCaptures.length, 1);

    const sentPayload = JSON.parse(proxyCaptures[0].rawBody);
    // Customer A1 has ONLY this settled debt; excluding target leaves 0 prior settled debts.
    assert.equal(sentPayload.previous_settled_debt_count, 0);
    assert.equal(sentPayload.previous_late_repayment_rate, null);
    assert.equal(sentPayload.previous_on_time_repayment_rate, null);
    assert.equal(sentPayload.repayment_ratio_at_cutoff, 1);
    assert.equal(sentPayload.outstanding_balance_at_cutoff, 0);
  });

  it('enforces real FastAPI X-Internal-ML-Key authentication and fails safely from Express', async () => {
    // Direct call to real FastAPI without key -> 401
    const noKeyRes = await fetch(`${fastApiBaseUrl}/predict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ debt_amount: 100 }),
    });
    assert.equal(noKeyRes.status, 401);

    // Direct call to real FastAPI with wrong key -> 403
    const wrongKeyRes = await fetch(`${fastApiBaseUrl}/predict`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-ML-Key': 'wrong-secret-value',
      },
      body: JSON.stringify({ debt_amount: 100 }),
    });
    assert.equal(wrongKeyRes.status, 403);

    // Express with mismatched internal secret -> FastAPI rejects with 403 -> Express returns safe 502
    process.env.ML_INTERNAL_API_KEY = 'express-has-wrong-secret';
    const expressRes = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(expressRes.status, 502);
    assert.equal(expressRes.data.advisoryAvailable, false);
    assert.equal(expressRes.data.reason, 'ml_upstream_error');
    assert.equal(expressRes.rawText.includes(E2E_ML_SECRET), false);
    assert.equal(expressRes.rawText.includes('express-has-wrong-secret'), false);
    assert.equal(proxyCaptures.length, 1); // No automatic retry
  });

  it('rejects missing JWT, invalid debt ID, and cross-shop access without contacting FastAPI', async () => {
    const noAuth = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`
    );
    assert.equal(noAuth.status, 401);

    const badId = await request('/api/debts/invalid-id/repayment-advisory', {
      token: tokenA,
    });
    assert.equal(badId.status, 400);

    const crossShop = await request(
      `/api/debts/${debtB1Id}/repayment-advisory`,
      { token: tokenA }
    );
    const missing = await request(
      `/api/debts/${new mongoose.Types.ObjectId()}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(crossShop.status, 404);
    assert.equal(missing.status, 404);
    assert.deepEqual(crossShop.data, missing.data);

    assert.equal(proxyCaptures.length, 0);
  });

  it('fails safely for missing config, unreachable FastAPI, timeout, and invalid upstream response', async () => {
    // 1. Missing ML config -> 503
    delete process.env.ML_SERVICE_URL;
    const missingCfg = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(missingCfg.status, 503);
    assert.equal(missingCfg.data.advisoryAvailable, false);
    assert.equal(missingCfg.data.reason, 'ml_service_unavailable');

    // 2. Unreachable loopback port -> 503
    const closedPort = await getFreePort();
    process.env.ML_SERVICE_URL = `http://127.0.0.1:${closedPort}`;
    process.env.ML_TIMEOUT_MS = '1000';
    const unreachable = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(unreachable.status, 503);
    assert.equal(unreachable.data.advisoryAvailable, false);
    assert.equal(unreachable.data.reason, 'ml_service_unavailable');

    // 3. Timeout via fault server -> 504
    process.env.ML_SERVICE_URL = faultBaseUrl;
    process.env.ML_TIMEOUT_MS = '40';
    faultHandler = (_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      }, 200);
    };
    const timedOut = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(timedOut.status, 504);
    assert.equal(timedOut.data.advisoryAvailable, false);
    assert.equal(timedOut.data.reason, 'ml_timeout');

    // 4. Invalid upstream JSON via fault server -> 502
    process.env.ML_TIMEOUT_MS = '1000';
    faultHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{corrupt-json');
    };
    const badUpstream = await request(
      `/api/debts/${confirmedDebtA1Id}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(badUpstream.status, 502);
    assert.equal(badUpstream.data.advisoryAvailable, false);
    assert.equal(badUpstream.data.reason, 'ml_upstream_error');
    assert.equal(badUpstream.rawText.includes(E2E_ML_SECRET), false);
  });

  it('keeps existing auth, customer, debt, balance, and payment APIs operational', async () => {
    const me = await request('/api/auth/me', { token: tokenA });
    assert.equal(me.status, 200);
    assert.equal(me.data.shop.id, shopAId);

    const customers = await request('/api/customers', { token: tokenA });
    assert.equal(customers.status, 200);
    assert.equal(customers.data.count, 2);

    const debts = await request('/api/debts', { token: tokenA });
    assert.equal(debts.status, 200);
    assert.equal(debts.data.count, 3);

    const balance = await request(
      `/api/debts/${confirmedDebtA1Id}/balance`,
      { token: tokenA }
    );
    assert.equal(balance.status, 200);
    assert.equal(balance.data.originalAmount, 1000);
    assert.equal(balance.data.totalPaid, 300);
    assert.equal(balance.data.outstandingBalance, 700);

    const payments = await request('/api/payments', { token: tokenA });
    assert.equal(payments.status, 200);
    assert.equal(payments.data.count, 2);
  });
});
