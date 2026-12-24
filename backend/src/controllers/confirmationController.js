import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Debt, { buildStatusTransition } from '../models/Debt.js';
import Customer from '../models/Customer.js';
import Shop from '../models/Shop.js';
import Payment from '../models/Payment.js';
import DebtConfirmationOtp from '../models/DebtConfirmationOtp.js';
import { calculateDebtEffectiveBalance } from '../services/balanceService.js';
import { sendDebtConfirmationOtp } from '../services/smsService.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const OTP_REGEX = /^\d{6}$/;

const OTP_TTL_MINUTES = 5;
const OTP_TTL_MS = OTP_TTL_MINUTES * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

const getCooldownMs = () => {
  const seconds = Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 60);
  const safeSeconds = Number.isFinite(seconds) && seconds >= 0 ? seconds : 60;
  return safeSeconds * 1000;
};

const getOtpSecret = () => {
  const secret = process.env.OTP_SECRET || process.env.JWT_SECRET;
  if (!secret || !secret.trim()) {
    return null;
  }
  return secret;
};

const hashOtp = ({ secret, debtId, customerId, otp }) =>
  crypto
    .createHmac('sha256', secret)
    .update(`${debtId}:${customerId}:${otp}`)
    .digest('hex');

const verifyOtpHash = ({ secret, debtId, customerId, otp, expectedHash }) => {
  const actualHex = hashOtp({ secret, debtId, customerId, otp });
  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(expectedHash, 'hex');

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
};

const generateOtp = () =>
  crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');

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

const buildReceipt = async ({ debt, shop, customer }) => {
  const balance = await calculateDebtEffectiveBalance({
    shopId: debt.shopId,
    debt,
  });

  return {
    transactionId: debt.transactionId,
    shopName: shop.shopName,
    customerName: customer.name,
    originalAmount: balance.public.originalAmount,
    description: debt.description,
    dueDate: debt.dueDate,
    confirmedAt: debt.confirmedAt,
    confirmationMethod: debt.confirmationMethod,
    outstandingBalance: balance.public.outstandingBalance,
  };
};

const issueOtpForDebt = async ({ debt, customer, shop, res }) => {
  const secret = getOtpSecret();
  if (!secret) {
    console.error('Server configuration error: OTP_SECRET/JWT_SECRET is missing');
    return res.status(500).json({
      error: 'OTP service is not properly configured on the server',
    });
  }

  // Enforce resend cooldown based on the latest OTP created for this debt
  const cooldownMs = getCooldownMs();
  if (cooldownMs > 0) {
    const latestOtp = await DebtConfirmationOtp.findOne({
      debtId: debt._id,
    }).sort({ createdAt: -1 });

    if (latestOtp) {
      const elapsedMs = Date.now() - latestOtp.createdAt.getTime();
      if (elapsedMs < cooldownMs) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((cooldownMs - elapsedMs) / 1000)
        );
        res.set('Retry-After', String(retryAfterSeconds));
        return res.status(429).json({
          error: `Please wait ${retryAfterSeconds} seconds before requesting a new OTP.`,
          retryAfterSeconds,
        });
      }
    }
  }

  // Invalidate any previously active OTPs for this debt & customer
  await DebtConfirmationOtp.updateMany(
    {
      debtId: debt._id,
      customerId: customer._id,
      status: 'active',
    },
    { $set: { status: 'invalidated' } }
  );

  const otp = generateOtp();
  const otpHash = hashOtp({
    secret,
    debtId: debt._id,
    customerId: customer._id,
    otp,
  });
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);

  const otpDoc = await DebtConfirmationOtp.create({
    debtId: debt._id,
    shopId: debt.shopId,
    customerId: customer._id,
    otpHash,
    expiresAt,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    status: 'active',
  });

  try {
    await sendDebtConfirmationOtp({
      phone: customer.phone,
      transactionId: debt.transactionId,
      shopName: shop.shopName,
      amount: debt.amount,
      otp,
      expiresInMinutes: OTP_TTL_MINUTES,
    });
  } catch (deliveryError) {
    await DebtConfirmationOtp.findByIdAndUpdate(otpDoc._id, {
      $set: { status: 'invalidated' },
    });
    console.error('OTP delivery failed:', deliveryError.message);
    return res.status(503).json({
      error: 'Unable to deliver verification OTP at this time.',
    });
  }

  return res.status(200).json({
    message: 'Confirmation OTP sent to the registered customer phone number.',
    transactionId: debt.transactionId,
    expiresAt,
    expiresInSeconds: OTP_TTL_MINUTES * 60,
  });
};

// POST /api/debts/:id/request-confirmation (shopkeeper protected)
export const requestConfirmation = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid debt ID format' });
  }

  try {
    const debt = await Debt.findOne({ _id: id, shopId: req.shopId });
    if (!debt) {
      return res.status(404).json({ error: 'Debt not found' });
    }

    if (debt.status !== 'pending_confirmation') {
      return res.status(409).json({
        error: `Confirmation OTP can only be requested for pending_confirmation debts. Current status: ${debt.status}`,
      });
    }

    const [customer, shop] = await Promise.all([
      Customer.findOne({ _id: debt.customerId, shopId: req.shopId }),
      Shop.findById(req.shopId),
    ]);

    if (!customer || !shop) {
      return res.status(404).json({ error: 'Associated customer or shop not found' });
    }

    return await issueOtpForDebt({ debt, customer, shop, res });
  } catch (error) {
    return next(error);
  }
};

