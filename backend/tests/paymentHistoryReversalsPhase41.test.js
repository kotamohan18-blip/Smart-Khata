import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  buildCookieAuthHeaders,
  extractAuthSession,
} from './helpers/cookieAuth.js';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import PaymentReversal from '../src/models/PaymentReversal.js';
import EmailOtp from '../src/models/EmailOtp.js';
import FinancialOperationLock from '../src/models/FinancialOperationLock.js';
import { enrichPaymentsWithReversals } from '../src/controllers/paymentController.js';
import {
  resetEmailSenderForTest,
  setEmailSenderForTest,
} from '../src/services/emailService.js';

const SHOP_A_EMAIL = 'phase41.a@smartkhata-p41-test.local';
const SHOP_B_EMAIL = 'phase41.b@smartkhata-p41-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await EmailOtp.deleteMany({ userId: { $in: userIds } });
  await FinancialOperationLock.collection.deleteMany({ shopId: { $in: shopIds } });
  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 4.1: Payment history reversals, remindersEnabled refresh, and recovery OTP provider hint', () => {
  let server;
  let baseUrl;
  let tokenA;
  let userAId;
  let shopAId;
  let tokenB;
  let userBId;
  let shopBId;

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
    return {
      status: res.status,
      data,
      token: extractAuthSession(res, data).authToken,
    };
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
        name: 'P41 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876541101',
        password: 'StrongPasswordP41!',
        shopName: 'P41 Store A',
        shopPhone: '9876541101',
        address: '11 Integrity Ave',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = new mongoose.Types.ObjectId(regA.data.user.id);
    shopAId = new mongoose.Types.ObjectId(regA.data.shop.id);

    const regB = await request('POST', '/api/auth/register', {
      token: null,
      body: {
        name: 'P41 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876541102',
        password: 'StrongPasswordP41!',
        shopName: 'P41 Store B',
        shopPhone: '9876541102',
        address: '22 Isolated Ave',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
    userBId = new mongoose.Types.ObjectId(regB.data.user.id);
    shopBId = new mongoose.Types.ObjectId(regB.data.shop.id);
  });

  after(async () => {
    resetEmailSenderForTest();
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('returns accurate reversal metadata in GET /api/payments and GET /api/debts/:debtId/payments with cross-shop isolation and asOf semantics', async () => {
    const customer = await Customer.create({
      name: 'P41 Customer',
      phone: '9123441101',
      shopId: shopAId,
      isActive: true,
    });

    const debt = await Debt.create({
      transactionId: 'SK-P41-001',
      shopId: shopAId,
      customerId: customer._id,
      amount: 1500,
      description: 'Phase 4.1 ledger test debt',
      dueDate: new Date('2026-12-30T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt: new Date('2026-12-01T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: new Date('2026-12-01T09:00:00.000Z'),
    });

    // Payment 1: no reversal (₹250.00)
    const pClean = await Payment.create({
      paymentId: 'PAY-P41-CLEAN',
      shopId: shopAId,
      debtId: debt._id,
      customerId: customer._id,
      amount: 250,
      paidAt: new Date('2026-12-10T10:00:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'upi',
      status: 'completed',
      recordedBy: userAId,
      createdAt: new Date('2026-12-10T10:00:00.000Z'),
    });

    // Payment 2: partial reversal (₹400.25 - ₹100.10 = ₹300.15)
    const pPart = await Payment.create({
      paymentId: 'PAY-P41-PART',
      shopId: shopAId,
      debtId: debt._id,
      customerId: customer._id,
      amount: 400.25,
      paidAt: new Date('2026-12-11T10:00:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'cash',
      status: 'completed',
      recordedBy: userAId,
      createdAt: new Date('2026-12-11T10:00:00.000Z'),
    });
    const revEffPart = new Date('2026-12-12T10:00:00.000Z');
    await PaymentReversal.create({
      reversalId: 'REV-P41-PART',
      paymentId: pPart._id,
      debtId: debt._id,
      customerId: customer._id,
      shopId: shopAId,
      amount: 100.1,
      reason: 'Partial adjustment',
      idempotencyKey: 'p41-rev-part',
      effectiveAt: revEffPart,
      effectiveAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: revEffPart,
    });

    // Payment 3: full reversal (₹500.00 - ₹500.00 = ₹0.00)
    const pFull = await Payment.create({
      paymentId: 'PAY-P41-FULL',
      shopId: shopAId,
      debtId: debt._id,
      customerId: customer._id,
      amount: 500,
      paidAt: new Date('2026-12-13T10:00:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'bank_transfer',
      status: 'completed',
      recordedBy: userAId,
      createdAt: new Date('2026-12-13T10:00:00.000Z'),
    });
    const revEffFull = new Date('2026-12-14T10:00:00.000Z');
    await PaymentReversal.create({
      reversalId: 'REV-P41-FULL',
      paymentId: pFull._id,
      debtId: debt._id,
      customerId: customer._id,
      shopId: shopAId,
      amount: 500,
      reason: 'Duplicate entry',
      idempotencyKey: 'p41-rev-full',
      effectiveAt: revEffFull,
      effectiveAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: revEffFull,
    });

    // Rogue cross-shop reversal in Shop B referencing Shop A's clean payment (must be ignored!)
    await PaymentReversal.create({
      reversalId: 'REV-P41-ROGUE',
      paymentId: pClean._id,
      debtId: debt._id,
      customerId: customer._id,
      shopId: shopBId,
      amount: 250,
      reason: 'Cross-shop spoof attempt',
      idempotencyKey: 'p41-rev-rogue',
      effectiveAt: new Date('2026-12-15T10:00:00.000Z'),
      effectiveAtSource: 'recorded_now',
      recordedBy: userBId,
      createdAt: new Date('2026-12-15T10:00:00.000Z'),
    });

    const assertPaymentShapes = (payments) => {
      assert.equal(payments.length, 3);
      const clean = payments.find((p) => p.paymentId === 'PAY-P41-CLEAN');
      const part = payments.find((p) => p.paymentId === 'PAY-P41-PART');
      const full = payments.find((p) => p.paymentId === 'PAY-P41-FULL');

      // Existing fields preserved
      assert.equal(clean.amount, 250);
      assert.equal(clean.status, 'completed');
      assert.equal(clean.totalReversed, 0);
      assert.equal(clean.effectiveAmount, 250);
      assert.equal(clean.isFullyReversed, false);
      assert.equal(clean.reversalCount, 0);

      assert.equal(part.amount, 400.25);
      assert.equal(part.status, 'completed');
      assert.equal(part.totalReversed, 100.1);
      assert.equal(part.effectiveAmount, 300.15);
      assert.equal(part.isFullyReversed, false);
      assert.equal(part.reversalCount, 1);

      assert.equal(full.amount, 500);
      assert.equal(full.status, 'completed'); // DB document unchanged
      assert.equal(full.totalReversed, 500);
      assert.equal(full.effectiveAmount, 0);
      assert.equal(full.isFullyReversed, true);
      assert.equal(full.reversalCount, 1);
    };

    // GET /api/payments
    const allRes = await request('GET', '/api/payments');
    assert.equal(allRes.status, 200);
    assert.equal(allRes.data.count, 3);
    assertPaymentShapes(allRes.data.payments);

    // GET /api/debts/:debtId/payments
    const debtRes = await request('GET', `/api/debts/${debt._id}/payments`);
    assert.equal(debtRes.status, 200);
    assert.equal(debtRes.data.debtId, String(debt._id));
    assert.equal(debtRes.data.count, 3);
    assertPaymentShapes(debtRes.data.payments);

    // Persisted Payment record must remain unmutated
    const persistedFull = await Payment.findById(pFull._id).lean();
    assert.equal(persistedFull.status, 'completed');
    assert.equal(persistedFull.amount, 500);

    // Cross-shop isolation
    const shopBPayments = await request('GET', '/api/payments', { token: tokenB });
    assert.equal(shopBPayments.status, 200);
    assert.equal(shopBPayments.data.count, 0);

    const shopBDebtPayments = await request(
      'GET',
      `/api/debts/${debt._id}/payments`,
      { token: tokenB }
    );
    assert.equal(shopBDebtPayments.status, 404);

    // Direct asOf test: before revEffPart, pPart has 0 reversed; before revEffFull, pFull has 0 reversed
    const beforeReversals = await enrichPaymentsWithReversals({
      shopId: shopAId,
      payments: [pPart, pFull],
      asOf: new Date('2026-12-11T12:00:00.000Z'),
    });
    assert.equal(beforeReversals[0].totalReversed, 0);
    assert.equal(beforeReversals[0].effectiveAmount, 400.25);
    assert.equal(beforeReversals[0].isFullyReversed, false);
    assert.equal(beforeReversals[0].reversalCount, 0);
    assert.equal(beforeReversals[1].totalReversed, 0);
    assert.equal(beforeReversals[1].effectiveAmount, 500);
    assert.equal(beforeReversals[1].isFullyReversed, false);

    const betweenReversals = await enrichPaymentsWithReversals({
      shopId: shopAId,
      payments: [pPart, pFull],
      asOf: new Date('2026-12-13T12:00:00.000Z'),
    });
    assert.equal(betweenReversals[0].totalReversed, 100.1);
    assert.equal(betweenReversals[0].effectiveAmount, 300.15);
    assert.equal(betweenReversals[1].totalReversed, 0);
    assert.equal(betweenReversals[1].effectiveAmount, 500);
    assert.equal(betweenReversals[1].isFullyReversed, false);
  });

  it('returns live remindersEnabled on GET /api/shops/me/dashboard', async () => {
    const enabledRes = await request('GET', '/api/shops/me/dashboard');
    assert.equal(enabledRes.status, 200);
    assert.equal(enabledRes.data.remindersEnabled, true);

    await Shop.findByIdAndUpdate(shopAId, { $set: { remindersEnabled: false } });
    const disabledRes = await request('GET', '/api/shops/me/dashboard');
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.data.remindersEnabled, false);

    await Shop.findByIdAndUpdate(shopAId, { $set: { remindersEnabled: true } });
    const reEnabledRes = await request('GET', '/api/shops/me/dashboard');
    assert.equal(reEnabledRes.status, 200);
    assert.equal(reEnabledRes.data.remindersEnabled, true);
  });

  it('exposes deliveryProvider only for dev_console outside production on recovery OTP request', async () => {
    const originalEnv = process.env.NODE_ENV;
    try {
      // Non-production gmail_smtp: must NOT expose dev_console or smtp provider name
      setEmailSenderForTest(async () => ({ provider: 'gmail_smtp', delivered: true }));
      const smtpRes = await request('POST', '/api/auth/recovery-email/request-otp', {
        body: { recoveryEmail: 'p41.smtp.rec@smartkhata-p41-test.local' },
      });
      assert.equal(smtpRes.status, 200);
      assert.equal(smtpRes.data.deliveryProvider, undefined);

      // Reset cooldown so next request runs
      await EmailOtp.deleteMany({ userId: userAId });

      // Non-production dev_console: exposes deliveryProvider: 'dev_console'
      setEmailSenderForTest(async () => ({ provider: 'dev_console', delivered: true }));
      const devRes = await request('POST', '/api/auth/recovery-email/request-otp', {
        body: { recoveryEmail: 'p41.dev.rec@smartkhata-p41-test.local' },
      });
      assert.equal(devRes.status, 200);
      assert.equal(devRes.data.deliveryProvider, 'dev_console');

      // Reset cooldown & check production suppresses deliveryProvider
      await EmailOtp.deleteMany({ userId: userAId });
      process.env.NODE_ENV = 'production';
      const prodRes = await request('POST', '/api/auth/recovery-email/request-otp', {
        body: { recoveryEmail: 'p41.prod.rec@smartkhata-p41-test.local' },
      });
      assert.equal(prodRes.status, 200);
      assert.equal(prodRes.data.deliveryProvider, undefined);
    } finally {
      process.env.NODE_ENV = originalEnv;
      resetEmailSenderForTest();
    }
  });
});
