import crypto from 'node:crypto';
import mongoose from 'mongoose';
import {
  shouldFailClosedWithoutTransactions,
  supportsTransactions,
} from '../config/db.js';
import Debt, { buildStatusTransition } from '../models/Debt.js';
import Payment from '../models/Payment.js';
import PaymentReversal from '../models/PaymentReversal.js';
import {
  calculateDebtEffectiveBalance,
  calculatePaymentEffectiveBalance,
  fromPaise,
  toPaise,
} from '../services/balanceService.js';
import {
  FinancialLockError,
  withDebtFinancialLock,
} from '../utils/financialLock.js';
import {
  hasAtMostTwoDecimals,
  parseAndValidatePaidAt,
} from '../utils/temporalValidation.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const MAX_REVERSAL_ID_RETRIES = 3;
const MAX_MONETARY_AMOUNT_INR = 1_000_000_000;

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

const generateReversalId = () => {
  const datePart = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const randomPart = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `REV-${datePart}-${randomPart}`;
};

const isValidDateInstance = (value) =>
  value instanceof Date && Number.isFinite(value.getTime());

const formatPaymentBalance = ({ payment, contrib }) => ({
  paymentId: payment._id,
  originalAmount: fromPaise(contrib.originalPaise),
  totalReversed: fromPaise(contrib.totalReversedPaise),
  effectiveAmount: fromPaise(contrib.effectivePaise),
  isFullyReversed: contrib.totalReversedPaise >= contrib.originalPaise,
  reversalCount: contrib.totalReversalCount,
});

const createReversalWithRetry = async (payload, session = null) => {
  for (let attempt = 1; attempt <= MAX_REVERSAL_ID_RETRIES; attempt += 1) {
    try {
      const reversalDoc = new PaymentReversal({
        ...payload,
        reversalId: generateReversalId(),
      });
      await reversalDoc.save(session ? { session } : undefined);
      return reversalDoc;
    } catch (error) {
      const isReversalIdCollision =
        error.code === 11000 &&
        error.keyPattern &&
        error.keyPattern.reversalId;

      if (isReversalIdCollision && attempt < MAX_REVERSAL_ID_RETRIES) {
        continue;
      }
      if (isReversalIdCollision) {
        throw new HttpError(
          409,
          'Could not generate a unique reversal ID. Please try again.'
        );
      }
      throw error;
    }
  }
};

const buildReplayResponse = async ({
  existingReversal,
  reqShopId,
  paymentId,
  amountPaise,
  reason,
  userReportedEffectiveAt = null,
}) => {
  let effectiveAtMatches = false;
  if (userReportedEffectiveAt === null) {
    effectiveAtMatches = existingReversal.effectiveAtSource === 'recorded_now';
  } else {
    effectiveAtMatches =
      existingReversal.effectiveAtSource === 'user_reported' &&
      isValidDateInstance(existingReversal.effectiveAt) &&
      existingReversal.effectiveAt.getTime() ===
        userReportedEffectiveAt.getTime();
  }

  const matches =
    String(existingReversal.paymentId) === paymentId &&
    toPaise(existingReversal.amount) === amountPaise &&
    existingReversal.reason === reason &&
    effectiveAtMatches;

  if (!matches) {
    throw new HttpError(
      409,
      'Idempotency key has already been used with different reversal details'
    );
  }

  const payment = await Payment.findOne({
    _id: existingReversal.paymentId,
    shopId: reqShopId,
  });
  if (!payment) {
    throw new HttpError(404, 'Payment not found');
  }

  const [debt, paymentBalance] = await Promise.all([
    Debt.findOne({ _id: payment.debtId, shopId: reqShopId }),
    calculatePaymentEffectiveBalance({ shopId: reqShopId, payment }),
  ]);

  const debtBalance = debt
    ? (await calculateDebtEffectiveBalance({ shopId: reqShopId, debt })).public
    : null;

  return {
    reversal: existingReversal,
    paymentBalance: paymentBalance.public,
    debtBalance,
    idempotentReplay: true,
  };
};

/**
 * Reconcile a debt's settlement status after an append-only reversal is persisted.
 * If the debt was `settled` and effective outstanding balance becomes positive,
 * transitions `settled -> confirmed`, clears current settlement metadata, and
 * appends a new statusHistory entry WITHOUT touching any historical entries.
 */
