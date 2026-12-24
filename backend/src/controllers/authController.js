import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Shop from '../models/Shop.js';
import {
  CSRF_COOKIE_NAME,
  clearAuthCookies,
  issueAuthCookies,
  issueCsrfCookie,
} from '../config/cookies.js';
import { signAuthToken } from '../middleware/authMiddleware.js';
import {
  GoogleAuthError,
  verifyGoogleIdToken,
} from '../services/googleAuthService.js';
import { validateShopProfileInput } from '../utils/shopValidation.js';
import { DEFAULT_SHOP_TIMEZONE } from '../utils/temporalValidation.js';

const SALT_ROUNDS = 12;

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

const normalizeDisplayName = (googleName, email) => {
  const candidate = (googleName || '').trim();
  if (candidate.length >= 2) {
    return candidate.slice(0, 100);
  }
  const localPart = (email.split('@')[0] || 'Shopkeeper').trim();
  if (localPart.length >= 2) {
    return localPart.slice(0, 100);
  }
  return 'Shopkeeper';
};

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

const formatShop = (shop) => ({
  id: shop._id,
  ownerId: shop.ownerId,
  shopName: shop.shopName,
  phone: shop.phone || null,
  address: shop.address || null,
  reminderIntervalDays: shop.reminderIntervalDays,
  remindersEnabled: shop.remindersEnabled !== false,
  timezone: shop.timezone || DEFAULT_SHOP_TIMEZONE,
  createdAt: shop.createdAt,
  updatedAt: shop.updatedAt,
});

const supportsTransactions = async () => {
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    return Boolean(hello.setName || hello.msg === 'isdbgrid');
  } catch {
    return false;
  }
};

