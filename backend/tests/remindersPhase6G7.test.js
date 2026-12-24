import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after, afterEach } from 'node:test';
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
import ReminderJob from '../src/models/ReminderJob.js';
import FinancialOperationLock from '../src/models/FinancialOperationLock.js';
import {
  ReminderDeliveryError,
  resetReminderDeliveryForTest,
  setReminderDeliveryForTest,
} from '../src/services/reminderDeliveryService.js';
import {
  claimNextReminderJob,
  computeReminderSchedule,
  evaluateDebtReminderEligibility,
  processClaimedReminderJob,
  runReminderWorkerBatch,
  scheduleDueReminders,
} from '../src/services/reminderService.js';

const SHOP_A_EMAIL = 'phase6g7.a@smartkhata-6g7-test.local';
const SHOP_B_EMAIL = 'phase6g7.b@smartkhata-6g7-test.local';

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
  await ReminderJob.deleteMany({ shopId: { $in: shopIds } });
  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6G.7: Automated Payment Reminders', () => {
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
        name: '6G7 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506701',
        password: 'StrongPassword6G7!',
        shopName: '6G7 Store A',
        shopPhone: '9876506701',
        address: '10 Reminder Road',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    userAId = new mongoose.Types.ObjectId(regA.data.user.id);
    shopAId = new mongoose.Types.ObjectId(regA.data.shop.id);

    const regB = await request('POST', '/api/auth/register', {
      token: null,
      body: {
        name: '6G7 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506702',
        password: 'StrongPassword6G7!',
        shopName: '6G7 Store B',
        shopPhone: '9876506702',
        address: '20 Other Road',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
  });

  afterEach(() => {
    resetReminderDeliveryForTest();
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('evaluates eligibility across confirmed, partial, reversed, pending, disputed, cancelled, settled, and unconsented/unverified customers', async () => {
    const shop = await Shop.findById(shopAId);
    const verifiedCust = await Customer.create({
      name: 'Verified Consented',
      phone: '9123406701',
      email: 'verified6g7@example.com',
      shopId: shopAId,
      phoneVerified: true,
      emailVerified: true,
      reminderConsent: true,
    });
    const unconsentedCust = await Customer.create({
      name: 'No Consent',
      phone: '9123406702',
      email: 'noconsent6g7@example.com',
      shopId: shopAId,
      phoneVerified: true,
      emailVerified: true,
      reminderConsent: false,
    });
    const unverifiedCust = await Customer.create({
      name: 'Unverified',
      phone: '9123406703',
      shopId: shopAId,
      phoneVerified: false,
      emailVerified: false,
      reminderConsent: true,
    });

    const past = new Date(Date.now() - 5 * 86400000);
    const confirmedDebt = await Debt.create({
      transactionId: 'SK-6G7-ELIG-1',
      shopId: shopAId,
      customerId: verifiedCust._id,
      amount: 1000,
      description: 'Eligible confirmed debt',
      dueDate: makeFutureDate(10),
      status: 'confirmed',
      confirmedAt: past,
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: past,
    });

    // 1. Eligible confirmed debt
    const e1 = await evaluateDebtReminderEligibility({
      shop,
      debt: confirmedDebt,
      customer: verifiedCust,
    });
    assert.equal(e1.eligible, true);
    assert.equal(e1.balance.public.outstandingBalance, 1000);

    // 2. Partial payment uses effective balance
    const p1 = await request('POST', '/api/payments', {
      body: { debtId: String(confirmedDebt._id), amount: 400, paymentMethod: 'cash' },
    });
    assert.equal(p1.status, 201);
    const ePartial = await evaluateDebtReminderEligibility({
      shop,
      debt: confirmedDebt,
      customer: verifiedCust,
    });
    assert.equal(ePartial.eligible, true);
    assert.equal(ePartial.balance.public.outstandingBalance, 600);

    // 3. Full payment -> settled -> excluded
    const p2 = await request('POST', '/api/payments', {
      body: { debtId: String(confirmedDebt._id), amount: 600, paymentMethod: 'upi' },
    });
    assert.equal(p2.status, 201);
    const settledDebt = await Debt.findById(confirmedDebt._id);
    const eSettled = await evaluateDebtReminderEligibility({
      shop,
      debt: settledDebt,
      customer: verifiedCust,
    });
    assert.equal(eSettled.eligible, false);

    // 4. Reversed payment reopens debt and restores eligibility with exact effective balance
    const rev = await request('POST', `/api/payments/${p2.data.payment._id}/reversals`, {
      headers: { 'Idempotency-Key': `rev-6g7-${Date.now()}` },
      body: { amount: 250, reason: 'Partial reversal 6G7' },
    });
    assert.equal(rev.status, 201);
    const reopenedDebt = await Debt.findById(confirmedDebt._id);
    const eReopened = await evaluateDebtReminderEligibility({
      shop,
      debt: reopenedDebt,
      customer: verifiedCust,
    });
    assert.equal(eReopened.eligible, true);
    assert.equal(eReopened.balance.public.outstandingBalance, 250);

    // 5-8. Pending, Disputed, Cancelled excluded
    for (const status of ['pending_confirmation', 'disputed', 'cancelled']) {
      const d = await Debt.create({
        transactionId: `SK-6G7-ST-${status}`,
        shopId: shopAId,
        customerId: verifiedCust._id,
        amount: 300,
        description: `Status ${status}`,
        dueDate: makeFutureDate(5),
        status,
        createdBy: userAId,
      });
      const res = await evaluateDebtReminderEligibility({
        shop,
        debt: d,
        customer: verifiedCust,
      });
      assert.equal(res.eligible, false);
    }

    // 9. Unconsented / Unverified customer excluded
    const eNoConsent = await evaluateDebtReminderEligibility({
      shop,
      debt: reopenedDebt,
      customer: unconsentedCust,
    });
    const eUnverified = await evaluateDebtReminderEligibility({
      shop,
      debt: reopenedDebt,
      customer: unverifiedCust,
    });
    assert.equal(eNoConsent.eligible, false);
    assert.equal(eUnverified.eligible, false);
  });

  it('prevents duplicates, serializes concurrent workers, handles retries/permanent failures, crash recovery, daytime window, payment-before-delivery skip, shop disable, and cross-shop isolation', async () => {
    const cust = await Customer.create({
      name: 'Outbox Customer',
      phone: '9123406799',
      email: 'outbox6g7@example.com',
      shopId: shopAId,
      phoneVerified: true,
      emailVerified: true,
      reminderConsent: true,
    });

    const confirmedAt = new Date('2026-06-01T05:00:00.000Z'); // 10:30 IST
    const debt = await Debt.create({
      transactionId: 'SK-6G7-OUTBOX-1',
      shopId: shopAId,
      customerId: cust._id,
      amount: 800,
      description: 'Outbox test debt',
      dueDate: new Date('2026-06-20T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt,
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      createdAt: confirmedAt,
    });

    // Daytime in Asia/Kolkata: 2026-06-04T06:00:00.000Z = 11:30 IST (3 days after Jun 1)
    const daytimeNow = new Date('2026-06-04T06:00:00.000Z');
    // Nighttime in Asia/Kolkata: 2026-06-04T18:00:00.000Z = 23:30 IST
    const nighttimeNow = new Date('2026-06-04T18:00:00.000Z');

    // Duplicate prevention: scheduling twice for same period creates only 1 job
    const s1 = await scheduleDueReminders({ shopId: shopAId, asOf: daytimeNow });
    const s2 = await scheduleDueReminders({ shopId: shopAId, asOf: daytimeNow });
    assert.equal(s1.scheduledCount, 1);
    const totalJobs = await ReminderJob.countDocuments({ shopId: shopAId, debtId: debt._id });
    assert.equal(totalJobs, 1);

    // Concurrent workers cannot claim the same job
    const [claim1, claim2] = await Promise.all([
      claimNextReminderJob({ workerId: 'w1', shopId: shopAId, now: daytimeNow }),
      claimNextReminderJob({ workerId: 'w2', shopId: shopAId, now: daytimeNow }),
    ]);
    assert.equal([claim1, claim2].filter(Boolean).length, 1);
    const claimed = claim1 || claim2;

    // Crash recovery: simulate stale lockedAt -> another worker reclaims
    await ReminderJob.findByIdAndUpdate(claimed._id, {
      $set: { lockedAt: new Date(daytimeNow.getTime() - 10 * 60 * 1000) },
    });
    const reclaimed = await claimNextReminderJob({
      workerId: 'w-recover',
      shopId: shopAId,
      now: daytimeNow,
    });
    assert.ok(reclaimed);
    assert.equal(reclaimed.workerId, 'w-recover');

    // Nighttime deferral: outside daytime window defers without burning attempts
    const deferred = await processClaimedReminderJob({
      job: reclaimed,
      now: nighttimeNow,
      enforceDaytimeWindow: true,
    });
    assert.equal(deferred.status, 'pending');
    assert.ok(deferred.nextAttemptAt.getTime() > nighttimeNow.getTime());

    // Transient failure -> retry -> success
    await ReminderJob.findByIdAndUpdate(deferred._id, {
      $set: { nextAttemptAt: daytimeNow, attempts: 0 },
    });
    let callCount = 0;
    setReminderDeliveryForTest(async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new ReminderDeliveryError('Temporary SMTP timeout', {
          code: 'TRANSIENT',
          isPermanent: false,
        });
      }
      return { providerName: 'test_smtp', isSimulated: false, delivered: true };
    });

    const failBatch = await runReminderWorkerBatch({
      shopId: shopAId,
      now: daytimeNow,
      retryBaseMs: 1000,
    });
    assert.equal(failBatch[0].status, 'failed');
    assert.equal(failBatch[0].isPermanentFailure, false);

    // Retry after backoff succeeds
    const retryBatch = await runReminderWorkerBatch({
      shopId: shopAId,
      now: new Date(daytimeNow.getTime() + 5000),
      retryBaseMs: 1000,
    });
    assert.equal(retryBatch[0].status, 'sent');
    assert.equal(retryBatch[0].outstandingAmountAtSend, 800);

    // Permanent failure is never retried
    const permJob = await ReminderJob.create({
      idempotencyKey: `rem:perm:${Date.now()}`,
      shopId: shopAId,
      debtId: debt._id,
      customerId: cust._id,
      transactionId: debt.transactionId,
      periodKey: '2026-06-10',
      channel: 'email',
      status: 'pending',
      scheduledFor: daytimeNow,
      nextAttemptAt: daytimeNow,
    });
    setReminderDeliveryForTest(async () => {
      throw new ReminderDeliveryError('Invalid config', {
        code: 'EMAIL_NOT_CONFIGURED',
        isPermanent: true,
      });
    });
    const permBatch = await runReminderWorkerBatch({
      shopId: shopAId,
      now: daytimeNow,
    });
    assert.equal(permBatch[0]._id.toString(), permJob._id.toString());
    assert.equal(permBatch[0].status, 'failed');
    assert.equal(permBatch[0].isPermanentFailure, true);
    const shouldNotClaim = await claimNextReminderJob({
      shopId: shopAId,
      now: new Date(daytimeNow.getTime() + 3600_000),
    });
    assert.equal(shouldNotClaim, null);

    // Payment made after scheduling but before delivery -> skipped
    const skipJob = await ReminderJob.create({
      idempotencyKey: `rem:skip:${Date.now()}`,
      shopId: shopAId,
      debtId: debt._id,
      customerId: cust._id,
      transactionId: debt.transactionId,
      periodKey: '2026-06-14',
      channel: 'email',
      status: 'pending',
      scheduledFor: daytimeNow,
      nextAttemptAt: daytimeNow,
    });
    await request('POST', '/api/payments', {
      body: { debtId: String(debt._id), amount: 800, paymentMethod: 'cash' },
    });
    const skipBatch = await runReminderWorkerBatch({
      shopId: shopAId,
      now: daytimeNow,
    });
    assert.equal(skipBatch[0]._id.toString(), skipJob._id.toString());
    assert.equal(skipBatch[0].status, 'skipped');
    assert.equal(skipBatch[0].skipReason, 'debt_status_settled');

    // Cross-shop isolation
    const crossDebtRem = await request('GET', `/api/debts/${debt._id}/reminders`, {
      token: tokenB,
    });
    const crossListRem = await request('GET', '/api/reminders', {
      token: tokenB,
    });
    assert.equal(crossDebtRem.status, 404);
    assert.equal(crossListRem.status, 200);
    assert.equal(crossListRem.data.count, 0);

    // Disabling reminders prevents scheduling
    const disableRes = await request('PATCH', '/api/shops/me', {
      body: {
        shopName: '6G7 Store A',
        shopPhone: '9876506701',
        address: '10 Reminder Road',
        remindersEnabled: false,
      },
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.data.shop.remindersEnabled, false);
    const afterDisable = await scheduleDueReminders({
      shopId: shopAId,
      asOf: new Date('2026-06-18T06:00:00.000Z'),
    });
    assert.equal(afterDisable.scheduledCount, 0);
  });
});
