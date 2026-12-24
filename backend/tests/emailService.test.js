import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  EmailServiceError,
  resetEmailSenderForTest,
  resetTransportFactoryForTest,
  sendPasswordResetOtp,
  sendRecoveryEmailOtp,
  setTransportFactoryForTest,
} from '../src/services/emailService.js';

const ENV_KEYS = [
  'NODE_ENV',
  'EMAIL_PROVIDER',
  'EMAIL_FROM',
  'GMAIL_USER',
  'GMAIL_APP_PASSWORD',
  'RESEND_API_KEY',
];

describe('Email Service (gmail_smtp, resend, dev_console)', () => {
  let savedEnv;
  let originalFetch;
  let originalConsoleLog;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    originalFetch = globalThis.fetch;
    originalConsoleLog = console.log;
    resetEmailSenderForTest();
    resetTransportFactoryForTest();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    globalThis.fetch = originalFetch;
    console.log = originalConsoleLog;
    resetEmailSenderForTest();
    resetTransportFactoryForTest();
  });

  it('selects gmail_smtp and configures Nodemailer with smtp.gmail.com:465 TLS', async () => {
    process.env.NODE_ENV = 'development';
    process.env.EMAIL_PROVIDER = 'gmail_smtp';
    process.env.EMAIL_FROM = 'sender@example.com';
    process.env.GMAIL_USER = 'sender@example.com';
    process.env.GMAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';

    let capturedConfig = null;
    const sentMessages = [];

    setTransportFactoryForTest((config) => {
      capturedConfig = config;
      return {
        async sendMail(msg) {
          sentMessages.push(msg);
          return { accepted: [msg.to] };
        },
      };
    });

    const result = await sendRecoveryEmailOtp({
      to: 'recipient@example.com',
      otp: '123456',
      expiresInMinutes: 5,
    });

    assert.equal(result.provider, 'gmail_smtp');
    assert.equal(result.delivered, true);
    assert.deepEqual(capturedConfig, {
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: {
        user: 'sender@example.com',
        pass: 'abcdefghijklmnop',
      },
    });

    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].from, 'sender@example.com');
    assert.equal(sentMessages[0].to, 'recipient@example.com');
    assert.equal(
      sentMessages[0].subject,
      'Smart Khata — Verify your recovery email'
    );
    assert.match(sentMessages[0].text, /123456/);
    assert.match(sentMessages[0].text, /5 minutes/);
  });

  it('sends password-reset OTP email through gmail_smtp preserving exact subject and content', async () => {
    process.env.EMAIL_PROVIDER = 'gmail_smtp';
    process.env.EMAIL_FROM = 'sender@example.com';
    process.env.GMAIL_USER = 'sender@example.com';
    process.env.GMAIL_APP_PASSWORD = 'abcdefghijklmnop';

    const sentMessages = [];
    setTransportFactoryForTest(() => ({
      async sendMail(msg) {
        sentMessages.push(msg);
        return { accepted: [msg.to] };
      },
    }));

    const result = await sendPasswordResetOtp({
      to: 'reset-target@example.com',
      otp: '654321',
      expiresInMinutes: 5,
    });

    assert.equal(result.provider, 'gmail_smtp');
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].to, 'reset-target@example.com');
    assert.equal(sentMessages[0].subject, 'Smart Khata — Password reset OTP');
    assert.match(sentMessages[0].text, /654321/);
    assert.match(sentMessages[0].text, /ignore this email/i);
  });

  it('rejects honestly with 503 when Gmail SMTP credentials are missing', async () => {
    process.env.EMAIL_PROVIDER = 'gmail_smtp';
    process.env.EMAIL_FROM = 'sender@example.com';
    process.env.GMAIL_USER = 'sender@example.com';
    delete process.env.GMAIL_APP_PASSWORD;

    await assert.rejects(
      () =>
        sendRecoveryEmailOtp({
          to: 'target@example.com',
          otp: '111111',
          expiresInMinutes: 5,
        }),
      (err) =>
        err instanceof EmailServiceError &&
        err.status === 503 &&
        err.code === 'EMAIL_NOT_CONFIGURED'
    );

    process.env.GMAIL_APP_PASSWORD = 'abcdefghijklmnop';
    delete process.env.GMAIL_USER;

    await assert.rejects(
      () =>
        sendPasswordResetOtp({
          to: 'target@example.com',
          otp: '111111',
          expiresInMinutes: 5,
        }),
      (err) =>
        err instanceof EmailServiceError &&
        err.status === 503 &&
        err.code === 'EMAIL_NOT_CONFIGURED'
    );

    process.env.GMAIL_USER = 'sender@example.com';
    delete process.env.EMAIL_FROM;

    await assert.rejects(
      () =>
        sendPasswordResetOtp({
          to: 'target@example.com',
          otp: '111111',
          expiresInMinutes: 5,
        }),
      (err) =>
        err instanceof EmailServiceError &&
        err.status === 503 &&
        err.code === 'EMAIL_NOT_CONFIGURED'
    );
  });

  it('handles SMTP authentication failure safely without exposing credentials or falling back', async () => {
    process.env.EMAIL_PROVIDER = 'gmail_smtp';
    process.env.EMAIL_FROM = 'sender@example.com';
    process.env.GMAIL_USER = 'sender@example.com';
    process.env.GMAIL_APP_PASSWORD = 'secret-test-password';

    const logs = [];
    console.log = (...args) => logs.push(args.join(' '));

    setTransportFactoryForTest(() => ({
      async sendMail() {
        const err = new Error('535-5.7.8 Username and Password not accepted secret-test-password');
        err.code = 'EAUTH';
        err.responseCode = 535;
        throw err;
      },
    }));

    await assert.rejects(
      () =>
        sendPasswordResetOtp({
          to: 'target@example.com',
          otp: '999999',
          expiresInMinutes: 5,
        }),
      (err) =>
        err instanceof EmailServiceError &&
        err.status === 503 &&
        err.code === 'EMAIL_AUTH_FAILED' &&
        !err.message.includes('secret-test-password') &&
        !err.message.includes('535')
    );

    assert.equal(logs.length, 0, 'Must not fall back to dev_console');
  });

  it('handles SMTP connection failure safely without falling back', async () => {
    process.env.EMAIL_PROVIDER = 'gmail_smtp';
    process.env.EMAIL_FROM = 'sender@example.com';
    process.env.GMAIL_USER = 'sender@example.com';
    process.env.GMAIL_APP_PASSWORD = 'secret-test-password';

    const logs = [];
    console.log = (...args) => logs.push(args.join(' '));

    setTransportFactoryForTest(() => ({
      async sendMail() {
        const err = new Error('connect ETIMEDOUT smtp.gmail.com:465');
        err.code = 'ETIMEDOUT';
        throw err;
      },
    }));

    await assert.rejects(
      () =>
        sendRecoveryEmailOtp({
          to: 'target@example.com',
          otp: '888888',
          expiresInMinutes: 5,
        }),
      (err) =>
        err instanceof EmailServiceError &&
        err.status === 503 &&
        err.code === 'EMAIL_PROVIDER_UNREACHABLE'
    );

    assert.equal(logs.length, 0, 'Must not fall back to dev_console');
  });

  it('preserves dev_console (blocked in production) and resend providers', async () => {
    process.env.NODE_ENV = 'development';
    process.env.EMAIL_PROVIDER = 'dev_console';

    const logs = [];
    console.log = (...args) => logs.push(args.join(' '));

    const devResult = await sendRecoveryEmailOtp({
      to: 'dev@example.com',
      otp: '123123',
      expiresInMinutes: 5,
    });
    assert.equal(devResult.provider, 'dev_console');
    assert.equal(logs.length, 1);

    process.env.NODE_ENV = 'production';
    await assert.rejects(
      () =>
        sendRecoveryEmailOtp({
          to: 'dev@example.com',
          otp: '123123',
          expiresInMinutes: 5,
        }),
      (err) => err instanceof EmailServiceError && err.status === 503
    );

    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_key';
    process.env.EMAIL_FROM = 'Smart Khata <no-reply@example.com>';
    let capturedUrl = '';
    globalThis.fetch = async (url) => {
      capturedUrl = url;
      return { ok: true };
    };

    const resendResult = await sendPasswordResetOtp({
      to: 'resend@example.com',
      otp: '456456',
      expiresInMinutes: 5,
    });
    assert.equal(resendResult.provider, 'resend');
    assert.equal(capturedUrl, 'https://api.resend.com/emails');
  });
});
