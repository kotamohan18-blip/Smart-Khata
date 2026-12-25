import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { RecordPaymentForm } from '../components/RecordPaymentForm.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { fetchCustomers, fetchDebts, fetchPayments } from '../services/api.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  PAYMENT_METHOD_OPTIONS,
  formatCurrency,
  formatDateTime,
  getPaymentDisplayMeta,
  getPaymentMethodLabel,
} from '../utils/formatters.js';
import {
  isCreateActionRequested,
  updateActionSearchParams,
} from '../utils/routeParams.js';

export function PaymentsPage() {
  const { shop, logout } = useAuth();
  const shopTimezone = shop?.timezone || DEFAULT_SHOP_TIMEZONE;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [payments, setPayments] = useState([]);
  const [debts, setDebts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const [methodFilter, setMethodFilter] = useState('all');

  const showRecordForm = isCreateActionRequested(searchParams);
  const [successMessage, setSuccessMessage] = useState('');

  const openRecordForm = () => {
    setSearchParams((prev) => updateActionSearchParams(prev, true));
  };

  const closeRecordForm = () => {
    setSearchParams((prev) => updateActionSearchParams(prev, false), {
      replace: true,
    });
  };

  const handleUnauthorized = useCallback(() => {
    logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [paymentsData, debtsData, customersData] = await Promise.all([
        fetchPayments(),
        fetchDebts(),
        fetchCustomers(),
      ]);
      setPayments(
        Array.isArray(paymentsData.payments) ? paymentsData.payments : []
      );
      setDebts(Array.isArray(debtsData.debts) ? debtsData.debts : []);
      setCustomers(
        Array.isArray(customersData.customers) ? customersData.customers : []
      );
    } catch (err) {
      if (err.status === 401) {
        handleUnauthorized();
        return;
      }
      setLoadError(
        err.message || 'Unable to load payments. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const debtMap = useMemo(() => {
    const map = new Map();
    for (const debt of debts) {
      map.set(debt._id, debt);
    }
    return map;
  }, [debts]);

  const customerMap = useMemo(() => {
    const map = new Map();
    for (const customer of customers) {
      map.set(customer._id, customer);
    }
    return map;
  }, [customers]);

  // Only confirmed debts can accept new payments (settled/pending/disputed/cancelled are excluded)
  const confirmedDebts = useMemo(
    () => debts.filter((debt) => debt.status === 'confirmed'),
    [debts]
  );

  const filteredPayments = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    return payments.filter((payment) => {
      if (methodFilter !== 'all' && payment.paymentMethod !== methodFilter) {
        return false;
      }

      if (!query) return true;

      const payIdMatch = (payment.paymentId || '')
        .toLowerCase()
        .includes(query);
      const debt = debtMap.get(payment.debtId);
      const txMatch = debt
        ? (debt.transactionId || '').toLowerCase().includes(query)
        : false;
      return payIdMatch || txMatch;
    });
  }, [payments, methodFilter, searchQuery, debtMap]);

  const handlePaymentSuccess = async (result) => {
    closeRecordForm();
    const payId = result.payment?.paymentId || '';
    const settledNote =
      result.balance?.debtStatus === 'settled'
        ? ' This debt is now fully settled.'
        : result.balance
          ? ` Remaining balance: ${formatCurrency(
              result.balance.outstandingBalance
            )}.`
          : '';
    const replayNote = result.idempotentReplay
      ? ' (Existing payment confirmed — duplicate was prevented.)'
      : '';
    setSuccessMessage(
      `Payment ${payId} recorded successfully.${settledNote}${replayNote}`
    );
    await loadData();
  };

  const hasFiltersActive =
    methodFilter !== 'all' || searchQuery.trim().length > 0;

  return (
    <AppShell
      title="Payments"
      subtitle={`Record repayments and view payment history for ${shop.shopName}`}
    >
      {successMessage && (
        <div className="alert alert-success" role="status">
          <p>{successMessage}</p>
        </div>
      )}

      <section className="panel-card">
        <div className="panel-toolbar">
          <div className="toolbar-left">
            <div className="search-field">
              <label htmlFor="payment-search" className="sr-only">
                Search payments by payment ID or debt transaction ID
              </label>
              <input
                id="payment-search"
                type="search"
                placeholder="Search by payment ID or transaction ID..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                >
                  Clear
                </button>
              )}
            </div>
            {!loading && !loadError && (
              <span className="count-badge">
                {hasFiltersActive
                  ? `${filteredPayments.length} of ${payments.length}`
                  : `${payments.length} total`}
              </span>
            )}
          </div>

          <button
            type="button"
            className={showRecordForm ? 'btn btn-outline' : 'btn btn-primary'}
            onClick={() => {
              setSuccessMessage('');
              if (showRecordForm) {
                closeRecordForm();
              } else {
                openRecordForm();
              }
            }}
          >
            {showRecordForm ? 'Cancel' : '+ Record Payment'}
          </button>
        </div>

        <div
          className="filter-row"
          role="group"
          aria-label="Filter payments by payment method"
        >
          {PAYMENT_METHOD_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`filter-chip ${
                methodFilter === option.value ? 'active' : ''
              }`}
              onClick={() => setMethodFilter(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {showRecordForm &&
          (confirmedDebts.length === 0 ? (
            <div className="alert alert-warning" role="status">
              <p>
                There are no confirmed, unsettled debts available for payment.
                Payments can only be recorded for debts confirmed by the
                customer via OTP. <Link to="/debts">Go to Debts</Link>.
              </p>
            </div>
          ) : (
            <RecordPaymentForm
              eligibleDebts={confirmedDebts}
              customerMap={customerMap}
              onSuccess={handlePaymentSuccess}
              onCancel={closeRecordForm}
              onUnauthorized={handleUnauthorized}
            />
          ))}

        {loading && (
          <div className="inline-loader" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p>Loading payments...</p>
          </div>
        )}

        {!loading && loadError && (
          <div className="alert alert-error" role="alert">
            <p>{loadError}</p>
            <button type="button" className="link-button" onClick={loadData}>
              Try again
            </button>
          </div>
        )}

        {!loading && !loadError && payments.length === 0 && (
          <div className="empty-state">
            <p className="empty-title">No payments recorded yet</p>
            <p className="empty-description">
              Once a debt is confirmed by the customer, you can record partial
              or full repayments here.
            </p>
            {!showRecordForm && confirmedDebts.length > 0 && (
              <button
                type="button"
                className="btn btn-primary empty-cta"
                onClick={openRecordForm}
              >
                + Record Payment
              </button>
            )}
          </div>
        )}

        {!loading &&
          !loadError &&
          payments.length > 0 &&
          filteredPayments.length === 0 && (
            <div className="empty-state">
              <p className="empty-title">No matching payments</p>
              <p className="empty-description">
                Try adjusting your search query or selecting a different payment
                method.
              </p>
              <button
                type="button"
                className="btn btn-outline empty-cta"
                onClick={() => {
                  setSearchQuery('');
                  setMethodFilter('all');
                }}
              >
                Reset filters
              </button>
            </div>
          )}

        {!loading && !loadError && filteredPayments.length > 0 && (
          <>
            <div className="table-wrap desktop-only">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Payment ID</th>
                    <th>Customer</th>
                    <th>Transaction ID</th>
                    <th>Amount</th>
                    <th>Method</th>
                    <th>Status</th>
                    <th>Date</th>
                    <th className="align-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPayments.map((payment) => {
                    const customer = customerMap.get(payment.customerId);
                    const debt = debtMap.get(payment.debtId);
                    const displayMeta = getPaymentDisplayMeta(payment);

                    return (
                      <tr
                        key={payment._id}
                        className="clickable-row"
                        onClick={() => navigate(`/payments/${payment._id}`)}
                      >
                        <td className="cell-mono cell-primary">
                          {payment.paymentId}
                        </td>
                        <td>
                          {customer ? (
                            <span className="cell-primary">{customer.name}</span>
                          ) : (
                            <span className="cell-muted cell-mono cell-small">
                              {payment.customerId}
                            </span>
                          )}
                        </td>
                        <td className="cell-mono cell-muted">
                          {debt ? debt.transactionId : payment.debtId}
                        </td>
                        <td className="cell-mono cell-primary">
                          {formatCurrency(displayMeta.primaryAmount)}
                          {displayMeta.showReversedNote && (
                            <div className="cell-small">
                              Reversed {formatCurrency(displayMeta.reversedAmount)} of{' '}
                              {formatCurrency(displayMeta.originalAmount)}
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
                            View details
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mobile-customer-list mobile-only">
              {filteredPayments.map((payment) => {
                const customer = customerMap.get(payment.customerId);
                const debt = debtMap.get(payment.debtId);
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
                        Reversed {formatCurrency(displayMeta.reversedAmount)} of{' '}
                        {formatCurrency(displayMeta.originalAmount)}
                      </p>
                    )}
                    <div className="customer-mobile-meta">
                      <span>{customer ? customer.name : 'Customer'}</span>
                      <span className="cell-mono">
                        {debt ? debt.transactionId : ''}
                      </span>
                    </div>
                    <p className="customer-mobile-meta">
                      <span>
                        {formatDateTime(
                          payment.paidAt || payment.createdAt,
                          shopTimezone
                        )}
                      </span>
                    </p>
                  </Link>
                );
              })}
            </div>
          </>
        )}
      </section>
    </AppShell>
  );
}