const reconcileDebtAfterReversal = async ({
  shopId,
  debt,
  recordedNow,
  actorId,
  session = null,
  lockHandle = null,
}) => {
  const balanceAfter = await calculateDebtEffectiveBalance({
    shopId,
    debt,
    asOf: recordedNow,
    session,
  });

  let debtStatus = debt.status;
  if (debt.status === 'settled' && balanceAfter.internal.outstandingPaise > 0) {
    if (lockHandle) {
      await lockHandle.assertOwned();
    }

    const reopenTransition = buildStatusTransition({
      fromStatus: 'settled',
      toStatus: 'confirmed',
      changedAt: recordedNow,
      changedBy: actorId,
      method: 'payment_reversal_reopen',
    });

    const filter = { _id: debt._id, shopId, status: 'settled' };
    const setFields = { status: 'confirmed' };
    if (lockHandle) {
      filter.$or = [
        { lastLockFencingToken: { $exists: false } },
        { lastLockFencingToken: { $lt: lockHandle.fencingToken } },
      ];
      setFields.lastLockFencingToken = lockHandle.fencingToken;
    }

    const updateOps = {
      $set: setFields,
      $unset: {
        settledAt: '',
        settledRecordedAt: '',
        settledAtSource: '',
      },
    };
    if (reopenTransition) {
      updateOps.$push = { statusHistory: reopenTransition };
    }

    const updatedDebt = await Debt.findOneAndUpdate(
      filter,
      updateOps,
      { returnDocument: 'after', ...(session ? { session } : {}) }
    );
    if (lockHandle && !updatedDebt) {
      throw new FinancialLockError(
        'Debt settlement state changed concurrently. Please retry.',
        409,
        'FINANCIAL_LOCK_LOST'
      );
    }
    debtStatus = updatedDebt ? updatedDebt.status : 'confirmed';
  }

  return {
    ...balanceAfter,
    public: {
      ...balanceAfter.public,
      debtStatus,
    },
  };
};

