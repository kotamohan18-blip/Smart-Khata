import 'dotenv/config';
import { extractAuthSession, buildCookieAuthHeaders } from './helpers/cookieAuth.js';
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import EmailOtp from '../src/models/EmailOtp.js';
import PasswordResetToken from '../src/models/PasswordResetToken.js';
import {
  resetEmailSenderForTest,
  sendPasswordResetOtp,
  setEmailSenderForTest,
} from '../src/services/emailService.js';

const USER_A_EMAIL = 'rec.a@smartkhata-rec-test.local';
const USER_B_EMAIL = 'rec.b@smartkhata-rec-test.local';
const GOOGLE_ONLY_EMAIL = 'rec.google@smartkhata-rec-test.local';
const RECOVERY_A = 'rec.inbox.a@smartkhata-rec-test.local';
const RECOVERY_B = 'rec.inbox.b@smartkhata-rec-test.local';

const extractOtp = (text) => {
  const m = text.match(/is (\d{6})\./);
  return m ? m[1] : null;
};

const cleanupTestData = async () => {
  const users = await User.find({
    email: { $in: [USER_A_EMAIL, USER_B_EMAIL, GOOGLE_ONLY_EMAIL] },
  });
  const userIds = users.map((u) => u._id);

  await PasswordResetToken.deleteMany({ userId: { $in: userIds } });
  await EmailOtp.deleteMany({ userId: { $in: userIds } });
  await Shop.deleteMany({ ownerId: { $in: userIds } });
  await User.deleteMany({ _id: { $in: userIds } });
};

