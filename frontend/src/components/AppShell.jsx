import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { BrandLogo } from './BrandLogo.jsx';
import { BackendStatusBadge } from './BackendStatusBadge.jsx';
import { getUserInitials } from '../utils/dashboardView.js';

function NavIcon({ name }) {
  const props = {
    className: 'nav-icon',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.9',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  };

  switch (name) {
    case 'dashboard':
      return (
        <svg {...props}>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
        </svg>
      );
    case 'customers':
      return (
        <svg {...props}>
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    case 'debts':
      return (
        <svg {...props}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
          <path d="M12 18v-6" />
          <path d="M9 15h6" />
        </svg>
      );
    case 'payments':
      return (
        <svg {...props}>
          <rect x="2" y="5" width="20" height="14" rx="2" />
          <path d="M2 10h20" />
          <circle cx="16.5" cy="14.5" r="1.2" />
        </svg>
      );
    case 'disputes':
      return (
        <svg {...props}>
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...props}>
          <path d="M3 9l9-6 9 6v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          <path d="M9 22V12h6v10" />
        </svg>
      );
    case 'menu':
      return (
        <svg {...props}>
          <path d="M4 6h16" />
          <path d="M4 12h16" />
          <path d="M4 18h16" />
        </svg>
      );
    default:
      return null;
  }
}

export function AppShell({
  title,
  subtitle,
  headerActions = null,
  openDisputesCount = null,
  children,
}) {
  const { user, shop, logout, isLoggingOut } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const searchParams = new URLSearchParams(location.search);
  const isDisputesView =
    location.pathname === '/debts' && searchParams.get('status') === 'disputed';
  const isDebtsView =
    location.pathname.startsWith('/debts') && !isDisputesView;
  const isDashboardView = location.pathname === '/dashboard';
  const isCustomersView = location.pathname.startsWith('/customers');
  const isPaymentsView = location.pathname.startsWith('/payments');
  const isSettingsView = location.pathname.startsWith('/settings');

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname, location.search]);

  const handleLogout = async () => {
    if (isLoggingOut) return;
    setMobileMenuOpen(false);
    await logout();
    navigate('/login', { replace: true });
  };

  const hasDisputeBadge =
    typeof openDisputesCount === 'number' && openDisputesCount > 0;
  const initials = getUserInitials(user?.name, user?.email);

  return (
    <div className="dashboard-shell">
      <aside className="sidebar" aria-label="Sidebar">
        <div className="sidebar-brand">
          <span className="brand-mark" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <rect
                x="4"
                y="3"
                width="16"
                height="18"
                rx="3"
                stroke="currentColor"
                strokeWidth="2"
              />
              <path
                d="M8.5 8.5H15.5M8.5 12.5H15.5M8.5 16.5H12.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <div className="sidebar-brand-copy">
            <span className="brand-name">Smart Khata</span>
            {shop?.shopName && (
              <span className="sidebar-shop-subtitle" title={shop.shopName}>
                {shop.shopName}
              </span>
            )}
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="Primary navigation">
          <Link
            to="/dashboard"
            className={`nav-item ${isDashboardView ? 'active' : ''}`}
            aria-current={isDashboardView ? 'page' : undefined}
          >
            <span className="nav-item-main">
              <NavIcon name="dashboard" />
              <span>Dashboard</span>
            </span>
          </Link>

          <Link
            to="/customers"
            className={`nav-item ${isCustomersView ? 'active' : ''}`}
            aria-current={isCustomersView ? 'page' : undefined}
          >
            <span className="nav-item-main">
              <NavIcon name="customers" />
              <span>Customers</span>
            </span>
          </Link>

          <Link
            to="/debts"
            className={`nav-item ${isDebtsView ? 'active' : ''}`}
            aria-current={isDebtsView ? 'page' : undefined}
          >
            <span className="nav-item-main">
              <NavIcon name="debts" />
              <span>Debts</span>
            </span>
          </Link>

          <Link
            to="/payments"
            className={`nav-item ${isPaymentsView ? 'active' : ''}`}
            aria-current={isPaymentsView ? 'page' : undefined}
          >
            <span className="nav-item-main">
              <NavIcon name="payments" />
              <span>Payments</span>
            </span>
          </Link>

          <Link
            to="/debts?status=disputed"
            className={`nav-item ${isDisputesView ? 'active' : ''}`}
            aria-current={isDisputesView ? 'page' : undefined}
          >
            <span className="nav-item-main">
              <NavIcon name="disputes" />
              <span>Disputes</span>
            </span>
            {hasDisputeBadge && (
              <span
                className="nav-badge-error"
                aria-label={`${openDisputesCount} open disputes`}
              >
                {openDisputesCount}
              </span>
            )}
          </Link>

          <Link
            to="/settings"
            className={`nav-item ${isSettingsView ? 'active' : ''}`}
            aria-current={isSettingsView ? 'page' : undefined}
          >
            <span className="nav-item-main">
              <NavIcon name="settings" />
              <span>Settings</span>
            </span>
          </Link>
        </nav>

        <div className="sidebar-footer">
          {user && shop && (
            <div
              className="sidebar-account"
              title={`${shop.shopName} (${user.email})`}
            >
              <span className="sidebar-avatar" aria-hidden="true">
                {initials}
              </span>
              <div className="sidebar-account-meta">
                <span className="sidebar-account-shop">{user.name || shop.shopName}</span>
                <span className="sidebar-account-email">{user.email}</span>
              </div>
            </div>
          )}
          <BackendStatusBadge />
          <button
            type="button"
            className="btn btn-sidebar-logout"
            onClick={handleLogout}
            disabled={isLoggingOut}
          >
            {isLoggingOut ? 'Logging out...' : 'Log out'}
          </button>
        </div>
      </aside>

      <div className="dashboard-main">
        <header className="topbar">
          <div className="topbar-mobile-brand">
            <BrandLogo inverted />
            {shop?.shopName && (
              <span className="topbar-mobile-shop">{shop.shopName}</span>
            )}
          </div>

          <div className="topbar-mobile-controls">
            <div className="topbar-status-mobile">
              <BackendStatusBadge compact />
            </div>
            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setMobileMenuOpen(true)}
              aria-expanded={mobileMenuOpen}
              aria-controls="mobile-more-sheet"
              aria-label="Open more navigation options"
            >
              <NavIcon name="menu" />
              <span>More</span>
            </button>
          </div>

          <div className="topbar-title-group">
            <h1>{title}</h1>
            {subtitle && <p>{subtitle}</p>}
          </div>

          <div className="topbar-actions">{headerActions}</div>
        </header>

        <main className="dashboard-content">{children}</main>
      </div>

      <nav className="mobile-bottom-nav" aria-label="Mobile navigation">
        <Link
          to="/dashboard"
          className={`mobile-bottom-link ${isDashboardView ? 'active' : ''}`}
          aria-current={isDashboardView ? 'page' : undefined}
        >
          <NavIcon name="dashboard" />
          <span>Home</span>
        </Link>
        <Link
          to="/customers"
          className={`mobile-bottom-link ${isCustomersView ? 'active' : ''}`}
          aria-current={isCustomersView ? 'page' : undefined}
        >
          <NavIcon name="customers" />
          <span>Customers</span>
        </Link>
        <Link
          to="/payments"
          className={`mobile-bottom-link ${isPaymentsView ? 'active' : ''}`}
          aria-current={isPaymentsView ? 'page' : undefined}
        >
          <NavIcon name="payments" />
          <span>Payments</span>
        </Link>
        <Link
          to="/debts?status=disputed"
          className={`mobile-bottom-link ${isDisputesView ? 'active' : ''}`}
          aria-current={isDisputesView ? 'page' : undefined}
        >
          <NavIcon name="disputes" />
          <span>Disputes</span>
          {hasDisputeBadge && (
            <span className="mobile-bottom-badge" aria-label={`${openDisputesCount} open disputes`}>
              {openDisputesCount}
            </span>
          )}
        </Link>
      </nav>

      {mobileMenuOpen && (
        <div
          className="mobile-more-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-more-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setMobileMenuOpen(false);
            }
          }}
        >
          <div className="mobile-more-sheet" id="mobile-more-sheet">
            <div className="mobile-more-header">
              <h2 id="mobile-more-title">Menu &amp; Account</h2>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setMobileMenuOpen(false)}
              >
                Close
              </button>
            </div>

            <div className="mobile-more-links">
              <Link to="/debts" className="mobile-more-link">
                <span>All Debts</span>
                <span aria-hidden="true">›</span>
              </Link>
              <Link to="/debts?action=new" className="mobile-more-link">
                <span>Create Debt</span>
                <span aria-hidden="true">›</span>
              </Link>
              <Link to="/debts?status=pending_confirmation" className="mobile-more-link">
                <span>Pending Confirmations</span>
                <span aria-hidden="true">›</span>
              </Link>
              <Link to="/settings" className="mobile-more-link">
                <span>Shop Profile, Reminders &amp; Settings</span>
                <span aria-hidden="true">›</span>
              </Link>
            </div>

            <div className="mobile-more-footer">
              {user && shop && (
                <div className="sidebar-account">
                  <span className="sidebar-avatar" aria-hidden="true">
                    {initials}
                  </span>
                  <div className="sidebar-account-meta">
                    <span className="sidebar-account-shop">{shop.shopName}</span>
                    <span className="sidebar-account-email">{user.email}</span>
                  </div>
                </div>
              )}
              <BackendStatusBadge />
              <button
                type="button"
                className="btn btn-sidebar-logout"
                onClick={handleLogout}
                disabled={isLoggingOut}
              >
                {isLoggingOut ? 'Logging out...' : 'Log out'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
