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
import FinancialOperationLock from '../src/models/FinancialOperationLock.js';
import { getShopDashboardSummary } from '../src/services/ledgerService.js';

const SHOP_A_EMAIL = 'phase1.dash.a@smartkhata-p1-test.local';
const SHOP_B_EMAIL = 'phase1.dash.b@smartkhata-p1-test.local';
const SHOP_TZ_EMAIL = 'phase1.dash.tz@smartkhata-p1-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL, SHOP_TZ_EMAIL] },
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

describe('Phase 1: Additive Dashboard Backend Enhancements', () => {
  let server;
  let baseUrl;
  let tokenA;
  let userAId;
  let shopAId;
  let tokenB;
  let userBId;
  let shopBId;
  let userTzId;
  let shopTzId;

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

  const registerShop = async ({ name, email, phone, shopName, address }) => {
    const reg = await request('POST', '/api/auth/register', {
      token: null,
      body: {
        name,
        email,
        phone,
        password: 'StrongPasswordP1!',
        shopName,
        shopPhone: phone,
        address,
      },
    });
    assert.equal(reg.status, 201);
    return {
      token: reg.token,
      userId: new mongoose.Types.ObjectId(reg.data.user.id),
      shopId: new mongoose.Types.ObjectId(reg.data.shop.id),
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

    const a = await registerShop({
      name: 'P1 Owner A',
      email: SHOP_A_EMAIL,
      phone: '9876511101',
      shopName: 'P1 Store A',
      address: '10 Dashboard Road',
    });
    tokenA = a.token;
    userAId = a.userId;
    shopAId = a.shopId;

    const b = await registerShop({
      name: 'P1 Owner B',
      email: SHOP_B_EMAIL,
      phone: '9876511102',
      shopName: 'P1 Store B',
      address: '20 Isolated Road',
    });
    tokenB = b.token;
    userBId = b.userId;
    shopBId = b.shopId;

    const tz = await registerShop({
      name: 'P1 Owner TZ',
      email: SHOP_TZ_EMAIL,
      phone: '9876511103',
      shopName: 'P1 Store TZ',
      address: '30 Boundary Road',
    });
    userTzId = tz.userId;
    shopTzId = tz.shopId;
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('returns zeroed additive and existing fields for an empty shop', async () => {
    const res = await request('GET', '/api/shops/me/dashboard');
    assert.equal(res.status, 200);

    // Existing fields
    assert.equal(typeof res.data.shopTimezone, 'string');
    assert.ok(res.data.asOf);
    assert.equal(res.data.metrics.totalOutstandingBalance, 0);
    assert.equal(res.data.metrics.totalCollectedPayments, 0);
    assert.equal(res.data.metrics.totalReversedPayments, 0);
    assert.equal(res.data.metrics.activeCustomersCount, 0);
    assert.equal(res.data.metrics.totalCustomersCount, 0);
    assert.equal(res.data.metrics.pendingConfirmationsCount, 0);
    assert.equal(res.data.metrics.overdueDebtsCount, 0);
    assert.equal(res.data.metrics.confirmedDebtsCount, 0);
    assert.equal(res.data.metrics.settledDebtsCount, 0);
    assert.deepEqual(res.data.recentPayments, []);
    assert.deepEqual(res.data.recentDebts, []);

    // New Phase 1 fields
    assert.equal(res.data.metrics.pendingConfirmationsAmount, 0);
    assert.equal(res.data.metrics.overdueAmount, 0);
    assert.equal(res.data.metrics.overdueCustomersCount, 0);
    assert.equal(res.data.metrics.confirmedOutstandingCustomersCount, 0);
    assert.equal(res.data.metrics.disputedDebtsCount, 0);
    assert.equal(res.data.metrics.currentMonthCollectedAmount, 0);
    assert.equal(res.data.metrics.currentMonthPaymentsCount, 0);
    assert.deepEqual(res.data.openDisputesPreview, []);
    assert.deepEqual(res.data.recentActivity, []);
  });

  it('computes pending amounts, distinct customer counts, overdue balances, daysOverdue, disputes preview, reversals, and recentActivity accurately with cross-shop isolation', async () => {
    const asOf = new Date('2026-12-20T06:00:00.000Z'); // 2026-12-20 11:30:00 IST

    const c1 = await Customer.create({
      name: 'Ravi Kirana',
      phone: '9123411101',
      email: 'ravi@example.test',
      shopId: shopAId,
      isActive: true,
    });
    const c2 = await Customer.create({
      name: 'Meena Traders',
      phone: '9123411102',
      shopId: shopAId,
      isActive: true,
    });
    const c3 = await Customer.create({
      name: 'Suresh Settled',
      phone: '9123411103',
      shopId: shopAId,
      isActive: true,
    });
    const cB = await Customer.create({
      name: 'Shop B Private Customer',
      phone: '9123411199',
      shopId: shopBId,
      isActive: true,
    });

    // c1 overdue debt 1: ₹1000.50 due 2026-12-15 (5 days overdue on 2026-12-20)
    const dOver1 = await Debt.create({
      transactionId: 'SK-P1-OVR1',
      shopId: shopAId,
      customerId: c1._id,
      amount: 1000.5,
      description: 'Rice bags 50kg',
      dueDate: new Date('2026-12-15T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt: new Date('2026-12-01T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: new Date('2026-12-01T09:00:00.000Z'),
    });

    // c1 overdue debt 2: ₹300 due 2026-12-18 (2 days overdue) — same customer c1!
    await Debt.create({
      transactionId: 'SK-P1-OVR2',
      shopId: shopAId,
      customerId: c1._id,
      amount: 300,
      description: 'Cooking oil tins',
      dueDate: new Date('2026-12-18T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt: new Date('2026-12-05T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: new Date('2026-12-05T09:00:00.000Z'),
    });

    // c2 confirmed not overdue: ₹500.25 due 2026-12-25
    const dFuture = await Debt.create({
      transactionId: 'SK-P1-FUT1',
      shopId: shopAId,
      customerId: c2._id,
      amount: 500.25,
      description: 'Sugar sacks',
      dueDate: new Date('2026-12-25T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt: new Date('2026-12-10T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: new Date('2026-12-10T09:00:00.000Z'),
    });

    // c3 settled debt: ₹200 (must NOT count in confirmedOutstandingCustomersCount)
    await Debt.create({
      transactionId: 'SK-P1-SET1',
      shopId: shopAId,
      customerId: c3._id,
      amount: 200,
      description: 'Tea powder',
      dueDate: new Date('2026-12-10T00:00:00.000Z'),
      status: 'settled',
      confirmedAt: new Date('2026-12-02T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: new Date('2026-12-02T09:00:00.000Z'),
    });

    // 2 pending confirmation debts (excluded from confirmed outstanding & overdue)
    await Debt.create({
      transactionId: 'SK-P1-PND1',
      shopId: shopAId,
      customerId: c2._id,
      amount: 150.1,
      description: 'Pending wheat flour',
      dueDate: new Date('2026-12-10T00:00:00.000Z'), // past due date but pending!
      status: 'pending_confirmation',
      createdBy: userAId,
      createdAt: new Date('2026-12-11T09:00:00.000Z'),
    });
    await Debt.create({
      transactionId: 'SK-P1-PND2',
      shopId: shopAId,
      customerId: c3._id,
      amount: 249.9,
      description: 'Pending spices box',
      dueDate: new Date('2026-12-28T00:00:00.000Z'),
      status: 'pending_confirmation',
      createdBy: userAId,
      createdAt: new Date('2026-12-12T09:00:00.000Z'),
    });

    // 3 disputed debts in Shop A (openDisputesPreview must cap at 2, newest first)
    await Debt.create({
      transactionId: 'SK-P1-DSP1',
      shopId: shopAId,
      customerId: c1._id,
      amount: 111,
      description: 'Oldest dispute',
      dueDate: new Date('2026-12-12T00:00:00.000Z'),
      status: 'disputed',
      createdBy: userAId,
      createdAt: new Date('2026-12-13T09:00:00.000Z'),
    });
    await Debt.create({
      transactionId: 'SK-P1-DSP2',
      shopId: shopAId,
      customerId: c2._id,
      amount: 222.2,
      description: 'Second dispute',
      dueDate: new Date('2026-12-14T00:00:00.000Z'),
      status: 'disputed',
      createdBy: userAId,
      createdAt: new Date('2026-12-16T09:00:00.000Z'),
    });
    await Debt.create({
      transactionId: 'SK-P1-DSP3',
      shopId: shopAId,
      customerId: c3._id,
      amount: 333.3,
      description: 'Newest dispute',
      dueDate: new Date('2026-12-16T00:00:00.000Z'),
      status: 'disputed',
      createdBy: userAId,
      createdAt: new Date('2026-12-19T09:00:00.000Z'),
    });

    // Shop B disputed debt (must NEVER leak into Shop A)
    await Debt.create({
      transactionId: 'SK-P1-B-DSP1',
      shopId: shopBId,
      customerId: cB._id,
      amount: 9999,
      description: 'Shop B dispute',
      dueDate: new Date('2026-12-10T00:00:00.000Z'),
      status: 'disputed',
      createdBy: userBId,
      createdAt: new Date('2026-12-20T05:00:00.000Z'),
    });

    // Payment 1 on dOver1: ₹400.25 in Dec 2026, partially reversed by ₹100.10 -> effective ₹300.15
    const pPartialRev = await Payment.create({
      paymentId: 'PAY-P1-001',
      shopId: shopAId,
      debtId: dOver1._id,
      customerId: c1._id,
      amount: 400.25,
      paidAt: new Date('2026-12-18T10:00:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'upi',
      status: 'completed',
      recordedBy: userAId,
      createdAt: new Date('2026-12-18T10:00:00.000Z'),
    });
    await PaymentReversal.create({
      reversalId: 'REV-P1-001',
      paymentId: pPartialRev._id,
      debtId: dOver1._id,
      customerId: c1._id,
      shopId: shopAId,
      amount: 100.1,
      reason: 'UPI partial adjustment',
      idempotencyKey: 'p1-rev-key-001',
      effectiveAt: new Date('2026-12-18T12:00:00.000Z'),
      effectiveAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: new Date('2026-12-18T12:00:00.000Z'),
    });

    // Payment 2 on dFuture: ₹200.00 in Dec 2026, FULLY reversed -> effective ₹0, excluded from currentMonthPaymentsCount
    const pFullRev = await Payment.create({
      paymentId: 'PAY-P1-002',
      shopId: shopAId,
      debtId: dFuture._id,
      customerId: c2._id,
      amount: 200,
      paidAt: new Date('2026-12-19T14:00:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'cash',
      status: 'completed',
      recordedBy: userAId,
      createdAt: new Date('2026-12-19T14:00:00.000Z'),
    });
    await PaymentReversal.create({
      reversalId: 'REV-P1-002',
      paymentId: pFullRev._id,
      debtId: dFuture._id,
      customerId: c2._id,
      shopId: shopAId,
      amount: 200,
      reason: 'Duplicate cash entry',
      idempotencyKey: 'p1-rev-key-002',
      effectiveAt: new Date('2026-12-19T15:00:00.000Z'),
      effectiveAtSource: 'recorded_now',
      recordedBy: userAId,
      createdAt: new Date('2026-12-19T15:00:00.000Z'),
    });

    // Payment 3 on dOver1: ₹50.00 in Nov 2026 (prior month — counts in totalCollected, NOT currentMonth)
    await Payment.create({
      paymentId: 'PAY-P1-003',
      shopId: shopAId,
      debtId: dOver1._id,
      customerId: c1._id,
      amount: 50,
      paidAt: new Date('2026-11-29T10:00:00.000Z'),
      paidAtSource: 'user_reported',
      paymentMethod: 'bank_transfer',
      status: 'completed',
      recordedBy: userAId,
      createdAt: new Date('2026-12-02T10:00:00.000Z'), // entered in Dec, paid in Nov!
    });

    // Synthetic cross-shop rogue payment pointing to Shop A's debt (must be ignored by Shop A)
    await Payment.create({
      paymentId: 'PAY-P1-ROGUE',
      shopId: shopBId,
      debtId: dOver1._id,
      customerId: c1._id,
      amount: 500,
      paidAt: new Date('2026-12-19T10:00:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'cash',
      status: 'completed',
      recordedBy: userBId,
      createdAt: new Date('2026-12-19T10:00:00.000Z'),
    });

    const dashA = await getShopDashboardSummary({ shopId: shopAId, asOf });

    // dOver1 outstanding = 1000.50 - (300.15 + 50.00) = 650.35
    // dOver2 outstanding = 300.00
    // dFuture outstanding = 500.25 (pFullRev fully reversed -> 0 effective)
    // Total confirmed outstanding = 650.35 + 300.00 + 500.25 = 1450.60
    assert.equal(dashA.metrics.totalOutstandingBalance, 1450.6);
    assert.equal(dashA.metrics.totalCollectedPayments, 350.15);
    assert.equal(dashA.metrics.totalReversedPayments, 300.1);
    assert.equal(dashA.metrics.confirmedOutstandingCustomersCount, 2); // c1 and c2 only (c3 settled)
    assert.equal(dashA.metrics.pendingConfirmationsCount, 2);
    assert.equal(dashA.metrics.pendingConfirmationsAmount, 400); // 150.10 + 249.90
    assert.equal(dashA.metrics.overdueDebtsCount, 2);
    assert.equal(dashA.metrics.overdueAmount, 950.35); // 650.35 + 300.00 (actual outstanding, not 1300.50)
    assert.equal(dashA.metrics.overdueCustomersCount, 1); // c1 only (distinct!)
    assert.equal(dashA.metrics.disputedDebtsCount, 3);
    assert.equal(dashA.metrics.currentMonthCollectedAmount, 300.15); // excludes Nov user_reported + fully reversed
    assert.equal(dashA.metrics.currentMonthPaymentsCount, 1); // pPartialRev only
    assert.equal(dashA.metrics.confirmedDebtsCount, 3);
    assert.equal(dashA.metrics.settledDebtsCount, 1);

    // openDisputesPreview capped at 2, newest first, no phone/email, no Shop B data
    assert.equal(dashA.openDisputesPreview.length, 2);
    assert.equal(dashA.openDisputesPreview[0].transactionId, 'SK-P1-DSP3');
    assert.equal(dashA.openDisputesPreview[0].customerName, 'Suresh Settled');
    assert.equal(dashA.openDisputesPreview[0].originalAmount, 333.3);
    assert.equal(dashA.openDisputesPreview[1].transactionId, 'SK-P1-DSP2');
    assert.equal(dashA.openDisputesPreview[1].customerName, 'Meena Traders');
    assert.equal(dashA.openDisputesPreview[1].originalAmount, 222.2);
    assert.equal('phone' in dashA.openDisputesPreview[0], false);
    assert.equal('email' in dashA.openDisputesPreview[0], false);

    // recentDebts includes description and daysOverdue
    assert.equal(dashA.recentDebts.length, 5);
    for (const d of dashA.recentDebts) {
      assert.equal(typeof d.description, 'string');
      assert.equal(typeof d.daysOverdue, 'number');
    }
    const dsp3Row = dashA.recentDebts.find((d) => d.transactionId === 'SK-P1-DSP3');
    assert.equal(dsp3Row.description, 'Newest dispute');
    assert.equal(dsp3Row.daysOverdue, 0);

    // Check daysOverdue directly via recentActivity or earlier debt query
    const over1InActivity = dashA.recentDebts.find((d) => d.transactionId === 'SK-P1-OVR1');
    assert.equal(over1InActivity, undefined); // older than top 5

    // Verify recentPayments status and isFullyReversed
    assert.equal(dashA.recentPayments.length, 3);
    const fullRevPay = dashA.recentPayments.find((p) => p.paymentId === 'PAY-P1-002');
    const partRevPay = dashA.recentPayments.find((p) => p.paymentId === 'PAY-P1-001');
    const priorPay = dashA.recentPayments.find((p) => p.paymentId === 'PAY-P1-003');
    assert.equal(fullRevPay.status, 'completed');
    assert.equal(fullRevPay.isFullyReversed, true);
    assert.equal(fullRevPay.effectiveAmount, 0);
    assert.equal(partRevPay.status, 'completed');
    assert.equal(partRevPay.isFullyReversed, false);
    assert.equal(partRevPay.effectiveAmount, 300.15);
    assert.equal(priorPay.status, 'completed');
    assert.equal(priorPay.isFullyReversed, false);

    // recentActivity is chronologically sorted newest-first across debts & payments (not buried by 5+ debts)
    assert.equal(dashA.recentActivity.length, 8);
    assert.equal(dashA.recentActivity[0].type, 'payment');
    assert.equal(dashA.recentActivity[0].paymentId, 'PAY-P1-002');
    assert.equal(dashA.recentActivity[1].type, 'debt');
    assert.equal(dashA.recentActivity[1].transactionId, 'SK-P1-DSP3');
    assert.equal(dashA.recentActivity[2].type, 'payment');
    assert.equal(dashA.recentActivity[2].paymentId, 'PAY-P1-001');
    for (let i = 1; i < dashA.recentActivity.length; i += 1) {
      const prevMs = new Date(dashA.recentActivity[i - 1].timestamp).getTime();
      const currMs = new Date(dashA.recentActivity[i].timestamp).getTime();
      assert.ok(prevMs >= currMs, 'recentActivity must be sorted descending');
    }

    // Shop B dashboard must ONLY see its own disputed debt and ignore rogue payment
    const dashB = await getShopDashboardSummary({ shopId: shopBId, asOf });
    assert.equal(dashB.metrics.disputedDebtsCount, 1);
    assert.equal(dashB.metrics.totalOutstandingBalance, 0);
    assert.equal(dashB.metrics.totalCollectedPayments, 0);
    assert.equal(dashB.metrics.currentMonthCollectedAmount, 0);
    assert.equal(dashB.metrics.currentMonthPaymentsCount, 0);
    assert.equal(dashB.openDisputesPreview.length, 1);
    assert.equal(dashB.openDisputesPreview[0].transactionId, 'SK-P1-B-DSP1');
    assert.equal(dashB.recentPayments.length, 0);

    // HTTP endpoint returns all existing & new keys cleanly
    const httpRes = await request('GET', '/api/shops/me/dashboard');
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.data.metrics.disputedDebtsCount, 3);
    assert.equal(httpRes.data.metrics.pendingConfirmationsAmount, 400);
    assert.equal(httpRes.data.metrics.confirmedOutstandingCustomersCount, 2);
    assert.equal(httpRes.data.openDisputesPreview.length, 2);
    assert.ok(Array.isArray(httpRes.data.recentActivity));
  });

  it('respects shop timezone boundaries for currentMonthCollectedAmount, currentMonthPaymentsCount, and daysOverdue', async () => {
    const customer = await Customer.create({
      name: 'Boundary Customer',
      phone: '9123411188',
      shopId: shopTzId,
      isActive: true,
    });

    const debt = await Debt.create({
      transactionId: 'SK-P1-TZ1',
      shopId: shopTzId,
      customerId: customer._id,
      amount: 1000,
      description: 'Monthly boundary debt',
      dueDate: new Date('2026-11-30T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt: new Date('2026-11-20T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userTzId,
      createdAt: new Date('2026-11-20T09:00:00.000Z'),
    });

    // Payment just before IST Dec 1 midnight: 2026-11-30T23:59:59.999+05:30
    await Payment.create({
      paymentId: 'PAY-P1-TZ-NOV',
      shopId: shopTzId,
      debtId: debt._id,
      customerId: customer._id,
      amount: 100,
      paidAt: new Date('2026-11-30T18:29:59.999Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'upi',
      status: 'completed',
      recordedBy: userTzId,
      createdAt: new Date('2026-11-30T18:29:59.999Z'),
    });

    // Payment exactly at IST Dec 1 midnight: 2026-12-01T00:00:00.000+05:30
    await Payment.create({
      paymentId: 'PAY-P1-TZ-DEC-IST',
      shopId: shopTzId,
      debtId: debt._id,
      customerId: customer._id,
      amount: 250.5,
      paidAt: new Date('2026-11-30T18:30:00.000Z'),
      paidAtSource: 'recorded_now',
      paymentMethod: 'cash',
      status: 'completed',
      recordedBy: userTzId,
      createdAt: new Date('2026-11-30T18:30:00.000Z'),
    });

    // Evaluate at 2026-12-03T10:00:00.000Z
    const evalInstant = new Date('2026-12-03T10:00:00.000Z');

    // In Asia/Kolkata: Dec started at 2026-11-30T18:30:00.000Z -> only ₹250.50 (1 payment) in Dec; 3 days overdue
    await Shop.findByIdAndUpdate(shopTzId, { $set: { timezone: 'Asia/Kolkata' } });
    const istDash = await getShopDashboardSummary({ shopId: shopTzId, asOf: evalInstant });
    assert.equal(istDash.metrics.currentMonthCollectedAmount, 250.5);
    assert.equal(istDash.metrics.currentMonthPaymentsCount, 1);
    assert.equal(istDash.metrics.overdueAmount, 649.5); // 1000 - 350.50
    assert.equal(istDash.recentDebts[0].daysOverdue, 3);
    assert.equal(istDash.recentDebts[0].description, 'Monthly boundary debt');

    // In UTC: Dec started at 2026-12-01T00:00:00.000Z -> BOTH payments occurred in Nov UTC!
    await Shop.findByIdAndUpdate(shopTzId, { $set: { timezone: 'UTC' } });
    const utcDash = await getShopDashboardSummary({ shopId: shopTzId, asOf: evalInstant });
    assert.equal(utcDash.metrics.currentMonthCollectedAmount, 0);
    assert.equal(utcDash.metrics.currentMonthPaymentsCount, 0);
    assert.equal(utcDash.metrics.totalCollectedPayments, 350.5);
    assert.equal(utcDash.recentDebts[0].daysOverdue, 3);

    // Check exact midnight transition for daysOverdue in America/New_York (EST UTC-5)
    // Due 2026-11-30 -> overdue begins at 2026-12-01T05:00:00.000Z
    await Shop.findByIdAndUpdate(shopTzId, { $set: { timezone: 'America/New_York' } });
    const nyBefore = await getShopDashboardSummary({
      shopId: shopTzId,
      asOf: new Date('2026-12-01T04:59:59.999Z'),
    });
    const nyAt = await getShopDashboardSummary({
      shopId: shopTzId,
      asOf: new Date('2026-12-01T05:00:00.000Z'),
    });
    assert.equal(nyBefore.metrics.overdueDebtsCount, 0);
    assert.equal(nyBefore.metrics.overdueAmount, 0);
    assert.equal(nyBefore.metrics.overdueCustomersCount, 0);
    assert.equal(nyBefore.recentDebts[0].daysOverdue, 0);

    assert.equal(nyAt.metrics.overdueDebtsCount, 1);
    assert.equal(nyAt.metrics.overdueAmount, 649.5);
    assert.equal(nyAt.metrics.overdueCustomersCount, 1);
    assert.equal(nyAt.recentDebts[0].daysOverdue, 1);
  });
});
