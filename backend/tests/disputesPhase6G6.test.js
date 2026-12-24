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
import DebtDisputeEvent from '../src/models/DebtDisputeEvent.js';
import FinancialOperationLock from '../src/models/FinancialOperationLock.js';

const SHOP_A_EMAIL = 'phase6g6.a@smartkhata-6g6-test.local';
const SHOP_B_EMAIL = 'phase6g6.b@smartkhata-6g6-test.local';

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
  await DebtDisputeEvent.collection.deleteMany({ shopId: { $in: shopIds } });
  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6G.6: Debt Disputes and Cancellation Workflow', () => {
  let server;
  let baseUrl;
  let tokenA;
  let userAId;
  let shopAId;
  let customerAId;
  let tokenB;

  const request = async (
    method,
    urlPath,
    { token = tokenA, body, headers = {} } = {}
  ) => {
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };
    if (token) Object.assign(reqHeaders, buildCookieAuthHeaders(token));
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, token: extractAuthSession(res, data).authToken };
  };

  const seedDebt = async (suffix, { status = 'confirmed', amount = 1000 } = {}) => {
    const createdAt = new Date(Date.now() - 60_000);
    const base = {
      transactionId: `SK-6G6-${suffix}`,
      shopId: shopAId,
      customerId: customerAId,
      amount,
      description: `6G6 test debt ${suffix}`,
      dueDate: makeFutureDate(10),
      status,
      createdBy: userAId,
      createdAt,
    };
    if (status === 'confirmed' || status === 'settled') {
      base.confirmedAt = new Date(Date.now() - 30_000);
      base.confirmationMethod = 'otp_sms';
    }
    if (status === 'settled') {
      base.settledAt = new Date(Date.now() - 10_000);
      base.settledRecordedAt = new Date(Date.now() - 10_000);
      base.settledAtSource = 'recorded_now';
    }
    return Debt.create(base);
  };

  before(async () => {
    await connectDB();
    await cleanupTestData();

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });

    const regA = await request('POST', '/api/auth/register', {
      token: null,
      body: {
        name: '6G6 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506601',
        password: 'StrongPassword6G6!',
        shopName: '6G6 Store A',
        shopPhone: '9876506601',
        address: '10 Dispute Lane',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = new mongoose.Types.ObjectId(regA.data.user.id);
    shopAId = new mongoose.Types.ObjectId(regA.data.shop.id);

    const cust = await Customer.create({
      name: '6G6 Customer A',
      phone: '9123406601',
      shopId: shopAId,
    });
    customerAId = cust._id;

    const regB = await request('POST', '/api/auth/register', {
      token: null,
      body: {
        name: '6G6 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506602',
        password: 'StrongPassword6G6!',
        shopName: '6G6 Store B',
        shopPhone: '9876506602',
        address: '20 Other Lane',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('allows valid customer dispute on pending and confirmed debts, rejects wrong phone/txId/duplicate/settled with generic 400', async () => {
    const pendingDebt = await seedDebt('PENDING-1', { status: 'pending_confirmation' });
    const confirmedDebt = await seedDebt('CONFIRMED-1', { status: 'confirmed' });
    const settledDebt = await seedDebt('SETTLED-1', { status: 'settled' });

    // Wrong phone & invalid transactionId return identical generic 400
    const wrongPhone = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: confirmedDebt.transactionId,
        phone: '9999999999',
        reason: 'Wrong amount',
      },
    });
    const badTx = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: 'SK-DOES-NOT-EXIST',
        phone: '9123406601',
        reason: 'Wrong amount',
      },
    });
    assert.equal(wrongPhone.status, 400);
    assert.equal(badTx.status, 400);
    assert.equal(wrongPhone.data.error, badTx.data.error);

    // Settled debt cannot be disputed
    const settledRes = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: settledDebt.transactionId,
        phone: '9123406601',
        reason: 'Already paid',
      },
    });
    assert.equal(settledRes.status, 400);
    assert.equal((await Debt.findById(settledDebt._id)).status, 'settled');

    // Valid dispute on pending debt
    const dispPending = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: pendingDebt.transactionId,
        phone: '9123406601',
        reason: 'I did not authorize this credit',
        details: 'Was out of town',
      },
    });
    assert.equal(dispPending.status, 200);
    assert.equal(dispPending.data.dispute.status, 'disputed');
    assert.equal(dispPending.data.dispute.shopId, undefined);
    assert.equal(dispPending.data.dispute.customerId, undefined);

    // Valid dispute on confirmed debt
    const dispConf = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: confirmedDebt.transactionId,
        phone: '9123406601',
        reason: 'Amount should be 800 not 1000',
      },
    });
    assert.equal(dispConf.status, 200);

    // Duplicate dispute submission blocked
    const dupDisp = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: confirmedDebt.transactionId,
        phone: '9123406601',
        reason: 'Submitting again',
      },
    });
    assert.equal(dupDisp.status, 400);
    const eventsCount = await DebtDisputeEvent.countDocuments({
      shopId: shopAId,
      debtId: confirmedDebt._id,
    });
    assert.equal(eventsCount, 1);

    // Disputed debt blocks new payments
    const payBlocked = await request('POST', '/api/payments', {
      body: {
        debtId: String(confirmedDebt._id),
        amount: 100,
        paymentMethod: 'cash',
      },
    });
    assert.equal(payBlocked.status, 409);
  });

  it('supports disputing a partially paid debt, preserves balances, blocks cancel with active payments, and allows cancel after reversal', async () => {
    const debt = await seedDebt('PARTIAL-1', { status: 'confirmed', amount: 1000 });

    // Record partial payment of 400
    const payRes = await request('POST', '/api/payments', {
      body: {
        debtId: String(debt._id),
        amount: 400,
        paymentMethod: 'upi',
      },
    });
    assert.equal(payRes.status, 201);

    // Direct cancel blocked because active payments exist
    const cancelBlocked = await request('POST', `/api/debts/${debt._id}/cancel`, {
      body: { reason: 'Entered by mistake' },
    });
    assert.equal(cancelBlocked.status, 409);

    // Customer disputes partially paid debt
    const dispRes = await request('POST', '/api/debts/dispute', {
      token: null,
      body: {
        transactionId: debt.transactionId,
        phone: '9123406601',
        reason: 'Balance mismatch on partial payment',
      },
    });
    assert.equal(dispRes.status, 200);

    // Resolution with missing reason rejected with 400
    const missingReason = await request(
      'POST',
      `/api/debts/${debt._id}/resolve-dispute`,
      { body: { resolution: 'confirmed', reason: '' } }
    );
    assert.equal(missingReason.status, 400);

    // Resolve as cancelled while active payments exist -> blocked 409
    const cancelWhilePaid = await request(
      'POST',
      `/api/debts/${debt._id}/resolve-dispute`,
      { body: { resolution: 'cancelled', reason: 'Trying to cancel' } }
    );
    assert.equal(cancelWhilePaid.status, 409);

    // Shopkeeper resolves as confirmed -> balance remains 600 (1000 - 400)
    const resolveConf = await request(
      'POST',
      `/api/debts/${debt._id}/resolve-dispute`,
      { body: { resolution: 'confirmed', reason: 'Verified receipt with customer' } }
    );
    assert.equal(resolveConf.status, 200);
    assert.equal(resolveConf.data.debt.status, 'confirmed');
    assert.equal(resolveConf.data.debt.amount, 1000);
    assert.equal(resolveConf.data.balance.totalPaid, 400);
    assert.equal(resolveConf.data.balance.outstandingBalance, 600);

    // Reverse the 400 payment, then cancel succeeds cleanly
    const revRes = await request(
      'POST',
      `/api/payments/${payRes.data.payment._id}/reversals`,
      {
        headers: { 'Idempotency-Key': `rev-6g6-${Date.now()}` },
        body: { amount: 400, reason: 'Full refund before cancellation' },
      }
    );
    assert.equal(revRes.status, 201);

    const cancelOk = await request('POST', `/api/debts/${debt._id}/cancel`, {
      body: { reason: 'Mutually cancelled after full refund' },
    });
    assert.equal(cancelOk.status, 200);
    assert.equal(cancelOk.data.debt.status, 'cancelled');

    // Audit history persists and is append-only
    const historyRes = await request('GET', `/api/debts/${debt._id}/disputes`);
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.data.count, 3); // dispute -> resolve_confirm -> shopkeeper_cancel
    assert.equal(historyRes.data.events[0].actorType, 'customer');
    assert.equal(historyRes.data.events[1].actorType, 'shopkeeper');
    assert.equal(historyRes.data.events[1].actorId.email, SHOP_A_EMAIL);

    await assert.rejects(
      DebtDisputeEvent.deleteOne({ _id: historyRes.data.events[0]._id }),
      /append-only/
    );
  });

  it('enforces cross-shop isolation (404) and serializes concurrent dispute/resolution attempts safely', async () => {
    const debt = await seedDebt('CONC-1', { status: 'confirmed', amount: 500 });

    // Cross-shop isolation
    const crossGet = await request('GET', `/api/debts/${debt._id}/disputes`, {
      token: tokenB,
    });
    const crossResolve = await request(
      'POST',
      `/api/debts/${debt._id}/resolve-dispute`,
      { token: tokenB, body: { resolution: 'confirmed', reason: 'Cross-shop' } }
    );
    const crossCancel = await request('POST', `/api/debts/${debt._id}/cancel`, {
      token: tokenB,
      body: { reason: 'Cross-shop cancel' },
    });
    assert.equal(crossGet.status, 404);
    assert.equal(crossResolve.status, 404);
    assert.equal(crossCancel.status, 404);

    // Concurrent customer dispute submissions: only 1 succeeds
    const dispResults = await Promise.all([
      request('POST', '/api/debts/dispute', {
        token: null,
        body: {
          transactionId: debt.transactionId,
          phone: '9123406601',
          reason: 'Concurrent dispute 1',
        },
      }),
      request('POST', '/api/debts/dispute', {
        token: null,
        body: {
          transactionId: debt.transactionId,
          phone: '9123406601',
          reason: 'Concurrent dispute 2',
        },
      }),
    ]);
    assert.equal(dispResults.filter((r) => r.status === 200).length, 1);

    // Concurrent shopkeeper resolutions: only 1 succeeds
    const resResults = await Promise.all([
      request('POST', `/api/debts/${debt._id}/resolve-dispute`, {
        body: { resolution: 'confirmed', reason: 'Concurrent resolve confirm' },
      }),
      request('POST', `/api/debts/${debt._id}/resolve-dispute`, {
        body: { resolution: 'cancelled', reason: 'Concurrent resolve cancel' },
      }),
    ]);
    assert.equal(resResults.filter((r) => r.status === 200).length, 1);
  });
});
