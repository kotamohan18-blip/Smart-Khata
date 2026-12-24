/**
 * Pure, deterministic ML feature builder for Smart Khata (Phase 6D.3).
 *
 * Mirrors `ml/src/features.py` and `ml/src/labeling.py` strictly:
 * - Accepts explicitly supplied, ALREADY-AUTHORIZED records only.
 * - Never queries MongoDB, reads environment variables, loads secrets,
 *   contacts FastAPI, or emits PII/identifiers.
 * - Internal monetary arithmetic uses exact integer paise (1 INR = 100 paise).
 * - External INR outputs have at most 2 decimal places (never silently rounded).
 * - Payment-progress features strictly use `completed` payments RECORDED
 *   on or before `predictionCutoffAt` (`createdAt <= cutoff`).
 * - Target outcome / prior-debt on-time vs. late classification uses `paidAt`
 *   when provided, falling back to `createdAt`.
 *
 * IMPORTANT LIMITATION:
 *   The live MongoDB `Payment` model currently stores `createdAt` (entry time),
 *   NOT an actual `paidAt` transaction date. Do not represent `createdAt` as
 *   the true time a customer handed over cash. When `paidAt` is absent, this
 *   module falls back to `createdAt` — identical to `ml/src/labeling.py`.
 *
 *   Similarly, `Asia/Kolkata` (UTC+05:30, no DST) end-of-day due-date deadline
 *   semantics match Python (`23:59:59.999999+05:30`). Because JavaScript `Date`
 *   has millisecond precision, historical late classification compares against
 *   the **exclusive** start of the following IST calendar day (`00:00:00.000+05:30`,
 *   i.e., `settlementAtMs >= nextMidnightIstUtcMs`), which yields the exact same
 *   on-time/late classification as Python's `settlement_at > 23:59:59.999999+05:30`
 *   for every representable millisecond timestamp as well as Python's final
 *   microsecond (`23:59:59.999999+05:30`, which truncates to `23:59:59.999+05:30`
 *   and remains strictly `< nextMidnightIstUtcMs`).
 *
 *   Floating-point rounding uses `roundHalfToEven` (exact IEEE-754 binary64
 *   round-half-to-even via BigInt), matching CPython's built-in `round(float, n)`
 *   bit-for-bit for all finite inputs.
 *
 *   Future multi-timezone support requires a per-shop IANA timezone field on
 *   the `Shop` model.
 */

export const FEATURE_COLUMNS = Object.freeze([
  'debt_amount',
  'repayment_term_days',
  'payment_count_at_cutoff',
  'amount_paid_at_cutoff',
  'outstanding_balance_at_cutoff',
  'repayment_ratio_at_cutoff',
  'days_until_due',
  'previous_settled_debt_count',
  'previous_late_repayment_rate',
  'previous_on_time_repayment_rate',
]);

export const EXCLUDED_DEBT_STATUSES = Object.freeze([
  'pending_confirmation',
  'cancelled',
  'disputed',
]);

import {
  DEFAULT_SHOP_TIMEZONE,
  getDueDateCalendarParts,
  isValidIanaTimezone,
  zonedStartOfDayUtcMs,
} from '../utils/temporalValidation.js';

export const DEFAULT_TIMEZONE = DEFAULT_SHOP_TIMEZONE;

export const FEATURE_POLICIES = Object.freeze({
  STRICT: 'strict',
  REPORTED_INCLUSIVE: 'reported_inclusive',
  LEGACY_REPORTING: 'legacy_reporting',
});
const ALLOWED_FEATURE_POLICIES = new Set(Object.values(FEATURE_POLICIES));
export const PAID_AT_SOURCES = Object.freeze([
  'recorded_now',
  'user_reported',
  'legacy_unknown',
]);
const ALLOWED_PAID_AT_SOURCES = new Set(PAID_AT_SOURCES);
export const SETTLED_AT_SOURCES = Object.freeze([
  'recorded_now',
  'user_reported',
  'unknown',
]);
const ALLOWED_SETTLED_AT_SOURCES = new Set(SETTLED_AT_SOURCES);

const ALLOWED_DEBT_STATUSES = new Set([
  'pending_confirmation',
  'confirmed',
  'disputed',
  'settled',
  'cancelled',
]);
const ALLOWED_PAYMENT_STATUSES = new Set(['completed', 'reversed']);
const MS_PER_DAY = 86_400_000;

export class MlFeatureError extends Error {
  constructor(message, code = 'ML_FEATURE_ERROR') {
    super(message);
    this.name = 'MlFeatureError';
    this.code = code;
  }
}

const idString = (value, fieldName) => {
  if (value === undefined || value === null) {
    throw new MlFeatureError(`${fieldName} is required`, 'MISSING_IDENTIFIER');
  }
  const str = String(value).trim();
  if (!str) {
    throw new MlFeatureError(`${fieldName} cannot be empty`, 'INVALID_IDENTIFIER');
  }
  return str;
};

const toDecimalString = (value) => {
  const s = String(value);
  if (!/[eE]/.test(s)) return s;
  // Expand scientific notation safely for exact decimal-place inspection
  const match = s.match(/^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!match) return s;
  const [, sign, intPart, fracPart = '', expStr] = match;
  const exp = Number(expStr);
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
};

/**
 * Parse a strictly positive INR amount with at most 2 decimal places into exact integer paise.
 * Never silently rounds sub-paisa (>2 decimals) values.
 */
