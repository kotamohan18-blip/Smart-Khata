import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchShopDashboard } from '../services/api.js';
import {
  formatCurrency,
  formatDate,
  formatDateTime,
  getDebtStatusMeta,
  getPaymentMethodLabel,
} from '../utils/formatters.js';

export function DashboardPage() {
  const { user, shop, logout } = useAuth();
  const navigate = useNavigate();

  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const isShopProfileIncomplete = !shop.phone || !shop.address;

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchShopDashboard();
      setDashboard(data);
    } catch (err) {
      if (err.status === 401) {
        logout();
        navigate('/login', { replace: true });
        return;
      }
      setError(
        err.message || 'Unable to load dashboard metrics. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  }, [logout, navigate]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard]);

  const metrics = dashboard?.metrics;
  const recentPayments = dashboard?.recentPayments || [];
  const recentDebts = dashboard?.recentDebts || [];
  const shopTimezone = dashboard?.shopTimezone || shop?.timezone || 'Asia/Kolkata';

  return (
    <AppShell
      title={`Welcome, ${shop.shopName}`}
      subtitle={`Signed in as ${user.name} · Digital Credit Management System`}
      headerActions={
        <button
          type="button"
          className="btn btn-outline"
          onClick={loadDashboard}
          disabled={loading}
        >
          Refresh
        </button>
      }
    >
      {isShopProfileIncomplete && (
        <div className="alert alert-warning" role="status">
          <p>
            Your shop profile is incomplete (missing{' '}
            {!shop.phone && !shop.address
              ? 'shop phone number and address'
              : !shop.phone
                ? 'shop phone number'
                : 'shop address'}
            ).{' '}
            <Link to="/settings">Complete your shop profile</Link>
          </p>
        </div>
      )}

      {error && (
        <div className="alert alert-error" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="link-button"
            onClick={loadDashboard}
          >
            Try again
          </button>
        </div>
      )}

      <section aria-labelledby="summary-heading" className="section-block">
        <div className="section-header">
          <h2 id="summary-heading">Shop Overview</h2>
          <span className="pill-neutral">Timezone: {shopTimezone}</span>
        </div>

        {loading && !dashboard ? (
          <div className="panel-card">
            <div className="inline-loader" role="status" aria-live="polite">
              <div className="spinner" aria-hidden="true" />
              <p>Loading shop metrics...</p>
            </div>
          </div>
        ) : metrics ? (
          <div className="summary-grid">
            <article className="summary-card">
              <p className="summary-label">Total Outstanding Balance</p>
              <p className="summary-value cell-mono">
                {formatCurrency(metrics.totalOutstandingBalance)}
              </p>
              <p className="summary-note">
                Unpaid balance from confirmed, non-settled debts (excludes
                pending, disputed, and cancelled entries).
              </p>
            </article>

            <article className="summary-card">
              <p className="summary-label">Total Collected Payments</p>
              <p className="summary-value cell-mono">
                {formatCurrency(metrics.totalCollectedPayments)}
              </p>
              <p className="summary-note">
                Net completed payments after deducting recorded payment
                reversals.
              </p>
            </article>

            <article className="summary-card">
              <p className="summary-label">Active Customers</p>
              <p className="summary-value">{metrics.activeCustomersCount}</p>
              <p className="summary-note">
                Customers marked active in your shop ({metrics.totalCustomersCount}{' '}
                total).
              </p>
            </article>

            <article className="summary-card">
              <p className="summary-label">Pending Confirmations</p>
              <p className="summary-value">
                {metrics.pendingConfirmationsCount}
              </p>
              <p className="summary-note">
                Credit entries awaiting customer OTP confirmation before
                payments can be recorded.
              </p>
            </article>

            <article className="summary-card">
              <p className="summary-label">Overdue Debts</p>
              <p className="summary-value">{metrics.overdueDebtsCount}</p>
              <p className="summary-note">
                Confirmed debts with remaining balance past their due date in{' '}
                {shopTimezone}.
              </p>
            </article>
          </div>
        ) : null}
      </section>

      <section className="dashboard-two-col">
        <article className="panel-card">
          <div className="panel-header">
            <h3>Recent Debt Entries</h3>
            <Link to="/debts" className="link-button">
              View all
            </Link>
          </div>

          {loading && !dashboard ? (
            <div className="inline-loader" role="status">
              <div className="spinner" aria-hidden="true" />
              <p>Loading recent debts...</p>
            </div>
          ) : recentDebts.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">No debts recorded yet</p>
              <p className="empty-description">
                Create a credit entry from the Debts page to track customer
                confirmations and balances.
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
                    <th>Customer</th>
                    <th>Outstanding</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recentDebts.map((debt) => {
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
                        <td>{debt.customerName || '—'}</td>
                        <td className="cell-mono">
                          {formatCurrency(debt.outstandingBalance)}
                          <div className="cell-small">
                            of {formatCurrency(debt.originalAmount)}
                          </div>
                        </td>
                        <td>
                          <span className={meta.className}>{meta.label}</span>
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
            <h3>Recent Payments</h3>
            <Link to="/payments" className="link-button">
              View all
            </Link>
          </div>

          {loading && !dashboard ? (
            <div className="inline-loader" role="status">
              <div className="spinner" aria-hidden="true" />
              <p>Loading recent payments...</p>
            </div>
          ) : recentPayments.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">No payments recorded yet</p>
              <p className="empty-description">
                Payments recorded against confirmed debts will appear here with
                reversal-adjusted totals.
              </p>
              <Link to="/payments" className="btn btn-primary btn-inline">
                Go to Payments
              </Link>
            </div>
          ) : (
            <div className="table-responsive">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Payment</th>
                    <th>Customer</th>
                    <th>Effective</th>
                    <th>Method</th>
                  </tr>
                </thead>
                <tbody>
                  {recentPayments.map((pay) => (
                    <tr key={pay._id}>
                      <td>
                        <Link
                          to={`/payments/${pay._id}`}
                          className="cell-mono"
                        >
                          {pay.paymentId}
                        </Link>
                        <div className="cell-small">
                          {formatDateTime(
                            pay.paidAt || pay.createdAt,
                            shopTimezone
                          )}
                        </div>
                      </td>
                      <td>{pay.customerName || '—'}</td>
                      <td className="cell-mono">
                        {formatCurrency(pay.effectiveAmount)}
                        {pay.totalReversed > 0 && (
                          <div className="cell-small">
                            Reversed {formatCurrency(pay.totalReversed)}
                          </div>
                        )}
                      </td>
                      <td>{getPaymentMethodLabel(pay.paymentMethod)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>
      </section>

      <section className="panel-card" style={{ marginTop: '1.25rem' }}>
        <div className="panel-header">
          <h3>Shop Profile</h3>
          <span className="pill-green">Authenticated</span>
        </div>
        <dl className="detail-list">
          <div className="detail-row">
            <dt>Shop name</dt>
            <dd>{shop.shopName}</dd>
          </div>
          <div className="detail-row">
            <dt>Shop phone</dt>
            <dd>{shop.phone || 'Not provided'}</dd>
          </div>
          <div className="detail-row">
            <dt>Shop address</dt>
            <dd>{shop.address || 'Not provided'}</dd>
          </div>
          <div className="detail-row">
            <dt>Owner name</dt>
            <dd>{user.name}</dd>
          </div>
          <div className="detail-row">
            <dt>Email</dt>
            <dd>{user.email}</dd>
          </div>
          <div className="detail-row">
            <dt>Role</dt>
            <dd className="capitalize">{user.role}</dd>
          </div>
        </dl>
      </section>
    </AppShell>
  );
}
