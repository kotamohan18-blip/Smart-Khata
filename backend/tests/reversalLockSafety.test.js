import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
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
  assertDebtLockOwned,
  buildDebtLockKey,
  releaseDebtLock,
  renewDebtLock,
  withDebtFinancialLock,
} from '../src/utils/financialLock.js';

const SHOP_EMAIL = 'locksafe@smartkhata-locksafe-test.local';

const makeFutureDate = (days = 10) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

const cleanupTestData = async () => {
  const users = await User.find({ email: SHOP_EMAIL });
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

describe('Phase 6E.6.2: Financial Lock Lease Safety & Fencing', () => {
  let server;
  let baseUrl;
  let userId;
  let shopId;
  let token;
  let customerId;

  const request = async (method, urlPath, { body, headers = {} } = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...buildCookieAuthHeaders(token),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  const seedConfirmedDebt = async (suffix, amount = 1000) => {
    const createdAt = new Date(Date.now() - 5 * 86_400_000);
    const confirmedAt = new Date(Date.now() - 4 * 86_400_000);
    return Debt.create({
      transactionId: `SK-LS-${suffix}`,
      shopId,
      customerId,
      amount,
      description: `Lock safety debt ${suffix}`,
      dueDate: makeFutureDate(10),
      status: 'confirmed',
      confirmedAt,
      confirmationMethod: 'otp_sms',
      statusHistory: [
        { fromStatus: null, toStatus: 'pending_confirmation', changedAt: createdAt, changedBy: userId, method: 'api_create' },
        { fromStatus: 'pending_confirmation', toStatus: 'confirmed', changedAt: confirmedAt, changedBy: null, method: 'otp_sms' },
      ],
      createdBy: userId,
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

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Lock Safety Owner',
        email: SHOP_EMAIL,
        phone: '9876518001',
        password: 'StrongPassword#123',
        shopName: 'Lock Safety Shop',
        shopPhone: '9876518002',
        address: '10 Fence Lane, Hyderabad',
      }),
    });
    const regData = await reg.json();
    assert.equal(reg.status, 201);
    userId = regData.user.id;
    shopId = regData.shop.id;
    token = extractAuthSession(reg, regData).authToken;

    const cust = await request('POST', '/api/customers', {
      body: { name: 'Lock Safety Customer', phone: '9876518111' },
    });
    assert.equal(cust.status, 201);
    customerId = cust.data._id;
  });

  after(async () => {
    await cleanupTestData();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  it('maintains strictly monotonic fencingToken across release and expiry, supports renewal, and blocks stale release', async () => {
    const shopObjId = new mongoose.Types.ObjectId(shopId);
    const fakeDebtId = new mongoose.Types.ObjectId();

    const l1 = await acquireDebtLock({
      shopId: shopObjId,
      debtId: fakeDebtId,
      leaseMs: 300,
      ownerToken: 'proc-A',
    });
    assert.equal(l1.fencingToken, 1);

    // Renewal extends lease while owned
    const initialExp = l1.expiresAt.getTime();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(await renewDebtLock({ ...l1, leaseMs: 1000 }), true);
    const afterRenew = await FinancialOperationLock.collection.findOne({ _id: l1.key });
    assert.ok(afterRenew.expiresAt.getTime() > initialExp);

    // Release expires lease instead of deleting doc -> next fencingToken is 2
    assert.equal(await releaseDebtLock(l1), true);
    const l2 = await acquireDebtLock({
      shopId: shopObjId,
      debtId: fakeDebtId,
      leaseMs: 100,
      ownerToken: 'proc-B',
    });
    assert.equal(l2.fencingToken, 2);

    // Wait for l2 lease expiry; proc-C takes over -> fencingToken is 3
    await new Promise((r) => setTimeout(r, 130));
    const l3 = await acquireDebtLock({
      shopId: shopObjId,
      debtId: fakeDebtId,
      leaseMs: 5000,
      ownerToken: 'proc-C',
    });
    assert.equal(l3.fencingToken, 3);

    // Stale proc-B cannot assert ownership, renew, or release proc-C's lock
    await assert.rejects(
      () => assertDebtLockOwned(l2),
      (err) => err instanceof FinancialLockError && err.code === 'FINANCIAL_LOCK_LOST'
    );
    assert.equal(await renewDebtLock({ ...l2, leaseMs: 5000 }), false);
    assert.equal(await releaseDebtLock(l2), false);

    // proc-C still holds its lock and releases cleanly
    assert.equal(await assertDebtLockOwned(l3), true);
    assert.equal(await releaseDebtLock(l3), true);
  });

  it('keeps lease alive via automatic heartbeat during a long operation and detects external loss', async () => {
    const shopObjId = new mongoose.Types.ObjectId(shopId);
    const fakeDebtId = new mongoose.Types.ObjectId();

    await withDebtFinancialLock(
      { shopId: shopObjId, debtId: fakeDebtId, leaseMs: 150, heartbeatIntervalMs: 40 },
      async (lock) => {
        // Run longer than initial leaseMs (150ms); heartbeat must keep it owned
        await new Promise((r) => setTimeout(r, 260));
        assert.equal(lock.isLost(), false);
        await lock.assertOwned();

        // Simulate external takeover / forced expiration
        await FinancialOperationLock.collection.updateOne(
          { _id: lock.key },
          { $set: { expiresAt: new Date(0), ownerToken: 'external-owner' } }
        );
        await assert.rejects(
          () => lock.assertOwned(),
          (err) => err instanceof FinancialLockError && err.code === 'FINANCIAL_LOCK_LOST'
        );
      }
    );
  });

  it('aborts stale owner A payment write after lease expiry and takeover by B (standalone fallback HTTP path)', async () => {
    const debt = await seedConfirmedDebt('STALE-PAY', 1000);
    const lockKey = buildDebtLockKey(shopId, debt._id);
    const origAdmin = mongoose.connection.db.admin;
    const origRevFind = PaymentReversal.find;
    let pausedOnce = false;
    let resB = null;

    // Force standalone fallback path regardless of replica-set environment
    mongoose.connection.db.admin = () => ({
      command: async () => ({ isWritablePrimary: true }),
    });

    // Pause A inside balanceBefore (AFTER Debt.findOne, while A computes stale balance = 1000)
    PaymentReversal.find = function interceptRevFind(...args) {
      const q = origRevFind.apply(this, args);
      const origLean = q.lean.bind(q);
      if (!pausedOnce) {
        pausedOnce = true;
        q.lean = async () => {
          const rows = await origLean();
          // Expire A's lease and let Process B acquire fencingToken=2 and pay 600.
          await FinancialOperationLock.collection.updateOne(
            { _id: lockKey },
            { $set: { expiresAt: new Date(0) } }
          );
          resB = await request('POST', '/api/payments', {
            headers: { 'Idempotency-Key': 'ls-pay-B' },
            body: { debtId: String(debt._id), amount: 600, paymentMethod: 'upi' },
          });
          return rows;
        };
      }
      return q;
    };

    let resA;
    try {
      resA = await request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': 'ls-pay-A' },
        body: { debtId: String(debt._id), amount: 600, paymentMethod: 'cash' },
      });
    } finally {
      PaymentReversal.find = origRevFind;
      mongoose.connection.db.admin = origAdmin;
    }

    assert.equal(resB.status, 201);
    assert.equal(resA.status, 409);
    assert.match(resA.data.error, /lock ownership/i);

    const payments = await Payment.find({ debtId: debt._id }).lean();
    assert.equal(payments.length, 1);
    assert.equal(payments[0].idempotencyKey, 'ls-pay-B');
    assert.equal(payments[0].amount, 600);
  });

  it('aborts stale owner A reversal write after lease expiry and takeover by B (standalone fallback HTTP path)', async () => {
    const debt = await seedConfirmedDebt('STALE-REV', 1000);
    const payRes = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': 'ls-rev-seed-pay' },
      body: { debtId: String(debt._id), amount: 1000, paymentMethod: 'upi' },
    });
    assert.equal(payRes.status, 201);
    const paymentId = payRes.data.payment._id;
    const lockKey = buildDebtLockKey(shopId, debt._id);

    const origAdmin = mongoose.connection.db.admin;
    const origRevFind = PaymentReversal.find;
    let pausedOnce = false;
    let resB = null;

    // Force standalone fallback path regardless of replica-set environment
    mongoose.connection.db.admin = () => ({
      command: async () => ({ isWritablePrimary: true }),
    });

    // Pause A inside calculatePaymentReversalBalance (AFTER reading stale balance = 1000)
    PaymentReversal.find = function interceptRevFind(...args) {
      const q = origRevFind.apply(this, args);
      const origLean = q.lean.bind(q);
      if (!pausedOnce) {
        pausedOnce = true;
        q.lean = async () => {
          const rows = await origLean();
          // Expire A's lease and let Process B acquire a newer fencingToken and reverse 600.
          await FinancialOperationLock.collection.updateOne(
            { _id: lockKey },
            { $set: { expiresAt: new Date(0) } }
          );
          resB = await request('POST', `/api/payments/${paymentId}/reversals`, {
            headers: { 'Idempotency-Key': 'ls-rev-B' },
            body: { amount: 600, reason: 'Process B reversal wins' },
          });
          return rows;
        };
      }
      return q;
    };

    let resA;
    try {
      resA = await request('POST', `/api/payments/${paymentId}/reversals`, {
        headers: { 'Idempotency-Key': 'ls-rev-A' },
        body: { amount: 600, reason: 'Stale process A reversal' },
      });
    } finally {
      PaymentReversal.find = origRevFind;
      mongoose.connection.db.admin = origAdmin;
    }

    assert.equal(resB.status, 201);
    assert.equal(resA.status, 409);
    assert.match(resA.data.error, /lock ownership/i);

    const reversals = await PaymentReversal.find({ paymentId }).lean();
    assert.equal(reversals.length, 1);
    assert.equal(reversals[0].idempotencyKey, 'ls-rev-B');
    assert.equal(reversals[0].amount, 600);
  });

  it('rejects stale fencingToken on atomic Debt settlement reconciliation update', async () => {
    const debt = await seedConfirmedDebt('STALE-DEBT-FENCE', 500);
    // Simulate newer process B having already written lastLockFencingToken = 5
    await Debt.updateOne(
      { _id: debt._id },
      { $set: { lastLockFencingToken: 5, status: 'settled' } }
    );

    // Stale process A with fencingToken = 4 tries to reopen Debt -> atomically rejected!
    const staleUpdate = await Debt.findOneAndUpdate(
      {
        _id: debt._id,
        shopId,
        status: 'settled',
        $or: [
          { lastLockFencingToken: { $exists: false } },
          { lastLockFencingToken: { $lt: 4 } },
        ],
      },
      {
        $set: { status: 'confirmed', lastLockFencingToken: 4 },
      },
      { returnDocument: 'after' }
    );
    assert.equal(staleUpdate, null);

    const persisted = await Debt.findById(debt._id).lean();
    assert.equal(persisted.status, 'settled');
    assert.equal(persisted.lastLockFencingToken, 5);
  });
});