export const parseInrToPaise = (value, fieldName = 'amount') => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MlFeatureError(
      `${fieldName} must be a finite number`,
      'INVALID_AMOUNT'
    );
  }
  if (value <= 0) {
    throw new MlFeatureError(
      `${fieldName} must be a positive number greater than 0`,
      'INVALID_AMOUNT'
    );
  }

  const decStr = toDecimalString(value);
  const dotIdx = decStr.indexOf('.');
  if (dotIdx !== -1 && decStr.length - dotIdx - 1 > 2) {
    throw new MlFeatureError(
      `${fieldName} cannot have more than 2 decimal places`,
      'SUB_PAISA_AMOUNT'
    );
  }

  const paise = Math.round(value * 100);
  if (!Number.isSafeInteger(paise) || paise <= 0) {
    throw new MlFeatureError(
      `${fieldName} is outside safe integer paise precision`,
      'INVALID_AMOUNT'
    );
  }
  return paise;
};

const fromPaise = (paise) => Number((paise / 100).toFixed(2));

const _f64 = new Float64Array(1);
const _u64 = new BigUint64Array(_f64.buffer);

/**
 * Exact IEEE-754 binary64 round-half-to-even (banker's rounding) matching
 * CPython's built-in `round(float, ndigits)` bit-for-bit.
 */
export const roundHalfToEven = (value, decimals = 0) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MlFeatureError('value must be a finite number', 'INVALID_NUMBER');
  }
  if (
    typeof decimals !== 'number' ||
    !Number.isInteger(decimals) ||
    decimals < 0
  ) {
    throw new MlFeatureError(
      'decimals must be a non-negative integer',
      'INVALID_DECIMALS'
    );
  }
  if (value === 0) return 0;

  const isNeg = value < 0;
  _f64[0] = Math.abs(value);
  const bits = _u64[0];
  const rawExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);

  let mantissa;
  let exp2;
  if (rawExp === 0) {
    mantissa = frac;
    exp2 = -1074;
  } else {
    mantissa = (1n << 52n) | frac;
    exp2 = rawExp - 1075;
  }

  const scale = 10n ** BigInt(decimals);
  let num = mantissa * scale;
  let den = 1n;
  if (exp2 >= 0) {
    num <<= BigInt(exp2);
  } else {
    den <<= BigInt(-exp2);
  }

  let quot = num / den;
  const rem = num % den;
  const twiceRem = rem << 1n;

  if (twiceRem > den || (twiceRem === den && (quot & 1n) === 1n)) {
    quot += 1n;
  }

  if (quot === 0n) return 0;
  if (decimals === 0) return isNeg ? -Number(quot) : Number(quot);

  const digits = quot.toString().padStart(decimals + 1, '0');
  const intPart = digits.slice(0, digits.length - decimals);
  const fracPart = digits.slice(digits.length - decimals);
  const result = Number(`${isNeg ? '-' : ''}${intPart}.${fracPart}`);
  return result === 0 ? 0 : result;
};

const roundTo = (value, decimals) => roundHalfToEven(value, decimals);

const parseTimestampMs = (value, fieldName, { optional = false } = {}) => {
  if (value === undefined || value === null || value === '') {
    if (optional) return null;
    throw new MlFeatureError(`${fieldName} is required`, 'MISSING_TIMESTAMP');
  }
  if (typeof value === 'boolean') {
    throw new MlFeatureError(
      `${fieldName} must be a valid date or ISO string`,
      'INVALID_TIMESTAMP'
    );
  }
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new MlFeatureError(
      `${fieldName} is not a valid date/timestamp`,
      'INVALID_TIMESTAMP'
    );
  }
  return ms;
};

const validateGraceDays = (graceDays) => {
  if (typeof graceDays !== 'number' || !Number.isInteger(graceDays) || graceDays < 0) {
    throw new MlFeatureError(
      'graceDays must be a non-negative integer',
      'INVALID_GRACE_DAYS'
    );
  }
  return graceDays;
};

/**
 * Compute exclusive upper-bound repayment deadline: start (`00:00:00.000`) of
 * the day AFTER `dueDate + graceDays` in `timezoneName`, returned as UTC epoch ms.
 *
 * Uses DST-safe `Intl.DateTimeFormat` offset refinement (never fixed 86400s math)
 * and reads canonical UTC-midnight `dueDate` directly as its intended `(Y, M, D)`
 * calendar date so negative-UTC timezones never shift the due date backward.
 */
export const computeRepaymentDeadlineExclusiveMs = (
  dueDate,
  graceDays = 0,
  timezoneName = DEFAULT_TIMEZONE
) => {
  const grace = validateGraceDays(graceDays);
  if (!isValidIanaTimezone(timezoneName)) {
    throw new MlFeatureError(
      `Unsupported timezone '${timezoneName}'. Must be a valid IANA timezone.`,
      'UNSUPPORTED_TIMEZONE'
    );
  }
  const dueMs = parseTimestampMs(dueDate, 'dueDate');
  const { year, month, day } = getDueDateCalendarParts(dueMs, timezoneName);
  return zonedStartOfDayUtcMs(year, month, day + grace + 1, timezoneName);
};

/**
 * Compute inclusive millisecond end-of-day repayment deadline (`23:59:59.999`)
 * in `timezoneName` (currently `Asia/Kolkata`) plus `graceDays`, as UTC epoch ms.
 */
export const computeRepaymentDeadlineMs = (
  dueDate,
  graceDays = 0,
  timezoneName = DEFAULT_TIMEZONE
) => computeRepaymentDeadlineExclusiveMs(dueDate, graceDays, timezoneName) - 1;

