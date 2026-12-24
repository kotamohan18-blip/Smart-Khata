import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchCustomerLedger } from '../services/api.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  formatCurrency,
  formatDate,
  formatDateTime,
  getDebtStatusMeta,
  getPaymentMethodLabel,
} from '../utils/formatters.js';

export function CustomerDetailPage() {
  const { id } = useParams();
  const { shop, logout } = useAuth();
  const navigate = useNavigate();

  const [ledger, setLedger] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [errorStatus, setErrorStatus] = useState(0);

  const loadLedger = useCallback(async () => {
    setLoading(true);
    setError('');
    setErrorStatus(0);

    try {
      const data = await fetchCustomerLedger(id);
      setLedger(data);
    } catch (err) {
      if (err.status === 401) {
        logout();
        navigate('/login', { replace: true });
        return;
      }
      setLedger(null);
      setErrorStatus(err.status || 0);
      setError(err.message || 'Unable to load customer ledger.');
    } finally {
      setLoading(false);
    }
  }, [id, logout, navigate]);

  useEffect(() => {
    loadLedger();
  }, [loadLedger]);

  const customer = ledger?.customer;
  const summary = ledger?.summary;
  const debts = ledger?.debts || [];
  const payments = ledger?.payments || [];
  const shopTimezone =
    ledger?.shopTimezone || shop?.timezone || DEFAULT_SHOP_TIMEZONE;

  return (
    <AppShell
      title={customer ? customer.name : 'Customer Ledger'}
      subtitle="View customer contact details, credit summary, debt history, and payments"
      headerActions={
        customer ? (
          <button
            type="button"
            className="btn btn-outline"
            onClick={loadLedger}
            disabled={loading}
          >
            Refresh
          </button>
        ) : null
      }
    >
      <div className="back-link-row">
        <Link to="/customers" className="back-link">
          &larr; Back to Customers
        </Link>
      </div>

      {loading && (
        <div className="panel-card">
          <div className="inline-loader" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p>Loading customer ledger...</p>
          </div>
        </div>
      )}

      {!loading && error && (
        <div className="panel-card">
          <div className="alert alert-error" role="alert">
            <p>
              {errorStatus === 404
                ? 'Customer not found or does not belong to your shop.'
                : error}
            </p>
            {errorStatus !== 404 && errorStatus !== 400 && (
              <button
                type="button"
                className="link-button"
                onClick={loadLedger}
              >
                Try again
              </button>
            )}
          </div>
          <Link to="/customers" className="btn btn-outline btn-inline">
            Return to Customers
          </Link>
        </div>
      )}

      {!loading && !error && customer && summary && (
        <>
          <section className="section-block">
            <div className="summary-grid">
              <article className="summary-card">
                <p className="summary-label">Total Outstanding Balance</p>
                <p className="summary-value cell-mono">
                  {formatCurrency(summary.totalOutstandingBalance)}
                </p>
                <p className="summary-note">
                  Unpaid balance on confirmed debts ({summary.overdueDebtCount}{' '}
                  overdue).
                </p>
              </article>

              <article className="summary-card">
                <p className="summary-label">Total Confirmed Credit</p>
                <p className="summary-value cell-mono">
                  {formatCurrency(summary.totalConfirmedCredit)}
                </p>
                <p className="summary-note">
                  Original principal across confirmed and settled debts.
                </p>
              </article>

              <article className="summary-card">
                <p className="summary-label">Total Effective Payments</p>
                <p className="summary-value cell-mono">
                  {formatCurrency(summary.totalEffectivePayments)}
                </p>
                <p className="summary-note">
                  Net payments after deducting{' '}
                  {formatCurrency(summary.totalReversedPayments)} in reversals.
                </p>
              </article>

              <article className="summary-card">
                <p className="summary-label">Pending Confirmations</p>
                <p className="summary-value">
                  {summary.pendingConfirmationCount}
                </p>
                <p className="summary-note">
                  Awaiting OTP ({formatCurrency(summary.pendingConfirmationAmount)}{' '}
                  excluded from confirmed balance).
                </p>
              </article>
            </div>
          </section>

          <section className="panel-card" style={{ marginBottom: '1.25rem' }}>
            <div className="panel-header">
              <h2>Customer Profile</h2>
              <span
                className={customer.isActive ? 'pill-green' : 'pill-neutral'}
              >
                {customer.isActive ? 'Active' : 'Inactive'}
              </span>
            </div>

            <dl className="detail-list">
              <div className="detail-row">
                <dt>Customer name</dt>
                <dd>{customer.name}</dd>
              </div>
              <div className="detail-row">
                <dt>Phone number</dt>
                <dd className="cell-mono">{customer.phone}</dd>
              </div>
              <div className="detail-row">
                <dt>Email</dt>
                <dd>{customer.email || 'Not provided'}</dd>
              </div>
              <div className="detail-row">
                <dt>Created on</dt>
                <dd>{formatDateTime(customer.createdAt, shopTimezone)}</dd>
              </div>
            </dl>
          </section>

          <section className="dashboard-two-col">
            <article className="panel-card">
              <div className="panel-header">
                <div>
                  <h2>Debt History</h2>
                  <p className="panel-subtitle">
                    Original amount, effective paid, and remaining balance per
                    debt
                  </p>
                </div>
                <span className="pill-neutral">{debts.length} total</span>
              </div>

              {debts.length === 0 ? (
                <div className="empty-state">
                  <p className="empty-title">No debts for this customer</p>
                  <p className="empty-description">
                    Credit entries created for {customer.name} will appear here.
                  </p>
                  <Link to="/debts" className="btn btn-primary btn-inline">
                    Go to Debts
                  </Link>
                </div>
              ) : (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Transaction</th>
                        <th>Original</th>
                        <th>Paid</th>
                        <th>Outstanding</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {debts.map((debt) => {
                        const meta = getDebtStatusMeta(debt.status);
                        return (
                          <tr key={debt._id}>
                            <td>
                              <Link
                                to={`/debts/${debt._id}`}
                                className="cell-mono"
                              >
                                {debt.transactionId}
                              </Link>
                              <div className="cell-small">
                                Due {formatDate(debt.dueDate, shopTimezone)}
                              </div>
                            </td>
                            <td className="cell-mono">
                              {formatCurrency(debt.originalAmount)}
                            </td>
                            <td className="cell-mono">
                              {formatCurrency(debt.totalPaid)}
                            </td>
                            <td className="cell-mono">
                              {formatCurrency(debt.outstandingBalance)}
                            </td>
                            <td>
                              <span className={meta.className}>
                                {meta.label}
                              </span>
                              {debt.isOverdue && (
                                <div style={{ marginTop: '0.25rem' }}>
                                  <span className="pill-red">Overdue</span>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </article>

            <article className="panel-card">
              <div className="panel-header">
                <div>
                  <h2>Payment History</h2>
                  <p className="panel-subtitle">
                    Payments and any applied reversals for {customer.name}
                  </p>
                </div>
                <span className="pill-neutral">{payments.length} total</span>
              </div>

              {payments.length === 0 ? (
                <div className="empty-state">
                  <p className="empty-title">No payments recorded</p>
                  <p className="empty-description">
                    Payments recorded against {customer.name}&apos;s confirmed
                    debts will appear here.
                  </p>
                </div>
              ) : (
                <div className="table-responsive">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Payment</th>
                        <th>Debt</th>
                        <th>Original</th>
                        <th>Effective</th>
                        <th>Reversals</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((pay) => (
                        <tr key={pay._id}>
                          <td>
                            <Link
                              to={`/payments/${pay._id}`}
                              className="cell-mono"
                            >
                              {pay.paymentId}
                            </Link>
                            <div className="cell-small">
                              {getPaymentMethodLabel(pay.paymentMethod)} ·{' '}
                              {formatDateTime(
                                pay.paidAt || pay.createdAt,
                                shopTimezone
                              )}
                            </div>
                          </td>
                          <td>
                            {pay.debtTransactionId ? (
                              <Link
                                to={`/debts/${pay.debtId}`}
                                className="cell-mono"
                              >
                                {pay.debtTransactionId}
                              </Link>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="cell-mono">
                            {formatCurrency(pay.originalAmount)}
                          </td>
                          <td className="cell-mono">
                            {formatCurrency(pay.effectiveAmount)}
                          </td>
                          <td>
                            {pay.reversalCount > 0 ? (
                              <span className="pill-red">
                                -{formatCurrency(pay.totalReversed)} (
                                {pay.reversalCount})
                              </span>
                            ) : (
                              <span className="cell-muted">None</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </article>
          </section>
        </>
      )}
    </AppShell>
  );
}
