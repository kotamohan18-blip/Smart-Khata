import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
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
import FinancialOperationLock from '../src/models/FinancialOperationLock.js';
import {
  FinancialLockError,
  acquireDebtLock,
  buildDebtLockKey,
  releaseDebtLock,
} from '../src/utils/financialLock.js';

const SHOP_A_EMAIL = 'revint.a@smartkhata-revint-test.local';
const SHOP_B_EMAIL = 'revint.b@smartkhata-revint-test.local';

const makeFutureDate = (days = 10) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await FinancialOperationLock.collection.deleteMany({ shopId: { $in: shopIds } });
  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6E.6.1: Reversal Integrity, Unified Balance & Settlement Reconciliation', () => {
  let server;
  let baseUrl;
  let userAId;
  let shopAId;
  let tokenA;
  let customerAId;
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

  const seedConfirmedDebt = async (suffix, amount = 1000) => {
    const createdAt = new Date(Date.now() - 5 * 86_400_000);
    const confirmedAt = new Date(Date.now() - 4 * 86_400_000);
    return Debt.create({
      transactionId: `SK-RI-${suffix}`,
      shopId: shopAId,
      customerId: customerAId,
      amount,
      description: `Integrity test debt ${suffix}`,
      dueDate: makeFutureDate(10),
      status: 'confirmed',
      confirmedAt,
      confirmationMethod: 'otp_sms',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: createdAt, changedBy: userAId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: confirmedAt, changedBy: null, method: 'otp_sms' },
      ],
      createdBy: userAId,
      createdAt,
    });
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
      FinancialOperationLock.init(),
    ]);
    await cleanupTestData();

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'RI Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876519001',
        password: 'StrongPassword#123',
        shopName: 'RI Shop A',
        shopPhone: '9876519002',
        address: '10 Integrity Road, Hyderabad',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;

    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'RI Customer A', phone: '9876519111' },
    });
    assert.equal(custA.status, 201);
    customerAId = custA.data._id;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'RI Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876519201',
        password: 'StrongPassword#123',
        shopName: 'RI Shop B',
        shopPhone: '9876519202',
        address: '20 Other Road, Vijayawada',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
  });

  after(async () => {
    await cleanupTestData();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  it('enforces lock ownership tokens, fails closed on active lock, and takes over expired leases', async () => {
    const fakeDebtId = new mongoose.Types.ObjectId();
    const shopObjId = new mongoose.Types.ObjectId(shopAId);

    // 1. Acquire lock with very short lease
    const lock1 = await acquireDebtLock({
      shopId: shopObjId,
      debtId: fakeDebtId,
      leaseMs: 120,
      waitTimeoutMs: 500,
      ownerToken: 'owner-1',
    });
    assert.equal(lock1.key, buildDebtLockKey(shopObjId, fakeDebtId));

    // 2. Wrong ownerToken cannot release active lock
    const wrongRelease = await releaseDebtLock({
      key: lock1.key,
      ownerToken: 'impostor-token',
    });
    assert.equal(wrongRelease, false);

    // 3. Active lock blocks another acquirer when waitTimeoutMs is short (fail closed)
    await assert.rejects(
      () =>
        acquireDebtLock({
          shopId: shopObjId,
          debtId: fakeDebtId,
          leaseMs: 1000,
          waitTimeoutMs: 40,
          ownerToken: 'owner-2',
        }),
      (err) => err instanceof FinancialLockError && err.status === 409
    );

    // 4. After lease expires, another owner safely takes over
    await new Promise((r) => setTimeout(r, 150));
    const lock2 = await acquireDebtLock({
      shopId: shopObjId,
      debtId: fakeDebtId,
      leaseMs: 5000,
      waitTimeoutMs: 500,
      ownerToken: 'owner-2',
    });
    assert.equal(lock2.ownerToken, 'owner-2');

    // 5. Stale owner-1 cannot release owner-2's lock
    assert.equal(
      await releaseDebtLock({ key: lock2.key, ownerToken: 'owner-1' }),
      false
    );
    // 6. Owner-2 releases cleanly
    assert.equal(await releaseDebtLock(lock2), true);
  });

  it('serializes standalone concurrent reversals so exactly one succeeds with ZERO reversal deletions', async () => {
    const debt = await seedConfirmedDebt('CONC-SERIAL', 1000);
    const payRes = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: String(debt._id), amount: 1000, paymentMethod: 'upi' },
    });
    assert.equal(payRes.status, 201);
    const paymentId = payRes.data.payment._id;

    // Spy on PaymentReversal.collection.deleteOne to guarantee it is NEVER called
    const origDeleteOne = PaymentReversal.collection.deleteOne;
    let reversalDeleteCalls = 0;
    PaymentReversal.collection.deleteOne = async function spyDeleteOne(...args) {
      reversalDeleteCalls += 1;
      return origDeleteOne.apply(this, args);
    };

    try {
      // Two concurrent 600 reversals against a 1000 payment -> strictly serialized!
      const [r1, r2] = await Promise.all([
        request('POST', `/api/payments/${paymentId}/reversals`, {
          token: tokenA,
          headers: { 'Idempotency-Key': 'ri-conc-a' },
          body: { amount: 600, reason: 'Concurrent attempt A' },
        }),
        request('POST', `/api/payments/${paymentId}/reversals`, {
          token: tokenA,
          headers: { 'Idempotency-Key': 'ri-conc-b' },
          body: { amount: 600, reason: 'Concurrent attempt B' },
        }),
      ]);

      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [201, 400]);
      assert.equal(reversalDeleteCalls, 0);

      const storedRevs = await PaymentReversal.find({ paymentId }).lean();
      assert.equal(storedRevs.length, 1);
      assert.equal(storedRevs[0].amount, 600);
    } finally {
      PaymentReversal.collection.deleteOne = origDeleteOne;
    }

    // Concurrent duplicate idempotency key -> exactly 1 reversal created (201 + 200 replay)
    const [d1, d2] = await Promise.all([
      request('POST', `/api/payments/${paymentId}/reversals`, {
        token: tokenA,
        headers: { 'Idempotency-Key': 'ri-dup-same' },
        body: { amount: 200, reason: 'Duplicate race test' },
      }),
      request('POST', `/api/payments/${paymentId}/reversals`, {
        token: tokenA,
        headers: { 'Idempotency-Key': 'ri-dup-same' },
        body: { amount: 200, reason: 'Duplicate race test' },
      }),
    ]);
    assert.deepEqual([d1.status, d2.status].sort(), [200, 201]);
    const allRevs = await PaymentReversal.find({ paymentId }).lean();
    assert.equal(allRevs.length, 2); // 600 + 200 = 800
  });

  it('unifies debt balance, receipt balance, overpayment checks, settlement reopening, and re-settlement preserving immutable history', async () => {
    const debt = await seedConfirmedDebt('RECON-1', 1000);

    // 1. Pay 1000 -> settles debt (history length 3)
    const p1 = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: String(debt._id), amount: 1000, paymentMethod: 'cash' },
    });
    assert.equal(p1.status, 201);
    assert.equal(p1.data.balance.debtStatus, 'settled');
    assert.equal(p1.data.balance.outstandingBalance, 0);

    const payment1Id = p1.data.payment._id;
    const originalPaymentSnapshot = await Payment.findById(payment1Id).lean();
    const debtAfterFirstSettle = await Debt.findById(debt._id).lean();
    assert.equal(debtAfterFirstSettle.status, 'settled');
    assert.ok(debtAfterFirstSettle.settledAt instanceof Date);
    const originalHistorySnapshot = JSON.parse(
      JSON.stringify(debtAfterFirstSettle.statusHistory)
    );
    assert.equal(originalHistorySnapshot.length, 3);

    // 2. Partial reversal of 400 -> debt reopens to 'confirmed', outstandingBalance = 400
    const rev1 = await request('POST', `/api/payments/${payment1Id}/reversals`, {
      token: tokenA,
      headers: { 'Idempotency-Key': 'ri-recon-rev-1' },
      body: { amount: 400, reason: 'Partial return' },
    });
    assert.equal(rev1.status, 201);
    assert.equal(rev1.data.debtBalance.debtStatus, 'confirmed');
    assert.equal(rev1.data.debtBalance.totalPaid, 600);
    assert.equal(rev1.data.debtBalance.outstandingBalance, 400);

    // Debt balance & receipt balance match identically
    const bal1 = await request('GET', `/api/debts/${debt._id}/balance`, { token: tokenA });
    const rec1 = await request('GET', `/api/debts/${debt._id}/receipt`, { token: tokenA });
    assert.equal(bal1.status, 200);
    assert.equal(rec1.status, 200);
    assert.equal(bal1.data.totalPaid, 600);
    assert.equal(bal1.data.outstandingBalance, 400);
    assert.equal(rec1.data.receipt.outstandingBalance, 400);

    // Cross-shop isolation on balance and receipt
    const crossBal = await request('GET', `/api/debts/${debt._id}/balance`, { token: tokenB });
    const crossRec = await request('GET', `/api/debts/${debt._id}/receipt`, { token: tokenB });
    assert.equal(crossBal.status, 404);
    assert.equal(crossRec.status, 404);

    // Current settlement metadata cleared on reopen, historical entries UNCHANGED
    const debtReopened = await Debt.findById(debt._id).lean();
    assert.equal(debtReopened.status, 'confirmed');
    assert.equal(debtReopened.settledAt, undefined);
    assert.equal(debtReopened.settledRecordedAt, undefined);
    assert.equal(debtReopened.settledAtSource, undefined);
    assert.equal(debtReopened.statusHistory.length, 4);
    assert.deepEqual(
      JSON.parse(JSON.stringify(debtReopened.statusHistory.slice(0, 3))),
      originalHistorySnapshot
    );
    assert.equal(debtReopened.statusHistory[3].fromStatus, 'settled');
    assert.equal(debtReopened.statusHistory[3].toStatus, 'confirmed');
    assert.equal(debtReopened.statusHistory[3].method, 'payment_reversal_reopen');

    // Overpayment relative to adjusted balance (500 > 400) rejected
    const overPay = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: String(debt._id), amount: 500, paymentMethod: 'cash' },
    });
    assert.equal(overPay.status, 400);

    // 3. Reverse remaining 600 -> full reversal (totalPaid: 0, outstandingBalance: 1000, paymentCount: 0)
    const rev2 = await request('POST', `/api/payments/${payment1Id}/reversals`, {
      token: tokenA,
      headers: { 'Idempotency-Key': 'ri-recon-rev-2' },
      body: { amount: 600, reason: 'Remaining full reversal' },
    });
    assert.equal(rev2.status, 201);

    const bal2 = await request('GET', `/api/debts/${debt._id}/balance`, { token: tokenA });
    const rec2 = await request('GET', `/api/debts/${debt._id}/receipt`, { token: tokenA });
    assert.equal(bal2.data.totalPaid, 0);
    assert.equal(bal2.data.outstandingBalance, 1000);
    assert.equal(bal2.data.paymentCount, 0);
    assert.equal(rec2.data.receipt.outstandingBalance, 1000);

    // 4. Subsequent full payment of 1000 re-settles the debt cleanly
    const p2 = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: String(debt._id), amount: 1000, paymentMethod: 'bank_transfer' },
    });
    assert.equal(p2.status, 201);
    assert.equal(p2.data.balance.debtStatus, 'settled');
    assert.equal(p2.data.balance.outstandingBalance, 0);
    assert.equal(p2.data.balance.paymentCount, 1);

    const debtResettled = await Debt.findById(debt._id).lean();
    assert.equal(debtResettled.status, 'settled');
    assert.ok(debtResettled.settledAt instanceof Date);
    assert.equal(debtResettled.settledAtSource, 'recorded_now');
    assert.equal(debtResettled.statusHistory.length, 5);
    assert.deepEqual(
      JSON.parse(JSON.stringify(debtResettled.statusHistory.slice(0, 3))),
      originalHistorySnapshot
    );
    assert.equal(debtResettled.statusHistory[4].fromStatus, 'confirmed');
    assert.equal(debtResettled.statusHistory[4].toStatus, 'settled');
    assert.equal(debtResettled.statusHistory[4].method, 'payment_settlement');

    // Original payment record MUST remain completely unchanged
    const afterPaymentSnapshot = await Payment.findById(payment1Id).lean();
    assert.deepEqual(afterPaymentSnapshot, originalPaymentSnapshot);

    // PaymentReversal immutability check
    await assert.rejects(
      () => PaymentReversal.findOneAndUpdate({ _id: rev1.data.reversal._id }, { $set: { amount: 1 } }),
      /append-only/
    );
    await assert.rejects(
      () => PaymentReversal.deleteOne({ _id: rev1.data.reversal._id }),
      /append-only/
    );
  });
});
