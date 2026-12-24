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

const SHOP_A_EMAIL = 'shopkeeper.a@smartkhata-test.local';
const SHOP_B_EMAIL = 'shopkeeper.b@smartkhata-test.local';
const BAD_SHOP_EMAIL = 'bad.shop@smartkhata-test.local';
const SHARED_CUSTOMER_PHONE = '9876543210';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL, BAD_SHOP_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Smart Khata Auth & Protected Customer API', () => {
  let server;
  let baseUrl;
  let tokenA;
  let shopAId;
  let tokenB;
  let shopBId;
  let shopACustomerId;

  const request = async (method, path, { body, token } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token !== undefined) {
      Object.assign(headers, buildCookieAuthHeaders(token));
    }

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
    assert.equal(
      mongoose.connection.readyState,
      1,
      'MongoDB must be running before running tests'
    );

    await Promise.all([User.init(), Shop.init(), Customer.init()]);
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

  it('registers Shopkeeper A, creates Shop, hashes password, and ignores injected role/ownerId/shopId', async () => {
    const fakeId = '65f1a2b3c4d5e6f7a8b9c0ff';
    const res = await request('POST', '/api/auth/register', {
      body: {
        name: 'Shopkeeper A',
        email: SHOP_A_EMAIL.toUpperCase(),
        phone: '9876500001',
        password: 'StrongPassword123',
        shopName: 'Sharma Kirana Store',
        shopPhone: '9876500002',
        address: 'MG Road, Bengaluru',
        role: 'admin',
        ownerId: fakeId,
        shopId: fakeId,
      },
    });

    assert.equal(res.status, 201);
    assert.ok(res.token);
    assert.equal(res.data.user.email, SHOP_A_EMAIL);
    assert.equal(res.data.user.role, 'shopkeeper');
    assert.equal(res.data.user.passwordHash, undefined);
    assert.equal(res.data.shop.shopName, 'Sharma Kirana Store');
    assert.equal(res.data.shop.ownerId, res.data.user.id);
    assert.equal(res.data.shop.reminderIntervalDays, 3);
    assert.notEqual(res.data.shop.id, fakeId);

    const dbUser = await User.findById(res.data.user.id).select('+passwordHash');
    assert.ok(dbUser.passwordHash);
    assert.notEqual(dbUser.passwordHash, 'StrongPassword123');
    assert.ok(dbUser.passwordHash.startsWith('$2'));

    tokenA = res.token;
    shopAId = res.data.shop.id;
  });

  it('rejects duplicate email registration with 409', async () => {
    const res = await request('POST', '/api/auth/register', {
      body: {
        name: 'Duplicate Shopkeeper',
        email: SHOP_A_EMAIL,
        phone: '9876500003',
        password: 'StrongPassword123',
        shopName: 'Duplicate Store',
        shopPhone: '9876500004',
        address: '10 Market Street, Bengaluru',
      },
    });

    assert.equal(res.status, 409);
    assert.match(res.data.error, /email/i);
  });

  it('does not leave an orphaned user when shop validation fails during registration', async () => {
    const res = await request('POST', '/api/auth/register', {
      body: {
        name: 'Bad Shop User',
        email: BAD_SHOP_EMAIL,
        phone: '9876500010',
        password: 'StrongPassword123',
        shopName: 'Valid Shop Name',
        shopPhone: '12345', // invalid Indian mobile
        address: '10 Market Street, Bengaluru',
      },
    });

    assert.equal(res.status, 400);
    const orphan = await User.findOne({ email: BAD_SHOP_EMAIL });
    assert.equal(orphan, null);
  });

  it('logs in Shopkeeper A with valid credentials and never returns passwordHash', async () => {
    const res = await request('POST', '/api/auth/login', {
      body: {
        email: SHOP_A_EMAIL,
        password: 'StrongPassword123',
      },
    });

    assert.equal(res.status, 200);
    assert.ok(res.token);
    assert.equal(res.data.user.email, SHOP_A_EMAIL);
    assert.equal(res.data.user.passwordHash, undefined);
    assert.equal(res.data.shop.id, shopAId);
  });

  it('rejects incorrect password login with 401', async () => {
    const res = await request('POST', '/api/auth/login', {
      body: {
        email: SHOP_A_EMAIL,
        password: 'WrongPassword999',
      },
    });

    assert.equal(res.status, 401);
    assert.equal(res.data.error, 'Invalid email or password');
  });

  it('rejects unknown email login with generic 401', async () => {
    const res = await request('POST', '/api/auth/login', {
      body: {
        email: 'nobody@smartkhata-test.local',
        password: 'StrongPassword123',
      },
    });

    assert.equal(res.status, 401);
    assert.equal(res.data.error, 'Invalid email or password');
  });

  it('returns authenticated user and shop on GET /api/auth/me', async () => {
    const res = await request('GET', '/api/auth/me', { token: tokenA });

    assert.equal(res.status, 200);
    assert.equal(res.data.user.email, SHOP_A_EMAIL);
    assert.equal(res.data.user.passwordHash, undefined);
    assert.equal(res.data.shop.id, shopAId);
  });

  it('rejects missing token on /api/auth/me and /api/customers', async () => {
    const meRes = await request('GET', '/api/auth/me');
    const custRes = await request('GET', '/api/customers');

    assert.equal(meRes.status, 401);
    assert.equal(custRes.status, 401);
  });

  it('rejects invalid token (malformed and wrong signature)', async () => {
    const badFormat = await request('GET', '/api/auth/me', {
      token: 'not.a.valid.jwt',
    });
    const wrongSecretToken = jwt.sign(
      { sub: shopAId, shopId: shopAId, role: 'shopkeeper' },
      'wrong-secret-for-testing',
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const wrongSig = await request('GET', '/api/customers', {
      token: wrongSecretToken,
    });

    assert.equal(badFormat.status, 401);
    assert.equal(wrongSig.status, 401);
  });

  it('rejects expired token with 401', async () => {
    const expiredToken = jwt.sign(
      { sub: shopAId, shopId: shopAId, role: 'shopkeeper' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: -10 }
    );

    const res = await request('GET', '/api/auth/me', { token: expiredToken });
    assert.equal(res.status, 401);
    assert.match(res.data.error, /expired/i);
  });

  it('isolates customers across shops and ignores client-supplied shopId', async () => {
    // Register Shopkeeper B
    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Shopkeeper B',
        email: SHOP_B_EMAIL,
        phone: '9876500021',
        password: 'StrongPassword123',
        shopName: 'Verma General Store',
        shopPhone: '9876500022',
        address: '20 Main Road, Bengaluru',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
    shopBId = regB.data.shop.id;

    // Shopkeeper A creates customer while trying to inject Shop B's shopId
    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: {
        name: 'Customer One',
        phone: SHARED_CUSTOMER_PHONE,
        shopId: shopBId,
      },
    });
    assert.equal(custA.status, 201);
    assert.equal(custA.data.shopId, shopAId);
    shopACustomerId = custA.data._id;

    // Duplicate phone in Shop A is still rejected with 409
    const dupA = await request('POST', '/api/customers', {
      token: tokenA,
      body: {
        name: 'Duplicate Customer',
        phone: SHARED_CUSTOMER_PHONE,
      },
    });
    assert.equal(dupA.status, 409);

    // Same phone in Shop B is allowed (different shopId)
    const custB = await request('POST', '/api/customers', {
      token: tokenB,
      body: {
        name: 'Shop B Customer',
        phone: SHARED_CUSTOMER_PHONE,
      },
    });
    assert.equal(custB.status, 201);
    assert.equal(custB.data.shopId, shopBId);

    // Shopkeeper A list contains only Shop A's customer
    const listA = await request('GET', '/api/customers', { token: tokenA });
    assert.equal(listA.status, 200);
    assert.equal(listA.data.count, 1);
    assert.equal(listA.data.customers[0]._id, shopACustomerId);

    // Shopkeeper B cannot fetch Shop A's customer by ID
    const crossRead = await request('GET', `/api/customers/${shopACustomerId}`, {
      token: tokenB,
    });
    assert.equal(crossRead.status, 404);
  });
});