const normalizeDebt = (raw, label) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MlFeatureError(`${label} must be an object`, 'INVALID_DEBT');
  }
  const debtId = idString(raw._id ?? raw.id ?? raw.debtId, `${label}.debtId`);
  const shopId = idString(raw.shopId, `${label}.shopId`);
  const customerId = idString(raw.customerId, `${label}.customerId`);
  const amountPaise = parseInrToPaise(raw.amount, `${label}.amount`);
  const status = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  if (!ALLOWED_DEBT_STATUSES.has(status)) {
    throw new MlFeatureError(`Invalid status '${raw.status}' on ${label}`, 'INVALID_STATUS');
  }
  const createdAtMs = parseTimestampMs(raw.createdAt, `${label}.createdAt`);
  const dueDateMs = parseTimestampMs(raw.dueDate, `${label}.dueDate`);
  const confirmedAtMs = parseTimestampMs(raw.confirmedAt, `${label}.confirmedAt`, {
    optional: true,
  });
  const settledAtMs = parseTimestampMs(raw.settledAt, `${label}.settledAt`, {
    optional: true,
  });
  const settledRecordedAtMs = parseTimestampMs(
    raw.settledRecordedAt,
    `${label}.settledRecordedAt`,
    { optional: true }
  );

  let settledAtSource = null;
  if (raw.settledAtSource !== undefined && raw.settledAtSource !== null && raw.settledAtSource !== '') {
    const src = String(raw.settledAtSource).trim().toLowerCase();
    if (!ALLOWED_SETTLED_AT_SOURCES.has(src)) {
      throw new MlFeatureError(
        `Invalid settledAtSource '${raw.settledAtSource}' on ${label}`,
        'INVALID_PROVENANCE'
      );
    }
    settledAtSource = src;
  }

  let statusHistory = null;
  if (Array.isArray(raw.statusHistory) && raw.statusHistory.length > 0) {
    statusHistory = raw.statusHistory.map((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        throw new MlFeatureError(
          `Invalid statusHistory[${idx}] on ${label}`,
          'INVALID_STATUS_HISTORY'
        );
      }
      const toStatus =
        typeof entry.toStatus === 'string' ? entry.toStatus.trim().toLowerCase() : '';
      if (!ALLOWED_DEBT_STATUSES.has(toStatus)) {
        throw new MlFeatureError(
          `Invalid statusHistory[${idx}].toStatus '${entry.toStatus}' on ${label}`,
          'INVALID_STATUS_HISTORY'
        );
      }
      const changedAtMs = parseTimestampMs(
        entry.changedAt,
        `${label}.statusHistory[${idx}].changedAt`
      );
      return { toStatus, changedAtMs, idx };
    });
  }

  if (confirmedAtMs !== null && confirmedAtMs < createdAtMs) {
    throw new MlFeatureError(
      `${label}.confirmedAt cannot be earlier than createdAt`,
      'INVALID_TIMELINE'
    );
  }
  if (settledAtMs !== null && settledAtMs < createdAtMs) {
    throw new MlFeatureError(
      `${label}.settledAt cannot be earlier than createdAt`,
      'INVALID_TIMELINE'
    );
  }

  return {
    debtId,
    shopId,
    customerId,
    amountPaise,
    status,
    createdAtMs,
    dueDateMs,
    confirmedAtMs,
    settledAtMs,
    settledRecordedAtMs,
    settledAtSource,
    statusHistory,
  };
};

/**
 * Reconstruct a debt's status at `cutoffMs` strictly from recorded `statusHistory`
 * entries (`changedAt <= cutoffMs`). Returns `null` when history is absent or no
 * transition occurred on or before `cutoffMs` (never fabricates historical status).
 */
export const reconstructStatusAtCutoff = (debtOrHistory, cutoffMs) => {
  const history = Array.isArray(debtOrHistory)
    ? debtOrHistory
    : debtOrHistory && Array.isArray(debtOrHistory.statusHistory)
      ? debtOrHistory.statusHistory
      : null;

  if (!history || history.length === 0) {
    return null;
  }

  const eligible = history
    .map((entry, idx) => {
      if (!entry || typeof entry !== 'object') return null;
      const toStatus =
        typeof entry.toStatus === 'string' ? entry.toStatus.trim().toLowerCase() : '';
      if (!ALLOWED_DEBT_STATUSES.has(toStatus)) return null;
      const ts =
        typeof entry.changedAtMs === 'number'
          ? entry.changedAtMs
          : parseTimestampMs(entry.changedAt, 'statusHistory.changedAt', {
              optional: true,
            });
      if (ts === null || ts > cutoffMs) return null;
      return { toStatus, changedAtMs: ts, idx: entry.idx ?? idx };
    })
    .filter(Boolean);

  if (eligible.length === 0) {
    return null;
  }

  eligible.sort((a, b) => {
    if (a.changedAtMs !== b.changedAtMs) return a.changedAtMs - b.changedAtMs;
    return a.idx - b.idx;
  });

  return eligible[eligible.length - 1].toStatus;
};

const isPaymentSourceAllowed = (payment, featurePolicy) => {
  if (featurePolicy === FEATURE_POLICIES.LEGACY_REPORTING) {
    return true;
  }
  if (payment.paidAtMs === null) {
    return false;
  }
  if (featurePolicy === FEATURE_POLICIES.STRICT) {
    return payment.paidAtSource === 'recorded_now';
  }
  if (featurePolicy === FEATURE_POLICIES.REPORTED_INCLUSIVE) {
    return (
      payment.paidAtSource === 'recorded_now' ||
      payment.paidAtSource === 'user_reported'
    );
  }
  return false;
};

