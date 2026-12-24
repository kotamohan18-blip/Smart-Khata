import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { BrandLogo } from '../components/BrandLogo.jsx';
import { BackendStatusBadge } from '../components/BackendStatusBadge.jsx';
import {
  GoogleSignInButton,
  decodeGoogleTokenPreview,
} from '../components/GoogleSignInButton.jsx';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const INITIAL_FORM = {
  name: '',
  email: '',
  phone: '',
  password: '',
  shopName: '',
  shopPhone: '',
  address: '',
};

export function RegisterPage() {
  const { register, registerWithGoogle } = useAuth();
  const navigate = useNavigate();

  const [form, setForm] = useState(INITIAL_FORM);
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [errorDetails, setErrorDetails] = useState([]);
  const [errorCode, setErrorCode] = useState(null);

  const [pendingGoogle, setPendingGoogle] = useState(null);
  const [googleShopName, setGoogleShopName] = useState('');
  const [googleShopPhone, setGoogleShopPhone] = useState('');
  const [googleShopAddress, setGoogleShopAddress] = useState('');
  const [googleSubmitting, setGoogleSubmitting] = useState(false);

  const handleGoogleCredential = (idToken) => {
    setErrorMessage('');
    setErrorDetails([]);
    setErrorCode(null);
    const preview = decodeGoogleTokenPreview(idToken);
    setPendingGoogle({
      idToken,
      emailPreview: preview?.email || 'Google account',
    });
    setGoogleShopName('');
    setGoogleShopPhone('');
    setGoogleShopAddress('');
  };

  const handleGoogleRegisterSubmit = async (event) => {
    event.preventDefault();
    if (!pendingGoogle) return;

    setErrorMessage('');
    setErrorDetails([]);
    setErrorCode(null);

    const cleanShopName = googleShopName.trim();
    const cleanShopPhone = googleShopPhone.trim();
    const cleanAddress = googleShopAddress.trim();
    const issues = [];

    if (cleanShopName.length < 2) {
      issues.push('Shop name must be at least 2 characters long.');
    } else if (cleanShopName.length > 120) {
      issues.push('Shop name cannot exceed 120 characters.');
    }

    if (!INDIAN_MOBILE_REGEX.test(cleanShopPhone)) {
      issues.push(
        'Shop phone must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }

    if (!cleanAddress) {
      issues.push('Shop address is required.');
    } else if (cleanAddress.length < 5) {
      issues.push('Shop address must be at least 5 characters long.');
    } else if (cleanAddress.length > 300) {
      issues.push('Shop address cannot exceed 300 characters.');
    }

    if (issues.length > 0) {
      setErrorMessage('Please correct the highlighted fields below.');
      setErrorDetails(issues);
      return;
    }

    setGoogleSubmitting(true);
    try {
      await registerWithGoogle({
        idToken: pendingGoogle.idToken,
        shopName: cleanShopName,
        shopPhone: cleanShopPhone,
        address: cleanAddress,
      });
      navigate('/dashboard', { replace: true });
    } catch (err) {
      setErrorMessage(
        err.message || 'Google registration failed. Please try again.'
      );
      setErrorDetails(Array.isArray(err.details) ? err.details : []);
      setErrorCode(err.code || null);
    } finally {
      setGoogleSubmitting(false);
    }
  };

  const handleChange = (event) => {
    const { name, value } = event.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const validateClient = () => {
    const issues = [];

    if (form.name.trim().length < 2) {
      issues.push('Owner name must be at least 2 characters long.');
    }
    if (!EMAIL_REGEX.test(form.email.trim())) {
      issues.push('Please enter a valid email address.');
    }
    if (!INDIAN_MOBILE_REGEX.test(form.phone.trim())) {
      issues.push(
        'Phone number must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }
    if (form.password.length < 8) {
      issues.push('Password must be at least 8 characters long.');
    } else if (form.password.length > 72) {
      issues.push('Password cannot exceed 72 characters.');
    }
    if (form.shopName.trim().length < 2) {
      issues.push('Shop name must be at least 2 characters long.');
    }
    if (!INDIAN_MOBILE_REGEX.test(form.shopPhone.trim())) {
      issues.push(
        'Shop phone must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }
    if (!form.address.trim()) {
      issues.push('Shop address is required.');
    } else if (form.address.trim().length < 5) {
      issues.push('Shop address must be at least 5 characters long.');
    } else if (form.address.trim().length > 300) {
      issues.push('Shop address cannot exceed 300 characters.');
    }

    return issues;
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setErrorMessage('');
    setErrorDetails([]);

    const clientIssues = validateClient();
    if (clientIssues.length > 0) {
      setErrorMessage('Please correct the highlighted fields below.');
      setErrorDetails(clientIssues);
      return;
    }

    setSubmitting(true);
    try {
      await register({
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        password: form.password,
        shopName: form.shopName.trim(),
        shopPhone: form.shopPhone.trim(),
        address: form.address.trim(),
      });
      navigate('/dashboard', { replace: true });
    } catch (err) {
      setErrorMessage(err.message || 'Registration failed. Please try again.');
      setErrorDetails(Array.isArray(err.details) ? err.details : []);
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
          <h1>Set up your shop account in minutes.</h1>
          <p>
            Create your owner profile and register your shop to keep customer
            credit records separated, organized, and verifiable.
          </p>
          <ul className="auth-points">
            <li>Dedicated shop workspace created on sign-up</li>
            <li>Secure password hashing and JWT sessions</li>
            <li>Built for Indian retail businesses</li>
          </ul>
        </div>

        <div className="auth-brand-footer">
          <BackendStatusBadge />
        </div>
      </aside>

      <main className="auth-form-panel auth-form-panel-scroll">
        <div className="auth-mobile-header">
          <BrandLogo />
          <BackendStatusBadge compact />
        </div>

        <div className="auth-card auth-card-wide">
          <div className="auth-card-header">
            <h2>Create your shopkeeper account</h2>
            <p>Register your personal and shop details to get started.</p>
          </div>

          {errorMessage && (
            <div className="alert alert-error" role="alert">
              <p>{errorMessage}</p>
              {errorDetails.length > 0 && (
                <ul className="alert-list">
                  {errorDetails.map((detail) => (
                    <li key={detail}>{detail}</li>
                  ))}
                </ul>
              )}
              {(errorCode === 'GOOGLE_ACCOUNT_ALREADY_REGISTERED' ||
                errorCode === 'EMAIL_ALREADY_EXISTS') && (
                <p className="alert-action-link">
                  <Link to="/login">Go to Sign in</Link>
                </p>
              )}
            </div>
          )}

          {pendingGoogle ? (
            <form
              onSubmit={handleGoogleRegisterSubmit}
              className="auth-form"
              noValidate
            >
              <div className="link-confirm-box">
                <p className="link-confirm-title">
                  Complete Google registration
                </p>
                <dl className="detail-list">
                  <div className="detail-row">
                    <dt>Google account</dt>
                    <dd>{pendingGoogle.emailPreview}</dd>
                  </div>
                </dl>
                <p className="link-confirm-note">
                  Enter your shop name to create a new Smart Khata workspace.
                  The backend will verify your Google token and will never
                  auto-link to an existing account.
                </p>
              </div>

              <div className="form-grid-2">
                <div className="form-field">
                  <label htmlFor="google-reg-shopName">Shop name *</label>
                  <input
                    id="google-reg-shopName"
                    type="text"
                    maxLength={120}
                    placeholder="e.g., Gupta General Store"
                    value={googleShopName}
                    onChange={(e) => setGoogleShopName(e.target.value)}
                    disabled={googleSubmitting}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="google-reg-shopPhone">
                    Shop phone number *
                  </label>
                  <input
                    id="google-reg-shopPhone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="10-digit mobile (6-9...)"
                    value={googleShopPhone}
                    onChange={(e) => setGoogleShopPhone(e.target.value)}
                    disabled={googleSubmitting}
                    required
                  />
                </div>
              </div>

              <div className="form-field">
                <label htmlFor="google-reg-address">Shop address *</label>
                <input
                  id="google-reg-address"
                  type="text"
                  maxLength={300}
                  autoComplete="street-address"
                  placeholder="Street, area, city"
                  value={googleShopAddress}
                  onChange={(e) => setGoogleShopAddress(e.target.value)}
                  disabled={googleSubmitting}
                  required
                />
              </div>

              <div className="form-actions">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={googleSubmitting}
                >
                  {googleSubmitting ? (
                    <>
                      <span className="btn-spinner" aria-hidden="true" />
                      Creating account...
                    </>
                  ) : (
                    'Create Account with Google'
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => {
                    setPendingGoogle(null);
                    setGoogleShopName('');
                    setGoogleShopPhone('');
                    setGoogleShopAddress('');
                    setErrorMessage('');
                    setErrorDetails([]);
                    setErrorCode(null);
                  }}
                  disabled={googleSubmitting}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <>
          <form onSubmit={handleSubmit} className="auth-form" noValidate>
            <fieldset className="form-section" disabled={submitting}>
              <legend>Owner details</legend>

              <div className="form-grid-2">
                <div className="form-field">
                  <label htmlFor="reg-name">Owner name *</label>
                  <input
                    id="reg-name"
                    name="name"
                    type="text"
                    autoComplete="name"
                    placeholder="e.g., Ramesh Gupta"
                    value={form.name}
                    onChange={handleChange}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="reg-phone">Phone number *</label>
                  <input
                    id="reg-phone"
                    name="phone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    autoComplete="tel"
                    placeholder="10-digit mobile (6-9...)"
                    value={form.phone}
                    onChange={handleChange}
                    required
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="form-field">
                  <label htmlFor="reg-email">Email address *</label>
                  <input
                    id="reg-email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    placeholder="owner@yourshop.com"
                    value={form.email}
                    onChange={handleChange}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="reg-password">Password *</label>
                  <div className="password-input-wrap">
                    <input
                      id="reg-password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      placeholder="Minimum 8 characters"
                      value={form.password}
                      onChange={handleChange}
                      required
                    />
                    <button
                      type="button"
                      className="password-toggle"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={
                        showPassword ? 'Hide password' : 'Show password'
                      }
                    >
                      {showPassword ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </div>
              </div>
            </fieldset>

            <fieldset className="form-section" disabled={submitting}>
              <legend>Shop details</legend>

              <div className="form-grid-2">
                <div className="form-field">
                  <label htmlFor="reg-shopName">Shop name *</label>
                  <input
                    id="reg-shopName"
                    name="shopName"
                    type="text"
                    placeholder="e.g., Gupta General Store"
                    value={form.shopName}
                    onChange={handleChange}
                    required
                  />
                </div>

                <div className="form-field">
                  <label htmlFor="reg-shopPhone">Shop phone *</label>
                  <input
                    id="reg-shopPhone"
                    name="shopPhone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="10-digit mobile (6-9...)"
                    value={form.shopPhone}
                    onChange={handleChange}
                    required
                  />
                </div>
              </div>

              <div className="form-field">
                <label htmlFor="reg-address">Shop address *</label>
                <input
                  id="reg-address"
                  name="address"
                  type="text"
                  maxLength={300}
                  autoComplete="street-address"
                  placeholder="Street, area, city"
                  value={form.address}
                  onChange={handleChange}
                  required
                />
              </div>
            </fieldset>

            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={submitting}
            >
              {submitting ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  Creating account...
                </>
              ) : (
                'Create account'
              )}
            </button>
          </form>

          <div className="auth-divider" role="separator" aria-label="or">
            <span>or</span>
          </div>

          <GoogleSignInButton
            text="signup_with"
            disabled={submitting || googleSubmitting}
            onCredential={handleGoogleCredential}
            onError={(msg) => setErrorMessage(msg)}
          />
            </>
          )}

          <p className="auth-switch">
            Already have an account? <Link to="/login">Sign in</Link>
          </p>
        </div>
      </main>
    </div>
  );
}
