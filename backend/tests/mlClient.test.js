import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ML_TIMEOUT_MS,
  INTERNAL_ML_KEY_HEADER,
  MlClientError,
  predictRepaymentRisk,
} from '../src/services/mlClient.js';
import { FEATURE_COLUMNS } from '../src/services/mlFeatureService.js';

const TEST_BASE_URL = 'http://127.0.0.1:8000';
const TEST_SECRET = 'isolated-ml-client-test-secret-6d4';

const validFeatures = (overrides = {}) => ({
  debt_amount: 2500,
  repayment_term_days: 20,
  payment_count_at_cutoff: 1,
  amount_paid_at_cutoff: 500,
  outstanding_balance_at_cutoff: 2000,
  repayment_ratio_at_cutoff: 0.2,
  days_until_due: 10,
  previous_settled_debt_count: 3,
  previous_late_repayment_rate: 0.666667,
  previous_on_time_repayment_rate: 0.333333,
  ...overrides,
});

const validResponseBody = (overrides = {}) => ({
  prediction_probability: 0.6111,
  prediction_label: 1,
  risk_category: 'high',
  model_name: 'logistic_regression',
  model_version: 'phase-6B.6-60c9b05f7b0e',
  selected_threshold: 0.4,
  is_synthetic_model: true,
  warning: 'Advisory synthetic demonstration only.',
  ...overrides,
});

const makeJsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('Phase 6D.4: Express-to-FastAPI HTTP Client (Mocked Fetch)', () => {
  it('sends canonical 10-feature POST with X-Internal-ML-Key and validates response', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      return makeJsonResponse(200, validResponseBody());
    };

    const result = await predictRepaymentRisk(validFeatures(), {
      baseUrl: `${TEST_BASE_URL}/`,
      apiKey: TEST_SECRET,
      fetchImpl: mockFetch,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${TEST_BASE_URL}/predict`);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.redirect, 'error');
    assert.equal(calls[0].init.headers[INTERNAL_ML_KEY_HEADER], TEST_SECRET);
    assert.equal(calls[0].init.headers['Content-Type'], 'application/json');

    const sentBody = JSON.parse(calls[0].init.body);
    assert.deepEqual(Object.keys(sentBody), [...FEATURE_COLUMNS]);
    assert.deepEqual(result, validResponseBody());
  });

  it('preserves explicit null historical rates for cold-start customers', async () => {
    let sentBody;
    const mockFetch = async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return makeJsonResponse(
        200,
        validResponseBody({
          prediction_probability: 0.22,
          prediction_label: 0,
          risk_category: 'low',
        })
      );
    };

    const res = await predictRepaymentRisk(
      validFeatures({
        payment_count_at_cutoff: 0,
        amount_paid_at_cutoff: 0,
        outstanding_balance_at_cutoff: 2500,
        repayment_ratio_at_cutoff: 0,
        previous_settled_debt_count: 0,
        previous_late_repayment_rate: null,
        previous_on_time_repayment_rate: null,
      }),
      { baseUrl: TEST_BASE_URL, apiKey: TEST_SECRET, fetchImpl: mockFetch }
    );

    assert.equal(sentBody.previous_late_repayment_rate, null);
    assert.equal(sentBody.previous_on_time_repayment_rate, null);
    assert.equal(res.prediction_label, 0);
    assert.equal(res.risk_category, 'low');
  });

  it('rejects missing/invalid baseUrl, secret, and timeout without calling fetch', async () => {
    let fetchCalled = false;
    const mockFetch = async () => {
      fetchCalled = true;
      return makeJsonResponse(200, validResponseBody());
    };

    for (const badUrl of ['', '   ', 'not-a-url', 'ftp://127.0.0.1:8000', 'http://user:pass@127.0.0.1:8000', 'http://127.0.0.1:8000?a=1']) {
      await assert.rejects(
        () =>
          predictRepaymentRisk(validFeatures(), {
            baseUrl: badUrl,
            apiKey: TEST_SECRET,
            fetchImpl: mockFetch,
          }),
        (err) => err instanceof MlClientError && err.status === 503
      );
    }

    for (const badKey of ['', '   ', ` ${TEST_SECRET} `, `${TEST_SECRET}\n`]) {
      await assert.rejects(
        () =>
          predictRepaymentRisk(validFeatures(), {
            baseUrl: TEST_BASE_URL,
            apiKey: badKey,
            fetchImpl: mockFetch,
          }),
        (err) =>
          err instanceof MlClientError &&
          err.status === 503 &&
          !err.message.includes(TEST_SECRET)
      );
    }

    await assert.rejects(
      () =>
        predictRepaymentRisk(validFeatures(), {
          baseUrl: TEST_BASE_URL,
          apiKey: TEST_SECRET,
          timeoutMs: 0,
          fetchImpl: mockFetch,
        }),
      (err) => err instanceof MlClientError && err.code === 'ML_CONFIG_INVALID'
    );

    assert.equal(fetchCalled, false);
    assert.ok(DEFAULT_ML_TIMEOUT_MS > 0 && DEFAULT_ML_TIMEOUT_MS <= 5000);
  });

  it('handles timeout without automatic retries or secret leakage', async () => {
    let attempts = 0;
    const mockFetch = async (_url, init) => {
      attempts += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error(`Aborted call using ${TEST_SECRET}`);
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    await assert.rejects(
      () =>
        predictRepaymentRisk(validFeatures(), {
          baseUrl: TEST_BASE_URL,
          apiKey: TEST_SECRET,
          timeoutMs: 25,
          fetchImpl: mockFetch,
        }),
      (err) =>
        err instanceof MlClientError &&
        err.code === 'ML_TIMEOUT' &&
        err.status === 504 &&
        !err.message.includes(TEST_SECRET)
    );
    assert.equal(attempts, 1);
  });

  it('handles connection/DNS failures without automatic retries', async () => {
    let attempts = 0;
    const mockFetch = async () => {
      attempts += 1;
      const err = new TypeError(`connect ECONNREFUSED ${TEST_SECRET}`);
      throw err;
    };

    await assert.rejects(
      () =>
        predictRepaymentRisk(validFeatures(), {
          baseUrl: TEST_BASE_URL,
          apiKey: TEST_SECRET,
          fetchImpl: mockFetch,
        }),
      (err) =>
        err instanceof MlClientError &&
        err.code === 'ML_SERVICE_UNREACHABLE' &&
        err.status === 503 &&
        !err.message.includes(TEST_SECRET)
    );
    assert.equal(attempts, 1);
  });

  it('maps HTTP 401, 403, 422, 500, and 503 safely without retrying or leaking secrets', async () => {
    const cases = [
      { status: 401, code: 'ML_AUTH_FAILED', expectedStatus: 502 },
      { status: 403, code: 'ML_AUTH_FAILED', expectedStatus: 502 },
      { status: 422, code: 'ML_VALIDATION_REJECTED', expectedStatus: 502 },
      { status: 500, code: 'ML_UPSTREAM_ERROR', expectedStatus: 502 },
      { status: 503, code: 'ML_SERVICE_UNAVAILABLE', expectedStatus: 503 },
    ];

    for (const tc of cases) {
      let attempts = 0;
      const mockFetch = async () => {
        attempts += 1;
        return makeJsonResponse(tc.status, { detail: `secret=${TEST_SECRET}` });
      };

      await assert.rejects(
        () =>
          predictRepaymentRisk(validFeatures(), {
            baseUrl: TEST_BASE_URL,
            apiKey: TEST_SECRET,
            fetchImpl: mockFetch,
          }),
        (err) =>
          err instanceof MlClientError &&
          err.code === tc.code &&
          err.status === tc.expectedStatus &&
          !err.message.includes(TEST_SECRET)
      );
      assert.equal(attempts, 1, `HTTP ${tc.status} must not retry`);
    }
  });

  it('rejects invalid JSON and malformed/inconsistent prediction responses', async () => {
    // Invalid JSON
    await assert.rejects(
      () =>
        predictRepaymentRisk(validFeatures(), {
          baseUrl: TEST_BASE_URL,
          apiKey: TEST_SECRET,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError('Unexpected token');
            },
          }),
        }),
      (err) => err instanceof MlClientError && err.code === 'ML_INVALID_RESPONSE'
    );

    const badBodies = [
      null,
      validResponseBody({ prediction_probability: 1.2 }),
      validResponseBody({ prediction_probability: -0.05 }),
      validResponseBody({ prediction_probability: NaN }),
      validResponseBody({ prediction_probability: '0.5' }),
      validResponseBody({ prediction_label: 2 }),
      validResponseBody({ prediction_label: 0 }), // inconsistent with 0.6111 >= 0.4
      validResponseBody({ risk_category: 'critical' }),
      validResponseBody({ risk_category: 'low' }), // inconsistent with 0.6111
      validResponseBody({ selected_threshold: 0 }),
      validResponseBody({ model_version: '' }),
      validResponseBody({ is_synthetic_model: false }),
      validResponseBody({ warning: '' }),
      validResponseBody({ extra_unexpected: true }),
    ];

    for (const bad of badBodies) {
      await assert.rejects(
        () =>
          predictRepaymentRisk(validFeatures(), {
            baseUrl: TEST_BASE_URL,
            apiKey: TEST_SECRET,
            fetchImpl: async () => makeJsonResponse(200, bad),
          }),
        (err) => err instanceof MlClientError && err.code === 'ML_INVALID_RESPONSE'
      );
    }
  });

  it('rejects PII, unexpected fields, missing keys, and invalid features before sending', async () => {
    let fetchCalled = false;
    const mockFetch = async () => {
      fetchCalled = true;
      return makeJsonResponse(200, validResponseBody());
    };

    const missing = validFeatures();
    delete missing.debt_amount;

    const badInputs = [
      null,
      missing,
      validFeatures({ customer_name: 'Private Name' }),
      validFeatures({ phone: '9876543210' }),
      validFeatures({ shopId: '6b268a0198cf4fac965aacfb' }),
      validFeatures({ debt_amount: 100.005 }),
      validFeatures({ debt_amount: -50 }),
      validFeatures({ days_until_due: Infinity }),
      validFeatures({ payment_count_at_cutoff: 1.5 }),
      validFeatures({ outstanding_balance_at_cutoff: 1999 }),
      validFeatures({ repayment_ratio_at_cutoff: 0.9 }),
      validFeatures({
        previous_settled_debt_count: 0,
        previous_late_repayment_rate: 0,
        previous_on_time_repayment_rate: 1,
      }),
    ];

    for (const bad of badInputs) {
      await assert.rejects(
        () =>
          predictRepaymentRisk(bad, {
            baseUrl: TEST_BASE_URL,
            apiKey: TEST_SECRET,
            fetchImpl: mockFetch,
          }),
        (err) =>
          err instanceof MlClientError &&
          err.code === 'ML_INVALID_FEATURES' &&
          !err.message.includes('Private Name') &&
          !err.message.includes('9876543210')
      );
    }

    assert.equal(fetchCalled, false);
  });
});
