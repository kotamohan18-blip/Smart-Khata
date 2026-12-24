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
  calculateDebtEffectiveBalance,
  calculatePaymentEffectiveBalance,
} from '../src/services/balanceService.js';

const SHOP_EMAIL = 'phase6f2.integrity@smartkhata-6f2-test.local';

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

describe('Phase 6F.2: Targeted Financial Integrity Corrections', () => {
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
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  const createConfirmedDebt = async (amount = 1000) => {
    const createdAt = new Date(Date.now() - 60_000);
    const confirmedAt = new Date(Date.now() - 30_000);
    const debt = await Debt.create({
      transactionId: `TXN-6F2-${Date.now()}-${Math.random().toString(16).slice(2, 8).toUpperCase()}`,
      shopId,
      customerId,
      amount,
      description: 'Phase 6F.2 test debt',
      dueDate: makeFutureDate(15),
      status: 'confirmed',
      confirmedAt,
      confirmationMethod: 'otp_sms',
      statusHistory: [
        {
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: createdAt,
          changedBy: userId,
          method: 'debt_created',
        },
        {
          fromStatus: 'pending_confirmation',
          toStatus: 'confirmed',
          changedAt: confirmedAt,
          changedBy: userId,
          method: 'otp_sms',
        },
      ],
      createdBy: userId,
      createdAt,
    });
    return debt;
  };

  before(async () => {
    await connectDB();
    await cleanupTestData();

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Phase 6F2 Owner',
        email: SHOP_EMAIL,
        phone: '9876543288',
        password: 'StrongPassword6F2!',
        shopName: 'Phase 6F2 Store',
        shopPhone: '9876543288',
        address: '12 Integrity Lane',
      }),
    });
    const regData = await reg.json();
    assert.equal(reg.status, 201);
    token = extractAuthSession(reg, regData).authToken;
    userId = new mongoose.Types.ObjectId(regData.user.id);
    shopId = new mongoose.Types.ObjectId(regData.shop.id);

    const cust = await Customer.create({
      name: 'Integrity Customer',
      phone: '9123456789',
      shopId,
    });
    customerId = cust._id;
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('accepts equivalent payment retries (trimmed note, canonical paidAt) and rejects conflicts on amount, debt, method, paidAt, or note', async () => {
    const debtA = await createConfirmedDebt(1000);
    const debtB = await createConfirmedDebt(1000);
    const key1 = `pay-idem-omitted-${Date.now()}`;

    // 1. Original payment omitting paidAt and with padded note
    const p1 = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': key1 },
      body: {
        debtId: String(debtA._id),
        amount: 200,
        paymentMethod: 'cash',
        note: '  First installment  ',
      },
    });
    assert.equal(p1.status, 201);

    // Equivalent retry (trimmed note, omitted paidAt)
    const p1Retry = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': key1 },
      body: {
        debtId: String(debtA._id),
        amount: 200,
        paymentMethod: 'cash',
        note: 'First installment',
      },
    });
    assert.equal(p1Retry.status, 200);
    assert.equal(p1Retry.data.idempotentReplay, true);
    assert.equal(p1Retry.data.payment._id, p1.data.payment._id);

    // Conflict: different amount, debtId, paymentMethod, note, or adding paidAt
    const conflicts = [
      { debtId: String(debtA._id), amount: 250, paymentMethod: 'cash', note: 'First installment' },
      { debtId: String(debtB._id), amount: 200, paymentMethod: 'cash', note: 'First installment' },
      { debtId: String(debtA._id), amount: 200, paymentMethod: 'upi', note: 'First installment' },
      { debtId: String(debtA._id), amount: 200, paymentMethod: 'cash', note: 'Changed note' },
      { debtId: String(debtA._id), amount: 200, paymentMethod: 'cash' }, // omitted vs non-empty note
      {
        debtId: String(debtA._id),
        amount: 200,
        paymentMethod: 'cash',
        note: 'First installment',
        paidAt: new Date(Date.now() - 1000).toISOString(),
      },
    ];
    for (const body of conflicts) {
      const res = await request('POST', '/api/payments', {
        headers: { 'Idempotency-Key': key1 },
        body,
      });
      assert.equal(res.status, 409);
    }

    // 2. Original payment with explicit user_reported paidAt and whitespace-only note
    const key2 = `pay-idem-reported-${Date.now()}`;
    const exactInstant = new Date(Date.now() - 5000);
    const istIso = new Date(exactInstant.getTime() + 330 * 60 * 1000)
      .toISOString()
      .replace('Z', '+05:30');

    const p2 = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': key2 },
      body: {
        debtId: String(debtA._id),
        amount: 100,
        paymentMethod: 'upi',
        note: '   ',
        paidAt: exactInstant.toISOString(),
      },
    });
    assert.equal(p2.status, 201);

    // Equivalent retry using +05:30 offset for same instant and omitted note
    const p2Retry = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': key2 },
      body: {
        debtId: String(debtA._id),
        amount: 100,
        paymentMethod: 'upi',
        paidAt: istIso,
      },
    });
    assert.equal(p2Retry.status, 200);
    assert.equal(p2Retry.data.idempotentReplay, true);

    // Conflict: omitting paidAt or changing paidAt by 1s
    const p2OmitPaidAt = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': key2 },
      body: {
        debtId: String(debtA._id),
        amount: 100,
        paymentMethod: 'upi',
      },
    });
    assert.equal(p2OmitPaidAt.status, 409);

    const p2DiffPaidAt = await request('POST', '/api/payments', {
      headers: { 'Idempotency-Key': key2 },
      body: {
        debtId: String(debtA._id),
        amount: 100,
        paymentMethod: 'upi',
        paidAt: new Date(exactInstant.getTime() - 1000).toISOString(),
      },
    });
    assert.equal(p2DiffPaidAt.status, 409);
  });

  it('handles concurrent duplicate payment requests without creating duplicate payments', async () => {
    const debt = await createConfirmedDebt(500);
    const key = `pay-concurrent-dup-${Date.now()}`;

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        request('POST', '/api/payments', {
          headers: { 'Idempotency-Key': key },
          body: {
            debtId: String(debt._id),
            amount: 250,
            paymentMethod: 'upi',
            note: 'Duplicate click',
          },
        })
      )
    );

    const statuses = results.map((r) => r.status).sort();
    assert.equal(statuses.filter((s) => s === 201).length, 1);
    assert.equal(statuses.filter((s) => s === 200).length, 3);

    const count = await Payment.countDocuments({ shopId, debtId: debt._id });
    assert.equal(count, 1);
  });

  it('accepts equivalent reversal retries and rejects conflicting amount, reason, or effectiveAt', async () => {
    const debt = await createConfirmedDebt(500);
    const payRes = await request('POST', '/api/payments', {
      body: {
        debtId: String(debt._id),
        amount: 300,
        paymentMethod: 'cash',
      },
    });
    assert.equal(payRes.status, 201);
    const paymentId = payRes.data.payment._id;

    const revKey = `rev-idem-${Date.now()}`;
    const r1 = await request('POST', `/api/payments/${paymentId}/reversals`, {
      headers: { 'Idempotency-Key': revKey },
      body: {
        amount: 100,
        reason: '  Cheque bounced  ',
      },
    });
    assert.equal(r1.status, 201);

    const r1Retry = await request('POST', `/api/payments/${paymentId}/reversals`, {
      headers: { 'Idempotency-Key': revKey },
      body: {
        amount: 100,
        reason: 'Cheque bounced',
      },
    });
    assert.equal(r1Retry.status, 200);
    assert.equal(r1Retry.data.idempotentReplay, true);

    const revConflicts = [
      { amount: 150, reason: 'Cheque bounced' },
      { amount: 100, reason: 'Different reason' },
      {
        amount: 100,
        reason: 'Cheque bounced',
        effectiveAt: new Date(Date.now() - 500).toISOString(),
      },
    ];
    for (const body of revConflicts) {
      const res = await request('POST', `/api/payments/${paymentId}/reversals`, {
        headers: { 'Idempotency-Key': revKey },
        body,
      });
      assert.equal(res.status, 409);
    }
  });

  it('decouples Debt txRevision from Mongoose __v and orders settlement timestamps >= payment.createdAt', async () => {
    const debt = await createConfirmedDebt(600);
    assert.equal(debt.__v, 0);
    assert.equal(debt.txRevision, 0);

    // Partial payment: txRevision increments to 1, __v stays 0
    const p1 = await request('POST', '/api/payments', {
      body: {
        debtId: String(debt._id),
        amount: 200,
        paymentMethod: 'cash',
        paidAt: new Date(Date.now() - 10_000).toISOString(),
      },
    });
    assert.equal(p1.status, 201);
    const afterPartial = await Debt.findById(debt._id);
    assert.equal(afterPartial.txRevision, 1);
    assert.equal(afterPartial.__v, 0);

    // Settlement payment with user_reported paidAt: txRevision -> 2, __v -> 1 (not 2!)
    const userReportedTime = new Date(Date.now() - 2000);
    const p2 = await request('POST', '/api/payments', {
      body: {
        debtId: String(debt._id),
        amount: 400,
        paymentMethod: 'bank_transfer',
        paidAt: userReportedTime.toISOString(),
      },
    });
    assert.equal(p2.status, 201);
    assert.equal(p2.data.balance.debtStatus, 'settled');

    const afterSettle = await Debt.findById(debt._id);
    const p2CreatedAtMs = new Date(p2.data.payment.createdAt).getTime();
    const settleEntry =
      afterSettle.statusHistory[afterSettle.statusHistory.length - 1];

    assert.equal(afterSettle.txRevision, 2);
    assert.equal(afterSettle.__v, 1);
    assert.equal(afterSettle.settledAtSource, 'user_reported');
    assert.equal(afterSettle.settledAt.getTime(), userReportedTime.getTime());
    assert.ok(
      afterSettle.settledRecordedAt.getTime() >= p2CreatedAtMs,
      'settledRecordedAt must not precede settling payment.createdAt'
    );
    assert.ok(
      settleEntry.changedAt.getTime() >= p2CreatedAtMs,
      'statusHistory settled changedAt must not precede settling payment.createdAt'
    );
  });

  it('serializes concurrent payment and reversal on the same debt accurately', async () => {
    const debt = await createConfirmedDebt(1000);
    const p1 = await request('POST', '/api/payments', {
      body: {
        debtId: String(debt._id),
        amount: 600,
        paymentMethod: 'cash',
      },
    });
    assert.equal(p1.status, 201);

    // Concurrently: pay 400 (remaining balance) and reverse 200 of p1
    const [payRes, revRes] = await Promise.all([
      request('POST', '/api/payments', {
        body: {
          debtId: String(debt._id),
          amount: 400,
          paymentMethod: 'upi',
        },
      }),
      request('POST', `/api/payments/${p1.data.payment._id}/reversals`, {
        headers: { 'Idempotency-Key': `rev-conc-${Date.now()}` },
        body: {
          amount: 200,
          reason: 'Concurrent partial reversal',
        },
      }),
    ]);

    assert.equal(payRes.status, 201);
    assert.equal(revRes.status, 201);

    // Final effective balance must reflect 600 + 400 - 200 = 800 paid, 200 outstanding, confirmed (reopened if settled first)
    const refreshedDebt = await Debt.findById(debt._id);
    const finalBal = await calculateDebtEffectiveBalance({
      shopId,
      debt: refreshedDebt,
    });
    assert.equal(finalBal.public.totalPaid, 800);
    assert.equal(finalBal.public.outstandingBalance, 200);
    assert.equal(refreshedDebt.status, 'confirmed');
    assert.equal(refreshedDebt.txRevision, 3);
  });

  it('maintains exact parity between calculatePaymentEffectiveBalance and calculateDebtEffectiveBalance', async () => {
    const debt = await createConfirmedDebt(500);
    const pRes = await request('POST', '/api/payments', {
      body: {
        debtId: String(debt._id),
        amount: 500,
        paymentMethod: 'upi',
      },
    });
    assert.equal(pRes.status, 201);
    const payment = await Payment.findById(pRes.data.payment._id);

    const tBefore = new Date(Date.now() - 100);
    const rRes = await request('POST', `/api/payments/${payment._id}/reversals`, {
      headers: { 'Idempotency-Key': `rev-parity-${Date.now()}` },
      body: {
        amount: 125.5,
        reason: 'Partial refund',
      },
    });
    assert.equal(rRes.status, 201);
    const tAfter = new Date(
      Math.max(Date.now(), new Date(rRes.data.reversal.createdAt).getTime())
    );

    // Before reversal: effective = 500, debt outstanding = 0
    const payBefore = await calculatePaymentEffectiveBalance({
      shopId,
      payment,
      asOf: tBefore,
    });
    const debtBefore = await calculateDebtEffectiveBalance({
      shopId,
      debt,
      asOf: tBefore,
    });
    assert.equal(payBefore.public.effectiveAmount, 500);
    assert.equal(debtBefore.public.outstandingBalance, 0);

    // After reversal: effective = 374.5, debt outstanding = 125.5
    const payAfter = await calculatePaymentEffectiveBalance({
      shopId,
      payment,
      asOf: tAfter,
    });
    const debtAfter = await calculateDebtEffectiveBalance({
      shopId,
      debt,
      asOf: tAfter,
    });
    assert.equal(payAfter.public.effectiveAmount, 374.5);
    assert.equal(payAfter.public.totalReversed, 125.5);
    assert.equal(debtAfter.public.totalPaid, 374.5);
    assert.equal(debtAfter.public.outstandingBalance, 125.5);
  });
});
