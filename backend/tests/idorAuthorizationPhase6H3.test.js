import 'dotenv/config';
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
import PaymentReversal from '../src/models/PaymentReversal.js';
import DebtDisputeEvent from '../src/models/DebtDisputeEvent.js';
import ReminderJob from '../src/models/ReminderJob.js';
import { extractAuthSession } from './helpers/cookieAuth.js';

const SHOP_A_EMAIL = 'phase6h3.a@smartkhata-6h3-test.local';
const SHOP_B_EMAIL = 'phase6h3.b@smartkhata-6h3-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await ReminderJob.deleteMany({ shopId: { $in: shopIds } });
  await DebtDisputeEvent.collection.deleteMany({ shopId: { $in: shopIds } });
  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6H.3: Authorization Boundary & IDOR Security Audit', () => {
  let server;
  let baseUrl;
  let sessionA;
  let sessionB;
  let userAId;
  let shopAId;
  let shopBId;
  let custAId;
  let custBId;
  let debtBConfirmedId;
  let debtBPendingId;
  let debtBDisputedId;
  let paymentBId;

  const authedFetch = (session, path, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {
      ...(options.headers || {}),
      Cookie: session.cookieHeader,
    };
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      headers['X-CSRF-Token'] = session.csrfToken;
    }
    if (options.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    return fetch(`${baseUrl}${path}`, {
      ...options,
      method,
      headers,
      body:
        options.body !== undefined && typeof options.body !== 'string'
          ? JSON.stringify(options.body)
          : options.body,
    });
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

    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H3 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506831',
        password: 'StrongPassword6H3!',
        shopName: '6H3 Store A',
        shopPhone: '9876506831',
        address: '10 Auth Boundary Rd',
      }),
    });
    const dataA = await regA.json();
    assert.equal(regA.status, 201);
    sessionA = extractAuthSession(regA, dataA);
    userAId = dataA.user.id;
    shopAId = dataA.shop.id;

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H3 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506832',
        password: 'StrongPassword6H3!',
        shopName: '6H3 Store B',
        shopPhone: '9876506832',
        address: '20 Isolated Store Rd',
      }),
    });
    const dataB = await regB.json();
    assert.equal(regB.status, 201);
    sessionB = extractAuthSession(regB, dataB);
    shopBId = dataB.shop.id;

    const custARes = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: { name: '6H3 Customer A', phone: '9123406831' },
    });
    assert.equal(custARes.status, 201);
    custAId = (await custARes.json())._id;

    const custBRes = await authedFetch(sessionB, '/api/customers', {
      method: 'POST',
      body: { name: '6H3 Customer B', phone: '9123406832' },
    });
    assert.equal(custBRes.status, 201);
    custBId = (await custBRes.json())._id;

    const futureDue = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const debtBConfirmed = await Debt.create({
      transactionId: `SK-6H3-CONF-${Date.now()}`,
      shopId: shopBId,
      customerId: custBId,
      amount: 1000,
      description: '6H3 Confirmed Debt B',
      dueDate: futureDue,
      status: 'confirmed',
      confirmedAt: new Date(),
      confirmationMethod: 'otp_sms',
      createdBy: dataB.user.id,
      statusHistory: [
        buildStatusTransition({
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: new Date(Date.now() - 60_000),
          changedBy: dataB.user.id,
          method: 'api_create',
        }),
        buildStatusTransition({
          fromStatus: 'pending_confirmation',
          toStatus: 'confirmed',
          changedAt: new Date(),
          changedBy: null,
          method: 'otp_sms',
        }),
      ],
    });
    debtBConfirmedId = String(debtBConfirmed._id);

    const debtBPending = await Debt.create({
      transactionId: `SK-6H3-PEND-${Date.now()}`,
      shopId: shopBId,
      customerId: custBId,
      amount: 500,
      description: '6H3 Pending Debt B',
      dueDate: futureDue,
      status: 'pending_confirmation',
      createdBy: dataB.user.id,
    });
    debtBPendingId = String(debtBPending._id);

    const debtBDisputed = await Debt.create({
      transactionId: `SK-6H3-DISP-${Date.now()}`,
      shopId: shopBId,
      customerId: custBId,
      amount: 750,
      description: '6H3 Disputed Debt B',
      dueDate: futureDue,
      status: 'disputed',
      createdBy: dataB.user.id,
    });
    debtBDisputedId = String(debtBDisputed._id);

    await DebtDisputeEvent.create({
      eventId: `DSP-6H3-${Date.now()}`,
      debtId: debtBDisputed._id,
      shopId: shopBId,
      customerId: custBId,
      transactionId: debtBDisputed.transactionId,
      eventType: 'customer_dispute',
      previousStatus: 'confirmed',
      newStatus: 'disputed',
      reason: 'Wrong amount claimed',
      actorType: 'customer',
      actorId: null,
    });

    const payBRes = await authedFetch(sessionB, '/api/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': '6h3-seed-pay-b-1' },
      body: {
        debtId: debtBConfirmedId,
        amount: 300,
        paymentMethod: 'cash',
      },
    });
    assert.equal(payBRes.status, 201);
    paymentBId = (await payBRes.json()).payment._id;

    await ReminderJob.create({
      idempotencyKey: `6h3-rem-${Date.now()}`,
      shopId: shopBId,
      debtId: debtBConfirmed._id,
      customerId: custBId,
      transactionId: debtBConfirmed.transactionId,
      periodKey: '2026-12-24',
      channel: 'sms',
      scheduledFor: new Date(),
      status: 'sent',
      sentAt: new Date(),
      messagePreview: '6H3 Shop B secret reminder',
    });
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('blocks Shop A from reading, updating, or deleting Shop B customer', async () => {
    const readRes = await authedFetch(sessionA, `/api/customers/${custBId}`);
    assert.equal(readRes.status, 404);

    const ledgerRes = await authedFetch(
      sessionA,
      `/api/customers/${custBId}/ledger`
    );
    assert.equal(ledgerRes.status, 404);

    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const mutRes = await authedFetch(sessionA, `/api/customers/${custBId}`, {
        method,
        body: method === 'DELETE' ? undefined : { name: 'Hijacked' },
      });
      assert.equal(mutRes.status, 404);
    }

    const intact = await Customer.findById(custBId).lean();
    assert.equal(intact.name, '6H3 Customer B');
  });

  it('blocks Shop A from reading or mutating Shop B debts', async () => {
    for (const path of [
      `/api/debts/${debtBConfirmedId}`,
      `/api/debts/${debtBConfirmedId}/receipt`,
      `/api/debts/${debtBConfirmedId}/payments`,
      `/api/debts/${debtBConfirmedId}/balance`,
      `/api/debts/${debtBConfirmedId}/repayment-advisory`,
    ]) {
      const res = await authedFetch(sessionA, path);
      assert.equal(res.status, 404, `Expected 404 for ${path}`);
    }

    const otpReq = await authedFetch(
      sessionA,
      `/api/debts/${debtBPendingId}/request-confirmation`,
      { method: 'POST' }
    );
    assert.equal(otpReq.status, 404);

    const cancelReq = await authedFetch(
      sessionA,
      `/api/debts/${debtBPendingId}/cancel`,
      { method: 'POST', body: { reason: 'Cross-shop cancel attempt' } }
    );
    assert.equal(cancelReq.status, 404);

    const intact = await Debt.findById(debtBPendingId).lean();
    assert.equal(intact.status, 'pending_confirmation');
  });

  it('blocks Shop A from creating a payment against Shop B debt or reversing Shop B payment', async () => {
    const payAttempt = await authedFetch(sessionA, '/api/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': '6h3-cross-shop-pay' },
      body: {
        debtId: debtBConfirmedId,
        amount: 100,
        paymentMethod: 'cash',
      },
    });
    assert.equal(payAttempt.status, 404);

    const readPay = await authedFetch(sessionA, `/api/payments/${paymentBId}`);
    assert.equal(readPay.status, 404);

    const readRevs = await authedFetch(
      sessionA,
      `/api/payments/${paymentBId}/reversals`
    );
    assert.equal(readRevs.status, 404);

    const revAttempt = await authedFetch(
      sessionA,
      `/api/payments/${paymentBId}/reversals`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': '6h3-cross-shop-rev' },
        body: { amount: 50, reason: 'Cross-shop reversal attempt' },
      }
    );
    assert.equal(revAttempt.status, 404);

    const revsCount = await PaymentReversal.countDocuments({
      paymentId: paymentBId,
    });
    assert.equal(revsCount, 0);
  });

  it('blocks Shop A from reading Shop B reminders or resolving Shop B disputes', async () => {
    const debtRem = await authedFetch(
      sessionA,
      `/api/debts/${debtBConfirmedId}/reminders`
    );
    assert.equal(debtRem.status, 404);

    const shopRem = await authedFetch(sessionA, '/api/reminders');
    assert.equal(shopRem.status, 200);
    const shopRemBody = await shopRem.json();
    assert.equal(
      shopRemBody.reminders.some((r) => String(r.shopId) === shopBId),
      false
    );

    const dispRead = await authedFetch(
      sessionA,
      `/api/debts/${debtBDisputedId}/disputes`
    );
    assert.equal(dispRead.status, 404);

    const dispResolve = await authedFetch(
      sessionA,
      `/api/debts/${debtBDisputedId}/resolve-dispute`,
      {
        method: 'POST',
        body: { resolution: 'confirmed', reason: 'Cross-shop resolve' },
      }
    );
    assert.equal(dispResolve.status, 404);

    const intact = await Debt.findById(debtBDisputedId).lean();
    assert.equal(intact.status, 'disputed');
  });

  it('ignores client-supplied shopId/ownerId/userId across customer, debt, and shop endpoints', async () => {
    const custRes = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: {
        name: '6H3 Injected Shop Customer',
        phone: '9123406839',
        shopId: shopBId,
      },
    });
    assert.equal(custRes.status, 201);
    const createdCust = await custRes.json();
    assert.equal(String(createdCust.shopId), shopAId);

    const debtRes = await authedFetch(sessionA, '/api/debts', {
      method: 'POST',
      body: {
        customerId: custAId,
        amount: 250,
        description: 'Injected shopId debt',
        dueDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10),
        shopId: shopBId,
        createdBy: '000000000000000000000000',
      },
    });
    assert.equal(debtRes.status, 201);
    const createdDebt = await debtRes.json();
    assert.equal(String(createdDebt.shopId), shopAId);
    assert.equal(String(createdDebt.createdBy), userAId);

    const shopPatch = await authedFetch(sessionA, '/api/shops/me', {
      method: 'PATCH',
      body: {
        shopName: '6H3 Store A Updated',
        shopPhone: '9876506831',
        address: '10 Auth Boundary Rd',
        shopId: shopBId,
        ownerId: '000000000000000000000000',
      },
    });
    assert.equal(shopPatch.status, 200);
    const shopBDoc = await Shop.findById(shopBId).lean();
    assert.equal(shopBDoc.shopName, '6H3 Store B');
  });

  it('rejects malformed MongoDB IDs with 400 and enforces nested-resource ownership chains', async () => {
    for (const path of [
      '/api/customers/bad-id',
      '/api/customers/bad-id/ledger',
      '/api/debts/bad-id',
      '/api/debts/bad-id/receipt',
      '/api/debts/bad-id/payments',
      '/api/debts/bad-id/balance',
      '/api/debts/bad-id/disputes',
      '/api/debts/bad-id/reminders',
      '/api/debts/bad-id/repayment-advisory',
      '/api/payments/bad-id',
      '/api/payments/bad-id/reversals',
    ]) {
      const res = await authedFetch(sessionA, path);
      assert.equal(res.status, 400, `Expected 400 for ${path}`);
      const body = await res.json();
      assert.equal(body.stack, undefined);
    }

    // Nested-resource mismatch 1: Payment owned by Shop A pointing to a Debt owned by Shop B
    const mismatchedPayment = await Payment.create({
      paymentId: `PAY-6H3-MISMATCH-${Date.now()}`,
      shopId: shopAId,
      debtId: debtBConfirmedId,
      customerId: custAId,
      amount: 50,
      paymentMethod: 'cash',
      status: 'completed',
      paidAt: new Date(),
      paidAtSource: 'recorded_now',
      recordedBy: userAId,
    });

    const revMismatchRes = await authedFetch(
      sessionA,
      `/api/payments/${mismatchedPayment._id}/reversals`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': '6h3-nested-mismatch-rev' },
        body: { amount: 25, reason: 'Nested debt mismatch check' },
      }
    );
    assert.equal(revMismatchRes.status, 404);
    await Payment.deleteOne({ _id: mismatchedPayment._id });

    // Nested-resource mismatch 2: Debt owned by Shop A pointing to a Customer owned by Shop B
    const mismatchedDebt = await Debt.create({
      transactionId: `SK-6H3-MISMATCH-${Date.now()}`,
      shopId: shopAId,
      customerId: custBId,
      amount: 400,
      description: 'Nested customer mismatch debt',
      dueDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
      status: 'confirmed',
      confirmedAt: new Date(),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      statusHistory: [
        buildStatusTransition({
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: new Date(Date.now() - 60_000),
          changedBy: userAId,
          method: 'api_create',
        }),
        buildStatusTransition({
          fromStatus: 'pending_confirmation',
          toStatus: 'confirmed',
          changedAt: new Date(),
          changedBy: null,
          method: 'otp_sms',
        }),
      ],
    });

    const advMismatchRes = await authedFetch(
      sessionA,
      `/api/debts/${mismatchedDebt._id}/repayment-advisory`
    );
    assert.equal(advMismatchRes.status, 409);
    const advMismatchBody = await advMismatchRes.json();
    assert.equal(advMismatchBody.reason, 'customer_relationship_unavailable');
    await Debt.deleteOne({ _id: mismatchedDebt._id });
  });
});
