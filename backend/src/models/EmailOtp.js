import mongoose from 'mongoose';

export const EMAIL_OTP_PURPOSES = [
  'recovery_email_verification',
  'password_reset',
];
export const EMAIL_OTP_STATUSES = ['active', 'used', 'invalidated', 'locked'];

const emailOtpSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'userId is required'],
    },
    purpose: {
      type: String,
      required: [true, 'purpose is required'],
      enum: EMAIL_OTP_PURPOSES,
    },
    targetEmail: {
      type: String,
      required: [true, 'targetEmail is required'],
      lowercase: true,
      trim: true,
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
      enum: EMAIL_OTP_STATUSES,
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

emailOtpSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.otpHash;
    return ret;
  },
});

emailOtpSchema.index({ userId: 1, purpose: 1, createdAt: -1 });

const EmailOtp = mongoose.model('EmailOtp', emailOtpSchema);

export default EmailOtp;
