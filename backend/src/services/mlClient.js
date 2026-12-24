/**
 * Secure, reusable HTTP client for Smart Khata Express -> FastAPI ML service (Phase 6D.4).
 *
 * Security & reliability guarantees:
 * - Server-side only; NEVER expose `ML_INTERNAL_API_KEY` or `ML_SERVICE_URL` to frontend.
 * - Sends strictly the 10 validated canonical `FEATURE_COLUMNS` (zero PII, zero DB IDs).
 * - Sends `X-Internal-ML-Key` and disables HTTP redirects (`redirect: 'error'`) so the
 *   internal key cannot leak across redirects.
 * - Enforces a conservative timeout (default `2500 ms`) with `AbortController`.
 * - Performs NO automatic retries and fabricates NO fallback predictions.
 * - Never includes secrets, headers, request payloads, or raw upstream bodies in errors.
 * - Pure communication layer: does not query MongoDB or connect to Express routes.
 */

import { FEATURE_COLUMNS, parseInrToPaise } from './mlFeatureService.js';

export const DEFAULT_ML_TIMEOUT_MS = 2500;
export const INTERNAL_ML_KEY_HEADER = 'X-Internal-ML-Key';

const ALLOWED_RESPONSE_KEYS = Object.freeze([
  'prediction_probability',
  'prediction_label',
  'risk_category',
  'model_name',
  'model_version',
  'selected_threshold',
  'is_synthetic_model',
  'warning',
]);
const ALLOWED_RESPONSE_KEY_SET = new Set(ALLOWED_RESPONSE_KEYS);
const ALLOWED_RISK_CATEGORIES = new Set(['low', 'medium', 'high']);
const LOW_RISK_UPPER_BOUND = 0.25;

export class MlClientError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'MlClientError';
    this.status = status;
    this.code = code;
  }
}

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const hasAtMostTwoDecimalsOrZero = (value, fieldName) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      `Feature '${fieldName}' must be a non-negative finite number`
    );
  }
  if (value === 0) return 0;
  try {
    return parseInrToPaise(value, fieldName);
  } catch {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      `Feature '${fieldName}' cannot have more than 2 decimal places`
    );
  }
};

const isMalformedSecret = (secret) => {
  if (typeof secret !== 'string') return true;
  const trimmed = secret.trim();
  if (!trimmed || trimmed !== secret) return true;
  return /[\x00-\x20\x7f]/.test(secret);
};

const resolveClientConfig = ({ baseUrl, apiKey, timeoutMs } = {}) => {
  const rawUrl = baseUrl !== undefined ? baseUrl : process.env.ML_SERVICE_URL;
  const rawKey = apiKey !== undefined ? apiKey : process.env.ML_INTERNAL_API_KEY;
  const rawTimeout =
    timeoutMs !== undefined ? timeoutMs : process.env.ML_TIMEOUT_MS;

  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new MlClientError(
      503,
      'ML_CONFIG_MISSING',
      'ML service URL is not configured'
    );
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl.trim());
  } catch {
    throw new MlClientError(
      503,
      'ML_CONFIG_INVALID',
      'ML service URL configuration is invalid'
    );
  }

  if (
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new MlClientError(
      503,
      'ML_CONFIG_INVALID',
      'ML service URL must be a plain http(s) origin/path without credentials or query parameters'
    );
  }

  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    throw new MlClientError(
      503,
      'ML_CONFIG_MISSING',
      'ML internal authentication key is not configured'
    );
  }
  if (isMalformedSecret(rawKey)) {
    throw new MlClientError(
      503,
      'ML_CONFIG_INVALID',
      'ML internal authentication key format is invalid'
    );
  }

  let resolvedTimeout = DEFAULT_ML_TIMEOUT_MS;
  if (rawTimeout !== undefined && rawTimeout !== null && String(rawTimeout).trim() !== '') {
    const parsedTimeout = Number(String(rawTimeout).trim());
    if (!Number.isInteger(parsedTimeout) || parsedTimeout <= 0) {
      throw new MlClientError(
        503,
        'ML_CONFIG_INVALID',
        'ML timeout configuration must be a positive integer in milliseconds'
      );
    }
    resolvedTimeout = parsedTimeout;
  }

  const normalizedBase = parsedUrl.toString().replace(/\/+$/, '');
  return {
    predictUrl: `${normalizedBase}/predict`,
    apiKey: rawKey,
    timeoutMs: resolvedTimeout,
  };
};

