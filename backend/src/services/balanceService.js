import Payment from '../models/Payment.js';
import PaymentReversal from '../models/PaymentReversal.js';

export const toPaise = (amount) => Math.round(amount * 100);
export const fromPaise = (paise) => Number((paise / 100).toFixed(2));

const isValidDateInstance = (value) =>
  value instanceof Date && Number.isFinite(value.getTime());

/**
 * Compute a single payment's effective contribution at cutoff `asOf` using integer paise.
 * A reversal is effective at `asOf` ONLY when `effectiveAt <= asOf && createdAt <= asOf`.
 */
export const calculateEffectivePaymentContribution = ({
  payment,
  reversals = [],
  asOf = new Date(),
}) => {
  const asOfMs = asOf instanceof Date ? asOf.getTime() : new Date(asOf).getTime();
  const originalPaise = toPaise(payment.amount);

  let totalReversedPaise = 0;
  let activeReversedPaise = 0;
  let activeReversalCount = 0;
  let latestActiveRevEffectiveAt = null;
  let hasActiveUserReportedReversal = false;

  for (const r of reversals) {
    const revPaise = toPaise(r.amount);
    totalReversedPaise += revPaise;

    const effMs = isValidDateInstance(r.effectiveAt)
      ? r.effectiveAt.getTime()
      : new Date(r.effectiveAt).getTime();
    const creMs = isValidDateInstance(r.createdAt)
      ? r.createdAt.getTime()
      : new Date(r.createdAt).getTime();

    if (effMs <= asOfMs && creMs <= asOfMs) {
      activeReversedPaise += revPaise;
      activeReversalCount += 1;
      if (
        latestActiveRevEffectiveAt === null ||
        effMs > latestActiveRevEffectiveAt.getTime()
      ) {
        latestActiveRevEffectiveAt = new Date(effMs);
      }
      if (r.effectiveAtSource === 'user_reported') {
        hasActiveUserReportedReversal = true;
      }
    }
  }

  const effectivePaise = Math.max(0, originalPaise - activeReversedPaise);

  return {
    originalPaise,
    totalReversedPaise,
    totalReversalCount: reversals.length,
    activeReversedPaise,
    activeReversalCount,
    effectivePaise,
    latestActiveRevEffectiveAt,
    hasActiveUserReportedReversal,
  };
};

/**
 * Authoritative single-payment reversal-adjusted balance at `asOf`.
 * Enforces shopId & paymentId scoping, integer-paise arithmetic, and
 * point-in-time reversal visibility (`effectiveAt <= asOf && createdAt <= asOf`).
 */
export const calculatePaymentEffectiveBalance = async ({
  shopId,
  payment,
  asOf = new Date(),
  session = null,
}) => {
  const query = PaymentReversal.find({
    shopId,
    paymentId: payment._id,
  }).select('_id shopId paymentId amount effectiveAt effectiveAtSource createdAt');

  if (session) {
    query.session(session);
  }

  const rows = await query.lean();
  const targetShopId = String(shopId);
  const targetPaymentId = String(payment._id);
  const validReversals = rows.filter(
    (r) =>
      String(r.shopId) === targetShopId &&
      String(r.paymentId) === targetPaymentId
  );

  const contrib = calculateEffectivePaymentContribution({
    payment,
    reversals: validReversals,
    asOf,
  });

  return {
    internal: {
      originalPaise: contrib.originalPaise,
      totalReversedPaise: contrib.totalReversedPaise,
      activeReversedPaise: contrib.activeReversedPaise,
      effectivePaise: contrib.effectivePaise,
      remainingReversiblePaise: Math.max(
        0,
        contrib.originalPaise - contrib.totalReversedPaise
      ),
      reversalCount: contrib.totalReversalCount,
    },
    public: {
      paymentId: payment._id,
      originalAmount: fromPaise(contrib.originalPaise),
      totalReversed: fromPaise(contrib.totalReversedPaise),
      effectiveAmount: fromPaise(contrib.effectivePaise),
      isFullyReversed: contrib.totalReversedPaise >= contrib.originalPaise,
      reversalCount: contrib.totalReversalCount,
    },
  };
};

/**
 * Single centralized balance calculation for a debt at `asOf`.
 * Enforces shopId and customerId isolation, integer-paise arithmetic, and
 * point-in-time reversal semantics (`effectiveAt <= asOf && createdAt <= asOf`).
 */
