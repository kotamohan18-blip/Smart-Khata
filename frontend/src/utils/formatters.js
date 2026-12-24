export const DEBT_STATUS_OPTIONS = [
  { value: 'all', label: 'All statuses' },
  { value: 'pending_confirmation', label: 'Pending confirmation' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'disputed', label: 'Disputed' },
  { value: 'settled', label: 'Settled' },
  { value: 'cancelled', label: 'Cancelled' },
];

export const DEBT_STATUS_META = {
  pending_confirmation: {
    label: 'Pending confirmation',
    className: 'pill-amber',
  },
  confirmed: {
    label: 'Confirmed',
    className: 'pill-green',
  },
  disputed: {
    label: 'Disputed',
    className: 'pill-red',
  },
  settled: {
    label: 'Settled',
    className: 'pill-navy',
  },
  cancelled: {
    label: 'Cancelled',
    className: 'pill-neutral',
  },
};

export const getDebtStatusMeta = (status) =>
  DEBT_STATUS_META[status] || {
    label: status || 'Unknown',
    className: 'pill-neutral',
  };

export const PAYMENT_METHOD_OPTIONS = [
  { value: 'all', label: 'All methods' },
  { value: 'cash', label: 'Cash' },
  { value: 'upi', label: 'UPI' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'other', label: 'Other' },
];

export const PAYMENT_METHOD_LABELS = {
  cash: 'Cash',
  upi: 'UPI',
  bank_transfer: 'Bank transfer',
  other: 'Other',
};

export const getPaymentMethodLabel = (method) =>
  PAYMENT_METHOD_LABELS[method] || method || 'Unknown';

export const PAYMENT_STATUS_META = {
  completed: {
    label: 'Completed',
    className: 'pill-green',
  },
  reversed: {
    label: 'Reversed',
    className: 'pill-red',
  },
};

export const getPaymentStatusMeta = (status) =>
  PAYMENT_STATUS_META[status] || {
    label: status || 'Unknown',
    className: 'pill-neutral',
  };

export const createIdempotencyKey = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `pay-${crypto.randomUUID()}`;
  }
  return `pay-${Date.now()}-${Math.random().toString(16).slice(2)}`;
};

export const formatCurrency = (amount) => {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
};

export const DEFAULT_SHOP_TIMEZONE = 'Asia/Kolkata';

export const COMMON_SHOP_TIMEZONES = [
  { value: 'Asia/Kolkata', label: 'India Standard Time (Asia/Kolkata)' },
  { value: 'UTC', label: 'Coordinated Universal Time (UTC)' },
  { value: 'America/New_York', label: 'Eastern Time (America/New_York)' },
  { value: 'Europe/London', label: 'London (Europe/London)' },
  { value: 'Asia/Dubai', label: 'Dubai (Asia/Dubai)' },
  { value: 'Asia/Singapore', label: 'Singapore (Asia/Singapore)' },
];

const resolveSafeTimeZone = (timeZone) => {
  const candidate =
    typeof timeZone === 'string' && timeZone.trim()
      ? timeZone.trim()
      : DEFAULT_SHOP_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_SHOP_TIMEZONE;
  }
};

/**
 * Format a calendar date (e.g., debt dueDate).
 * Canonical UTC-midnight dates (`00:00:00.000Z`) are formatted in UTC so the
 * intended calendar date never shifts off-by-one across browser/shop timezones.
 * Legacy non-midnight instants fall back to the shop's configured timezone.
 */
export const formatCalendarDate = (
  value,
  timeZone = DEFAULT_SHOP_TIMEZONE
) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';

  const isUtcMidnight =
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0;

  return new Intl.DateTimeFormat('en-IN', {
    timeZone: isUtcMidnight ? 'UTC' : resolveSafeTimeZone(timeZone),
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
};

export const formatDate = (value, timeZone = DEFAULT_SHOP_TIMEZONE) =>
  formatCalendarDate(value, timeZone);

export const formatDateTime = (
  value,
  timeZone = DEFAULT_SHOP_TIMEZONE
) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: resolveSafeTimeZone(timeZone),
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
};

/**
 * Return today's `YYYY-MM-DD` calendar date string in the shop's IANA timezone.
 * Never uses `toISOString().slice(0, 10)` (UTC) or browser-local Date methods.
 */
export const getTodayDateInTimezone = (timeZone = DEFAULT_SHOP_TIMEZONE) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: resolveSafeTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const pick = (type) => parts.find((p) => p.type === type)?.value || '01';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
};

export const getTodayUtcDateString = () => getTodayDateInTimezone('UTC');
