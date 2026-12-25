import crypto from 'node:crypto';
import mongoose from 'mongoose';
import {
  shouldFailClosedWithoutTransactions,
  supportsTransactions,
} from '../config/db.js';
import Debt, { buildStatusTransition } from '../models/Debt.js';
import Payment, { PAYMENT_METHODS } from '../models/Payment.js';
import PaymentReversal from '../models/PaymentReversal.js';
import {
  calculateDebtEffectiveBalance,
  calculateEffectivePaymentContribution,
  fromPaise,
  resolveEffectiveSettlementMetadata,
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
const MAX_PAYMENT_ID_RETRIES = 3;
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

const isValidDateInstance = (value) =>
  value instanceof Date && Number.isFinite(value.getTime());

const generatePaymentId = () => {
  const datePart = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const randomPart = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `PAY-${datePart}-${randomPart}`;
};

const calculateDebtBalance = async ({
  shopId,
  debt,
  asOf = new Date(),
  session = null,
}) => calculateDebtEffectiveBalance({ shopId, debt, asOf, session });

const buildReplayResponse = async ({
  existingPayment,
  reqShopId,
  debtId,
  amountPaise,
  paymentMethod,
  note = undefined,
  userReportedPaidAt = null,
}) => {
  const existingNote =
    typeof existingPayment.note === 'string' && existingPayment.note.trim()
      ? existingPayment.note.trim()
      : undefined;

  let paidAtMatches = false;
  if (userReportedPaidAt === null) {
    paidAtMatches =
      existingPayment.paidAtSource === 'recorded_now' ||
      existingPayment.paidAtSource === 'legacy_unknown';
  } else {
    paidAtMatches =
      existingPayment.paidAtSource === 'user_reported' &&
      isValidDateInstance(existingPayment.paidAt) &&
      existingPayment.paidAt.getTime() === userReportedPaidAt.getTime();
  }

  const matches =
    String(existingPayment.debtId) === debtId &&
    toPaise(existingPayment.amount) === amountPaise &&
    existingPayment.paymentMethod === paymentMethod &&
    existingNote === note &&
    paidAtMatches;

  if (!matches) {
    throw new HttpError(
      409,
      'Idempotency key has already been used with different payment details'
    );
  }

  const debt = await Debt.findOne({
    _id: existingPayment.debtId,
    shopId: reqShopId,
  });

  if (!debt) {
    throw new HttpError(404, 'Debt not found');
  }

  const balance = await calculateDebtBalance({ shopId: reqShopId, debt });
  return {
    payment: existingPayment,
    balance: balance.public,
    idempotentReplay: true,
  };
};

const createPaymentWithRetry = async (payload, session = null) => {
  for (let attempt = 1; attempt <= MAX_PAYMENT_ID_RETRIES; attempt += 1) {
    try {
      const paymentDoc = new Payment({
        ...payload,
        paymentId: generatePaymentId(),
      });
      await paymentDoc.save(session ? { session } : undefined);
      return paymentDoc;
    } catch (error) {
      const isPaymentIdCollision =
        error.code === 11000 &&
        error.keyPattern &&
        error.keyPattern.paymentId;

      if (isPaymentIdCollision && attempt < MAX_PAYMENT_ID_RETRIES) {
        continue;
      }

      if (isPaymentIdCollision) {
        throw new HttpError(
          409,
          'Could not generate a unique payment ID. Please try again.'
        );
      }

      throw error;
    }
  }
};

// POST /api/payments
export const recordPayment = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only allow explicit payment input fields.
  // shopId, customerId, recordedBy, paymentId, status, paidAtSource, and createdAt
  // are NEVER taken from req.body.
  const {
    debtId,
    amount,
    paymentMethod,
    note,
    paidAt: rawPaidAt,
    idempotencyKey: bodyKey,
  } = req.body;
  const headerKey = req.headers['idempotency-key'];
  const validationErrors = [];

  if (typeof debtId !== 'string' || !debtId.trim()) {
    validationErrors.push('debtId is required');
  } else if (!OBJECT_ID_HEX_REGEX.test(debtId.trim())) {
    validationErrors.push('Invalid debt ID format');
  }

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

  if (typeof paymentMethod !== 'string' || !paymentMethod.trim()) {
    validationErrors.push('paymentMethod is required');
  } else if (!PAYMENT_METHODS.includes(paymentMethod.trim())) {
    validationErrors.push(
      `paymentMethod must be one of: ${PAYMENT_METHODS.join(', ')}`
    );
  }

  let normalizedNote;
  if (note !== undefined && note !== null) {
    if (typeof note !== 'string') {
      validationErrors.push('Note must be a string');
    } else if (note.trim().length > 300) {
      validationErrors.push('Note cannot exceed 300 characters');
    } else if (note.trim().length > 0) {
      normalizedNote = note.trim();
    }
  }

  let normalizedIdempotencyKey;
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
  if (rawKey !== undefined && rawKey !== null) {
    if (typeof rawKey !== 'string' || !rawKey.trim()) {
      validationErrors.push('Idempotency key must be a non-empty string');
    } else if (rawKey.trim().length > 128) {
      validationErrors.push('Idempotency key cannot exceed 128 characters');
    } else {
      normalizedIdempotencyKey = rawKey.trim();
    }
  }

  let userReportedPaidAt = null;
  if (rawPaidAt !== undefined && rawPaidAt !== null) {
    const paidAtResult = parseAndValidatePaidAt(rawPaidAt);
    if (paidAtResult.error) {
      validationErrors.push(paidAtResult.error);
    } else {
      userReportedPaidAt = paidAtResult.date;
    }
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const cleanDebtId = debtId.trim();
  const cleanMethod = paymentMethod.trim();
  const amountPaise = toPaise(amount);
  const normalizedAmount = fromPaise(amountPaise);
  const resolvedPaidAtSource = userReportedPaidAt
    ? 'user_reported'
    : 'recorded_now';

  try {
    // Fast idempotency check before checking debt status (so replaying a payment
    // that just settled the debt still returns the original 200 OK payment record).
    if (normalizedIdempotencyKey) {
      const existingPayment = await Payment.findOne({
        shopId: req.shopId,
        idempotencyKey: normalizedIdempotencyKey,
      });
      if (existingPayment) {
        const replay = await buildReplayResponse({
          existingPayment,
          reqShopId: req.shopId,
          debtId: cleanDebtId,
          amountPaise,
          paymentMethod: cleanMethod,
          note: normalizedNote,
          userReportedPaidAt,
        });
        return res.status(200).json(replay);
      }
    }

    const useTransaction = await supportsTransactions();

    if (useTransaction) {
      const session = await mongoose.startSession();
      let outcome;
      try {
        await session.withTransaction(async () => {
          if (normalizedIdempotencyKey) {
            const existingInside = await Payment.findOne({
              shopId: req.shopId,
              idempotencyKey: normalizedIdempotencyKey,
            }).session(session);
            if (existingInside) {
              const replay = await buildReplayResponse({
                existingPayment: existingInside,
                reqShopId: req.shopId,
                debtId: cleanDebtId,
                amountPaise,
                paymentMethod: cleanMethod,
                note: normalizedNote,
                userReportedPaidAt,
              });
              outcome = { status: 200, body: replay };
              return;
            }
          }

          // Acquire WiredTiger write lock on the parent Debt inside the transaction
          // via dedicated `txRevision` so concurrent payments/reversals serialize
          // cleanly via WriteConflict retry without mutating Mongoose `__v`.
          const debt = await Debt.findOneAndUpdate(
            { _id: cleanDebtId, shopId: req.shopId },
            { $inc: { txRevision: 1 } },
            { session, returnDocument: 'after' }
          );

          if (!debt) {
            throw new HttpError(404, 'Debt not found');
          }

          if (debt.status !== 'confirmed') {
            throw new HttpError(
              409,
              `Payments can only be recorded for confirmed debts. Current status: ${debt.status}`
            );
          }

          const checkNow = new Date();
          const balanceBefore = await calculateDebtBalance({
            shopId: req.shopId,
            debt,
            asOf: checkNow,
            session,
          });

          if (amountPaise > balanceBefore.internal.outstandingPaise) {
            throw new HttpError(
              400,
              `Payment amount exceeds outstanding balance of ${balanceBefore.public.outstandingBalance}`
            );
          }

          if (
            userReportedPaidAt &&
            isValidDateInstance(debt.createdAt) &&
            userReportedPaidAt.getTime() < debt.createdAt.getTime()
          ) {
            throw new HttpError(
              400,
              'paidAt cannot be earlier than the debt creation timestamp'
            );
          }

          const recordedNow = new Date();
          const resolvedPaidAt = userReportedPaidAt || recordedNow;

          const paymentPayload = {
            shopId: req.shopId,
            debtId: debt._id,
            customerId: debt.customerId,
            amount: normalizedAmount,
            paymentMethod: cleanMethod,
            note: normalizedNote,
            status: 'completed',
            paidAt: resolvedPaidAt,
            paidAtSource: resolvedPaidAtSource,
            recordedBy: req.userId,
          };
          if (normalizedIdempotencyKey) {
            paymentPayload.idempotencyKey = normalizedIdempotencyKey;
          }

          const payment = await createPaymentWithRetry(paymentPayload, session);

          const postPaymentNow = new Date(
            Math.max(Date.now(), payment.createdAt.getTime())
          );
          const balanceAfter = await calculateDebtBalance({
            shopId: req.shopId,
            debt,
            asOf: postPaymentNow,
            session,
          });

          if (balanceAfter.internal.outstandingPaise === 0) {
            const settlementMeta = resolveEffectiveSettlementMetadata({
              debt,
              balanceResult: balanceAfter,
              recordedNow: postPaymentNow,
            });
            const settleTransition = buildStatusTransition({
              fromStatus: debt.status,
              toStatus: 'settled',
              changedAt: postPaymentNow,
              changedBy: req.userId,
              method: 'payment_settlement',
            });

            debt.status = 'settled';
            debt.settledRecordedAt = settlementMeta.settledRecordedAt;
            debt.settledAtSource = settlementMeta.settledAtSource;
            if (settlementMeta.settledAt !== undefined) {
              debt.settledAt = settlementMeta.settledAt;
            } else {
              debt.settledAt = undefined;
            }
            if (settleTransition) {
              if (!Array.isArray(debt.statusHistory)) {
                debt.statusHistory = [];
              }
              debt.statusHistory.push(settleTransition);
            }
            await debt.save({ session });
          }

          outcome = {
            status: 201,
            body: {
              payment,
              balance: {
                ...balanceAfter.public,
                debtStatus: debt.status,
              },
            },
          };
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

    // Standalone MongoDB consistency strategy (defense-in-depth ONLY; not ACID):
    // Serialize all payments and reversals for the same debt via a lease-based lock
    // in `financialoperationlocks`, so overpayment checks, reversal-adjusted balances,
    // and settlement transitions never race.
    const outcome = await withDebtFinancialLock(
      { shopId: req.shopId, debtId: cleanDebtId },
      async (lockHandle) => {
        if (normalizedIdempotencyKey) {
          const existingInside = await Payment.findOne({
            shopId: req.shopId,
            idempotencyKey: normalizedIdempotencyKey,
          });
          if (existingInside) {
            const replay = await buildReplayResponse({
              existingPayment: existingInside,
              reqShopId: req.shopId,
              debtId: cleanDebtId,
              amountPaise,
              paymentMethod: cleanMethod,
              note: normalizedNote,
              userReportedPaidAt,
            });
            return { status: 200, body: replay };
          }
        }

        const debt = await Debt.findOne({
          _id: cleanDebtId,
          shopId: req.shopId,
        });

        if (!debt) {
          throw new HttpError(404, 'Debt not found');
        }

        if (debt.status !== 'confirmed') {
          throw new HttpError(
            409,
            `Payments can only be recorded for confirmed debts. Current status: ${debt.status}`
          );
        }

        const checkNow = new Date();
        const balanceBefore = await calculateDebtBalance({
          shopId: req.shopId,
          debt,
          asOf: checkNow,
        });

        if (amountPaise > balanceBefore.internal.outstandingPaise) {
          throw new HttpError(
            400,
            `Payment amount exceeds outstanding balance of ${balanceBefore.public.outstandingBalance}`
          );
        }

        if (
          userReportedPaidAt &&
          isValidDateInstance(debt.createdAt) &&
          userReportedPaidAt.getTime() < debt.createdAt.getTime()
        ) {
          throw new HttpError(
            400,
            'paidAt cannot be earlier than the debt creation timestamp'
          );
        }

        // Verify lock ownership immediately before inserting Payment.
        // NOTE: Standalone MongoDB still cannot make lock check + insert across
        // two collections a single atomic transaction; replica-set transactions
        // are required for strict linearizable multi-document safety.
        await lockHandle.assertOwned();

        const recordedNow = new Date();
        const resolvedPaidAt = userReportedPaidAt || recordedNow;

        const paymentPayload = {
          shopId: req.shopId,
          debtId: debt._id,
          customerId: debt.customerId,
          amount: normalizedAmount,
          paymentMethod: cleanMethod,
          note: normalizedNote,
          status: 'completed',
          paidAt: resolvedPaidAt,
          paidAtSource: resolvedPaidAtSource,
          recordedBy: req.userId,
        };
        if (normalizedIdempotencyKey) {
          paymentPayload.idempotencyKey = normalizedIdempotencyKey;
        }

        const payment = await createPaymentWithRetry(paymentPayload);

        const postPaymentNow = new Date(
          Math.max(Date.now(), payment.createdAt.getTime())
        );
        const balanceAfter = await calculateDebtBalance({
          shopId: req.shopId,
          debt,
          asOf: postPaymentNow,
        });

        let debtStatus = debt.status;
        if (balanceAfter.internal.outstandingPaise === 0) {
          await lockHandle.assertOwned();

          const settlementMeta = resolveEffectiveSettlementMetadata({
            debt,
            balanceResult: balanceAfter,
            recordedNow: postPaymentNow,
          });
          const settleTransition = buildStatusTransition({
            fromStatus: 'confirmed',
            toStatus: 'settled',
            changedAt: postPaymentNow,
            changedBy: req.userId,
            method: 'payment_settlement',
          });

          const settlementSet = {
            status: 'settled',
            settledRecordedAt: settlementMeta.settledRecordedAt,
            settledAtSource: settlementMeta.settledAtSource,
            lastLockFencingToken: lockHandle.fencingToken,
          };
          const updateOps = { $set: settlementSet };
          if (settlementMeta.settledAt !== undefined) {
            settlementSet.settledAt = settlementMeta.settledAt;
          } else {
            updateOps.$unset = { settledAt: '' };
          }
          if (settleTransition) {
            updateOps.$push = { statusHistory: settleTransition };
          }

          // Atomic single-document fencing on Debt: reject stale fencing tokens.
          const updatedDebt = await Debt.findOneAndUpdate(
            {
              _id: debt._id,
              shopId: req.shopId,
              status: 'confirmed',
              $or: [
                { lastLockFencingToken: { $exists: false } },
                { lastLockFencingToken: { $lt: lockHandle.fencingToken } },
              ],
            },
            updateOps,
            { returnDocument: 'after' }
          );
          if (!updatedDebt) {
            throw new FinancialLockError(
              'Debt settlement state changed concurrently. Please retry.',
              409,
              'FINANCIAL_LOCK_LOST'
            );
          }
          debtStatus = updatedDebt.status;
        }

        return {
          status: 201,
          body: {
            payment,
            balance: {
              ...balanceAfter.public,
              debtStatus,
            },
          },
        };
      }
    );

    return res.status(outcome.status).json(outcome.body);
  } catch (error) {
    // Handle concurrent duplicate idempotencyKey race
    const isIdempotencyCollision =
      error.code === 11000 &&
      error.keyPattern &&
      error.keyPattern.shopId &&
      error.keyPattern.idempotencyKey;

    if (isIdempotencyCollision && normalizedIdempotencyKey) {
      try {
        const existingPayment = await Payment.findOne({
          shopId: req.shopId,
          idempotencyKey: normalizedIdempotencyKey,
        });
        if (existingPayment) {
          const replay = await buildReplayResponse({
            existingPayment,
            reqShopId: req.shopId,
            debtId: cleanDebtId,
            amountPaise,
            paymentMethod: cleanMethod,
            note: normalizedNote,
            userReportedPaidAt,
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

/**
 * Attach authoritative integer-paise reversal-adjusted summary fields to
 * already shop-scoped Payment documents without mutating persisted records.
 * Respects `asOf` reversal visibility (`effectiveAt <= asOf && createdAt <= asOf`).
 */
export const enrichPaymentsWithReversals = async ({
  shopId,
  payments,
  asOf = new Date(),
}) => {
  if (!Array.isArray(payments) || payments.length === 0) {
    return [];
  }

  const targetShopId = String(shopId);
  const paymentIds = payments.map((p) => p._id);

  const reversalRows = await PaymentReversal.find({
    shopId,
    paymentId: { $in: paymentIds },
  })
    .select(
      '_id shopId paymentId debtId customerId amount effectiveAt effectiveAtSource createdAt'
    )
    .lean();

  const reversalsByPaymentId = new Map();
  for (const r of reversalRows) {
    if (String(r.shopId) !== targetShopId) continue;
    const pid = String(r.paymentId);
    const list = reversalsByPaymentId.get(pid) || [];
    list.push(r);
    reversalsByPaymentId.set(pid, list);
  }

  return payments.map((paymentDoc) => {
    const plain =
      typeof paymentDoc.toObject === 'function'
        ? paymentDoc.toObject()
        : { ...paymentDoc };
    const pid = String(plain._id);
    const did = String(plain.debtId);
    const cid = String(plain.customerId);
    const validReversals = (reversalsByPaymentId.get(pid) || []).filter(
      (r) =>
        String(r.shopId) === targetShopId &&
        String(r.debtId) === did &&
        String(r.customerId) === cid
    );

    const contrib = calculateEffectivePaymentContribution({
      payment: plain,
      reversals: validReversals,
      asOf,
    });

    const isFullyReversed =
      plain.status === 'reversed' ||
      contrib.activeReversedPaise >= contrib.originalPaise;

    return {
      ...plain,
      totalReversed: fromPaise(contrib.activeReversedPaise),
      effectiveAmount:
        plain.status === 'reversed' ? 0 : fromPaise(contrib.effectivePaise),
      isFullyReversed,
      reversalCount: contrib.activeReversalCount,
    };
  });
};

// GET /api/payments
export const getPayments = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const rawPayments = await Payment.find({ shopId: req.shopId }).sort({
      createdAt: -1,
    });
    const payments = await enrichPaymentsWithReversals({
      shopId: req.shopId,
      payments: rawPayments,
    });

    return res.status(200).json({
      count: payments.length,
      payments,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/payments/:id
export const getPaymentById = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;

  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({
      error: 'Invalid payment ID format',
    });
  }

  try {
    const payment = await Payment.findOne({ _id: id, shopId: req.shopId });

    if (!payment) {
      return res.status(404).json({
        error: 'Payment not found',
      });
    }

    return res.status(200).json(payment);
  } catch (error) {
    return next(error);
  }
};

// GET /api/debts/:debtId/payments
export const getDebtPayments = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { debtId } = req.params;

  if (!OBJECT_ID_HEX_REGEX.test(debtId)) {
    return res.status(400).json({
      error: 'Invalid debt ID format',
    });
  }

  try {
    const debt = await Debt.findOne({ _id: debtId, shopId: req.shopId });
    if (!debt) {
      return res.status(404).json({
        error: 'Debt not found',
      });
    }

    const rawPayments = await Payment.find({
      shopId: req.shopId,
      debtId: debt._id,
    }).sort({ createdAt: -1 });
    const payments = await enrichPaymentsWithReversals({
      shopId: req.shopId,
      payments: rawPayments,
    });

    return res.status(200).json({
      debtId: debt._id,
      count: payments.length,
      payments,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/debts/:debtId/balance
export const getDebtBalance = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { debtId } = req.params;

  if (!OBJECT_ID_HEX_REGEX.test(debtId)) {
    return res.status(400).json({
      error: 'Invalid debt ID format',
    });
  }

  try {
    const debt = await Debt.findOne({ _id: debtId, shopId: req.shopId });
    if (!debt) {
      return res.status(404).json({
        error: 'Debt not found',
      });
    }

    const balance = await calculateDebtBalance({
      shopId: req.shopId,
      debt,
    });

    return res.status(200).json(balance.public);
  } catch (error) {
    return next(error);
  }
};
