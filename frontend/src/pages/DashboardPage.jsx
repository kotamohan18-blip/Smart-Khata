import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchShopDashboard, runShopRemindersApi } from '../services/api.js';
import { formatCurrency, formatDateTime } from '../utils/formatters.js';
import {
  formatMonthLabel,
  getActivityPresentation,
  pluralize,
  resolveDashboardRemindersEnabled,
  summarizeReminderRunResult,
} from '../utils/dashboardView.js';

function KpiIcon({ name, tone }) {
  const props = {
    className: `kpi-icon ${tone}`,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.9',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  };

  switch (name) {
    case 'wallet':
      return (
        <svg {...props}>
          <path d="M21 12V7H5a2 2 0 0 1 0-4h14v4" />
          <path d="M3 5v14a2 2 0 0 0 2 2h16v-5" />
          <path d="M18 12a2 2 0 0 0 0 4h4v-4z" />
        </svg>
      );
    case 'check':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case 'clock':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      );
    case 'alert':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      );
    default:
      return null;
  }
}

export function DashboardPage() {
  const { user, shop, logout } = useAuth();
  const navigate = useNavigate();

  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [reminderDialogOpen, setReminderDialogOpen] = useState(false);
  const [runningReminders, setRunningReminders] = useState(false);
  const [reminderFeedback, setReminderFeedback] = useState(null);
  const reminderCancelBtnRef = useRef(null);

  useEffect(() => {
    if (reminderDialogOpen) {
      reminderCancelBtnRef.current?.focus();
    }
  }, [reminderDialogOpen]);

  const isShopProfileIncomplete = !shop?.phone || !shop?.address;
  const remindersEnabled = resolveDashboardRemindersEnabled({ dashboard, shop });

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchShopDashboard();
      setDashboard(data);
    } catch (err) {
      if (err.status === 401) {
        await logout();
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

  const handleConfirmSendReminders = async () => {
    if (!remindersEnabled || runningReminders) return;
    setRunningReminders(true);
    setReminderFeedback(null);
    try {
      const result = await runShopRemindersApi();
      const summary = summarizeReminderRunResult(result);
      setReminderFeedback({
        tone:
          summary.tone === 'warning'
            ? 'warning'
            : summary.tone === 'neutral'
              ? 'success'
              : 'success',
        message: summary.message,
      });
      setReminderDialogOpen(false);
    } catch (err) {
      if (err.status === 401) {
        setReminderDialogOpen(false);
        await logout();
        navigate('/login', { replace: true });
        return;
      }
      setReminderFeedback({
        tone: 'error',
        message:
          err.message || 'Unable to run payment reminders. Please try again.',
      });
      setReminderDialogOpen(false);
    } finally {
      setRunningReminders(false);
    }
  };

  const metrics = dashboard?.metrics;
  const openDisputesPreview = Array.isArray(dashboard?.openDisputesPreview)
    ? dashboard.openDisputesPreview.slice(0, 2)
    : [];
  const shopTimezone =
    dashboard?.shopTimezone || shop?.timezone || 'Asia/Kolkata';
  const currentMonthLabel = formatMonthLabel(dashboard?.asOf, shopTimezone);

  const activityItems = useMemo(() => {
    const raw = Array.isArray(dashboard?.recentActivity)
      ? dashboard.recentActivity
      : [];
    return raw
      .map((entry) => getActivityPresentation(entry, shopTimezone))
      .filter(Boolean);
  }, [dashboard, shopTimezone]);

  const disputedDebtsCount = metrics?.disputedDebtsCount ?? 0;
  const pendingConfirmationsCount = metrics?.pendingConfirmationsCount ?? 0;

  return (
    <AppShell
      title="Shopkeeper Dashboard"
      subtitle={`Signed in as ${user?.name || 'Shopkeeper'} · Timezone: ${shopTimezone}`}
      openDisputesCount={disputedDebtsCount}
      headerActions={
        <>
          <Link to="/customers?action=new" className="btn btn-outline">
            Add Customer
          </Link>
          <Link to="/debts?action=new" className="btn btn-primary">
            Create Debt
          </Link>
          <button
            type="button"
            className="btn btn-outline"
            onClick={loadDashboard}
            disabled={loading}
          >
            Refresh
          </button>
        </>
      }
    >
      {isShopProfileIncomplete && (
        <div className="alert alert-warning" role="status">
          <p>
            Your shop profile is incomplete (missing{' '}
            {!shop?.phone && !shop?.address
              ? 'shop phone number and address'
              : !shop?.phone
                ? 'shop phone number'
                : 'shop address'}
            ). <Link to="/settings">Complete your shop profile</Link>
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

      {reminderFeedback && (
        <div
          className={`alert ${
            reminderFeedback.tone === 'error'
              ? 'alert-error'
              : reminderFeedback.tone === 'warning'
                ? 'alert-warning'
                : 'alert-success'
          }`}
          role={reminderFeedback.tone === 'error' ? 'alert' : 'status'}
        >
          <p>{reminderFeedback.message}</p>
        </div>
      )}

      <section aria-label="Financial Summary">
        {loading && !dashboard ? (
          <div className="panel-card">
            <div className="inline-loader" role="status" aria-live="polite">
              <div className="spinner" aria-hidden="true" />
              <p>Loading shop metrics...</p>
            </div>
          </div>
        ) : metrics ? (
          <div className="kpi-grid-4">
            <article className="kpi-card">
              <div className="kpi-card-header">
                <h2 className="kpi-label">Total Outstanding</h2>
                <KpiIcon name="wallet" tone="tone-navy" />
              </div>
              <div>
                <p className="kpi-value tone-navy">
                  {formatCurrency(metrics.totalOutstandingBalance)}
                </p>
                <p className="kpi-subtext">
                  Confirmed across{' '}
                  {pluralize(
                    metrics.confirmedOutstandingCustomersCount,
                    'customer'
                  )}
                </p>
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-card-header">
                <h2 className="kpi-label">Collected This Month</h2>
                <KpiIcon name="check" tone="tone-success" />
              </div>
              <div>
                <p className="kpi-value tone-success">
                  {formatCurrency(metrics.currentMonthCollectedAmount)}
                </p>
                <p className="kpi-subtext">
                  {pluralize(metrics.currentMonthPaymentsCount, 'payment')} in{' '}
                  {currentMonthLabel}
                </p>
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-card-header">
                <h2 className="kpi-label">Pending Confirmations</h2>
                <KpiIcon name="clock" tone="tone-warning" />
              </div>
              <div>
                <p className="kpi-value tone-warning">
                  {formatCurrency(metrics.pendingConfirmationsAmount)}
                </p>
                <p className="kpi-subtext">
                  {pluralize(pendingConfirmationsCount, 'entry', 'entries')}{' '}
                  awaiting OTP
                </p>
              </div>
            </article>

            <article className="kpi-card">
              <div className="kpi-card-header">
                <h2 className="kpi-label">Overdue</h2>
                <KpiIcon name="alert" tone="tone-danger" />
              </div>
              <div>
                <p className="kpi-value tone-danger">
                  {formatCurrency(metrics.overdueAmount)}
                </p>
                <p className="kpi-subtext">
                  {pluralize(metrics.overdueCustomersCount, 'customer')} past
                  due date
                </p>
              </div>
            </article>
          </div>
        ) : null}
      </section>

      <section aria-label="Quick Actions" className="quick-actions-strip">
        <div className="quick-actions-copy">
          <h2>Counter Quick Actions</h2>
          <p>
            Common daily tasks for {shop?.shopName || 'your shop'}
            {!remindersEnabled && (
              <>
                {' '}
                ·{' '}
                <span className="reminder-note-inline">
                  Reminders are disabled in{' '}
                  <Link to="/settings">Settings</Link>.
                </span>
              </>
            )}
          </p>
        </div>
        <div className="quick-actions-buttons">
          <Link to="/payments?action=new" className="btn btn-primary">
            Record Payment
          </Link>
          <Link to="/debts?action=new" className="btn btn-outline">
            Create Debt
          </Link>
          <Link to="/customers?action=new" className="btn btn-outline">
            Add Customer
          </Link>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => {
              setReminderFeedback(null);
              setReminderDialogOpen(true);
            }}
            disabled={!remindersEnabled || runningReminders}
            title={
              remindersEnabled
                ? 'Schedule and process due payment reminders'
                : 'Enable automated reminders in Settings first'
            }
          >
            {runningReminders ? 'Running...' : 'Send Reminders'}
          </button>
        </div>
      </section>

      <div className="dashboard-stitch-grid">
        <section aria-labelledby="recent-activity-heading">
          <div className="dashboard-col-header">
            <h2 id="recent-activity-heading">Recent Activity</h2>
            <Link to="/debts" className="dashboard-col-link">
              View all debts
            </Link>
          </div>

          {loading && !dashboard ? (
            <div className="panel-card">
              <div className="inline-loader" role="status">
                <div className="spinner" aria-hidden="true" />
                <p>Loading recent activity...</p>
              </div>
            </div>
          ) : activityItems.length === 0 ? (
            <div className="panel-card">
              <div className="empty-state">
                <p className="empty-title">No recent activity yet</p>
                <p className="empty-description">
                  Create a debt entry or record a payment to see your latest
                  shop ledger activity here.
                </p>
                <Link to="/debts?action=new" className="btn btn-primary empty-cta">
                  Create Debt
                </Link>
              </div>
            </div>
          ) : (
            <>
              <div className="activity-card activity-desktop-wrap">
                <div className="table-wrap">
                  <table className="activity-table">
                    <thead>
                      <tr>
                        <th scope="col">Customer</th>
                        <th scope="col">Particulars</th>
                        <th scope="col" className="align-right">
                          Amount
                        </th>
                        <th scope="col">Status</th>
                        <th scope="col" className="align-right">
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {activityItems.map((row) => (
                        <tr key={row.key}>
                          <td>
                            <div className="activity-customer">
                              {row.customerName}
                            </div>
                            <div className="activity-meta">
                              {formatDateTime(row.timestamp, shopTimezone)}
                            </div>
                          </td>
                          <td className="activity-particulars">
                            {row.particulars}
                          </td>
                          <td className="align-right">
                            <div className={`activity-amount ${row.amountTone}`}>
                              {row.amountText}
                            </div>
                            {row.amountSubtext && (
                              <div className="activity-meta">
                                {row.amountSubtext}
                              </div>
                            )}
                          </td>
                          <td>
                            <span className={row.statusClass}>
                              {row.statusLabel}
                            </span>
                          </td>
                          <td className="align-right">
                            <Link
                              to={row.linkTo}
                              className={`activity-action-link ${
                                row.statusLabel === 'Disputed' ? 'danger' : ''
                              }`}
                            >
                              {row.actionLabel}
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="activity-mobile-list">
                {activityItems.map((row) => (
                  <Link
                    key={row.key}
                    to={row.linkTo}
                    className="activity-mobile-card"
                  >
                    <div className="activity-mobile-left">
                      <div className="activity-customer">
                        {row.customerName}
                      </div>
                      <div className="activity-meta">{row.particulars}</div>
                      <div className="activity-meta">
                        {formatDateTime(row.timestamp, shopTimezone)}
                      </div>
                    </div>
                    <div className="activity-mobile-right">
                      <div className={`activity-amount ${row.amountTone}`}>
                        {row.amountText}
                      </div>
                      <span className={row.statusClass}>
                        {row.statusLabel}
                      </span>
                    </div>
                  </Link>
                ))}
              </div>
            </>
          )}
        </section>

        <section aria-labelledby="attention-heading">
          <div className="dashboard-col-header">
            <h2 id="attention-heading">Needs Attention Today</h2>
            <span className="pill-neutral">{shopTimezone}</span>
          </div>

          <div className="attention-card">
            <div
              className={`attention-item ${
                pendingConfirmationsCount > 0 ? 'warning' : ''
              }`}
            >
              <div>
                <p className="attention-item-title">
                  {pluralize(
                    pendingConfirmationsCount,
                    'Pending Confirmation'
                  )}
                </p>
                <p className="attention-item-sub">
                  {pendingConfirmationsCount > 0
                    ? 'Awaiting customer OTP verification'
                    : 'All debts are confirmed or closed'}
                </p>
              </div>
              <Link
                to="/debts?status=pending_confirmation"
                className="attention-item-link"
              >
                Review
              </Link>
            </div>

            <div
              className={`attention-item ${
                disputedDebtsCount > 0 ? 'danger' : ''
              }`}
            >
              <div>
                <p className="attention-item-title">
                  {pluralize(disputedDebtsCount, 'Open Dispute')}
                </p>
                <p className="attention-item-sub">
                  {disputedDebtsCount > 0
                    ? 'Customer-raised entries awaiting review'
                    : 'No open disputes'}
                </p>
              </div>
              <Link
                to="/debts?status=disputed"
                className="attention-item-link"
              >
                {disputedDebtsCount > 0 ? 'Resolve' : 'View'}
              </Link>
            </div>

            {openDisputesPreview.length > 0 && (
              <ul
                className="dispute-preview-list"
                aria-label="Open disputes preview"
              >
                {openDisputesPreview.map((dispute) => (
                  <li key={dispute._id}>
                    <Link
                      to={`/debts/${dispute._id}`}
                      className="dispute-preview-link"
                    >
                      <span className="dispute-preview-meta">
                        <span className="dispute-preview-name">
                          {dispute.customerName || 'Unknown customer'}
                        </span>
                        <span className="dispute-preview-id">
                          {dispute.transactionId}
                        </span>
                      </span>
                      <span className="dispute-preview-amount">
                        {formatCurrency(dispute.originalAmount)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}

            <p className="reminder-note-inline">
              Manage shop profile, timezone, and reminder preferences in{' '}
              <Link to="/settings">Settings</Link>.
            </p>
          </div>
        </section>
      </div>

      {reminderDialogOpen && (
        <div
          className="confirm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reminder-dialog-title"
          onClick={(event) => {
            if (event.target === event.currentTarget && !runningReminders) {
              setReminderDialogOpen(false);
            }
          }}
        >
          <div className="confirm-modal">
            <h2 id="reminder-dialog-title">Run Payment Reminders?</h2>
            <p>
              This will schedule and process due reminders for confirmed,
              unpaid debts where the customer is active, has opted in, and has a
              verified contact channel.
            </p>
            <p>
              When no live SMS/email provider is configured, deliveries run in{' '}
              <strong>simulated mode</strong> and do not send real messages to
              customers. Jobs outside 09:00–21:00 ({shopTimezone}) are deferred
              to the next daytime window.
            </p>
            <div className="confirm-modal-actions">
              <button
                ref={reminderCancelBtnRef}
                type="button"
                className="btn btn-outline"
                onClick={() => setReminderDialogOpen(false)}
                disabled={runningReminders}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleConfirmSendReminders}
                disabled={runningReminders || !remindersEnabled}
              >
                {runningReminders ? 'Running reminders...' : 'Run Reminders'}
              </button>
            </div>
          </div>
        </div>
      )}
    </AppShell>
  );
}
