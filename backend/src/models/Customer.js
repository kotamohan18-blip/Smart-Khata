import mongoose from 'mongoose';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const customerSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Customer name is required'],
      trim: true,
      minlength: [2, 'Customer name must be at least 2 characters long'],
      maxlength: [100, 'Customer name cannot exceed 100 characters'],
    },
    phone: {
      type: String,
      required: [true, 'Phone number is required'],
      trim: true,
      match: [
        INDIAN_MOBILE_REGEX,
        'Phone number must be a valid 10-digit Indian mobile number starting with 6-9',
      ],
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      match: [EMAIL_REGEX, 'Please provide a valid email address'],
    },
    shopId: {
      type: mongoose.Schema.Types.ObjectId,
      required: [true, 'shopId is required'],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    phoneVerified: {
      type: Boolean,
      default: false,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    reminderConsent: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

// Compound unique index: prevents duplicate phone numbers within the same shop,
// while allowing different shops to have customers with the same phone number.
customerSchema.index({ shopId: 1, phone: 1 }, { unique: true });

const Customer = mongoose.model('Customer', customerSchema);

export default Customer;
