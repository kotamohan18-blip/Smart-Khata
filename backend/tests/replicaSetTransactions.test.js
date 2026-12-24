import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB, {
  shouldFailClosedWithoutTransactions,
  supportsTransactions,
} from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import PaymentReversal from '../src/models/PaymentReversal.js';
import FinancialOperationLock from '../src/models/FinancialOperationLock.js';

const SHOP_A_EMAIL = 'rstx.a@smartkhata-rstx-test.local';
const SHOP_B_EMAIL = 'rstx.b@smartkhata-rstx-test.local';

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

describe('Phase 6E.6.3: MongoDB Replica Set Transaction Readiness', () => {
  let server;
  let baseUrl;
  let userAId;
  let shopAId;
  let tokenA;
  let customerAId;
  let tokenB;

  const request = async (method, urlPath, { body, token = tokenA, headers = {} } = {}) => {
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
      transactionId: `SK-RSTX-${suffix}`,
      shopId: shopAId,
      customerId: customerAId,
      amount,
      description: `RS tx test debt ${suffix}`,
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
      token: undefined,
      body: {
        name: 'RS Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876516001',
        password: 'StrongPassword#123',
        shopName: 'RS Shop A',
        shopPhone: '9876516002',
        address: '10 Replica Ave, Hyderabad',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;

    const custA = await request('POST', '/api/customers', {
      body: { name: 'RS Customer A', phone: '9876516111' },
    });
    assert.equal(custA.status, 201);
    customerAId = custA.data._id;

    const regB = await request('POST', '/api/auth/register', {
      token: undefined,
      body: {
        name: 'RS Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876516201',
        password: 'StrongPassword#123',
        shopName: 'RS Shop B',
        shopPhone: '9876516202',
        address: '20 Other Ave, Vijayawada',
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

  it('detects active rs0 replica set and transaction support', async () => {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    assert.equal(hello.setName, 'rs0');
    assert.equal(hello.isWritablePrimary, true);
    assert.equal(await supportsTransactions(), true);
  });

  it('executes payment creation, reversal creation, and settlement reopening inside real MongoDB transactions without standalone locks', async () => {
    const debt = await seedConfirmedDebt('EXEC-1', 1000);

    const origStartSession = mongoose.startSession;
    let sessionCount = 0;
    let withTxCount = 0;
    mongoose.startSession = async function spyStartSession(...args) {
      sessionCount += 1;
      const s = await origStartSession.apply(this, args);
      const origWithTx = s.withTransaction.bind(s);
      s.withTransaction = async function spyWithTx(fn, ...rest) {
        withTxCount += 1;
        return origWithTx(fn, ...rest);
      };
      return s;
    };

    try {
      // 1. Payment settling the debt runs inside real transaction
      const payRes = await request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': 'rstx-pay-1' },
        body: { debtId: String(debt._id), amount: 1000, paymentMethod: 'upi' },
      });
      assert.equal(payRes.status, 201);
      assert.equal(payRes.data.balance.debtStatus, 'settled');
      assert.equal(sessionCount, 1);
      assert.equal(withTxCount, 1);

      // 2. Partial reversal reopens debt from settled -> confirmed inside real transaction
      const revRes = await request(
        'POST',
        `/api/payments/${payRes.data.payment._id}/reversals`,
        {
          headers: { 'Idempotency-Key': 'rstx-rev-1' },
          body: { amount: 400, reason: 'Replica set partial reversal' },
        }
      );
      assert.equal(revRes.status, 201);
      assert.equal(revRes.data.debtBalance.debtStatus, 'confirmed');
      assert.equal(revRes.data.debtBalance.outstandingBalance, 400);
      assert.equal(sessionCount, 2);
      assert.equal(withTxCount, 2);

      // Standalone lock collection MUST remain unused when transactions are active
      const lockDoc = await FinancialOperationLock.findOne({
        shopId: shopAId,
        debtId: debt._id,
      });
      assert.equal(lockDoc, null);

      // Cross-shop isolation & immutability intact
      const crossRev = await request(
        'POST',
        `/api/payments/${payRes.data.payment._id}/reversals`,
        {
          token: tokenB,
          headers: { 'Idempotency-Key': 'rstx-cross' },
          body: { amount: 50, reason: 'Cross shop' },
        }
      );
      assert.equal(crossRev.status, 404);
      await assert.rejects(
        () => PaymentReversal.deleteOne({ _id: revRes.data.reversal._id }),
        /append-only/
      );
    } finally {
      mongoose.startSession = origStartSession;
    }
  });

  it('prevents concurrent overpayment, concurrent over-reversal, and duplicate idempotency inside replica-set transactions', async () => {
    const debt = await seedConfirmedDebt('CONC-1', 1000);

    // Concurrent 600 + 600 payments on a 1000 debt -> WriteConflict retry -> [201, 400]
    const [p1, p2] = await Promise.all([
      request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': 'rstx-conc-p1' },
        body: { debtId: String(debt._id), amount: 600, paymentMethod: 'cash' },
      }),
      request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': 'rstx-conc-p2' },
        body: { debtId: String(debt._id), amount: 600, paymentMethod: 'cash' },
      }),
    ]);
    assert.deepEqual([p1.status, p2.status].sort(), [201, 400]);

    const winnerPay = p1.status === 201 ? p1.data.payment : p2.data.payment;

    // Concurrent 400 + 400 reversals on the 600 payment -> WriteConflict retry -> [201, 400]
    const [r1, r2] = await Promise.all([
      request('POST', `/api/payments/${winnerPay._id}/reversals`, {
        headers: { 'Idempotency-Key': 'rstx-conc-r1' },
        body: { amount: 400, reason: 'Concurrent RS rev 1' },
      }),
      request('POST', `/api/payments/${winnerPay._id}/reversals`, {
        headers: { 'Idempotency-Key': 'rstx-conc-r2' },
        body: { amount: 400, reason: 'Concurrent RS rev 2' },
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [201, 400]);

    // Concurrent duplicate idempotency key on reversal -> exactly 1 created
    const [d1, d2] = await Promise.all([
      request('POST', `/api/payments/${winnerPay._id}/reversals`, {
        headers: { 'Idempotency-Key': 'rstx-dup-key' },
        body: { amount: 100, reason: 'Concurrent dup' },
      }),
      request('POST', `/api/payments/${winnerPay._id}/reversals`, {
        headers: { 'Idempotency-Key': 'rstx-dup-key' },
        body: { amount: 100, reason: 'Concurrent dup' },
      }),
    ]);
    assert.deepEqual([d1.status, d2.status].sort(), [200, 201]);
    const revs = await PaymentReversal.find({ paymentId: winnerPay._id }).lean();
    assert.equal(revs.length, 2); // 400 + 100 = 500
  });

  it('rolls back Payment insert cleanly if Debt settlement save fails mid-transaction', async () => {
    const debt = await seedConfirmedDebt('ROLLBACK-1', 500);
    const origDebtSave = Debt.prototype.save;
    let failOnce = true;

    Debt.prototype.save = async function failingSave(...args) {
      if (failOnce && String(this._id) === String(debt._id)) {
        failOnce = false;
        throw new Error('Simulated mid-transaction Debt save failure');
      }
      return origDebtSave.apply(this, args);
    };

    try {
      const res = await request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': 'rstx-rollback-1' },
        body: { debtId: String(debt._id), amount: 500, paymentMethod: 'cash' },
      });
      assert.equal(res.status, 500);
    } finally {
      Debt.prototype.save = origDebtSave;
    }

    // ACID rollback: Payment MUST NOT exist and Debt MUST remain 'confirmed'
    const payments = await Payment.find({ debtId: debt._id }).lean();
    assert.equal(payments.length, 0);
    const persistedDebt = await Debt.findById(debt._id).lean();
    assert.equal(persistedDebt.status, 'confirmed');
  });

  it('fails closed with 503 when REQUIRE_DB_TRANSACTIONS=true and transactions are unavailable', async () => {
    const debt = await seedConfirmedDebt('FAILCLOSED-1', 500);
    const origReqTx = process.env.REQUIRE_DB_TRANSACTIONS;
    const origAdmin = mongoose.connection.db.admin;

    process.env.REQUIRE_DB_TRANSACTIONS = 'true';
    mongoose.connection.db.admin = () => ({
      command: async () => ({ isWritablePrimary: true }), // no setName -> standalone
    });

    try {
      assert.equal(shouldFailClosedWithoutTransactions(), true);
      const res = await request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': 'rstx-failclosed' },
        body: { debtId: String(debt._id), amount: 100, paymentMethod: 'cash' },
      });
      assert.equal(res.status, 503);
      assert.match(res.data.error, /transactions are required/i);
      const payments = await Payment.find({ debtId: debt._id }).lean();
      assert.equal(payments.length, 0);
    } finally {
      mongoose.connection.db.admin = origAdmin;
      if (origReqTx === undefined) {
        delete process.env.REQUIRE_DB_TRANSACTIONS;
      } else {
        process.env.REQUIRE_DB_TRANSACTIONS = origReqTx;
      }
    }
  });
});
