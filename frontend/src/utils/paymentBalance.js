export const toPaise = (value) => Math.round(value * 100);

export const fromPaise = (paise) => Number((paise / 100).toFixed(2));

export const hasAtMostTwoDecimals = (value) =>
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

/**
 * Derive a safe, integer-paise-validated payment maximum from the backend
 * debt balance response. Handles missing debt, loading, fetch errors,
 * zero/settled balance, and invalid/non-finite/negative balance states.
 */
export const resolvePaymentBalanceState = ({
  debtId,
  balance,
  balanceLoading = false,
  balanceError = '',
}) => {
  if (!debtId) {
    return {
      status: 'no_debt',
      maxAmount: null,
      maxPaise: null,
      isSettled: false,
      canEnterAmount: false,
    };
  }

  if (balanceLoading) {
    return {
      status: 'loading',
      maxAmount: null,
      maxPaise: null,
      isSettled: false,
      canEnterAmount: false,
    };
  }

  if (balanceError) {
    return {
      status: 'error',
      maxAmount: null,
      maxPaise: null,
      isSettled: false,
      canEnterAmount: false,
    };
  }

  if (
    !balance ||
    typeof balance !== 'object' ||
    typeof balance.outstandingBalance !== 'number' ||
    !Number.isFinite(balance.outstandingBalance) ||
    balance.outstandingBalance < 0
  ) {
    return {
      status: 'invalid',
      maxAmount: null,
      maxPaise: null,
      isSettled: false,
      canEnterAmount: false,
    };
  }

  const maxPaise = toPaise(balance.outstandingBalance);
  if (!Number.isSafeInteger(maxPaise) || maxPaise < 0) {
    return {
      status: 'invalid',
      maxAmount: null,
      maxPaise: null,
      isSettled: false,
      canEnterAmount: false,
    };
  }

  if (balance.debtStatus === 'settled' || maxPaise === 0) {
    return {
      status: 'settled',
      maxAmount: 0,
      maxPaise: 0,
      isSettled: true,
      canEnterAmount: false,
    };
  }

  return {
    status: 'ready',
    maxAmount: fromPaise(maxPaise),
    maxPaise,
    isSettled: false,
    canEnterAmount: true,
  };
};

export const validatePaymentAmountAgainstBalance = ({
  amount,
  balanceState,
}) => {
  if (!balanceState || balanceState.status === 'no_debt') {
    return 'Please select a confirmed debt.';
  }
  if (balanceState.status === 'loading') {
    return 'Please wait for the outstanding balance to load.';
  }
  if (balanceState.status === 'error' || balanceState.status === 'invalid') {
    return 'A valid outstanding balance could not be determined for this debt.';
  }
  if (balanceState.isSettled) {
    return 'This debt has no remaining outstanding balance.';
  }

  const numericAmount = Number(amount);
  if (
    amount === '' ||
    amount === null ||
    amount === undefined ||
    !Number.isFinite(numericAmount)
  ) {
    return 'Please enter a valid numeric payment amount.';
  }
  if (numericAmount <= 0) {
    return 'Payment amount must be greater than 0.';
  }
  if (!hasAtMostTwoDecimals(numericAmount)) {
    return 'Payment amount can have at most 2 decimal places.';
  }
  if (toPaise(numericAmount) > balanceState.maxPaise) {
    return `Payment amount cannot exceed the outstanding balance of ${balanceState.maxAmount.toFixed(2)}.`;
  }

  return null;
};

/**
 * Deduplicate concurrent logout calls so one user action or simultaneous
 * StrictMode 401 handlers trigger at most one logout API request.
 */
export const createSingleFlightLogout = ({
  callLogoutApi,
  onStart,
  onComplete,
}) => {
  let inFlight = null;
  return () => {
    if (inFlight) {
      return inFlight;
    }
    onStart?.();
    const promise = (async () => {
      try {
        await Promise.resolve(callLogoutApi()).catch(() => {});
      } finally {
        onComplete?.();
        inFlight = null;
      }
    })();
    inFlight = promise;
    return promise;
  };
};
