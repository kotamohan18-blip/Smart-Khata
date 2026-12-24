import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Customer from '../src/models/Customer.js';
import Debt, { buildStatusTransition } from '../src/models/Debt.js';
import Payment from '../src/models/Payment.js';
import PaymentReversal from '../src/models/PaymentReversal.js';
import ReminderJob from '../src/models/ReminderJob.js';
import { extractAuthSession } from './helpers/cookieAuth.js';

const SHOP_A_EMAIL = 'phase6h4.a@smartkhata-6h4-test.local';
const SHOP_B_EMAIL = 'phase6h4.b@smartkhata-6h4-test.local';

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await ReminderJob.deleteMany({ shopId: { $in: shopIds } });
  await PaymentReversal.collection.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 6H.4: Input Validation, Mass Assignment & Data Integrity', () => {
  let server;
  let baseUrl;
  let sessionA;
  let userAId;
  let shopAId;
  let shopBId;
  let custAId;
  let confirmedDebtId;

  const authedFetch = (session, path, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {
      ...(options.headers || {}),
      Cookie: session.cookieHeader,
    };
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      headers['X-CSRF-Token'] = session.csrfToken;
    }
    if (options.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    return fetch(`${baseUrl}${path}`, {
      ...options,
      method,
      headers,
      body:
        options.body !== undefined && typeof options.body !== 'string'
          ? JSON.stringify(options.body)
          : options.body,
    });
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

    // Register User A with attempted mass assignment of role/tokenVersion/emailVerified
    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H4 Owner A',
        email: SHOP_A_EMAIL,
        phone: '9876506841',
        password: 'StrongPassword6H4!',
        shopName: '6H4 Store A',
        shopPhone: '9876506841',
        address: '10 Validation Way',
        role: 'admin',
        tokenVersion: 99,
        emailVerified: true,
        recoveryEmailVerified: true,
        ownerId: '000000000000000000000001',
        shopId: '000000000000000000000002',
      }),
    });
    const dataA = await regA.json();
    assert.equal(regA.status, 201);
    sessionA = extractAuthSession(regA, dataA);
    userAId = dataA.user.id;
    shopAId = dataA.shop.id;

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '6H4 Owner B',
        email: SHOP_B_EMAIL,
        phone: '9876506842',
        password: 'StrongPassword6H4!',
        shopName: '6H4 Store B',
        shopPhone: '9876506842',
        address: '20 Target Way',
      }),
    });
    const dataB = await regB.json();
    assert.equal(regB.status, 201);
    shopBId = dataB.shop.id;

    const custRes = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: {
        name: '6H4 Customer A',
        phone: '9123406841',
        shopId: shopBId,
      },
    });
    assert.equal(custRes.status, 201);
    const cust = await custRes.json();
    assert.equal(String(cust.shopId), shopAId);
    custAId = cust._id;

    const debt = await Debt.create({
      transactionId: `SK-6H4-CONF-${Date.now()}`,
      shopId: shopAId,
      customerId: custAId,
      amount: 1000,
      description: '6H4 Confirmed Debt',
      dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      status: 'confirmed',
      confirmedAt: new Date(),
      confirmationMethod: 'otp_sms',
      createdBy: userAId,
      statusHistory: [
        buildStatusTransition({
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: new Date(Date.now() - 60_000),
          changedBy: userAId,
          method: 'api_create',
        }),
        buildStatusTransition({
          fromStatus: 'pending_confirmation',
          toStatus: 'confirmed',
          changedAt: new Date(),
          changedBy: null,
          method: 'otp_sms',
        }),
      ],
    });
    confirmedDebtId = String(debt._id);
  });

  after(async () => {
    await cleanupTestData();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('prevents mass assignment of User auth fields, Shop ownerId/shopId, and Debt status/history/txRevision', async () => {
    const userDoc = await User.findById(userAId).lean();
    assert.equal(userDoc.role, 'shopkeeper');
    assert.equal(userDoc.tokenVersion, 0);
    assert.equal(userDoc.emailVerified, false);
    assert.equal(userDoc.recoveryEmailVerified, false);

    // Attempt to create debt directly as confirmed/settled/cancelled with forged fields
    for (const forgedStatus of ['confirmed', 'settled', 'cancelled']) {
      const debtRes = await authedFetch(sessionA, '/api/debts', {
        method: 'POST',
        body: {
          customerId: custAId,
          amount: 200,
          description: `Forged ${forgedStatus}`,
          dueDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
            .toISOString()
            .slice(0, 10),
          status: forgedStatus,
          shopId: shopBId,
          createdBy: '000000000000000000000001',
          settledAt: new Date().toISOString(),
          settledRecordedAt: new Date().toISOString(),
          txRevision: 999,
          statusHistory: [{ toStatus: forgedStatus }],
        },
      });
      assert.equal(debtRes.status, 201);
      const created = await debtRes.json();
      assert.equal(created.status, 'pending_confirmation');
      assert.equal(String(created.shopId), shopAId);
      assert.equal(String(created.createdBy), userAId);
      assert.equal(created.settledAt, undefined);
      assert.equal(created.txRevision, 0);
      assert.equal(created.statusHistory.length, 1);
      assert.equal(created.statusHistory[0].toStatus, 'pending_confirmation');
    }

    // Attempt to modify debt amount via PUT/PATCH/DELETE -> 404 (routes do not exist)
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const mut = await authedFetch(sessionA, `/api/debts/${confirmedDebtId}`, {
        method,
        body: method === 'DELETE' ? undefined : { amount: 1 },
      });
      assert.equal(mut.status, 404);
    }
    const intactDebt = await Debt.findById(confirmedDebtId).lean();
    assert.equal(intactDebt.amount, 1000);
  });

  it('prevents forging payment status, paidAtSource, reversal metadata, and reminder job status', async () => {
    const payRes = await authedFetch(sessionA, '/api/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': '6h4-forged-pay-1' },
      body: {
        debtId: confirmedDebtId,
        amount: 250,
        paymentMethod: 'upi',
        status: 'reversed',
        paidAtSource: 'legacy_unknown',
        shopId: shopBId,
        recordedBy: '000000000000000000000001',
        paymentId: 'PAY-FORGED-001',
      },
    });
    assert.equal(payRes.status, 201);
    const { payment } = await payRes.json();
    assert.equal(payment.status, 'completed');
    assert.equal(payment.paidAtSource, 'recorded_now');
    assert.equal(String(payment.shopId), shopAId);
    assert.equal(String(payment.recordedBy), userAId);
    assert.notEqual(payment.paymentId, 'PAY-FORGED-001');

    const revRes = await authedFetch(
      sessionA,
      `/api/payments/${payment._id}/reversals`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': '6h4-forged-rev-1' },
        body: {
          amount: 50,
          reason: 'Legit partial reversal',
          reversalId: 'REV-FORGED-001',
          effectiveAtSource: 'legacy_unknown',
          shopId: shopBId,
          recordedBy: '000000000000000000000001',
        },
      }
    );
    assert.equal(revRes.status, 201);
    const { reversal } = await revRes.json();
    assert.equal(reversal.effectiveAtSource, 'recorded_now');
    assert.equal(String(reversal.shopId), shopAId);
    assert.equal(String(reversal.recordedBy), userAId);
    assert.notEqual(reversal.reversalId, 'REV-FORGED-001');

    // Attempt to manipulate reminder job fields via PATCH /api/shops/me -> ignored
    const shopRes = await authedFetch(sessionA, '/api/shops/me', {
      method: 'PATCH',
      body: {
        shopName: '6H4 Store A',
        shopPhone: '9876506841',
        address: '10 Validation Way',
        status: 'sent',
        attempts: 99,
      },
    });
    assert.equal(shopRes.status, 200);
    const shopBody = await shopRes.json();
    assert.equal(shopBody.shop.status, undefined);
    assert.equal(shopBody.shop.attempts, undefined);
  });

  it('rejects negative, >2 decimal, excessively large, and malformed monetary values with 400', async () => {
    const dueDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    for (const badAmount of [
      -100,
      0,
      10.123,
      0.001,
      1_000_000_001,
      1e30,
      '100',
      null,
    ]) {
      const debtRes = await authedFetch(sessionA, '/api/debts', {
        method: 'POST',
        body: {
          customerId: custAId,
          amount: badAmount,
          description: 'Bad amount test',
          dueDate,
        },
      });
      assert.equal(
        debtRes.status,
        400,
        `Expected 400 on debt amount ${String(badAmount)}`
      );

      const payRes = await authedFetch(sessionA, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': `6h4-bad-amt-${String(badAmount)}` },
        body: {
          debtId: confirmedDebtId,
          amount: badAmount,
          paymentMethod: 'cash',
        },
      });
      assert.equal(
        payRes.status,
        400,
        `Expected 400 on payment amount ${String(badAmount)}`
      );
    }
  });

  it('rejects invalid dates, timezones, phones, emails, enums, and unexpected advisory params with 400', async () => {
    // Invalid date
    const badDate = await authedFetch(sessionA, '/api/debts', {
      method: 'POST',
      body: {
        customerId: custAId,
        amount: 100,
        description: 'Invalid date',
        dueDate: '2026-02-30',
      },
    });
    assert.equal(badDate.status, 400);

    // Invalid timezone
    const badTz = await authedFetch(sessionA, '/api/shops/me', {
      method: 'PATCH',
      body: {
        shopName: '6H4 Store A',
        shopPhone: '9876506841',
        address: '10 Validation Way',
        timezone: 'Mars/Olympus',
      },
    });
    assert.equal(badTz.status, 400);

    // Invalid phone & email on customer
    const badCust = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: { name: 'Bad Cust', phone: '12345', email: 'not-an-email' },
    });
    assert.equal(badCust.status, 400);

    // Invalid paymentMethod enum
    const badEnum = await authedFetch(sessionA, '/api/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': '6h4-bad-enum' },
      body: {
        debtId: confirmedDebtId,
        amount: 50,
        paymentMethod: 'crypto',
      },
    });
    assert.equal(badEnum.status, 400);

    // Unexpected query param on advisory
    const badAdv = await authedFetch(
      sessionA,
      `/api/debts/${confirmedDebtId}/repayment-advisory?shopId=${shopBId}`
    );
    assert.equal(badAdv.status, 400);
  });

  it('rejects prototype pollution, MongoDB $ operators, wrong types, empty objects, and deep nesting with 400', async () => {
    // Prototype pollution (__proto__ via raw JSON string)
    const protoRes = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: '{"name":"Proto","phone":"9123406849","__proto__":{"polluted":true}}',
    });
    assert.equal(protoRes.status, 400);

    // Constructor key
    const ctorRes = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: {
        name: 'Ctor',
        phone: '9123406849',
        constructor: { prototype: { polluted: true } },
      },
    });
    assert.equal(ctorRes.status, 400);

    // MongoDB $-operator injection in body and query
    const nosqlBody = await authedFetch(sessionA, '/api/auth/login', {
      method: 'POST',
      body: { email: { $ne: null }, password: { $gt: '' } },
    });
    assert.equal(nosqlBody.status, 400);

    const nosqlQuery = await authedFetch(
      sessionA,
      '/api/customers?$where=1==1'
    );
    assert.equal(nosqlQuery.status, 400);

    // Wrong data types (numeric name/phone)
    const wrongTypeCust = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: { name: 12345, phone: 9123406849 },
    });
    assert.equal(wrongTypeCust.status, 400);

    // Empty object & null body
    const emptyCust = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: {},
    });
    assert.equal(emptyCust.status, 400);

    // Deeply nested object (> 10 levels)
    let deep = { leaf: 'x' };
    for (let i = 0; i < 15; i += 1) {
      deep = { nested: deep };
    }
    const deepRes = await authedFetch(sessionA, '/api/customers', {
      method: 'POST',
      body: { name: 'Deep', phone: '9123406849', extra: deep },
    });
    assert.equal(deepRes.status, 400);
  });
});
