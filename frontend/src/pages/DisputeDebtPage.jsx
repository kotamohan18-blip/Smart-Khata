import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { BackendStatusBadge } from '../components/BackendStatusBadge.jsx';
import { BrandLogo } from '../components/BrandLogo.jsx';
import { submitCustomerDispute } from '../services/api.js';
import { formatDateTime } from '../utils/formatters.js';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

export function DisputeDebtPage() {
  const [searchParams] = useSearchParams();
  const initialTx = (searchParams.get('tx') || '').trim();

  const [transactionId, setTransactionId] = useState(initialTx);
  const [phone, setPhone] = useState('');
  const [reason, setReason] = useState('');
  const [details, setDetails] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [errorDetails, setErrorDetails] = useState([]);
  const [submittedDispute, setSubmittedDispute] = useState(null);
  const [successMessage, setSuccessMessage] = useState('');

  const inFlightRef = useRef(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (inFlightRef.current || submitting) return;

    setError('');
    setErrorDetails([]);
    setSuccessMessage('');

    const cleanTx = transactionId.trim();
    const cleanPhone = phone.trim();
    const cleanReason = reason.trim();
    const cleanDetails = details.trim();
    const issues = [];

    if (!cleanTx) {
      issues.push('Transaction ID is required.');
    }
    if (!INDIAN_MOBILE_REGEX.test(cleanPhone)) {
      issues.push(
        'Phone number must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }
    if (!cleanReason) {
      issues.push('Dispute reason is required.');
    } else if (cleanReason.length < 2) {
      issues.push('Dispute reason must be at least 2 characters long.');
    } else if (cleanReason.length > 300) {
      issues.push('Dispute reason cannot exceed 300 characters.');
    }
    if (cleanDetails.length > 500) {
      issues.push('Supporting details cannot exceed 500 characters.');
    }

    if (issues.length > 0) {
      setError('Please correct the highlighted fields below.');
      setErrorDetails(issues);
      return;
    }

    inFlightRef.current = true;
    setSubmitting(true);
    try {
      const data = await submitCustomerDispute({
        transactionId: cleanTx,
        phone: cleanPhone,
        reason: cleanReason,
        details: cleanDetails || undefined,
      });
      setSubmittedDispute(data.dispute || { transactionId: cleanTx });
      setSuccessMessage(data.message || 'Dispute submitted successfully.');
    } catch (err) {
      setError(err.message || 'Unable to submit dispute. Please try again.');
      setErrorDetails(Array.isArray(err.details) ? err.details : []);
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handleReset = () => {
    setSubmittedDispute(null);
    setTransactionId('');
    setPhone('');
    setReason('');
    setDetails('');
    setError('');
    setErrorDetails([]);
    setSuccessMessage('');
  };

  return (
    <div className="auth-shell">
      <aside className="auth-brand-panel">
        <div className="auth-brand-top">
          <BrandLogo inverted />
          <p className="auth-tagline">Customer Dispute Submission</p>
        </div>

        <div className="auth-brand-copy">
          <h1>Report an incorrect credit entry for shopkeeper review.</h1>
          <p>
            If a credit amount, due date, or entry does not match your records,
            you can raise an auditable dispute using your Transaction ID and
            registered mobile number.
          </p>
          <ul className="auth-points">
            <li>Raising a dispute does not erase the debt or record payment</li>
            <li>The shopkeeper reviews your reason and resolves the entry</li>
            <li>No Smart Khata customer account is required</li>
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
          {submittedDispute ? (
            <div>
              <div className="auth-card-header">
                <span className="pill-red">Disputed</span>
                <h2 style={{ marginTop: '0.6rem' }}>Dispute Submitted</h2>
                <p>{successMessage}</p>
              </div>

              <div className="alert alert-warning" role="status">
                <p>
                  Raising a dispute places this credit entry under review. It
                  does not automatically erase the debt or record a payment.
                </p>
              </div>

              <dl className="detail-list" style={{ marginBottom: '1.25rem' }}>
                <div className="detail-row">
                  <dt>Transaction ID</dt>
                  <dd className="cell-mono">{submittedDispute.transactionId}</dd>
                </div>
                {submittedDispute.eventId && (
                  <div className="detail-row">
                    <dt>Dispute reference</dt>
                    <dd className="cell-mono">{submittedDispute.eventId}</dd>
                  </div>
                )}
                <div className="detail-row">
                  <dt>Status</dt>
                  <dd>Disputed (under review)</dd>
                </div>
                {submittedDispute.createdAt && (
                  <div className="detail-row">
                    <dt>Submitted at</dt>
                    <dd>{formatDateTime(submittedDispute.createdAt)}</dd>
                  </div>
                )}
              </dl>

              <button
                type="button"
                className="btn btn-primary btn-full"
                onClick={handleReset}
              >
                Submit another dispute
              </button>

              <p className="auth-switch">
                Confirming a valid entry instead?{' '}
                <Link to="/confirm">Confirm with OTP</Link>
              </p>
            </div>
          ) : (
            <div>
              <div className="auth-card-header">
                <h2>Raise a Debt Dispute</h2>
                <p>
                  Enter the Transaction ID, your registered 10-digit mobile
                  number, and the reason for disputing this entry.
                </p>
              </div>

              <div className="alert alert-warning" role="status">
                <p>
                  Raising a dispute does not erase the debt or record a payment.
                  The shopkeeper will review and resolve it.
                </p>
              </div>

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

              <form onSubmit={handleSubmit} className="auth-form" noValidate>
                <div className="form-field">
                  <label htmlFor="dispute-tx-id">Transaction ID</label>
                  <input
                    id="dispute-tx-id"
                    name="transactionId"
                    type="text"
                    placeholder="e.g. SK-20261223-A1B2C3D4E5"
                    value={transactionId}
                    onChange={(e) => setTransactionId(e.target.value)}
                    disabled={submitting}
                    autoComplete="off"
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="dispute-phone">Registered Phone Number</label>
                  <input
                    id="dispute-phone"
                    name="phone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="10-digit mobile number"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    disabled={submitting}
                    autoComplete="tel-national"
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="dispute-reason">
                    Dispute Reason (Required)
                  </label>
                  <input
                    id="dispute-reason"
                    name="reason"
                    type="text"
                    maxLength={300}
                    placeholder="e.g. Wrong amount entered, already paid in cash"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    disabled={submitting}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="dispute-details">
                    Supporting Details{' '}
                    <span className="optional-label">(optional)</span>
                  </label>
                  <input
                    id="dispute-details"
                    name="details"
                    type="text"
                    maxLength={500}
                    placeholder="Any additional context for the shopkeeper"
                    value={details}
                    onChange={(e) => setDetails(e.target.value)}
                    disabled={submitting}
                  />
                </div>

                <button
                  type="submit"
                  className="btn btn-primary btn-full"
                  disabled={submitting}
                >
                  {submitting ? (
                    <>
                      <span className="btn-spinner" aria-hidden="true" />
                      Submitting dispute...
                    </>
                  ) : (
                    'Submit Dispute'
                  )}
                </button>
              </form>

              <p className="auth-switch">
                Confirming a valid entry?{' '}
                <Link to="/confirm">Confirm with OTP</Link> ·{' '}
                <Link to="/login">Shopkeeper sign in</Link>
              </p>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
