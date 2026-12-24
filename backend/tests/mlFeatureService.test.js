import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TIMEZONE,
  FEATURE_COLUMNS,
  FEATURE_POLICIES,
  MlFeatureError,
  computeRepaymentDeadlineExclusiveMs,
  computeRepaymentDeadlineMs,
  extractDebtFeatures,
  parseInrToPaise,
  reconstructStatusAtCutoff,
  roundHalfToEven,
} from '../src/services/mlFeatureService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, 'fixtures', 'mlFeatureParityCases.json');
const fixtureData = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const INTEGER_FIELDS = new Set([
  'payment_count_at_cutoff',
  'previous_settled_debt_count',
]);
const MONETARY_FIELDS = new Set([
  'debt_amount',
  'amount_paid_at_cutoff',
  'outstanding_balance_at_cutoff',
]);
const DAY_FIELDS = new Set(['repayment_term_days', 'days_until_due']);
const RATIO_FIELDS = new Set([
  'repayment_ratio_at_cutoff',
  'previous_late_repayment_rate',
  'previous_on_time_repayment_rate',
]);

describe('Phase 6D.3: Pure JS ML Feature Builder & Python Parity', () => {
  it('matches exact canonical 10-feature contract and key order from Python', () => {
    assert.deepEqual([...FEATURE_COLUMNS], fixtureData.featureColumns);
    assert.equal(FEATURE_COLUMNS.length, 10);
  });

  for (const testCase of fixtureData.cases) {
    it(`achieves Python parity for case: ${testCase.name}`, () => {
      const actual = extractDebtFeatures({
        targetDebt: testCase.targetDebt,
        targetPayments: testCase.targetPayments,
        customerPriorDebts: testCase.customerPriorDebts,
        customerPriorPayments: testCase.customerPriorPayments,
        predictionCutoffAt: testCase.predictionCutoffAt,
        graceDays: testCase.graceDays,
        timezoneName: DEFAULT_TIMEZONE,
        // Pre-6E.2 parity fixtures predate paidAtSource; opt into legacy_reporting explicitly.
        featurePolicy: FEATURE_POLICIES.LEGACY_REPORTING,
      });

      const expected = testCase.expectedFeatures;

      // Exact key order, zero PII/IDs/extras
      assert.deepEqual(Object.keys(actual), fixtureData.featureColumns);

      for (const col of fixtureData.featureColumns) {
        if (expected[col] === null) {
          assert.equal(actual[col], null, `${testCase.name}.${col} must be null`);
          continue;
        }
        assert.notEqual(
          actual[col],
          null,
          `${testCase.name}.${col} must not be null`
        );

        if (
          INTEGER_FIELDS.has(col) ||
          MONETARY_FIELDS.has(col) ||
          DAY_FIELDS.has(col) ||
          RATIO_FIELDS.has(col)
        ) {
          assert.strictEqual(
            actual[col],
            expected[col],
            `${testCase.name}.${col}: expected bit-exact ${expected[col]}, got ${actual[col]}`
          );
        }
      }
    });
  }

  it('excludes target debt even when accidentally supplied inside customerPriorDebts', () => {
    const target = {
      debtId: 'PAR-SELF-1',
      shopId: 'PAR-S-1',
      customerId: 'PAR-C-1',
      amount: 1000,
      status: 'settled',
      createdAt: '2026-01-01T00:00:00Z',
      dueDate: '2026-01-10T00:00:00Z',
    };
    const pay = {
      paymentId: 'PAR-SELF-P1',
      debtId: 'PAR-SELF-1',
      shopId: 'PAR-S-1',
      customerId: 'PAR-C-1',
      amount: 1000,
      status: 'completed',
      createdAt: '2026-01-05T00:00:00Z',
    };

    const features = extractDebtFeatures({
      targetDebt: target,
      targetPayments: [pay],
      customerPriorDebts: [target],
      customerPriorPayments: [],
      predictionCutoffAt: '2026-01-06T00:00:00Z',
      featurePolicy: FEATURE_POLICIES.LEGACY_REPORTING,
    });

    assert.equal(features.previous_settled_debt_count, 0);
    assert.equal(features.previous_late_repayment_rate, null);
    assert.equal(features.previous_on_time_repayment_rate, null);
    assert.equal(features.amount_paid_at_cutoff, 1000);
    assert.equal(features.outstanding_balance_at_cutoff, 0);
    assert.equal(features.repayment_ratio_at_cutoff, 1);
  });

  it('strips all PII fields from output even when present on input records', () => {
    const features = extractDebtFeatures({
      targetDebt: {
        debtId: 'PAR-PII-1',
        shopId: 'PAR-S-1',
        customerId: 'PAR-C-1',
        amount: 500,
        status: 'confirmed',
        createdAt: '2026-01-01T00:00:00Z',
        dueDate: '2026-01-10T00:00:00Z',
        description: 'Synthetic private description',
        customerName: 'Should Never Appear',
        phone: '9876543210',
        email: 'synthetic@example.invalid',
      },
      predictionCutoffAt: '2026-01-03T00:00:00Z',
    });

    assert.deepEqual(Object.keys(features), [...FEATURE_COLUMNS]);
    const serialized = JSON.stringify(features);
    assert.ok(!serialized.includes('Should Never Appear'));
    assert.ok(!serialized.includes('9876543210'));
    assert.ok(!serialized.includes('PAR-PII-1'));
    assert.ok(!serialized.includes('PAR-S-1'));
  });

  it('matches CPython round(float, ndigits) bit-for-bit across all 41 rounding cases', () => {
    assert.equal(fixtureData.roundingCases.length, 41);
    for (const rc of fixtureData.roundingCases) {
      const actual = roundHalfToEven(rc.value, rc.decimals);
      assert.strictEqual(
        actual,
        rc.expected,
        `roundHalfToEven(${rc.value}, ${rc.decimals}): expected ${rc.expected}, got ${actual}`
      );
    }
  });

  it('handles Asia/Kolkata exclusive next-midnight and grace-day boundaries equivalently to Python', () => {
    const exclusiveJan10 = computeRepaymentDeadlineExclusiveMs('2026-01-10', 0);
    assert.equal(new Date(exclusiveJan10).toISOString(), '2026-01-10T18:30:00.000Z');

    assert.equal(new Date('2026-01-10T18:29:59.998Z').getTime() >= exclusiveJan10, false);
    assert.equal(new Date('2026-01-10T18:29:59.999Z').getTime() >= exclusiveJan10, false);
    // Python's final microsecond (23:59:59.999999 IST) truncates to .999Z -> still strictly < next midnight
    assert.equal(new Date('2026-01-10T18:29:59.999999Z').getTime() >= exclusiveJan10, false);
    assert.equal(new Date('2026-01-10T18:30:00.000Z').getTime() >= exclusiveJan10, true);
    assert.equal(new Date('2026-01-10T18:30:00.000001Z').getTime() >= exclusiveJan10, true);

    const jan10 = computeRepaymentDeadlineMs('2026-01-10', 0);
    assert.equal(new Date(jan10).toISOString(), '2026-01-10T18:29:59.999Z');

    const dec31 = computeRepaymentDeadlineMs('2025-12-31', 0);
    assert.equal(new Date(dec31).toISOString(), '2025-12-31T18:29:59.999Z');

    const dec31PlusGrace = computeRepaymentDeadlineMs('2025-12-31', 3);
    assert.equal(new Date(dec31PlusGrace).toISOString(), '2026-01-03T18:29:59.999Z');

    const exclusiveDec31PlusGrace = computeRepaymentDeadlineExclusiveMs('2025-12-31', 3);
    assert.equal(new Date(exclusiveDec31PlusGrace).toISOString(), '2026-01-03T18:30:00.000Z');
  });

  it('rejects invalid, zero, negative, non-finite, and sub-paisa amounts', () => {
    for (const bad of [0, -10, -0.01, NaN, Infinity, -Infinity, '100', true, 100.005, 12.345]) {
      assert.throws(
        () => parseInrToPaise(bad),
        (err) => err instanceof MlFeatureError
      );
    }
    assert.equal(parseInrToPaise(100.25), 10025);
    assert.equal(parseInrToPaise(0.01), 1);
  });

  it('rejects integrity, isolation, cutoff, and excluded-status violations', () => {
    const baseDebt = {
      debtId: 'PAR-ERR-1',
      shopId: 'PAR-S-1',
      customerId: 'PAR-C-1',
      amount: 500,
      status: 'confirmed',
      createdAt: '2026-01-05T00:00:00Z',
      dueDate: '2026-01-15T00:00:00Z',
    };

    // Overpayment
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: baseDebt,
          targetPayments: [
            {
              paymentId: 'P-OVP',
              debtId: 'PAR-ERR-1',
              shopId: 'PAR-S-1',
              customerId: 'PAR-C-1',
              amount: 600,
              status: 'completed',
              createdAt: '2026-01-06T00:00:00Z',
            },
          ],
          predictionCutoffAt: '2026-01-08T00:00:00Z',
          featurePolicy: FEATURE_POLICIES.LEGACY_REPORTING,
        }),
      (err) => err instanceof MlFeatureError && err.code === 'OVERPAYMENT'
    );

    // Cross-shop prior debt
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: baseDebt,
          customerPriorDebts: [{ ...baseDebt, debtId: 'OTHER', shopId: 'PAR-S-2' }],
          predictionCutoffAt: '2026-01-08T00:00:00Z',
        }),
      (err) => err instanceof MlFeatureError && err.code === 'ISOLATION_VIOLATION'
    );

    // Cutoff before createdAt
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: baseDebt,
          predictionCutoffAt: '2026-01-01T00:00:00Z',
        }),
      (err) => err instanceof MlFeatureError && err.code === 'INVALID_CUTOFF'
    );

    // Payment before debt createdAt
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: baseDebt,
          targetPayments: [
            {
              paymentId: 'P-EARLY',
              debtId: 'PAR-ERR-1',
              shopId: 'PAR-S-1',
              customerId: 'PAR-C-1',
              amount: 100,
              status: 'completed',
              createdAt: '2026-01-01T00:00:00Z',
            },
          ],
          predictionCutoffAt: '2026-01-08T00:00:00Z',
        }),
      (err) => err instanceof MlFeatureError && err.code === 'INVALID_TIMELINE'
    );

    // Excluded statuses
    for (const status of ['pending_confirmation', 'cancelled', 'disputed']) {
      assert.throws(
        () =>
          extractDebtFeatures({
            targetDebt: { ...baseDebt, status },
            predictionCutoffAt: '2026-01-08T00:00:00Z',
          }),
        (err) => err instanceof MlFeatureError && err.code === 'EXCLUDED_DEBT_STATUS'
      );
    }

    // Settled without payment history or settledAt
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: { ...baseDebt, status: 'settled' },
          predictionCutoffAt: '2026-01-08T00:00:00Z',
        }),
      (err) =>
        err instanceof MlFeatureError && err.code === 'MISSING_SETTLEMENT_TIMESTAMP'
    );
  });

  it('enforces strict/reported_inclusive/legacy_reporting provenance, settledRecordedAt, and statusHistory', () => {
    const baseDebt = {
      debtId: 'PROV-T1',
      shopId: 'PROV-S1',
      customerId: 'PROV-C1',
      amount: 1000,
      status: 'confirmed',
      createdAt: '2026-01-01T00:00:00Z',
      dueDate: '2026-01-20T00:00:00Z',
      statusHistory: [
        { toStatus: 'pending_confirmation', changedAt: '2026-01-01T00:00:00Z' },
        { toStatus: 'confirmed', changedAt: '2026-01-02T00:00:00Z' },
      ],
    };

    // Legacy payment lacking paidAt / paidAtSource rejected under strict & reported_inclusive
    const legacyPay = {
      paymentId: 'P-LEG',
      debtId: 'PROV-T1',
      shopId: 'PROV-S1',
      customerId: 'PROV-C1',
      amount: 200,
      status: 'completed',
      createdAt: '2026-01-05T00:00:00Z',
    };
    for (const policy of [FEATURE_POLICIES.STRICT, FEATURE_POLICIES.REPORTED_INCLUSIVE]) {
      assert.throws(
        () =>
          extractDebtFeatures({
            targetDebt: baseDebt,
            targetPayments: [legacyPay],
            predictionCutoffAt: '2026-01-10T00:00:00Z',
            featurePolicy: policy,
          }),
        (err) => err instanceof MlFeatureError && err.code === 'UNVERIFIED_PROVENANCE'
      );
    }

    // User-reported payment rejected under strict, allowed under reported_inclusive
    const userReportedPay = {
      ...legacyPay,
      paymentId: 'P-UR',
      paidAt: '2026-01-04T00:00:00Z',
      paidAtSource: 'user_reported',
    };
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: baseDebt,
          targetPayments: [userReportedPay],
          predictionCutoffAt: '2026-01-10T00:00:00Z',
          featurePolicy: FEATURE_POLICIES.STRICT,
        }),
      (err) => err instanceof MlFeatureError && err.code === 'UNVERIFIED_PROVENANCE'
    );
    const ri = extractDebtFeatures({
      targetDebt: baseDebt,
      targetPayments: [userReportedPay],
      predictionCutoffAt: '2026-01-10T00:00:00Z',
      featurePolicy: FEATURE_POLICIES.REPORTED_INCLUSIVE,
      requireStatusHistory: true,
    });
    assert.equal(ri.payment_count_at_cutoff, 1);
    assert.equal(ri.amount_paid_at_cutoff, 200);

    // Late-entered backdated payment (paidAt < cutoff < createdAt) excluded from features
    const lateEnteredPay = {
      paymentId: 'P-LATE-ENT',
      debtId: 'PROV-T1',
      shopId: 'PROV-S1',
      customerId: 'PROV-C1',
      amount: 300,
      status: 'completed',
      paidAt: '2026-01-06T00:00:00Z',
      paidAtSource: 'user_reported',
      createdAt: '2026-01-12T00:00:00Z',
    };
    const beforeEntry = extractDebtFeatures({
      targetDebt: baseDebt,
      targetPayments: [lateEnteredPay],
      predictionCutoffAt: '2026-01-10T00:00:00Z',
      featurePolicy: FEATURE_POLICIES.STRICT,
      requireStatusHistory: true,
    });
    assert.equal(beforeEntry.payment_count_at_cutoff, 0);

    // Backdated settledAt with later settledRecordedAt MUST NOT leak before settledRecordedAt
    const priorBackdatedSettled = {
      debtId: 'PROV-PRIOR-BD',
      shopId: 'PROV-S1',
      customerId: 'PROV-C1',
      amount: 500,
      status: 'settled',
      createdAt: '2025-12-01T00:00:00Z',
      dueDate: '2025-12-10T00:00:00Z',
      settledAt: '2025-12-08T00:00:00Z',
      settledRecordedAt: '2026-01-15T00:00:00Z',
      settledAtSource: 'recorded_now',
      statusHistory: [
        { toStatus: 'confirmed', changedAt: '2025-12-02T00:00:00Z' },
        { toStatus: 'settled', changedAt: '2026-01-15T00:00:00Z' },
      ],
    };
    const priorCheck = extractDebtFeatures({
      targetDebt: baseDebt,
      customerPriorDebts: [priorBackdatedSettled],
      predictionCutoffAt: '2026-01-10T00:00:00Z',
      featurePolicy: FEATURE_POLICIES.STRICT,
      requireStatusHistory: true,
    });
    assert.equal(priorCheck.previous_settled_debt_count, 0);

    // Unknown settlement source rejected on target under strict
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: {
            ...baseDebt,
            status: 'settled',
            settledAtSource: 'unknown',
          },
          predictionCutoffAt: '2026-01-10T00:00:00Z',
          featurePolicy: FEATURE_POLICIES.STRICT,
        }),
      (err) => err instanceof MlFeatureError && err.code === 'UNKNOWN_SETTLEMENT_TIMING'
    );

    // Missing statusHistory rejected when requireStatusHistory is true
    assert.throws(
      () =>
        extractDebtFeatures({
          targetDebt: { ...baseDebt, statusHistory: undefined },
          predictionCutoffAt: '2026-01-10T00:00:00Z',
          requireStatusHistory: true,
        }),
      (err) => err instanceof MlFeatureError && err.code === 'MISSING_STATUS_HISTORY'
    );

    // Status reconstruction respects changedAt <= cutoff
    assert.equal(
      reconstructStatusAtCutoff(baseDebt.statusHistory, Date.parse('2026-01-01T12:00:00Z')),
      'pending_confirmation'
    );
    assert.equal(
      reconstructStatusAtCutoff(baseDebt.statusHistory, Date.parse('2026-01-03T00:00:00Z')),
      'confirmed'
    );
    assert.equal(
      reconstructStatusAtCutoff(null, Date.parse('2026-01-03T00:00:00Z')),
      null
    );
  });
});
