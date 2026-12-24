import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import {
  setGoogleTicketVerifier,
  resetGoogleTicketVerifier,
} from '../src/services/googleAuthService.js';

const TEST_CLIENT_ID = 'test-shop-profile-client.apps.googleusercontent.com';
const PWD_EMAIL = 'shop.pwd@smartkhata-shop-test.local';
const GOOGLE_EMAIL = 'shop.google@smartkhata-shop-test.local';
const GOOGLE_SUB = 'shop-profile-google-sub-001';
const LEGACY_GOOGLE_EMAIL = 'shop.legacy@smartkhata-shop-test.local';
const LEGACY_GOOGLE_SUB = 'shop-profile-legacy-sub-002';

const futureExp = () => Math.floor(Date.now() / 1000) + 3600;

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [PWD_EMAIL, GOOGLE_EMAIL, LEGACY_GOOGLE_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Complete Shop Profile & Update API', () => {
  let server;
  let baseUrl;
  let prevClientId;
  let pwdShopId;
  let pwdToken;
  let legacyUserId;
  let legacyShopId;
  let legacyToken;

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
    prevClientId = process.env.GOOGLE_CLIENT_ID;
    process.env.GOOGLE_CLIENT_ID = TEST_CLIENT_ID;

    await connectDB();
    await Promise.all([User.init(), Shop.init()]);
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
    if (prevClientId === undefined) {
      delete process.env.GOOGLE_CLIENT_ID;
    } else {
      process.env.GOOGLE_CLIENT_ID = prevClientId;
    }

    if (mongoose.connection.readyState === 1) {
      await cleanupTestData();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('rejects missing/invalid shop phone and missing/empty/whitespace/too-long shop address on password registration', async () => {
    const base = {
      name: 'Shop Profile Owner',
      email: PWD_EMAIL,
      phone: '9876650001',
      password: 'StrongPassword123',
      shopName: 'Complete Profile Store',
    };

    const missingPhone = await request('POST', '/api/auth/register', {
      body: { ...base, address: '12 Main Market, Hyderabad' },
    });
    assert.equal(missingPhone.status, 400);

    const invalidPhone = await request('POST', '/api/auth/register', {
      body: {
        ...base,
        shopPhone: '5123456789',
        address: '12 Main Market, Hyderabad',
      },
    });
    assert.equal(invalidPhone.status, 400);

    const missingAddress = await request('POST', '/api/auth/register', {
      body: { ...base, shopPhone: '9876650002' },
    });
    assert.equal(missingAddress.status, 400);

    const whitespaceAddress = await request('POST', '/api/auth/register', {
      body: { ...base, shopPhone: '9876650002', address: '     ' },
    });
    assert.equal(whitespaceAddress.status, 400);

    const tooLongAddress = await request('POST', '/api/auth/register', {
      body: {
        ...base,
        shopPhone: '9876650002',
        address: 'A'.repeat(301),
      },
    });
    assert.equal(tooLongAddress.status, 400);
  });

  it('rejects missing/invalid shop phone and missing/empty address on Google registration', async () => {
    const missingPhone = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'Google Store',
        address: '12 Main Market, Hyderabad',
      },
    });
    assert.equal(missingPhone.status, 400);

    const invalidPhone = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'Google Store',
        shopPhone: '12345',
        address: '12 Main Market, Hyderabad',
      },
    });
    assert.equal(invalidPhone.status, 400);

    const missingAddress = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'Google Store',
        shopPhone: '9876650012',
      },
    });
    assert.equal(missingAddress.status, 400);

    const emptyAddress = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'tok',
        shopName: 'Google Store',
        shopPhone: '9876650012',
        address: '   ',
      },
    });
    assert.equal(emptyAddress.status, 400);
  });

  it('registers email/password user with complete shop details', async () => {
    const res = await request('POST', '/api/auth/register', {
      body: {
        name: 'Shop Profile Owner',
        email: PWD_EMAIL,
        phone: '9876650001',
        password: 'StrongPassword123',
        shopName: 'Complete Profile Store',
        shopPhone: '9876650002',
        address: '  12 Main Market, Hyderabad  ',
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.shop.shopName, 'Complete Profile Store');
    assert.equal(res.data.shop.phone, '9876650002');
    assert.equal(res.data.shop.address, '12 Main Market, Hyderabad');

    pwdShopId = res.data.shop.id;
    pwdToken = res.token;
  });

  it('registers Google user with complete shop details', async () => {
    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: GOOGLE_SUB,
      email: GOOGLE_EMAIL,
      name: 'Google Profile Owner',
      email_verified: true,
    }));

    const res = await request('POST', '/api/auth/google/register', {
      body: {
        idToken: 'valid-complete-google-reg',
        shopName: 'Google Complete Mart',
        shopPhone: '9876650022',
        address: '45 Station Road, Vijayawada',
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.shop.shopName, 'Google Complete Mart');
    assert.equal(res.data.shop.phone, '9876650022');
    assert.equal(res.data.shop.address, '45 Station Road, Vijayawada');
  });

  it('rejects unauthorized shop profile updates with 401', async () => {
    const res = await request('PATCH', '/api/shops/me', {
      body: {
        shopName: 'Unauthorized Update',
        shopPhone: '9876650099',
        address: '99 Unauth Road, City',
      },
    });
    assert.equal(res.status, 401);
  });

  it('allows an existing Google-only account without phone/address to complete its shop profile safely without altering identity or other shops', async () => {
    // Simulate a pre-existing Google-only user whose shop lacks phone and address
    const legacyUser = await User.create({
      name: 'Legacy Google Owner',
      email: LEGACY_GOOGLE_EMAIL,
      role: 'shopkeeper',
      googleSub: LEGACY_GOOGLE_SUB,
      googleEmail: LEGACY_GOOGLE_EMAIL,
      emailVerified: true,
      tokenVersion: 0,
    });
    const legacyShop = await Shop.create({
      ownerId: legacyUser._id,
      shopName: 'Legacy Google Shop',
    });
    legacyUserId = String(legacyUser._id);
    legacyShopId = String(legacyShop._id);

    setGoogleTicketVerifier(async () => ({
      iss: 'https://accounts.google.com',
      aud: TEST_CLIENT_ID,
      exp: futureExp(),
      sub: LEGACY_GOOGLE_SUB,
      email: LEGACY_GOOGLE_EMAIL,
      email_verified: true,
    }));
    const loginRes = await request('POST', '/api/auth/google', {
      body: { idToken: 'legacy-google-login' },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.data.shop.phone, null);
    assert.equal(loginRes.data.shop.address, null);
    legacyToken = loginRes.token;

    // Attempt to update while injecting another shop's ID/ownerId -> must be ignored!
    const updateRes = await request('PATCH', '/api/shops/me', {
      token: legacyToken,
      body: {
        shopName: 'Legacy Google Shop Updated',
        shopPhone: '9876650033',
        address: '77 Temple Street, Guntur',
        ownerId: pwdShopId,
        shopId: pwdShopId,
      },
    });

    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.data.shop.id, legacyShopId);
    assert.equal(updateRes.data.shop.ownerId, legacyUserId);
    assert.equal(updateRes.data.shop.shopName, 'Legacy Google Shop Updated');
    assert.equal(updateRes.data.shop.phone, '9876650033');
    assert.equal(updateRes.data.shop.address, '77 Temple Street, Guntur');

    // Confirm user email & googleSub untouched, and no duplicate shops created
    const userAfter = await User.findById(legacyUserId);
    assert.equal(userAfter.email, LEGACY_GOOGLE_EMAIL);
    assert.equal(userAfter.googleSub, LEGACY_GOOGLE_SUB);
    assert.equal(await Shop.countDocuments({ ownerId: legacyUserId }), 1);

    // Confirm Shop A (password user) was completely untouched (shop isolation!)
    const mePwd = await request('GET', '/api/auth/me', { token: pwdToken });
    assert.equal(mePwd.status, 200);
    assert.equal(mePwd.data.shop.id, pwdShopId);
    assert.equal(mePwd.data.shop.shopName, 'Complete Profile Store');
    assert.equal(mePwd.data.shop.phone, '9876650002');
  });
});
