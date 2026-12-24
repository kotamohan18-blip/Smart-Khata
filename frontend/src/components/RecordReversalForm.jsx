import { useEffect, useRef, useState } from 'react';
import { createPaymentReversal } from '../services/api.js';
import { createIdempotencyKey, formatCurrency } from '../utils/formatters.js';

const toPaise = (value) => Math.round(value * 100);
const fromPaise = (paise) => Number((paise / 100).toFixed(2));
const hasAtMostTwoDecimals = (value) =>
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

const buildFingerprint = ({ paymentId, amount, reason }) =>
  JSON.stringify({
    paymentId: paymentId || '',
    amount: Number.isFinite(Number(amount)) ? toPaise(Number(amount)) : amount,
    reason: (reason || '').trim(),
  });

export function RecordReversalForm({
  payment,
  paymentBalance,
  onSuccess,
  onCancel,
  onUnauthorized,
}) {
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [formDetails, setFormDetails] = useState([]);
  const [ambiguousRetry, setAmbiguousRetry] = useState(false);

  const inFlightRef = useRef(false);
  const pendingRef = useRef(null);

  const remainingReversiblePaise = paymentBalance
    ? Math.max(
        0,
        toPaise(paymentBalance.originalAmount) -
          toPaise(paymentBalance.totalReversed)
      )
    : 0;
  const remainingReversibleAmount = fromPaise(remainingReversiblePaise);

  const currentFingerprint = buildFingerprint({
    paymentId: payment?._id,
    amount,
    reason,
  });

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
    setConfirming(false);
  }, [currentFingerprint]);

  const validateClient = () => {
    const issues = [];
    const numericAmount = Number(amount);
    const trimmedReason = reason.trim();

    if (amount === '' || !Number.isFinite(numericAmount)) {
      issues.push('Please enter a valid numeric reversal amount.');
    } else if (numericAmount <= 0) {
      issues.push('Reversal amount must be greater than 0.');
    } else if (!hasAtMostTwoDecimals(numericAmount)) {
      issues.push('Reversal amount can have at most 2 decimal places.');
    } else if (toPaise(numericAmount) > remainingReversiblePaise) {
      issues.push(
        `Reversal amount cannot exceed the remaining reversible balance of ${formatCurrency(
          remainingReversibleAmount
        )}.`
      );
    }

    if (!trimmedReason) {
      issues.push('A reversal reason is required.');
    } else if (trimmedReason.length < 2) {
      issues.push('Reversal reason must be at least 2 characters long.');
    } else if (trimmedReason.length > 300) {
      issues.push('Reversal reason cannot exceed 300 characters.');
    }

    return issues;
  };

  const handleReview = (event) => {
    event.preventDefault();
    if (inFlightRef.current || submitting) return;

    setFormError('');
    setFormDetails([]);

    const issues = validateClient();
    if (issues.length > 0) {
      setFormError('Please correct the highlighted fields below.');
      setFormDetails(issues);
      return;
    }

    setConfirming(true);
  };

  const handleConfirmSubmit = async () => {
    if (inFlightRef.current || submitting || !payment) return;

    setFormError('');
    setFormDetails([]);

    const issues = validateClient();
    if (issues.length > 0) {
      setConfirming(false);
      setFormError('Please correct the highlighted fields below.');
      setFormDetails(issues);
      return;
    }

    const numericAmount = Number(amount);
    const trimmedReason = reason.trim();
    const payload = {
      amount: numericAmount,
      reason: trimmedReason,
    };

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
      const result = await createPaymentReversal(
        payment._id,
        payload,
        idempotencyKey
      );
      pendingRef.current = null;
      setAmbiguousRetry(false);
      setConfirming(false);
      setAmount('');
      setReason('');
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
      } else {
        pendingRef.current = null;
        setAmbiguousRetry(false);
        setConfirming(false);
      }

      setFormError(err.message || 'Unable to record reversal.');
      setFormDetails(Array.isArray(err.details) ? err.details : []);
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handleFullReversalPreset = () => {
    if (remainingReversibleAmount > 0) {
      setAmount(remainingReversibleAmount.toFixed(2));
    }
  };

  return (
    <div className="panel-card" style={{ marginBottom: '1.25rem' }}>
      <div className="panel-header">
        <div>
          <h2>Record Payment Reversal</h2>
          <p className="panel-subtitle">
            Reversals are append-only and reduce this payment&apos;s effective
            contribution. Settled debts may reopen automatically.
          </p>
        </div>
        <span className="pill-amber">
          Reversible: {formatCurrency(remainingReversibleAmount)}
        </span>
      </div>

      {formError && (
        <div className="alert alert-error" role="alert">
          <p>{formError}</p>
          {formDetails.length > 0 && (
            <ul className="alert-details">
              {formDetails.map((detail) => (
                <li key={detail}>{detail}</li>
              ))}
            </ul>
          )}
          {ambiguousRetry && (
            <p className="cell-small" style={{ marginTop: '0.4rem' }}>
              Your Idempotency-Key has been preserved so retrying without
              changing these fields will not create a duplicate reversal.
            </p>
          )}
        </div>
      )}

      {confirming ? (
        <div>
          <div className="alert alert-warning" role="status">
            <p>
              <strong>Confirm Reversal:</strong> You are about to reverse{' '}
              <strong>{formatCurrency(Number(amount))}</strong> from payment{' '}
              <span className="cell-mono">{payment.paymentId}</span>.
            </p>
            <p style={{ marginTop: '0.4rem' }}>
              Reason: <em>{reason.trim()}</em>
            </p>
            <p className="cell-small" style={{ marginTop: '0.4rem' }}>
              This creates an immutable reversal entry and cannot be deleted.
            </p>
          </div>

          <div className="form-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleConfirmSubmit}
              disabled={submitting}
            >
              {submitting ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  Recording Reversal...
                </>
              ) : (
                'Confirm & Record Reversal'
              )}
            </button>
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => setConfirming(false)}
              disabled={submitting}
            >
              Back to Edit
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleReview} className="inline-form" noValidate>
          <div className="form-grid-2">
            <div className="form-field">
              <label htmlFor="reversal-amount">
                Reversal Amount (INR){' '}
                <button
                  type="button"
                  className="link-button"
                  onClick={handleFullReversalPreset}
                  disabled={submitting || remainingReversibleAmount <= 0}
                >
                  Use full reversible ({formatCurrency(remainingReversibleAmount)})
                </button>
              </label>
              <input
                id="reversal-amount"
                name="amount"
                type="number"
                step="0.01"
                min="0.01"
                max={remainingReversibleAmount}
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="reversal-reason">Reason (Required)</label>
              <input
                id="reversal-reason"
                name="reason"
                type="text"
                maxLength={300}
                placeholder="e.g. UPI failed, cheque bounced, entry mistake"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                disabled={submitting}
                required
              />
            </div>
          </div>

          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || remainingReversibleAmount <= 0}
            >
              Review Reversal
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
      )}
    </div>
  );
}
