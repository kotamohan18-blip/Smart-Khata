import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { AUTH_COOKIE_NAME } from '../config/cookies.js';
import User from '../models/User.js';
import Shop from '../models/Shop.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.trim().length === 0) {
    return null;
  }
  return secret;
};

export const signAuthToken = ({ userId, shopId, role, tokenVersion = 0 }) => {
  const secret = getJwtSecret();
  if (!secret) {
    const err = new Error('JWT_SECRET is not configured on the server');
    err.statusCode = 500;
    throw err;
  }

  return jwt.sign(
    {
      sub: String(userId),
      shopId: String(shopId),
      role,
      tv: tokenVersion,
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    }
  );
};

export const requireAuth = async (req, res, next) => {
  const secret = getJwtSecret();
  if (!secret) {
    console.error('Server configuration error: JWT_SECRET is missing');
    return res.status(500).json({
      error: 'Authentication is not properly configured on the server',
    });
  }

  const token =
    req.cookies && typeof req.cookies[AUTH_COOKIE_NAME] === 'string'
      ? req.cookies[AUTH_COOKIE_NAME].trim()
      : '';
  if (!token) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in.',
    });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        error: 'Authentication token has expired. Please log in again.',
      });
    }
    return res.status(401).json({
      error: 'Invalid authentication token.',
    });
  }

  if (
    !decoded ||
    !OBJECT_ID_HEX_REGEX.test(String(decoded.sub || '')) ||
    !OBJECT_ID_HEX_REGEX.test(String(decoded.shopId || ''))
  ) {
    return res.status(401).json({
      error: 'Invalid authentication token.',
    });
  }

  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
  }

  try {
    const user = await User.findById(decoded.sub);
    if (!user) {
      return res.status(401).json({
        error: 'Invalid authentication token.',
      });
    }

    // Backward compatibility: existing JWTs issued before tokenVersion
    // have no `tv` claim and are treated as version 0.
    const tokenVersion = decoded.tv === undefined ? 0 : decoded.tv;
    const currentVersion = user.tokenVersion ?? 0;

    if (
      !Number.isInteger(tokenVersion) ||
      tokenVersion < 0 ||
      tokenVersion !== currentVersion
    ) {
      return res.status(401).json({
        error: 'Authentication token has been revoked. Please log in again.',
      });
    }

    const shop = await Shop.findOne({
      _id: decoded.shopId,
      ownerId: user._id,
    });
    if (!shop) {
      return res.status(401).json({
        error: 'Invalid authentication token.',
      });
    }

    req.userId = user._id;
    req.shopId = shop._id;
    return next();
  } catch (error) {
    return next(error);
  }
};
