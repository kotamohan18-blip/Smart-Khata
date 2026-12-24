import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { RecordReversalForm } from '../components/RecordReversalForm.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import {
  fetchCustomerById,
  fetchDebtById,
  fetchPaymentById,
  fetchPaymentReversals,
} from '../services/api.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  formatCurrency,
  formatDateTime,
  getPaymentMethodLabel,
  getPaymentStatusMeta,
} from '../utils/formatters.js';

export function PaymentDetailPage() {
  const { id } = useParams();
  const { shop, logout } = useAuth();
  const shopTimezone = shop?.timezone || DEFAULT_SHOP_TIMEZONE;
  const navigate = useNavigate();

  const [payment, setPayment] = useState(null);
  const [debt, setDebt] = useState(null);
  const [customer, setCustomer] = useState(null);
  const [reversals, setReversals] = useState([]);
  const [paymentBalance, setPaymentBalance] = useState(null);
  const [reversalsError, setReversalsError] = useState('');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [errorStatus, setErrorStatus] = useState(0);

  const [showReversalForm, setShowReversalForm] = useState(false);
  const [reversalSuccess, setReversalSuccess] = useState('');

  const handleUnauthorized = useCallback(() => {
    logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  const loadPayment = useCallback(async () => {
    setLoading(true);
    setError('');
    setErrorStatus(0);
    setReversalsError('');
    setDebt(null);
    setCustomer(null);
    setReversals([]);
    setPaymentBalance(null);

    try {
      const [paymentData, reversalData] = await Promise.all([
        fetchPaymentById(id),
        fetchPaymentReversals(id).catch((err) => {
          if (err.status === 401) throw err;
          setReversalsError(
            err.message || 'Unable to load reversal history.'
          );
          return null;
        }),
      ]);

      setPayment(paymentData);
      if (reversalData) {
        setReversals(
          Array.isArray(reversalData.reversals) ? reversalData.reversals : []
        );
        setPaymentBalance(reversalData.paymentBalance || null);
      }

      const lookups = [];
      if (paymentData.debtId) {
        lookups.push(
          fetchDebtById(paymentData.debtId)
            .then((d) => setDebt(d))
            .catch(() => {})
        );
      }
      if (paymentData.customerId) {
        lookups.push(
          fetchCustomerById(paymentData.customerId)
            .then((c) => setCustomer(c))
            .catch(() => {})
        );
      }
      await Promise.all(lookups);
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setPayment(null);
      setErrorStatus(err.status || 0);
      setError(err.message || 'Unable to load payment details.');
    } finally {
      setLoading(false);
    }
  }, [id, handleUnauthorized]);

  useEffect(() => {
    setShowReversalForm(false);
    setReversalSuccess('');
    loadPayment();
  }, [loadPayment]);

  const handleReversalSuccess = async (result) => {
    setShowReversalForm(false);
    const revId = result.reversal?.reversalId || '';
    const replayNote = result.idempotentReplay
      ? ' (Existing reversal confirmed — duplicate was prevented.)'
      : '';
    const debtStatusNote =
      result.debtBalance?.debtStatus === 'confirmed'
        ? ' Associated debt is active/confirmed with updated balance.'
        : '';
    setReversalSuccess(
      `Reversal ${revId} recorded.${debtStatusNote}${replayNote}`
    );
    await loadPayment();
  };

  const statusMeta = payment ? getPaymentStatusMeta(payment.status) : null;
  const canReverse =
    Boolean(payment && paymentBalance) &&
    payment.status === 'completed' &&
    !paymentBalance.isFullyReversed;

  const originalAmount =
    paymentBalance?.originalAmount ?? payment?.amount ?? 0;
  const totalReversed = paymentBalance?.totalReversed ?? 0;
  const effectiveAmount =
    paymentBalance?.effectiveAmount ?? payment?.amount ?? 0;

  return (
    <AppShell
      title={payment ? payment.paymentId : 'Payment Details'}
      subtitle="View immutable repayment record, effective contribution, and reversal history"
      headerActions={
        canReverse ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setReversalSuccess('');
              setShowReversalForm((prev) => !prev);
            }}
          >
            {showReversalForm ? 'Close Reversal Form' : 'Record Reversal'}
          </button>
        ) : null
      }
    >
      <div className="back-link-row">
        <Link to="/payments" className="back-link">
          &larr; Back to Payments
        </Link>
      </div>

      {reversalSuccess && (
        <div className="alert alert-success" role="status">
          <p>{reversalSuccess}</p>
        </div>
      )}

      {loading && (
        <div className="panel-card">
          <div className="inline-loader" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p>Loading payment details...</p>
          </div>
        </div>
      )}

      {!loading && error && (
        <div className="panel-card">
          <div className="alert alert-error" role="alert">
            <p>
              {errorStatus === 404
                ? 'Payment not found or does not belong to your shop.'
                : error}
            </p>
            {errorStatus !== 404 && errorStatus !== 400 && (
              <button
                type="button"
                className="link-button"
                onClick={loadPayment}
              >
                Try again
              </button>
            )}
          </div>
          <Link to="/payments" className="btn btn-outline btn-inline">
            Return to Payments
          </Link>
        </div>
      )}

      {!loading && !error && payment && (
        <>
          {showReversalForm && canReverse && (
            <RecordReversalForm
              payment={payment}
              paymentBalance={paymentBalance}
              onSuccess={handleReversalSuccess}
              onCancel={() => setShowReversalForm(false)}
              onUnauthorized={handleUnauthorized}
            />
          )}

          <section className="dashboard-two-col">
            <article className="panel-card">
              <div className="panel-header">
                <h2>Payment Summary</h2>
                <span className={statusMeta.className}>{statusMeta.label}</span>
              </div>

              <dl className="detail-list">
                <div className="detail-row">
                  <dt>Payment ID</dt>
                  <dd className="cell-mono">{payment.paymentId}</dd>
                </div>
                <div className="detail-row">
                  <dt>Original payment amount</dt>
                  <dd className="cell-mono">{formatCurrency(originalAmount)}</dd>
                </div>
                <div className="detail-row">
                  <dt>Total reversed</dt>
                  <dd className="cell-mono">{formatCurrency(totalReversed)}</dd>
                </div>
                <div className="detail-row">
                  <dt>Effective contribution</dt>
                  <dd className="cell-mono receipt-balance">
                    {formatCurrency(effectiveAmount)}
                  </dd>
                </div>
                <div className="detail-row">
                  <dt>Payment method</dt>
                  <dd>{getPaymentMethodLabel(payment.paymentMethod)}</dd>
                </div>
                <div className="detail-row">
                  <dt>Status</dt>
                  <dd>{statusMeta.label}</dd>
                </div>
                <div className="detail-row">
                  <dt>Payment date</dt>
                  <dd>
                    {payment.paidAt
                      ? formatDateTime(payment.paidAt, shopTimezone)
                      : formatDateTime(payment.createdAt, shopTimezone)}
                  </dd>
                </div>
                <div className="detail-row">
                  <dt>Recorded on</dt>
                  <dd>{formatDateTime(payment.createdAt, shopTimezone)}</dd>
                </div>
                <div className="detail-row">
                  <dt>Note</dt>
                  <dd>{payment.note || 'No note provided'}</dd>
                </div>
                <div className="detail-row">
                  <dt>Record ID</dt>
                  <dd className="cell-mono cell-small">{payment._id}</dd>
                </div>
              </dl>
            </article>

            <article className="panel-card">
              <div className="panel-header">
                <h2>Linked Records &amp; Audit Note</h2>
                <span className="pill-neutral">Append-only</span>
              </div>

              <dl className="detail-list">
                <div className="detail-row">
                  <dt>Debt transaction</dt>
                  <dd>
                    {debt ? (
                      <Link to={`/debts/${debt._id}`} className="cell-mono">
                        {debt.transactionId}
                      </Link>
                    ) : (
                      <Link
                        to={`/debts/${payment.debtId}`}
                        className="cell-mono cell-small"
                      >
                        {payment.debtId}
                      </Link>
                    )}
                  </dd>
                </div>
                {debt && (
                  <div className="detail-row">
                    <dt>Debt status</dt>
                    <dd>{debt.status}</dd>
                  </div>
                )}
                <div className="detail-row">
                  <dt>Customer</dt>
                  <dd>
                    {customer ? (
                      <Link to={`/customers/${customer._id}`}>
                        {customer.name}
                      </Link>
                    ) : (
                      <Link
                        to={`/customers/${payment.customerId}`}
                        className="cell-mono cell-small"
                      >
                        {payment.customerId}
                      </Link>
                    )}
                  </dd>
                </div>
              </dl>

              <div className="empty-state">
                <p className="empty-title">Immutable financial record</p>
                <p className="empty-description">
                  {paymentBalance?.isFullyReversed
                    ? 'This payment has been fully reversed. Its effective contribution is now ₹0.00.'
                    : payment.status !== 'completed'
                      ? 'Only completed payments can be reversed.'
                      : 'Historical payment and reversal records are append-only and cannot be edited or deleted.'}
                </p>
              </div>
            </article>
          </section>

          <section className="panel-card" style={{ marginTop: '1.25rem' }}>
            <div className="panel-header">
              <div>
                <h2>Reversal History</h2>
                <p className="panel-subtitle">
                  Chronological append-only reversals applied to this payment
                </p>
              </div>
              <span className="pill-neutral">
                {reversals.length} reversal{reversals.length === 1 ? '' : 's'}
              </span>
            </div>

            {reversalsError && (
              <div className="alert alert-error" role="alert">
                <p>{reversalsError}</p>
              </div>
            )}

            {!reversalsError && reversals.length === 0 && (
              <div className="empty-state">
                <p className="empty-title">No reversals recorded</p>
                <p className="empty-description">
                  This payment has not been reversed. Its full amount counts
                  toward the linked debt.
                </p>
              </div>
            )}

            {!reversalsError && reversals.length > 0 && (
              <div className="table-responsive">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Reversal ID</th>
                      <th>Amount</th>
                      <th>Reason</th>
                      <th>Effective Date</th>
                      <th>Recorded At</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reversals.map((rev) => (
                      <tr key={rev._id}>
                        <td className="cell-mono">{rev.reversalId}</td>
                        <td className="cell-mono">
                          {formatCurrency(rev.amount)}
                        </td>
                        <td>{rev.reason}</td>
                        <td>{formatDateTime(rev.effectiveAt, shopTimezone)}</td>
                        <td>{formatDateTime(rev.createdAt, shopTimezone)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </AppShell>
  );
}
