import mongoose from 'mongoose';
import { isValidPositiveInrAmount } from '../utils/temporalValidation.js';

export const DEBT_STATUSES = [
  'pending_confirmation',
  'confirmed',
  'disputed',
  'settled',
  'cancelled',
];

export const SETTLED_AT_SOURCES = ['recorded_now', 'user_reported', 'unknown'];

const statusHistoryEntrySchema = new mongoose.Schema(
  {
    fromStatus: {
      type: String,
      enum: [...DEBT_STATUSES, null],
      default: null,
    },
    toStatus: {
      type: String,
      required: [true, 'toStatus is required'],
      enum: {
        values: DEBT_STATUSES,
        message: 'Invalid debt status',
      },
    },
    changedAt: {
      type: Date,
      required: [true, 'changedAt is required'],
    },
    changedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    method: {
      type: String,
      trim: true,
      maxlength: [64, 'Transition method cannot exceed 64 characters'],
      default: null,
    },
  },
  { _id: false }
);

/**
 * Build a validated append-only status transition record.
 * Returns null if `fromStatus === toStatus` so unchanged statuses never log duplicates.
 */
export const buildStatusTransition = ({
  fromStatus = null,
  toStatus,
  changedAt = new Date(),
  changedBy = null,
  method = null,
}) => {
  if (fromStatus === toStatus) {
    return null;
  }
  return {
    fromStatus,
    toStatus,
    changedAt,
    changedBy: changedBy ?? null,
    method: method ?? null,
  };
};

const debtSchema = new mongoose.Schema(
  {
    transactionId: {
      type: String,
      required: [true, 'transactionId is required'],
      unique: true,
      trim: true,
    },
    shopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Shop',
      required: [true, 'shopId is required'],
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
    description: {
      type: String,
      required: [true, 'Description is required'],
      trim: true,
      minlength: [2, 'Description must be at least 2 characters long'],
      maxlength: [500, 'Description cannot exceed 500 characters'],
    },
    dueDate: {
      type: Date,
      required: [true, 'Due date is required'],
    },
    status: {
      type: String,
      required: true,
      enum: {
        values: DEBT_STATUSES,
        message: 'Invalid debt status',
      },
      default: 'pending_confirmation',
    },
    confirmedAt: {
      type: Date,
    },
    confirmationMethod: {
      type: String,
      enum: ['otp_sms'],
    },
    settledAt: {
      type: Date,
      validate: {
        validator(value) {
          if (value === undefined || value === null) return true;
          if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
            return false;
          }
          if (this.createdAt instanceof Date && Number.isFinite(this.createdAt.getTime())) {
            return value.getTime() >= this.createdAt.getTime();
          }
          return true;
        },
        message: 'settledAt must be a valid timestamp not earlier than createdAt',
      },
    },
    settledRecordedAt: {
      type: Date,
    },
    settledAtSource: {
      type: String,
      enum: {
        values: SETTLED_AT_SOURCES,
        message: 'settledAtSource must be one of: recorded_now, user_reported, unknown',
      },
    },
    statusHistory: {
      type: [statusHistoryEntrySchema],
      default: undefined,
    },
    lastLockFencingToken: {
      type: Number,
      min: [1, 'lastLockFencingToken must be at least 1'],
    },
    txRevision: {
      type: Number,
      default: 0,
      min: [0, 'txRevision cannot be negative'],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'createdBy is required'],
    },
  },
  {
    timestamps: true,
  }
);

// Supports fast per-shop debt listing sorted newest first
debtSchema.index({ shopId: 1, createdAt: -1 });

const Debt = mongoose.model('Debt', debtSchema);

export default Debt;