// POST /api/payments/:paymentId/reversals
export const createPaymentReversal = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { paymentId } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(String(paymentId || ''))) {
    return res.status(400).json({ error: 'Invalid payment ID format' });
  }

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Strictly allow only these fields from req.body.
  // shopId, debtId, customerId, recordedBy, createdAt, reversalId, and
  // effectiveAtSource are NEVER trusted from the client.
  const {
    amount,
    reason,
    effectiveAt: rawEffectiveAt,
    idempotencyKey: bodyKey,
  } = req.body;
  const headerKey = req.headers['idempotency-key'];
  const validationErrors = [];

  if (amount === undefined || amount === null) {
    validationErrors.push('Amount is required');
  } else if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    validationErrors.push('Amount must be a finite number');
  } else if (amount <= 0) {
    validationErrors.push('Amount must be a positive number greater than 0');
  } else if (
    amount > MAX_MONETARY_AMOUNT_INR ||
    !Number.isSafeInteger(Math.round(amount * 100))
  ) {
    validationErrors.push(
      `Amount cannot exceed ${MAX_MONETARY_AMOUNT_INR} INR`
    );
  } else if (!hasAtMostTwoDecimals(amount)) {
    validationErrors.push('Amount can have at most 2 decimal places');
  }

  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanReason) {
    validationErrors.push('Reversal reason is required');
  } else if (cleanReason.length < 2) {
    validationErrors.push('Reversal reason must be at least 2 characters long');
  } else if (cleanReason.length > 300) {
    validationErrors.push('Reversal reason cannot exceed 300 characters');
  }

  let userReportedEffectiveAt = null;
  if (rawEffectiveAt !== undefined && rawEffectiveAt !== null) {
    const effResult = parseAndValidatePaidAt(rawEffectiveAt);
    if (effResult.error) {
      validationErrors.push(effResult.error.replaceAll('paidAt', 'effectiveAt'));
    } else {
      userReportedEffectiveAt = effResult.date;
    }
  }

  if (headerKey !== undefined && bodyKey !== undefined) {
    if (
      typeof headerKey !== 'string' ||
      typeof bodyKey !== 'string' ||
      headerKey.trim() !== bodyKey.trim()
    ) {
      validationErrors.push(
        'Conflicting Idempotency-Key header and idempotencyKey body field'
      );
    }
  }

  const rawKey = headerKey !== undefined ? headerKey : bodyKey;
  let normalizedIdempotencyKey = null;
  if (rawKey === undefined || rawKey === null) {
    validationErrors.push('Idempotency-Key header or idempotencyKey is required');
  } else if (typeof rawKey !== 'string' || !rawKey.trim()) {
    validationErrors.push('Idempotency key must be a non-empty string');
  } else if (rawKey.trim().length > 128) {
    validationErrors.push('Idempotency key cannot exceed 128 characters');
  } else {
    normalizedIdempotencyKey = rawKey.trim();
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const amountPaise = toPaise(amount);
  const normalizedAmount = fromPaise(amountPaise);
  const resolvedEffectiveAtSource = userReportedEffectiveAt
    ? 'user_reported'
    : 'recorded_now';

  try {
    // Fast idempotency check scoped to authenticated shop
    const existing = await PaymentReversal.findOne({
      shopId: req.shopId,
      idempotencyKey: normalizedIdempotencyKey,
    });
    if (existing) {
      const replay = await buildReplayResponse({
        existingReversal: existing,
        reqShopId: req.shopId,
        paymentId,
        amountPaise,
        reason: cleanReason,
        userReportedEffectiveAt,
      });
      return res.status(200).json(replay);
    }

    const validatePaymentForReversal = (payment) => {
      if (!payment) {
        throw new HttpError(404, 'Payment not found');
      }
      if (payment.status !== 'completed') {
        throw new HttpError(
          409,
          'Only completed original payments can be reversed.'
        );
      }
      const lowerBound = isValidDateInstance(payment.paidAt)
        ? payment.paidAt
        : payment.createdAt;
      if (
        userReportedEffectiveAt &&
        isValidDateInstance(lowerBound) &&
        userReportedEffectiveAt.getTime() < lowerBound.getTime()
      ) {
        throw new HttpError(
          400,
          'effectiveAt cannot be earlier than the original payment timestamp'
        );
      }
    };

    const executeReversalInCriticalSection = async (
      session = null,
      lockHandle = null
    ) => {
      // Re-check idempotency inside the critical section (transaction or lease lock)
      const existingInside = await PaymentReversal.findOne({
        shopId: req.shopId,
        idempotencyKey: normalizedIdempotencyKey,
      }).session(session || null);
      if (existingInside) {
        const replay = await buildReplayResponse({
          existingReversal: existingInside,
          reqShopId: req.shopId,
          paymentId,
          amountPaise,
          reason: cleanReason,
          userReportedEffectiveAt,
        });
        return { status: 200, body: replay };
      }

      const paymentQuery = Payment.findOne({
        _id: paymentId,
        shopId: req.shopId,
      });
      if (session) paymentQuery.session(session);
      const payment = await paymentQuery;
      validatePaymentForReversal(payment);

      let debt;
      if (session) {
        // Acquire WiredTiger write lock on the parent Debt inside the transaction
        // via dedicated `txRevision` so concurrent reversals/payments serialize
        // cleanly via WriteConflict retry without mutating Mongoose `__v`.
        debt = await Debt.findOneAndUpdate(
          { _id: payment.debtId, shopId: req.shopId },
          { $inc: { txRevision: 1 } },
          { session, returnDocument: 'after' }
        );
      } else {
        debt = await Debt.findOne({
          _id: payment.debtId,
          shopId: req.shopId,
        });
      }
      if (!debt) {
        throw new HttpError(404, 'Associated debt not found');
      }

      const checkNow = new Date();
      const balanceBefore = await calculatePaymentEffectiveBalance({
        shopId: req.shopId,
        payment,
        asOf: checkNow,
        session,
      });

      if (balanceBefore.internal.remainingReversiblePaise === 0) {
        throw new HttpError(409, 'Payment has already been fully reversed');
      }
      if (amountPaise > balanceBefore.internal.remainingReversiblePaise) {
        throw new HttpError(
          400,
          `Reversal amount exceeds remaining reversible balance of ${fromPaise(balanceBefore.internal.remainingReversiblePaise)}`
        );
      }

      if (lockHandle) {
        await lockHandle.assertOwned();
      }

      const recordedNow = new Date();
      const resolvedEffectiveAt = userReportedEffectiveAt || recordedNow;

      const reversal = await createReversalWithRetry(
        {
          paymentId: payment._id,
          debtId: payment.debtId,
          customerId: payment.customerId,
          shopId: req.shopId,
          amount: normalizedAmount,
          reason: cleanReason,
          effectiveAt: resolvedEffectiveAt,
          effectiveAtSource: resolvedEffectiveAtSource,
          idempotencyKey: normalizedIdempotencyKey,
          recordedBy: req.userId,
        },
        session
      );

      // Recompute effective debt balance & reconcile settlement status atomically.
      // Use post-insert timestamp so Mongoose's generated `reversal.createdAt`
      // is never ahead of `asOf` by a few milliseconds.
      // NOTE: Never modifies or deletes original Payment or any PaymentReversal.
      const reconciliationNow = new Date(
        Math.max(Date.now(), reversal.createdAt.getTime())
      );
      const debtBalanceAfter = await reconcileDebtAfterReversal({
        shopId: req.shopId,
        debt,
        recordedNow: reconciliationNow,
        actorId: req.userId,
        session,
        lockHandle,
      });
      const updatedContrib = debtBalanceAfter.effectiveByPaymentId.get(
        String(payment._id)
      );

      return {
        status: 201,
        body: {
          reversal,
          paymentBalance: formatPaymentBalance({
            payment,
            contrib: updatedContrib,
          }),
          debtBalance: debtBalanceAfter.public,
        },
      };
    };

    const useTransaction = await supportsTransactions();

    if (useTransaction) {
      const session = await mongoose.startSession();
      let outcome;
      try {
        await session.withTransaction(async () => {
          outcome = await executeReversalInCriticalSection(session);
        });
      } finally {
        await session.endSession();
      }
      return res.status(outcome.status).json(outcome.body);
    }

    if (shouldFailClosedWithoutTransactions()) {
      return res.status(503).json({
        error:
          'MongoDB multi-document transactions are required for financial writes but are unavailable on this deployment.',
      });
    }

    // Standalone MongoDB strategy (defense-in-depth ONLY; not ACID):
    // Look up payment strictly scoped to req.shopId to resolve the lock key,
    // then serialize ALL balance checks, inserts, and settlement reconciliations
    // for that debt using a lease-based lock in `financialoperationlocks`.
    // ZERO PaymentReversal documents are ever deleted or modified.
    const paymentRef = await Payment.findOne({
      _id: paymentId,
      shopId: req.shopId,
    })
      .select('_id debtId shopId')
      .lean();

    if (!paymentRef) {
      return res.status(404).json({ error: 'Payment not found' });
    }

    const outcome = await withDebtFinancialLock(
      { shopId: req.shopId, debtId: paymentRef.debtId },
      (lockHandle) => executeReversalInCriticalSection(null, lockHandle)
    );

    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    // Handle concurrent duplicate idempotencyKey race
    const isIdempotencyCollision =
      error.code === 11000 &&
      error.keyPattern &&
      error.keyPattern.shopId &&
      error.keyPattern.idempotencyKey;

    if (isIdempotencyCollision) {
      try {
        const existing = await PaymentReversal.findOne({
          shopId: req.shopId,
          idempotencyKey: normalizedIdempotencyKey,
        });
        if (existing) {
          const replay = await buildReplayResponse({
            existingReversal: existing,
            reqShopId: req.shopId,
            paymentId,
            amountPaise,
            reason: cleanReason,
            userReportedEffectiveAt,
          });
          return res.status(200).json(replay);
        }
      } catch (replayError) {
        if (replayError instanceof HttpError) {
          return res.status(replayError.status).json({
            error: replayError.message,
          });
        }
        return next(replayError);
      }
    }

    if (error instanceof FinancialLockError || error instanceof HttpError) {
      const body = { error: error.message };
      if (error.details) {
        body.details = error.details;
      }
      return res.status(error.status).json(body);
    }

    return next(error);
  }
};

// GET /api/payments/:paymentId/reversals
export const getPaymentReversals = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { paymentId } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(String(paymentId || ''))) {
    return res.status(400).json({ error: 'Invalid payment ID format' });
  }

  try {
    const payment = await Payment.findOne({
      _id: paymentId,
      shopId: req.shopId,
    });
    if (!payment) {
      return res.status(404).json({ error: 'Payment not found' });
    }

    const [reversals, balance] = await Promise.all([
      PaymentReversal.find({
        shopId: req.shopId,
        paymentId: payment._id,
      }).sort({ createdAt: 1, _id: 1 }),
      calculatePaymentEffectiveBalance({
        shopId: req.shopId,
        payment,
      }),
    ]);

    return res.status(200).json({
      paymentId: payment._id,
      count: reversals.length,
      paymentBalance: balance.public,
      reversals,
    });
  } catch (error) {
    return next(error);
  }
};