export const calculateDebtEffectiveBalance = async ({
  shopId,
  debt,
  asOf = new Date(),
  session = null,
}) => {
  const payQuery = Payment.find({
    shopId,
    debtId: debt._id,
    status: 'completed',
  }).select('_id paymentId shopId debtId customerId amount status paidAt paidAtSource createdAt');

  const revQuery = PaymentReversal.find({
    shopId,
    debtId: debt._id,
  }).select('_id reversalId paymentId debtId customerId shopId amount effectiveAt effectiveAtSource createdAt');

  if (session) {
    payQuery.session(session);
    revQuery.session(session);
  }

  const [payments, reversals] = await Promise.all([
    payQuery.lean(),
    revQuery.lean(),
  ]);

  const debtCustomerId = String(debt.customerId);
  const debtShopId = String(shopId);

  const validPayments = payments.filter(
    (p) => String(p.shopId) === debtShopId && String(p.customerId) === debtCustomerId
  );

  const reversalsByPaymentId = new Map();
  for (const r of reversals) {
    if (String(r.shopId) !== debtShopId || String(r.customerId) !== debtCustomerId) {
      continue;
    }
    const pid = String(r.paymentId);
    const list = reversalsByPaymentId.get(pid) || [];
    list.push(r);
    reversalsByPaymentId.set(pid, list);
  }

  const originalPaise = toPaise(debt.amount);
  let totalPaidPaise = 0;
  let totalReversedPaise = 0;
  let activePaymentCount = 0;
  const effectiveByPaymentId = new Map();

  for (const p of validPayments) {
    const pid = String(p._id);
    const pRevs = reversalsByPaymentId.get(pid) || [];
    const contrib = calculateEffectivePaymentContribution({
      payment: p,
      reversals: pRevs,
      asOf,
    });
    effectiveByPaymentId.set(pid, contrib);
    totalPaidPaise += contrib.effectivePaise;
    totalReversedPaise += contrib.activeReversedPaise;
    if (contrib.effectivePaise > 0) {
      activePaymentCount += 1;
    }
  }

  const outstandingPaise = Math.max(0, originalPaise - totalPaidPaise);

  return {
    internal: {
      originalPaise,
      totalPaidPaise,
      outstandingPaise,
      totalReversedPaise,
      activePaymentCount,
      totalCompletedPaymentCount: validPayments.length,
    },
    public: {
      debtId: debt._id,
      originalAmount: fromPaise(originalPaise),
      totalPaid: fromPaise(totalPaidPaise),
      outstandingBalance: fromPaise(outstandingPaise),
      debtStatus: debt.status,
      paymentCount: activePaymentCount,
    },
    payments: validPayments,
    reversals,
    effectiveByPaymentId,
  };
};

/**
 * Determine honest settlement metadata from reversal-adjusted effective payments.
 * Never fabricates `settledAt` if any contributing payment lacks reliable `paidAt`.
 */
export const resolveEffectiveSettlementMetadata = ({
  debt,
  balanceResult,
  recordedNow = new Date(),
}) => {
  if (balanceResult.internal.outstandingPaise > 0) {
    return null;
  }

  const effectivePayments = balanceResult.payments
    .map((p) => {
      const contrib = balanceResult.effectiveByPaymentId.get(String(p._id));
      return { payment: p, contrib };
    })
    .filter(({ contrib }) => contrib && contrib.effectivePaise > 0);

  if (effectivePayments.length === 0) {
    return {
      settledAt: undefined,
      settledRecordedAt: recordedNow,
      settledAtSource: 'unknown',
    };
  }

  const allHaveKnownPaidAt = effectivePayments.every(
    ({ payment }) =>
      isValidDateInstance(payment.paidAt) &&
      (payment.paidAtSource === 'recorded_now' ||
        payment.paidAtSource === 'user_reported')
  );

  if (!allHaveKnownPaidAt) {
    return {
      settledAt: undefined,
      settledRecordedAt: recordedNow,
      settledAtSource: 'unknown',
    };
  }

  effectivePayments.sort((a, b) => {
    const diff = a.payment.paidAt.getTime() - b.payment.paidAt.getTime();
    if (diff !== 0) return diff;
    return String(a.payment.paymentId).localeCompare(String(b.payment.paymentId));
  });

  const debtPaise = balanceResult.internal.originalPaise;
  let cumulativePaise = 0;
  let settlementTime = null;
  let hasUserReported = false;

  for (const { payment, contrib } of effectivePayments) {
    cumulativePaise += contrib.effectivePaise;
    if (
      payment.paidAtSource === 'user_reported' ||
      contrib.hasActiveUserReportedReversal
    ) {
      hasUserReported = true;
    }
    if (cumulativePaise >= debtPaise) {
      const revEff = contrib.latestActiveRevEffectiveAt;
      settlementTime =
        revEff && revEff.getTime() > payment.paidAt.getTime()
          ? revEff
          : payment.paidAt;
      break;
    }
  }

  if (!settlementTime) {
    return {
      settledAt: undefined,
      settledRecordedAt: recordedNow,
      settledAtSource: 'unknown',
    };
  }

  return {
    settledAt: settlementTime,
    settledRecordedAt: recordedNow,
    settledAtSource: hasUserReported ? 'user_reported' : 'recorded_now',
  };
};
