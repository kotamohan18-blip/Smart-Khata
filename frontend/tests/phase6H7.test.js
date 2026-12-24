import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSingleFlightLogout,
  resolvePaymentBalanceState,
  validatePaymentAmountAgainstBalance,
} from '../src/utils/paymentBalance.js';

describe('Phase 6H.7: Single-flight logout & payment balance max', () => {
  it('deduplicates concurrent logout calls into a single API request and resets after completion', async () => {
    let apiCalls = 0;
    let startCalls = 0;
    let completeCalls = 0;
    let resolveApi;

    const logout = createSingleFlightLogout({
      callLogoutApi: () => {
        apiCalls += 1;
        return new Promise((resolve) => {
          resolveApi = resolve;
        });
      },
      onStart: () => {
        startCalls += 1;
      },
      onComplete: () => {
        completeCalls += 1;
      },
    });

    const p1 = logout();
    const p2 = logout();
    const p3 = logout();

    assert.equal(p1, p2);
    assert.equal(p2, p3);
    assert.equal(apiCalls, 1);
    assert.equal(startCalls, 1);
    assert.equal(completeCalls, 0);

    resolveApi();
    await Promise.all([p1, p2, p3]);
    assert.equal(completeCalls, 1);

    // Subsequent logout cycle (after logging back in) fires normally
    const p4 = logout();
    assert.equal(apiCalls, 2);
    assert.equal(startCalls, 2);
    resolveApi();
    await p4;
    assert.equal(completeCalls, 2);
  });

  it('still completes session cleanup when the logout API fails', async () => {
    let completeCalls = 0;
    const logout = createSingleFlightLogout({
      callLogoutApi: () => Promise.reject(new Error('Network offline')),
      onComplete: () => {
        completeCalls += 1;
      },
    });

    await logout();
    assert.equal(completeCalls, 1);
  });

  it('handles missing debt, loading, error, invalid, zero/settled, and ready balance states safely', () => {
    assert.deepEqual(
      resolvePaymentBalanceState({ debtId: '', balance: null }),
      {
        status: 'no_debt',
        maxAmount: null,
        maxPaise: null,
        isSettled: false,
        canEnterAmount: false,
      }
    );

    assert.equal(
      resolvePaymentBalanceState({
        debtId: 'd1',
        balance: { outstandingBalance: 1000 },
        balanceLoading: true,
      }).status,
      'loading'
    );

    assert.equal(
      resolvePaymentBalanceState({
        debtId: 'd1',
        balance: { outstandingBalance: 1000 },
        balanceError: 'Failed',
      }).status,
      'error'
    );

    for (const badBalance of [
      null,
      {},
      { outstandingBalance: '1000' },
      { outstandingBalance: Number.NaN },
      { outstandingBalance: Number.POSITIVE_INFINITY },
      { outstandingBalance: -50 },
    ]) {
      const state = resolvePaymentBalanceState({
        debtId: 'd1',
        balance: badBalance,
      });
      assert.equal(state.status, 'invalid');
      assert.equal(state.canEnterAmount, false);
      assert.equal(state.maxAmount, null);
    }

    const settled = resolvePaymentBalanceState({
      debtId: 'd1',
      balance: { outstandingBalance: 0, debtStatus: 'settled' },
    });
    assert.equal(settled.status, 'settled');
    assert.equal(settled.maxAmount, 0);
    assert.equal(settled.isSettled, true);
    assert.equal(settled.canEnterAmount, false);

    const zeroBalance = resolvePaymentBalanceState({
      debtId: 'd1',
      balance: { outstandingBalance: 0, debtStatus: 'confirmed' },
    });
    assert.equal(zeroBalance.status, 'settled');
    assert.equal(zeroBalance.canEnterAmount, false);

    const ready = resolvePaymentBalanceState({
      debtId: 'd1',
      balance: { outstandingBalance: 600.25, debtStatus: 'confirmed' },
    });
    assert.deepEqual(ready, {
      status: 'ready',
      maxAmount: 600.25,
      maxPaise: 60025,
      isSettled: false,
      canEnterAmount: true,
    });
  });

  it('validates payment amounts against live outstanding balance across payments and reversals', () => {
    const initial = resolvePaymentBalanceState({
      debtId: 'd1',
      balance: { outstandingBalance: 1000, debtStatus: 'confirmed' },
    });
    assert.equal(
      validatePaymentAmountAgainstBalance({ amount: '400', balanceState: initial }),
      null
    );
    assert.match(
      validatePaymentAmountAgainstBalance({ amount: '1000.01', balanceState: initial }),
      /cannot exceed/i
    );
    assert.match(
      validatePaymentAmountAgainstBalance({ amount: '10.123', balanceState: initial }),
      /2 decimal places/i
    );
    assert.match(
      validatePaymentAmountAgainstBalance({ amount: '0', balanceState: initial }),
      /greater than 0/i
    );

    const afterPayment = resolvePaymentBalanceState({
      debtId: 'd1',
      balance: { outstandingBalance: 600, debtStatus: 'confirmed' },
    });
    assert.match(
      validatePaymentAmountAgainstBalance({
        amount: '601',
        balanceState: afterPayment,
      }),
      /600\.00/
    );

    const afterReversal = resolvePaymentBalanceState({
      debtId: 'd1',
      balance: { outstandingBalance: 700, debtStatus: 'confirmed' },
    });
    assert.equal(
      validatePaymentAmountAgainstBalance({
        amount: '700',
        balanceState: afterReversal,
      }),
      null
    );
    assert.match(
      validatePaymentAmountAgainstBalance({
        amount: '700.01',
        balanceState: afterReversal,
      }),
      /700\.00/
    );
  });
});
