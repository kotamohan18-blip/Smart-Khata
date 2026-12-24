import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import PaymentReversal from '../src/models/PaymentReversal.js';
import {
  FEATURE_COLUMNS,
  FEATURE_POLICIES,
  MlFeatureError,
  extractDebtFeatures,
} from '../src/services/mlFeatureService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ML_DIR = path.resolve(__dirname, '..', '..', 'ml');

const SHOP_A_EMAIL = 'rev.shop.a@smartkhata-rev-test.local';
const SHOP_B_EMAIL = 'rev.shop.b@smartkhata-rev-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

const makeFutureDate = (days = 10) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

describe('Phase 6E.6: Append-Only Payment Reversal Foundation', () => {
  let server;
  let baseUrl;
  let userAId;
  let shopAId;
  let tokenA;
  let customerAId;
  let userBId;
  let shopBId;
  let tokenB;

  const request = async (method, urlPath, { body, token, headers = {} } = {}) => {
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };
    if (token !== undefined) {
      Object.assign(reqHeaders, buildCookieAuthHeaders(token));
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data, token: extractAuthSession(res, data).authToken };
  };

  const seedConfirmedDebtWithPayment = async (txSuffix, amount = 1000, payAmount = 1000) => {
    const createdAt = new Date(Date.now() - 5 * 86_400_000);
    const confirmedAt = new Date(Date.now() - 4 * 86_400_000);
    const paidAt = new Date(Date.now() - 3 * 86_400_000);
    const debt = await Debt.create({
      transactionId: `SK-REV-${txSuffix}`,
      shopId: shopAId,
      customerId: customerAId,
      amount,
      description: `Reversal test debt ${txSuffix}`,
      dueDate: makeFutureDate(10),
      status: 'confirmed',
      confirmedAt,
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: createdAt, changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: confirmedAt, changedBy: null, method: 'otp_sms' },
      ],
      createdBy: userAId,
      createdAt,
    });
    const payment = await Payment.create({
      paymentId: `PAY-REV-${txSuffix}`,
      shopId: shopAId,
      debtId: debt._id,
      customerId: customerAId,
      amount: payAmount,
      paymentMethod: 'upi',
      status: 'completed',
      paidAt,
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: paidAt,
    });
    return { debt, payment };
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');
    await connectDB();
    await Promise.all([
      User.init(),
      Shop.init(),
      Customer.init(),
      Debt.init(),
      Payment.init(),
      PaymentReversal.init(),
    ]);
    await cleanupTestData();

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'Rev Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876522001',
        password: 'StrongPassword#123',
        shopName: 'Rev Shop A',
        shopPhone: '9876522002',
        address: '10 Reversal Lane, Hyderabad',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;

    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'Rev Customer A', phone: '9876522111' },
    });
    assert.equal(custA.status, 201);
    customerAId = custA.data._id;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Rev Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876523001',
        password: 'StrongPassword#123',
        shopName: 'Rev Shop B',
        shopPhone: '9876523002',
        address: '20 Other Lane, Vijayawada',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
    userBId = regB.data.user.id;
    shopBId = regB.data.shop.id;
  });

  after(async () => {
    await cleanupTestData();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  it('creates required indexes on paymentreversals and blocks mutation/deletion', async () => {
    const indexes = await PaymentReversal.collection.indexes();
    const names = indexes.map((i) => JSON.stringify(i.key));
    assert.ok(names.includes('{"reversalId":1}'));
    assert.ok(names.includes('{"shopId":1,"idempotencyKey":1}'));
    assert.ok(names.includes('{"shopId":1,"paymentId":1,"createdAt":1}'));
    assert.ok(names.includes('{"shopId":1,"debtId":1,"createdAt":1}'));

    await assert.rejects(
      () => PaymentReversal.updateOne({}, { $set: { amount: 1 } }),
      /append-only and cannot be modified or deleted/
    );
    await assert.rejects(
      () => PaymentReversal.deleteMany({}),
      /append-only and cannot be modified or deleted/
    );
  });

  it('supports partial, multiple partial, and full reversals without modifying original Payment', async () => {
    const { payment } = await seedConfirmedDebtWithPayment('MULTI-1', 1000, 1000);
    const beforePay = await Payment.findById(payment._id).lean();

    // Require idempotency key
    const noKey = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      { token: tokenA, body: { amount: 100, reason: 'Missing key' } }
    );
    assert.equal(noKey.status, 400);

    // Partial reversal 1 (300.25) with client injection attempts ignored
    const r1 = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-1' },
        body: {
          amount: 300.25,
          reason: 'Customer return item 1',
          shopId: shopBId,
          recordedBy: userBId,
          effectiveAtSource: 'user_reported',
          createdAt: '2020-01-01T00:00:00.000Z',
        },
      }
    );
    assert.equal(r1.status, 201);
    assert.equal(r1.data.reversal.shopId, shopAId);
    assert.equal(r1.data.reversal.recordedBy, userAId);
    assert.equal(r1.data.reversal.effectiveAtSource, 'recorded_now');
    assert.equal(r1.data.paymentBalance.originalAmount, 1000);
    assert.equal(r1.data.paymentBalance.totalReversed, 300.25);
    assert.equal(r1.data.paymentBalance.effectiveAmount, 699.75);
    assert.equal(r1.data.paymentBalance.isFullyReversed, false);

    // Partial reversal 2 (200.75) with explicit historical user_reported effectiveAt
    const histEff = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const r2 = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-2' },
        body: {
          amount: 200.75,
          reason: 'Cash adjustment',
          effectiveAt: histEff,
        },
      }
    );
    assert.equal(r2.status, 201);
    assert.equal(r2.data.reversal.effectiveAtSource, 'user_reported');
    assert.equal(r2.data.paymentBalance.totalReversed, 501);
    assert.equal(r2.data.paymentBalance.effectiveAmount, 499);

    // Over-reversal (500 > 499) rejected with 400
    const over = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-over' },
        body: { amount: 500, reason: 'Too large' },
      }
    );
    assert.equal(over.status, 400);

    // Sub-paisa amount rejected with 400
    const subPaisa = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-sub' },
        body: { amount: 10.123, reason: 'Sub-paisa' },
      }
    );
    assert.equal(subPaisa.status, 400);

    // Final reversal (499) brings effectiveAmount to exact 0
    const r3 = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-3' },
        body: { amount: 499, reason: 'Remaining full reversal' },
      }
    );
    assert.equal(r3.status, 201);
    assert.equal(r3.data.paymentBalance.effectiveAmount, 0);
    assert.equal(r3.data.paymentBalance.isFullyReversed, true);
    assert.equal(r3.data.paymentBalance.reversalCount, 3);

    // Already fully reversed -> 409
    const afterFull = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-4' },
        body: { amount: 1, reason: 'Extra attempt' },
      }
    );
    assert.equal(afterFull.status, 409);

    // Duplicate idempotency key replays 200 without creating a 4th reversal
    const replay = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-3' },
        body: { amount: 499, reason: 'Remaining full reversal' },
      }
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);

    // Idempotency key reused with different payload -> 409
    const mismatch = await request(
      'POST',
      `/api/payments/${payment._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-multi-3' },
        body: { amount: 100, reason: 'Changed payload' },
      }
    );
    assert.equal(mismatch.status, 409);

    // Reversal history endpoint returns chronological order
    const histRes = await request(
      'GET',
      `/api/payments/${payment._id}/reversals`,
      { token: tokenA }
    );
    assert.equal(histRes.status, 200);
    assert.equal(histRes.data.count, 3);
    assert.equal(histRes.data.paymentBalance.effectiveAmount, 0);

    // Original Payment document MUST be completely untouched
    const afterPay = await Payment.findById(payment._id).lean();
    assert.deepEqual(afterPay, beforePay);

    // Cannot reverse a reversal ID (not found as a Payment)
    const revOfRev = await request(
      'POST',
      `/api/payments/${r1.data.reversal._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-of-rev' },
        body: { amount: 10, reason: 'Invalid reverse of reversal' },
      }
    );
    assert.equal(revOfRev.status, 404);
  });

  it('prevents concurrent over-reversal, cross-shop access, future effectiveAt, and legacy reversed payment mutation', async () => {
    const { payment } = await seedConfirmedDebtWithPayment('CONC-1', 1000, 1000);

    // Two concurrent 600 reversals against a 1000 payment must NEVER leave total > 1000
    const [c1, c2] = await Promise.all([
      request('POST', `/api/payments/${payment._id}/reversals`, {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-conc-1' },
        body: { amount: 600, reason: 'Concurrent A' },
      }),
      request('POST', `/api/payments/${payment._id}/reversals`, {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-conc-2' },
        body: { amount: 600, reason: 'Concurrent B' },
      }),
    ]);
    // Serialized via lease lock: exactly one succeeds (201) and the second
    // is cleanly rejected for insufficient remaining reversible balance (400).
    assert.deepEqual([c1.status, c2.status].sort(), [201, 400]);
    const stored = await PaymentReversal.find({ paymentId: payment._id }).lean();
    const totalPaise = stored.reduce((s, r) => s + Math.round(r.amount * 100), 0);
    assert.ok(totalPaise <= 100000, `Over-reversal detected: ${totalPaise} paise`);

    // Cross-shop reversal and read return identical 404 to missing ID
    const missingId = new mongoose.Types.ObjectId();
    const crossPost = await request('POST', `/api/payments/${payment._id}/reversals`, {
      token: tokenB,
      headers: { 'Idempotency-Key': 'rev-cross-shop' },
      body: { amount: 10, reason: 'Unauthorized' },
    });
    const missPost = await request('POST', `/api/payments/${missingId}/reversals`, {
      token: tokenB,
      headers: { 'Idempotency-Key': 'rev-missing-id' },
      body: { amount: 10, reason: 'Missing' },
    });
    assert.equal(crossPost.status, 404);
    assert.equal(missPost.status, 404);
    assert.deepEqual(crossPost.data, missPost.data);

    const crossGet = await request('GET', `/api/payments/${payment._id}/reversals`, {
      token: tokenB,
    });
    assert.equal(crossGet.status, 404);

    // Future effectiveAt rejected with 400
    const futureEff = await request('POST', `/api/payments/${payment._id}/reversals`, {
      token: tokenA,
      headers: { 'Idempotency-Key': 'rev-future' },
      body: {
        amount: 10,
        reason: 'Future date',
        effectiveAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    assert.equal(futureEff.status, 400);

    // Legacy status='reversed' payment rejected with 409
    const legacyRevPay = await Payment.create({
      paymentId: 'PAY-REV-LEG-001',
      shopId: shopAId,
      debtId: payment.debtId,
      customerId: customerAId,
      amount: 100,
      paymentMethod: 'cash',
      status: 'reversed',
      recordedBy: userAId,
    });
    const revLegacyRes = await request(
      'POST',
      `/api/payments/${legacyRevPay._id}/reversals`,
      {
        token: tokenA,
        headers: { 'Idempotency-Key': 'rev-legacy-1' },
        body: { amount: 100, reason: 'Legacy reversed payment' },
      }
    );
    assert.equal(revLegacyRes.status, 409);

    // No PUT/PATCH/DELETE endpoints on reversals
    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      const res = await request(m, `/api/payments/${payment._id}/reversals`, {
        token: tokenA,
      });
      assert.equal(res.status, 404);
    }
  });

  it('enforces all 4 point-in-time reversal quadrants, provenance, legacy ambiguity, and exact JS/Python parity', () => {
    const cutoff = '2026-01-10T00:00:00Z';
    const debt = {
      debtId: 'REV-PT-D1',
      shopId: 'REV-S1',
      customerId: 'REV-C1',
      amount: 1000,
      status: 'confirmed',
      createdAt: '2026-01-01T00:00:00Z',
      dueDate: '2026-01-20T00:00:00Z',
      statusHistory: [
        { toStatus: 'pending_confirmation', changedAt: '2026-01-01T00:00:00Z' },
        { toStatus: 'confirmed', changedAt: '2026-01-02T00:00:00Z' },
      ],
    };
    const pay = {
      paymentId: 'REV-PT-P1',
      debtId: 'REV-PT-D1',
      shopId: 'REV-S1',
      customerId: 'REV-C1',
      amount: 800,
      paymentMethod: 'upi',
      status: 'completed',
      paidAt: '2026-01-03T00:00:00Z',
      paidAtSource: 'recorded_now',
      createdAt: '2026-01-03T00:00:00Z',
    };

    const q1 = { // effective <= T AND created <= T -> ACTIVE (reduces by 200)
      reversalId: 'R-Q1', paymentId: 'REV-PT-P1', debtId: 'REV-PT-D1',
      shopId: 'REV-S1', customerId: 'REV-C1', amount: 200,
      effectiveAt: '2026-01-05T00:00:00Z', effectiveAtSource: 'recorded_now',
      createdAt: '2026-01-05T00:00:00Z',
    };
    const q2 = { // effective <= T BUT created > T -> NOT active at T (backdated!)
      reversalId: 'R-Q2', paymentId: 'REV-PT-P1', debtId: 'REV-PT-D1',
      shopId: 'REV-S1', customerId: 'REV-C1', amount: 150,
      effectiveAt: '2026-01-06T00:00:00Z', effectiveAtSource: 'recorded_now',
      createdAt: '2026-01-12T00:00:00Z',
    };
    const q3 = { // effective > T BUT created <= T -> NOT active at T
      reversalId: 'R-Q3', paymentId: 'REV-PT-P1', debtId: 'REV-PT-D1',
      shopId: 'REV-S1', customerId: 'REV-C1', amount: 100,
      effectiveAt: '2026-01-15T00:00:00Z', effectiveAtSource: 'recorded_now',
      createdAt: '2026-01-08T00:00:00Z',
    };
    const q4 = { // effective > T AND created > T -> NOT active at T
      reversalId: 'R-Q4', paymentId: 'REV-PT-P1', debtId: 'REV-PT-D1',
      shopId: 'REV-S1', customerId: 'REV-C1', amount: 50,
      effectiveAt: '2026-01-16T00:00:00Z', effectiveAtSource: 'recorded_now',
      createdAt: '2026-01-14T00:00:00Z',
    };

    const jsFeatures = extractDebtFeatures({
      targetDebt: debt,
      targetPayments: [pay],
      targetReversals: [q1, q2, q3, q4],
      predictionCutoffAt: cutoff,
      featurePolicy: FEATURE_POLICIES.STRICT,
      requireStatusHistory: true,
    });

    assert.deepEqual(Object.keys(jsFeatures), [...FEATURE_COLUMNS]);
    assert.equal(jsFeatures.payment_count_at_cutoff, 1);
    assert.equal(jsFeatures.amount_paid_at_cutoff, 600); // 800 - 200 (only q1 active!)
    assert.equal(jsFeatures.outstanding_balance_at_cutoff, 400);
    assert.equal(jsFeatures.repayment_ratio_at_cutoff, 0.6);

    // Cross-check exact Python parity with the exact same 4 reversals
    const pyScript = `
import json, sys, pandas as pd
from src.features import FEATURE_COLUMNS, build_feature_dataset
payload = json.loads(sys.argv[1])
debts = pd.DataFrame([payload["debt"]])
pays = pd.DataFrame([payload["pay"]])
revs = pd.DataFrame(payload["revs"])
feats, excl = build_feature_dataset(
    debts, pays, as_of_date="2026-01-25T00:00:00Z",
    feature_policy="strict", include_labels=False, reversals_df=revs,
)
row = feats.iloc[0]
print(json.dumps({c: (None if pd.isna(row[c]) else row[c].item() if hasattr(row[c], "item") else row[c]) for c in FEATURE_COLUMNS}))
`;
    const pyInput = {
      debt: {
        debt_id: debt.debtId, shop_ref: debt.shopId, customer_ref: debt.customerId,
        amount: debt.amount, status: debt.status, created_at: debt.createdAt,
        due_date: debt.dueDate, prediction_cutoff_at: cutoff,
      },
      pay: {
        payment_id: pay.paymentId, debt_id: pay.debtId, shop_ref: pay.shopId,
        customer_ref: pay.customerId, amount: pay.amount, payment_method: pay.paymentMethod,
        status: pay.status, paid_at: pay.paidAt, paid_at_source: pay.paidAtSource,
        created_at: pay.createdAt,
      },
      revs: [q1, q2, q3, q4].map((r) => ({
        reversal_id: r.reversalId, payment_id: r.paymentId, debt_id: r.debtId,
        shop_ref: r.shopId, customer_ref: r.customerId, amount: r.amount,
        effective_at: r.effectiveAt, effective_at_source: r.effectiveAtSource,
        created_at: r.createdAt,
      })),
    };
    const pyOut = JSON.parse(
      execFileSync('python', ['-c', pyScript, JSON.stringify(pyInput)], {
        cwd: ML_DIR,
        encoding: 'utf8',
      })
    );
    for (const col of FEATURE_COLUMNS) {
      assert.strictEqual(jsFeatures[col], pyOut[col], `JS/Python mismatch on ${col}`);
    }

    // Legacy status='reversed' without reversal event rejected under strict
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: debt,
          targetPayments: [{ ...pay, status: 'reversed' }],
          predictionCutoffAt: cutoff,
          featurePolicy: FEATURE_POLICIES.STRICT,
          requireStatusHistory: true,
        }),
      (err) => err instanceof MlFeatureError && err.code === 'LEGACY_REVERSED_PAYMENT'
    );

    // User-reported active reversal rejected under strict
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: debt,
          targetPayments: [pay],
          targetReversals: [{ ...q1, effectiveAtSource: 'user_reported' }],
          predictionCutoffAt: cutoff,
          featurePolicy: FEATURE_POLICIES.STRICT,
          requireStatusHistory: true,
        }),
      (err) => err instanceof MlFeatureError && err.code === 'UNVERIFIED_PROVENANCE'
    );

    // Zero PII / identifiers in output
    const serialized = JSON.stringify(jsFeatures);
    for (const forbidden of ['REV-PT-D1', 'REV-PT-P1', 'REV-S1', 'REV-C1', 'R-Q1']) {
      assert.equal(serialized.includes(forbidden), false);
    }
  });
});
