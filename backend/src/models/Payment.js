import mongoose from 'mongoose';
import {
  isNotFutureWithSkew,
  isValidPositiveInrAmount,
} from '../utils/temporalValidation.js';

export const PAYMENT_METHODS = ['cash', 'upi', 'bank_transfer', 'other'];
export const PAYMENT_STATUSES = ['completed', 'reversed'];
export const PAID_AT_SOURCES = [
  'recorded_now',
  'user_reported',
  'legacy_unknown',
];

const paymentSchema = new mongoose.Schema(
  {
    paymentId: {
      type: String,
      required: [true, 'paymentId is required'],
      unique: true,
      trim: true,
    },
    shopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Shop',
      required: [true, 'shopId is required'],
    },
    debtId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Debt',
      required: [true, 'debtId is required'],
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: [true, 'customerId is required'],
    },
    amount: {
      type: Number,
      required: [true, 'Amount is required'],
      validate: {
        validator: isValidPositiveInrAmount,
        message:
          'Amount must be a positive finite number with at most 2 decimal places',
      },
    },
    paidAt: {
      type: Date,
      validate: {
        validator: (value) => value === undefined || value === null || isNotFutureWithSkew(value),
        message: 'paidAt must be a valid timestamp not in the future',
      },
    },
    paidAtSource: {
      type: String,
      enum: {
        values: PAID_AT_SOURCES,
        message:
          'paidAtSource must be one of: recorded_now, user_reported, legacy_unknown',
      },
      default: 'legacy_unknown',
    },
    paymentMethod: {
      type: String,
      required: [true, 'Payment method is required'],
      enum: {
        values: PAYMENT_METHODS,
        message: 'paymentMethod must be one of: cash, upi, bank_transfer, other',
      },
    },
    note: {
      type: String,
      trim: true,
      maxlength: [300, 'Note cannot exceed 300 characters'],
    },
    status: {
      type: String,
      required: true,
      enum: {
        values: PAYMENT_STATUSES,
        message: 'Invalid payment status',
      },
      default: 'completed',
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: [128, 'Idempotency key cannot exceed 128 characters'],
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'recordedBy is required'],
    },
  },
  {
    timestamps: true,
  }
);

// Prevent duplicate submissions when a client supplies the same idempotencyKey within a shop.
paymentSchema.index(
  { shopId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  }
);

// Supports fast per-shop and per-debt payment history queries sorted newest first.
paymentSchema.index({ shopId: 1, createdAt: -1 });
paymentSchema.index({ shopId: 1, debtId: 1, createdAt: -1 });

const Payment = mongoose.model('Payment', paymentSchema);

export default Payment;
