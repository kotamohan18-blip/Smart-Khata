import { NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { BrandLogo } from './BrandLogo.jsx';
import { BackendStatusBadge } from './BackendStatusBadge.jsx';

export function AppShell({ title, subtitle, headerActions = null, children }) {
  const { user, shop, logout, isLoggingOut } = useAuth();
  const navigate = useNavigate();

  const handleLogout = async () => {
    if (isLoggingOut) return;
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="dashboard-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <BrandLogo inverted />
        </div>

        <nav className="sidebar-nav" aria-label="Primary navigation">
          <NavLink
            to="/dashboard"
            className={({ isActive }) =>
              `nav-item ${isActive ? 'active' : ''}`
            }
          >
            Dashboard
          </NavLink>
          <NavLink
            to="/customers"
            className={({ isActive }) =>
              `nav-item ${isActive ? 'active' : ''}`
            }
          >
            Customers
          </NavLink>
          <NavLink
            to="/debts"
            className={({ isActive }) =>
              `nav-item ${isActive ? 'active' : ''}`
            }
          >
            Debts
          </NavLink>
          <NavLink
            to="/payments"
            className={({ isActive }) =>
              `nav-item ${isActive ? 'active' : ''}`
            }
          >
            Payments
          </NavLink>
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              `nav-item ${isActive ? 'active' : ''}`
            }
          >
            Settings
          </NavLink>
        </nav>

        <div className="sidebar-footer">
          {user && shop && (
            <div className="sidebar-account" title={`${shop.shopName} (${user.email})`}>
              <span className="sidebar-account-shop">{shop.shopName}</span>
              <span className="sidebar-account-email">{user.email}</span>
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
            <BrandLogo />
          </div>

          <div className="topbar-title-group">
            <h1>{title}</h1>
            {subtitle && <p>{subtitle}</p>}
          </div>

          <div className="topbar-actions">
            {headerActions}
            <div className="topbar-status-mobile">
              <BackendStatusBadge compact />
            </div>
            <button
              type="button"
              className="btn btn-outline"
              onClick={handleLogout}
              disabled={isLoggingOut}
            >
              {isLoggingOut ? 'Logging out...' : 'Log out'}
            </button>
          </div>

          <nav className="mobile-nav" aria-label="Mobile navigation">
            <NavLink
              to="/dashboard"
              className={({ isActive }) =>
                `mobile-nav-link ${isActive ? 'active' : ''}`
              }
            >
              Dashboard
            </NavLink>
            <NavLink
              to="/customers"
              className={({ isActive }) =>
                `mobile-nav-link ${isActive ? 'active' : ''}`
              }
            >
              Customers
            </NavLink>
            <NavLink
              to="/debts"
              className={({ isActive }) =>
                `mobile-nav-link ${isActive ? 'active' : ''}`
              }
            >
              Debts
            </NavLink>
            <NavLink
              to="/payments"
              className={({ isActive }) =>
                `mobile-nav-link ${isActive ? 'active' : ''}`
              }
            >
              Payments
            </NavLink>
            <NavLink
              to="/settings"
              className={({ isActive }) =>
                `mobile-nav-link ${isActive ? 'active' : ''}`
              }
            >
              Settings
            </NavLink>
          </nav>
        </header>

        <main className="dashboard-content">{children}</main>
      </div>
    </div>
  );
}
