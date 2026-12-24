import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import {
  SALT_ROUNDS,
  assertNotProduction,
  assertTargetUserId,
  resolveRecoveryTargetFromEnv,
  validateRecoveryPassword,
  resetTargetAccountPassword,
} from '../scripts/devResetPassword.js';

const TEST_EMAIL = 'tv.test@smartkhata-tv-test.local';

const cleanupTestData = async () => {
  const user = await User.findOne({ email: TEST_EMAIL });
  if (user) {
    await Shop.deleteMany({ ownerId: user._id });
    await User.deleteOne({ _id: user._id });
  }
};

describe('Token Versioning & Recovery Script Safeguards', () => {
  let server;
  let baseUrl;
  let userId;
  let shopId;
  let tokenV0;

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
    await connectDB();
    await cleanupTestData();

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (mongoose.connection.readyState === 1) {
      await cleanupTestData();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('defaults tokenVersion to 0 and includes tv: 0 in issued JWTs', async () => {
    const reg = await request('POST', '/api/auth/register', {
      body: {
        name: 'TV Test Owner',
        email: TEST_EMAIL,
        phone: '9876610001',
        password: 'InitialPassword123',
        shopName: 'TV Test Store',
        shopPhone: '9876610002',
        address: '10 Version Road, Bengaluru',
      },
    });
    assert.equal(reg.status, 201);
    userId = reg.data.user.id;
    shopId = reg.data.shop.id;
    tokenV0 = reg.token;

    const decoded = jwt.verify(tokenV0, process.env.JWT_SECRET);
    assert.equal(decoded.tv, 0);

    const dbUser = await User.findById(userId);
    assert.equal(dbUser.tokenVersion, 0);
  });

  it('accepts legacy JWTs without a tv claim when user tokenVersion is 0', async () => {
    const legacyToken = jwt.sign(
      { sub: userId, shopId, role: 'shopkeeper' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const res = await request('GET', '/api/auth/me', { token: legacyToken });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.email, TEST_EMAIL);
  });

  it('rejects malformed or negative tv claims with 401', async () => {
    for (const badTv of ['0', -1, 1.5, null]) {
      const badToken = jwt.sign(
        { sub: userId, shopId, role: 'shopkeeper', tv: badTv },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '1h' }
      );
      const res = await request('GET', '/api/auth/me', { token: badToken });
      assert.equal(res.status, 401, `Expected 401 for tv=${JSON.stringify(badTv)}`);
    }
  });

  it('revokes old and legacy JWTs when tokenVersion is incremented and accepts new login JWT', async () => {
    const legacyToken = jwt.sign(
      { sub: userId, shopId, role: 'shopkeeper' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    await User.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });

    const oldRes = await request('GET', '/api/auth/me', { token: tokenV0 });
    assert.equal(oldRes.status, 401);
    assert.match(oldRes.data.error, /revoked/i);

    const legacyRes = await request('GET', '/api/auth/me', {
      token: legacyToken,
    });
    assert.equal(legacyRes.status, 401);
    assert.match(legacyRes.data.error, /revoked/i);

    // Fresh login produces tv: 1 and works
    const loginRes = await request('POST', '/api/auth/login', {
      body: { email: TEST_EMAIL, password: 'InitialPassword123' },
    });
    assert.equal(loginRes.status, 200);
    const decodedV1 = jwt.verify(loginRes.token, process.env.JWT_SECRET);
    assert.equal(decodedV1.tv, 1);

    const newMeRes = await request('GET', '/api/auth/me', {
      token: loginRes.token,
    });
    assert.equal(newMeRes.status, 200);
  });

  it('enforces devResetPassword safeguards (env, target user ID, password bounds, salt rounds)', async () => {
    assert.equal(SALT_ROUNDS, 12);

    assert.throws(() => assertNotProduction('production'), /production/i);
    assert.doesNotThrow(() => assertNotProduction('development'));
    assert.doesNotThrow(() => assertNotProduction(undefined));

    const allowedTargetId = '0000000000000000000000aa';
    const otherTargetId = '0000000000000000000000bb';

    // Requires explicit valid recovery target configuration from env
    assert.throws(() => resolveRecoveryTargetFromEnv({}), /DEV_RECOVERY_USER_ID/i);
    assert.throws(
      () =>
        resolveRecoveryTargetFromEnv({
          DEV_RECOVERY_USER_ID: allowedTargetId,
          DEV_RECOVERY_EMAIL: 'invalid-email',
          DEV_RECOVERY_SHOP_ID: otherTargetId,
        }),
      /DEV_RECOVERY_EMAIL/i
    );
    assert.deepEqual(
      resolveRecoveryTargetFromEnv({
        DEV_RECOVERY_USER_ID: allowedTargetId,
        DEV_RECOVERY_EMAIL: 'dev-recovery@example.com',
        DEV_RECOVERY_SHOP_ID: otherTargetId,
      }),
      {
        userId: allowedTargetId,
        expectedEmail: 'dev-recovery@example.com',
        expectedShopId: otherTargetId,
      }
    );

    // Rejects any user ID other than the configured target account
    assert.throws(
      () => assertTargetUserId(otherTargetId, allowedTargetId),
      /locked strictly/i
    );
    assert.throws(
      () => assertTargetUserId(allowedTargetId, ''),
      /24-character hex/i
    );
    assert.doesNotThrow(() =>
      assertTargetUserId(allowedTargetId, allowedTargetId)
    );

    assert.throws(() => validateRecoveryPassword('short7'), /8 characters/i);
    assert.throws(() => validateRecoveryPassword('a'.repeat(73)), /72 bytes/i);
    assert.throws(() => validateRecoveryPassword('é'.repeat(37)), /72 bytes/i);
    assert.throws(() => validateRecoveryPassword(12345678), /must be a string/i);
    assert.doesNotThrow(() => validateRecoveryPassword('ValidPass123'));

    // Calling reset helper with wrong user ID aborts before any update
    await assert.rejects(
      () =>
        resetTargetAccountPassword({
          userId,
          expectedUserId: allowedTargetId,
          expectedEmail: TEST_EMAIL,
          expectedShopId: otherTargetId,
          newPassword: 'ValidPassword123',
        }),
      /locked strictly/i
    );

    // Confirm test user's tokenVersion remained untouched at 1
    const unchanged = await User.findById(userId);
    assert.equal(unchanged.tokenVersion, 1);
  });
});
