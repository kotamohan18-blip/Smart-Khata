import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { BrandLogo } from '../components/BrandLogo.jsx';
import { BackendStatusBadge } from '../components/BackendStatusBadge.jsx';
import { GoogleSignInButton } from '../components/GoogleSignInButton.jsx';
import { resolveSafeRedirectPath } from '../utils/routeParams.js';

export function LoginPage() {
  const { login, loginWithGoogle, sessionError, restoreSession } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const redirectTo = resolveSafeRedirectPath(location.state?.from, '/dashboard');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleGoogleCredential = async (idToken) => {
    setError('');
    setGoogleSubmitting(true);
    try {
      await loginWithGoogle(idToken);
      navigate(redirectTo, { replace: true });
    } catch (err) {
      setError(
        err.message ||
          'Google Sign-In failed. Please try again or use your email and password.'
      );
    } finally {
      setGoogleSubmitting(false);
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError('Please enter both your email address and password.');
      return;
    }

    setSubmitting(true);
    try {
      await login({ email: trimmedEmail, password });
      navigate(redirectTo, { replace: true });
    } catch (err) {
      setError(err.message || 'Sign in failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-shell">
      <aside className="auth-brand-panel">
        <div className="auth-brand-top">
          <BrandLogo inverted />
          <p className="auth-tagline">Digital Credit Management System</p>
        </div>

        <div className="auth-brand-copy">
          <h1>Clear, verifiable retail credit for your shop.</h1>
          <p>
            Manage customer accounts, confirm credit entries, and track
            repayments from a single workspace designed for local businesses.
          </p>
          <ul className="auth-points">
            <li>Shop-isolated customer and ledger records</li>
            <li>OTP-verified credit confirmations</li>
            <li>Accurate repayment balance tracking</li>
          </ul>
        </div>

        <div className="auth-brand-footer">
          <BackendStatusBadge />
        </div>
      </aside>

      <main className="auth-form-panel">
        <div className="auth-mobile-header">
          <BrandLogo />
          <BackendStatusBadge compact />
        </div>

        <div className="auth-card">
          <div className="auth-card-header">
            <h2>Sign in to your account</h2>
            <p>Enter your shopkeeper credentials to access your dashboard.</p>
          </div>

          {sessionError && (
            <div className="alert alert-warning" role="alert">
              <p>{sessionError}</p>
              <button
                type="button"
                className="link-button"
                onClick={restoreSession}
              >
                Retry session check
              </button>
            </div>
          )}

          {error && (
            <div className="alert alert-error" role="alert">
              <p>{error}</p>
            </div>
          )}

          <form onSubmit={handleSubmit} className="auth-form" noValidate>
            <div className="form-field">
              <label htmlFor="login-email">Email address</label>
              <input
                id="login-email"
                name="email"
                type="email"
                autoComplete="email"
                placeholder="owner@yourshop.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            <div className="form-field">
              <div className="field-label-row">
                <label htmlFor="login-password">Password</label>
                <Link to="/forgot-password" className="forgot-link">
                  Forgot password?
                </Link>
              </div>
              <div className="password-input-wrap">
                <input
                  id="login-password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  required
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={submitting || googleSubmitting}
            >
              {submitting ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  Signing in...
                </>
              ) : (
                'Sign in'
              )}
            </button>
          </form>

          <div className="auth-divider" role="separator" aria-label="or">
            <span>or</span>
          </div>

          <GoogleSignInButton
            text="signin_with"
            disabled={submitting || googleSubmitting}
            onCredential={handleGoogleCredential}
            onError={(msg) => setError(msg)}
          />
          {googleSubmitting && (
            <p className="google-status-note" role="status">
              Verifying Google sign-in...
            </p>
          )}

          <p className="auth-switch">
            New to Smart Khata?{' '}
            <Link to="/register">Register your shop</Link>
          </p>
          <p className="auth-switch">
            Customer confirming or disputing a credit entry?{' '}
            <Link to="/confirm">Confirm with OTP</Link> ·{' '}
            <Link to="/dispute">Raise a dispute</Link>
          </p>
        </div>
      </main>
    </div>
  );
}