const isSettlementSourceAllowed = (debt, featurePolicy) => {
  if (debt.settledAtSource === 'unknown') {
    return false;
  }
  if (featurePolicy === FEATURE_POLICIES.LEGACY_REPORTING) {
    return true;
  }
  if (featurePolicy === FEATURE_POLICIES.STRICT) {
    return debt.settledAtSource === 'recorded_now';
  }
  if (featurePolicy === FEATURE_POLICIES.REPORTED_INCLUSIVE) {
    return (
      debt.settledAtSource === 'recorded_now' ||
      debt.settledAtSource === 'user_reported'
    );
  }
  return false;
};

const normalizePayment = (raw, index) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MlFeatureError(`payment[${index}] must be an object`, 'INVALID_PAYMENT');
  }
  const paymentId = idString(
    raw._id ?? raw.id ?? raw.paymentId,
    `payment[${index}].paymentId`
  );
  const debtId = idString(raw.debtId, `payment[${index}].debtId`);
  const shopId = idString(raw.shopId, `payment[${index}].shopId`);
  const customerId = idString(raw.customerId, `payment[${index}].customerId`);
  const amountPaise = parseInrToPaise(raw.amount, `payment[${index}].amount`);
  const status = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  if (!ALLOWED_PAYMENT_STATUSES.has(status)) {
    throw new MlFeatureError(
      `Invalid payment status '${raw.status}' on payment[${index}]`,
      'INVALID_STATUS'
    );
  }
  const createdAtMs = parseTimestampMs(raw.createdAt, `payment[${index}].createdAt`);
  const paidAtMs = parseTimestampMs(raw.paidAt, `payment[${index}].paidAt`, {
    optional: true,
  });

  let paidAtSource = 'legacy_unknown';
  if (raw.paidAtSource !== undefined && raw.paidAtSource !== null && raw.paidAtSource !== '') {
    const src = String(raw.paidAtSource).trim().toLowerCase();
    if (!ALLOWED_PAID_AT_SOURCES.has(src)) {
      throw new MlFeatureError(
        `Invalid paidAtSource '${raw.paidAtSource}' on payment[${index}]`,
        'INVALID_PROVENANCE'
      );
    }
    paidAtSource = src;
  }

  const effectiveTsMs = paidAtMs !== null ? paidAtMs : createdAtMs;

  return {
    paymentId,
    debtId,
    shopId,
    customerId,
    amountPaise,
    status,
    createdAtMs,
    paidAtMs,
    paidAtSource,
    effectiveTsMs,
  };
};

const comparePaymentsForSettlement = (a, b) => {
  if (a.effectiveTsMs !== b.effectiveTsMs) {
    return a.effectiveTsMs - b.effectiveTsMs;
  }
  return a.paymentId.localeCompare(b.paymentId);
};

export const REVERSAL_EFFECTIVE_AT_SOURCES = Object.freeze([
  'recorded_now',
  'user_reported',
]);
const ALLOWED_REVERSAL_SOURCES = new Set(REVERSAL_EFFECTIVE_AT_SOURCES);

const isReversalSourceAllowed = (reversal, featurePolicy) => {
  if (featurePolicy === FEATURE_POLICIES.LEGACY_REPORTING) {
    return true;
  }
  if (featurePolicy === FEATURE_POLICIES.STRICT) {
    return reversal.effectiveAtSource === 'recorded_now';
  }
  if (featurePolicy === FEATURE_POLICIES.REPORTED_INCLUSIVE) {
    return (
      reversal.effectiveAtSource === 'recorded_now' ||
      reversal.effectiveAtSource === 'user_reported'
    );
  }
  return false;
};

const normalizeReversal = (raw, index) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MlFeatureError(`reversal[${index}] must be an object`, 'INVALID_REVERSAL');
  }
  const reversalId = idString(
    raw._id ?? raw.id ?? raw.reversalId,
    `reversal[${index}].reversalId`
  );
  const paymentId = idString(raw.paymentId, `reversal[${index}].paymentId`);
  const debtId = idString(raw.debtId, `reversal[${index}].debtId`);
  const shopId = idString(raw.shopId, `reversal[${index}].shopId`);
  const customerId = idString(raw.customerId, `reversal[${index}].customerId`);
  const amountPaise = parseInrToPaise(raw.amount, `reversal[${index}].amount`);
  const effectiveAtMs = parseTimestampMs(
    raw.effectiveAt,
    `reversal[${index}].effectiveAt`
  );
  const createdAtMs = parseTimestampMs(
    raw.createdAt,
    `reversal[${index}].createdAt`
  );

  let effectiveAtSource = null;
  if (
    raw.effectiveAtSource !== undefined &&
    raw.effectiveAtSource !== null &&
    raw.effectiveAtSource !== ''
  ) {
    const src = String(raw.effectiveAtSource).trim().toLowerCase();
    if (!ALLOWED_REVERSAL_SOURCES.has(src)) {
      throw new MlFeatureError(
        `Invalid effectiveAtSource '${raw.effectiveAtSource}' on reversal[${index}]`,
        'INVALID_PROVENANCE'
      );
    }
    effectiveAtSource = src;
  }

  return {
    reversalId,
    paymentId,
    debtId,
    shopId,
    customerId,
    amountPaise,
    effectiveAtMs,
    effectiveAtSource,
    createdAtMs,
  };
};

