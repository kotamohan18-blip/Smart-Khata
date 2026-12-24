import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchDebtBalance, recordPayment } from '../services/api.js';
import {
  PAYMENT_METHOD_LABELS,
  createIdempotencyKey,
  formatCurrency,
} from '../utils/formatters.js';
import {
  resolvePaymentBalanceState,
  toPaise,
  validatePaymentAmountAgainstBalance,
} from '../utils/paymentBalance.js';

const PAYMENT_METHODS = Object.entries(PAYMENT_METHOD_LABELS);

const buildFingerprint = ({ debtId, amount, paymentMethod, note }) =>
  JSON.stringify({
    debtId: debtId || '',
    amount: Number.isFinite(Number(amount)) ? toPaise(Number(amount)) : amount,
    paymentMethod: paymentMethod || '',
    note: (note || '').trim(),
  });

export function RecordPaymentForm({
  eligibleDebts = [],
  customerMap = new Map(),
  lockedDebt = null,
  lockedCustomer = null,
  lockedBalance = null,
  onSuccess,
  onCancel,
  onUnauthorized,
}) {
  const isLocked = Boolean(lockedDebt);

  const [debtId, setDebtId] = useState(lockedDebt ? lockedDebt._id : '');
  const [amount, setAmount] = useState('');
  const [paymentMethod, setPaymentMethod] = useState('cash');
  const [note, setNote] = useState('');

  const [balance, setBalance] = useState(lockedBalance || null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [balanceError, setBalanceError] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [formDetails, setFormDetails] = useState([]);
  const [ambiguousRetry, setAmbiguousRetry] = useState(false);

  // Tracks in-flight request synchronously to block rapid double-clicks
  const inFlightRef = useRef(false);
  // Tracks { fingerprint, key, ambiguous } so retries reuse the same key ONLY
  // for the exact same payload and never after inputs change.
  const pendingRef = useRef(null);

  useEffect(() => {
    if (isLocked) {
      setDebtId(lockedDebt._id);
      setBalance(lockedBalance || null);
    }
  }, [isLocked, lockedDebt, lockedBalance]);

  // Fetch live balance whenever the selected debt changes in selector mode
  useEffect(() => {
    if (isLocked) return;

    if (!debtId) {
      setBalance(null);
      setBalanceError('');
      setBalanceLoading(false);
      return;
    }

    let active = true;
    const loadSelectedBalance = async () => {
      setBalanceLoading(true);
      setBalanceError('');
      setBalance(null);
      try {
        const data = await fetchDebtBalance(debtId);
        if (!active) return;
        setBalance(data);
      } catch (err) {
        if (!active) return;
        if (err.status === 401) {
          onUnauthorized?.();
          return;
        }
        setBalanceError(
          err.message || 'Unable to load the outstanding balance for this debt.'
        );
      } finally {
        if (active) setBalanceLoading(false);
      }
    };

    loadSelectedBalance();
    return () => {
      active = false;
    };
  }, [isLocked, debtId, onUnauthorized]);

  const selectedDebt = useMemo(() => {
    if (isLocked) return lockedDebt;
    return eligibleDebts.find((d) => d._id === debtId) || null;
  }, [isLocked, lockedDebt, eligibleDebts, debtId]);

  const selectedCustomer = useMemo(() => {
    if (isLocked) return lockedCustomer;
    if (!selectedDebt) return null;
    return customerMap.get(selectedDebt.customerId) || null;
  }, [isLocked, lockedCustomer, selectedDebt, customerMap]);

  const currentFingerprint = buildFingerprint({
    debtId,
    amount,
    paymentMethod,
    note,
  });

  // If the user modifies any field after an ambiguous failure, drop the old key
  useEffect(() => {
    if (
      pendingRef.current &&
      pendingRef.current.fingerprint !== currentFingerprint
    ) {
      pendingRef.current = null;
      setAmbiguousRetry(false);
      setFormError('');
      setFormDetails([]);
    }
  }, [currentFingerprint]);

  const balanceState = useMemo(
    () =>
      resolvePaymentBalanceState({
        debtId,
        balance,
        balanceLoading,
        balanceError,
      }),
    [debtId, balance, balanceLoading, balanceError]
  );

  const liveAmountError = useMemo(() => {
    if (amount === '' || !balanceState.canEnterAmount) return null;
    return validatePaymentAmountAgainstBalance({ amount, balanceState });
  }, [amount, balanceState]);

  const validateClient = () => {
    const issues = [];
    const trimmedNote = note.trim();

    const amountIssue = validatePaymentAmountAgainstBalance({
      amount,
      balanceState,
    });
    if (amountIssue) {
      issues.push(
        balanceState.status === 'ready' &&
          Number.isFinite(Number(amount)) &&
          toPaise(Number(amount)) > balanceState.maxPaise
          ? `Payment amount cannot exceed the outstanding balance of ${formatCurrency(
              balanceState.maxAmount
            )}.`
          : amountIssue
      );
    }

    if (!PAYMENT_METHOD_LABELS[paymentMethod]) {
      issues.push('Please select a valid payment method.');
    }

    if (trimmedNote.length > 300) {
      issues.push('Note cannot exceed 300 characters.');
    }

    return issues;
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (inFlightRef.current) return;

    setFormError('');
    setFormDetails([]);

    const issues = validateClient();
    if (issues.length > 0) {
      setFormError('Please correct the highlighted fields below.');
      setFormDetails(issues);
      return;
    }

    if (balanceLoading) {
      setFormError('Please wait for the outstanding balance to load.');
      return;
    }

    const numericAmount = Number(amount);
    const trimmedNote = note.trim();
    const payload = {
      debtId,
      amount: numericAmount,
      paymentMethod,
    };
    if (trimmedNote) {
      payload.note = trimmedNote;
    }

    // Reuse the existing key ONLY when retrying the exact same payload
    let idempotencyKey;
    if (
      pendingRef.current &&
      pendingRef.current.fingerprint === currentFingerprint
    ) {
      idempotencyKey = pendingRef.current.key;
    } else {
      idempotencyKey = createIdempotencyKey();
      pendingRef.current = {
        fingerprint: currentFingerprint,
        key: idempotencyKey,
        ambiguous: false,
      };
    }

    inFlightRef.current = true;
    setSubmitting(true);

    try {
      const result = await recordPayment(payload, idempotencyKey);
      pendingRef.current = null;
      setAmbiguousRetry(false);
      setAmount('');
      setNote('');
      await onSuccess?.(result);
    } catch (err) {
      if (err.status === 401) {
        pendingRef.current = null;
        setAmbiguousRetry(false);
        onUnauthorized?.();
        return;
      }

      const isAmbiguousFailure = err.status === 0 || err.status >= 500;
      if (isAmbiguousFailure) {
        pendingRef.current = {
          fingerprint: currentFingerprint,
          key: idempotencyKey,
          ambiguous: true,
        };
        setAmbiguousRetry(true);
        setFormError(
          `${
            err.message || 'The request did not complete cleanly.'
          } Because the outcome is uncertain, retrying this exact payment will safely reuse the same Idempotency-Key to avoid duplicate charges.`
        );
        setFormDetails([]);
      } else {
        // Definitive rejection (400/404/409): clear key so next corrected submit gets a new one
        pendingRef.current = null;
        setAmbiguousRetry(false);
        setFormError(
          err.message || 'Unable to record payment. Please try again.'
        );
        setFormDetails(Array.isArray(err.details) ? err.details : []);
      }
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const isDebtSettled = balanceState.isSettled;
  const maxInputAttr =
    balanceState.maxAmount !== null
      ? balanceState.maxAmount.toFixed(2)
      : undefined;
  const formattedLiveAmountError =
    liveAmountError &&
    balanceState.status === 'ready' &&
    Number.isFinite(Number(amount)) &&
    toPaise(Number(amount)) > balanceState.maxPaise
      ? `Payment amount cannot exceed the outstanding balance of ${formatCurrency(
          balanceState.maxAmount
        )}.`
      : liveAmountError;

  return (
    <div className="inline-form-card">
      <div className="inline-form-header">
        <h2>Record a payment</h2>
        <p>
          Payments are append-only and validated against the live outstanding
          balance on the server.
        </p>
      </div>

      {ambiguousRetry && formError && (
        <div className="alert alert-warning" role="alert">
          <p>{formError}</p>
        </div>
      )}

      {!ambiguousRetry && formError && (
        <div className="alert alert-error" role="alert">
          <p>{formError}</p>
          {formDetails.length > 0 && (
            <ul className="alert-list">
              {formDetails.map((detail) => (
                <li key={detail}>{detail}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} className="customer-form" noValidate>
        {!isLocked && (
          <div className="form-field">
            <label htmlFor="pay-debt">Confirmed debt *</label>
            <select
              id="pay-debt"
              name="debtId"
              value={debtId}
              onChange={(e) => {
                setDebtId(e.target.value);
                setAmount('');
              }}
              disabled={submitting}
              required
            >
              <option value="">Select a confirmed debt...</option>
              {eligibleDebts.map((debt) => {
                const customer = customerMap.get(debt.customerId);
                return (
                  <option key={debt._id} value={debt._id}>
                    {debt.transactionId} —{' '}
                    {customer ? customer.name : 'Customer'} (
                    {formatCurrency(debt.amount)})
                  </option>
                );
              })}
            </select>
          </div>
        )}

        {selectedDebt && (
          <div className="balance-summary-strip">
            <div className="balance-strip-item">
              <span className="balance-strip-label">Transaction</span>
              <span className="balance-strip-value cell-mono">
                {selectedDebt.transactionId}
              </span>
            </div>
            <div className="balance-strip-item">
              <span className="balance-strip-label">Customer</span>
              <span className="balance-strip-value">
                {selectedCustomer ? selectedCustomer.name : '—'}
              </span>
            </div>
            {balanceLoading ? (
              <div className="balance-strip-item">
                <span className="balance-strip-label">Balance</span>
                <span className="balance-strip-value cell-muted">
                  Loading...
                </span>
              </div>
            ) : balance ? (
              <>
                <div className="balance-strip-item">
                  <span className="balance-strip-label">Original amount</span>
                  <span className="balance-strip-value cell-mono">
                    {formatCurrency(balance.originalAmount)}
                  </span>
                </div>
                <div className="balance-strip-item">
                  <span className="balance-strip-label">Already paid</span>
                  <span className="balance-strip-value cell-mono">
                    {formatCurrency(balance.totalPaid)}
                  </span>
                </div>
                <div className="balance-strip-item">
                  <span className="balance-strip-label">Outstanding</span>
                  <span className="balance-strip-value cell-mono receipt-balance">
                    {formatCurrency(balance.outstandingBalance)}
                  </span>
                </div>
              </>
            ) : null}
          </div>
        )}

        {balanceError && (
          <div className="alert alert-error" role="alert">
            <p>{balanceError}</p>
          </div>
        )}

        <div className="form-grid-3">
          <div className="form-field">
            <label htmlFor="pay-amount">Payment amount (INR) *</label>
            <input
              id="pay-amount"
              name="amount"
              type="number"
              step="0.01"
              min="0.01"
              max={maxInputAttr}
              placeholder={
                balanceState.status === 'ready'
                  ? `Max ${balanceState.maxAmount.toFixed(2)}`
                  : balanceState.status === 'loading'
                    ? 'Loading balance...'
                    : balanceState.isSettled
                      ? 'Debt settled (₹0.00)'
                      : 'Select a debt first'
              }
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              disabled={submitting || !balanceState.canEnterAmount}
              aria-invalid={formattedLiveAmountError ? 'true' : undefined}
              aria-describedby={
                formattedLiveAmountError ? 'pay-amount-error' : undefined
              }
              required
            />
            {formattedLiveAmountError && (
              <p
                id="pay-amount-error"
                className="field-error"
                role="alert"
              >
                {formattedLiveAmountError}
              </p>
            )}
          </div>

          <div className="form-field">
            <label htmlFor="pay-method">Payment method *</label>
            <select
              id="pay-method"
              name="paymentMethod"
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value)}
              disabled={submitting || !balanceState.canEnterAmount}
              required
            >
              {PAYMENT_METHODS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="pay-note">
              Note <span className="optional-label">(optional)</span>
            </label>
            <input
              id="pay-note"
              name="note"
              type="text"
              maxLength={300}
              placeholder="e.g., UPI ref or receipt note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={submitting || !balanceState.canEnterAmount}
            />
          </div>
        </div>

        <div className="form-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              submitting ||
              !balanceState.canEnterAmount ||
              Boolean(liveAmountError)
            }
          >
            {submitting ? (
              <>
                <span className="btn-spinner" aria-hidden="true" />
                Recording payment...
              </>
            ) : ambiguousRetry ? (
              'Retry Same Payment'
            ) : (
              'Record Payment'
            )}
          </button>

          {onCancel && (
            <button
              type="button"
              className="btn btn-outline"
              onClick={onCancel}
              disabled={submitting}
            >
              Cancel
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
