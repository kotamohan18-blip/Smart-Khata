import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB, { shouldFailClosedWithoutTransactions } from '../src/config/db.js';
import {
  getAllowedCorsOrigins,
  resolveTrustProxy,
  validateProductionSecurityConfig,
} from '../src/config/security.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { sendPasswordResetOtp } from '../src/services/emailService.js';
import {
  claimNextReminderJob,
  scheduleDueReminders,
} from '../src/services/reminderService.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt, { buildStatusTransition } from '../src/models/Debt.js';
import ReminderJob from '../src/models/ReminderJob.js';
import { extractAuthSession } from './helpers/cookieAuth.js';

const TEST_EMAIL = 'phase6h5.ops@smartkhata-6h5-test.local';

const cleanupTestData = async () => {
  const users = await User.find({ email: TEST_EMAIL });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await ReminderJob.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6H.5: Production Operational Security & Abuse-Resistance', () => {
  let server;
  let baseUrl;
  let session;
  let shopId;
  let confirmedDebtId;

  const authedFetch = (path, options = {}) => {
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

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H5 Ops Owner',
        email: TEST_EMAIL,
        phone: '9876506851',
        password: 'StrongPassword6H5!',
        shopName: '6H5 Ops Store',
        shopPhone: '9876506851',
        address: '10 Ops Hardening Blvd',
      }),
    });
    const regData = await reg.json();
    assert.equal(reg.status, 201);
    session = extractAuthSession(reg, regData);
    shopId = regData.shop.id;

    const custRes = await authedFetch('/api/customers', {
      method: 'POST',
      body: { name: '6H5 Ops Customer', phone: '9123406851' },
    });
    const cust = await custRes.json();
    await Customer.findByIdAndUpdate(cust._id, {
      $set: { phoneVerified: true, reminderConsent: true },
    });

    const debt = await Debt.create({
      transactionId: `SK-6H5-OPS-${Date.now()}`,
      shopId,
      customerId: cust._id,
      amount: 500,
      description: '6H5 Overdue Ops Debt',
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      dueDate: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000),
      status: 'confirmed',
      confirmedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
      confirmationMethod: 'otp_sms',
      createdBy: regData.user.id,
      statusHistory: [
        buildStatusTransition({
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
          changedBy: regData.user.id,
          method: 'api_create',
        }),
        buildStatusTransition({
          fromStatus: 'pending_confirmation',
          toStatus: 'confirmed',
          changedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
          changedBy: null,
          method: 'otp_sms',
        }),
      ],
    });
    confirmedDebtId = String(debt._id);
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('fails closed in production for weak secrets, wildcard/empty CORS, invalid COOKIE_SAME_SITE, dev_console email, and missing DB transactions', async () => {
    const saved = {
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
      MONGO_URI: process.env.MONGO_URI,
      CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS,
      COOKIE_SAME_SITE: process.env.COOKIE_SAME_SITE,
      REQUIRE_DB_TRANSACTIONS: process.env.REQUIRE_DB_TRANSACTIONS,
      EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
    };

    try {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'too-short';
      assert.throws(() => validateProductionSecurityConfig(), /JWT_SECRET/);

      process.env.JWT_SECRET = 'x'.repeat(40);
      process.env.MONGO_URI = '';
      assert.throws(() => validateProductionSecurityConfig(), /MONGO_URI/);

      process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/smart_khata';
      process.env.CORS_ALLOWED_ORIGINS = '*';
      assert.throws(() => getAllowedCorsOrigins(), /Wildcard/);

      process.env.CORS_ALLOWED_ORIGINS = 'https://app.smartkhata.example';
      process.env.COOKIE_SAME_SITE = 'invalid-samesite';
      assert.throws(() => validateProductionSecurityConfig(), /COOKIE_SAME_SITE/);

      process.env.COOKIE_SAME_SITE = 'lax';
      assert.doesNotThrow(() => validateProductionSecurityConfig());

      delete process.env.REQUIRE_DB_TRANSACTIONS;
      assert.equal(shouldFailClosedWithoutTransactions(), true);

      process.env.EMAIL_PROVIDER = 'dev_console';
      await assert.rejects(
        () =>
          sendPasswordResetOtp({
            to: 'test@example.com',
            otp: '123456',
            expiresInMinutes: 5,
          }),
        (err) => err.status === 503
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('ignores spoofed X-Forwarded-For headers when TRUST_PROXY=false and enforces rate limits', async () => {
    assert.equal(resolveTrustProxy(), false);
    assert.equal(app.get('trust proxy'), false);

    // Send 10 forgot-password requests with rotating spoofed X-Forwarded-For headers;
    // the 11th must still be rate-limited (429) because socket IP is used, not X-Forwarded-For.
    let hit429 = false;
    for (let i = 1; i <= 12; i += 1) {
      const res = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `203.0.113.${i}`,
        },
        body: JSON.stringify({ email: `nonexistent-${i}@example.com` }),
      });
      if (res.status === 429) {
        hit429 = true;
        assert.ok(res.headers.get('retry-after'));
        break;
      }
      assert.equal(res.status, 200);
    }
    assert.equal(hit429, true);
  });

  it('sanitizes unhandled errors and fails safely when ML service is unavailable', async () => {
    // Error handler must never expose internal stack traces or secret strings
    let capturedStatus = null;
    let capturedBody = null;
    const mockRes = {
      status(code) {
        capturedStatus = code;
        return this;
      },
      json(body) {
        capturedBody = body;
        return this;
      },
    };
    errorHandler(
      new Error('Simulated internal failure with secret-leak-check'),
      {},
      mockRes,
      () => {}
    );
    assert.equal(capturedStatus, 500);
    assert.equal(capturedBody.error, 'Internal server error');
    assert.equal(capturedBody.stack, undefined);

    // Missing ML_SERVICE_URL fails safely with 503 and no internal secrets
    const prevMlUrl = process.env.ML_SERVICE_URL;
    const prevMlKey = process.env.ML_INTERNAL_API_KEY;
    try {
      delete process.env.ML_SERVICE_URL;
      process.env.ML_INTERNAL_API_KEY = 'super-secret-ml-key-should-never-leak';
      const advRes = await authedFetch(
        `/api/debts/${confirmedDebtId}/repayment-advisory`
      );
      assert.equal(advRes.status, 503);
      const advText = await advRes.text();
      assert.equal(advText.includes('super-secret-ml-key'), false);
      assert.equal(JSON.parse(advText).reason, 'ml_service_unavailable');
    } finally {
      if (prevMlUrl === undefined) delete process.env.ML_SERVICE_URL;
      else process.env.ML_SERVICE_URL = prevMlUrl;
      if (prevMlKey === undefined) delete process.env.ML_INTERNAL_API_KEY;
      else process.env.ML_INTERNAL_API_KEY = prevMlKey;
    }
  });

  it('prevents duplicate reminder scheduling and concurrent worker double-claiming', async () => {
    const first = await scheduleDueReminders({ shopId });
    const second = await scheduleDueReminders({ shopId });
    assert.equal(first.scheduledCount, 1);
    assert.equal(second.scheduledCount >= 0, true);
    assert.equal(await ReminderJob.countDocuments({ shopId }), 1);

    const [claim1, claim2] = await Promise.all([
      claimNextReminderJob({ shopId, workerId: 'worker-a' }),
      claimNextReminderJob({ shopId, workerId: 'worker-b' }),
    ]);
    const claimed = [claim1, claim2].filter(Boolean);
    assert.equal(claimed.length, 1);
  });
});
