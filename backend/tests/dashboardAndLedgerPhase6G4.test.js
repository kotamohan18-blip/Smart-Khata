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

const SHOP_A_EMAIL = 'phase6g4.a@smartkhata-6g4-test.local';
const SHOP_B_EMAIL = 'phase6g4.b@smartkhata-6g4-test.local';

const makeDateOffset = (days) => {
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

describe('Phase 6G.4: Live Dashboard and Customer Ledger', () => {
  let server;
  let baseUrl;
  let tokenA;
  let userAId;
  let shopAId;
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
        name: '6G4 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506401',
        password: 'StrongPassword6G4!',
        shopName: '6G4 Store A',
        shopPhone: '9876506401',
        address: '10 Ledger Street',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = new mongoose.Types.ObjectId(regA.data.user.id);
    shopAId = new mongoose.Types.ObjectId(regA.data.shop.id);

    const regB = await request('POST', '/api/auth/register', {
      token: null,
      body: {
        name: '6G4 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506402',
        password: 'StrongPassword6G4!',
        shopName: '6G4 Store B',
        shopPhone: '9876506402',
        address: '20 Isolated Street',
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

  it('returns zeroed metrics for an empty shop dashboard', async () => {
    const res = await request('GET', '/api/shops/me/dashboard');
    assert.equal(res.status, 200);
    assert.equal(res.data.metrics.totalOutstandingBalance, 0);
    assert.equal(res.data.metrics.totalCollectedPayments, 0);
    assert.equal(res.data.metrics.activeCustomersCount, 0);
    assert.equal(res.data.metrics.pendingConfirmationsCount, 0);
    assert.equal(res.data.metrics.overdueDebtsCount, 0);
    assert.deepEqual(res.data.recentPayments, []);
    assert.deepEqual(res.data.recentDebts, []);
  });

  it('computes accurate dashboard metrics, customer summaries, and customer ledger across partial/full payments, reversals, pending, and overdue debts with cross-shop isolation', async () => {
    const c1 = await Customer.create({
      name: 'Active Multi-Debt Customer',
      phone: '9123406401',
      shopId: shopAId,
      isActive: true,
    });
    const c2 = await Customer.create({
      name: 'Inactive Customer',
      phone: '9123406402',
      shopId: shopAId,
      isActive: false,
    });

    const pastCreated = new Date(Date.now() - 10 * 86400000);

    // Debt 1 (c1): Confirmed, Overdue (due 3 days ago), ₹1000
    const d1 = await Debt.create({
      transactionId: 'SK-6G4-001',
      shopId: shopAId,
      customerId: c1._id,
      amount: 1000,
      description: 'Overdue confirmed debt',
      dueDate: makeDateOffset(-3),
      status: 'confirmed',
      confirmedAt: pastCreated,
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: pastCreated,
    });

    // Debt 2 (c1): Confirmed, Future due date, ₹500 -> will be fully paid then partially reversed
    const d2 = await Debt.create({
      transactionId: 'SK-6G4-002',
      shopId: shopAId,
      customerId: c1._id,
      amount: 500,
      description: 'Settled then reopened debt',
      dueDate: makeDateOffset(10),
      status: 'confirmed',
      confirmedAt: pastCreated,
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: pastCreated,
    });

    // Debt 3 (c1): Pending confirmation, ₹300 (must be excluded from confirmed outstanding)
    await Debt.create({
      transactionId: 'SK-6G4-003',
      shopId: shopAId,
      customerId: c1._id,
      amount: 300,
      description: 'Pending OTP debt',
      dueDate: makeDateOffset(5),
      status: 'pending_confirmation',
      createdBy: userAId,
      createdAt: pastCreated,
    });

    // Debt 4 (c2): Disputed ₹400 + Cancelled ₹200 (both excluded)
    await Debt.create({
      transactionId: 'SK-6G4-004',
      shopId: shopAId,
      customerId: c2._id,
      amount: 400,
      description: 'Disputed debt',
      dueDate: makeDateOffset(5),
      status: 'disputed',
      createdBy: userAId,
    });

    // Partial payment on d1: ₹250.25
    const p1 = await request('POST', '/api/payments', {
      body: { debtId: String(d1._id), amount: 250.25, paymentMethod: 'cash' },
    });
    assert.equal(p1.status, 201);

    // Full payment on d2: ₹500
    const p2 = await request('POST', '/api/payments', {
      body: { debtId: String(d2._id), amount: 500, paymentMethod: 'upi' },
    });
    assert.equal(p2.status, 201);
    assert.equal(p2.data.balance.debtStatus, 'settled');

    // Partial reversal on p2: ₹100.50 (reopens d2 to confirmed with ₹100.50 outstanding)
    const r1 = await request('POST', `/api/payments/${p2.data.payment._id}/reversals`, {
      headers: { 'Idempotency-Key': `rev-6g4-1-${Date.now()}` },
      body: { amount: 100.5, reason: 'Partial reversal 6G4' },
    });
    assert.equal(r1.status, 201);

    // Full reversal on p1: ₹250.25 (d1 returns to ₹1000 outstanding)
    const r2 = await request('POST', `/api/payments/${p1.data.payment._id}/reversals`, {
      headers: { 'Idempotency-Key': `rev-6g4-2-${Date.now()}` },
      body: { amount: 250.25, reason: 'Full reversal 6G4' },
    });
    assert.equal(r2.status, 201);

    // Verify Shop A Dashboard:
    // Confirmed outstanding: d1 (1000) + d2 (100.50) = 1100.50
    // Collected effective payments: 0 + 399.50 = 399.50
    // Active customers: 1 (c1 active, c2 inactive)
    // Pending confirmations: 1 (d3)
    // Overdue debts: 1 (d1 only; d2 due in future)
    const dashA = await request('GET', '/api/shops/me/dashboard');
    assert.equal(dashA.status, 200);
    assert.equal(dashA.data.metrics.totalOutstandingBalance, 1100.5);
    assert.equal(dashA.data.metrics.totalCollectedPayments, 399.5);
    assert.equal(dashA.data.metrics.totalReversedPayments, 350.75);
    assert.equal(dashA.data.metrics.activeCustomersCount, 1);
    assert.equal(dashA.data.metrics.totalCustomersCount, 2);
    assert.equal(dashA.data.metrics.pendingConfirmationsCount, 1);
    assert.equal(dashA.data.metrics.overdueDebtsCount, 1);

    // Verify Customer Summaries
    const summariesA = await request('GET', '/api/customers/summaries');
    assert.equal(summariesA.status, 200);
    const c1Sum = summariesA.data.customers.find((c) => String(c._id) === String(c1._id));
    assert.equal(c1Sum.outstandingBalance, 1100.5);
    assert.equal(c1Sum.totalConfirmedCredit, 1500);
    assert.equal(c1Sum.pendingConfirmationCount, 1);
    assert.equal(c1Sum.overdueDebtCount, 1);

    // Verify Customer 1 Ledger
    const ledgerC1 = await request('GET', `/api/customers/${c1._id}/ledger`);
    assert.equal(ledgerC1.status, 200);
    assert.equal(ledgerC1.data.summary.totalConfirmedCredit, 1500);
    assert.equal(ledgerC1.data.summary.totalEffectivePayments, 399.5);
    assert.equal(ledgerC1.data.summary.totalReversedPayments, 350.75);
    assert.equal(ledgerC1.data.summary.totalOutstandingBalance, 1100.5);
    assert.equal(ledgerC1.data.summary.pendingConfirmationCount, 1);
    assert.equal(ledgerC1.data.summary.pendingConfirmationAmount, 300);
    assert.equal(ledgerC1.data.debts.length, 3);
    assert.equal(ledgerC1.data.payments.length, 2);

    // Verify Shop B isolation: zeroed dashboard, empty summaries, 404 on Shop A customer ledger
    const dashB = await request('GET', '/api/shops/me/dashboard', { token: tokenB });
    assert.equal(dashB.status, 200);
    assert.equal(dashB.data.metrics.totalOutstandingBalance, 0);
    assert.equal(dashB.data.metrics.activeCustomersCount, 0);

    const summariesB = await request('GET', '/api/customers/summaries', { token: tokenB });
    assert.equal(summariesB.status, 200);
    assert.equal(summariesB.data.count, 0);

    const crossLedger = await request('GET', `/api/customers/${c1._id}/ledger`, { token: tokenB });
    assert.equal(crossLedger.status, 404);
  });
});
