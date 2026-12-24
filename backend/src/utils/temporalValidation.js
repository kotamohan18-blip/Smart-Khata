export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_SHOP_TIMEZONE = 'Asia/Kolkata';

const STRICT_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const formatterCache = new Map();

const getDatePartsFormatter = (timeZone) => {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
};

const extractZonedParts = (date, timeZone) => {
  const parts = getDatePartsFormatter(timeZone).formatToParts(date);
  const pick = (type) => Number(parts.find((p) => p.type === type).value);
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second'),
  };
};

const pad2 = (n) => String(n).padStart(2, '0');

const toDecimalString = (value) => {
  const s = String(value);
  if (!/[eE]/.test(s)) return s;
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
 * Exact decimal-place check for positive INR monetary amounts (<= 2 decimal places).
 * Avoids floating-point rounding bugs and rejects sub-paisa precision.
 */
export const hasAtMostTwoDecimals = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return false;
  }
  const decStr = toDecimalString(value);
  const dotIdx = decStr.indexOf('.');
  return dotIdx === -1 || decStr.length - dotIdx - 1 <= 2;
};

export const isValidPositiveInrAmount = (value) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value > 0 &&
  hasAtMostTwoDecimals(value);

/**
 * Compatible Node.js validation for IANA timezone identifiers (e.g., 'Asia/Kolkata').
 * Rejects whitespace, empty strings, and unrecognized names.
 */
export const isValidIanaTimezone = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/**
 * Validate a strict `YYYY-MM-DD` calendar date string and return `{ year, month, day }`.
 * Rejects timestamps, malformed strings, and impossible calendar dates (e.g., `2026-02-30`).
 */
export const parseStrictDateOnly = (value) => {
  if (typeof value !== 'string') {
    return { error: 'Due date must be a strict YYYY-MM-DD calendar date string' };
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) {
    return { error: 'Due date must be a strict YYYY-MM-DD calendar date string' };
  }
  const match = trimmed.match(STRICT_DATE_ONLY_REGEX);
  if (!match) {
    return { error: 'Due date must be a strict YYYY-MM-DD calendar date string' };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return { error: 'Due date must be a valid calendar date' };
  }
  return {
    year,
    month,
    day,
    calendarDate: trimmed,
    utcMidnightDate: check,
  };
};

/**
 * Extract the calendar date string (`YYYY-MM-DD`) of an instant in the given IANA timezone.
 * Independent of the machine's local timezone.
 */
export const getCalendarDateInTimezone = (instant, timeZone) => {
  if (!isValidIanaTimezone(timeZone)) {
    throw new RangeError(`Invalid IANA timezone: '${timeZone}'`);
  }
  const date = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError('Invalid date instant');
  }
  const { year, month, day } = extractZonedParts(date, timeZone);
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
};

/**
 * Extract canonical calendar date parts `{ year, month, day }` for a stored `dueDate`.
 * - Canonical UTC-midnight dates (`00:00:00.000Z`) preserve their intended `(Y, M, D)`
 *   calendar date directly so negative-UTC timezones (e.g., `America/New_York`) never
 *   shift the date backward by a day.
 * - Legacy non-midnight instants fall back to the calendar date in `timeZone`.
 */
export const getDueDateCalendarParts = (dueDate, timeZone) => {
  if (!isValidIanaTimezone(timeZone)) {
    throw new RangeError(`Invalid IANA timezone: '${timeZone}'`);
  }
  const date = dueDate instanceof Date ? dueDate : new Date(dueDate);
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError('Invalid dueDate');
  }
  if (
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  ) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
  }
  const { year, month, day } = extractZonedParts(date, timeZone);
  return { year, month, day };
};

/**
 * Return the exact UTC epoch ms for local midnight (`00:00:00.000`) of `(year, month, day)`
 * in `timeZone`. Uses iterative `Intl.DateTimeFormat` offset refinement so DST transitions
 * (23-hour spring-forward and 25-hour fall-back days) are exact without adding fixed 86400s.
 * Month is 1-indexed; day may overflow (e.g., `day + graceDays + 1`) via `Date.UTC`.
 */