const computeEffectivePaymentAtCutoff = (
  payment,
  reversalsForPayment,
  cutoffMs,
  featurePolicy
) => {
  const active = reversalsForPayment.filter(
    (r) => r.effectiveAtMs <= cutoffMs && r.createdAtMs <= cutoffMs
  );
  for (const r of active) {
    if (!isReversalSourceAllowed(r, featurePolicy)) {
      return { error: 'UNVERIFIED_PROVENANCE', reversal: r };
    }
  }
  const reversedPaise = active.reduce((sum, r) => sum + r.amountPaise, 0);
  const effectivePaise = Math.max(0, payment.amountPaise - reversedPaise);
  const latestReversalCreatedAtMs = active.reduce(
    (max, r) => (r.createdAtMs > max ? r.createdAtMs : max),
    -Infinity
  );
  const latestReversalEffectiveAtMs = active.reduce(
    (max, r) => (r.effectiveAtMs > max ? r.effectiveAtMs : max),
    -Infinity
  );
  return {
    effectivePaise,
    latestReversalCreatedAtMs,
    latestReversalEffectiveAtMs,
  };
};

const resolveSettlementInfo = (
  debt,
  completedPayments,
  reversalsByPayment,
  cutoffMs,
  featurePolicy
) => {
  if (debt.settledAtSource === 'unknown') {
    return null;
  }

  if (completedPayments.length > 0) {
    const ordered = [...completedPayments].sort(comparePaymentsForSettlement);
    let cumulative = 0;
    let latestRecorded =
      debt.settledRecordedAtMs !== null ? debt.settledRecordedAtMs : -Infinity;
    for (const p of ordered) {
      if (!isPaymentSourceAllowed(p, featurePolicy)) {
        return null;
      }
      const pRevs = reversalsByPayment.get(p.paymentId) || [];
      const eff = computeEffectivePaymentAtCutoff(
        p,
        pRevs,
        cutoffMs,
        featurePolicy
      );
      if (eff.error) {
        return null;
      }
      if (eff.effectivePaise === 0) {
        continue;
      }
      cumulative += eff.effectivePaise;
      if (p.createdAtMs > latestRecorded) {
        latestRecorded = p.createdAtMs;
      }
      if (eff.latestReversalCreatedAtMs > latestRecorded) {
        latestRecorded = eff.latestReversalCreatedAtMs;
      }
      if (cumulative >= debt.amountPaise) {
        const settleTime = Math.max(
          p.effectiveTsMs,
          eff.latestReversalEffectiveAtMs > -Infinity
            ? eff.latestReversalEffectiveAtMs
            : p.effectiveTsMs
        );
        return {
          settlementAtMs: settleTime,
          knownAtMs: Math.max(settleTime, latestRecorded),
        };
      }
    }
    return null;
  }

  if (debt.status === 'settled' && debt.settledAtMs !== null) {
    if (!isSettlementSourceAllowed(debt, featurePolicy)) {
      return null;
    }
    if (
      featurePolicy !== FEATURE_POLICIES.LEGACY_REPORTING &&
      debt.settledRecordedAtMs === null
    ) {
      return null;
    }
    const knownAtMs =
      debt.settledRecordedAtMs !== null
        ? Math.max(debt.settledAtMs, debt.settledRecordedAtMs)
        : debt.settledAtMs;
    return {
      settlementAtMs: debt.settledAtMs,
      knownAtMs,
    };
  }
  return null;
};

/**
 * Extract the exact 10 canonical ML features for a single authorized debt record.
 *
 * @param {object} params
 * @param {object} params.targetDebt - Authorized target debt record.
 * @param {Array<object>} [params.targetPayments=[]] - Authorized payments for targetDebt.
 * @param {Array<object>} [params.customerPriorDebts=[]] - Authorized other debts for same shop & customer.
 * @param {Array<object>} [params.customerPriorPayments=[]] - Authorized payments for customerPriorDebts.
 * @param {Date|string|number} params.predictionCutoffAt - Prediction cutoff timestamp.
 * @param {number} [params.graceDays=0] - Non-negative integer grace days.
 * @param {string} [params.timezoneName='Asia/Kolkata'] - IANA timezone (currently `Asia/Kolkata`).
 * @returns {object} Plain object with EXACTLY the 10 canonical `FEATURE_COLUMNS` keys in order.
 */
