import 'dotenv/config';
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import {
  getAllowedCorsOrigins,
  validateProductionSecurityConfig,
} from '../src/config/security.js';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';

const SHOP_A_EMAIL = 'phase6h1.a@smartkhata-6h1-test.local';
const SHOP_B_EMAIL = 'phase6h1.b@smartkhata-6h1-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6H.1: Backend Security Hardening', () => {
  let server;
  let baseUrl;
  let tokenA;
  let userAId;
  let tokenB;
  let custBId;
  let debtBId;
  let payBId;

  const savedEnv = {};

  before(async () => {
    savedEnv.CORS_ALLOWED_ORIGINS = process.env.CORS_ALLOWED_ORIGINS;
    savedEnv.NODE_ENV = process.env.NODE_ENV;
    savedEnv.JWT_SECRET = process.env.JWT_SECRET;
    savedEnv.MONGO_URI = process.env.MONGO_URI;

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
        name: '6H1 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506811',
        password: 'StrongPassword6H1!',
        shopName: '6H1 Store A',
        shopPhone: '9876506811',
        address: '10 Hardening Road',
      }),
    });
    const dataA = await regA.json();
    assert.equal(regA.status, 201);
    tokenA = extractAuthSession(regA, dataA).authToken;
    userAId = dataA.user.id;

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H1 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506812',
        password: 'StrongPassword6H1!',
        shopName: '6H1 Store B',
        shopPhone: '9876506812',
        address: '20 Isolated Road',
      }),
    });
    const dataB = await regB.json();
    assert.equal(regB.status, 201);
    tokenB = extractAuthSession(regB, dataB).authToken;

    const custB = await Customer.create({
      name: '6H1 Customer B',
      phone: '9123406812',
      shopId: dataB.shop.id,
    });
    custBId = String(custB._id);

    const debtB = await Debt.create({
      transactionId: 'SK-6H1-SHOPB',
      shopId: dataB.shop.id,
      customerId: custB._id,
      amount: 500,
      description: 'Shop B Debt',
      dueDate: new Date(Date.now() + 10 * 86400000),
      status: 'confirmed',
      confirmedAt: new Date(),
      confirmationMethod: 'otp_sms',
      createdBy: dataB.user.id,
    });
    debtBId = String(debtB._id);

    const payB = await Payment.create({
      paymentId: 'PAY-6H1-SHOPB',
      shopId: dataB.shop.id,
      debtId: debtB._id,
      customerId: custB._id,
      amount: 100,
      paymentMethod: 'cash',
      status: 'completed',
      paidAt: new Date(),
      paidAtSource: 'recorded_now',
      recordedBy: dataB.user.id,
    });
    payBId = String(payB._id);
  });

  afterEach(() => {
    process.env.CORS_ALLOWED_ORIGINS = savedEnv.CORS_ALLOWED_ORIGINS;
    process.env.NODE_ENV = savedEnv.NODE_ENV;
    process.env.JWT_SECRET = savedEnv.JWT_SECRET;
    process.env.MONGO_URI = savedEnv.MONGO_URI;
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('sets Helmet security headers and removes X-Powered-By', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(
      res.headers.get('cross-origin-opener-policy'),
      'same-origin-allow-popups'
    );
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  it('enforces explicit CORS allowlist and preflight behavior, rejecting unauthorized origins', async () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://app.smartkhata.example';

    const allowedRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://app.smartkhata.example' },
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(
      allowedRes.headers.get('access-control-allow-origin'),
      'https://app.smartkhata.example'
    );

    const preflightAllowed = await fetch(`${baseUrl}/api/payments`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://app.smartkhata.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization,Idempotency-Key',
      },
    });
    assert.equal(preflightAllowed.status, 204);
    assert.equal(
      preflightAllowed.headers.get('access-control-allow-origin'),
      'https://app.smartkhata.example'
    );

    const rejectedRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.attacker.example' },
    });
    assert.equal(rejectedRes.status, 403);
    assert.equal(rejectedRes.headers.get('access-control-allow-origin'), null);

    const preflightRejected = await fetch(`${baseUrl}/api/payments`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.attacker.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(preflightRejected.status, 403);

    assert.throws(() => {
      process.env.CORS_ALLOWED_ORIGINS = '*';
      getAllowedCorsOrigins();
    }, /Wildcard/);
  });

  it('enforces rate limiting on login, OTP confirmation, and public dispute endpoints', async () => {
    // Login limiter default is 30
    let login429 = null;
    for (let i = 0; i < 35; i += 1) {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'nobody@smartkhata-rate.local',
          password: 'WrongPassword1!',
        }),
      });
      if (r.status === 429) {
        login429 = r;
        break;
      }
    }
    assert.ok(login429, 'Expected login endpoint to return 429 under burst');
    assert.ok(login429.headers.get('retry-after'));

    // OTP confirm limiter default is 10 per IP:txId
    let otp429 = null;
    for (let i = 0; i < 12; i += 1) {
      const r = await fetch(`${baseUrl}/api/debts/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactionId: 'SK-RATE-OTP-1',
          phone: '9123456789',
          otp: '000000',
        }),
      });
      if (r.status === 429) {
        otp429 = r;
        break;
      }
    }
    assert.ok(otp429, 'Expected /api/debts/confirm to return 429 under burst');

    // Public dispute limiter default is 10 per IP:txId
    let dispute429 = null;
    for (let i = 0; i < 12; i += 1) {
      const r = await fetch(`${baseUrl}/api/debts/dispute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactionId: 'SK-RATE-DSP-1',
          phone: '9123456789',
          reason: 'Rate test',
        }),
      });
      if (r.status === 429) {
        dispute429 = r;
        break;
      }
    }
    assert.ok(dispute429, 'Expected /api/debts/dispute to return 429 under burst');
  });

  it('requires authentication on payment and reversal endpoints and rejects expired/revoked JWTs', async () => {
    for (const [method, path] of [
      ['GET', '/api/payments'],
      ['POST', '/api/payments'],
      ['GET', `/api/payments/${payBId}/reversals`],
      ['POST', `/api/payments/${payBId}/reversals`],
    ]) {
      const unauth = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({}) : undefined,
      });
      assert.equal(unauth.status, 401);
    }

    const expiredToken = jwt.sign(
      { sub: userAId, shopId: custBId, role: 'shopkeeper', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: -10 }
    );
    const expRes = await fetch(`${baseUrl}/api/payments`, {
      headers: buildCookieAuthHeaders(expiredToken),
    });
    assert.equal(expRes.status, 401);

    // Revoked tokenVersion (tv: 0 when user has tokenVersion: 1)
    await User.findByIdAndUpdate(userAId, { $inc: { tokenVersion: 1 } });
    const revokedRes = await fetch(`${baseUrl}/api/payments`, {
      headers: buildCookieAuthHeaders(tokenA),
    });
    assert.equal(revokedRes.status, 401);
    // Restore tokenVersion back to 0 for subsequent cross-shop tests
    await User.findByIdAndUpdate(userAId, { $set: { tokenVersion: 0 } });
  });

  it('enforces cross-shop 404 isolation, rejects invalid ObjectIds, rejects oversized bodies with 413, and returns safe errors', async () => {
    // Cross-shop isolation returns 404
    for (const path of [
      `/api/customers/${custBId}`,
      `/api/customers/${custBId}/ledger`,
      `/api/debts/${debtBId}`,
      `/api/debts/${debtBId}/disputes`,
      `/api/debts/${debtBId}/reminders`,
      `/api/payments/${payBId}`,
      `/api/payments/${payBId}/reversals`,
    ]) {
      const res = await fetch(`${baseUrl}${path}`, {
        headers: buildCookieAuthHeaders(tokenA),
      });
      assert.equal(res.status, 404);
    }

    // Invalid ObjectId returns 400 safely
    for (const path of [
      '/api/customers/not-a-valid-id',
      '/api/debts/not-a-valid-id',
      '/api/payments/not-a-valid-id',
    ]) {
      const res = await fetch(`${baseUrl}${path}`, {
        headers: buildCookieAuthHeaders(tokenA),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.stack, undefined);
    }

    // Oversized JSON request (> 100kb) returns 413
    const huge = 'x'.repeat(120 * 1024);
    const largeRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', password: huge }),
    });
    assert.equal(largeRes.status, 413);
    const largeBody = await largeRes.json();
    assert.equal(largeBody.error, 'Request payload is too large');
    assert.equal(largeBody.stack, undefined);

    // Malformed JSON returns safe 400 without stack trace
    const badJson = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email": ',
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = await badJson.json();
    assert.equal(badJsonBody.stack, undefined);
  });

  it('fails closed in production when required secrets or CORS origins are missing', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'short';
    assert.throws(() => validateProductionSecurityConfig(), /JWT_SECRET/);

    process.env.JWT_SECRET = 'a'.repeat(40);
    process.env.MONGO_URI = '';
    assert.throws(() => validateProductionSecurityConfig(), /MONGO_URI/);

    process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/smart_khata';
    process.env.CORS_ALLOWED_ORIGINS = '';
    delete process.env.CLIENT_URL;
    assert.throws(
      () => validateProductionSecurityConfig(),
      /CORS_ALLOWED_ORIGINS/
    );
  });
});
