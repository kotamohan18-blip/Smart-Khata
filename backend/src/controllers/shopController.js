import mongoose from 'mongoose';
import Shop from '../models/Shop.js';
import { getShopDashboardSummary } from '../services/ledgerService.js';
import { validateShopProfileInput } from '../utils/shopValidation.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  isValidIanaTimezone,
} from '../utils/temporalValidation.js';

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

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

// PATCH /api/shops/me (protected by requireAuth)
export const updateMyShop = async (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
  }

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only allow updating shop profile fields on the authenticated owner's shop.
  // Never accept ownerId, shopId, userId, email, or googleSub from req.body.
  const {
    shopName,
    phone,
    shopPhone,
    address,
    timezone,
    reminderIntervalDays,
    remindersEnabled,
  } = req.body;
  const resolvedPhone = shopPhone !== undefined ? shopPhone : phone;

  const { errors, values } = validateShopProfileInput({
    shopName,
    shopPhone: resolvedPhone,
    address,
  });

  if (timezone !== undefined) {
    if (!isValidIanaTimezone(timezone)) {
      errors.push(
        'Shop timezone must be a valid IANA timezone identifier (e.g., Asia/Kolkata)'
      );
    }
  }

  if (reminderIntervalDays !== undefined) {
    if (
      typeof reminderIntervalDays !== 'number' ||
      !Number.isInteger(reminderIntervalDays) ||
      reminderIntervalDays < 1 ||
      reminderIntervalDays > 90
    ) {
      errors.push(
        'Reminder interval must be a whole number between 1 and 90 days'
      );
    }
  }

  if (remindersEnabled !== undefined && typeof remindersEnabled !== 'boolean') {
    errors.push('remindersEnabled must be a boolean');
  }

  if (errors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: errors,
    });
  }

  try {
    const updateSet = {
      shopName: values.shopName,
      phone: values.phone,
      address: values.address,
    };
    if (timezone !== undefined) {
      updateSet.timezone = timezone;
    }
    if (reminderIntervalDays !== undefined) {
      updateSet.reminderIntervalDays = reminderIntervalDays;
    }
    if (remindersEnabled !== undefined) {
      updateSet.remindersEnabled = remindersEnabled;
    }

    const updatedShop = await Shop.findOneAndUpdate(
      { _id: req.shopId, ownerId: req.userId },
      { $set: updateSet },
      { returnDocument: 'after', runValidators: true }
    );

    if (!updatedShop) {
      return res.status(404).json({
        error: 'Shop not found',
      });
    }

    return res.status(200).json({
      message: 'Shop profile updated successfully.',
      shop: formatShop(updatedShop),
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/shops/me/dashboard (protected by requireAuth)
export const getMyShopDashboard = async (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
  }

  try {
    const dashboard = await getShopDashboardSummary({ shopId: req.shopId });
    return res.status(200).json(dashboard);
  } catch (error) {
    return next(error);
  }
};
