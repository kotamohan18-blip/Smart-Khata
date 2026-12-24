import crypto from 'node:crypto';
import mongoose from 'mongoose';
import {
  shouldFailClosedWithoutTransactions,
  supportsTransactions,
} from '../config/db.js';
import Customer from '../models/Customer.js';
import Debt, { buildStatusTransition } from '../models/Debt.js';
import DebtDisputeEvent from '../models/DebtDisputeEvent.js';
import { calculateDebtEffectiveBalance } from '../services/balanceService.js';
import {
  FinancialLockError,
  withDebtFinancialLock,
} from '../utils/financialLock.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const MAX_EVENT_ID_RETRIES = 3;

class HttpError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const ensureDatabaseConnected = (res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
    return false;
  }
  return true;
};

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const generateDisputeEventId = () => {
  const datePart = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const randomPart = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `DSP-${datePart}-${randomPart}`;
};

const createDisputeEventWithRetry = async (payload, session = null) => {
  for (let attempt = 1; attempt <= MAX_EVENT_ID_RETRIES; attempt += 1) {
    try {
      const doc = new DebtDisputeEvent({
        ...payload,
        eventId: generateDisputeEventId(),
      });
      await doc.save(session ? { session } : undefined);
      return doc;
    } catch (error) {
      const isEventIdCollision =
        error.code === 11000 && error.keyPattern && error.keyPattern.eventId;
      if (isEventIdCollision && attempt < MAX_EVENT_ID_RETRIES) {
        continue;
      }
      if (isEventIdCollision) {
        throw new HttpError(
          409,
          'Could not generate a unique dispute event ID. Please try again.'
        );
      }
      throw error;
    }
  }
};

const runSerializedDebtMutation = async ({ shopId, debtId, fn }) => {
  const useTransaction = await supportsTransactions();

  if (useTransaction) {
    const session = await mongoose.startSession();
    let outcome;
    try {
      await session.withTransaction(async () => {
        outcome = await fn(session, null);
      });
    } finally {
      await session.endSession();
    }
    return outcome;
  }

  if (shouldFailClosedWithoutTransactions()) {
    throw new HttpError(
      503,
      'MongoDB multi-document transactions are required for financial writes but are unavailable on this deployment.'
    );
  }

  return withDebtFinancialLock({ shopId, debtId }, (lockHandle) =>
    fn(null, lockHandle)
  );
};

// POST /api/debts/dispute (public customer-facing, rate-limited)
export const submitCustomerDispute = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { transactionId, phone, reason, details } = req.body;
  const validationErrors = [];

  if (typeof transactionId !== 'string' || !transactionId.trim()) {
    validationErrors.push('transactionId is required');
  }
  if (typeof phone !== 'string' || !INDIAN_MOBILE_REGEX.test(phone.trim())) {
    validationErrors.push(
      'phone must be a valid 10-digit Indian mobile number'
    );
  }

  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanReason) {
    validationErrors.push('Dispute reason is required');
  } else if (cleanReason.length < 2) {
    validationErrors.push('Dispute reason must be at least 2 characters long');
  } else if (cleanReason.length > 300) {
    validationErrors.push('Dispute reason cannot exceed 300 characters');
  }

  let cleanDetails;
  if (details !== undefined && details !== null) {
    if (typeof details !== 'string') {
      validationErrors.push('Supporting details must be a string');
    } else if (details.trim().length > 500) {
      validationErrors.push('Supporting details cannot exceed 500 characters');
    } else if (details.trim().length > 0) {
      cleanDetails = details.trim();
    }
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const cleanTxId = transactionId.trim();
  const cleanPhone = phone.trim();

  try {
    // Look up debt & verify registered customer phone without leaking cross-shop/existence details
    const debtRef = await Debt.findOne({ transactionId: cleanTxId })
      .select('_id shopId customerId status')
      .lean();

    if (!debtRef) {
      return res.status(400).json({
        error: 'Unable to submit dispute for the provided details.',
      });
    }

    const customer = await Customer.findOne({
      _id: debtRef.customerId,
      shopId: debtRef.shopId,
    })
      .select('_id phone')
      .lean();

    if (!customer || customer.phone !== cleanPhone) {
      return res.status(400).json({
        error: 'Unable to submit dispute for the provided details.',
      });
    }

    const outcome = await runSerializedDebtMutation({
      shopId: debtRef.shopId,
      debtId: debtRef._id,
      fn: async (session, lockHandle) => {
        const debtQuery = Debt.findOne({
          _id: debtRef._id,
          shopId: debtRef.shopId,
        });
        if (session) debtQuery.session(session);
        const currentDebt = await debtQuery;

        if (!currentDebt) {
          throw new HttpError(
            400,
            'Unable to submit dispute for the provided details.'
          );
        }

        if (
          currentDebt.status !== 'pending_confirmation' &&
          currentDebt.status !== 'confirmed'
        ) {
          throw new HttpError(
            400,
            'Unable to submit dispute for the provided details.'
          );
        }

        const previousStatus = currentDebt.status;
        const eventNow = new Date();
        const transition = buildStatusTransition({
          fromStatus: previousStatus,
          toStatus: 'disputed',
          changedAt: eventNow,
          changedBy: null,
          method: 'customer_dispute',
        });

        if (lockHandle) {
          await lockHandle.assertOwned();
        }

        const updateFilter = {
          _id: currentDebt._id,
          shopId: debtRef.shopId,
          status: previousStatus,
        };
        if (lockHandle) {
          updateFilter.$or = [
            { lastLockFencingToken: { $exists: false } },
            { lastLockFencingToken: { $lt: lockHandle.fencingToken } },
          ];
        }

        const setFields = { status: 'disputed' };
        if (lockHandle) {
          setFields.lastLockFencingToken = lockHandle.fencingToken;
        }

        const updatedDebt = await Debt.findOneAndUpdate(
          updateFilter,
          {
            $set: setFields,
            $inc: { txRevision: 1 },
            ...(transition ? { $push: { statusHistory: transition } } : {}),
          },
          { session: session || undefined, returnDocument: 'after' }
        );

        if (!updatedDebt) {
          throw new HttpError(
            409,
            'Debt state changed concurrently. Please try again.'
          );
        }

        const disputeEvent = await createDisputeEventWithRetry(
          {
            debtId: updatedDebt._id,
            shopId: updatedDebt.shopId,
            customerId: updatedDebt.customerId,
            transactionId: updatedDebt.transactionId,
            eventType: 'customer_dispute',
            previousStatus,
            newStatus: 'disputed',
            reason: cleanReason,
            details: cleanDetails,
            actorType: 'customer',
            actorId: null,
          },
          session
        );

        return {
          transactionId: updatedDebt.transactionId,
          status: updatedDebt.status,
          eventId: disputeEvent.eventId,
          createdAt: disputeEvent.createdAt,
        };
      },
    });

    return res.status(200).json({
      message:
        'Dispute submitted. The shopkeeper will review this credit entry. Submitting a dispute does not erase the debt or record a payment.',
      dispute: outcome,
    });
  } catch (error) {
    if (error instanceof FinancialLockError || error instanceof HttpError) {
      return res.status(error.status).json({ error: error.message });
    }
    return next(error);
  }
};

