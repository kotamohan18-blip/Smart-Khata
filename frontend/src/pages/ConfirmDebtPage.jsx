import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { BackendStatusBadge } from '../components/BackendStatusBadge.jsx';
import { BrandLogo } from '../components/BrandLogo.jsx';
import {
  confirmCustomerDebt,
  resendCustomerDebtOtp,
} from '../services/api.js';
import { formatCurrency, formatDate, formatDateTime } from '../utils/formatters.js';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const OTP_REGEX = /^\d{6}$/;

export function ConfirmDebtPage() {
  const [searchParams] = useSearchParams();
  const initialTx = (searchParams.get('tx') || '').trim();

  const [transactionId, setTransactionId] = useState(initialTx);
  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  const [error, setError] = useState('');
  const [errorDetails, setErrorDetails] = useState([]);
  const [infoMessage, setInfoMessage] = useState('');
  const [confirmedReceipt, setConfirmedReceipt] = useState(null);

  const inFlightRef = useRef(false);

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const validateTxAndPhone = () => {
    const issues = [];
    const cleanTx = transactionId.trim();
    const cleanPhone = phone.trim();

    if (!cleanTx) {
      issues.push('Transaction ID is required.');
    }
    if (!INDIAN_MOBILE_REGEX.test(cleanPhone)) {
      issues.push(
        'Phone number must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }
    return { issues, cleanTx, cleanPhone };
  };

  const handleConfirmSubmit = async (event) => {
    event.preventDefault();
    if (inFlightRef.current || submitting || resending) return;

    setError('');
    setErrorDetails([]);
    setInfoMessage('');

    const { issues, cleanTx, cleanPhone } = validateTxAndPhone();
    const cleanOtp = otp.trim();
    if (!OTP_REGEX.test(cleanOtp)) {
      issues.push('OTP must be a valid 6-digit number.');
    }

    if (issues.length > 0) {
      setError('Please correct the highlighted fields below.');
      setErrorDetails(issues);
      return;
    }

    inFlightRef.current = true;
    setSubmitting(true);
    try {
      const data = await confirmCustomerDebt({
        transactionId: cleanTx,
        phone: cleanPhone,
        otp: cleanOtp,
      });
      setOtp('');
      setConfirmedReceipt(data.receipt || { transactionId: cleanTx });
      setInfoMessage(data.message || 'Debt confirmed successfully.');
    } catch (err) {
      const details = Array.isArray(err.details) ? [...err.details] : [];
      if (
        typeof err.attemptsRemaining === 'number' &&
        err.attemptsRemaining >= 0
      ) {
        details.push(`Verification attempts remaining: ${err.attemptsRemaining}`);
      }
      setError(err.message || 'Unable to confirm debt. Please try again.');
      setErrorDetails(details);
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (inFlightRef.current || submitting || resending || resendCooldown > 0) {
      return;
    }

    setError('');
    setErrorDetails([]);
    setInfoMessage('');

    const { issues, cleanTx, cleanPhone } = validateTxAndPhone();
    if (issues.length > 0) {
      setError('Enter your Transaction ID and registered phone number to resend OTP.');
      setErrorDetails(issues);
      return;
    }

    inFlightRef.current = true;
    setResending(true);
    try {
      const data = await resendCustomerDebtOtp({
        transactionId: cleanTx,
        phone: cleanPhone,
      });
      const mins = data.expiresInSeconds
        ? Math.round(data.expiresInSeconds / 60)
        : 5;
      setOtp('');
      setResendCooldown(60);
      setInfoMessage(
        `${data.message || 'Confirmation OTP sent.'} Valid for ${mins} minutes.`
      );
    } catch (err) {
      if (
        typeof err.retryAfterSeconds === 'number' &&
        err.retryAfterSeconds > 0
      ) {
        setResendCooldown(err.retryAfterSeconds);
      }
      setError(err.message || 'Unable to resend OTP right now.');
      setErrorDetails(Array.isArray(err.details) ? err.details : []);
    } finally {
      inFlightRef.current = false;
      setResending(false);
    }
  };

  const handleReset = () => {
    setConfirmedReceipt(null);
    setTransactionId('');
    setPhone('');
    setOtp('');
    setError('');
    setErrorDetails([]);
    setInfoMessage('');
  };

  return (
    <div className="auth-shell">
      <aside className="auth-brand-panel">
        <div className="auth-brand-top">
          <BrandLogo inverted />
          <p className="auth-tagline">Customer Credit Confirmation</p>
        </div>

        <div className="auth-brand-copy">
          <h1>Verify your credit entry with a one-time OTP.</h1>
          <p>
            Confirming a credit entry verifies that you acknowledge the
            recorded amount and due date with the shopkeeper. No Smart Khata
            account is required.
          </p>
          <ul className="auth-points">
            <li>Enter the Transaction ID shared by the shopkeeper</li>
            <li>Verify using your registered 10-digit mobile number</li>
            <li>Confirming acknowledges credit — it does not record payment</li>
          </ul>
        </div>

        <div className="auth-brand-footer">
          <BackendStatusBadge />
        </div>
      </aside>

      <main className="auth-form-panel">
        <div className="auth-mobile-header">
          <BrandLogo />
          <BackendStatusBadge compact />
        </div>

        <div className="auth-card">
          {confirmedReceipt ? (
            <div>
              <div className="auth-card-header">
                <span className="pill-green">Confirmed</span>
                <h2 style={{ marginTop: '0.6rem' }}>Credit Entry Confirmed</h2>
                <p>
                  {infoMessage ||
                    'This credit entry has been confirmed. No payment has been recorded.'}
                </p>
              </div>

              <div className="alert alert-warning" role="status">
                <p>
                  Confirmation acknowledges the credit balance below. Repayment
                  will be recorded separately when you pay the shopkeeper.
                </p>
              </div>

              <dl className="detail-list" style={{ marginBottom: '1.25rem' }}>
                <div className="detail-row">
                  <dt>Transaction ID</dt>
                  <dd className="cell-mono">{confirmedReceipt.transactionId}</dd>
                </div>
                {confirmedReceipt.shopName && (
                  <div className="detail-row">
                    <dt>Shop</dt>
                    <dd>{confirmedReceipt.shopName}</dd>
                  </div>
                )}
                {confirmedReceipt.customerName && (
                  <div className="detail-row">
                    <dt>Customer</dt>
                    <dd>{confirmedReceipt.customerName}</dd>
                  </div>
                )}
                {typeof confirmedReceipt.originalAmount === 'number' && (
                  <div className="detail-row">
                    <dt>Credit amount</dt>
                    <dd className="cell-mono">
                      {formatCurrency(confirmedReceipt.originalAmount)}
                    </dd>
                  </div>
                )}
                {typeof confirmedReceipt.outstandingBalance === 'number' && (
                  <div className="detail-row">
                    <dt>Outstanding balance</dt>
                    <dd className="cell-mono">
                      {formatCurrency(confirmedReceipt.outstandingBalance)}
                    </dd>
                  </div>
                )}
                {confirmedReceipt.description && (
                  <div className="detail-row">
                    <dt>Description</dt>
                    <dd>{confirmedReceipt.description}</dd>
                  </div>
                )}
                {confirmedReceipt.dueDate && (
                  <div className="detail-row">
                    <dt>Due date</dt>
                    <dd>{formatDate(confirmedReceipt.dueDate)}</dd>
                  </div>
                )}
                {confirmedReceipt.confirmedAt && (
                  <div className="detail-row">
                    <dt>Confirmed at</dt>
                    <dd>{formatDateTime(confirmedReceipt.confirmedAt)}</dd>
                  </div>
                )}
              </dl>

              <div className="form-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-full"
                  onClick={handleReset}
                >
                  Confirm another credit entry
                </button>
              </div>

              <p className="auth-switch">
                Are you a shopkeeper? <Link to="/login">Sign in</Link>
              </p>
            </div>
          ) : (
            <div>
              <div className="auth-card-header">
                <h2>Confirm Credit Entry</h2>
                <p>
                  Enter your Transaction ID, registered phone number, and the
                  6-digit OTP to confirm this credit entry.
                </p>
              </div>

              {infoMessage && (
                <div className="alert alert-success" role="status">
                  <p>{infoMessage}</p>
                </div>
              )}

              {error && (
                <div className="alert alert-error" role="alert">
                  <p>{error}</p>
                  {errorDetails.length > 0 && (
                    <ul className="alert-details">
                      {errorDetails.map((detail) => (
                        <li key={detail}>{detail}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <form onSubmit={handleConfirmSubmit} className="auth-form" noValidate>
                <div className="form-field">
                  <label htmlFor="confirm-tx-id">Transaction ID</label>
                  <input
                    id="confirm-tx-id"
                    name="transactionId"
                    type="text"
                    placeholder="e.g. SK-20261222-A1B2C3D4E5"
                    value={transactionId}
                    onChange={(e) => setTransactionId(e.target.value)}
                    disabled={submitting || resending}
                    autoComplete="off"
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="confirm-phone">Registered Phone Number</label>
                  <input
                    id="confirm-phone"
                    name="phone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="10-digit mobile number"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    disabled={submitting || resending}
                    autoComplete="tel-national"
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="confirm-otp">6-Digit OTP</label>
                  <input
                    id="confirm-otp"
                    name="otp"
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="Enter 6-digit OTP"
                    value={otp}
                    onChange={(e) => setOtp(e.target.value)}
                    disabled={submitting || resending}
                    autoComplete="one-time-code"
                    required
                  />
                </div>

                <button
                  type="submit"
                  className="btn btn-primary btn-full"
                  disabled={submitting || resending}
                >
                  {submitting ? (
                    <>
                      <span className="btn-spinner" aria-hidden="true" />
                      Confirming...
                    </>
                  ) : (
                    'Confirm Debt'
                  )}
                </button>

                <button
                  type="button"
                  className="btn btn-outline btn-full"
                  onClick={handleResendOtp}
                  disabled={submitting || resending || resendCooldown > 0}
                >
                  {resending
                    ? 'Sending OTP...'
                    : resendCooldown > 0
                      ? `Resend OTP (${resendCooldown}s)`
                      : 'Resend OTP'}
                </button>
              </form>

              <p className="auth-switch">
                Are you a shopkeeper? <Link to="/login">Sign in</Link>
              </p>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