/**
 * Validate outbound feature payload against the exact 10-feature FastAPI contract.
 * Does NOT clamp, modify, or coerce invalid values.
 */
export const validateOutgoingFeatures = (features) => {
  if (!isPlainObject(features)) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      'Feature payload must be a plain object'
    );
  }

  const providedKeys = Object.keys(features);
  const expectedSet = new Set(FEATURE_COLUMNS);

  for (const key of providedKeys) {
    if (!expectedSet.has(key)) {
      throw new MlClientError(
        400,
        'ML_INVALID_FEATURES',
        `Unexpected feature field '${key}' is not allowed`
      );
    }
  }
  for (const key of FEATURE_COLUMNS) {
    if (!Object.prototype.hasOwnProperty.call(features, key)) {
      throw new MlClientError(
        400,
        'ML_INVALID_FEATURES',
        `Missing required feature '${key}'`
      );
    }
  }

  const {
    debt_amount: debtAmount,
    repayment_term_days: termDays,
    payment_count_at_cutoff: payCount,
    amount_paid_at_cutoff: amountPaid,
    outstanding_balance_at_cutoff: outstanding,
    repayment_ratio_at_cutoff: ratio,
    days_until_due: daysUntilDue,
    previous_settled_debt_count: prevCount,
    previous_late_repayment_rate: prevLate,
    previous_on_time_repayment_rate: prevOnTime,
  } = features;

  if (typeof debtAmount !== 'number' || !Number.isFinite(debtAmount) || debtAmount <= 0) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'debt_amount' must be a positive finite number"
    );
  }
  let debtPaise;
  try {
    debtPaise = parseInrToPaise(debtAmount, 'debt_amount');
  } catch {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'debt_amount' cannot have more than 2 decimal places"
    );
  }

  if (typeof termDays !== 'number' || !Number.isFinite(termDays) || termDays < 0) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'repayment_term_days' must be a non-negative finite number"
    );
  }
  if (typeof payCount !== 'number' || !Number.isInteger(payCount) || payCount < 0) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'payment_count_at_cutoff' must be a non-negative integer"
    );
  }

  const paidPaise = hasAtMostTwoDecimalsOrZero(amountPaid, 'amount_paid_at_cutoff');
  const outPaise = hasAtMostTwoDecimalsOrZero(outstanding, 'outstanding_balance_at_cutoff');

  if (paidPaise > debtPaise || paidPaise + outPaise !== debtPaise) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      'Payment balance features do not reconcile with debt_amount'
    );
  }
  if ((payCount === 0 && paidPaise > 0) || (payCount > 0 && paidPaise === 0)) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      'payment_count_at_cutoff is inconsistent with amount_paid_at_cutoff'
    );
  }

  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'repayment_ratio_at_cutoff' must be a finite number within [0, 1]"
    );
  }
  if (Math.abs(ratio - paidPaise / debtPaise) > 1e-4) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      'repayment_ratio_at_cutoff does not match amount_paid_at_cutoff / debt_amount'
    );
  }

  if (typeof daysUntilDue !== 'number' || !Number.isFinite(daysUntilDue)) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'days_until_due' must be a finite number"
    );
  }
  if (typeof prevCount !== 'number' || !Number.isInteger(prevCount) || prevCount < 0) {
    throw new MlClientError(
      400,
      'ML_INVALID_FEATURES',
      "Feature 'previous_settled_debt_count' must be a non-negative integer"
    );
  }

  if (prevCount === 0) {
    if (prevLate !== null || prevOnTime !== null) {
      throw new MlClientError(
        400,
        'ML_INVALID_FEATURES',
        'Historical repayment rates must be null when previous_settled_debt_count is 0'
      );
    }
  } else {
    if (
      typeof prevLate !== 'number' ||
      !Number.isFinite(prevLate) ||
      prevLate < 0 ||
      prevLate > 1 ||
      typeof prevOnTime !== 'number' ||
      !Number.isFinite(prevOnTime) ||
      prevOnTime < 0 ||
      prevOnTime > 1
    ) {
      throw new MlClientError(
        400,
        'ML_INVALID_FEATURES',
        'Historical repayment rates must be finite numbers within [0, 1] when previous_settled_debt_count > 0'
      );
    }
    if (Math.abs(prevLate + prevOnTime - 1) > 1e-3) {
      throw new MlClientError(
        400,
        'ML_INVALID_FEATURES',
        'Historical repayment rates must sum to 1.0'
      );
    }
  }

  // Construct fresh object strictly in canonical FEATURE_COLUMNS order
  const ordered = {};
  for (const key of FEATURE_COLUMNS) {
    ordered[key] = features[key];
  }
  return ordered;
};