// GET /api/debts/:id/disputes (shopkeeper protected)
export const getDebtDisputes = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid debt ID format' });
  }

  try {
    const debt = await Debt.findOne({ _id: id, shopId: req.shopId })
      .select('_id transactionId status')
      .lean();
    if (!debt) {
      return res.status(404).json({ error: 'Debt not found' });
    }

    const events = await DebtDisputeEvent.find({
      shopId: req.shopId,
      debtId: debt._id,
    })
      .sort({ createdAt: 1, _id: 1 })
      .populate('actorId', 'name email')
      .lean();

    return res.status(200).json({
      debtId: debt._id,
      transactionId: debt.transactionId,
      status: debt.status,
      count: events.length,
      events,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/debts/:id/resolve-dispute (shopkeeper protected)
export const resolveDebtDispute = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid debt ID format' });
  }

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { resolution, reason } = req.body;
  const validationErrors = [];

  if (resolution !== 'confirmed' && resolution !== 'cancelled') {
    validationErrors.push(
      'resolution must be either "confirmed" or "cancelled"'
    );
  }

  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanReason) {
    validationErrors.push('Resolution reason is required');
  } else if (cleanReason.length < 2) {
    validationErrors.push('Resolution reason must be at least 2 characters long');
  } else if (cleanReason.length > 300) {
    validationErrors.push('Resolution reason cannot exceed 300 characters');
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  try {
    const outcome = await runSerializedDebtMutation({
      shopId: req.shopId,
      debtId: id,
      fn: async (session, lockHandle) => {
        const debtQuery = Debt.findOne({ _id: id, shopId: req.shopId });
        if (session) debtQuery.session(session);
        const debt = await debtQuery;

        if (!debt) {
          throw new HttpError(404, 'Debt not found');
        }

        if (debt.status !== 'disputed') {
          throw new HttpError(
            409,
            `Only disputed debts can be resolved. Current status: ${debt.status}`
          );
        }

        const balance = await calculateDebtEffectiveBalance({
          shopId: req.shopId,
          debt,
          session,
        });

        if (
          resolution === 'cancelled' &&
          balance.internal.totalPaidPaise > 0
        ) {
          throw new HttpError(
            409,
            'Cannot cancel a debt that has active effective payments. Reverse all payments first.'
          );
        }

        const eventNow = new Date();
        const method =
          resolution === 'confirmed'
            ? 'dispute_resolved_confirmed'
            : 'dispute_resolved_cancelled';
        const transition = buildStatusTransition({
          fromStatus: 'disputed',
          toStatus: resolution,
          changedAt: eventNow,
          changedBy: req.userId,
          method,
        });

        if (lockHandle) {
          await lockHandle.assertOwned();
        }

        const updateFilter = {
          _id: debt._id,
          shopId: req.shopId,
          status: 'disputed',
        };
        if (lockHandle) {
          updateFilter.$or = [
            { lastLockFencingToken: { $exists: false } },
            { lastLockFencingToken: { $lt: lockHandle.fencingToken } },
          ];
        }

        const setFields = { status: resolution };
        if (lockHandle) {
          setFields.lastLockFencingToken = lockHandle.fencingToken;
        }

        const updatedDebt = await Debt.findOneAndUpdate(
          updateFilter,
          {
            $set: setFields,
            $inc: { txRevision: 1 },
            ...(transition ? { $push: { statusHistory: transition } } : {}),
          },
          { session: session || undefined, returnDocument: 'after' }
        );

        if (!updatedDebt) {
          throw new HttpError(
            409,
            'Debt state changed concurrently. Please retry.'
          );
        }

        const event = await createDisputeEventWithRetry(
          {
            debtId: updatedDebt._id,
            shopId: updatedDebt.shopId,
            customerId: updatedDebt.customerId,
            transactionId: updatedDebt.transactionId,
            eventType:
              resolution === 'confirmed'
                ? 'shopkeeper_resolve_confirm'
                : 'shopkeeper_resolve_cancel',
            previousStatus: 'disputed',
            newStatus: resolution,
            reason: cleanReason,
            actorType: 'shopkeeper',
            actorId: req.userId,
          },
          session
        );

        return {
          debt: updatedDebt,
          event,
          balance: balance.public,
        };
      },
    });

    return res.status(200).json({
      message: `Dispute resolved as ${resolution}.`,
      ...outcome,
    });
  } catch (error) {
    if (error instanceof FinancialLockError || error instanceof HttpError) {
      return res.status(error.status).json({ error: error.message });
    }
    return next(error);
  }
};

// POST /api/debts/:id/cancel (shopkeeper protected)
export const cancelDebt = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid debt ID format' });
  }

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  const { reason } = req.body;
  const validationErrors = [];
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';

  if (!cleanReason) {
    validationErrors.push('Cancellation reason is required');
  } else if (cleanReason.length < 2) {
    validationErrors.push('Cancellation reason must be at least 2 characters long');
  } else if (cleanReason.length > 300) {
    validationErrors.push('Cancellation reason cannot exceed 300 characters');
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  try {
    const outcome = await runSerializedDebtMutation({
      shopId: req.shopId,
      debtId: id,
      fn: async (session, lockHandle) => {
        const debtQuery = Debt.findOne({ _id: id, shopId: req.shopId });
        if (session) debtQuery.session(session);
        const debt = await debtQuery;

        if (!debt) {
          throw new HttpError(404, 'Debt not found');
        }

        if (
          debt.status !== 'pending_confirmation' &&
          debt.status !== 'confirmed'
        ) {
          throw new HttpError(
            409,
            `Only pending_confirmation or confirmed debts can be cancelled directly. Current status: ${debt.status}`
          );
        }

        const balance = await calculateDebtEffectiveBalance({
          shopId: req.shopId,
          debt,
          session,
        });

        if (balance.internal.totalPaidPaise > 0) {
          throw new HttpError(
            409,
            'Cannot cancel a debt that has active effective payments. Reverse all payments first.'
          );
        }

        const previousStatus = debt.status;
        const eventNow = new Date();
        const transition = buildStatusTransition({
          fromStatus: previousStatus,
          toStatus: 'cancelled',
          changedAt: eventNow,
          changedBy: req.userId,
          method: 'shopkeeper_cancel',
        });

        if (lockHandle) {
          await lockHandle.assertOwned();
        }

        const updateFilter = {
          _id: debt._id,
          shopId: req.shopId,
          status: previousStatus,
        };
        if (lockHandle) {
          updateFilter.$or = [
            { lastLockFencingToken: { $exists: false } },
            { lastLockFencingToken: { $lt: lockHandle.fencingToken } },
          ];
        }

        const setFields = { status: 'cancelled' };
        if (lockHandle) {
          setFields.lastLockFencingToken = lockHandle.fencingToken;
        }

        const updatedDebt = await Debt.findOneAndUpdate(
          updateFilter,
          {
            $set: setFields,
            $inc: { txRevision: 1 },
            ...(transition ? { $push: { statusHistory: transition } } : {}),
          },
          { session: session || undefined, returnDocument: 'after' }
        );

        if (!updatedDebt) {
          throw new HttpError(
            409,
            'Debt state changed concurrently. Please retry.'
          );
        }

        const event = await createDisputeEventWithRetry(
          {
            debtId: updatedDebt._id,
            shopId: updatedDebt.shopId,
            customerId: updatedDebt.customerId,
            transactionId: updatedDebt.transactionId,
            eventType: 'shopkeeper_cancel',
            previousStatus,
            newStatus: 'cancelled',
            reason: cleanReason,
            actorType: 'shopkeeper',
            actorId: req.userId,
          },
          session
        );

        return {
          debt: updatedDebt,
          event,
          balance: balance.public,
        };
      },
    });

    return res.status(200).json({
      message: 'Debt cancelled successfully.',
      ...outcome,
    });
  } catch (error) {
    if (error instanceof FinancialLockError || error instanceof HttpError) {
      return res.status(error.status).json({ error: error.message });
    }
    return next(error);
  }
};
