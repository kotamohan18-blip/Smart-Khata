import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import User from '../models/User.js';
import EmailOtp from '../models/EmailOtp.js';
import PasswordResetToken from '../models/PasswordResetToken.js';
import {
  EmailServiceError,
  sendPasswordResetOtp,
  sendRecoveryEmailOtp,
} from '../services/emailService.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REGEX = /^\d{6}$/;
const RESET_TOKEN_HEX_REGEX = /^[a-fA-F0-9]{64}$/;

const SALT_ROUNDS = 12;
const OTP_TTL_MINUTES = 5;
const OTP_TTL_MS = OTP_TTL_MINUTES * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const RESET_TOKEN_TTL_MINUTES = 10;
const RESET_TOKEN_TTL_MS = RESET_TOKEN_TTL_MINUTES * 60 * 1000;

const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'If an eligible account with a verified recovery email exists, a password reset OTP has been sent.';

const buildForgotPasswordResponse = () => ({
  message: GENERIC_FORGOT_PASSWORD_MESSAGE,
  expiresInSeconds: OTP_TTL_MINUTES * 60,
  cooldownSeconds: getCooldownSeconds(),
});

const getCooldownSeconds = () => {
  const seconds = Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 60);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : 60;
};

const getOtpSecret = () => {
  const secret = process.env.OTP_SECRET || process.env.JWT_SECRET;
  return secret && secret.trim() ? secret : null;
};

const generateOtp = () =>
  crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');

const hashEmailOtp = ({ secret, userId, purpose, targetEmail, otp }) =>
  crypto
    .createHmac('sha256', secret)
    .update(`${userId}:${purpose}:${targetEmail}:${otp}`)
    .digest('hex');

const verifyEmailOtpHash = ({
  secret,
  userId,
  purpose,
  targetEmail,
  otp,
  expectedHash,
}) => {
  const actualBuf = Buffer.from(
    hashEmailOtp({ secret, userId, purpose, targetEmail, otp }),
    'hex'
  );
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
};

const hashResetToken = (rawToken) =>
  crypto.createHash('sha256').update(rawToken).digest('hex');

const ensureDatabaseConnected = (res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
    return false;
  }
  return true;
};

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const formatUser = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  phone: user.phone || null,
  role: user.role,
  emailVerified: Boolean(user.emailVerified),
  recoveryEmail: user.recoveryEmail || null,
  recoveryEmailVerified: Boolean(user.recoveryEmailVerified),
  googleLinked: Boolean(user.googleSub),
  googleEmail: user.googleEmail || null,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

const getRemainingCooldownSeconds = async ({ userId, purpose }) => {
  const cooldownMs = getCooldownSeconds() * 1000;
  if (cooldownMs <= 0) return 0;

  const latestOtp = await EmailOtp.findOne({ userId, purpose }).sort({
    createdAt: -1,
  });
  if (!latestOtp) return 0;

  const elapsedMs = Date.now() - latestOtp.createdAt.getTime();
  if (elapsedMs >= cooldownMs) return 0;

  return Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
};