export const zonedStartOfDayUtcMs = (year, month, day, timeZone) => {
  if (!isValidIanaTimezone(timeZone)) {
    throw new RangeError(`Invalid IANA timezone: '${timeZone}'`);
  }
  const wallAsUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let candidateMs = wallAsUtcMs;

  for (let i = 0; i < 4; i += 1) {
    const parts = extractZonedParts(new Date(candidateMs), timeZone);
    const localAsUtcMs = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      0
    );
    const candidateWholeSecMs = Math.floor(candidateMs / 1000) * 1000;
    const offsetMs = localAsUtcMs - candidateWholeSecMs;
    const nextCandidateMs = wallAsUtcMs - offsetMs;
    if (nextCandidateMs === candidateMs) {
      break;
    }
    candidateMs = nextCandidateMs;
  }

  return candidateMs;
};

/**
 * Parse and validate a debt due date (strict `YYYY-MM-DD`) against the current calendar
 * date in the authenticated shop's IANA timezone. Returns the canonical UTC-midnight `Date`
 * representing that calendar date.
 */
export const parseAndValidateDueDate = (
  value,
  { timezone = DEFAULT_SHOP_TIMEZONE, nowMs = Date.now() } = {}
) => {
  if (value === undefined || value === null || value === '') {
    return { error: 'Due date is required' };
  }
  if (!isValidIanaTimezone(timezone)) {
    return { error: `Unsupported shop timezone: '${timezone}'` };
  }
  const parsed = parseStrictDateOnly(value);
  if (parsed.error) {
    return { error: parsed.error };
  }
  const todayInShopTz = getCalendarDateInTimezone(new Date(nowMs), timezone);
  if (parsed.calendarDate < todayInShopTz) {
    return {
      error: `Due date cannot be in the past for shop timezone (${timezone})`,
    };
  }
  return {
    date: parsed.utcMidnightDate,
    calendarDate: parsed.calendarDate,
    timezone,
  };
};

export const isNotFutureWithSkew = (dateValue, nowMs = Date.now()) => {
  if (!(dateValue instanceof Date) || !Number.isFinite(dateValue.getTime())) {
    return false;
  }
  return dateValue.getTime() <= nowMs + MAX_CLOCK_SKEW_MS;
};

/**
 * Parse and validate an optional user-reported payment timestamp (ISO string).
 * Rejects impossible calendar dates (e.g., 2026-02-30) and future timestamps
 * beyond the configured clock-skew allowance.
 */
export const parseAndValidatePaidAt = (value, { nowMs = Date.now() } = {}) => {
  if (typeof value !== 'string') {
    return {
      error: 'paidAt must be a valid ISO date or timestamp string',
    };
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return {
      error: 'paidAt cannot be empty',
    };
  }

  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    return {
      error: 'paidAt must be a valid date or timestamp',
    };
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    if (!parsed.toISOString().startsWith(trimmed)) {
      return {
        error: 'paidAt must be a valid calendar date',
      };
    }
  } else {
    // Reject strings like '2026-02-30T10:00:00Z' that JS silently rolls over
    const isoPrefixMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})T/);
    if (isoPrefixMatch) {
      const [y, m, d] = isoPrefixMatch[1].split('-').map(Number);
      const check = new Date(Date.UTC(y, m - 1, d));
      if (
        check.getUTCFullYear() !== y ||
        check.getUTCMonth() !== m - 1 ||
        check.getUTCDate() !== d
      ) {
        return {
          error: 'paidAt must be a valid calendar date',
        };
      }
    }
  }

  if (parsed.getTime() > nowMs + MAX_CLOCK_SKEW_MS) {
    return {
      error: 'paidAt cannot be in the future',
    };
  }

  return { date: parsed };
};
