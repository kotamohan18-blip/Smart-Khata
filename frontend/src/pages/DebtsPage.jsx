import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { createDebt, fetchCustomers, fetchDebts } from '../services/api.js';
import {
  DEBT_STATUS_OPTIONS,
  DEFAULT_SHOP_TIMEZONE,
  formatCurrency,
  formatDate,
  getDebtStatusMeta,
  getTodayDateInTimezone,
} from '../utils/formatters.js';
import {
  isCreateActionRequested,
  parseDebtStatusParam,
  updateActionSearchParams,
  updateDebtStatusSearchParams,
} from '../utils/routeParams.js';

const INITIAL_FORM = {
  customerId: '',
  amount: '',
  description: '',
  dueDate: '',
};

export function DebtsPage() {
  const { shop, logout } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [debts, setDebts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const { status: statusFilter, invalidStatus: invalidStatusParam } = useMemo(
    () => parseDebtStatusParam(searchParams),
    [searchParams]
  );

  const showCreateForm = isCreateActionRequested(searchParams);
  const [form, setForm] = useState(INITIAL_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [formDetails, setFormDetails] = useState([]);
  const [successMessage, setSuccessMessage] = useState('');

  const shopTimezone = shop?.timezone || DEFAULT_SHOP_TIMEZONE;
  const todayDate = getTodayDateInTimezone(shopTimezone);

  const handleUnauthorized = useCallback(() => {
    logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [debtsData, customersData] = await Promise.all([
        fetchDebts(),
        fetchCustomers(),
      ]);
      setDebts(Array.isArray(debtsData.debts) ? debtsData.debts : []);
      setCustomers(
        Array.isArray(customersData.customers) ? customersData.customers : []
      );
    } catch (error) {
      if (error.status === 401) {
        handleUnauthorized();
        return;
      }
      setLoadError(error.message || 'Unable to load debts. Please try again.');
    } finally {
      setLoading(false);
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const customerMap = useMemo(() => {
    const map = new Map();
    for (const customer of customers) {
      map.set(customer._id, customer);
    }
    return map;
  }, [customers]);

  const filteredDebts = useMemo(() => {
    if (invalidStatusParam) {
      return [];
    }

    const query = searchQuery.trim().toLowerCase();

    return debts.filter((debt) => {
      if (statusFilter !== 'all' && debt.status !== statusFilter) {
        return false;
      }

      if (!query) return true;

      const txMatch = (debt.transactionId || '').toLowerCase().includes(query);
      const customer = customerMap.get(debt.customerId);
      const nameMatch = customer
        ? (customer.name || '').toLowerCase().includes(query)
        : false;
      return txMatch || nameMatch;
    });
  }, [debts, statusFilter, invalidStatusParam, searchQuery, customerMap]);

  const setStatusFilter = (nextStatus, { replace = false } = {}) => {
    setSearchParams(
      (prev) => updateDebtStatusSearchParams(prev, nextStatus),
      { replace }
    );
  };

  const closeCreateForm = () => {
    setSearchParams((prev) => updateActionSearchParams(prev, false), {
      replace: true,
    });
  };

  const handleChange = (event) => {
    const { name, value } = event.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const resetForm = () => {
    setForm(INITIAL_FORM);
    setFormError('');
    setFormDetails([]);
  };

  const toggleCreateForm = () => {
    setSuccessMessage('');
    setFormError('');
    setFormDetails([]);
    if (showCreateForm) {
      closeCreateForm();
    } else {
      setSearchParams((prev) => updateActionSearchParams(prev, true));
    }
  };

  const validateClient = () => {
    const issues = [];
    const numericAmount = Number(form.amount);
    const trimmedDescription = form.description.trim();

    if (!form.customerId) {
      issues.push('Please select a customer.');
    }

    if (form.amount === '' || !Number.isFinite(numericAmount)) {
      issues.push('Please enter a valid numeric amount.');
    } else if (numericAmount <= 0) {
      issues.push('Amount must be greater than 0.');
    }

    if (trimmedDescription.length < 2) {
      issues.push('Description must be at least 2 characters long.');
    } else if (trimmedDescription.length > 500) {
      issues.push('Description cannot exceed 500 characters.');
    }

    if (!form.dueDate) {
      issues.push('Please select a due date.');
    } else if (form.dueDate < todayDate) {
      issues.push('Due date cannot be in the past.');
    }

    return issues;
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setFormError('');
    setFormDetails([]);
    setSuccessMessage('');

    const issues = validateClient();
    if (issues.length > 0) {
      setFormError('Please correct the highlighted fields below.');
      setFormDetails(issues);
      return;
    }

    setSubmitting(true);
    try {
      const created = await createDebt({
        customerId: form.customerId,
        amount: Number(form.amount),
        description: form.description.trim(),
        dueDate: form.dueDate,
      });
      resetForm();
      closeCreateForm();
      setSuccessMessage(
        `Debt ${created.transactionId} created with status "Pending confirmation".`
      );
      await loadData();
    } catch (error) {
      if (error.status === 401) {
        handleUnauthorized();
        return;
      }
      setFormError(error.message || 'Unable to create debt. Please try again.');
      setFormDetails(Array.isArray(error.details) ? error.details : []);
    } finally {
      setSubmitting(false);
    }
  };

  const disputedCount = useMemo(
    () => debts.filter((d) => d.status === 'disputed').length,
    [debts]
  );

  const hasFiltersActive =
    statusFilter !== 'all' || searchQuery.trim().length > 0;

  return (
    <AppShell
      title="Debts"
      subtitle={`Track credit entries and confirmations for ${shop.shopName}`}
    >
      {disputedCount > 0 && statusFilter !== 'disputed' && (
        <div className="alert alert-warning" role="status">
          <p>
            You have <strong>{disputedCount}</strong> disputed debt
            {disputedCount === 1 ? '' : 's'} awaiting review.{' '}
            <button
              type="button"
              className="link-button"
              onClick={() => setStatusFilter('disputed')}
            >
              View disputed debts
            </button>
          </p>
        </div>
      )}

      {successMessage && (
        <div className="alert alert-success" role="status">
          <p>{successMessage}</p>
        </div>
      )}

      <section className="panel-card">
        <div className="panel-toolbar">
          <div className="toolbar-left">
            <div className="search-field">
              <label htmlFor="debt-search" className="sr-only">
                Search debts by transaction ID or customer name
              </label>
              <input
                id="debt-search"
                type="search"
                placeholder="Search by transaction ID or customer name..."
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
                  ? `${filteredDebts.length} of ${debts.length}`
                  : `${debts.length} total`}
              </span>
            )}
          </div>

          <button
            type="button"
            className={showCreateForm ? 'btn btn-outline' : 'btn btn-primary'}
            onClick={toggleCreateForm}
          >
            {showCreateForm ? 'Cancel' : '+ Create Debt'}
          </button>
        </div>

        <div
          className="filter-row"
          role="group"
          aria-label="Filter debts by status"
        >
          {DEBT_STATUS_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className={`filter-chip ${
                statusFilter === option.value ? 'active' : ''
              }`}
              onClick={() => setStatusFilter(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {showCreateForm && (
          <div className="inline-form-card">
            <div className="inline-form-header">
              <h2>Create a new credit entry</h2>
              <p>
                New debts start as <strong>Pending confirmation</strong> until
                the customer verifies via OTP.
              </p>
            </div>

            {formError && (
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

            {customers.length === 0 ? (
              <div className="alert alert-warning" role="status">
                <p>
                  You need at least one customer before creating a debt.{' '}
                  <Link to="/customers">Add a customer first</Link>.
                </p>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="customer-form" noValidate>
                <div className="form-grid-2">
                  <div className="form-field">
                    <label htmlFor="debt-customer">Customer *</label>
                    <select
                      id="debt-customer"
                      name="customerId"
                      value={form.customerId}
                      onChange={handleChange}
                      disabled={submitting}
                      required
                    >
                      <option value="">Select a customer...</option>
                      {customers.map((customer) => (
                        <option key={customer._id} value={customer._id}>
                          {customer.name} ({customer.phone})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor="debt-amount">Amount (INR) *</label>
                    <input
                      id="debt-amount"
                      name="amount"
                      type="number"
                      step="0.01"
                      min="0.01"
                      placeholder="e.g., 1250.00"
                      value={form.amount}
                      onChange={handleChange}
                      disabled={submitting}
                      required
                    />
                  </div>
                </div>

                <div className="form-grid-2">
                  <div className="form-field">
                    <label htmlFor="debt-description">Description *</label>
                    <input
                      id="debt-description"
                      name="description"
                      type="text"
                      maxLength={500}
                      placeholder="e.g., Monthly grocery credit"
                      value={form.description}
                      onChange={handleChange}
                      disabled={submitting}
                      required
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="debt-dueDate">Due date *</label>
                    <input
                      id="debt-dueDate"
                      name="dueDate"
                      type="date"
                      min={todayDate}
                      value={form.dueDate}
                      onChange={handleChange}
                      disabled={submitting}
                      required
                    />
                  </div>
                </div>

                <div className="form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={submitting}
                  >
                    {submitting ? (
                      <>
                        <span className="btn-spinner" aria-hidden="true" />
                        Creating debt...
                      </>
                    ) : (
                      'Create debt'
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => {
                      resetForm();
                      closeCreateForm();
                    }}
                    disabled={submitting}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {loading && (
          <div className="inline-loader" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p>Loading debts...</p>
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

        {!loading && !loadError && debts.length === 0 && (
          <div className="empty-state">
            <p className="empty-title">No debts recorded yet</p>
            <p className="empty-description">
              Create your first credit entry for an existing customer to track
              confirmation and due dates.
            </p>
            {!showCreateForm && (
              <button
                type="button"
                className="btn btn-primary empty-cta"
                onClick={toggleCreateForm}
              >
                + Create Debt
              </button>
            )}
          </div>
        )}

        {!loading &&
          !loadError &&
          debts.length > 0 &&
          filteredDebts.length === 0 && (
            <div className="empty-state">
              <p className="empty-title">
                {invalidStatusParam
                  ? 'Unknown status filter'
                  : 'No matching debts'}
              </p>
              <p className="empty-description">
                {invalidStatusParam
                  ? `The status filter "${invalidStatusParam}" is not recognized. Reset filters to view your debts.`
                  : 'Try adjusting your search query or selecting a different status filter.'}
              </p>
              <button
                type="button"
                className="btn btn-outline empty-cta"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('all', {
                    replace: Boolean(invalidStatusParam),
                  });
                }}
              >
                Reset filters
              </button>
            </div>
          )}

        {!loading && !loadError && filteredDebts.length > 0 && (
          <>
            <div className="table-wrap desktop-only">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Transaction ID</th>
                    <th>Customer</th>
                    <th>Amount</th>
                    <th>Due Date</th>
                    <th>Status</th>
                    <th className="align-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredDebts.map((debt) => {
                    const customer = customerMap.get(debt.customerId);
                    const statusMeta = getDebtStatusMeta(debt.status);

                    return (
                      <tr
                        key={debt._id}
                        className="clickable-row"
                        onClick={() => navigate(`/debts/${debt._id}`)}
                      >
                        <td className="cell-mono cell-primary">
                          {debt.transactionId}
                        </td>
                        <td>
                          {customer ? (
                            <span className="cell-primary">{customer.name}</span>
                          ) : (
                            <span className="cell-muted cell-mono cell-small">
                              {debt.customerId}
                            </span>
                          )}
                        </td>
                        <td className="cell-mono cell-primary">
                          {formatCurrency(debt.amount)}
                        </td>
                        <td className="cell-muted">
                          {formatDate(debt.dueDate, shopTimezone)}
                        </td>
                        <td>
                          <span className={statusMeta.className}>
                            {statusMeta.label}
                          </span>
                        </td>
                        <td className="align-right">
                          <Link
                            to={`/debts/${debt._id}`}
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
              {filteredDebts.map((debt) => {
                const customer = customerMap.get(debt.customerId);
                const statusMeta = getDebtStatusMeta(debt.status);

                return (
                  <Link
                    key={debt._id}
                    to={`/debts/${debt._id}`}
                    className="customer-mobile-card"
                  >
                    <div className="customer-mobile-top">
                      <span className="cell-mono cell-primary">
                        {debt.transactionId}
                      </span>
                      <span className={statusMeta.className}>
                        {statusMeta.label}
                      </span>
                    </div>
                    <p className="cell-primary">
                      {formatCurrency(debt.amount)}
                    </p>
                    <div className="customer-mobile-meta">
                      <span>{customer ? customer.name : 'Customer'}</span>
                      <span>Due {formatDate(debt.dueDate, shopTimezone)}</span>
                    </div>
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
