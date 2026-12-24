import mongoose from 'mongoose';

export const OTP_STATUSES = ['active', 'used', 'invalidated', 'locked'];

const debtConfirmationOtpSchema = new mongoose.Schema(
  {
    debtId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Debt',
      required: [true, 'debtId is required'],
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
    otpHash: {
      type: String,
      required: [true, 'otpHash is required'],
      select: false,
    },
    expiresAt: {
      type: Date,
      required: [true, 'expiresAt is required'],
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
    },
    status: {
      type: String,
      required: true,
      enum: OTP_STATUSES,
      default: 'active',
    },
    usedAt: {
      type: Date,
    },
  },
  {
    timestamps: true,
  }
);

debtConfirmationOtpSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.otpHash;
    return ret;
  },
});

debtConfirmationOtpSchema.index({ debtId: 1, customerId: 1, status: 1, createdAt: -1 });
debtConfirmationOtpSchema.index({ debtId: 1, createdAt: -1 });

const DebtConfirmationOtp = mongoose.model(
  'DebtConfirmationOtp',
  debtConfirmationOtpSchema
);

export default DebtConfirmationOtp;
