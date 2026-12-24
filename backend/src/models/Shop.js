import mongoose from 'mongoose';
import {
  DEFAULT_SHOP_TIMEZONE,
  isValidIanaTimezone,
} from '../utils/temporalValidation.js';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

const shopSchema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'ownerId is required'],
      unique: true,
    },
    shopName: {
      type: String,
      required: [true, 'Shop name is required'],
      trim: true,
      minlength: [2, 'Shop name must be at least 2 characters long'],
      maxlength: [120, 'Shop name cannot exceed 120 characters'],
    },
    phone: {
      type: String,
      trim: true,
      match: [
        INDIAN_MOBILE_REGEX,
        'Shop phone number must be a valid 10-digit Indian mobile number starting with 6-9',
      ],
    },
    address: {
      type: String,
      trim: true,
      maxlength: [300, 'Address cannot exceed 300 characters'],
    },
    reminderIntervalDays: {
      type: Number,
      default: 3,
      min: [1, 'Reminder interval must be at least 1 day'],
      max: [90, 'Reminder interval cannot exceed 90 days'],
    },
    remindersEnabled: {
      type: Boolean,
      default: true,
    },
    timezone: {
      type: String,
      trim: true,
      default: DEFAULT_SHOP_TIMEZONE,
      validate: {
        validator: isValidIanaTimezone,
        message:
          'Timezone must be a valid IANA timezone identifier (e.g., Asia/Kolkata)',
      },
    },
  },
  {
    timestamps: true,
  }
);

const Shop = mongoose.model('Shop', shopSchema);

export default Shop;
