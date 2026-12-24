import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import http from 'node:http';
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

const SHOP_A_EMAIL = 'advisory.shop.a@smartkhata-advisory-test.local';
const SHOP_B_EMAIL = 'advisory.shop.b@smartkhata-advisory-test.local';
const TEST_ML_SECRET = 'test-internal-ml-secret-phase-6d5-never-log';

const validPredictionPayload = {
  prediction_probability: 0.42,
  prediction_label: 1,
  risk_category: 'high',
  model_name: 'logistic_regression',
  model_version: 'phase-6B.6-test-fixture',
  selected_threshold: 0.4,
  is_synthetic_model: true,
  warning: 'Synthetic demonstration model only. Not a real credit risk score.',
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

const readRawBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

const makeDaysFromNow = (days) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

describe('Phase 6D.5: Protected Repayment Advisory Endpoint', () => {
  let appServer;
  let baseUrl;
  let mlServer;
  let mlBaseUrl;
  let originalEnv = {};
  let mlHandler;
  let mlRequests = [];

  let userAId;
  let shopAId;
  let tokenA;
  let customerA1Id;
  let customerA2Id;

  let userBId;
  let shopBId;
  let tokenB;
  let customerB1Id;

  let confirmedDebtAId;
  let priorSettledDebtAId;
  let pendingDebtAId;
  let disputedDebtAId;
  let cancelledDebtAId;
  let debtBId;

  const request = async (path, { token, method = 'GET', body } = {}) => {
    const headers = {};
    if (token !== undefined) {
      Object.assign(headers, buildCookieAuthHeaders(token));
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = JSON.parse(text);
    return { status: res.status, data, rawText: text, token: extractAuthSession(res, data).authToken };
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');

    originalEnv = {
      ML_SERVICE_URL: process.env.ML_SERVICE_URL,
      ML_INTERNAL_API_KEY: process.env.ML_INTERNAL_API_KEY,
      ML_TIMEOUT_MS: process.env.ML_TIMEOUT_MS,
    };

    await connectDB();
    assert.equal(
      mongoose.connection.readyState,
      1,
      'MongoDB must be running before running tests'
    );

    await Promise.all([
      User.init(),
      Shop.init(),
      Customer.init(),
      Debt.init(),
      Payment.init(),
    ]);
    await cleanupTestData();

    // Start ephemeral mock FastAPI server
    mlServer = http.createServer(async (req, res) => {
      const rawBody = await readRawBody(req);
      mlRequests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: rawBody ? JSON.parse(rawBody) : null,
      });
      await mlHandler(req, res, rawBody);
    });
    await new Promise((resolve) => mlServer.listen(0, '127.0.0.1', resolve));
    mlBaseUrl = `http://127.0.0.1:${mlServer.address().port}`;

    // Start Express test server
    appServer = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => appServer.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${appServer.address().port}`;

    // Register Shopkeeper A & Shopkeeper B
    const regA = await request('/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Advisory Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876591001',
        password: 'StrongPassword#123',
        shopName: 'Advisory Shop A',
        shopPhone: '9876591002',
        address: '12 Market Road, Hyderabad',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;

    const regB = await request('/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Advisory Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876592001',
        password: 'StrongPassword#123',
        shopName: 'Advisory Shop B',
        shopPhone: '9876592002',
        address: '45 Station Road, Vijayawada',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
    userBId = regB.data.user.id;
    shopBId = regB.data.shop.id;

    // Create customers with distinct PII to assert none leaks to FastAPI or response
    const custA1 = await Customer.create({
      name: 'Sensitive Customer A1',
      phone: '9876500111',
      email: 'private.a1@example.local',
      shopId: shopAId,
    });
    customerA1Id = custA1._id;

    const custA2 = await Customer.create({
      name: 'Other Customer A2',
      phone: '9876500222',
      email: 'private.a2@example.local',
      shopId: shopAId,
    });
    customerA2Id = custA2._id;

    const custB1 = await Customer.create({
      name: 'Cross Shop Customer B1',
      phone: '9876500333',
      shopId: shopBId,
    });
    customerB1Id = custB1._id;

    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 86_400_000);
    const fiveDaysAgo = new Date(now - 5 * 86_400_000);
    const threeDaysAgo = new Date(now - 3 * 86_400_000);
    const twoDaysAgo = new Date(now - 2 * 86_400_000);
    const oneDayAgo = new Date(now - 1 * 86_400_000);
    const inSevenDays = makeDaysFromNow(7);

    // Prior settled debt for Customer A1 (settled on time before cutoff)
    const priorSettled = await Debt.create({
      transactionId: 'SK-ADV-PRIOR-001',
      shopId: shopAId,
      customerId: customerA1Id,
      amount: 500,
      description: 'Private groceries note prior',
      dueDate: twoDaysAgo,
      status: 'settled',
      confirmedAt: tenDaysAgo,
      settledAt: threeDaysAgo,
      settledRecordedAt: threeDaysAgo,
      settledAtSource: 'recorded_now',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: tenDaysAgo, changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: tenDaysAgo, changedBy: null, method: 'otp_sms' },
        { fromStatus: 'confirmed', toStatus: 'settled', changedAt: threeDaysAgo, changedBy: userAId, method: 'payment_settlement' },
      ],
      createdBy: userAId,
      createdAt: tenDaysAgo,
    });
    priorSettledDebtAId = priorSettled._id;

    await Payment.create({
      paymentId: 'PAY-ADV-PRIOR-001',
      shopId: shopAId,
      debtId: priorSettledDebtAId,
      customerId: customerA1Id,
      amount: 500,
      paymentMethod: 'cash',
      note: 'Sensitive payment note prior',
      status: 'completed',
      paidAt: threeDaysAgo,
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: threeDaysAgo,
    });

    // Prior settled debt for a DIFFERENT customer in Shop A (must NOT enter A1 history)
    const otherCustDebt = await Debt.create({
      transactionId: 'SK-ADV-OTHER-001',
      shopId: shopAId,
      customerId: customerA2Id,
      amount: 700,
      description: 'Customer A2 private debt',
      dueDate: fiveDaysAgo,
      status: 'settled',
      confirmedAt: tenDaysAgo,
      settledAt: twoDaysAgo,
      settledRecordedAt: twoDaysAgo,
      settledAtSource: 'recorded_now',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: tenDaysAgo, changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: tenDaysAgo, changedBy: null, method: 'otp_sms' },
        { fromStatus: 'confirmed', toStatus: 'settled', changedAt: twoDaysAgo, changedBy: userAId, method: 'payment_settlement' },
      ],
      createdBy: userAId,
      createdAt: tenDaysAgo,
    });
    await Payment.create({
      paymentId: 'PAY-ADV-OTHER-001',
      shopId: shopAId,
      debtId: otherCustDebt._id,
      customerId: customerA2Id,
      amount: 700,
      paymentMethod: 'upi',
      status: 'completed',
      paidAt: twoDaysAgo,
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: twoDaysAgo,
    });

    // Target confirmed debt for Customer A1 with 1 partial payment
    const confirmedDebt = await Debt.create({
      transactionId: 'SK-ADV-TARGET-001',
      shopId: shopAId,
      customerId: customerA1Id,
      amount: 1000,
      description: 'Highly sensitive credit description',
      dueDate: inSevenDays,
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
    confirmedDebtAId = confirmedDebt._id;

    await Payment.create({
      paymentId: 'PAY-ADV-TARGET-001',
      shopId: shopAId,
      debtId: confirmedDebtAId,
      customerId: customerA1Id,
      amount: 250,
      paymentMethod: 'cash',
      note: 'Sensitive partial payment note',
      status: 'completed',
      paidAt: oneDayAgo,
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: oneDayAgo,
    });

    // Note: legacy reversed payment without PaymentReversal event is tested
    // separately below (must return 422 legacy_reversed_payment_ambiguous).

    // Excluded status debts
    const pendingDebt = await Debt.create({
      transactionId: 'SK-ADV-PEND-001',
      shopId: shopAId,
      customerId: customerA1Id,
      amount: 400,
      description: 'Pending debt',
      dueDate: inSevenDays,
      status: 'pending_confirmation',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: oneDayAgo, changedBy: userAId, method: 'api_create' },
      ],
      createdBy: userAId,
    });
    pendingDebtAId = pendingDebt._id;

    const disputedDebt = await Debt.create({
      transactionId: 'SK-ADV-DISP-001',
      shopId: shopAId,
      customerId: customerA1Id,
      amount: 400,
      description: 'Disputed debt',
      dueDate: inSevenDays,
      status: 'disputed',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: twoDaysAgo, changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'disputed', changedAt: oneDayAgo, changedBy: userAId, method: 'manual' },
      ],
      createdBy: userAId,
    });
    disputedDebtAId = disputedDebt._id;

    const cancelledDebt = await Debt.create({
      transactionId: 'SK-ADV-CANC-001',
      shopId: shopAId,
      customerId: customerA1Id,
      amount: 400,
      description: 'Cancelled debt',
      dueDate: inSevenDays,
      status: 'cancelled',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: twoDaysAgo, changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'cancelled', changedAt: oneDayAgo, changedBy: userAId, method: 'manual' },
      ],
      createdBy: userAId,
    });
    cancelledDebtAId = cancelledDebt._id;

    // Cross-shop confirmed debt in Shop B
    const debtB = await Debt.create({
      transactionId: 'SK-ADV-SHOPB-001',
      shopId: shopBId,
      customerId: customerB1Id,
      amount: 800,
      description: 'Shop B debt',
      dueDate: inSevenDays,
      status: 'confirmed',
      confirmedAt: twoDaysAgo,
      createdBy: userBId,
      createdAt: threeDaysAgo,
    });
    debtBId = debtB._id;
  });

  beforeEach(() => {
    mlRequests = [];
    process.env.ML_SERVICE_URL = mlBaseUrl;
    process.env.ML_INTERNAL_API_KEY = TEST_ML_SECRET;
    process.env.ML_TIMEOUT_MS = '1500';
    mlHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(validPredictionPayload));
    };
  });

  after(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await cleanupTestData();
    await new Promise((resolve) => appServer.close(resolve));
    await new Promise((resolve) => mlServer.close(resolve));
    await mongoose.disconnect();
  });

  it('rejects unauthenticated requests with 401 without contacting ML service', async () => {
    const res = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`
    );
    assert.equal(res.status, 401);
    assert.equal(mlRequests.length, 0);
  });

  it('rejects invalid debtId format with 400', async () => {
    const res = await request('/api/debts/not-a-valid-id/repayment-advisory', {
      token: tokenA,
    });
    assert.equal(res.status, 400);
    assert.equal(mlRequests.length, 0);
  });

  it('rejects client-supplied query and body parameters with 400', async () => {
    const attempts = [
      `?shopId=${shopBId}`,
      `?customerId=${customerA1Id}`,
      '?debt_amount=100',
      '?predictionCutoffAt=2026-01-01T00:00:00Z',
    ];
    for (const qs of attempts) {
      const res = await request(
        `/api/debts/${confirmedDebtAId}/repayment-advisory${qs}`,
        { token: tokenA }
      );
      assert.equal(res.status, 400, `Expected 400 for query ${qs}`);
    }

    const bodyRes = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ shopId: String(shopBId), debt_amount: 1 });
      const target = new URL(
        `${baseUrl}/api/debts/${confirmedDebtAId}/repayment-advisory`
      );
      const req = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'GET',
          headers: {
            ...buildCookieAuthHeaders(tokenA),
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () =>
            resolve({ status: res.statusCode, data: JSON.parse(raw) })
          );
        }
      );
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
    assert.equal(bodyRes.status, 400);
    assert.equal(mlRequests.length, 0);
  });

  it('returns identical 404 for nonexistent and cross-shop debts without calling ML', async () => {
    const missingId = new mongoose.Types.ObjectId();
    const missingRes = await request(
      `/api/debts/${missingId}/repayment-advisory`,
      { token: tokenA }
    );
    const crossShopRes = await request(
      `/api/debts/${debtBId}/repayment-advisory`,
      { token: tokenA }
    );
    const reverseCrossShopRes = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`,
      { token: tokenB }
    );

    assert.equal(missingRes.status, 404);
    assert.equal(crossShopRes.status, 404);
    assert.equal(reverseCrossShopRes.status, 404);
    assert.deepEqual(crossShopRes.data, missingRes.data);
    assert.deepEqual(reverseCrossShopRes.data, missingRes.data);
    assert.equal(mlRequests.length, 0);
  });

  it('returns 409 unavailable for pending, disputed, and cancelled debts without calling ML', async () => {
    for (const debtId of [pendingDebtAId, disputedDebtAId, cancelledDebtAId]) {
      const res = await request(`/api/debts/${debtId}/repayment-advisory`, {
        token: tokenA,
      });
      assert.equal(res.status, 409);
      assert.equal(res.data.advisoryAvailable, false);
      assert.equal(res.data.advisoryOnly, true);
      assert.equal(res.data.isSyntheticModel, true);
      assert.equal(res.data.status, 'unavailable');
      assert.equal(res.data.reason, 'debt_status_not_eligible');
    }
    assert.equal(mlRequests.length, 0);
  });

  it('sends strictly the 10 numeric features with zero PII and returns advisory response', async () => {
    const beforeDebt = await Debt.findById(confirmedDebtAId).lean();
    const beforePayments = await Payment.find({ debtId: confirmedDebtAId })
      .sort({ _id: 1 })
      .lean();

    const res = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`,
      { token: tokenA }
    );

    assert.equal(res.status, 200);
    assert.equal(mlRequests.length, 1);

    const mlReq = mlRequests[0];
    assert.equal(mlReq.method, 'POST');
    assert.equal(mlReq.url, '/predict');
    assert.equal(mlReq.headers['x-internal-ml-key'], TEST_ML_SECRET);

    // Exact 10 canonical features in order, zero PII or identifiers
    assert.deepEqual(Object.keys(mlReq.body), [...FEATURE_COLUMNS]);
    assert.equal(mlReq.body.debt_amount, 1000);
    assert.equal(mlReq.body.payment_count_at_cutoff, 1);
    assert.equal(mlReq.body.amount_paid_at_cutoff, 250);
    assert.equal(mlReq.body.outstanding_balance_at_cutoff, 750);
    assert.equal(mlReq.body.repayment_ratio_at_cutoff, 0.25);
    assert.equal(mlReq.body.previous_settled_debt_count, 1);
    assert.equal(mlReq.body.previous_late_repayment_rate, 0);
    assert.equal(mlReq.body.previous_on_time_repayment_rate, 1);

    const serializedMlBody = JSON.stringify(mlReq.body);
    for (const forbidden of [
      'Sensitive Customer A1',
      '9876500111',
      'private.a1@example.local',
      'Highly sensitive credit description',
      'Sensitive partial payment note',
      'SK-ADV-TARGET-001',
      String(confirmedDebtAId),
      String(customerA1Id),
      String(shopAId),
    ]) {
      assert.equal(serializedMlBody.includes(forbidden), false);
    }

    // Advisory response contract & labels
    assert.equal(res.data.advisoryAvailable, true);
    assert.equal(res.data.advisoryOnly, true);
    assert.equal(res.data.syntheticDemonstration, true);
    assert.equal(res.data.isSyntheticModel, true);
    assert.equal(res.data.status, 'synthetic_demonstration');
    assert.equal(res.data.debtId, String(confirmedDebtAId));
    assert.equal(res.data.transactionId, 'SK-ADV-TARGET-001');
    assert.equal(res.data.predictionProbability, 0.42);
    assert.equal(res.data.predictionLabel, 1);
    assert.equal(res.data.riskCategory, 'high');
    assert.equal(res.data.modelName, 'logistic_regression');
    assert.equal(res.data.modelVersion, 'phase-6B.6-test-fixture');
    assert.equal(res.data.selectedThreshold, 0.4);
    assert.ok(Number.isFinite(Date.parse(res.data.predictionCutoffAt)));
    assert.ok(typeof res.data.warning === 'string' && res.data.warning.length > 0);
    assert.ok(
      typeof res.data.disclaimer === 'string' &&
        res.data.disclaimer.toLowerCase().includes('synthetic')
    );
    assert.ok(Array.isArray(res.data.dataLimitations) && res.data.dataLimitations.length >= 2);
    assert.equal(res.rawText.includes(TEST_ML_SECRET), false);
    assert.equal(res.rawText.includes('Sensitive Customer A1'), false);
    assert.equal(res.rawText.includes('9876500111'), false);

    // Strictly read-only: debt and payments unchanged
    const afterDebt = await Debt.findById(confirmedDebtAId).lean();
    const afterPayments = await Payment.find({ debtId: confirmedDebtAId })
      .sort({ _id: 1 })
      .lean();
    assert.deepEqual(afterDebt, beforeDebt);
    assert.deepEqual(afterPayments, beforePayments);
  });

  it('returns 409 unavailable if the target debt references a missing/cross-shop customer', async () => {
    const orphanDebt = await Debt.create({
      transactionId: 'SK-ADV-ORPHAN-CUST',
      shopId: shopAId,
      customerId: customerB1Id, // belongs to Shop B
      amount: 300,
      description: 'Cross-shop corrupted customer ref',
      dueDate: makeDaysFromNow(5),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 86_400_000),
      createdBy: userAId,
      createdAt: new Date(Date.now() - 2 * 86_400_000),
    });

    try {
      const res = await request(
        `/api/debts/${orphanDebt._id}/repayment-advisory`,
        { token: tokenA }
      );
      assert.equal(res.status, 409);
      assert.equal(res.data.advisoryAvailable, false);
      assert.equal(res.data.reason, 'customer_relationship_unavailable');
      assert.equal(mlRequests.length, 0);
    } finally {
      await Debt.deleteOne({ _id: orphanDebt._id });
    }
  });

  it('returns 422 unavailable when debt/payment history is inconsistent (overpayment or sub-paisa)', async () => {
    // Insert raw legacy sub-paisa debt bypassing Mongoose schema validation
    // (Phase 6E.2 now rejects sub-paisa amounts on new writes via Debt schema).
    const badDebtId = new mongoose.Types.ObjectId();
    const badDebtCreatedAt = new Date(Date.now() - 2 * 86_400_000);
    await Debt.collection.insertOne({
      _id: badDebtId,
      transactionId: 'SK-ADV-BAD-HIST',
      shopId: new mongoose.Types.ObjectId(shopAId),
      customerId: new mongoose.Types.ObjectId(customerA2Id),
      amount: 100.123, // legacy sub-paisa value
      description: 'Sub-paisa legacy amount',
      dueDate: makeDaysFromNow(5),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 86_400_000),
      createdBy: new mongoose.Types.ObjectId(userAId),
      createdAt: badDebtCreatedAt,
      updatedAt: badDebtCreatedAt,
    });
    const badDebt = { _id: badDebtId };

    const mismatchedPayDebt = await Debt.create({
      transactionId: 'SK-ADV-MISMATCH-PAY',
      shopId: shopAId,
      customerId: customerA2Id,
      amount: 500,
      description: 'Debt with mismatched payment customerId',
      dueDate: makeDaysFromNow(5),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 86_400_000),
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: new Date(Date.now() - 2 * 86_400_000), changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: new Date(Date.now() - 86_400_000), changedBy: null, method: 'otp_sms' },
      ],
      createdBy: userAId,
      createdAt: new Date(Date.now() - 2 * 86_400_000),
    });

    const mismatchedPayment = await Payment.create({
      paymentId: 'PAY-ADV-MISMATCH-001',
      shopId: shopAId,
      debtId: mismatchedPayDebt._id,
      customerId: customerA1Id, // intentionally mismatched from debt.customerId
      amount: 100,
      paymentMethod: 'cash',
      status: 'completed',
      paidAt: new Date(Date.now() - 12 * 3_600_000),
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: new Date(Date.now() - 12 * 3_600_000),
    });

    try {
      const subPaisaRes = await request(
        `/api/debts/${badDebt._id}/repayment-advisory`,
        { token: tokenA }
      );
      assert.equal(subPaisaRes.status, 422);
      assert.equal(subPaisaRes.data.advisoryAvailable, false);
      assert.equal(subPaisaRes.data.reason, 'data_inconsistent_or_incomplete');

      const mismatchRes = await request(
        `/api/debts/${mismatchedPayDebt._id}/repayment-advisory`,
        { token: tokenA }
      );
      assert.equal(mismatchRes.status, 422);
      assert.equal(mismatchRes.data.advisoryAvailable, false);
      assert.equal(mismatchRes.data.reason, 'data_inconsistent_or_incomplete');
      assert.equal(mlRequests.length, 0);
    } finally {
      await Payment.deleteOne({ _id: mismatchedPayment._id });
      await Debt.deleteMany({ _id: { $in: [badDebt._id, mismatchedPayDebt._id] } });
    }
  });

  it('handles ML service unavailability, timeout, bad config, and invalid response safely', async () => {
    // 1. Missing config -> 503
    delete process.env.ML_SERVICE_URL;
    const noConfigRes = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(noConfigRes.status, 503);
    assert.equal(noConfigRes.data.advisoryAvailable, false);
    assert.equal(noConfigRes.data.reason, 'ml_service_unavailable');
    assert.equal(noConfigRes.rawText.includes(TEST_ML_SECRET), false);

    // 2. Upstream 503 -> 503
    process.env.ML_SERVICE_URL = mlBaseUrl;
    mlHandler = (_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: `Model down ${TEST_ML_SECRET}` }));
    };
    const downRes = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(downRes.status, 503);
    assert.equal(downRes.data.reason, 'ml_service_unavailable');
    assert.equal(downRes.rawText.includes(TEST_ML_SECRET), false);

    // 3. Invalid upstream JSON -> 502
    mlHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-json');
    };
    const badJsonRes = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(badJsonRes.status, 502);
    assert.equal(badJsonRes.data.reason, 'ml_upstream_error');

    // 4. Timeout -> 504
    process.env.ML_TIMEOUT_MS = '30';
    mlHandler = (_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(validPredictionPayload));
        }
      }, 150);
    };
    const timeoutRes = await request(
      `/api/debts/${confirmedDebtAId}/repayment-advisory`,
      { token: tokenA }
    );
    assert.equal(timeoutRes.status, 504);
    assert.equal(timeoutRes.data.reason, 'ml_timeout');
    assert.equal(timeoutRes.rawText.includes(TEST_ML_SECRET), false);
  });

  it('returns 422 unverified_temporal_provenance for legacy debts lacking statusHistory or payments lacking recorded_now paidAt', async () => {
    const legacyDebt = await Debt.create({
      transactionId: 'SK-ADV-LEGACY-PROV',
      shopId: shopAId,
      customerId: customerA2Id,
      amount: 500,
      description: 'Legacy debt without statusHistory',
      dueDate: makeDaysFromNow(5),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 86_400_000),
      createdBy: userAId,
      createdAt: new Date(Date.now() - 2 * 86_400_000),
    });

    try {
      const res = await request(
        `/api/debts/${legacyDebt._id}/repayment-advisory`,
        { token: tokenA }
      );
      assert.equal(res.status, 422);
      assert.equal(res.data.advisoryAvailable, false);
      assert.equal(res.data.reason, 'unverified_temporal_provenance');
      assert.equal(mlRequests.length, 0);
    } finally {
      await Debt.deleteOne({ _id: legacyDebt._id });
    }
  });

  it('returns 422 legacy_reversed_payment_ambiguous for legacy status=reversed payment lacking reversal event', async () => {
    const d = await Debt.create({
      transactionId: 'SK-ADV-LEG-REV-D',
      shopId: shopAId,
      customerId: customerA2Id,
      amount: 500,
      description: 'Debt with legacy reversed payment',
      dueDate: makeDaysFromNow(5),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 86_400_000),
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: new Date(Date.now() - 2 * 86_400_000), changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: new Date(Date.now() - 86_400_000), changedBy: null, method: 'otp_sms' },
      ],
      createdBy: userAId,
      createdAt: new Date(Date.now() - 2 * 86_400_000),
    });
    const p = await Payment.create({
      paymentId: 'PAY-ADV-LEG-REV-P',
      shopId: shopAId,
      debtId: d._id,
      customerId: customerA2Id,
      amount: 100,
      paymentMethod: 'upi',
      status: 'reversed',
      paidAt: new Date(Date.now() - 12 * 3_600_000),
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: new Date(Date.now() - 12 * 3_600_000),
    });

    try {
      const res = await request(`/api/debts/${d._id}/repayment-advisory`, {
        token: tokenA,
      });
      assert.equal(res.status, 422);
      assert.equal(res.data.advisoryAvailable, false);
      assert.equal(res.data.reason, 'legacy_reversed_payment_ambiguous');
      assert.equal(mlRequests.length, 0);
    } finally {
      await Payment.deleteOne({ _id: p._id });
      await Debt.deleteOne({ _id: d._id });
    }
  });
});
