import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import EmailOtp from '../src/models/EmailOtp.js';
import { setEmailSenderForTest, resetEmailSenderForTest } from '../src/services/emailService.js';
import {
  getAllowedCorsOrigins,
  validateProductionSecurityConfig,
} from '../src/config/security.js';
import { getCookieSecurityOptions } from '../src/config/cookies.js';
import { extractAuthSession } from './helpers/cookieAuth.js';

const SHOP_A_EMAIL = 'phase6h2.a@smartkhata-6h2-test.local';
const SHOP_B_EMAIL = 'phase6h2.b@smartkhata-6h2-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await EmailOtp.deleteMany({ userId: { $in: userIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6H.2: HttpOnly Cookie Sessions & CSRF Protection', () => {
  let server;
  let baseUrl;
  let sessionA;
  let userAId;
  let shopAId;
  let sessionB;
  let debtBId;
  let payBId;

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
        name: '6H2 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506821',
        password: 'StrongPassword6H2!',
        shopName: '6H2 Store A',
        shopPhone: '9876506821',
        address: '10 Cookie Lane',
      }),
    });
    const dataA = await regA.json();
    assert.equal(regA.status, 201);
    assert.equal(dataA.token, undefined, 'JWT must not be returned in JSON');
    sessionA = extractAuthSession(regA, dataA);
    userAId = dataA.user.id;
    shopAId = dataA.shop.id;

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H2 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506822',
        password: 'StrongPassword6H2!',
        shopName: '6H2 Store B',
        shopPhone: '9876506822',
        address: '20 Isolated Lane',
      }),
    });
    const dataB = await regB.json();
    assert.equal(regB.status, 201);
    assert.equal(dataB.token, undefined);
    sessionB = extractAuthSession(regB, dataB);

    const custB = await Customer.create({
      name: '6H2 Customer B',
      phone: '9123406822',
      shopId: dataB.shop.id,
    });
    const debtB = await Debt.create({
      transactionId: 'SK-6H2-SHOPB',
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
      paymentId: 'PAY-6H2-SHOPB',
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

  after(async () => {
    resetEmailSenderForTest();
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('sets HttpOnly auth cookie on login, hides JWT from JSON, and authenticates /api/auth/me via cookie', async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: SHOP_A_EMAIL,
        password: 'StrongPassword6H2!',
      }),
    });
    const loginData = await loginRes.json();
    assert.equal(loginRes.status, 200);
    assert.equal(loginData.token, undefined, 'JWT must not be in login JSON');
    assert.ok(loginData.csrfToken);

    const rawSetCookies = loginRes.headers.getSetCookie();
    const authCookieHeader = rawSetCookies.find((c) =>
      c.startsWith('smart_khata_auth=')
    );
    assert.ok(authCookieHeader, 'smart_khata_auth cookie must be set');
    assert.match(authCookieHeader, /HttpOnly/i);
    assert.match(authCookieHeader, /SameSite=Lax/i);
    assert.match(authCookieHeader, /Path=\//i);

    const sess = extractAuthSession(loginRes, loginData);
    sessionA = sess;

    // Missing cookie -> 401
    const unauthMe = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(unauthMe.status, 401);

    // Cookie authentication -> 200
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: sess.cookieHeader },
    });
    assert.equal(meRes.status, 200);
    const meData = await meRes.json();
    assert.equal(meData.user.email, SHOP_A_EMAIL);
  });

  it('rejects expired and revoked tokenVersion cookies with 401', async () => {
    const expiredJwt = jwt.sign(
      { sub: userAId, shopId: shopAId, role: 'shopkeeper', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: -10 }
    );
    const expRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: `smart_khata_auth=${expiredJwt}` },
    });
    assert.equal(expRes.status, 401);

    // Revoke via tokenVersion bump
    await User.findByIdAndUpdate(userAId, { $inc: { tokenVersion: 1 } });
    const revRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: sessionA.cookieHeader },
    });
    assert.equal(revRes.status, 401);
    await User.findByIdAndUpdate(userAId, { $set: { tokenVersion: 0 } });
  });

  it('enforces CSRF token and Origin validation on cookie-authenticated mutations while allowing public customer endpoints', async () => {
    // Missing CSRF header -> 403
    const noCsrf = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionA.cookieHeader,
      },
      body: JSON.stringify({ name: 'CSRF Test', phone: '9123406899' }),
    });
    assert.equal(noCsrf.status, 403);

    // Invalid CSRF header -> 403
    const badCsrf = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionA.cookieHeader,
        'X-CSRF-Token': 'wrong-token',
      },
      body: JSON.stringify({ name: 'CSRF Test', phone: '9123406899' }),
    });
    assert.equal(badCsrf.status, 403);

    // Untrusted Origin -> 403
    const badOrigin = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.attacker.example',
        ...sessionA.headers,
      },
      body: JSON.stringify({ name: 'CSRF Test', phone: '9123406899' }),
    });
    assert.equal(badOrigin.status, 403);

    // Valid CSRF token + trusted Origin -> 201
    const okCust = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        ...sessionA.headers,
      },
      body: JSON.stringify({ name: 'CSRF Allowed', phone: '9123406899' }),
    });
    assert.equal(okCust.status, 201);

    // Public customer confirmation/dispute routes work without auth cookie or CSRF token
    const pubDispute = await fetch(`${baseUrl}/api/debts/dispute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transactionId: 'SK-NONEXISTENT',
        phone: '9123406899',
        reason: 'Public test',
      }),
    });
    assert.equal(pubDispute.status, 400);
  });

  it('protects payment/reversal routes with cookie+CSRF, preserves cross-shop 404, and clears cookies on logout', async () => {
    // Cross-shop isolation via cookie
    const crossDebt = await fetch(`${baseUrl}/api/debts/${debtBId}`, {
      headers: { Cookie: sessionA.cookieHeader },
    });
    const crossPay = await fetch(`${baseUrl}/api/payments/${payBId}`, {
      headers: { Cookie: sessionA.cookieHeader },
    });
    assert.equal(crossDebt.status, 404);
    assert.equal(crossPay.status, 404);

    // Payment & reversal protected against missing CSRF
    const payNoCsrf = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sessionA.cookieHeader,
      },
      body: JSON.stringify({
        debtId: debtBId,
        amount: 10,
        paymentMethod: 'cash',
      }),
    });
    assert.equal(payNoCsrf.status, 403);

    // Logout clears cookies
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: sessionA.headers,
    });
    assert.equal(logoutRes.status, 200);
    const cleared = logoutRes.headers.getSetCookie();
    assert.ok(
      cleared.some(
        (c) => c.startsWith('smart_khata_auth=;') || c.includes('Max-Age=0') || c.includes('1970')
      ),
      'Logout must clear smart_khata_auth cookie'
    );
  });

  it('invalidates old cookie sessions when password is reset', async () => {
    let capturedOtp = null;
    setEmailSenderForTest(async ({ text }) => {
      const m = text.match(/\b(\d{6})\b/);
      if (m) capturedOtp = m[1];
      return { provider: 'test', delivered: true };
    });

    // Set verified recovery email on User A
    await User.findByIdAndUpdate(userAId, {
      $set: {
        recoveryEmail: 'recovery6h2@example.com',
        recoveryEmailVerified: true,
      },
    });

    const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: SHOP_A_EMAIL }),
    });
    assert.equal(forgotRes.status, 200);
    assert.ok(capturedOtp);

    const verifyRes = await fetch(
      `${baseUrl}/api/auth/forgot-password/verify-otp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: SHOP_A_EMAIL, otp: capturedOtp }),
      }
    );
    const verifyData = await verifyRes.json();
    assert.equal(verifyRes.status, 200);

    const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resetToken: verifyData.resetToken,
        newPassword: 'NewStrongPassword6H2!',
      }),
    });
    assert.equal(resetRes.status, 200);

    // Old cookie sessionA must now be rejected with 401
    const oldMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: sessionA.cookieHeader },
    });
    assert.equal(oldMe.status, 401);
  });

  it('Phase 6H.2.1: rejects Bearer auth (no CSRF bypass), enforces Origin on all mutations, and uses canonical CORS_ALLOWED_ORIGINS', async () => {
    // 1. Bearer-authenticated mutation without CSRF token is rejected with 401 (Bearer auth removed)
    const bearerMutation = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionB.authToken}`,
      },
      body: JSON.stringify({ name: 'Bearer Blocked', phone: '9876599901' }),
    });
    assert.equal(bearerMutation.status, 401);

    // 2. Bearer-authenticated GET is also rejected with 401
    const bearerGet = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${sessionB.authToken}` },
    });
    assert.equal(bearerGet.status, 401);

    // 3. Untrusted Origin with Bearer authentication is rejected with 403
    const untrustedBearer = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionB.authToken}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ name: 'Evil Bearer', phone: '9876599902' }),
    });
    assert.equal(untrustedBearer.status, 403);

    // 4. Untrusted Origin with Cookie authentication (even with valid CSRF token) is rejected with 403
    const untrustedCookie = await fetch(`${baseUrl}/api/customers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...sessionB.headers,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ name: 'Evil Cookie', phone: '9876599903' }),
    });
    assert.equal(untrustedCookie.status, 403);

    // 5. Canonical CORS_ALLOWED_ORIGINS only: CLIENT_URL alone must not authorize origins or pass prod check
    const prevNodeEnv = process.env.NODE_ENV;
    const prevCors = process.env.CORS_ALLOWED_ORIGINS;
    const prevClientUrl = process.env.CLIENT_URL;
    const prevJwt = process.env.JWT_SECRET;
    const prevMongo = process.env.MONGO_URI;
    const prevSameSite = process.env.COOKIE_SAME_SITE;
    const prevSecure = process.env.COOKIE_SECURE;
    const prevDomain = process.env.COOKIE_DOMAIN;

    try {
      process.env.NODE_ENV = 'production';
      process.env.JWT_SECRET = 'a'.repeat(40);
      process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/smart_khata';
      process.env.CORS_ALLOWED_ORIGINS = '';
      process.env.CLIENT_URL = 'https://legacy-alias.example';

      assert.deepEqual(getAllowedCorsOrigins(), []);
      assert.throws(
        () => validateProductionSecurityConfig(),
        /CORS_ALLOWED_ORIGINS/
      );

      process.env.CORS_ALLOWED_ORIGINS = 'https://app.smartkhata.example/';
      assert.deepEqual(getAllowedCorsOrigins(), [
        'https://app.smartkhata.example',
      ]);
      assert.doesNotThrow(() => validateProductionSecurityConfig());

      // Cookie security options in production
      process.env.COOKIE_SAME_SITE = 'lax';
      process.env.COOKIE_SECURE = 'false';
      process.env.COOKIE_DOMAIN = 'smartkhata.example';
      const prodOpts = getCookieSecurityOptions();
      assert.equal(prodOpts.sameSite, 'lax');
      assert.equal(prodOpts.secure, true);
      assert.equal(prodOpts.domain, 'smartkhata.example');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
      else process.env.CORS_ALLOWED_ORIGINS = prevCors;
      if (prevClientUrl === undefined) delete process.env.CLIENT_URL;
      else process.env.CLIENT_URL = prevClientUrl;
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
      if (prevMongo === undefined) delete process.env.MONGO_URI;
      else process.env.MONGO_URI = prevMongo;
      if (prevSameSite === undefined) delete process.env.COOKIE_SAME_SITE;
      else process.env.COOKIE_SAME_SITE = prevSameSite;
      if (prevSecure === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = prevSecure;
      if (prevDomain === undefined) delete process.env.COOKIE_DOMAIN;
      else process.env.COOKIE_DOMAIN = prevDomain;
    }
  });
});
