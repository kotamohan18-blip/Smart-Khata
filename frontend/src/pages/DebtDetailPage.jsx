import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { RecordPaymentForm } from '../components/RecordPaymentForm.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import {
  cancelDebt,
  fetchCustomerById,
  fetchDebtBalance,
  fetchDebtById,
  fetchDebtDisputes,
  fetchDebtPayments,
  fetchDebtReceipt,
  fetchDebtReminders,
  requestDebtConfirmation,
  resolveDebtDispute,
} from '../services/api.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  formatCurrency,
  formatDate,
  formatDateTime,
  getDebtStatusMeta,
  getPaymentDisplayMeta,
  getPaymentMethodLabel,
} from '../utils/formatters.js';

export function DebtDetailPage() {
  const { id } = useParams();
  const { shop, logout } = useAuth();
  const shopTimezone = shop?.timezone || DEFAULT_SHOP_TIMEZONE;
  const navigate = useNavigate();

  const [debt, setDebt] = useState(null);
  const [customer, setCustomer] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [errorStatus, setErrorStatus] = useState(0);

  const [otpLoading, setOtpLoading] = useState(false);
  const [otpSuccess, setOtpSuccess] = useState('');
  const [otpError, setOtpError] = useState('');

  const [receipt, setReceipt] = useState(null);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const [receiptError, setReceiptError] = useState('');

  const [balance, setBalance] = useState(null);
  const [payments, setPayments] = useState([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [paymentsError, setPaymentsError] = useState('');
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [paymentSuccess, setPaymentSuccess] = useState('');

  const [disputeEvents, setDisputeEvents] = useState([]);
  const [disputesError, setDisputesError] = useState('');
  const [resolutionChoice, setResolutionChoice] = useState('confirmed');
  const [resolutionReason, setResolutionReason] = useState('');
  const [resolutionSubmitting, setResolutionSubmitting] = useState(false);
  const [resolutionError, setResolutionError] = useState('');
  const [resolutionSuccess, setResolutionSuccess] = useState('');

  const [showCancelForm, setShowCancelForm] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [cancelError, setCancelError] = useState('');

  const [reminderInfo, setReminderInfo] = useState(null);
  const [remindersError, setRemindersError] = useState('');

  const handleUnauthorized = useCallback(() => {
    logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  const loadRepaymentData = useCallback(
    async (debtId) => {
      setPaymentsLoading(true);
      setPaymentsError('');
      try {
        const [balanceData, paymentsData] = await Promise.all([
          fetchDebtBalance(debtId),
          fetchDebtPayments(debtId),
        ]);
        setBalance(balanceData);
        setPayments(
          Array.isArray(paymentsData.payments) ? paymentsData.payments : []
        );
      } catch (err) {
        if (err.status === 401) {
          handleUnauthorized();
          return;
        }
        setPaymentsError(
          err.message || 'Unable to load repayment balance and history.'
        );
      } finally {
        setPaymentsLoading(false);
      }
    },
    [handleUnauthorized]
  );

  const loadDebt = useCallback(async () => {
    setLoading(true);
    setError('');
    setErrorStatus(0);
    setCustomer(null);
    setBalance(null);
    setPayments([]);
    setPaymentsError('');
    setDisputeEvents([]);
    setDisputesError('');
    setReminderInfo(null);
    setRemindersError('');

    try {
      const debtData = await fetchDebtById(id);
      setDebt(debtData);

      const followUps = [
        fetchDebtDisputes(debtData._id)
          .then((d) =>
            setDisputeEvents(Array.isArray(d.events) ? d.events : [])
          )
          .catch((err) => {
            if (err.status !== 401) {
              setDisputesError(
                err.message || 'Unable to load dispute history.'
              );
            }
          }),
        fetchDebtReminders(debtData._id)
          .then((r) => setReminderInfo(r))
          .catch((err) => {
            if (err.status !== 401) {
              setRemindersError(
                err.message || 'Unable to load reminder status.'
              );
            }
          }),
      ];
      if (debtData.customerId) {
        followUps.push(
          fetchCustomerById(debtData.customerId)
            .then((c) => setCustomer(c))
            .catch(() => {
              // Non-fatal: still show debt details even if customer lookup fails
            })
        );
      }
      if (
        debtData.status === 'confirmed' ||
        debtData.status === 'settled' ||
        debtData.status === 'disputed'
      ) {
        followUps.push(loadRepaymentData(debtData._id));
      }
      await Promise.all(followUps);
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setDebt(null);
      setErrorStatus(err.status || 0);
      setError(err.message || 'Unable to load debt details.');
    } finally {
      setLoading(false);
    }
  }, [id, handleUnauthorized, loadRepaymentData]);

  useEffect(() => {
    setReceipt(null);
    setReceiptError('');
    setOtpSuccess('');
    setOtpError('');
    setShowPaymentForm(false);
    setPaymentSuccess('');
    setResolutionError('');
    setResolutionSuccess('');
    setResolutionReason('');
    setShowCancelForm(false);
    setCancelReason('');
    setCancelError('');
    loadDebt();
  }, [loadDebt]);

  const handleRequestOtp = async () => {
    if (!debt) return;
    setOtpLoading(true);
    setOtpSuccess('');
    setOtpError('');

    try {
      const data = await requestDebtConfirmation(debt._id);
      const mins = data.expiresInSeconds
        ? Math.round(data.expiresInSeconds / 60)
        : 5;
      setOtpSuccess(
        `${data.message} It expires in ${mins} minutes. (In local development, check the backend terminal for the SMS log.)`
      );
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setOtpError(
        err.message || 'Unable to request confirmation OTP. Please try again.'
      );
    } finally {
      setOtpLoading(false);
    }
  };

  const handleViewReceipt = async () => {
    if (!debt) return;
    setReceiptLoading(true);
    setReceiptError('');

    try {
      const data = await fetchDebtReceipt(debt._id);
      setReceipt(data.receipt || null);
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setReceipt(null);
      setReceiptError(
        err.message || 'Unable to load digital receipt. Please try again.'
      );
    } finally {
      setReceiptLoading(false);
    }
  };

  const handlePaymentSuccess = async (result) => {
    setShowPaymentForm(false);
    const payId = result.payment?.paymentId || '';
    const settled = result.balance?.debtStatus === 'settled';
    const replayNote = result.idempotentReplay
      ? ' (Existing payment confirmed — duplicate was prevented.)'
      : '';
    setPaymentSuccess(
      settled
        ? `Payment ${payId} recorded. This debt is now fully settled.${replayNote}`
        : `Payment ${payId} recorded successfully.${replayNote}`
    );

    try {
      const refreshedDebt = await fetchDebtById(debt._id);
      setDebt(refreshedDebt);
    } catch {
      // Balance reload below will still refresh numbers
    }

    await loadRepaymentData(debt._id);

    // If receipt is currently visible, refresh it so outstandingBalance matches
    if (receipt) {
      try {
        const refreshedReceipt = await fetchDebtReceipt(debt._id);
        setReceipt(refreshedReceipt.receipt || null);
      } catch {
        // Non-fatal
      }
    }
  };

  const handleResolveDispute = async (event) => {
    event.preventDefault();
    if (!debt || resolutionSubmitting) return;
    setResolutionError('');
    setResolutionSuccess('');

    const cleanReason = resolutionReason.trim();
    if (cleanReason.length < 2) {
      setResolutionError(
        'A resolution reason (at least 2 characters) is required.'
      );
      return;
    }

    setResolutionSubmitting(true);
    try {
      const data = await resolveDebtDispute(debt._id, {
        resolution: resolutionChoice,
        reason: cleanReason,
      });
      setResolutionReason('');
      setResolutionSuccess(data.message || 'Dispute resolved.');
      await loadDebt();
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setResolutionError(
        err.message || 'Unable to resolve dispute. Please try again.'
      );
    } finally {
      setResolutionSubmitting(false);
    }
  };

  const handleCancelDebt = async (event) => {
    event.preventDefault();
    if (!debt || cancelSubmitting) return;
    setCancelError('');
    setResolutionSuccess('');

    const cleanReason = cancelReason.trim();
    if (cleanReason.length < 2) {
      setCancelError(
        'A cancellation reason (at least 2 characters) is required.'
      );
      return;
    }

    setCancelSubmitting(true);
    try {
      const data = await cancelDebt(debt._id, { reason: cleanReason });
      setCancelReason('');
      setShowCancelForm(false);
      setResolutionSuccess(data.message || 'Debt cancelled.');
      await loadDebt();
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setCancelError(err.message || 'Unable to cancel debt. Please try again.');
    } finally {
      setCancelSubmitting(false);
    }
  };

  const statusMeta = debt ? getDebtStatusMeta(debt.status) : null;
  const canRequestOtp = debt && debt.status === 'pending_confirmation';
  const isConfirmed = debt && debt.status === 'confirmed';
  const isSettled = debt && debt.status === 'settled';
  const isDisputed = debt && debt.status === 'disputed';
  const canCancelDirectly =
    debt &&
    (debt.status === 'pending_confirmation' || debt.status === 'confirmed') &&
    (!balance || balance.totalPaid === 0);
  const canViewReceipt = isConfirmed || isSettled;

  return (
    <AppShell
      title={debt ? debt.transactionId : 'Debt Details'}
      subtitle="Review credit entry details, confirmation status, balance, and payments"
    >
      <div className="back-link-row">
        <Link to="/debts" className="back-link">
          &larr; Back to Debts
        </Link>
      </div>

      {loading && (
        <div className="panel-card">
          <div className="inline-loader" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p>Loading debt details...</p>
          </div>
        </div>
      )}

      {!loading && error && (
        <div className="panel-card">
          <div className="alert alert-error" role="alert">
            <p>
              {errorStatus === 404
                ? 'Debt not found or does not belong to your shop.'
                : error}
            </p>
            {errorStatus !== 404 && errorStatus !== 400 && (
              <button type="button" className="link-button" onClick={loadDebt}>
                Try again
              </button>
            )}
          </div>
          <Link to="/debts" className="btn btn-outline btn-inline">
            Return to Debts
          </Link>
        </div>
      )}

      {!loading && !error && debt && (
        <>
          <section className="dashboard-two-col">
            <article className="panel-card">
              <div className="panel-header">
                <h2>Debt Summary</h2>
                <span className={statusMeta.className}>
                  {statusMeta.label}
                </span>
              </div>

              <dl className="detail-list">
                <div className="detail-row">
                  <dt>Transaction ID</dt>
                  <dd className="cell-mono">{debt.transactionId}</dd>
                </div>
                <div className="detail-row">
                  <dt>Customer</dt>
                  <dd>
                    {customer ? (
                      <Link to={`/customers/${customer._id}`}>
                        {customer.name}
                      </Link>
                    ) : (
                      <span className="cell-mono cell-small">
                        {debt.customerId}
                      </span>
                    )}
                  </dd>
                </div>
                {customer && (
                  <div className="detail-row">
                    <dt>Customer phone</dt>
                    <dd className="cell-mono">{customer.phone}</dd>
                  </div>
                )}
                <div className="detail-row">
                  <dt>Original amount</dt>
                  <dd className="cell-mono">{formatCurrency(debt.amount)}</dd>
                </div>
                <div className="detail-row">
                  <dt>Description</dt>
                  <dd>{debt.description}</dd>
                </div>
                <div className="detail-row">
                  <dt>Due date</dt>
                  <dd>{formatDate(debt.dueDate, shopTimezone)}</dd>
                </div>
                <div className="detail-row">
                  <dt>Created on</dt>
                  <dd>{formatDateTime(debt.createdAt, shopTimezone)}</dd>
                </div>
                {debt.confirmedAt && (
                  <div className="detail-row">
                    <dt>Confirmed on</dt>
                    <dd>{formatDateTime(debt.confirmedAt, shopTimezone)}</dd>
                  </div>
                )}
                {debt.confirmationMethod && (
                  <div className="detail-row">
                    <dt>Confirmation method</dt>
                    <dd>{debt.confirmationMethod}</dd>
                  </div>
                )}
              </dl>
            </article>

            <article className="panel-card">
              <div className="panel-header">
                <h2>Confirmation &amp; Receipt</h2>
                <span className={statusMeta.className}>
                  {statusMeta.label}
                </span>
              </div>

              {otpSuccess && (
                <div className="alert alert-success" role="status">
                  <p>{otpSuccess}</p>
                </div>
              )}

              {otpError && (
                <div className="alert alert-error" role="alert">
                  <p>{otpError}</p>
                </div>
              )}

              {receiptError && (
                <div className="alert alert-error" role="alert">
                  <p>{receiptError}</p>
                </div>
              )}

              {canRequestOtp && (
                <div className="action-box">
                  <p className="action-description">
                    This debt is awaiting customer confirmation. Send a 6-digit
                    OTP to the customer&apos;s registered phone number so they
                    can verify and confirm the entry.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleRequestOtp}
                    disabled={otpLoading}
                  >
                    {otpLoading ? (
                      <>
                        <span className="btn-spinner" aria-hidden="true" />
                        Sending OTP...
                      </>
                    ) : (
                      'Request OTP Confirmation'
                    )}
                  </button>
                </div>
              )}

              {canViewReceipt && (
                <div className="action-box">
                  <p className="action-description">
                    This credit entry has been verified. Load the official
                    digital receipt including the current outstanding balance.
                  </p>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={handleViewReceipt}
                    disabled={receiptLoading}
                  >
                    {receiptLoading ? (
                      <>
                        <span className="btn-spinner-dark" aria-hidden="true" />
                        Loading receipt...
                      </>
                    ) : receipt ? (
                      'Refresh Receipt'
                    ) : (
                      'View Receipt'
                    )}
                  </button>
                </div>
              )}

              {!canRequestOtp && !canViewReceipt && (
                <div className="empty-state">
                  <p className="empty-title">No actions available</p>
                  <p className="empty-description">
                    OTP confirmation, receipts, and payments are not available
                    for debts with status &ldquo;{statusMeta.label}&rdquo;.
                  </p>
                </div>
              )}
            </article>
          </section>

          {canViewReceipt && (
            <section
              className="panel-card"
              aria-labelledby="repayments-heading"
            >
              <div className="panel-header">
                <h2 id="repayments-heading">Repayments &amp; Balance</h2>
                {isConfirmed && (
                  <button
                    type="button"
                    className={
                      showPaymentForm ? 'btn btn-outline' : 'btn btn-primary'
                    }
                    onClick={() => {
                      setPaymentSuccess('');
                      setShowPaymentForm((prev) => !prev);
                    }}
                  >
                    {showPaymentForm ? 'Cancel' : '+ Record Payment'}
                  </button>
                )}
                {isSettled && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    disabled
                    title="This debt is fully settled"
                  >
                    Settled
                  </button>
                )}
              </div>

              {paymentSuccess && (
                <div className="alert alert-success" role="status">
                  <p>{paymentSuccess}</p>
                </div>
              )}

              {paymentsError && (
                <div className="alert alert-error" role="alert">
                  <p>{paymentsError}</p>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => loadRepaymentData(debt._id)}
                  >
                    Try again
                  </button>
                </div>
              )}

              {paymentsLoading && !balance ? (
                <div className="inline-loader" role="status">
                  <div className="spinner" aria-hidden="true" />
                  <p>Loading balance and payment history...</p>
                </div>
              ) : (
                balance && (
                  <div className="balance-summary-grid">
                    <div className="balance-metric-card">
                      <span className="summary-label">Original amount</span>
                      <span className="balance-metric-value cell-mono">
                        {formatCurrency(balance.originalAmount)}
                      </span>
                    </div>
                    <div className="balance-metric-card">
                      <span className="summary-label">Total paid</span>
                      <span className="balance-metric-value cell-mono">
                        {formatCurrency(balance.totalPaid)}
                      </span>
                    </div>
                    <div className="balance-metric-card">
                      <span className="summary-label">Outstanding balance</span>
                      <span className="balance-metric-value cell-mono receipt-balance">
                        {formatCurrency(balance.outstandingBalance)}
                      </span>
                    </div>
                  </div>
                )
              )}

              {isSettled && (
                <p className="subtle-info-note">
                  This debt is fully settled with an outstanding balance of{' '}
                  <strong>{formatCurrency(0)}</strong>. Additional payments are
                  disabled.
                </p>
              )}

              {isConfirmed && showPaymentForm && (
                <RecordPaymentForm
                  lockedDebt={debt}
                  lockedCustomer={customer}
                  lockedBalance={balance}
                  onSuccess={handlePaymentSuccess}
                  onCancel={() => setShowPaymentForm(false)}
                  onUnauthorized={handleUnauthorized}
                />
              )}

              <div className="subsection-header">
                <h3>Payment History</h3>
                <span className="count-badge">{payments.length} recorded</span>
              </div>

              {!paymentsLoading && payments.length === 0 ? (
                <div className="empty-state">
                  <p className="empty-title">No payments recorded yet</p>
                  <p className="empty-description">
                    Completed repayments for this debt will appear here in
                    reverse chronological order.
                  </p>
                </div>
              ) : (
                payments.length > 0 && (
                  <>
                    <div className="table-wrap desktop-only">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Payment ID</th>
                            <th>Amount</th>
                            <th>Method</th>
                            <th>Status</th>
                            <th>Note</th>
                            <th>Recorded on</th>
                            <th className="align-right">Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {payments.map((payment) => {
                            const displayMeta = getPaymentDisplayMeta(payment);
                            return (
                              <tr
                                key={payment._id}
                                className="clickable-row"
                                onClick={() =>
                                  navigate(`/payments/${payment._id}`)
                                }
                              >
                                <td className="cell-mono cell-primary">
                                  {payment.paymentId}
                                </td>
                                <td className="cell-mono cell-primary">
                                  {formatCurrency(displayMeta.primaryAmount)}
                                  {displayMeta.showReversedNote && (
                                    <div className="cell-small">
                                      Reversed{' '}
                                      {formatCurrency(
                                        displayMeta.reversedAmount
                                      )}{' '}
                                      of{' '}
                                      {formatCurrency(
                                        displayMeta.originalAmount
                                      )}
                                    </div>
                                  )}
                                </td>
                                <td className="cell-muted">
                                  {getPaymentMethodLabel(payment.paymentMethod)}
                                </td>
                                <td>
                                  <span className={displayMeta.className}>
                                    {displayMeta.label}
                                  </span>
                                </td>
                                <td className="cell-muted">
                                  {payment.note || '—'}
                                </td>
                                <td className="cell-muted">
                                  {formatDateTime(
                                    payment.paidAt || payment.createdAt,
                                    shopTimezone
                                  )}
                                </td>
                                <td className="align-right">
                                  <Link
                                    to={`/payments/${payment._id}`}
                                    className="table-link"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    View
                                  </Link>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div className="mobile-customer-list mobile-only">
                      {payments.map((payment) => {
                        const displayMeta = getPaymentDisplayMeta(payment);
                        return (
                          <Link
                            key={payment._id}
                            to={`/payments/${payment._id}`}
                            className="customer-mobile-card"
                          >
                            <div className="customer-mobile-top">
                              <span className="cell-mono cell-primary">
                                {payment.paymentId}
                              </span>
                              <span className={displayMeta.className}>
                                {displayMeta.label}
                              </span>
                            </div>
                            <p className="cell-primary">
                              {formatCurrency(displayMeta.primaryAmount)} ·{' '}
                              {getPaymentMethodLabel(payment.paymentMethod)}
                            </p>
                            {displayMeta.showReversedNote && (
                              <p className="cell-small">
                                Reversed{' '}
                                {formatCurrency(displayMeta.reversedAmount)} of{' '}
                                {formatCurrency(displayMeta.originalAmount)}
                              </p>
                            )}
                            <div className="customer-mobile-meta">
                              <span>{payment.note || 'No note'}</span>
                              <span>
                                {formatDateTime(
                                  payment.paidAt || payment.createdAt,
                                  shopTimezone
                                )}
                              </span>
                            </div>
                          </Link>
                        );
                      })}
                    </div>
                  </>
                )
              )}
            </section>
          )}

          {receipt && (
            <section
              className="panel-card receipt-card"
              aria-label="Digital receipt"
            >
              <div className="panel-header">
                <div>
                  <h2>Digital Confirmation Receipt</h2>
                  <p className="receipt-subtitle">{receipt.shopName}</p>
                </div>
                <span className="pill-green">Verified</span>
              </div>

              <div className="receipt-grid">
                <dl className="detail-list">
                  <div className="detail-row">
                    <dt>Transaction ID</dt>
                    <dd className="cell-mono">{receipt.transactionId}</dd>
                  </div>
                  <div className="detail-row">
                    <dt>Shop name</dt>
                    <dd>{receipt.shopName}</dd>
                  </div>
                  <div className="detail-row">
                    <dt>Customer name</dt>
                    <dd>{receipt.customerName}</dd>
                  </div>
                  <div className="detail-row">
                    <dt>Description</dt>
                    <dd>{receipt.description}</dd>
                  </div>
                </dl>

                <dl className="detail-list">
                  <div className="detail-row">
                    <dt>Original amount</dt>
                    <dd className="cell-mono">
                      {formatCurrency(receipt.originalAmount)}
                    </dd>
                  </div>
                  <div className="detail-row">
                    <dt>Outstanding balance</dt>
                    <dd className="cell-mono receipt-balance">
                      {formatCurrency(receipt.outstandingBalance)}
                    </dd>
                  </div>
                  <div className="detail-row">
                    <dt>Due date</dt>
                    <dd>{formatDate(receipt.dueDate, shopTimezone)}</dd>
                  </div>
                  <div className="detail-row">
                    <dt>Confirmed on</dt>
                    <dd>{formatDateTime(receipt.confirmedAt, shopTimezone)}</dd>
                  </div>
                </dl>
              </div>
            </section>
          )}

          {resolutionSuccess && (
            <div
              className="alert alert-success"
              role="status"
              style={{ marginTop: '1.25rem' }}
            >
              <p>{resolutionSuccess}</p>
            </div>
          )}

          {isDisputed && (
            <section
              className="panel-card"
              style={{ marginTop: '1.25rem' }}
              aria-label="Dispute resolution"
            >
              <div className="panel-header">
                <div>
                  <h2>Dispute Review &amp; Resolution</h2>
                  <p className="panel-subtitle">
                    Original debt amount ({formatCurrency(debt.amount)}) and
                    historical payments remain unchanged.
                  </p>
                </div>
                <span className="pill-red">Disputed</span>
              </div>

              {balance && balance.totalPaid > 0 && (
                <div className="alert alert-warning" role="status">
                  <p>
                    This debt has {formatCurrency(balance.totalPaid)} in active
                    effective payments. To cancel it, reverse all payments first
                    from the Payments section above. You may restore it to
                    Confirmed after review.
                  </p>
                </div>
              )}

              {resolutionError && (
                <div className="alert alert-error" role="alert">
                  <p>{resolutionError}</p>
                </div>
              )}

              <form
                onSubmit={handleResolveDispute}
                className="inline-form"
                noValidate
              >
                <div className="form-grid-2">
                  <div className="form-field">
                    <label htmlFor="dispute-resolution">Resolution Action</label>
                    <select
                      id="dispute-resolution"
                      value={resolutionChoice}
                      onChange={(e) => setResolutionChoice(e.target.value)}
                      disabled={resolutionSubmitting}
                    >
                      <option value="confirmed">
                        Restore to Confirmed (valid debt)
                      </option>
                      <option
                        value="cancelled"
                        disabled={Boolean(balance && balance.totalPaid > 0)}
                      >
                        Cancel Debt (only if no active payments)
                      </option>
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor="dispute-resolution-reason">
                      Resolution Reason (Required)
                    </label>
                    <input
                      id="dispute-resolution-reason"
                      type="text"
                      maxLength={300}
                      placeholder="Explain why the debt is restored or cancelled"
                      value={resolutionReason}
                      onChange={(e) => setResolutionReason(e.target.value)}
                      disabled={resolutionSubmitting}
                      required
                    />
                  </div>
                </div>

                <div className="form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={resolutionSubmitting}
                  >
                    {resolutionSubmitting
                      ? 'Resolving...'
                      : 'Submit Resolution'}
                  </button>
                </div>
              </form>
            </section>
          )}

          {(debt.status === 'pending_confirmation' ||
            debt.status === 'confirmed') && (
            <section className="panel-card" style={{ marginTop: '1.25rem' }}>
              <div className="panel-header">
                <div>
                  <h2>Cancel Credit Entry</h2>
                  <p className="panel-subtitle">
                    {canCancelDirectly
                      ? 'Cancel this debt if it was entered in error or is no longer valid.'
                      : 'This debt has active payments. Reverse all payments before cancelling.'}
                  </p>
                </div>
                {canCancelDirectly && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => {
                      setCancelError('');
                      setShowCancelForm((prev) => !prev);
                    }}
                  >
                    {showCancelForm ? 'Close' : 'Cancel Debt'}
                  </button>
                )}
              </div>

              {showCancelForm && canCancelDirectly && (
                <form
                  onSubmit={handleCancelDebt}
                  className="inline-form"
                  noValidate
                >
                  {cancelError && (
                    <div className="alert alert-error" role="alert">
                      <p>{cancelError}</p>
                    </div>
                  )}
                  <div className="form-field">
                    <label htmlFor="debt-cancel-reason">
                      Cancellation Reason (Required)
                    </label>
                    <input
                      id="debt-cancel-reason"
                      type="text"
                      maxLength={300}
                      placeholder="e.g. Duplicate credit entry"
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      disabled={cancelSubmitting}
                      required
                    />
                  </div>
                  <div className="form-actions">
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={cancelSubmitting}
                    >
                      {cancelSubmitting
                        ? 'Cancelling...'
                        : 'Confirm Cancellation'}
                    </button>
                  </div>
                </form>
              )}
            </section>
          )}

          <section className="panel-card" style={{ marginTop: '1.25rem' }}>
            <div className="panel-header">
              <div>
                <h2>Dispute &amp; Cancellation Audit History</h2>
                <p className="panel-subtitle">
                  Append-only record of customer disputes and shopkeeper
                  resolutions
                </p>
              </div>
              <span className="pill-neutral">
                {disputeEvents.length} event
                {disputeEvents.length === 1 ? '' : 's'}
              </span>
            </div>

            {disputesError && (
              <div className="alert alert-error" role="alert">
                <p>{disputesError}</p>
              </div>
            )}

            {!disputesError && disputeEvents.length === 0 && (
              <div className="empty-state">
                <p className="empty-title">No disputes or cancellations</p>
                <p className="empty-description">
                  Any customer disputes or shopkeeper resolutions for this debt
                  will appear here chronologically.
                </p>
              </div>
            )}

            {!disputesError && disputeEvents.length > 0 && (
              <div className="table-responsive">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Event ID</th>
                      <th>Actor</th>
                      <th>Transition</th>
                      <th>Reason</th>
                      <th>Recorded At</th>
                    </tr>
                  </thead>
                  <tbody>
                    {disputeEvents.map((ev) => (
                      <tr key={ev._id}>
                        <td className="cell-mono">{ev.eventId}</td>
                        <td>
                          {ev.actorType === 'customer'
                            ? 'Customer'
                            : ev.actorId?.name || 'Shopkeeper'}
                          {ev.actorType === 'shopkeeper' && ev.actorId?.email && (
                            <div className="cell-small">{ev.actorId.email}</div>
                          )}
                        </td>
                        <td>
                          {ev.previousStatus} &rarr; {ev.newStatus}
                        </td>
                        <td>
                          {ev.reason}
                          {ev.details && (
                            <div className="cell-small">{ev.details}</div>
                          )}
                        </td>
                        <td>{formatDateTime(ev.createdAt, shopTimezone)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="panel-card" style={{ marginTop: '1.25rem' }}>
            <div className="panel-header">
              <div>
                <h2>Automated Payment Reminders</h2>
                <p className="panel-subtitle">
                  Reminder schedule and delivery history for this debt
                </p>
              </div>
              {reminderInfo && (
                <span
                  className={
                    reminderInfo.eligible ? 'pill-green' : 'pill-neutral'
                  }
                >
                  {reminderInfo.eligible ? 'Eligible' : 'Not eligible'}
                </span>
              )}
            </div>

            {remindersError && (
              <div className="alert alert-error" role="alert">
                <p>{remindersError}</p>
              </div>
            )}

            {!remindersError && reminderInfo && (
              <>
                <dl className="detail-list" style={{ marginBottom: '1rem' }}>
                  <div className="detail-row">
                    <dt>Shop reminders</dt>
                    <dd>
                      {reminderInfo.remindersEnabled
                        ? `Enabled (every ${reminderInfo.intervalDays} day${reminderInfo.intervalDays === 1 ? '' : 's'})`
                        : 'Disabled in Shop Settings'}
                    </dd>
                  </div>
                  <div className="detail-row">
                    <dt>Last reminder sent</dt>
                    <dd>
                      {reminderInfo.lastReminderAt
                        ? formatDateTime(
                            reminderInfo.lastReminderAt,
                            shopTimezone
                          )
                        : 'Never'}
                    </dd>
                  </div>
                  <div className="detail-row">
                    <dt>Next scheduled date</dt>
                    <dd>
                      {reminderInfo.nextReminderDate ||
                        (reminderInfo.ineligibleReason
                          ? `Not scheduled (${reminderInfo.ineligibleReason.replaceAll('_', ' ')})`
                          : '—')}
                    </dd>
                  </div>
                </dl>

                {reminderInfo.reminders.length === 0 ? (
                  <div className="empty-state">
                    <p className="empty-title">No reminder history yet</p>
                    <p className="empty-description">
                      Reminders are only sent for confirmed unpaid debts when the
                      customer has a verified, consented channel.
                    </p>
                  </div>
                ) : (
                  <div className="table-responsive">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Period</th>
                          <th>Channel</th>
                          <th>Status</th>
                          <th>Attempts</th>
                          <th>Details</th>
                        </tr>
                      </thead>
                      <tbody>
                        {reminderInfo.reminders.map((rem) => (
                          <tr key={rem._id}>
                            <td className="cell-mono">{rem.periodKey}</td>
                            <td className="capitalize">{rem.channel}</td>
                            <td>
                              <span
                                className={
                                  rem.status === 'sent'
                                    ? 'pill-green'
                                    : rem.status === 'failed'
                                      ? 'pill-red'
                                      : 'pill-neutral'
                                }
                              >
                                {rem.status}
                                {rem.isSimulated ? ' (simulated)' : ''}
                              </span>
                            </td>
                            <td>
                              {rem.attempts}/{rem.maxAttempts}
                            </td>
                            <td>
                              {rem.sentAt
                                ? `Sent ${formatDateTime(rem.sentAt, shopTimezone)}`
                                : rem.skipReason
                                  ? `Skipped: ${rem.skipReason}`
                                  : rem.lastError || 'Pending'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>
        </>
      )}
    </AppShell>
  );
}
