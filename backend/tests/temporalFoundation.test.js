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
import Debt, { buildStatusTransition } from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import DebtConfirmationOtp from '../src/models/DebtConfirmationOtp.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  isValidIanaTimezone,
  hasAtMostTwoDecimals,
} from '../src/utils/temporalValidation.js';

const SHOP_EMAIL = 'temporal.shop@smartkhata-temporal-test.local';

const makeFutureDateStr = (days = 7) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const cleanupTestData = async () => {
  const users = await User.find({ email: SHOP_EMAIL });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await DebtConfirmationOtp.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6E.2: Temporal Data Foundation', () => {
  let server;
  let baseUrl;
  let userId;
  let shopId;
  let token;
  let customerId;

  const request = async (method, urlPath, { body, token: authToken, headers = {} } = {}) => {
    const reqHeaders = { 'Content-Type': 'application/json', ...headers };
    if (authToken !== undefined) {
      Object.assign(reqHeaders, buildCookieAuthHeaders(authToken));
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data, token: extractAuthSession(res, data).authToken };
  };

  const confirmDebtWithDevOtp = async (debt) => {
    const origLog = console.log;
    let capturedOtp = null;
    console.log = (...args) => {
      const joined = args.join(' ');
      const match = joined.match(/\b(\d{6})\b/);
      if (match) capturedOtp = match[1];
    };
    try {
      const reqOtp = await request(
        'POST',
        `/api/debts/${debt._id}/request-confirmation`,
        { token }
      );
      assert.equal(reqOtp.status, 200);
      assert.ok(capturedOtp, 'Expected dev SMS OTP to be logged');
    } finally {
      console.log = origLog;
    }

    const confirmRes = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: debt.transactionId,
        phone: '9876544111',
        otp: capturedOtp,
      },
    });
    assert.equal(confirmRes.status, 200);
    return confirmRes.data;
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
      DebtConfirmationOtp.init(),
    ]);
    await cleanupTestData();

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const reg = await request('POST', '/api/auth/register', {
      body: {
        name: 'Temporal Owner',
        email: SHOP_EMAIL,
        phone: '9876544001',
        password: 'StrongPassword#123',
        shopName: 'Temporal Kirana Store',
        shopPhone: '9876544002',
        address: '10 Clock Street, Hyderabad',
      },
    });
    assert.equal(reg.status, 201);
    userId = reg.data.user.id;
    shopId = reg.data.shop.id;
    token = reg.token;
    assert.equal(reg.data.shop.timezone, DEFAULT_SHOP_TIMEZONE);

    const cust = await request('POST', '/api/customers', {
      token,
      body: {
        name: 'Temporal Customer',
        phone: '9876544111',
      },
    });
    assert.equal(cust.status, 201);
    customerId = cust.data._id;
  });

  after(async () => {
    await cleanupTestData();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  });

  it('defaults Shop.timezone to Asia/Kolkata and validates IANA timezones', async () => {
    assert.equal(isValidIanaTimezone('Asia/Kolkata'), true);
    assert.equal(isValidIanaTimezone('UTC'), true);
    assert.equal(isValidIanaTimezone('America/New_York'), true);
    assert.equal(isValidIanaTimezone('Mars/Olympus'), false);
    assert.equal(isValidIanaTimezone(''), false);
    assert.equal(isValidIanaTimezone(' Asia/Kolkata '), false);

    const shop = await Shop.findById(shopId);
    assert.equal(shop.timezone, 'Asia/Kolkata');

    const badShop = new Shop({
      ownerId: new mongoose.Types.ObjectId(),
      shopName: 'Bad TZ Shop',
      phone: '9876544999',
      address: '1 Invalid Street',
      timezone: 'Not/A_Real_Zone',
    });
    await assert.rejects(() => badShop.validate(), /IANA timezone/);
  });

  it('enforces paise precision on both Debt and Payment schemas and createDebt API', async () => {
    assert.equal(hasAtMostTwoDecimals(100), true);
    assert.equal(hasAtMostTwoDecimals(100.5), true);
    assert.equal(hasAtMostTwoDecimals(100.99), true);
    assert.equal(hasAtMostTwoDecimals(100.123), false);
    assert.equal(hasAtMostTwoDecimals(0.001), false);

    const apiSubPaisa = await request('POST', '/api/debts', {
      token,
      body: {
        customerId,
        amount: 250.123,
        description: 'Sub-paisa debt',
        dueDate: makeFutureDateStr(7),
      },
    });
    assert.equal(apiSubPaisa.status, 400);

    const badDebtDoc = new Debt({
      transactionId: 'SK-TEMP-SUBPAISA',
      shopId,
      customerId,
      amount: 99.999,
      description: 'Schema sub-paisa debt',
      dueDate: new Date(Date.now() + 86_400_000),
      createdBy: userId,
    });
    await assert.rejects(() => badDebtDoc.validate(), /2 decimal places/);

    const badPayDoc = new Payment({
      paymentId: 'PAY-TEMP-SUBPAISA',
      shopId,
      debtId: new mongoose.Types.ObjectId(),
      customerId,
      amount: 10.555,
      paymentMethod: 'cash',
      recordedBy: userId,
    });
    await assert.rejects(() => badPayDoc.validate(), /2 decimal places/);
  });

  it('records statusHistory across create -> confirm -> settle (recorded_now) without duplicates', async () => {
    // buildStatusTransition returns null for unchanged status
    assert.equal(
      buildStatusTransition({
        fromStatus: 'confirmed',
        toStatus: 'confirmed',
        method: 'noop',
      }),
      null
    );

    // 1. Create debt
    const createRes = await request('POST', '/api/debts', {
      token,
      body: {
        customerId,
        amount: 500,
        description: 'Lifecycle temporal debt',
        dueDate: makeFutureDateStr(7),
      },
    });
    assert.equal(createRes.status, 201);
    const createdDebt = createRes.data;
    assert.equal(createdDebt.statusHistory.length, 1);
    assert.equal(createdDebt.statusHistory[0].fromStatus, null);
    assert.equal(createdDebt.statusHistory[0].toStatus, 'pending_confirmation');
    assert.equal(createdDebt.statusHistory[0].method, 'api_create');
    assert.equal(createdDebt.statusHistory[0].changedBy, String(userId));
    assert.equal(createdDebt.settledAt, undefined);

    // 2. Confirm debt via OTP
    await confirmDebtWithDevOtp(createdDebt);
    const confirmedDebt = await Debt.findById(createdDebt._id);
    assert.equal(confirmedDebt.status, 'confirmed');
    assert.equal(confirmedDebt.statusHistory.length, 2);
    assert.equal(confirmedDebt.statusHistory[1].fromStatus, 'pending_confirmation');
    assert.equal(confirmedDebt.statusHistory[1].toStatus, 'confirmed');
    assert.equal(confirmedDebt.statusHistory[1].method, 'otp_sms');
    assert.equal(confirmedDebt.statusHistory[1].changedBy, null);

    // 3. Record full payment without paidAt -> recorded_now
    const beforePay = Date.now();
    const payRes = await request('POST', '/api/payments', {
      token,
      headers: { 'Idempotency-Key': 'temp-recorded-now-key-1' },
      body: {
        debtId: createdDebt._id,
        amount: 500,
        paymentMethod: 'cash',
        paidAtSource: 'user_reported', // client-supplied source must be ignored
      },
    });
    const afterPay = Date.now();
    assert.equal(payRes.status, 201);
    assert.equal(payRes.data.payment.paidAtSource, 'recorded_now');
    const paidMs = new Date(payRes.data.payment.paidAt).getTime();
    const createdMs = new Date(payRes.data.payment.createdAt).getTime();
    assert.ok(paidMs >= beforePay - 1000 && paidMs <= afterPay + 1000);
    assert.ok(createdMs >= beforePay - 1000 && createdMs <= afterPay + 1000);

    // Idempotent replay must NOT duplicate statusHistory
    const replayRes = await request('POST', '/api/payments', {
      token,
      headers: { 'Idempotency-Key': 'temp-recorded-now-key-1' },
      body: {
        debtId: createdDebt._id,
        amount: 500,
        paymentMethod: 'cash',
      },
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.data.idempotentReplay, true);

    const settledDebt = await Debt.findById(createdDebt._id);
    assert.equal(settledDebt.status, 'settled');
    assert.equal(settledDebt.settledAtSource, 'recorded_now');
    assert.equal(
      settledDebt.settledAt.getTime(),
      new Date(payRes.data.payment.paidAt).getTime()
    );
    assert.ok(settledDebt.settledRecordedAt instanceof Date);
    assert.equal(settledDebt.statusHistory.length, 3);
    assert.equal(settledDebt.statusHistory[2].fromStatus, 'confirmed');
    assert.equal(settledDebt.statusHistory[2].toStatus, 'settled');
    assert.equal(settledDebt.statusHistory[2].method, 'payment_settlement');
    assert.equal(String(settledDebt.statusHistory[2].changedBy), String(userId));
  });

  it('stores user_reported historical paidAt separately from createdAt and rejects invalid/future/pre-debt paidAt', async () => {
    const debtCreatedAt = new Date(Date.now() - 5 * 86_400_000);
    const debt = await Debt.create({
      transactionId: 'SK-TEMP-HIST-001',
      shopId,
      customerId,
      amount: 600,
      description: 'Historical payment test debt',
      dueDate: new Date(Date.now() + 7 * 86_400_000),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 4 * 86_400_000),
      createdBy: userId,
      createdAt: debtCreatedAt,
      statusHistory: [
        {
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: debtCreatedAt,
          changedBy: userId,
          method: 'api_create',
        },
        {
          fromStatus: 'pending_confirmation',
          toStatus: 'confirmed',
          changedAt: new Date(Date.now() - 4 * 86_400_000),
          changedBy: null,
          method: 'otp_sms',
        },
      ],
    });

    // Reject invalid, future, and pre-debt paidAt
    const badPaidAts = [
      'not-a-date',
      '2026-02-30',
      '2026-02-30T10:00:00Z',
      '',
      123456,
      new Date(Date.now() + 60 * 60 * 1000).toISOString(), // 1h in future
      new Date(debtCreatedAt.getTime() - 60_000).toISOString(), // before debt createdAt
    ];
    for (const paidAt of badPaidAts) {
      const res = await request('POST', '/api/payments', {
        token,
        body: {
          debtId: String(debt._id),
          amount: 100,
          paymentMethod: 'cash',
          paidAt,
        },
      });
      assert.equal(res.status, 400, `Expected 400 for paidAt=${paidAt}`);
    }

    // Schema also rejects future paidAt beyond clock skew
    const futurePayDoc = new Payment({
      paymentId: 'PAY-TEMP-FUTURE',
      shopId,
      debtId: debt._id,
      customerId,
      amount: 100,
      paymentMethod: 'cash',
      paidAt: new Date(Date.now() + 30 * 60 * 1000),
      paidAtSource: 'user_reported',
      recordedBy: userId,
    });
    await assert.rejects(() => futurePayDoc.validate(), /not in the future/);

    // Valid historical user-reported paidAt (3 days ago)
    const historicalPaidAt = new Date(Date.now() - 3 * 86_400_000);
    const payRes = await request('POST', '/api/payments', {
      token,
      body: {
        debtId: String(debt._id),
        amount: 600,
        paymentMethod: 'upi',
        paidAt: historicalPaidAt.toISOString(),
        createdAt: '2020-01-01T00:00:00.000Z', // client must NOT overwrite createdAt
      },
    });
    assert.equal(payRes.status, 201);
    assert.equal(payRes.data.payment.paidAtSource, 'user_reported');
    assert.equal(
      new Date(payRes.data.payment.paidAt).getTime(),
      historicalPaidAt.getTime()
    );
    // createdAt remains server recording time (strictly after historical paidAt)
    assert.ok(
      new Date(payRes.data.payment.createdAt).getTime() >
        historicalPaidAt.getTime() + 86_400_000
    );

    const settledDebt = await Debt.findById(debt._id);
    assert.equal(settledDebt.status, 'settled');
    assert.equal(settledDebt.settledAtSource, 'user_reported');
    assert.equal(settledDebt.settledAt.getTime(), historicalPaidAt.getTime());
    assert.ok(settledDebt.settledRecordedAt.getTime() > historicalPaidAt.getTime());
    assert.equal(settledDebt.statusHistory.length, 3);
    assert.ok(
      settledDebt.statusHistory[2].changedAt.getTime() > historicalPaidAt.getTime()
    );
  });

  it('keeps legacy Payment/Debt readable without fabrication and marks settlement unknown when prior payment lacks paidAt', async () => {
    const db = mongoose.connection.db;
    const legacyDebtId = new mongoose.Types.ObjectId();
    const legacyPayId = new mongoose.Types.ObjectId();
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);

    // Insert raw legacy documents directly (simulating pre-6E.2 MongoDB records)
    await db.collection('debts').insertOne({
      _id: legacyDebtId,
      transactionId: 'SK-TEMP-LEGACY-001',
      shopId: new mongoose.Types.ObjectId(shopId),
      customerId: new mongoose.Types.ObjectId(customerId),
      amount: 1000,
      description: 'Legacy debt without temporal fields',
      dueDate: new Date(Date.now() + 7 * 86_400_000),
      status: 'confirmed',
      confirmedAt: threeDaysAgo,
      confirmationMethod: 'otp_sms',
      createdBy: new mongoose.Types.ObjectId(userId),
      createdAt: threeDaysAgo,
      updatedAt: threeDaysAgo,
    });
    await db.collection('payments').insertOne({
      _id: legacyPayId,
      paymentId: 'PAY-TEMP-LEGACY-001',
      shopId: new mongoose.Types.ObjectId(shopId),
      debtId: legacyDebtId,
      customerId: new mongoose.Types.ObjectId(customerId),
      amount: 400,
      paymentMethod: 'cash',
      status: 'completed',
      recordedBy: new mongoose.Types.ObjectId(userId),
      createdAt: threeDaysAgo,
      updatedAt: threeDaysAgo,
    });

    // Legacy read must NOT fabricate paidAt, settledAt, or statusHistory
    const loadedPay = await Payment.findById(legacyPayId);
    assert.equal(loadedPay.paidAt, undefined);
    assert.equal(loadedPay.paidAtSource, 'legacy_unknown');

    const loadedDebt = await Debt.findById(legacyDebtId);
    assert.equal(loadedDebt.settledAt, undefined);
    assert.equal(loadedDebt.settledRecordedAt, undefined);
    assert.equal(loadedDebt.settledAtSource, undefined);
    assert.equal(loadedDebt.statusHistory, undefined);

    // Settling legacy debt with a new recorded_now payment leaves settledAt absent + source 'unknown'
    const finalPayRes = await request('POST', '/api/payments', {
      token,
      body: {
        debtId: String(legacyDebtId),
        amount: 600,
        paymentMethod: 'cash',
      },
    });
    assert.equal(finalPayRes.status, 201);
    assert.equal(finalPayRes.data.payment.paidAtSource, 'recorded_now');

    const rawLegacyPayAfter = await db
      .collection('payments')
      .findOne({ _id: legacyPayId });
    assert.equal(rawLegacyPayAfter.paidAt, undefined);

    const settledLegacyDebt = await Debt.findById(legacyDebtId);
    assert.equal(settledLegacyDebt.status, 'settled');
    assert.equal(settledLegacyDebt.settledAt, undefined);
    assert.equal(settledLegacyDebt.settledAtSource, 'unknown');
    assert.ok(settledLegacyDebt.settledRecordedAt instanceof Date);
    assert.equal(settledLegacyDebt.statusHistory.length, 1);
    assert.equal(settledLegacyDebt.statusHistory[0].fromStatus, 'confirmed');
    assert.equal(settledLegacyDebt.statusHistory[0].toStatus, 'settled');
    assert.equal(settledLegacyDebt.statusHistory[0].method, 'payment_settlement');
  });
});
