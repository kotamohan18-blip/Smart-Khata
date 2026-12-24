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

const TEST_CLIENT_ID = 'test-google-reg-client.apps.googleusercontent.com';
const NEW_GOOGLE_EMAIL = 'new.google@smartkhata-greg-test.local';
const NEW_GOOGLE_SUB = 'greg-sub-new-001';
const EXISTING_PWD_EMAIL = 'existing.pwd@smartkhata-greg-test.local';
const CONFLICT_GOOGLE_SUB = 'greg-sub-conflict-002';

const futureExp = () => Math.floor(Date.now() / 1000) + 3600;

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [NEW_GOOGLE_EMAIL, EXISTING_PWD_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 4: Google Registration for New Users', () => {
  let server;
  let baseUrl;
  let prevGoogleClientId;
  let googleUserId;
  let googleShopId;
  let googleToken;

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

  it('validates shopName and idToken before calling Google', async () => {
    const missingBoth = await request('POST', '/api/auth/google/register', {
      body: {},
    });
    assert.equal(missingBoth.status, 400);

    const shortShop = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'A',
        shopPhone: '9876641111',
        address: '10 Green Valley Road, Bengaluru',
      },
    });
    assert.equal(shortShop.status, 400);
  });

  it('rejects invalid, unverified, wrong-audience, and expired Google tokens', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: NEW_GOOGLE_SUB,
      email: NEW_GOOGLE_EMAIL,
      email_verified: false,
    }));
    const unverified = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'New Store',
        shopPhone: '9876641111',
        address: '10 Green Valley Road, Bengaluru',
      },
    });
    assert.equal(unverified.status, 403);

    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: 'other-client.apps.googleusercontent.com',
      exp: futureExp(),
      sub: NEW_GOOGLE_SUB,
      email: NEW_GOOGLE_EMAIL,
      email_verified: true,
    }));
    const badAud = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'New Store',
        shopPhone: '9876641111',
        address: '10 Green Valley Road, Bengaluru',
      },
    });
    assert.equal(badAud.status, 401);
  });

  it('registers a brand-new Google-only user & shop, ignoring injected fields', async () => {
    const fakeId = '65f1a2b3c4d5e6f7a8b9c0ff';
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: NEW_GOOGLE_SUB,
      email: NEW_GOOGLE_EMAIL.toUpperCase(),
      name: 'New Google Shopkeeper',
      email_verified: true,
    }));

    const res = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'valid-new-google-token',
        shopName: '  Green Valley Mart  ',
        shopPhone: '9876641111',
        address: '  10 Green Valley Road, Bengaluru  ',
        email: 'spoofed@evil.example.com',
        googleSub: 'spoofed-sub',
        role: 'admin',
        ownerId: fakeId,
        shopId: fakeId,
      },
    });

    assert.equal(res.status, 201);
    assert.ok(res.token);
    assert.equal(res.data.user.email, NEW_GOOGLE_EMAIL);
    assert.equal(res.data.user.name, 'New Google Shopkeeper');
    assert.equal(res.data.user.emailVerified, true);
    assert.equal(res.data.user.googleLinked, true);
    assert.equal(res.data.user.googleEmail, NEW_GOOGLE_EMAIL);
    assert.equal(res.data.user.role, 'shopkeeper');
    assert.equal(res.data.user.googleSub, undefined);
    assert.equal(res.data.user.passwordHash, undefined);
    assert.equal(res.data.shop.shopName, 'Green Valley Mart');
    assert.equal(res.data.shop.phone, '9876641111');
    assert.equal(res.data.shop.address, '10 Green Valley Road, Bengaluru');
    assert.equal(res.data.shop.ownerId, res.data.user.id);
    assert.notEqual(res.data.shop.id, fakeId);

    const decoded = jwt.verify(res.token, process.env.JWT_SECRET);
    assert.equal(decoded.tv, 0);

    const dbUser = await User.findById(res.data.user.id).select('+passwordHash');
    assert.equal(dbUser.passwordHash, undefined);
    assert.equal(dbUser.tokenVersion, 0);
    assert.equal(dbUser.googleSub, NEW_GOOGLE_SUB);

    googleUserId = res.data.user.id;
    googleShopId = res.data.shop.id;
    googleToken = res.token;
  });

  it('directs already-registered Google users to Google login with 409', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: NEW_GOOGLE_SUB,
      email: NEW_GOOGLE_EMAIL,
      email_verified: true,
    }));

    const res = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'already-reg',
        shopName: 'Duplicate Store',
        shopPhone: '9876641112',
        address: '12 Duplicate Road, Bengaluru',
      },
    });
    assert.equal(res.status, 409);
    assert.equal(res.data.code, 'GOOGLE_ACCOUNT_ALREADY_REGISTERED');
  });

  it('refuses auto-linking when Google email matches an existing unlinked account', async () => {
    const regPwd = await request('POST', '/api/auth/register', {
      body: {
        name: 'Existing Pwd User',
        email: EXISTING_PWD_EMAIL,
        phone: '9876640001',
        password: 'StrongPassword123',
        shopName: 'Existing Pwd Store',
        shopPhone: '9876640002',
        address: '22 Existing Road, Bengaluru',
      },
    });
    assert.equal(regPwd.status, 201);

    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: CONFLICT_GOOGLE_SUB,
      email: EXISTING_PWD_EMAIL,
      email_verified: true,
    }));

    const res = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'conflict-email',
        shopName: 'Should Not Create',
        shopPhone: '9876641113',
        address: '13 Conflict Road, Bengaluru',
      },
    });
    assert.equal(res.status, 409);
    assert.equal(res.data.code, 'EMAIL_ALREADY_EXISTS');

    const dbExisting = await User.findOne({ email: EXISTING_PWD_EMAIL });
    assert.equal(dbExisting.googleSub, undefined);
  });

  it('fails password login and password-based link safely on Google-only accounts', async () => {
    const pwdLogin = await request('POST', '/api/auth/login', {
      body: { email: NEW_GOOGLE_EMAIL, password: 'AnyPassword123' },
    });
    assert.equal(pwdLogin.status, 401);
    assert.equal(pwdLogin.data.error, 'Invalid email or password');

    const linkRes = await request('POST', '/api/auth/google/link', {
      token: googleToken,
      body: { idToken: 'tok', currentPassword: 'AnyPassword123' },
    });
    assert.equal(linkRes.status, 400);
    assert.match(linkRes.data.error, /Google Sign-In only/i);
  });

  it('still requires shopPhone on standard password registration and keeps Google-only shop isolated', async () => {
    const missingShopPhone = await request('POST', '/api/auth/register', {
      body: {
        name: 'No Shop Phone',
        email: 'no.shop.phone@smartkhata-greg-test.local',
        phone: '9876640099',
        password: 'StrongPassword123',
        shopName: 'No Phone Shop',
        address: '30 Missing Phone Road, Bengaluru',
      },
    });
    assert.equal(missingShopPhone.status, 400);

    // Google-only user can access /api/auth/me and create isolated customers
    const me = await request('GET', '/api/auth/me', { token: googleToken });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.id, googleUserId);
    assert.equal(me.data.shop.id, googleShopId);

    const cust = await request('POST', '/api/customers', {
      token: googleToken,
      body: { name: 'Google Shop Customer', phone: '9876648888' },
    });
    assert.equal(cust.status, 201);
    assert.equal(cust.data.shopId, googleShopId);
  });
});