export const extractDebtFeatures = ({
  targetDebt,
  targetPayments = [],
  targetReversals = [],
  customerPriorDebts = [],
  customerPriorPayments = [],
  customerPriorReversals = [],
  predictionCutoffAt,
  graceDays = 0,
  timezoneName = DEFAULT_TIMEZONE,
  featurePolicy = FEATURE_POLICIES.STRICT,
  requireStatusHistory = false,
}) => {
  if (!ALLOWED_FEATURE_POLICIES.has(featurePolicy)) {
    throw new MlFeatureError(
      `Invalid featurePolicy '${featurePolicy}'. Allowed: ${Object.values(FEATURE_POLICIES).join(', ')}`,
      'INVALID_FEATURE_POLICY'
    );
  }
  const grace = validateGraceDays(graceDays);
  const cutoffMs = parseTimestampMs(predictionCutoffAt, 'predictionCutoffAt');
  const target = normalizeDebt(targetDebt, 'targetDebt');

  let effectiveTargetStatus = target.status;
  if (requireStatusHistory) {
    const reconstructed = reconstructStatusAtCutoff(target, cutoffMs);
    if (reconstructed === null) {
      throw new MlFeatureError(
        'Target debt lacks statusHistory required to establish status at cutoff',
        'MISSING_STATUS_HISTORY'
      );
    }
    effectiveTargetStatus = reconstructed;
  }

  if (EXCLUDED_DEBT_STATUSES.includes(effectiveTargetStatus)) {
    throw new MlFeatureError(
      `Target debt status '${effectiveTargetStatus}' is excluded from ML scoring`,
      'EXCLUDED_DEBT_STATUS'
    );
  }
  if (
    effectiveTargetStatus === 'settled' &&
    target.settledAtSource === 'unknown' &&
    featurePolicy !== FEATURE_POLICIES.LEGACY_REPORTING
  ) {
    throw new MlFeatureError(
      'Settled target debt has unknown economic settlement timing',
      'UNKNOWN_SETTLEMENT_TIMING'
    );
  }
  if (
    effectiveTargetStatus === 'settled' &&
    target.settledAtSource !== null &&
    !isSettlementSourceAllowed(target, featurePolicy)
  ) {
    throw new MlFeatureError(
      `Settled target debt provenance '${target.settledAtSource}' is not permitted under policy '${featurePolicy}'`,
      'UNVERIFIED_PROVENANCE'
    );
  }
  if (cutoffMs < target.createdAtMs) {
    throw new MlFeatureError(
      'predictionCutoffAt cannot precede targetDebt.createdAt',
      'INVALID_CUTOFF'
    );
  }

  // Validate and group target debt payments
  const normTargetPayments = targetPayments.map((p, i) => normalizePayment(p, i));
  const seenPaymentIds = new Set();
  const targetPaymentMap = new Map();
  const targetCompleted = [];
  const legacyReversedTargetIds = new Set();
  let totalTargetCompletedPaise = 0;

  for (const p of normTargetPayments) {
    if (seenPaymentIds.has(p.paymentId)) {
      throw new MlFeatureError(
        `Duplicate paymentId '${p.paymentId}'`,
        'DUPLICATE_PAYMENT'
      );
    }
    seenPaymentIds.add(p.paymentId);

    if (p.debtId !== target.debtId) {
      throw new MlFeatureError(
        `Payment '${p.paymentId}' does not belong to target debt '${target.debtId}'`,
        'ORPHAN_PAYMENT'
      );
    }
    if (p.shopId !== target.shopId || p.customerId !== target.customerId) {
      throw new MlFeatureError(
        `Payment '${p.paymentId}' shop/customer does not match target debt`,
        'ISOLATION_VIOLATION'
      );
    }
    if (p.effectiveTsMs < target.createdAtMs) {
      throw new MlFeatureError(
        `Payment '${p.paymentId}' timestamp is earlier than target debt createdAt`,
        'INVALID_TIMELINE'
      );
    }
    targetPaymentMap.set(p.paymentId, p);
    if (p.status === 'completed') {
      totalTargetCompletedPaise += p.amountPaise;
      targetCompleted.push(p);
    } else if (p.status === 'reversed') {
      legacyReversedTargetIds.add(p.paymentId);
    }
  }

  // Validate target reversals (point-in-time rule applied later at cutoffMs)
  const seenReversalIds = new Set();
  const targetReversalsByPayment = new Map();
  for (let i = 0; i < targetReversals.length; i += 1) {
    const r = normalizeReversal(targetReversals[i], i);
    if (seenReversalIds.has(r.reversalId)) {
      throw new MlFeatureError(
        `Duplicate reversalId '${r.reversalId}'`,
        'DUPLICATE_REVERSAL'
      );
    }
    seenReversalIds.add(r.reversalId);

    const parentPayment = targetPaymentMap.get(r.paymentId);
    if (!parentPayment) {
      throw new MlFeatureError(
        `Reversal '${r.reversalId}' references unknown target payment '${r.paymentId}'`,
        'ORPHAN_REVERSAL'
      );
    }
    if (
      r.debtId !== parentPayment.debtId ||
      r.shopId !== parentPayment.shopId ||
      r.customerId !== parentPayment.customerId
    ) {
      throw new MlFeatureError(
        `Reversal '${r.reversalId}' shop/customer/debt does not match parent payment`,
        'ISOLATION_VIOLATION'
      );
    }
    if (r.effectiveAtMs < parentPayment.effectiveTsMs) {
      throw new MlFeatureError(
        `Reversal '${r.reversalId}' effectiveAt precedes parent payment timestamp`,
        'INVALID_TIMELINE'
      );
    }
    const list = targetReversalsByPayment.get(r.paymentId) || [];
    list.push(r);
    targetReversalsByPayment.set(r.paymentId, list);
  }

  // Over-reversal integrity check across all target reversals
  for (const [pid, revs] of targetReversalsByPayment.entries()) {
    const parentPayment = targetPaymentMap.get(pid);
    const totalRevPaise = revs.reduce((s, r) => s + r.amountPaise, 0);
    if (totalRevPaise > parentPayment.amountPaise) {
      throw new MlFeatureError(
        `Total reversals for payment '${pid}' exceed original payment amount`,
        'OVER_REVERSAL'
      );
    }
  }

  // Legacy mutable status='reversed' without append-only reversal history is ambiguous
  if (featurePolicy !== FEATURE_POLICIES.LEGACY_REPORTING) {
    for (const pid of legacyReversedTargetIds) {
      if (!targetReversalsByPayment.has(pid)) {
        throw new MlFeatureError(
          `Legacy payment '${pid}' has status 'reversed' without a reversal audit event`,
          'LEGACY_REVERSED_PAYMENT'
        );
      }
    }
  }

  if (totalTargetCompletedPaise > target.amountPaise) {
    throw new MlFeatureError(
      'Total completed payments exceed target debt amount',
      'OVERPAYMENT'
    );
  }
  if (target.status === 'settled') {
    if (totalTargetCompletedPaise > 0 && totalTargetCompletedPaise !== target.amountPaise) {
      throw new MlFeatureError(
        'Settled target debt completed payments do not equal debt amount',
        'INCONSISTENT_SETTLEMENT'
      );
    }
    if (totalTargetCompletedPaise === 0 && target.settledAtMs === null) {
      throw new MlFeatureError(
        'Settled target debt lacks completed payment history or settledAt',
        'MISSING_SETTLEMENT_TIMESTAMP'
      );
    }
  }

  // Validate prior debts & payments (strictly same shop & customer, excluding target debt)
  const priorDebtMap = new Map();
  for (let i = 0; i < customerPriorDebts.length; i += 1) {
    const d = normalizeDebt(customerPriorDebts[i], `customerPriorDebts[${i}]`);
    if (d.shopId !== target.shopId || d.customerId !== target.customerId) {
      throw new MlFeatureError(
        `Prior debt '${d.debtId}' shop/customer does not match target debt`,
        'ISOLATION_VIOLATION'
      );
    }
    if (d.debtId === target.debtId) {
      // Strictly exclude target debt from its own historical statistics
      continue;
    }
    if (priorDebtMap.has(d.debtId)) {
      throw new MlFeatureError(
        `Duplicate prior debtId '${d.debtId}'`,
        'DUPLICATE_DEBT'
      );
    }
    priorDebtMap.set(d.debtId, d);
  }

  const priorCompletedByDebt = new Map();
  const priorCompletedTotals = new Map();
  const priorPaymentMap = new Map();
  const ambiguousPriorDebtIds = new Set();
  for (let i = 0; i < customerPriorPayments.length; i += 1) {
    const p = normalizePayment(customerPriorPayments[i], i);
    if (seenPaymentIds.has(p.paymentId)) {
      throw new MlFeatureError(
        `Duplicate paymentId '${p.paymentId}'`,
        'DUPLICATE_PAYMENT'
      );
    }
    seenPaymentIds.add(p.paymentId);

    if (p.debtId === target.debtId) {
      continue;
    }
    const parent = priorDebtMap.get(p.debtId);
    if (!parent) {
      throw new MlFeatureError(
        `Prior payment '${p.paymentId}' references unknown debt '${p.debtId}'`,
        'ORPHAN_PAYMENT'
      );
    }
    if (p.shopId !== parent.shopId || p.customerId !== parent.customerId) {
      throw new MlFeatureError(
        `Prior payment '${p.paymentId}' shop/customer does not match parent debt`,
        'ISOLATION_VIOLATION'
      );
    }
    if (p.effectiveTsMs < parent.createdAtMs) {
      throw new MlFeatureError(
        `Prior payment '${p.paymentId}' timestamp is earlier than parent debt createdAt`,
        'INVALID_TIMELINE'
      );
    }
    priorPaymentMap.set(p.paymentId, p);
    if (p.status === 'completed') {
      const list = priorCompletedByDebt.get(p.debtId) || [];
      list.push(p);
      priorCompletedByDebt.set(p.debtId, list);
      priorCompletedTotals.set(
        p.debtId,
        (priorCompletedTotals.get(p.debtId) || 0) + p.amountPaise
      );
    } else if (
      p.status === 'reversed' &&
      featurePolicy !== FEATURE_POLICIES.LEGACY_REPORTING
    ) {
      ambiguousPriorDebtIds.add(p.debtId);
    }
  }

  // Validate prior reversals
  const priorReversalsByPayment = new Map();
  for (let i = 0; i < customerPriorReversals.length; i += 1) {
    const r = normalizeReversal(customerPriorReversals[i], i);
    if (seenReversalIds.has(r.reversalId)) {
      throw new MlFeatureError(
        `Duplicate reversalId '${r.reversalId}'`,
        'DUPLICATE_REVERSAL'
      );
    }
    seenReversalIds.add(r.reversalId);
    if (r.debtId === target.debtId) {
      continue;
    }
    const parentPayment = priorPaymentMap.get(r.paymentId);
    if (!parentPayment) {
      throw new MlFeatureError(
        `Prior reversal '${r.reversalId}' references unknown payment '${r.paymentId}'`,
        'ORPHAN_REVERSAL'
      );
    }
    if (
      r.debtId !== parentPayment.debtId ||
      r.shopId !== parentPayment.shopId ||
      r.customerId !== parentPayment.customerId
    ) {
      throw new MlFeatureError(
        `Prior reversal '${r.reversalId}' shop/customer/debt does not match parent payment`,
        'ISOLATION_VIOLATION'
      );
    }
    if (r.effectiveAtMs < parentPayment.effectiveTsMs) {
      throw new MlFeatureError(
        `Prior reversal '${r.reversalId}' effectiveAt precedes parent payment timestamp`,
        'INVALID_TIMELINE'
      );
    }
    const list = priorReversalsByPayment.get(r.paymentId) || [];
    list.push(r);
    priorReversalsByPayment.set(r.paymentId, list);
  }

  for (const [pid, revs] of priorReversalsByPayment.entries()) {
    const parentPayment = priorPaymentMap.get(pid);
    const totalRevPaise = revs.reduce((s, r) => s + r.amountPaise, 0);
    if (totalRevPaise > parentPayment.amountPaise) {
      throw new MlFeatureError(
        `Total reversals for prior payment '${pid}' exceed original payment amount`,
        'OVER_REVERSAL'
      );
    }
  }

  for (const [debtId, priorDebt] of priorDebtMap.entries()) {
    const total = priorCompletedTotals.get(debtId) || 0;
    if (total > priorDebt.amountPaise) {
      throw new MlFeatureError(
        `Prior debt '${debtId}' completed payments exceed debt amount`,
        'OVERPAYMENT'
      );
    }
    if (priorDebt.status === 'settled') {
      if (total > 0 && total !== priorDebt.amountPaise) {
        throw new MlFeatureError(
          `Settled prior debt '${debtId}' completed payments do not equal debt amount`,
          'INCONSISTENT_SETTLEMENT'
        );
      }
      if (total === 0 && priorDebt.settledAtMs === null) {
        throw new MlFeatureError(
          `Settled prior debt '${debtId}' lacks completed payment history or settledAt`,
          'MISSING_SETTLEMENT_TIMESTAMP'
        );
      }
    }
  }

  // Term days: use confirmedAt ONLY if confirmed at or before cutoff
  const termStartMs =
    target.confirmedAtMs !== null && target.confirmedAtMs <= cutoffMs
      ? target.confirmedAtMs
      : target.createdAtMs;
  const termDays = Math.max(0, (target.dueDateMs - termStartMs) / MS_PER_DAY);
  const daysUntilDue = (target.dueDateMs - cutoffMs) / MS_PER_DAY;

  // Cutoff payment features: strictly `createdAt <= cutoff` (recorded-in-app time),
  // provenance permitted by `featurePolicy`, minus active reversals where
  // `effectiveAt <= cutoff && createdAt <= cutoff` (integer paise, floor 0).
  const recordedAtCutoff = targetCompleted.filter((p) => p.createdAtMs <= cutoffMs);
  if (featurePolicy !== FEATURE_POLICIES.LEGACY_REPORTING) {
    for (const p of recordedAtCutoff) {
      if (!isPaymentSourceAllowed(p, featurePolicy)) {
        throw new MlFeatureError(
          `Payment '${p.paymentId}' provenance '${p.paidAtSource}' is not permitted under policy '${featurePolicy}'`,
          'UNVERIFIED_PROVENANCE'
        );
      }
    }
  }

  let effectivePaymentCount = 0;
  let paidPaise = 0;
  for (const p of recordedAtCutoff) {
    const pRevs = targetReversalsByPayment.get(p.paymentId) || [];
    const eff = computeEffectivePaymentAtCutoff(
      p,
      pRevs,
      cutoffMs,
      featurePolicy
    );
    if (eff.error) {
      throw new MlFeatureError(
        `Reversal '${eff.reversal.reversalId}' provenance '${eff.reversal.effectiveAtSource}' is not permitted under policy '${featurePolicy}'`,
        'UNVERIFIED_PROVENANCE'
      );
    }
    if (eff.effectivePaise > 0) {
      effectivePaymentCount += 1;
      paidPaise += eff.effectivePaise;
    }
  }

  const outstandingPaise = target.amountPaise - paidPaise;
  const repaymentRatio = paidPaise / target.amountPaise;

  // Historical stats: strictly prior settled debts whose settlement was known `< cutoff`
  // and whose provenance/status satisfy the active policy.
  let prevSettledCount = 0;
  let prevLateCount = 0;
  let prevOnTimeCount = 0;

  for (const priorDebt of priorDebtMap.values()) {
    if (ambiguousPriorDebtIds.has(priorDebt.debtId)) {
      continue;
    }
    let priorStatus = priorDebt.status;
    if (requireStatusHistory) {
      const reconstructedPrior = reconstructStatusAtCutoff(priorDebt, cutoffMs);
      if (reconstructedPrior === null) {
        continue;
      }
      priorStatus = reconstructedPrior;
    }
    if (EXCLUDED_DEBT_STATUSES.includes(priorStatus)) {
      continue;
    }
    const priorCompleted = priorCompletedByDebt.get(priorDebt.debtId) || [];
    const settlement = resolveSettlementInfo(
      priorDebt,
      priorCompleted,
      priorReversalsByPayment,
      cutoffMs,
      featurePolicy
    );
    if (!settlement) {
      continue;
    }
    if (settlement.settlementAtMs >= cutoffMs || settlement.knownAtMs >= cutoffMs) {
      continue;
    }

    prevSettledCount += 1;
    const exclusiveDeadlineMs = computeRepaymentDeadlineExclusiveMs(
      priorDebt.dueDateMs,
      grace,
      timezoneName
    );
    if (settlement.settlementAtMs >= exclusiveDeadlineMs) {
      prevLateCount += 1;
    } else {
      prevOnTimeCount += 1;
    }
  }

  const prevLateRate =
    prevSettledCount === 0 ? null : roundTo(prevLateCount / prevSettledCount, 6);
  const prevOnTimeRate =
    prevSettledCount === 0 ? null : roundTo(prevOnTimeCount / prevSettledCount, 6);

  // Build plain object in EXACT canonical FEATURE_COLUMNS order (zero PII/IDs)
  return {
    debt_amount: fromPaise(target.amountPaise),
    repayment_term_days: roundTo(termDays, 4),
    payment_count_at_cutoff: effectivePaymentCount,
    amount_paid_at_cutoff: fromPaise(paidPaise),
    outstanding_balance_at_cutoff: fromPaise(outstandingPaise),
    repayment_ratio_at_cutoff: roundTo(repaymentRatio, 6),
    days_until_due: roundTo(daysUntilDue, 4),
    previous_settled_debt_count: prevSettledCount,
    previous_late_repayment_rate: prevLateRate,
    previous_on_time_repayment_rate: prevOnTimeRate,
  };
};
