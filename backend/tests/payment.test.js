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

const SHOP_A_EMAIL = 'pay.shop.a@smartkhata-pay-test.local';
const SHOP_B_EMAIL = 'pay.shop.b@smartkhata-pay-test.local';

const formatFutureDate = (daysAhead = 7) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + daysAhead);
  return d.toISOString().slice(0, 10);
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

describe('Smart Khata Payments & Repayment API', () => {
  let server;
  let baseUrl;
  let userAId;
  let shopAId;
  let tokenA;
  let customerAId;
  let userBId;
  let shopBId;
  let tokenB;
  let customerBId;

  let confirmedDebtId;
  let pendingDebtId;
  let disputedDebtId;
  let cancelledDebtId;
  let firstPaymentId;
  let firstPaymentDocId;
  const finalIdemKey = 'idem-final-settle-key-001';

  const request = async (
    method,
    path,
    { body, token, headers: extraHeaders = {} } = {}
  ) => {
    const headers = { 'Content-Type': 'application/json', ...extraHeaders };
    if (token !== undefined) {
      Object.assign(headers, buildCookieAuthHeaders(token));
    }

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data, token: extractAuthSession(res, data).authToken };
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');

    await connectDB();
    assert.equal(mongoose.connection.readyState, 1, 'MongoDB must be running');

    await Promise.all([
      User.init(),
      Shop.init(),
      Customer.init(),
      Debt.init(),
      Payment.init(),
    ]);
    await cleanupTestData();

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'Pay Shopkeeper A',
        email: SHOP_A_EMAIL,
        phone: '9876531001',
        password: 'StrongPassword123',
        shopName: 'Pay Store A',
        shopPhone: '9876531002',
        address: '10 Pay Road, Bengaluru',
      },
    });
    assert.equal(regA.status, 201);
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;
    tokenA = regA.token;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Pay Shopkeeper B',
        email: SHOP_B_EMAIL,
        phone: '9876532001',
        password: 'StrongPassword123',
        shopName: 'Pay Store B',
        shopPhone: '9876532002',
        address: '20 Pay Road, Bengaluru',
      },
    });
    assert.equal(regB.status, 201);
    userBId = regB.data.user.id;
    shopBId = regB.data.shop.id;
    tokenB = regB.token;

    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'Pay Customer A', phone: '9876541001' },
    });
    assert.equal(custA.status, 201);
    customerAId = custA.data._id;

    const custB = await request('POST', '/api/customers', {
      token: tokenB,
      body: { name: 'Pay Customer B', phone: '9876542001' },
    });
    assert.equal(custB.status, 201);
    customerBId = custB.data._id;

    const dueDate = formatFutureDate(10);
    const makeDebt = async (desc, amount = 1250.5) => {
      const res = await request('POST', '/api/debts', {
        token: tokenA,
        body: { customerId: customerAId, amount, description: desc, dueDate },
      });
      assert.equal(res.status, 201);
      return res.data._id;
    };

    confirmedDebtId = await makeDebt('Confirmed grocery bill', 1250.5);
    pendingDebtId = await makeDebt('Pending grocery bill', 500);
    disputedDebtId = await makeDebt('Disputed grocery bill', 500);
    cancelledDebtId = await makeDebt('Cancelled grocery bill', 500);

    // Confirm / dispute / cancel directly in DB since customer confirmation OTP is not implemented yet
    await Debt.findByIdAndUpdate(confirmedDebtId, { status: 'confirmed' });
    await Debt.findByIdAndUpdate(disputedDebtId, { status: 'disputed' });
    await Debt.findByIdAndUpdate(cancelledDebtId, { status: 'cancelled' });
  });

  after(async () => {
    if (mongoose.connection.readyState === 1) {
      await cleanupTestData();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('has unique paymentId and partial unique shopId+idempotencyKey indexes', async () => {
    const indexes = await Payment.collection.indexes();
    const paymentIdIdx = indexes.find(
      (i) => i.key?.paymentId === 1 && i.unique === true
    );
    const idemIdx = indexes.find(
      (i) => i.key?.shopId === 1 && i.key?.idempotencyKey === 1 && i.unique === true
    );
    assert.ok(paymentIdIdx, 'Expected unique index on paymentId');
    assert.ok(idemIdx, 'Expected unique partial index on shopId + idempotencyKey');
  });

  it('rejects unauthenticated requests on all payment and balance routes with 401', async () => {
    const r1 = await request('POST', '/api/payments', {
      body: { debtId: confirmedDebtId, amount: 100, paymentMethod: 'cash' },
    });
    const r2 = await request('GET', '/api/payments');
    const r3 = await request('GET', `/api/payments/${confirmedDebtId}`);
    const r4 = await request('GET', `/api/debts/${confirmedDebtId}/payments`);
    const r5 = await request('GET', `/api/debts/${confirmedDebtId}/balance`);

    for (const r of [r1, r2, r3, r4, r5]) {
      assert.equal(r.status, 401);
    }
  });

  it('rejects payments for pending_confirmation, disputed, and cancelled debts with 409', async () => {
    for (const [label, debtId] of [
      ['pending_confirmation', pendingDebtId],
      ['disputed', disputedDebtId],
      ['cancelled', cancelledDebtId],
    ]) {
      const res = await request('POST', '/api/payments', {
        token: tokenA,
        body: { debtId, amount: 100, paymentMethod: 'cash' },
      });
      assert.equal(res.status, 409, `Expected 409 for ${label} debt`);
      assert.match(res.data.error, new RegExp(label));
    }
  });

  it('rejects invalid amounts, decimal precision > 2, and invalid payment methods', async () => {
    for (const badAmount of [0, -50, '100', null, 10.123]) {
      const res = await request('POST', '/api/payments', {
        token: tokenA,
        body: { debtId: confirmedDebtId, amount: badAmount, paymentMethod: 'cash' },
      });
      assert.equal(res.status, 400);
    }

    const badMethod = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: confirmedDebtId, amount: 100, paymentMethod: 'crypto' },
    });
    assert.equal(badMethod.status, 400);
  });

  it('records a partial payment, ignores injected fields, and preserves original debt amount', async () => {
    const res = await request('POST', '/api/payments', {
      token: tokenA,
      headers: { 'Idempotency-Key': 'idem-part-1' },
      body: {
        debtId: confirmedDebtId,
        amount: 1000.2,
        paymentMethod: 'upi',
        note: 'First UPI installment',
        shopId: shopBId,
        customerId: customerBId,
        recordedBy: userBId,
        paymentId: 'FAKE-PAY-ID',
        status: 'reversed',
      },
    });

    assert.equal(res.status, 201);
    assert.match(res.data.payment.paymentId, /^PAY-\d{8}-[A-F0-9]{10}$/);
    assert.notEqual(res.data.payment.paymentId, 'FAKE-PAY-ID');
    assert.equal(res.data.payment.shopId, shopAId);
    assert.equal(res.data.payment.customerId, customerAId);
    assert.equal(res.data.payment.recordedBy, userAId);
    assert.equal(res.data.payment.status, 'completed');
    assert.equal(res.data.balance.originalAmount, 1250.5);
    assert.equal(res.data.balance.totalPaid, 1000.2);
    assert.equal(res.data.balance.outstandingBalance, 250.3);
    assert.equal(res.data.balance.debtStatus, 'confirmed');

    const dbDebt = await Debt.findById(confirmedDebtId);
    assert.equal(dbDebt.amount, 1250.5);
    assert.equal(dbDebt.status, 'confirmed');

    firstPaymentId = res.data.payment.paymentId;
    firstPaymentDocId = res.data.payment._id;
  });

  it('replays duplicate Idempotency-Key without creating a second payment and rejects payload mismatch', async () => {
    const replay = await request('POST', '/api/payments', {
      token: tokenA,
      headers: { 'Idempotency-Key': 'idem-part-1' },
      body: {
        debtId: confirmedDebtId,
        amount: 1000.2,
        paymentMethod: 'upi',
        note: 'First UPI installment',
      },
    });

    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);
    assert.equal(replay.data.payment.paymentId, firstPaymentId);

    const mismatch = await request('POST', '/api/payments', {
      token: tokenA,
      headers: { 'Idempotency-Key': 'idem-part-1' },
      body: {
        debtId: confirmedDebtId,
        amount: 50,
        paymentMethod: 'upi',
      },
    });
    assert.equal(mismatch.status, 409);

    const count = await Payment.countDocuments({
      shopId: shopAId,
      debtId: confirmedDebtId,
    });
    assert.equal(count, 1);
  });

  it('handles concurrent duplicate submissions safely with Idempotency-Key', async () => {
    const concurrentKey = 'idem-concurrent-key-999';
    const [r1, r2] = await Promise.all([
      request('POST', '/api/payments', {
        token: tokenA,
        headers: { 'Idempotency-Key': concurrentKey },
        body: { debtId: confirmedDebtId, amount: 0.1, paymentMethod: 'cash' },
      }),
      request('POST', '/api/payments', {
        token: tokenA,
        headers: { 'Idempotency-Key': concurrentKey },
        body: { debtId: confirmedDebtId, amount: 0.1, paymentMethod: 'cash' },
      }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 201]);
    assert.equal(r1.data.payment.paymentId, r2.data.payment.paymentId);

    const docs = await Payment.find({
      shopId: shopAId,
      idempotencyKey: concurrentKey,
    });
    assert.equal(docs.length, 1);
  });

  it('excludes reversed payments when calculating balance', async () => {
    await Payment.create({
      paymentId: `PAY-REV-${Date.now()}`,
      shopId: shopAId,
      debtId: confirmedDebtId,
      customerId: customerAId,
      amount: 50,
      paymentMethod: 'cash',
      status: 'reversed',
      recordedBy: userAId,
    });

    const bal = await request('GET', `/api/debts/${confirmedDebtId}/balance`, {
      token: tokenA,
    });
    assert.equal(bal.status, 200);
    assert.equal(bal.data.originalAmount, 1250.5);
    assert.equal(bal.data.totalPaid, 1000.3);
    assert.equal(bal.data.outstandingBalance, 250.2);
  });

  it('rejects overpayments with 400', async () => {
    const res = await request('POST', '/api/payments', {
      token: tokenA,
      body: {
        debtId: confirmedDebtId,
        amount: 250.21,
        paymentMethod: 'bank_transfer',
      },
    });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /exceeds outstanding balance/i);
  });

  it('settles debt when balance hits exact zero, blocks further payments, and replays final idempotent payment', async () => {
    const finalPay = await request('POST', '/api/payments', {
      token: tokenA,
      headers: { 'Idempotency-Key': finalIdemKey },
      body: {
        debtId: confirmedDebtId,
        amount: 250.2,
        paymentMethod: 'cash',
        note: 'Final settlement',
      },
    });

    assert.equal(finalPay.status, 201);
    assert.equal(finalPay.data.balance.totalPaid, 1250.5);
    assert.equal(finalPay.data.balance.outstandingBalance, 0);
    assert.equal(finalPay.data.balance.debtStatus, 'settled');

    const dbDebt = await Debt.findById(confirmedDebtId);
    assert.equal(dbDebt.status, 'settled');
    assert.equal(dbDebt.amount, 1250.5);

    // Further payment on settled debt is rejected with 409
    const extraPay = await request('POST', '/api/payments', {
      token: tokenA,
      body: {
        debtId: confirmedDebtId,
        amount: 10,
        paymentMethod: 'cash',
      },
    });
    assert.equal(extraPay.status, 409);
    assert.match(extraPay.data.error, /settled/);

    // Replaying the settling payment's Idempotency-Key still returns 200 OK
    const replayFinal = await request('POST', '/api/payments', {
      token: tokenA,
      headers: { 'Idempotency-Key': finalIdemKey },
      body: {
        debtId: confirmedDebtId,
        amount: 250.2,
        paymentMethod: 'cash',
        note: 'Final settlement',
      },
    });
    assert.equal(replayFinal.status, 200);
    assert.equal(replayFinal.data.idempotentReplay, true);
  });

  it('returns payment history sorted newest first and enforces cross-shop isolation', async () => {
    const listA = await request('GET', '/api/payments', { token: tokenA });
    assert.equal(listA.status, 200);
    assert.ok(listA.data.count >= 3);
    for (let i = 1; i < listA.data.payments.length; i += 1) {
      const prev = new Date(listA.data.payments[i - 1].createdAt).getTime();
      const curr = new Date(listA.data.payments[i].createdAt).getTime();
      assert.ok(prev >= curr, 'Expected payments sorted newest first');
    }

    const debtPaysA = await request(
      'GET',
      `/api/debts/${confirmedDebtId}/payments`,
      { token: tokenA }
    );
    assert.equal(debtPaysA.status, 200);
    assert.equal(debtPaysA.data.debtId, confirmedDebtId);
    assert.equal(debtPaysA.data.count, listA.data.count);

    // Shop B cannot access Shop A's payment, debt payments, balance, or record against Shop A's debt
    const bList = await request('GET', '/api/payments', { token: tokenB });
    assert.equal(bList.status, 200);
    assert.equal(bList.data.count, 0);

    const bGetPay = await request('GET', `/api/payments/${firstPaymentDocId}`, {
      token: tokenB,
    });
    assert.equal(bGetPay.status, 404);

    const bDebtPays = await request(
      'GET',
      `/api/debts/${confirmedDebtId}/payments`,
      { token: tokenB }
    );
    assert.equal(bDebtPays.status, 404);

    const bBalance = await request(
      'GET',
      `/api/debts/${confirmedDebtId}/balance`,
      { token: tokenB }
    );
    assert.equal(bBalance.status, 404);

    const bPayAttempt = await request('POST', '/api/payments', {
      token: tokenB,
      body: { debtId: confirmedDebtId, amount: 10, paymentMethod: 'cash' },
    });
    assert.equal(bPayAttempt.status, 404);
  });

  it('does not expose PUT, PATCH, or DELETE mutation routes on payments', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await request(method, `/api/payments/${firstPaymentDocId}`, {
        token: tokenA,
        body: { amount: 1 },
      });
      assert.equal(res.status, 404);
    }
  });
});