// POST /api/auth/register
export const register = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Explicitly allow only these fields.
  // role, ownerId, shopId, and passwordHash from req.body are ignored.
  const { name, email, phone, password, shopName, shopPhone, address } =
    req.body;

  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['Name is required and must be a string'],
    });
  }

  if (typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['Email is required and must be a string'],
    });
  }

  if (typeof phone !== 'string' || !phone.trim()) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['Phone number is required and must be a string'],
    });
  }

  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['Password must be at least 8 characters long'],
    });
  }

  if (password.length > 72) {
    return res.status(400).json({
      error: 'Validation failed',
      details: ['Password cannot exceed 72 characters'],
    });
  }

  // Enforce all required shop profile fields consistently.
  const shopValidation = validateShopProfileInput({
    shopName,
    shopPhone,
    address,
  });

  if (shopValidation.errors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: shopValidation.errors,
    });
  }

  try {
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

    // Pre-validate user and shop documents before persisting so invalid
    // shop fields never cause an unnecessary user insert.
    const userDoc = new User({
      name,
      email,
      phone,
      passwordHash,
      role: 'shopkeeper',
    });
    const shopDoc = new Shop({
      ownerId: userDoc._id,
      shopName: shopValidation.values.shopName,
      phone: shopValidation.values.phone,
      address: shopValidation.values.address,
    });

    await userDoc.validate();
    await shopDoc.validate();

    const useTransaction = await supportsTransactions();

    if (useTransaction) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          await userDoc.save({ session });
          await shopDoc.save({ session });
        });
      } finally {
        await session.endSession();
      }
    } else {
      // Standalone MongoDB does not support multi-document transactions.
      // Save user first, then shop; roll back user if shop creation fails.
      await userDoc.save();
      try {
        await shopDoc.save();
      } catch (shopError) {
        await User.findByIdAndDelete(userDoc._id);
        throw shopError;
      }
    }

    const token = signAuthToken({
      userId: userDoc._id,
      shopId: shopDoc._id,
      role: userDoc.role,
      tokenVersion: userDoc.tokenVersion ?? 0,
    });
    const csrfToken = issueAuthCookies(res, token);

    return res.status(201).json({
      csrfToken,
      user: formatUser(userDoc),
      shop: formatShop(shopDoc),
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/auth/login
export const login = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { email, password } = req.body;

  if (
    typeof email !== 'string' ||
    !email.trim() ||
    typeof password !== 'string' ||
    !password
  ) {
    return res.status(400).json({
      error: 'Email and password are required',
    });
  }

  try {
    const user = await User.findOne({
      email: email.trim().toLowerCase(),
    }).select('+passwordHash');

    if (!user || !user.passwordHash) {
      return res.status(401).json({
        error: 'Invalid email or password',
      });
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
    if (!isPasswordValid) {
      return res.status(401).json({
        error: 'Invalid email or password',
      });
    }

    const shop = await Shop.findOne({ ownerId: user._id });
    if (!shop) {
      return res.status(500).json({
        error: 'Associated shop account could not be found',
      });
    }

    const token = signAuthToken({
      userId: user._id,
      shopId: shop._id,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    });
    const csrfToken = issueAuthCookies(res, token);

    return res.status(200).json({
      csrfToken,
      user: formatUser(user),
      shop: formatShop(shop),
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/auth/me
export const getMe = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const [user, shop] = await Promise.all([
      User.findById(req.userId),
      Shop.findOne({ _id: req.shopId, ownerId: req.userId }),
    ]);

    if (!user || !shop) {
      return res.status(404).json({
        error: 'Account not found',
      });
    }

    const csrfToken =
      (req.cookies && req.cookies[CSRF_COOKIE_NAME]) || issueCsrfCookie(res);

    return res.status(200).json({
      csrfToken,
      user: formatUser(user),
      shop: formatShop(shop),
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/auth/logout
export const logout = (req, res) => {
  clearAuthCookies(res);
  return res.status(200).json({
    message: 'Logged out successfully.',
  });
};

// GET /api/auth/csrf
export const getCsrfToken = (req, res) => {
  const csrfToken = issueCsrfCookie(res);
  return res.status(200).json({ csrfToken });
};

// POST /api/auth/google
export const googleLogin = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only accept the Google ID token; never trust email or sub from req.body.
  const { idToken } = req.body;

  try {
    const verified = await verifyGoogleIdToken(idToken);

    // Strictly look up by verified googleSub only.
    // Never match by Google email and never auto-create accounts.
    const user = await User.findOne({ googleSub: verified.sub });
    if (!user) {
      return res.status(404).json({
        error:
          'This Google account is not linked to any Smart Khata account. Please sign in with your email and password, then link Google from Account Settings.',
        code: 'GOOGLE_ACCOUNT_NOT_LINKED',
      });
    }

    const shop = await Shop.findOne({ ownerId: user._id });
    if (!shop) {
      return res.status(500).json({
        error: 'Associated shop account could not be found',
      });
    }

    const token = signAuthToken({
      userId: user._id,
      shopId: shop._id,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    });
    const csrfToken = issueAuthCookies(res, token);

    return res.status(200).json({
      csrfToken,
      user: formatUser(user),
      shop: formatShop(shop),
    });
  } catch (error) {
    if (error instanceof GoogleAuthError) {
      return res.status(error.status).json({
        error: error.message,
        code: error.code,
      });
    }
    return next(error);
  }
};

// POST /api/auth/google/link (protected by requireAuth)
export const linkGoogleAccount = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only accept idToken and currentPassword.
  // Never trust client-supplied email, sub, userId, or shopId.
  const { idToken, currentPassword } = req.body;

  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({
      error: 'Current Smart Khata password is required to link a Google account.',
    });
  }

  if (typeof idToken !== 'string' || !idToken.trim()) {
    return res.status(400).json({
      error: 'Google ID token is required.',
    });
  }

  try {
    const user = await User.findById(req.userId).select('+passwordHash');
    if (!user) {
      return res.status(404).json({
        error: 'Account not found',
      });
    }

    if (!user.passwordHash) {
      return res.status(400).json({
        error:
          'This account uses Google Sign-In only and does not have a password set.',
      });
    }

    const isPasswordValid = await bcrypt.compare(
      currentPassword,
      user.passwordHash
    );
    if (!isPasswordValid) {
      return res.status(401).json({
        error: 'Incorrect password. Please enter your current Smart Khata password.',
      });
    }

    const verified = await verifyGoogleIdToken(idToken);

    if (user.googleSub) {
      if (user.googleSub === verified.sub) {
        return res.status(409).json({
          error: 'This Google account is already linked to your Smart Khata account.',
        });
      }
      return res.status(409).json({
        error:
          'Another Google account is already linked to this Smart Khata account.',
      });
    }

    const existingLinkedUser = await User.findOne({
      googleSub: verified.sub,
      _id: { $ne: user._id },
    });
    if (existingLinkedUser) {
      return res.status(409).json({
        error:
          'This Google account is already linked to another Smart Khata account.',
      });
    }

    // Only update googleSub and informational googleEmail.
    // Never overwrite primary email or passwordHash.
    const [updatedUser, shop] = await Promise.all([
      User.findByIdAndUpdate(
        user._id,
        {
          $set: {
            googleSub: verified.sub,
            googleEmail: verified.email,
          },
        },
        { returnDocument: 'after', runValidators: true }
      ),
      Shop.findOne({ _id: req.shopId, ownerId: user._id }),
    ]);

    return res.status(200).json({
      message: 'Google account linked successfully.',
      user: formatUser(updatedUser),
      shop: formatShop(shop),
    });
  } catch (error) {
    if (error instanceof GoogleAuthError) {
      return res.status(error.status).json({
        error: error.message,
        code: error.code,
      });
    }
    return next(error);
  }
};

// POST /api/auth/google/register
export const googleRegister = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only accept idToken and shop profile fields.
  // Never trust email, sub, name, role, ownerId, shopId, or passwordHash from the client.
  const { idToken, shopName, shopPhone, address } = req.body;

  const validationErrors = [];
  if (typeof idToken !== 'string' || !idToken.trim()) {
    validationErrors.push('Google ID token is required');
  }

  const shopValidation = validateShopProfileInput({
    shopName,
    shopPhone,
    address,
  });
  validationErrors.push(...shopValidation.errors);

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  try {
    const verified = await verifyGoogleIdToken(idToken);

    // 1. Check if this Google subject is already linked to any account.
    const existingBySub = await User.findOne({ googleSub: verified.sub });
    if (existingBySub) {
      return res.status(409).json({
        error:
          'This Google account is already registered with Smart Khata. Please sign in with Google instead.',
        code: 'GOOGLE_ACCOUNT_ALREADY_REGISTERED',
      });
    }

    // 2. Check if the verified Google email already belongs to an existing account.
    //    Never auto-link based on email equality.
    const existingByEmail = await User.findOne({ email: verified.email });
    if (existingByEmail) {
      return res.status(409).json({
        error:
          'An account with this email already exists. Please sign in with your existing credentials and link Google in Account Settings.',
        code: 'EMAIL_ALREADY_EXISTS',
      });
    }

    const userDoc = new User({
      name: normalizeDisplayName(verified.name, verified.email),
      email: verified.email,
      role: 'shopkeeper',
      googleSub: verified.sub,
      googleEmail: verified.email,
      emailVerified: true,
      tokenVersion: 0,
    });

    const shopDoc = new Shop({
      ownerId: userDoc._id,
      shopName: shopValidation.values.shopName,
      phone: shopValidation.values.phone,
      address: shopValidation.values.address,
    });

    await userDoc.validate();
    await shopDoc.validate();

    const useTransaction = await supportsTransactions();

    if (useTransaction) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          await userDoc.save({ session });
          await shopDoc.save({ session });
        });
      } finally {
        await session.endSession();
      }
    } else {
      await userDoc.save();
      try {
        await shopDoc.save();
      } catch (shopError) {
        await User.findByIdAndDelete(userDoc._id);
        throw shopError;
      }
    }

    const token = signAuthToken({
      userId: userDoc._id,
      shopId: shopDoc._id,
      role: userDoc.role,
      tokenVersion: userDoc.tokenVersion ?? 0,
    });
    const csrfToken = issueAuthCookies(res, token);

    return res.status(201).json({
      csrfToken,
      user: formatUser(userDoc),
      shop: formatShop(shopDoc),
    });
  } catch (error) {
    if (error instanceof GoogleAuthError) {
      return res.status(error.status).json({
        error: error.message,
        code: error.code,
      });
    }
    return next(error);
  }
};
