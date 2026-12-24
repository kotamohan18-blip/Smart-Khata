import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';

const SHOP_A_EMAIL = 'debt.shop.a@smartkhata-debt-test.local';
const SHOP_B_EMAIL = 'debt.shop.b@smartkhata-debt-test.local';

const formatDateOnlyUtc = (offsetDays) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
};

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Smart Khata Debt Management API', () => {
  let server;
  let baseUrl;
  let userAId;
  let shopAId;
  let tokenA;
  let customerAId;
  let userBId;
  let shopBId;
  let tokenB;
  let customerBId;
  let debtAId;
  let debtBId;

  const futureDate = formatDateOnlyUtc(7);
  const pastDate = formatDateOnlyUtc(-1);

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

    await Promise.all([User.init(), Shop.init(), Customer.init(), Debt.init()]);
    await cleanupTestData();

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Register Shopkeeper A & Shopkeeper B
    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'Debt Shopkeeper A',
        email: SHOP_A_EMAIL,
        phone: '9876511001',
        password: 'StrongPassword123',
        shopName: 'A Kirana Store',
        shopPhone: '9876511002',
        address: '10 Debt Road, Bengaluru',
      },
    });
    assert.equal(regA.status, 201);
    userAId = regA.data.user.id;
    shopAId = regA.data.shop.id;
    tokenA = regA.token;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Debt Shopkeeper B',
        email: SHOP_B_EMAIL,
        phone: '9876512001',
        password: 'StrongPassword123',
        shopName: 'B General Store',
        shopPhone: '9876512002',
        address: '20 Debt Road, Bengaluru',
      },
    });
    assert.equal(regB.status, 201);
    userBId = regB.data.user.id;
    shopBId = regB.data.shop.id;
    tokenB = regB.token;

    // Create one customer in each shop
    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'Customer A', phone: '9876522001' },
    });
    assert.equal(custA.status, 201);
    customerAId = custA.data._id;

    const custB = await request('POST', '/api/customers', {
      token: tokenB,
      body: { name: 'Customer B', phone: '9876522002' },
    });
    assert.equal(custB.status, 201);
    customerBId = custB.data._id;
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

  it('has a unique index on transactionId', async () => {
    const indexes = await Debt.collection.indexes();
    const txIndex = indexes.find(
      (idx) => idx.key?.transactionId === 1 && idx.unique === true
    );
    assert.ok(txIndex, 'Expected unique index on transactionId');
  });

  it('creates a debt successfully with server-generated transactionId and pending_confirmation status', async () => {
    const res = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount: 1250.5,
        description: 'Monthly grocery credit',
        dueDate: futureDate,
      },
    });

    assert.equal(res.status, 201);
    assert.match(res.data.transactionId, /^SK-\d{8}-[A-F0-9]{10}$/);
    assert.equal(res.data.shopId, shopAId);
    assert.equal(res.data.customerId, customerAId);
    assert.equal(res.data.createdBy, userAId);
    assert.equal(res.data.amount, 1250.5);
    assert.equal(res.data.description, 'Monthly grocery credit');
    assert.equal(res.data.status, 'pending_confirmation');
    assert.ok(res.data.createdAt);
    assert.ok(res.data.updatedAt);

    debtAId = res.data._id;
  });

  it('ignores client-injected shopId, createdBy, transactionId, and confirmed status', async () => {
    const res = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount: 500,
        description: 'Attempted injection test',
        dueDate: futureDate,
        shopId: shopBId,
        createdBy: userBId,
        transactionId: 'FAKE-CLIENT-TX-001',
        status: 'confirmed',
      },
    });

    assert.equal(res.status, 201);
    assert.equal(res.data.shopId, shopAId);
    assert.equal(res.data.createdBy, userAId);
    assert.equal(res.data.status, 'pending_confirmation');
    assert.notEqual(res.data.transactionId, 'FAKE-CLIENT-TX-001');
  });

  it('rejects missing required fields with 400', async () => {
    const res = await request('POST', '/api/debts', {
      token: tokenA,
      body: {},
    });

    assert.equal(res.status, 400);
    assert.equal(res.data.error, 'Validation failed');
    assert.ok(Array.isArray(res.data.details));
    assert.ok(res.data.details.length >= 4);
  });

  it('rejects zero and negative amounts with 400', async () => {
    const zeroRes = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount: 0,
        description: 'Zero amount test',
        dueDate: futureDate,
      },
    });
    const negRes = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount: -200,
        description: 'Negative amount test',
        dueDate: futureDate,
      },
    });

    assert.equal(zeroRes.status, 400);
    assert.equal(negRes.status, 400);
  });

  it('rejects invalid dates and past due dates with 400', async () => {
    const pastRes = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount: 100,
        description: 'Past due date test',
        dueDate: pastDate,
      },
    });
    const badDateRes = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount: 100,
        description: 'Invalid date test',
        dueDate: '2026-02-30',
      },
    });

    assert.equal(pastRes.status, 400);
    assert.equal(badDateRes.status, 400);
  });

  it('rejects invalid customer IDs with 400', async () => {
    const res = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: 'not-a-valid-objectid',
        amount: 300,
        description: 'Invalid customer ID test',
        dueDate: futureDate,
      },
    });

    assert.equal(res.status, 400);
  });

  it('rejects creating a debt for a customer belonging to another shop with 404', async () => {
    const res = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerBId,
        amount: 450,
        description: 'Cross-shop customer attempt',
        dueDate: futureDate,
      },
    });

    assert.equal(res.status, 404);
    assert.equal(res.data.error, 'Customer not found');
  });

  it('rejects unauthenticated requests on all debt routes with 401', async () => {
    const postRes = await request('POST', '/api/debts', {
      body: {
        customerId: customerAId,
        amount: 250,
        description: 'Unauth debt',
        dueDate: futureDate,
      },
    });
    const listRes = await request('GET', '/api/debts');
    const getRes = await request('GET', `/api/debts/${debtAId}`);

    assert.equal(postRes.status, 401);
    assert.equal(listRes.status, 401);
    assert.equal(getRes.status, 401);
  });

  it('isolates debt listing and retrieval between Shop A and Shop B', async () => {
    // Create a debt for Shop B
    const createB = await request('POST', '/api/debts', {
      token: tokenB,
      body: {
        customerId: customerBId,
        amount: 800,
        description: 'Shop B rice bag credit',
        dueDate: futureDate,
      },
    });
    assert.equal(createB.status, 201);
    debtBId = createB.data._id;

    // Shop A lists debts -> contains only Shop A debts
    const listA = await request('GET', '/api/debts', { token: tokenA });
    assert.equal(listA.status, 200);
    assert.equal(listA.data.count, 2);
    assert.ok(listA.data.debts.every((d) => d.shopId === shopAId));
    assert.ok(!listA.data.debts.some((d) => d._id === debtBId));

    // Shop A retrieves its own debt -> 200
    const getOwn = await request('GET', `/api/debts/${debtAId}`, {
      token: tokenA,
    });
    assert.equal(getOwn.status, 200);
    assert.equal(getOwn.data._id, debtAId);

    // Shop A tries to retrieve Shop B's debt -> 404
    const crossRead = await request('GET', `/api/debts/${debtBId}`, {
      token: tokenA,
    });
    assert.equal(crossRead.status, 404);
    assert.equal(crossRead.data.error, 'Debt not found');

    // Invalid debt ID -> 400
    const badDebtId = await request('GET', '/api/debts/bad-id', {
      token: tokenA,
    });
    assert.equal(badDebtId.status, 400);
  });
});
