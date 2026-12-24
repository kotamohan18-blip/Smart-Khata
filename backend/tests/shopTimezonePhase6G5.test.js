import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt from '../src/models/Debt.js';
import { getShopDashboardSummary } from '../src/services/ledgerService.js';

const SHOP_EMAIL = 'phase6g5.tz@smartkhata-6g5-test.local';

const cleanupTestData = async () => {
  const users = await User.find({ email: SHOP_EMAIL });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6G.5: Shop Timezone and Date Consistency', () => {
  let server;
  let baseUrl;
  let token;
  let userId;
  let shopId;
  let customerId;

  const request = async (method, urlPath, { body } = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...buildCookieAuthHeaders(token),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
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
        name: '6G5 Owner',
        email: SHOP_EMAIL,
        phone: '9876506501',
        password: 'StrongPassword6G5!',
        shopName: '6G5 Timezone Store',
        shopPhone: '9876506501',
        address: '10 Timezone Way',
      }),
    });
    const regData = await reg.json();
    assert.equal(reg.status, 201);
    token = extractAuthSession(reg, regData).authToken;
    userId = new mongoose.Types.ObjectId(regData.user.id);
    shopId = new mongoose.Types.ObjectId(regData.shop.id);

    const cust = await Customer.create({
      name: '6G5 Customer',
      phone: '9123406501',
      shopId,
    });
    customerId = cust._id;
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('validates and updates Shop.timezone via PATCH /api/shops/me and preserves it when omitted', async () => {
    // Reject invalid and whitespace-padded timezone
    for (const badTz of ['', '   ', 'Mars/Olympus', ' Asia/Kolkata ']) {
      const badRes = await request('PATCH', '/api/shops/me', {
        body: {
          shopName: '6G5 Timezone Store',
          shopPhone: '9876506501',
          address: '10 Timezone Way',
          timezone: badTz,
        },
      });
      assert.equal(badRes.status, 400);
    }

    // Update to America/New_York
    const nyRes = await request('PATCH', '/api/shops/me', {
      body: {
        shopName: '6G5 Timezone Store',
        shopPhone: '9876506501',
        address: '10 Timezone Way',
        timezone: 'America/New_York',
      },
    });
    assert.equal(nyRes.status, 200);
    assert.equal(nyRes.data.shop.timezone, 'America/New_York');

    // Omitting timezone in subsequent PATCH preserves America/New_York
    const omitRes = await request('PATCH', '/api/shops/me', {
      body: {
        shopName: '6G5 Timezone Store Updated',
        shopPhone: '9876506501',
        address: '10 Timezone Way',
      },
    });
    assert.equal(omitRes.status, 200);
    assert.equal(omitRes.data.shop.timezone, 'America/New_York');
  });

  it('computes overdue status accurately across Asia/Kolkata, UTC, America/New_York DST, and legacy shops without stored timezone', async () => {
    // Create a confirmed debt with canonical UTC-midnight dueDate 2026-03-08 (US DST spring-forward day)
    await Debt.create({
      transactionId: 'SK-6G5-DST-001',
      shopId,
      customerId,
      amount: 500,
      description: 'DST boundary test debt',
      dueDate: new Date('2026-03-08T00:00:00.000Z'),
      status: 'confirmed',
      confirmedAt: new Date('2026-03-01T10:00:00.000Z'),
      confirmationMethod: 'otp_sms',
      createdBy: userId,
    });

    // At 2026-03-09T03:59:59.999Z:
    // - In America/New_York (EDT UTC-4 after 2am spring-forward): 2026-03-08 23:59:59.999 -> NOT overdue
    // - In UTC: 2026-03-09 03:59:59 -> OVERDUE
    // - In Asia/Kolkata (UTC+5:30): 2026-03-09 09:29:59 -> OVERDUE
    const beforeEdtMidnight = new Date('2026-03-09T03:59:59.999Z');
    const afterEdtMidnight = new Date('2026-03-09T04:00:00.000Z');

    await Shop.findByIdAndUpdate(shopId, { $set: { timezone: 'America/New_York' } });
    const nyBefore = await getShopDashboardSummary({ shopId, asOf: beforeEdtMidnight });
    const nyAfter = await getShopDashboardSummary({ shopId, asOf: afterEdtMidnight });
    assert.equal(nyBefore.metrics.overdueDebtsCount, 0);
    assert.equal(nyAfter.metrics.overdueDebtsCount, 1);

    await Shop.findByIdAndUpdate(shopId, { $set: { timezone: 'UTC' } });
    const utcAt = await getShopDashboardSummary({ shopId, asOf: beforeEdtMidnight });
    assert.equal(utcAt.metrics.overdueDebtsCount, 1);

    // Legacy shop with missing timezone field defaults safely to Asia/Kolkata
    await Shop.collection.updateOne({ _id: shopId }, { $unset: { timezone: '' } });
    const istAt1829Z = await getShopDashboardSummary({
      shopId,
      asOf: new Date('2026-03-08T18:29:59.999Z'), // 2026-03-08 23:59:59.999 IST
    });
    const istAt1830Z = await getShopDashboardSummary({
      shopId,
      asOf: new Date('2026-03-08T18:30:00.000Z'), // 2026-03-09 00:00:00.000 IST
    });
    assert.equal(istAt1829Z.shopTimezone, 'Asia/Kolkata');
    assert.equal(istAt1829Z.metrics.overdueDebtsCount, 0);
    assert.equal(istAt1830Z.metrics.overdueDebtsCount, 1);
  });
});
