import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import {
  createCustomer,
  fetchCustomerSummaries,
} from '../services/api.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  formatCurrency,
  formatDate,
} from '../utils/formatters.js';
import {
  isCreateActionRequested,
  updateActionSearchParams,
} from '../utils/routeParams.js';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const INITIAL_FORM = {
  name: '',
  phone: '',
  email: '',
};

export function CustomersPage() {
  const { shop, logout } = useAuth();
  const shopTimezone = shop?.timezone || DEFAULT_SHOP_TIMEZONE;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [customers, setCustomers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sortBy, setSortBy] = useState('newest');

  const showAddForm = isCreateActionRequested(searchParams);
  const [form, setForm] = useState(INITIAL_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [formDetails, setFormDetails] = useState([]);
  const [successMessage, setSuccessMessage] = useState('');

  const handleUnauthorized = useCallback(() => {
    logout();
    navigate('/login', { replace: true });
  }, [logout, navigate]);

  const loadCustomers = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await fetchCustomerSummaries();
      setCustomers(Array.isArray(data.customers) ? data.customers : []);
    } catch (error) {
      if (error.status === 401) {
        handleUnauthorized();
        return;
      }
      setLoadError(
        error.message || 'Unable to load customers. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    loadCustomers();
  }, [loadCustomers]);

  const filteredCustomers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    const filtered = customers.filter((customer) => {
      if (statusFilter === 'active' && !customer.isActive) return false;
      if (statusFilter === 'inactive' && customer.isActive) return false;
      if (
        statusFilter === 'with_balance' &&
        !(typeof customer.outstandingBalance === 'number' &&
          customer.outstandingBalance > 0)
      ) {
        return false;
      }

      if (!query) return true;
      const nameMatch = (customer.name || '').toLowerCase().includes(query);
      const phoneMatch = (customer.phone || '').includes(query);
      return nameMatch || phoneMatch;
    });

    const sorted = [...filtered];
    if (sortBy === 'balance_desc') {
      sorted.sort(
        (a, b) => (b.outstandingBalance || 0) - (a.outstandingBalance || 0)
      );
    } else if (sortBy === 'balance_asc') {
      sorted.sort(
        (a, b) => (a.outstandingBalance || 0) - (b.outstandingBalance || 0)
      );
    } else if (sortBy === 'name_asc') {
      sorted.sort((a, b) =>
        (a.name || '').localeCompare(b.name || '', 'en-IN')
      );
    } else {
      sorted.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }
    return sorted;
  }, [customers, searchQuery, statusFilter, sortBy]);

  const handleChange = (event) => {
    const { name, value } = event.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const resetFormState = () => {
    setForm(INITIAL_FORM);
    setFormError('');
    setFormDetails([]);
  };

  const closeAddForm = () => {
    setSearchParams((prev) => updateActionSearchParams(prev, false), {
      replace: true,
    });
  };

  const toggleAddForm = () => {
    setSuccessMessage('');
    setFormError('');
    setFormDetails([]);
    if (showAddForm) {
      closeAddForm();
    } else {
      setSearchParams((prev) => updateActionSearchParams(prev, true));
    }
  };

  const validateClient = () => {
    const issues = [];
    const trimmedName = form.name.trim();
    const trimmedPhone = form.phone.trim();
    const trimmedEmail = form.email.trim();

    if (trimmedName.length < 2) {
      issues.push('Customer name must be at least 2 characters long.');
    } else if (trimmedName.length > 100) {
      issues.push('Customer name cannot exceed 100 characters.');
    }

    if (!INDIAN_MOBILE_REGEX.test(trimmedPhone)) {
      issues.push(
        'Phone number must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }

    if (trimmedEmail && !EMAIL_REGEX.test(trimmedEmail)) {
      issues.push('Please enter a valid email address.');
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
      const payload = {
        name: form.name.trim(),
        phone: form.phone.trim(),
      };
      if (form.email.trim()) {
        payload.email = form.email.trim();
      }

      const created = await createCustomer(payload);
      resetFormState();
      closeAddForm();
      setSuccessMessage(`Customer "${created.name}" added successfully.`);
      await loadCustomers();
    } catch (error) {
      if (error.status === 401) {
        handleUnauthorized();
        return;
      }
      setFormError(
        error.message || 'Unable to add customer. Please try again.'
      );
      setFormDetails(Array.isArray(error.details) ? error.details : []);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AppShell
      title="Customers"
      subtitle={`Manage customer records for ${shop.shopName}`}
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
              <label htmlFor="customer-search" className="sr-only">
                Search customers by name or phone number
              </label>
              <input
                id="customer-search"
                type="search"
                placeholder="Search by customer name or phone..."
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
                {searchQuery.trim() || statusFilter !== 'all'
                  ? `${filteredCustomers.length} of ${customers.length}`
                  : `${customers.length} total`}
              </span>
            )}
          </div>

          <div className="toolbar-actions" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <label htmlFor="customer-status-filter" className="sr-only">
              Filter by status
            </label>
            <select
              id="customer-status-filter"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All customers</option>
              <option value="active">Active only</option>
              <option value="inactive">Inactive only</option>
              <option value="with_balance">With balance &gt; 0</option>
            </select>

            <label htmlFor="customer-sort" className="sr-only">
              Sort customers
            </label>
            <select
              id="customer-sort"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
            >
              <option value="newest">Newest first</option>
              <option value="balance_desc">Balance: High to Low</option>
              <option value="balance_asc">Balance: Low to High</option>
              <option value="name_asc">Name: A to Z</option>
            </select>

            <button
              type="button"
              className={showAddForm ? 'btn btn-outline' : 'btn btn-primary'}
              onClick={toggleAddForm}
            >
              {showAddForm ? 'Cancel' : '+ Add Customer'}
            </button>
          </div>
        </div>

        {showAddForm && (
          <div className="inline-form-card">
            <div className="inline-form-header">
              <h2>Add a new customer</h2>
              <p>
                Customer records are automatically linked and isolated to{' '}
                <strong>{shop.shopName}</strong>.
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

            <form onSubmit={handleSubmit} className="customer-form" noValidate>
              <div className="form-grid-3">
                <div className="form-field">
                  <label htmlFor="cust-name">Customer name *</label>
                  <input
                    id="cust-name"
                    name="name"
                    type="text"
                    placeholder="e.g., Suresh Verma"
                    value={form.name}
                    onChange={handleChange}
                    disabled={submitting}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="cust-phone">Phone number *</label>
                  <input
                    id="cust-phone"
                    name="phone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="10-digit mobile (6-9...)"
                    value={form.phone}
                    onChange={handleChange}
                    disabled={submitting}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="cust-email">
                    Email <span className="optional-label">(optional)</span>
                  </label>
                  <input
                    id="cust-email"
                    name="email"
                    type="email"
                    placeholder="customer@example.com"
                    value={form.email}
                    onChange={handleChange}
                    disabled={submitting}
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
                      Saving customer...
                    </>
                  ) : (
                    'Save customer'
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => {
                    resetFormState();
                    closeAddForm();
                  }}
                  disabled={submitting}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        )}

        {loading && (
          <div className="inline-loader" role="status" aria-live="polite">
            <div className="spinner" aria-hidden="true" />
            <p>Loading customers...</p>
          </div>
        )}

        {!loading && loadError && (
          <div className="alert alert-error" role="alert">
            <p>{loadError}</p>
            <button
              type="button"
              className="link-button"
              onClick={loadCustomers}
            >
              Try again
            </button>
          </div>
        )}

        {!loading && !loadError && customers.length === 0 && (
          <div className="empty-state">
            <p className="empty-title">No customers yet</p>
            <p className="empty-description">
              Add your first customer to start building your shop&apos;s
              directory.
            </p>
            {!showAddForm && (
              <button
                type="button"
                className="btn btn-primary empty-cta"
                onClick={toggleAddForm}
              >
                + Add Customer
              </button>
            )}
          </div>
        )}

        {!loading &&
          !loadError &&
          customers.length > 0 &&
          filteredCustomers.length === 0 && (
            <div className="empty-state">
              <p className="empty-title">No matching customers</p>
              <p className="empty-description">
                No customers match &ldquo;{searchQuery}&rdquo;. Try searching by
                another name or phone number.
              </p>
              <button
                type="button"
                className="btn btn-outline empty-cta"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('all');
                }}
              >
                Clear filters
              </button>
            </div>
          )}

        {!loading && !loadError && filteredCustomers.length > 0 && (
          <>
            {/* Desktop table */}
            <div className="table-wrap desktop-only">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Phone</th>
                    <th>Outstanding</th>
                    <th>Status</th>
                    <th>Added on</th>
                    <th className="align-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredCustomers.map((customer) => (
                    <tr
                      key={customer._id}
                      className="clickable-row"
                      onClick={() => navigate(`/customers/${customer._id}`)}
                    >
                      <td className="cell-primary">
                        {customer.name}
                        {customer.email && (
                          <div className="cell-small">{customer.email}</div>
                        )}
                      </td>
                      <td className="cell-mono">{customer.phone}</td>
                      <td className="cell-mono">
                        {formatCurrency(customer.outstandingBalance ?? 0)}
                        {customer.overdueDebtCount > 0 && (
                          <div className="cell-small" style={{ color: 'var(--red-700)' }}>
                            {customer.overdueDebtCount} overdue
                          </div>
                        )}
                      </td>
                      <td>
                        <span
                          className={
                            customer.isActive ? 'pill-green' : 'pill-neutral'
                          }
                        >
                          {customer.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="cell-muted">
                        {formatDate(customer.createdAt, shopTimezone)}
                      </td>
                      <td className="align-right">
                        <Link
                          to={`/customers/${customer._id}`}
                          className="table-link"
                          onClick={(e) => e.stopPropagation()}
                        >
                          View details
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile card list */}
            <div className="mobile-customer-list mobile-only">
              {filteredCustomers.map((customer) => (
                <Link
                  key={customer._id}
                  to={`/customers/${customer._id}`}
                  className="customer-mobile-card"
                >
                  <div className="customer-mobile-top">
                    <span className="cell-primary">{customer.name}</span>
                    <span
                      className={
                        customer.isActive ? 'pill-green' : 'pill-neutral'
                      }
                    >
                      {customer.isActive ? 'Active' : 'Inactive'}
                    </span>
                  </div>
                  <p className="cell-mono">{customer.phone}</p>
                  <div className="customer-mobile-meta">
                    <span className="cell-mono">
                      Outstanding:{' '}
                      {formatCurrency(customer.outstandingBalance ?? 0)}
                    </span>
                    <span>
                      Added {formatDate(customer.createdAt, shopTimezone)}
                    </span>
                  </div>
                </Link>
              ))}
            </div>
          </>
        )}
      </section>
    </AppShell>
  );
}
