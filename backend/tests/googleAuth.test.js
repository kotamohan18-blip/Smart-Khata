import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import {
  setGoogleTicketVerifier,
  resetGoogleTicketVerifier,
} from '../src/services/googleAuthService.js';

const TEST_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
const USER_A_EMAIL = 'google.a@smartkhata-google-test.local';
const USER_B_EMAIL = 'google.b@smartkhata-google-test.local';
const MOCK_GOOGLE_SUB = 'mock-google-sub-1122334455';
const MOCK_GOOGLE_SUB_OTHER = 'mock-google-sub-9988776655';

const futureExp = () => Math.floor(Date.now() / 1000) + 3600;

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [USER_A_EMAIL, USER_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 3: Google Sign-In & Secure Account Linking', () => {
  let server;
  let baseUrl;
  let prevGoogleClientId;
  let userAId;
  let shopAId;
  let tokenA;
  let userBId;
  let shopBId;
  let tokenB;
  let shopACustomerId;

  const request = async (method, path, { body, token } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) Object.assign(headers, buildCookieAuthHeaders(token));
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data, token: extractAuthSession(res, data).authToken };
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');
    prevGoogleClientId = process.env.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_ID = TEST_CLIENT_ID;

    await connectDB();
    await Promise.all([User.init(), Shop.init(), Customer.init()]);
    await cleanupTestData();

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'Google Owner A',
        email: USER_A_EMAIL,
        phone: '9876630001',
        password: 'StrongPasswordA1',
        shopName: 'Google Shop A',
        shopPhone: '9876630002',
        address: '10 Google Road, Bengaluru',
      },
    });
    assert.equal(regA.status, 201);
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;
    tokenA = regA.token;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Google Owner B',
        email: USER_B_EMAIL,
        phone: '9876630011',
        password: 'StrongPasswordB1',
        shopName: 'Google Shop B',
        shopPhone: '9876630012',
        address: '20 Google Road, Bengaluru',
      },
    });
    assert.equal(regB.status, 201);
    userBId = regB.data.user.id;
    shopBId = regB.data.shop.id;
    tokenB = regB.token;

    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'Isolated Customer A', phone: '9876639999' },
    });
    assert.equal(custA.status, 201);
    shopACustomerId = custA.data._id;
  });

  afterEach(() => {
    resetGoogleTicketVerifier();
  });

  after(async () => {
    resetGoogleTicketVerifier();
    if (prevGoogleClientId === undefined) {
      delete process.env.GOOGLE_CLIENT_ID;
    } else {
      process.env.GOOGLE_CLIENT_ID = prevGoogleClientId;
    }

    if (mongoose.connection.readyState === 1) {
      await cleanupTestData();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('rejects invalid Google ID tokens with 401', async () => {
    setGoogleTicketVerifier(async () => {
      throw new Error('Token signature invalid');
    });

    const res = await request('POST', '/api/auth/google', {
      body: { idToken: 'invalid-token' },
    });
    assert.equal(res.status, 401);
  });

  it('rejects unverified Google email with 403', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: false,
    }));

    const res = await request('POST', '/api/auth/google', {
      body: { idToken: 'unverified-email-token' },
    });
    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'GOOGLE_EMAIL_NOT_VERIFIED');
  });

  it('rejects wrong OAuth audience, invalid issuer, and expired token with 401', async () => {
    // Wrong audience
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: 'different-client-id.apps.googleusercontent.com',
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: true,
    }));
    const badAud = await request('POST', '/api/auth/google', {
      body: { idToken: 'wrong-aud' },
    });
    assert.equal(badAud.status, 401);

    // Invalid issuer
    setGoogleTicketVerifier(async () => ({
      iss: 'https://evil.example.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: true,
    }));
    const badIss = await request('POST', '/api/auth/google', {
      body: { idToken: 'wrong-iss' },
    });
    assert.equal(badIss.status, 401);

    // Expired token
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: Math.floor(Date.now() / 1000) - 60,
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: true,
    }));
    const expired = await request('POST', '/api/auth/google', {
      body: { idToken: 'expired' },
    });
    assert.equal(expired.status, 401);
  });

  it('rejects Google sign-in for unlinked account even when email matches another account', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL, // intentionally matches User B's primary email!
      email_verified: true,
    }));

    const res = await request('POST', '/api/auth/google', {
      body: { idToken: 'valid-unlinked-token' },
    });
    assert.equal(res.status, 404);
    assert.equal(res.data.code, 'GOOGLE_ACCOUNT_NOT_LINKED');

    const userB = await User.findById(userBId);
    assert.equal(userB.googleSub, undefined);
  });

  it('requires JWT and correct current password to link Google account', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: true,
    }));

    const unauth = await request('POST', '/api/auth/google/link', {
      body: { idToken: 'tok', currentPassword: 'StrongPasswordA1' },
    });
    assert.equal(unauth.status, 401);

    const wrongPwd = await request('POST', '/api/auth/google/link', {
      token: tokenA,
      body: { idToken: 'tok', currentPassword: 'WrongPassword999' },
    });
    assert.equal(wrongPwd.status, 401);
    assert.match(wrongPwd.data.error, /incorrect password/i);
  });

  it('links Google account to authenticated User A without overwriting primary email or password', async () => {
    const beforeUser = await User.findById(userAId).select('+passwordHash');

    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL.toUpperCase(),
      email_verified: true,
    }));

    const res = await request('POST', '/api/auth/google/link', {
      token: tokenA,
      body: {
        idToken: 'valid-link-token',
        currentPassword: 'StrongPasswordA1',
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.data.user.googleLinked, true);
    assert.equal(res.data.user.googleEmail, USER_B_EMAIL);
    assert.equal(res.data.user.email, USER_A_EMAIL);
    assert.equal(res.data.user.googleSub, undefined); // never exposed
    assert.equal(res.data.user.passwordHash, undefined);

    const afterUser = await User.findById(userAId).select('+passwordHash');
    assert.equal(afterUser.email, USER_A_EMAIL);
    assert.equal(afterUser.passwordHash, beforeUser.passwordHash);
    assert.equal(afterUser.googleSub, MOCK_GOOGLE_SUB);
  });

  it('rejects duplicate Google subject linking on same user and on another account', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: true,
    }));

    // Same user trying to link same Google sub again
    const sameUser = await request('POST', '/api/auth/google/link', {
      token: tokenA,
      body: {
        idToken: 'dup-same',
        currentPassword: 'StrongPasswordA1',
      },
    });
    assert.equal(sameUser.status, 409);

    // Different user (User B) trying to link the same Google sub
    const otherUser = await request('POST', '/api/auth/google/link', {
      token: tokenB,
      body: {
        idToken: 'dup-other',
        currentPassword: 'StrongPasswordB1',
      },
    });
    assert.equal(otherUser.status, 409);
    assert.match(otherUser.data.error, /another Smart Khata account/i);

    // User A also cannot overwrite with a different Google sub
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB_OTHER,
      email: 'other@example.com',
      email_verified: true,
    }));
    const diffSub = await request('POST', '/api/auth/google/link', {
      token: tokenA,
      body: {
        idToken: 'diff-sub',
        currentPassword: 'StrongPasswordA1',
      },
    });
    assert.equal(diffSub.status, 409);
  });

  it('signs in linked User A via Google, returns normal JWT with tv, preserves shop isolation and password login', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: MOCK_GOOGLE_SUB,
      email: USER_B_EMAIL,
      email_verified: true,
    }));

    const gLogin = await request('POST', '/api/auth/google', {
      body: { idToken: 'valid-linked-login' },
    });
    assert.equal(gLogin.status, 200);
    assert.equal(gLogin.data.user.id, userAId);
    assert.equal(gLogin.data.user.email, USER_A_EMAIL);
    assert.equal(gLogin.data.shop.id, shopAId);

    const decoded = jwt.verify(gLogin.token, process.env.JWT_SECRET);
    assert.equal(decoded.tv, 0);

    // Can access Shop A's customer with Google-issued JWT
    const ownCustomer = await request(
      'GET',
      `/api/customers/${shopACustomerId}`,
      { token: gLogin.token }
    );
    assert.equal(ownCustomer.status, 200);

    // Shop B still cannot access Shop A's customer
    const crossRead = await request(
      'GET',
      `/api/customers/${shopACustomerId}`,
      { token: tokenB }
    );
    assert.equal(crossRead.status, 404);

    // Normal password login for User A and User B still works
    const pwdLoginA = await request('POST', '/api/auth/login', {
      body: { email: USER_A_EMAIL, password: 'StrongPasswordA1' },
    });
    const pwdLoginB = await request('POST', '/api/auth/login', {
      body: { email: USER_B_EMAIL, password: 'StrongPasswordB1' },
    });
    assert.equal(pwdLoginA.status, 200);
    assert.equal(pwdLoginB.status, 200);
    assert.equal(pwdLoginB.data.shop.id, shopBId);

    // Incrementing tokenVersion revokes Google-issued JWT too
    await User.updateOne({ _id: userAId }, { $inc: { tokenVersion: 1 } });
    const revoked = await request('GET', '/api/auth/me', {
      token: gLogin.token,
    });
    assert.equal(revoked.status, 401);
  });
});
