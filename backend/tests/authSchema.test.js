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
import Customer from '../src/models/Customer.js';

const USER_A_EMAIL = 'schema.a@smartkhata-schema-test.local';
const USER_B_EMAIL = 'schema.b@smartkhata-schema-test.local';
const USER_C_EMAIL = 'schema.c@smartkhata-schema-test.local';
const TEST_EMAILS = [USER_A_EMAIL, USER_B_EMAIL, USER_C_EMAIL];

const TEST_GOOGLE_SUB = 'google-sub-schema-test-1234567890';
const TEST_GOOGLE_EMAIL = 'Linked.Owner@Example.COM';

const cleanupTestData = async () => {
  const users = await User.find({ email: { $in: TEST_EMAILS } });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 2: User Auth Schema Preparation', () => {
  let server;
  let baseUrl;
  let userAId;
  let shopAId;
  let tokenA;
  let userBId;
  let shopBId;
  let tokenB;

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
    await User.init();
    await Shop.init();
    await Customer.init();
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

  it('creates partial unique indexes on googleSub and recoveryEmail', async () => {
    const indexes = await User.collection.indexes();

    const googleSubIdx = indexes.find(
      (idx) => idx.key?.googleSub === 1 && idx.unique === true
    );
    assert.ok(googleSubIdx, 'Expected unique index on googleSub');
    assert.deepEqual(googleSubIdx.partialFilterExpression, {
      googleSub: { $type: 'string' },
    });

    const recoveryEmailIdx = indexes.find(
      (idx) => idx.key?.recoveryEmail === 1 && idx.unique === true
    );
    assert.ok(recoveryEmailIdx, 'Expected unique index on recoveryEmail');
    assert.deepEqual(recoveryEmailIdx.partialFilterExpression, {
      recoveryEmail: { $type: 'string' },
    });
  });

  it('allows multiple users without optional Phase 2 fields and preserves defaults', async () => {
    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'Schema Owner A',
        email: USER_A_EMAIL,
        phone: '9876620001',
        password: 'StrongPassword123',
        shopName: 'Schema Shop A',
        shopPhone: '9876620002',
        address: '10 Schema Road, Bengaluru',
      },
    });
    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Schema Owner B',
        email: USER_B_EMAIL,
        phone: '9876620011',
        password: 'StrongPassword123',
        shopName: 'Schema Shop B',
        shopPhone: '9876620012',
        address: '20 Schema Road, Bengaluru',
      },
    });

    assert.equal(regA.status, 201);
    assert.equal(regB.status, 201);

    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;
    tokenA = regA.token;
    userBId = regB.data.user.id;
    shopBId = regB.data.shop.id;
    tokenB = regB.token;

    const dbUserA = await User.findById(userAId);
    assert.equal(dbUserA.googleSub, undefined);
    assert.equal(dbUserA.googleEmail, undefined);
    assert.equal(dbUserA.recoveryEmail, undefined);
    assert.equal(dbUserA.emailVerified, false);
    assert.equal(dbUserA.recoveryEmailVerified, false);
    assert.equal(dbUserA.tokenVersion, 0);
  });

  it('normalizes googleEmail and recoveryEmail and validates email format', async () => {
    const userA = await User.findById(userAId);
    userA.googleSub = TEST_GOOGLE_SUB;
    userA.googleEmail = `  ${TEST_GOOGLE_EMAIL}  `;
    userA.recoveryEmail = `  ${USER_B_EMAIL.toUpperCase()}  `;
    await userA.save();

    const reloaded = await User.findById(userAId);
    assert.equal(reloaded.googleSub, TEST_GOOGLE_SUB);
    assert.equal(reloaded.googleEmail, TEST_GOOGLE_EMAIL.toLowerCase());
    assert.equal(reloaded.recoveryEmail, USER_B_EMAIL);

    // Invalid recoveryEmail rejected by Mongoose validation
    await assert.rejects(
      () =>
        User.updateOne(
          { _id: userAId },
          { $set: { recoveryEmail: 'not-an-email' } },
          { runValidators: true }
        ),
      /valid recovery email/i
    );
  });

  it('allows recoveryEmail to match another user primary email', async () => {
    // User A already has recoveryEmail === USER_B_EMAIL (User B's primary email)
    const userA = await User.findById(userAId);
    const userB = await User.findById(userBId);
    assert.equal(userA.recoveryEmail, userB.email);
  });

  it('rejects duplicate googleSub values', async () => {
    await assert.rejects(
      () =>
        User.updateOne(
          { _id: userBId },
          { $set: { googleSub: TEST_GOOGLE_SUB } }
        ),
      (err) => err.code === 11000
    );
  });

  it('rejects duplicate recoveryEmail values', async () => {
    await assert.rejects(
      () =>
        User.updateOne(
          { _id: userBId },
          { $set: { recoveryEmail: USER_B_EMAIL } }
        ),
      (err) => err.code === 11000
    );
  });

  it('keeps existing login, tokenVersion revocation, and shop isolation working', async () => {
    const loginA = await request('POST', '/api/auth/login', {
      body: { email: USER_A_EMAIL, password: 'StrongPassword123' },
    });
    assert.equal(loginA.status, 200);
    const decoded = jwt.verify(loginA.token, process.env.JWT_SECRET);
    assert.equal(decoded.tv, 0);

    // Create a customer under Shop A and verify Shop B cannot read it
    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'Schema Customer A', phone: '9876629999' },
    });
    assert.equal(custA.status, 201);
    assert.equal(custA.data.shopId, shopAId);

    const crossRead = await request('GET', `/api/customers/${custA.data._id}`, {
      token: tokenB,
    });
    assert.equal(crossRead.status, 404);

    // Incrementing tokenVersion on User A revokes tokenA
    await User.updateOne({ _id: userAId }, { $inc: { tokenVersion: 1 } });
    const revoked = await request('GET', '/api/auth/me', { token: tokenA });
    assert.equal(revoked.status, 401);
    assert.match(revoked.data.error, /revoked/i);

    // User B remains unaffected
    const meB = await request('GET', '/api/auth/me', { token: tokenB });
    assert.equal(meB.status, 200);
    assert.equal(meB.data.shop.id, shopBId);
  });

  it('reads legacy user documents without optional fields and applies schema defaults safely', async () => {
    const now = new Date();
    const { insertedId } = await User.collection.insertOne({
      name: 'Legacy Schema Fixture',
      email: USER_C_EMAIL,
      phone: '9876620021',
      passwordHash: '$2b$12$legacyfixturehashplaceholder000000000000000000000000',
      role: 'shopkeeper',
      createdAt: now,
      updatedAt: now,
    });

    const loaded = await User.findById(insertedId, {
      name: 1,
      email: 1,
      phone: 1,
      role: 1,
      googleSub: 1,
      googleEmail: 1,
      recoveryEmail: 1,
      emailVerified: 1,
      recoveryEmailVerified: 1,
      tokenVersion: 1,
    });

    assert.ok(loaded, 'Expected legacy user document to be readable');
    assert.equal(loaded.email, USER_C_EMAIL);
    assert.equal(loaded.name, 'Legacy Schema Fixture');
    assert.equal(loaded.role, 'shopkeeper');
    assert.equal(loaded.googleSub, undefined);
    assert.equal(loaded.googleEmail, undefined);
    assert.equal(loaded.recoveryEmail, undefined);
    assert.equal(typeof loaded.emailVerified, 'boolean');
    assert.equal(loaded.emailVerified, false);
    assert.equal(typeof loaded.recoveryEmailVerified, 'boolean');
    assert.equal(loaded.recoveryEmailVerified, false);
    assert.equal(typeof loaded.tokenVersion, 'number');
    assert.equal(loaded.tokenVersion, 0);

    // Ensure non-default verified and incremented state reads back with expected types
    await User.updateOne(
      { _id: insertedId },
      {
        $set: {
          emailVerified: true,
          recoveryEmailVerified: true,
          tokenVersion: 2,
        },
      }
    );
    const updated = await User.findById(insertedId, {
      emailVerified: 1,
      recoveryEmailVerified: 1,
      tokenVersion: 1,
    });
    assert.equal(updated.emailVerified, true);
    assert.equal(updated.recoveryEmailVerified, true);
    assert.equal(updated.tokenVersion, 2);
  });
});
