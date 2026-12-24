import nodemailer from 'nodemailer';

/**
 * Reusable email delivery service abstraction.
 *
 * Supported providers (configured via `EMAIL_PROVIDER` in `backend/.env`):
 * - `dev_console` (default when NODE_ENV !== 'production'): logs locally only; strictly blocked in production.
 * - `resend`: requires `RESEND_API_KEY` and `EMAIL_FROM`.
 * - `gmail_smtp`: uses Nodemailer over smtp.gmail.com:465 (TLS); requires `EMAIL_FROM`, `GMAIL_USER`, and `GMAIL_APP_PASSWORD`.
 */

export class EmailServiceError extends Error {
  constructor(status, message, code = 'EMAIL_DELIVERY_ERROR') {
    super(message);
    this.name = 'EmailServiceError';
    this.status = status;
    this.code = code;
  }
}

let customEmailSender = null;
let customTransportFactory = null;
let cachedGmailTransport = null;
let cachedGmailKey = null;

export const setEmailSenderForTest = (fn) => {
  customEmailSender = fn;
};

export const resetEmailSenderForTest = () => {
  customEmailSender = null;
};

export const setTransportFactoryForTest = (fn) => {
  customTransportFactory = fn;
  cachedGmailTransport = null;
  cachedGmailKey = null;
};

export const resetTransportFactoryForTest = () => {
  customTransportFactory = null;
  cachedGmailTransport = null;
  cachedGmailKey = null;
};

const getGmailTransporter = ({ user, pass }) => {
  const key = `${user}:${pass.length}`;
  if (!customTransportFactory && cachedGmailTransport && cachedGmailKey === key) {
    return cachedGmailTransport;
  }

  const factory = customTransportFactory || nodemailer.createTransport;
  const transport = factory({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user,
      pass,
    },
  });

  if (!customTransportFactory) {
    cachedGmailTransport = transport;
    cachedGmailKey = key;
  }

  return transport;
};

const devConsoleProvider = {
  async send({ to, subject, text }) {
    if (process.env.NODE_ENV === 'production') {
      throw new EmailServiceError(
        503,
        'Email delivery service is not configured for production.',
        'EMAIL_NOT_CONFIGURED'
      );
    }

    console.log(`[DEV EMAIL] To: ${to} | Subject: ${subject} | ${text}`);

    return {
      provider: 'dev_console',
      delivered: true,
    };
  },
};

const resendProvider = {
  async send({ to, subject, text }) {
    const apiKey = (process.env.RESEND_API_KEY || '').trim();
    const from = (process.env.EMAIL_FROM || '').trim();

    if (!apiKey || !from) {
      throw new EmailServiceError(
        503,
        'Email delivery service is not properly configured (missing RESEND_API_KEY or EMAIL_FROM).',
        'EMAIL_NOT_CONFIGURED'
      );
    }

    let response;
    try {
      response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [to],
          subject,
          text,
        }),
      });
    } catch {
      throw new EmailServiceError(
        503,
        'Unable to reach the email delivery provider. Please try again later.',
        'EMAIL_PROVIDER_UNREACHABLE'
      );
    }

    if (!response.ok) {
      throw new EmailServiceError(
        503,
        'Email delivery provider rejected the request. Please try again later.',
        'EMAIL_PROVIDER_ERROR'
      );
    }

    return {
      provider: 'resend',
      delivered: true,
    };
  },
};

const gmailSmtpProvider = {
  async send({ to, subject, text }) {
    const from = (process.env.EMAIL_FROM || '').trim();
    const user = (process.env.GMAIL_USER || '').trim();
    const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');

    if (!from || !user || !pass) {
      throw new EmailServiceError(
        503,
        'Gmail SMTP is not properly configured (missing EMAIL_FROM, GMAIL_USER, or GMAIL_APP_PASSWORD).',
        'EMAIL_NOT_CONFIGURED'
      );
    }

    let transporter;
    try {
      transporter = getGmailTransporter({ user, pass });
      await transporter.sendMail({
        from,
        to,
        subject,
        text,
      });
    } catch (error) {
      // Never log credentials, app passwords, OTP content, or raw SMTP responses.
      const code = error && error.code ? String(error.code) : '';
      const responseCode = error && Number(error.responseCode);

      if (code === 'EAUTH' || responseCode === 535 || responseCode === 534) {
        throw new EmailServiceError(
          503,
          'Email delivery service authentication failed. Please try again later.',
          'EMAIL_AUTH_FAILED'
        );
      }

      if (
        code === 'ECONNECTION' ||
        code === 'ETIMEDOUT' ||
        code === 'ESOCKET' ||
        code === 'ENOTFOUND' ||
        code === 'ECONNREFUSED' ||
        code === 'EDNS'
      ) {
        throw new EmailServiceError(
          503,
          'Unable to reach the email delivery server. Please try again later.',
          'EMAIL_PROVIDER_UNREACHABLE'
        );
      }

      throw new EmailServiceError(
        503,
        'Unable to deliver email at this time. Please try again later.',
        'EMAIL_PROVIDER_ERROR'
      );
    }

    return {
      provider: 'gmail_smtp',
      delivered: true,
    };
  },
};

const providers = {
  dev_console: devConsoleProvider,
  resend: resendProvider,
  gmail_smtp: gmailSmtpProvider,
};

const resolveProvider = () => {
  const configured = (process.env.EMAIL_PROVIDER || '').trim();
  const providerName =
    configured ||
    (process.env.NODE_ENV === 'production' ? '' : 'dev_console');

  if (!providerName) {
    throw new EmailServiceError(
      503,
      'Email delivery service is not configured for production (set EMAIL_PROVIDER).',
      'EMAIL_NOT_CONFIGURED'
    );
  }

  const provider = providers[providerName];
  if (!provider) {
    throw new EmailServiceError(
      503,
      `Unsupported email provider configured: '${providerName}'.`,
      'EMAIL_NOT_CONFIGURED'
    );
  }

  return provider;
};

export const sendEmail = async ({ to, subject, text, metadata }) => {
  if (customEmailSender) {
    return customEmailSender({ to, subject, text, metadata });
  }
  const provider = resolveProvider();
  return provider.send({ to, subject, text, metadata });
};

export const sendRecoveryEmailOtp = async ({ to, otp, expiresInMinutes }) => {
  const subject = 'Smart Khata — Verify your recovery email';
  const text = `Your Smart Khata recovery email verification OTP is ${otp}. It expires in ${expiresInMinutes} minutes. Do not share this code with anyone.`;
  return sendEmail({
    to,
    subject,
    text,
    metadata: { purpose: 'recovery_email_verification' },
  });
};

export const sendPasswordResetOtp = async ({ to, otp, expiresInMinutes }) => {
  const subject = 'Smart Khata — Password reset OTP';
  const text = `Your Smart Khata password reset OTP is ${otp}. It expires in ${expiresInMinutes} minutes. If you did not request a password reset, you can ignore this email.`;
  return sendEmail({
    to,
    subject,
    text,
    metadata: { purpose: 'password_reset' },
  });
};