// POST /api/auth/recovery-email/request-otp (protected by requireAuth)
export const requestRecoveryEmailOtp = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { recoveryEmail } = req.body;
  const cleanEmail =
    typeof recoveryEmail === 'string' ? recoveryEmail.trim().toLowerCase() : '';

  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
    return res.status(400).json({
      error: 'Please provide a valid recovery email address.',
    });
  }

  const secret = getOtpSecret();
  if (!secret) {
    console.error('Server configuration error: OTP_SECRET/JWT_SECRET is missing');
    return res.status(500).json({
      error: 'OTP service is not properly configured on the server',
    });
  }

  try {
    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ error: 'Account not found' });
    }

    if (
      user.recoveryEmail === cleanEmail &&
      user.recoveryEmailVerified === true
    ) {
      return res.status(409).json({
        error: 'This recovery email is already verified on your account.',
      });
    }

    const existingOwner = await User.findOne({
      recoveryEmail: cleanEmail,
      _id: { $ne: user._id },
    });
    if (existingOwner) {
      return res.status(409).json({
        error: 'This recovery email is already in use by another account.',
      });
    }

    const retryAfterSeconds = await getRemainingCooldownSeconds({
      userId: user._id,
      purpose: 'recovery_email_verification',
    });
    if (retryAfterSeconds > 0) {
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: `Please wait ${retryAfterSeconds} seconds before requesting a new OTP.`,
        retryAfterSeconds,
      });
    }

    // Update recovery email only (resetting verification flag if changed).
    // Preserves primary email, googleSub, passwordHash, and all shop data.
    const emailChanged = user.recoveryEmail !== cleanEmail;
    if (emailChanged || user.recoveryEmailVerified) {
      await User.findByIdAndUpdate(
        user._id,
        {
          $set: {
            recoveryEmail: cleanEmail,
            recoveryEmailVerified: false,
          },
        },
        { runValidators: true }
      );
    }

    await EmailOtp.updateMany(
      {
        userId: user._id,
        purpose: 'recovery_email_verification',
        status: 'active',
      },
      { $set: { status: 'invalidated' } }
    );

    const otp = generateOtp();
    const otpHash = hashEmailOtp({
      secret,
      userId: user._id,
      purpose: 'recovery_email_verification',
      targetEmail: cleanEmail,
      otp,
    });
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    const otpDoc = await EmailOtp.create({
      userId: user._id,
      purpose: 'recovery_email_verification',
      targetEmail: cleanEmail,
      otpHash,
      expiresAt,
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      status: 'active',
    });

    let delivery;
    try {
      delivery = await sendRecoveryEmailOtp({
        to: cleanEmail,
        otp,
        expiresInMinutes: OTP_TTL_MINUTES,
      });
    } catch (deliveryError) {
      await EmailOtp.findByIdAndUpdate(otpDoc._id, {
        $set: { status: 'invalidated' },
      });
      if (deliveryError instanceof EmailServiceError) {
        return res.status(deliveryError.status).json({
          error: deliveryError.message,
          code: deliveryError.code,
        });
      }
      console.error('Recovery email delivery failed:', deliveryError.message);
      return res.status(503).json({
        error: 'Unable to send verification email at this time.',
      });
    }

    const updatedUser = await User.findById(user._id);

    return res.status(200).json({
      message: 'Verification OTP sent to your recovery email address.',
      recoveryEmail: cleanEmail,
      recoveryEmailVerified: false,
      expiresInSeconds: OTP_TTL_MINUTES * 60,
      cooldownSeconds: getCooldownSeconds(),
      ...(process.env.NODE_ENV !== 'production' &&
      delivery?.provider === 'dev_console'
        ? { deliveryProvider: 'dev_console' }
        : {}),
      user: formatUser(updatedUser),
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/auth/recovery-email/verify (protected by requireAuth)
export const verifyRecoveryEmailOtp = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { otp } = req.body;
  const cleanOtp = typeof otp === 'string' ? otp.trim() : '';

  if (!OTP_REGEX.test(cleanOtp)) {
    return res.status(400).json({
      error: 'OTP must be a 6-digit string.',
    });
  }

  const secret = getOtpSecret();
  if (!secret) {
    console.error('Server configuration error: OTP_SECRET/JWT_SECRET is missing');
    return res.status(500).json({
      error: 'OTP service is not properly configured on the server',
    });
  }

  try {
    const user = await User.findById(req.userId);
    if (!user || !user.recoveryEmail) {
      return res.status(400).json({
        error: 'No recovery email is pending verification.',
      });
    }

    const otpDoc = await EmailOtp.findOne({
      userId: user._id,
      purpose: 'recovery_email_verification',
      targetEmail: user.recoveryEmail,
    })
      .select('+otpHash')
      .sort({ createdAt: -1 });

    if (!otpDoc) {
      return res.status(400).json({
        error: 'Invalid or expired OTP.',
      });
    }

    if (otpDoc.status === 'locked' || otpDoc.attempts >= otpDoc.maxAttempts) {
      return res.status(429).json({
        error:
          'Maximum verification attempts exceeded. Please request a new OTP.',
      });
    }

    if (otpDoc.status !== 'active') {
      return res.status(400).json({
        error: 'Invalid or expired OTP.',
      });
    }

    if (otpDoc.expiresAt.getTime() <= Date.now()) {
      return res.status(400).json({
        error: 'OTP has expired. Please request a new OTP.',
      });
    }

    const isMatch = verifyEmailOtpHash({
      secret,
      userId: user._id,
      purpose: 'recovery_email_verification',
      targetEmail: user.recoveryEmail,
      otp: cleanOtp,
      expectedHash: otpDoc.otpHash,
    });

    if (!isMatch) {
      const updatedOtp = await EmailOtp.findOneAndUpdate(
        {
          _id: otpDoc._id,
          status: 'active',
          attempts: { $lt: otpDoc.maxAttempts },
        },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' }
      );

      if (!updatedOtp || updatedOtp.attempts >= otpDoc.maxAttempts) {
        if (updatedOtp) {
          await EmailOtp.findByIdAndUpdate(updatedOtp._id, {
            $set: { status: 'locked' },
          });
        }
        return res.status(429).json({
          error:
            'Maximum verification attempts exceeded. Please request a new OTP.',
        });
      }

      return res.status(400).json({
        error: 'Invalid or expired OTP.',
        attemptsRemaining: Math.max(
          0,
          updatedOtp.maxAttempts - updatedOtp.attempts
        ),
      });
    }

    const consumedOtp = await EmailOtp.findOneAndUpdate(
      {
        _id: otpDoc._id,
        status: 'active',
        attempts: { $lt: otpDoc.maxAttempts },
        expiresAt: { $gt: new Date() },
      },
      {
        $set: { status: 'used', usedAt: new Date() },
        $inc: { attempts: 1 },
      },
      { returnDocument: 'after' }
    );

    if (!consumedOtp) {
      return res.status(409).json({
        error: 'OTP has already been used or expired.',
      });
    }

    const updatedUser = await User.findByIdAndUpdate(
      user._id,
      { $set: { recoveryEmailVerified: true } },
      { returnDocument: 'after' }
    );

    return res.status(200).json({
      message: 'Recovery email verified successfully.',
      user: formatUser(updatedUser),
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/auth/forgot-password (public, rate-limited, anti-enumeration)
export const forgotPassword = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { email } = req.body;
  const cleanEmail =
    typeof email === 'string' ? email.trim().toLowerCase() : '';

  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
    return res.status(400).json({
      error: 'Please provide a valid email address.',
    });
  }

  const secret = getOtpSecret();
  if (!secret) {
    console.error('Server configuration error: OTP_SECRET/JWT_SECRET is missing');
    return res.status(500).json({
      error: 'OTP service is not properly configured on the server',
    });
  }

  try {
    const user = await User.findOne({ email: cleanEmail }).select(
      '+passwordHash'
    );

    // Anti-enumeration: return the same generic 200 OK response if account
    // does not exist, is Google-only (no passwordHash), lacks a VERIFIED
    // recovery email, or is currently inside the resend cooldown window.
    // Never fall back to primary email and never create a password for Google-only users.
    const isEligible =
      Boolean(user) &&
      Boolean(user.passwordHash) &&
      Boolean(user.recoveryEmail) &&
      user.recoveryEmailVerified === true;

    if (!isEligible) {
      return res.status(200).json(buildForgotPasswordResponse());
    }

    const retryAfterSeconds = await getRemainingCooldownSeconds({
      userId: user._id,
      purpose: 'password_reset',
    });
    if (retryAfterSeconds > 0) {
      return res.status(200).json(buildForgotPasswordResponse());
    }

    await Promise.all([
      EmailOtp.updateMany(
        { userId: user._id, purpose: 'password_reset', status: 'active' },
        { $set: { status: 'invalidated' } }
      ),
      PasswordResetToken.updateMany(
        { userId: user._id, status: 'active' },
        { $set: { status: 'invalidated' } }
      ),
    ]);

    const otp = generateOtp();
    const otpHash = hashEmailOtp({
      secret,
      userId: user._id,
      purpose: 'password_reset',
      targetEmail: user.recoveryEmail,
      otp,
    });
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    const otpDoc = await EmailOtp.create({
      userId: user._id,
      purpose: 'password_reset',
      targetEmail: user.recoveryEmail,
      otpHash,
      expiresAt,
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      status: 'active',
    });

    try {
      await sendPasswordResetOtp({
        to: user.recoveryEmail,
        otp,
        expiresInMinutes: OTP_TTL_MINUTES,
      });
    } catch (deliveryError) {
      await EmailOtp.findByIdAndUpdate(otpDoc._id, {
        $set: { status: 'invalidated' },
      });
      if (deliveryError instanceof EmailServiceError) {
        return res.status(deliveryError.status).json({
          error: deliveryError.message,
          code: deliveryError.code,
        });
      }
      console.error('Password reset email delivery failed:', deliveryError.message);
      return res.status(503).json({
        error: 'Unable to send password reset email at this time.',
      });
    }

    return res.status(200).json(buildForgotPasswordResponse());
  } catch (error) {
    return next(error);
  }
};

// POST /api/auth/forgot-password/verify-otp (public, rate-limited)
export const verifyForgotPasswordOtp = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { email, otp } = req.body;
  const cleanEmail =
    typeof email === 'string' ? email.trim().toLowerCase() : '';
  const cleanOtp = typeof otp === 'string' ? otp.trim() : '';

  if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail) || !OTP_REGEX.test(cleanOtp)) {
    return res.status(400).json({
      error: 'Valid email address and 6-digit OTP are required.',
    });
  }

  const secret = getOtpSecret();
  if (!secret) {
    console.error('Server configuration error: OTP_SECRET/JWT_SECRET is missing');
    return res.status(500).json({
      error: 'OTP service is not properly configured on the server',
    });
  }

  try {
    const user = await User.findOne({ email: cleanEmail }).select(
      '+passwordHash'
    );

    if (
      !user ||
      !user.passwordHash ||
      !user.recoveryEmail ||
      user.recoveryEmailVerified !== true
    ) {
      return res.status(400).json({
        error: 'Invalid or expired OTP.',
      });
    }

    const otpDoc = await EmailOtp.findOne({
      userId: user._id,
      purpose: 'password_reset',
      targetEmail: user.recoveryEmail,
    })
      .select('+otpHash')
      .sort({ createdAt: -1 });

    if (!otpDoc) {
      return res.status(400).json({
        error: 'Invalid or expired OTP.',
      });
    }

    if (otpDoc.status === 'locked' || otpDoc.attempts >= otpDoc.maxAttempts) {
      return res.status(429).json({
        error:
          'Maximum verification attempts exceeded. Please request a new OTP.',
      });
    }

    if (otpDoc.status !== 'active') {
      return res.status(400).json({
        error: 'Invalid or expired OTP.',
      });
    }

    if (otpDoc.expiresAt.getTime() <= Date.now()) {
      return res.status(400).json({
        error: 'OTP has expired. Please request a new OTP.',
      });
    }

    const isMatch = verifyEmailOtpHash({
      secret,
      userId: user._id,
      purpose: 'password_reset',
      targetEmail: user.recoveryEmail,
      otp: cleanOtp,
      expectedHash: otpDoc.otpHash,
    });

    if (!isMatch) {
      const updatedOtp = await EmailOtp.findOneAndUpdate(
        {
          _id: otpDoc._id,
          status: 'active',
          attempts: { $lt: otpDoc.maxAttempts },
        },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' }
      );

      if (!updatedOtp || updatedOtp.attempts >= otpDoc.maxAttempts) {
        if (updatedOtp) {
          await EmailOtp.findByIdAndUpdate(updatedOtp._id, {
            $set: { status: 'locked' },
          });
        }
        return res.status(429).json({
          error:
            'Maximum verification attempts exceeded. Please request a new OTP.',
        });
      }

      return res.status(400).json({
        error: 'Invalid or expired OTP.',
        attemptsRemaining: Math.max(
          0,
          updatedOtp.maxAttempts - updatedOtp.attempts
        ),
      });
    }

    // Atomically consume OTP so concurrent verification cannot mint two tokens
    const consumedOtp = await EmailOtp.findOneAndUpdate(
      {
        _id: otpDoc._id,
        status: 'active',
        attempts: { $lt: otpDoc.maxAttempts },
        expiresAt: { $gt: new Date() },
      },
      {
        $set: { status: 'used', usedAt: new Date() },
        $inc: { attempts: 1 },
      },
      { returnDocument: 'after' }
    );

    if (!consumedOtp) {
      return res.status(409).json({
        error: 'OTP has already been used or expired.',
      });
    }

    await PasswordResetToken.updateMany(
      { userId: user._id, status: 'active' },
      { $set: { status: 'invalidated' } }
    );

    const rawResetToken = crypto.randomBytes(32).toString('hex');
    await PasswordResetToken.create({
      userId: user._id,
      tokenHash: hashResetToken(rawResetToken),
      expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      status: 'active',
    });

    return res.status(200).json({
      message: 'OTP verified. You may now set a new password.',
      resetToken: rawResetToken,
      expiresInSeconds: RESET_TOKEN_TTL_MINUTES * 60,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/auth/reset-password (public, rate-limited)
export const resetPassword = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Strictly accept ONLY resetToken and newPassword.
  // Never trust userId or email from req.body.
  const { resetToken, newPassword } = req.body;
  const cleanResetToken =
    typeof resetToken === 'string' ? resetToken.trim() : '';

  if (!RESET_TOKEN_HEX_REGEX.test(cleanResetToken)) {
    return res.status(400).json({
      error: 'Invalid or expired password reset token.',
    });
  }

  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['New password must be at least 8 characters long'],
    });
  }

  if (Buffer.byteLength(newPassword, 'utf8') > 72) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['New password cannot exceed 72 bytes for bcrypt'],
    });
  }

  try {
    const tokenHash = hashResetToken(cleanResetToken);

    // Atomically consume the reset token so reuse / concurrent reset is impossible
    const consumedToken = await PasswordResetToken.findOneAndUpdate(
      {
        tokenHash,
        status: 'active',
        expiresAt: { $gt: new Date() },
      },
      {
        $set: { status: 'used', usedAt: new Date() },
      },
      { returnDocument: 'after' }
    );

    if (!consumedToken) {
      return res.status(400).json({
        error: 'Invalid or expired password reset token.',
      });
    }

    const user = await User.findById(consumedToken.userId).select(
      '+passwordHash'
    );
    if (!user || !user.passwordHash) {
      return res.status(400).json({
        error: 'Password reset is not available for this account.',
      });
    }

    const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

    await Promise.all([
      User.updateOne(
        { _id: user._id },
        {
          $set: { passwordHash },
          $inc: { tokenVersion: 1 },
        }
      ),
      EmailOtp.updateMany(
        { userId: user._id, purpose: 'password_reset', status: 'active' },
        { $set: { status: 'invalidated' } }
      ),
      PasswordResetToken.updateMany(
        { userId: user._id, status: 'active' },
        { $set: { status: 'invalidated' } }
      ),
    ]);

    return res.status(200).json({
      message:
        'Password reset successfully. Please sign in with your new password.',
    });
  } catch (error) {
    return next(error);
  }
};