describe('Phase 5: Recovery Email Verification & Forgot Password', () => {
  let server;
  let baseUrl;
  let userAId;
  let tokenA;
  let userBId;
  let tokenB;
  let googleUserId;
  let sentEmails = [];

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
    await Promise.all([
      User.init(),
      Shop.init(),
      EmailOtp.init(),
      PasswordResetToken.init(),
    ]);
    await cleanupTestData();

    setEmailSenderForTest(async (emailPayload) => {
      sentEmails.push(emailPayload);
      return { provider: 'test', delivered: true };
    });

    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const regA = await request('POST', '/api/auth/register', {
      body: {
        name: 'Recovery Owner A',
        email: USER_A_EMAIL,
        phone: '9876660001',
        password: 'OldPassword123',
        shopName: 'Recovery Store A',
        shopPhone: '9876660002',
        address: '10 Recovery Road, Hyderabad',
      },
    });
    assert.equal(regA.status, 201);
    userAId = regA.data.user.id;
    tokenA = regA.token;

    const regB = await request('POST', '/api/auth/register', {
      body: {
        name: 'Recovery Owner B',
        email: USER_B_EMAIL,
        phone: '9876660011',
        password: 'StrongPasswordB1',
        shopName: 'Recovery Store B',
        shopPhone: '9876660012',
        address: '20 Recovery Road, Hyderabad',
      },
    });
    assert.equal(regB.status, 201);
    userBId = regB.data.user.id;
    tokenB = regB.token;

    const gUser = await User.create({
      name: 'Google Only Recovery',
      email: GOOGLE_ONLY_EMAIL,
      role: 'shopkeeper',
      googleSub: 'rec-google-only-sub-001',
      googleEmail: GOOGLE_ONLY_EMAIL,
      emailVerified: true,
      recoveryEmail: 'rec.google.verified@smartkhata-rec-test.local',
      recoveryEmailVerified: true,
      tokenVersion: 0,
    });
    await Shop.create({
      ownerId: gUser._id,
      shopName: 'Google Only Store',
      phone: '9876660022',
      address: '30 Google Only Road, Hyderabad',
    });
    googleUserId = String(gUser._id);
  });

  afterEach(() => {
    sentEmails = [];
  });

  after(async () => {
    resetEmailSenderForTest();
    if (mongoose.connection.readyState === 1) {
      await cleanupTestData();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
  });

  it('rejects unauthenticated and invalid recovery email requests', async () => {
    const unauth = await request('POST', '/api/auth/recovery-email/request-otp', {
      body: { recoveryEmail: RECOVERY_A },
    });
    assert.equal(unauth.status, 401);

    const badEmail = await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenA,
      body: { recoveryEmail: 'not-an-email' },
    });
    assert.equal(badEmail.status, 400);
  });

  it('sends hashed recovery email OTP, hides otpHash, enforces cooldown, and blocks duplicate recovery emails', async () => {
    const res = await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenA,
      body: { recoveryEmail: `  ${RECOVERY_A.toUpperCase()}  ` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.recoveryEmail, RECOVERY_A);
    assert.equal(res.data.recoveryEmailVerified, false);
    assert.equal(res.data.otp, undefined);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, RECOVERY_A);

    const otp = extractOtp(sentEmails[0].text);
    assert.match(otp, /^\d{6}$/);
    assert.ok(!JSON.stringify(res.data).includes(otp));

    const publicOtpDoc = await EmailOtp.findOne({ userId: userAId });
    assert.equal(publicOtpDoc.toJSON().otpHash, undefined);
    const withHash = await EmailOtp.findOne({ userId: userAId }).select('+otpHash');
    assert.notEqual(withHash.otpHash, otp);
    assert.equal(withHash.otpHash.length, 64);

    // Resend within cooldown -> 429
    const cooldownRes = await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenA,
      body: { recoveryEmail: RECOVERY_A },
    });
    assert.equal(cooldownRes.status, 429);

    // User B cannot claim User A's recovery email -> 409
    const dupRes = await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenB,
      body: { recoveryEmail: RECOVERY_A },
    });
    assert.equal(dupRes.status, 409);
  });

  it('locks recovery email OTP after 5 failed attempts and rejects expired OTP', async () => {
    // Request a fresh OTP after backdating the old one past cooldown
    await EmailOtp.collection.updateMany(
      { userId: new mongoose.Types.ObjectId(userAId) },
      { $set: { createdAt: new Date(Date.now() - 65_000) } }
    );
    const req2 = await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenA,
      body: { recoveryEmail: RECOVERY_A },
    });
    assert.equal(req2.status, 200);
    const realOtp = extractOtp(sentEmails[0].text);
    const wrongOtp = realOtp === '000000' ? '111111' : '000000';

    for (let i = 1; i <= 4; i += 1) {
      const fail = await request('POST', '/api/auth/recovery-email/verify', {
        token: tokenA,
        body: { otp: wrongOtp },
      });
      assert.equal(fail.status, 400);
      assert.equal(fail.data.attemptsRemaining, 5 - i);
    }

    const locked = await request('POST', '/api/auth/recovery-email/verify', {
      token: tokenA,
      body: { otp: wrongOtp },
    });
    assert.equal(locked.status, 429);

    // Even valid OTP fails once locked
    const afterLock = await request('POST', '/api/auth/recovery-email/verify', {
      token: tokenA,
      body: { otp: realOtp },
    });
    assert.equal(afterLock.status, 429);

    // Expire test
    await EmailOtp.collection.updateMany(
      { userId: new mongoose.Types.ObjectId(userAId) },
      { $set: { createdAt: new Date(Date.now() - 65_000) } }
    );
    await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenA,
      body: { recoveryEmail: RECOVERY_A },
    });
    const expOtp = extractOtp(sentEmails[1].text);
    await EmailOtp.collection.updateOne(
      { userId: new mongoose.Types.ObjectId(userAId), status: 'active' },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expRes = await request('POST', '/api/auth/recovery-email/verify', {
      token: tokenA,
      body: { otp: expOtp },
    });
    assert.equal(expRes.status, 400);
    assert.match(expRes.data.error, /expired/i);
  });

  it('never sends forgot-password OTP to unverified recovery email, primary email, unknown user, or Google-only account and returns identical 200 shape', async () => {
    const expectedKeys = ['cooldownSeconds', 'expiresInSeconds', 'message'];

    // User A still has recoveryEmailVerified === false
    const unverifiedRes = await request('POST', '/api/auth/forgot-password', {
      body: { email: USER_A_EMAIL },
    });
    assert.equal(unverifiedRes.status, 200);
    assert.deepEqual(Object.keys(unverifiedRes.data).sort(), expectedKeys);
    assert.equal(unverifiedRes.data.expiresInSeconds, 300);
    assert.equal(unverifiedRes.data.cooldownSeconds, 60);
    assert.equal(sentEmails.length, 0);

    // Unknown email -> identical generic 200 shape and values, no email sent
    const unknownRes = await request('POST', '/api/auth/forgot-password', {
      body: { email: 'unknown@smartkhata-rec-test.local' },
    });
    assert.equal(unknownRes.status, 200);
    assert.deepEqual(unknownRes.data, unverifiedRes.data);
    assert.equal(sentEmails.length, 0);

    // Google-only account (no passwordHash) -> identical generic 200 shape and values, no email sent
    const googleRes = await request('POST', '/api/auth/forgot-password', {
      body: { email: GOOGLE_ONLY_EMAIL },
    });
    assert.equal(googleRes.status, 200);
    assert.deepEqual(googleRes.data, unverifiedRes.data);
    assert.equal(sentEmails.length, 0);
  });

  it('verifies recovery email and completes full Forgot Password reset flow revoking old JWTs and blocking reuse', async () => {
    // Verify User A's recovery email
    await EmailOtp.collection.updateMany(
      { userId: new mongoose.Types.ObjectId(userAId) },
      { $set: { createdAt: new Date(Date.now() - 65_000) } }
    );
    await request('POST', '/api/auth/recovery-email/request-otp', {
      token: tokenA,
      body: { recoveryEmail: RECOVERY_A },
    });
    const verifyOtp = extractOtp(sentEmails[0].text);
    const verifyRes = await request('POST', '/api/auth/recovery-email/verify', {
      token: tokenA,
      body: { otp: verifyOtp },
    });
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.data.user.recoveryEmailVerified, true);
    assert.equal(verifyRes.data.user.email, USER_A_EMAIL);

    // Reusing recovery OTP fails
    const reuseVerify = await request('POST', '/api/auth/recovery-email/verify', {
      token: tokenA,
      body: { otp: verifyOtp },
    });
    assert.equal(reuseVerify.status, 400);

    // Start Forgot Password flow
    sentEmails = [];
    const forgotRes = await request('POST', '/api/auth/forgot-password', {
      body: { email: USER_A_EMAIL },
    });
    assert.equal(forgotRes.status, 200);
    assert.deepEqual(Object.keys(forgotRes.data).sort(), [
      'cooldownSeconds',
      'expiresInSeconds',
      'message',
    ]);
    assert.equal(forgotRes.data.expiresInSeconds, 300);
    assert.equal(forgotRes.data.cooldownSeconds, 60);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, RECOVERY_A); // strictly verified recovery email!
    const resetOtp = extractOtp(sentEmails[0].text);
    assert.match(resetOtp, /^\d{6}$/);

    // Immediate resend during cooldown -> identical 200 shape/values, no second email
    const cooldownForgotRes = await request('POST', '/api/auth/forgot-password', {
      body: { email: USER_A_EMAIL },
    });
    assert.equal(cooldownForgotRes.status, 200);
    assert.deepEqual(cooldownForgotRes.data, forgotRes.data);
    assert.equal(sentEmails.length, 1);

    // Verify reset OTP -> returns single-use resetToken
    const verifyReset = await request('POST', '/api/auth/forgot-password/verify-otp', {
      body: { email: USER_A_EMAIL, otp: resetOtp },
    });
    assert.equal(verifyReset.status, 200);
    assert.ok(verifyReset.data.resetToken);

    // Confirm resetToken is stored hashed only
    const storedReset = await PasswordResetToken.findOne({ userId: userAId }).select('+tokenHash');
    assert.notEqual(storedReset.tokenHash, verifyReset.data.resetToken);

    // Reusing the reset OTP fails
    const reuseResetOtp = await request('POST', '/api/auth/forgot-password/verify-otp', {
      body: { email: USER_A_EMAIL, otp: resetOtp },
    });
    assert.equal(reuseResetOtp.status, 400);

    // Weak / too-long passwords fail
    const weakPwd = await request('POST', '/api/auth/reset-password', {
      body: { resetToken: verifyReset.data.resetToken, newPassword: 'short' },
    });
    assert.equal(weakPwd.status, 400);

    // Reset password (attempting to inject another userId must be ignored!)
    const resetOk = await request('POST', '/api/auth/reset-password', {
      body: {
        resetToken: verifyReset.data.resetToken,
        newPassword: 'BrandNewPassword123',
        userId: userBId,
      },
    });
    assert.equal(resetOk.status, 200);

    // Reusing resetToken fails
    const reuseToken = await request('POST', '/api/auth/reset-password', {
      body: {
        resetToken: verifyReset.data.resetToken,
        newPassword: 'AnotherPassword123',
      },
    });
    assert.equal(reuseToken.status, 400);

    // Old JWT is immediately revoked via tokenVersion increment
    const oldJwtCheck = await request('GET', '/api/auth/me', { token: tokenA });
    assert.equal(oldJwtCheck.status, 401);
    assert.match(oldJwtCheck.data.error, /revoked/i);

    // Old password rejected, new password accepted
    const oldPwdLogin = await request('POST', '/api/auth/login', {
      body: { email: USER_A_EMAIL, password: 'OldPassword123' },
    });
    assert.equal(oldPwdLogin.status, 401);

    const newPwdLogin = await request('POST', '/api/auth/login', {
      body: { email: USER_A_EMAIL, password: 'BrandNewPassword123' },
    });
    assert.equal(newPwdLogin.status, 200);

    // User B and Google-only user untouched
    const meB = await request('GET', '/api/auth/me', { token: tokenB });
    assert.equal(meB.status, 200);
    const dbGoogle = await User.findById(googleUserId).select('+passwordHash');
    assert.equal(dbGoogle.passwordHash, undefined);
  });

  it('blocks dev_console and missing production email provider honestly with 503', async () => {
    resetEmailSenderForTest();
    const prevEnv = process.env.NODE_ENV;
    const prevProvider = process.env.EMAIL_PROVIDER;
    const prevKey = process.env.RESEND_API_KEY;
    try {
      process.env.NODE_ENV = 'production';
      process.env.EMAIL_PROVIDER = 'dev_console';
      await assert.rejects(
        () =>
          sendPasswordResetOtp({
            to: RECOVERY_B,
            otp: '123456',
            expiresInMinutes: 5,
          }),
        (err) => err.status === 503
      );

      process.env.EMAIL_PROVIDER = 'resend';
      delete process.env.RESEND_API_KEY;
      await assert.rejects(
        () =>
          sendPasswordResetOtp({
            to: RECOVERY_B,
            otp: '123456',
            expiresInMinutes: 5,
          }),
        (err) => err.status === 503
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevProvider === undefined) delete process.env.EMAIL_PROVIDER;
      else process.env.EMAIL_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
    }
  });
});
