import mongoose from 'mongoose';
import { DEBT_STATUSES } from './Debt.js';

export const DISPUTE_EVENT_TYPES = [
  'customer_dispute',
  'shopkeeper_resolve_confirm',
  'shopkeeper_resolve_cancel',
  'shopkeeper_cancel',
];

export const DISPUTE_ACTOR_TYPES = ['customer', 'shopkeeper'];

const IMMUTABLE_ERROR_MESSAGE =
  'DebtDisputeEvent records are append-only and cannot be modified or deleted.';

const debtDisputeEventSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: [true, 'eventId is required'],
      unique: true,
      trim: true,
    },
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
    transactionId: {
      type: String,
      required: [true, 'transactionId is required'],
      trim: true,
    },
    eventType: {
      type: String,
      required: [true, 'eventType is required'],
      enum: {
        values: DISPUTE_EVENT_TYPES,
        message: 'Invalid dispute eventType',
      },
    },
    previousStatus: {
      type: String,
      required: [true, 'previousStatus is required'],
      enum: {
        values: DEBT_STATUSES,
        message: 'Invalid previousStatus',
      },
    },
    newStatus: {
      type: String,
      required: [true, 'newStatus is required'],
      enum: {
        values: DEBT_STATUSES,
        message: 'Invalid newStatus',
      },
    },
    reason: {
      type: String,
      required: [true, 'Reason is required'],
      trim: true,
      minlength: [2, 'Reason must be at least 2 characters long'],
      maxlength: [300, 'Reason cannot exceed 300 characters'],
    },
    details: {
      type: String,
      trim: true,
      maxlength: [500, 'Details cannot exceed 500 characters'],
    },
    actorType: {
      type: String,
      required: [true, 'actorType is required'],
      enum: {
        values: DISPUTE_ACTOR_TYPES,
        message: 'Invalid actorType',
      },
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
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
  'findByIdAndUpdate',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findByIdAndDelete',
  'findOneAndRemove',
  'findByIdAndRemove',
]) {
  debtDisputeEventSchema.pre(hook, blockMutation);
}

debtDisputeEventSchema.index({ shopId: 1, debtId: 1, createdAt: 1 });
debtDisputeEventSchema.index({ shopId: 1, createdAt: -1 });

const DebtDisputeEvent = mongoose.model(
  'DebtDisputeEvent',
  debtDisputeEventSchema
);

export default DebtDisputeEvent;
