import mongoose from 'mongoose';

/**
 * Separate coordination collection for standalone MongoDB financial serialization.
 * Completely decoupled from immutable financial event collections (`Payment`,
 * `PaymentReversal`, `Debt`).
 */
const financialOperationLockSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    scope: {
      type: String,
      required: true,
      enum: ['debt'],
      default: 'debt',
    },
    shopId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Shop',
      required: true,
    },
    debtId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Debt',
      required: true,
    },
    ownerToken: {
      type: String,
      default: null,
    },
    fencingToken: {
      type: Number,
      required: true,
      min: 1,
    },
    acquiredAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    versionKey: false,
  }
);

financialOperationLockSchema.index({ expiresAt: 1 });

const FinancialOperationLock = mongoose.model(
  'FinancialOperationLock',
  financialOperationLockSchema
);

export default FinancialOperationLock;