// POST /api/debts/resend-otp (public customer-facing, rate-limited)
export const resendOtp = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { transactionId, phone } = req.body;
  const validationErrors = [];

  if (typeof transactionId !== 'string' || !transactionId.trim()) {
    validationErrors.push('transactionId is required');
  }
  if (typeof phone !== 'string' || !INDIAN_MOBILE_REGEX.test(phone.trim())) {
    validationErrors.push(
      'phone must be a valid 10-digit Indian mobile number'
    );
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const cleanTxId = transactionId.trim();
  const cleanPhone = phone.trim();

  try {
    const debt = await Debt.findOne({ transactionId: cleanTxId });
    if (!debt || debt.status !== 'pending_confirmation') {
      return res.status(400).json({
        error: 'Unable to resend OTP for the provided details.',
      });
    }

    const customer = await Customer.findOne({
      _id: debt.customerId,
      shopId: debt.shopId,
    });
    if (!customer || customer.phone !== cleanPhone) {
      return res.status(400).json({
        error: 'Unable to resend OTP for the provided details.',
      });
    }

    const shop = await Shop.findById(debt.shopId);
    if (!shop) {
      return res.status(400).json({
        error: 'Unable to resend OTP for the provided details.',
      });
    }

    return await issueOtpForDebt({ debt, customer, shop, res });
  } catch (error) {
    return next(error);
  }
};

// POST /api/debts/confirm (public customer-facing, rate-limited)
export const confirmDebt = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only allow verification fields. Never accept amount, customerId, shopId, dueDate, or status.
  const { transactionId, phone, otp } = req.body;
  const validationErrors = [];

  if (typeof transactionId !== 'string' || !transactionId.trim()) {
    validationErrors.push('transactionId is required');
  }
  if (typeof phone !== 'string' || !INDIAN_MOBILE_REGEX.test(phone.trim())) {
    validationErrors.push(
      'phone must be a valid 10-digit Indian mobile number'
    );
  }
  if (typeof otp !== 'string' || !OTP_REGEX.test(otp.trim())) {
    validationErrors.push('otp must be a 6-digit string');
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const secret = getOtpSecret();
  if (!secret) {
    console.error('Server configuration error: OTP_SECRET/JWT_SECRET is missing');
    return res.status(500).json({
      error: 'OTP service is not properly configured on the server',
    });
  }

  const cleanTxId = transactionId.trim();
  const cleanPhone = phone.trim();
  const cleanOtp = otp.trim();

  try {
    const debt = await Debt.findOne({ transactionId: cleanTxId });
    if (!debt) {
      return res.status(400).json({
        error: 'Invalid transaction details or OTP.',
      });
    }

    const customer = await Customer.findOne({
      _id: debt.customerId,
      shopId: debt.shopId,
    });
    if (!customer || customer.phone !== cleanPhone) {
      return res.status(400).json({
        error: 'Invalid transaction details or OTP.',
      });
    }

    // Do not leak exact debt status before OTP verification
    if (debt.status !== 'pending_confirmation') {
      return res.status(409).json({
        error: 'This debt cannot be confirmed.',
      });
    }

    const otpDoc = await DebtConfirmationOtp.findOne({
      debtId: debt._id,
      customerId: customer._id,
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
        error: 'Maximum verification attempts exceeded. Please request a new OTP.',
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

    const isMatch = verifyOtpHash({
      secret,
      debtId: debt._id,
      customerId: customer._id,
      otp: cleanOtp,
      expectedHash: otpDoc.otpHash,
    });

    if (!isMatch) {
      const updatedOtp = await DebtConfirmationOtp.findOneAndUpdate(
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
          await DebtConfirmationOtp.findByIdAndUpdate(updatedOtp._id, {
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

    // Atomically consume the OTP so concurrent requests cannot reuse it
    const consumedOtp = await DebtConfirmationOtp.findOneAndUpdate(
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

    // Atomically transition only pending_confirmation debts to confirmed
    const confirmedAt = new Date();
    const confirmTransition = buildStatusTransition({
      fromStatus: 'pending_confirmation',
      toStatus: 'confirmed',
      changedAt: confirmedAt,
      changedBy: null,
      method: 'otp_sms',
    });

    const confirmedDebt = await Debt.findOneAndUpdate(
      {
        _id: debt._id,
        shopId: debt.shopId,
        customerId: customer._id,
        status: 'pending_confirmation',
      },
      {
        $set: {
          status: 'confirmed',
          confirmedAt,
          confirmationMethod: 'otp_sms',
        },
        $push: {
          statusHistory: confirmTransition,
        },
      },
      { returnDocument: 'after' }
    );

    if (!confirmedDebt) {
      return res.status(409).json({
        error: 'This debt cannot be confirmed.',
      });
    }

    const shop = await Shop.findById(confirmedDebt.shopId);
    const receipt = await buildReceipt({
      debt: confirmedDebt,
      shop,
      customer,
    });

    return res.status(200).json({
      message: 'Debt confirmed successfully.',
      receipt,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/debts/:id/receipt (shopkeeper protected)
export const getDebtReceipt = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid debt ID format' });
  }

  try {
    const debt = await Debt.findOne({ _id: id, shopId: req.shopId });
    if (!debt) {
      return res.status(404).json({ error: 'Debt not found' });
    }

    if (debt.status !== 'confirmed' && debt.status !== 'settled') {
      return res.status(409).json({
        error: `Receipt is only available for confirmed or settled debts. Current status: ${debt.status}`,
      });
    }

    const [shop, customer] = await Promise.all([
      Shop.findById(req.shopId),
      Customer.findOne({ _id: debt.customerId, shopId: req.shopId }),
    ]);

    if (!shop || !customer) {
      return res.status(404).json({ error: 'Associated shop or customer not found' });
    }

    const receipt = await buildReceipt({ debt, shop, customer });
    return res.status(200).json({ receipt });
  } catch (error) {
    return next(error);
  }
};
