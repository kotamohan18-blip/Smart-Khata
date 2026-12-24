import mongoose from 'mongoose';
import {
  isNotFutureWithSkew,
  isValidPositiveInrAmount,
} from '../utils/temporalValidation.js';

export const REVERSAL_EFFECTIVE_AT_SOURCES = [
  'recorded_now',
  'user_reported',
];

const IMMUTABLE_ERROR_MESSAGE =
  'PaymentReversal records are append-only and cannot be modified or deleted.';

const paymentReversalSchema = new mongoose.Schema(
  {
    reversalId: {
      type: String,
      required: [true, 'reversalId is required'],
      unique: true,
      trim: true,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Payment',
      required: [true, 'paymentId is required'],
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
    shopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Shop',
      required: [true, 'shopId is required'],
    },
    amount: {
      type: Number,
      required: [true, 'Reversal amount is required'],
      validate: {
        validator: isValidPositiveInrAmount,
        message:
          'Amount must be a positive finite number with at most 2 decimal places',
      },
    },
    reason: {
      type: String,
      required: [true, 'Reversal reason is required'],
      trim: true,
      minlength: [2, 'Reversal reason must be at least 2 characters long'],
      maxlength: [300, 'Reversal reason cannot exceed 300 characters'],
    },
    effectiveAt: {
      type: Date,
      required: [true, 'effectiveAt is required'],
      validate: {
        validator: (value) => isNotFutureWithSkew(value),
        message: 'effectiveAt must be a valid timestamp not in the future',
      },
    },
    effectiveAtSource: {
      type: String,
      required: [true, 'effectiveAtSource is required'],
      enum: {
        values: REVERSAL_EFFECTIVE_AT_SOURCES,
        message:
          'effectiveAtSource must be one of: recorded_now, user_reported',
      },
    },
    idempotencyKey: {
      type: String,
      required: [true, 'Idempotency key is required'],
      trim: true,
      minlength: [1, 'Idempotency key cannot be empty'],
      maxlength: [128, 'Idempotency key cannot exceed 128 characters'],
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'recordedBy is required'],
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

// Prevent updates or deletes through Mongoose query/document APIs (Mongoose 9 async hook).
const blockMutation = async function blockMutation() {
  throw new Error(IMMUTABLE_ERROR_MESSAGE);
};
for (const hook of [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
]) {
  paymentReversalSchema.pre(hook, blockMutation);
}

// Shop-scoped unique idempotency protection for duplicate reversal requests.
paymentReversalSchema.index(
  { shopId: 1, idempotencyKey: 1 },
  { unique: true }
);

// Supports chronological reversal history and over-reversal balance checks per payment.
paymentReversalSchema.index({ shopId: 1, paymentId: 1, createdAt: 1 });

// Supports shop-scoped debt-level reversal fetches for advisory/ML feature extraction.
paymentReversalSchema.index({ shopId: 1, debtId: 1, createdAt: 1 });

const PaymentReversal = mongoose.model(
  'PaymentReversal',
  paymentReversalSchema
);

export default PaymentReversal;
