import mongoose from 'mongoose';

export const REMINDER_JOB_STATUSES = [
  'pending',
  'processing',
  'sent',
  'failed',
  'skipped',
];

export const REMINDER_CHANNELS = ['email', 'sms'];

const reminderJobSchema = new mongoose.Schema(
  {
    idempotencyKey: {
      type: String,
      required: [true, 'idempotencyKey is required'],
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
    transactionId: {
      type: String,
      required: [true, 'transactionId is required'],
      trim: true,
    },
    periodKey: {
      type: String,
      required: [true, 'periodKey is required'],
      trim: true,
    },
    channel: {
      type: String,
      required: [true, 'channel is required'],
      enum: {
        values: REMINDER_CHANNELS,
        message: 'channel must be email or sms',
      },
    },
    status: {
      type: String,
      required: true,
      enum: {
        values: REMINDER_JOB_STATUSES,
        message: 'Invalid reminder job status',
      },
      default: 'pending',
    },
    scheduledFor: {
      type: Date,
      required: [true, 'scheduledFor is required'],
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 3,
      min: 1,
      max: 10,
    },
    nextAttemptAt: {
      type: Date,
      default: () => new Date(),
    },
    lockedAt: {
      type: Date,
      default: null,
    },
    workerId: {
      type: String,
      default: null,
    },
    sentAt: {
      type: Date,
      default: null,
    },
    skippedAt: {
      type: Date,
      default: null,
    },
    skipReason: {
      type: String,
      trim: true,
      maxlength: 200,
    },
    lastError: {
      type: String,
      trim: true,
      maxlength: 300,
    },
    isPermanentFailure: {
      type: Boolean,
      default: false,
    },
    providerName: {
      type: String,
      trim: true,
      maxlength: 64,
    },
    isSimulated: {
      type: Boolean,
      default: false,
    },
    outstandingAmountAtSend: {
      type: Number,
      min: 0,
    },
  },
  {
    timestamps: true,
  }
);

reminderJobSchema.index(
  { shopId: 1, debtId: 1, periodKey: 1 },
  { unique: true }
);
reminderJobSchema.index({ status: 1, nextAttemptAt: 1, lockedAt: 1 });
reminderJobSchema.index({ shopId: 1, createdAt: -1 });

const ReminderJob = mongoose.model('ReminderJob', reminderJobSchema);

export default ReminderJob;
