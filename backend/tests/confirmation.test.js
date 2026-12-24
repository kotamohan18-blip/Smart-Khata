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
import Payment from '../src/models/Payment.js';
import DebtConfirmationOtp from '../src/models/DebtConfirmationOtp.js';
import { sendDebtConfirmationOtp } from '../src/services/smsService.js';

const SHOP_A_EMAIL = 'otp.shop.a@smartkhata-confirm-test.local';
const SHOP_B_EMAIL = 'otp.shop.b@smartkhata-confirm-test.local';
const CUSTOMER_A_PHONE = '9876561001';
const CUSTOMER_B_PHONE = '9876562001';

const formatFutureDate = (daysAhead = 7) => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + daysAhead);
  return d.toISOString().slice(0, 10);
};

const extractOtpFromLog = (line) => {
  const match = line.match(/is (\d{6})\./);
  return match ? match[1] : null;
};

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [SHOP_A_EMAIL, SHOP_B_EMAIL] },
  });
  const userIds = users.map((u) => u._id);
  const shops = await Shop.find({ ownerId: { $in: userIds } });
  const shopIds = shops.map((s) => s._id);

  await DebtConfirmationOtp.deleteMany({ shopId: { $in: shopIds } });
  await Payment.deleteMany({ shopId: { $in: shopIds } });
  await Debt.deleteMany({ shopId: { $in: shopIds } });
  await Customer.deleteMany({ shopId: { $in: shopIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Smart Khata Debt Confirmation & OTP Verification API', () => {
  let server;
  let baseUrl;
  let tokenA;
  let shopAId;
  let customerAId;
  let tokenB;
  let shopBId;
  let customerBId;
  let capturedOtp = null;
  let originalConsoleLog;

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

  const createDebtForA = async (description, amount = 1000) => {
    const res = await request('POST', '/api/debts', {
      token: tokenA,
      body: {
        customerId: customerAId,
        amount,
        description,
        dueDate: formatFutureDate(7),
      },
    });
    assert.equal(res.status, 201);
    return res.data;
  };

  const requestOtpCapture = async (debtId) => {
    capturedOtp = null;
    const res = await request(
      'POST',
      `/api/debts/${debtId}/request-confirmation`,
      { token: tokenA }
    );
    return { res, otp: capturedOtp };
  };

  before(async () => {
    assert.ok(process.env.JWT_SECRET, 'JWT_SECRET must be set in backend/.env');

    originalConsoleLog = console.log;
    console.log = (...args) => {
      const line = args.join(' ');
      if (line.startsWith('[DEV SMS]')) {
        capturedOtp = extractOtpFromLog(line);
        return;
      }
      originalConsoleLog(...args);
    };

    await connectDB();
    assert.equal(mongoose.connection.readyState, 1, 'MongoDB must be running');

    await Promise.all([
      User.init(),
      Shop.init(),
      Customer.init(),
      Debt.init(),
      Payment.init(),
      DebtConfirmationOtp.init(),
    ]);
    await cleanupTestData();

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'OTP Shopkeeper A',
        email: SHOP_A_EMAIL,
        phone: '9876551001',
        password: 'StrongPassword123',
        shopName: 'Alpha Mart',
        shopPhone: '9876551002',
        address: '10 Alpha Road, Bengaluru',
      },
    });
    assert.equal(regA.status, 201);
    tokenA = regA.token;
    shopAId = regA.data.shop.id;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'OTP Shopkeeper B',
        email: SHOP_B_EMAIL,
        phone: '9876552001',
        password: 'StrongPassword123',
        shopName: 'Beta Mart',
        shopPhone: '9876552002',
        address: '20 Beta Road, Bengaluru',
      },
    });
    assert.equal(regB.status, 201);
    tokenB = regB.token;
    shopBId = regB.data.shop.id;

    const custA = await request('POST', '/api/customers', {
      token: tokenA,
      body: { name: 'Ravi Kumar', phone: CUSTOMER_A_PHONE },
    });
    assert.equal(custA.status, 201);
    customerAId = custA.data._id;

    const custB = await request('POST', '/api/customers', {
      token: tokenB,
      body: { name: 'Anita Singh', phone: CUSTOMER_B_PHONE },
    });
    assert.equal(custB.status, 201);
    customerBId = custB.data._id;
  });

  after(async () => {
    console.log = originalConsoleLog;
    if (mongoose.connection.readyState === 1) {
      await cleanupTestData();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('generates a hashed 6-digit OTP, hides otpHash, and never returns OTP in API response', async () => {
    const debt = await createDebtForA('OTP generation test');
    const { res, otp } = await requestOtpCapture(debt._id);

    assert.equal(res.status, 200);
    assert.match(otp, /^\d{6}$/);
    assert.ok(!JSON.stringify(res.data).includes(otp));
    assert.equal(res.data.otp, undefined);

    const publicDoc = await DebtConfirmationOtp.findOne({ debtId: debt._id });
    assert.equal(publicDoc.toJSON().otpHash, undefined);

    const withHash = await DebtConfirmationOtp.findOne({
      debtId: debt._id,
    }).select('+otpHash');
    assert.ok(withHash.otpHash);
    assert.notEqual(withHash.otpHash, otp);
    assert.equal(withHash.otpHash.length, 64); // SHA-256 hex
  });

  it('blocks dev_console SMS provider when NODE_ENV is production', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await assert.rejects(
        () =>
          sendDebtConfirmationOtp({
            phone: CUSTOMER_A_PHONE,
            transactionId: 'SK-PROD-CHECK',
            shopName: 'Alpha Mart',
            amount: 100,
            otp: '123456',
            expiresInMinutes: 5,
          }),
        /production/i
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('enforces resend cooldown and invalidates previous OTP when resent after cooldown', async () => {
    const debt = await createDebtForA('Resend cooldown test');
    const { res: firstRes, otp: firstOtp } = await requestOtpCapture(debt._id);
    assert.equal(firstRes.status, 200);
    assert.ok(firstOtp);

    // Immediate resend is blocked by cooldown
    const blockedRes = await request('POST', '/api/debts/resend-otp', {
      body: { transactionId: debt.transactionId, phone: CUSTOMER_A_PHONE },
    });
    assert.equal(blockedRes.status, 429);
    assert.ok(blockedRes.data.retryAfterSeconds >= 1);

    // Backdate previous OTP past 60s cooldown (bypass Mongoose immutable timestamps)
    await DebtConfirmationOtp.collection.updateOne(
      { debtId: new mongoose.Types.ObjectId(debt._id) },
      { $set: { createdAt: new Date(Date.now() - 65_000) } }
    );

    capturedOtp = null;
    const resendOk = await request('POST', '/api/debts/resend-otp', {
      body: { transactionId: debt.transactionId, phone: CUSTOMER_A_PHONE },
    });
    assert.equal(resendOk.status, 200);
    assert.ok(capturedOtp);
    assert.equal(resendOk.data.otp, undefined);

    const oldOtpDoc = await DebtConfirmationOtp.findOne({
      debtId: debt._id,
    }).sort({ createdAt: 1 });
    assert.equal(oldOtpDoc.status, 'invalidated');
  });

  it('rejects incorrect OTP and locks OTP after 5 failed attempts', async () => {
    const debt = await createDebtForA('Attempt limit test');
    const { res, otp } = await requestOtpCapture(debt._id);
    assert.equal(res.status, 200);

    const wrongOtp = otp === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i += 1) {
      const failRes = await request('POST', '/api/debts/confirm', {
        body: {
          transactionId: debt.transactionId,
          phone: CUSTOMER_A_PHONE,
          otp: wrongOtp,
        },
      });
      assert.equal(failRes.status, 400);
      assert.equal(failRes.data.attemptsRemaining, 5 - i);
    }

    // 5th wrong attempt locks it
    const lockedRes = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: debt.transactionId,
        phone: CUSTOMER_A_PHONE,
        otp: wrongOtp,
      },
    });
    assert.equal(lockedRes.status, 429);

    // Even the correct OTP fails once locked
    const afterLock = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: debt.transactionId,
        phone: CUSTOMER_A_PHONE,
        otp,
      },
    });
    assert.equal(afterLock.status, 429);
  });

  it('rejects expired OTP', async () => {
    const debt = await createDebtForA('Expired OTP test');
    const { res, otp } = await requestOtpCapture(debt._id);
    assert.equal(res.status, 200);

    await DebtConfirmationOtp.updateOne(
      { debtId: debt._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const expRes = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: debt.transactionId,
        phone: CUSTOMER_A_PHONE,
        otp,
      },
    });
    assert.equal(expRes.status, 400);
    assert.match(expRes.data.error, /expired/i);
  });

  it('blocks confirmation for disputed and cancelled debts and prevents cross-customer/cross-shop access', async () => {
    const disputed = await createDebtForA('Disputed debt');
    const { otp: dispOtp } = await requestOtpCapture(disputed._id);
    await Debt.findByIdAndUpdate(disputed._id, { status: 'disputed' });

    const dispConfirm = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: disputed.transactionId,
        phone: CUSTOMER_A_PHONE,
        otp: dispOtp,
      },
    });
    assert.equal(dispConfirm.status, 409);

    const cancelled = await createDebtForA('Cancelled debt');
    const { otp: cancOtp } = await requestOtpCapture(cancelled._id);
    await Debt.findByIdAndUpdate(cancelled._id, { status: 'cancelled' });

    const cancConfirm = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: cancelled.transactionId,
        phone: CUSTOMER_A_PHONE,
        otp: cancOtp,
      },
    });
    assert.equal(cancConfirm.status, 409);

    // Shop B cannot request OTP for Shop A's debt or read Shop A's receipt
    const pending = await createDebtForA('Cross shop test');
    const { otp: pendOtp } = await requestOtpCapture(pending._id);

    const crossReqOtp = await request(
      'POST',
      `/api/debts/${pending._id}/request-confirmation`,
      { token: tokenB }
    );
    assert.equal(crossReqOtp.status, 404);

    // Customer B phone cannot confirm Customer A's debt even with the valid OTP
    const wrongPhone = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: pending.transactionId,
        phone: CUSTOMER_B_PHONE,
        otp: pendOtp,
      },
    });
    assert.equal(wrongPhone.status, 400);
  });

  it('confirms pending debt atomically, blocks reuse & concurrent replay, generates receipt, and unlocks Payment API', async () => {
    const debt = await createDebtForA('Confirmed receipt & payment test', 1500);

    // Payment API rejects pending_confirmation debt
    const earlyPay = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: debt._id, amount: 500, paymentMethod: 'cash' },
    });
    assert.equal(earlyPay.status, 409);

    const { res: reqRes, otp } = await requestOtpCapture(debt._id);
    assert.equal(reqRes.status, 200);

    // Concurrent confirmation attempts with the exact same valid OTP
    const [c1, c2] = await Promise.all([
      request('POST', '/api/debts/confirm', {
        body: {
          transactionId: debt.transactionId,
          phone: CUSTOMER_A_PHONE,
          otp,
          amount: 1, // ignored
          shopId: shopBId, // ignored
          customerId: customerBId, // ignored
          status: 'settled', // ignored
        },
      }),
      request('POST', '/api/debts/confirm', {
        body: {
          transactionId: debt.transactionId,
          phone: CUSTOMER_A_PHONE,
          otp,
        },
      }),
    ]);

    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    const winner = c1.status === 200 ? c1.data : c2.data;
    assert.equal(winner.receipt.transactionId, debt.transactionId);
    assert.equal(winner.receipt.shopName, 'Alpha Mart');
    assert.equal(winner.receipt.customerName, 'Ravi Kumar');
    assert.equal(winner.receipt.originalAmount, 1500);
    assert.equal(winner.receipt.description, 'Confirmed receipt & payment test');
    assert.equal(winner.receipt.outstandingBalance, 1500);
    assert.equal(winner.receipt.confirmationMethod, 'otp_sms');
    assert.ok(winner.receipt.confirmedAt);
    assert.ok(winner.receipt.dueDate);

    // Reusing the same OTP afterward is rejected
    const reuseRes = await request('POST', '/api/debts/confirm', {
      body: {
        transactionId: debt.transactionId,
        phone: CUSTOMER_A_PHONE,
        otp,
      },
    });
    assert.equal(reuseRes.status, 409);

    // Payment API now accepts the confirmed debt
    const okPay = await request('POST', '/api/payments', {
      token: tokenA,
      body: { debtId: debt._id, amount: 500, paymentMethod: 'upi' },
    });
    assert.equal(okPay.status, 201);
    assert.equal(okPay.data.balance.outstandingBalance, 1000);

    // Protected receipt endpoint returns updated balance & rejects cross-shop/unauth
    const unauthReceipt = await request('GET', `/api/debts/${debt._id}/receipt`);
    assert.equal(unauthReceipt.status, 401);

    const crossReceipt = await request('GET', `/api/debts/${debt._id}/receipt`, {
      token: tokenB,
    });
    assert.equal(crossReceipt.status, 404);

    const receiptRes = await request('GET', `/api/debts/${debt._id}/receipt`, {
      token: tokenA,
    });
    assert.equal(receiptRes.status, 200);
    assert.equal(receiptRes.data.receipt.originalAmount, 1500);
    assert.equal(receiptRes.data.receipt.outstandingBalance, 1000);
  });
});
