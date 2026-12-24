import mongoose from 'mongoose';

const passwordResetTokenSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'userId is required'],
    },
    tokenHash: {
      type: String,
      required: [true, 'tokenHash is required'],
      unique: true,
      select: false,
    },
    expiresAt: {
      type: Date,
      required: [true, 'expiresAt is required'],
    },
    status: {
      type: String,
      required: true,
      enum: ['active', 'used', 'invalidated'],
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

passwordResetTokenSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.tokenHash;
    return ret;
  },
});

passwordResetTokenSchema.index({ userId: 1, status: 1 });

const PasswordResetToken = mongoose.model(
  'PasswordResetToken',
  passwordResetTokenSchema
);

export default PasswordResetToken;