const expectedRiskCategory = (probability, threshold) => {
  if (probability < LOW_RISK_UPPER_BOUND) return 'low';
  if (probability < threshold) return 'medium';
  return 'high';
};

/**
 * Validate FastAPI `PredictionResponse` JSON strictly against contract and consistency rules.
 */
export const validatePredictionResponse = (data) => {
  if (!isPlainObject(data)) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid response payload'
    );
  }

  for (const key of Object.keys(data)) {
    if (!ALLOWED_RESPONSE_KEY_SET.has(key)) {
      throw new MlClientError(
        502,
        'ML_INVALID_RESPONSE',
        'ML service returned unexpected response fields'
      );
    }
  }
  for (const key of ALLOWED_RESPONSE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) {
      throw new MlClientError(
        502,
        'ML_INVALID_RESPONSE',
        'ML service response is missing required fields'
      );
    }
  }

  const {
    prediction_probability: prob,
    prediction_label: label,
    risk_category: risk,
    model_name: modelName,
    model_version: modelVersion,
    selected_threshold: threshold,
    is_synthetic_model: isSynthetic,
    warning,
  } = data;

  if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0 || prob > 1) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid prediction probability'
    );
  }
  if (label !== 0 && label !== 1) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid prediction label'
    );
  }
  if (typeof risk !== 'string' || !ALLOWED_RISK_CATEGORIES.has(risk)) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid risk category'
    );
  }
  if (typeof modelName !== 'string' || !modelName.trim()) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid model name'
    );
  }
  if (typeof modelVersion !== 'string' || !modelVersion.trim()) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid model version'
    );
  }
  if (
    typeof threshold !== 'number' ||
    !Number.isFinite(threshold) ||
    threshold <= 0 ||
    threshold >= 1
  ) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned an invalid decision threshold'
    );
  }
  if (isSynthetic !== true) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service response is missing required synthetic-model flag'
    );
  }
  if (typeof warning !== 'string' || !warning.trim()) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service response is missing required warning'
    );
  }

  const expectedLabel = prob >= threshold ? 1 : 0;
  if (label !== expectedLabel) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned inconsistent prediction label and probability'
    );
  }
  if (threshold > LOW_RISK_UPPER_BOUND && risk !== expectedRiskCategory(prob, threshold)) {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned inconsistent risk category and probability'
    );
  }

  return {
    prediction_probability: prob,
    prediction_label: label,
    risk_category: risk,
    model_name: modelName.trim(),
    model_version: modelVersion.trim(),
    selected_threshold: threshold,
    is_synthetic_model: true,
    warning: warning.trim(),
  };
};

/**
 * Send exactly the 10 validated numeric features to FastAPI `POST /predict`.
 * Never retries automatically and never fabricates fallback probabilities.
 */
export const predictRepaymentRisk = async (
  features,
  { baseUrl, apiKey, timeoutMs, fetchImpl = globalThis.fetch } = {}
) => {
  const payload = validateOutgoingFeatures(features);
  const config = resolveClientConfig({ baseUrl, apiKey, timeoutMs });

  if (typeof fetchImpl !== 'function') {
    throw new MlClientError(
      503,
      'ML_SERVICE_UNREACHABLE',
      'HTTP client transport is unavailable'
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  let response;
  try {
    response = await fetchImpl(config.predictUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        [INTERNAL_ML_KEY_HEADER]: config.apiKey,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new MlClientError(
        504,
        'ML_TIMEOUT',
        'ML prediction request timed out'
      );
    }
    throw new MlClientError(
      503,
      'ML_SERVICE_UNREACHABLE',
      'Unable to reach the ML prediction service'
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new MlClientError(
        502,
        'ML_AUTH_FAILED',
        'ML service rejected internal authentication credentials'
      );
    }
    if (response.status === 422) {
      throw new MlClientError(
        502,
        'ML_VALIDATION_REJECTED',
        'ML service rejected the prediction feature payload'
      );
    }
    if (response.status === 503) {
      throw new MlClientError(
        503,
        'ML_SERVICE_UNAVAILABLE',
        'ML prediction service is currently unavailable'
      );
    }
    throw new MlClientError(
      502,
      'ML_UPSTREAM_ERROR',
      'ML prediction service returned an unexpected error'
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new MlClientError(
      502,
      'ML_INVALID_RESPONSE',
      'ML service returned invalid JSON'
    );
  }

  return validatePredictionResponse(data);
};
