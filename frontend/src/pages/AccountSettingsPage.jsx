import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AppShell } from '../components/AppShell.jsx';
import {
  GoogleSignInButton,
  decodeGoogleTokenPreview,
} from '../components/GoogleSignInButton.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import {
  linkGoogleAccountApi,
  requestRecoveryEmailOtpApi,
  updateMyShopProfile,
  verifyRecoveryEmailOtpApi,
} from '../services/api.js';
import {
  COMMON_SHOP_TIMEZONES,
  DEFAULT_SHOP_TIMEZONE,
} from '../utils/formatters.js';
import { formatRecoveryOtpMessage } from '../utils/dashboardView.js';

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REGEX = /^\d{6}$/;

export function AccountSettingsPage() {
  const { user, shop, updateAuthState, logout } = useAuth();
  const navigate = useNavigate();

  // Shop profile editor state
  const [shopName, setShopName] = useState(shop.shopName || '');
  const [shopPhone, setShopPhone] = useState(shop.phone || '');
  const [shopAddress, setShopAddress] = useState(shop.address || '');
  const [shopTimezone, setShopTimezone] = useState(
    shop.timezone || DEFAULT_SHOP_TIMEZONE
  );
  const [reminderIntervalDays, setReminderIntervalDays] = useState(
    String(shop.reminderIntervalDays ?? 3)
  );
  const [remindersEnabled, setRemindersEnabled] = useState(
    shop.remindersEnabled !== false
  );
  const [shopSaving, setShopSaving] = useState(false);
  const [shopError, setShopError] = useState('');
  const [shopDetails, setShopDetails] = useState([]);
  const [shopSuccess, setShopSuccess] = useState('');

  // Recovery email state
  const [recoveryEmailInput, setRecoveryEmailInput] = useState(
    user.recoveryEmail || ''
  );
  const [recoveryOtp, setRecoveryOtp] = useState('');
  const [recoveryOtpSent, setRecoveryOtpSent] = useState(false);
  const [recoveryCooldown, setRecoveryCooldown] = useState(0);
  const [recoverySending, setRecoverySending] = useState(false);
  const [recoveryVerifying, setRecoveryVerifying] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const [recoverySuccess, setRecoverySuccess] = useState('');

  // Google linking state
  const [pendingGoogle, setPendingGoogle] = useState(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    setShopName(shop.shopName || '');
    setShopPhone(shop.phone || '');
    setShopAddress(shop.address || '');
    setShopTimezone(shop.timezone || DEFAULT_SHOP_TIMEZONE);
    setReminderIntervalDays(String(shop.reminderIntervalDays ?? 3));
    setRemindersEnabled(shop.remindersEnabled !== false);
  }, [
    shop.shopName,
    shop.phone,
    shop.address,
    shop.timezone,
    shop.reminderIntervalDays,
    shop.remindersEnabled,
  ]);

  useEffect(() => {
    setRecoveryEmailInput(user.recoveryEmail || '');
  }, [user.recoveryEmail]);

  useEffect(() => {
    if (recoveryCooldown <= 0) return undefined;
    const timer = setInterval(() => {
      setRecoveryCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [recoveryCooldown]);

  const isShopProfileIncomplete = !shop.phone || !shop.address;

  const handleRequestRecoveryOtp = async (event) => {
    event.preventDefault();
    setRecoveryError('');
    setRecoverySuccess('');

    const cleanEmail = recoveryEmailInput.trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      setRecoveryError('Please enter a valid recovery email address.');
      return;
    }

    setRecoverySending(true);
    try {
      const data = await requestRecoveryEmailOtpApi(cleanEmail);
      updateAuthState(data.user, null);
      setRecoveryOtpSent(true);
      setRecoveryOtp('');
      setRecoveryCooldown(Number(data.cooldownSeconds || 60));
      setRecoverySuccess(
        formatRecoveryOtpMessage(data, { isDev: Boolean(import.meta.env.DEV) })
      );
    } catch (err) {
      if (err.status === 401) {
        logout();
        navigate('/login', { replace: true });
        return;
      }
      setRecoveryError(
        err.message || 'Unable to send recovery OTP. Please try again.'
      );
    } finally {
      setRecoverySending(false);
    }
  };

  const handleVerifyRecoveryOtp = async (event) => {
    event.preventDefault();
    setRecoveryError('');
    setRecoverySuccess('');

    const cleanOtp = recoveryOtp.trim();
    if (!OTP_REGEX.test(cleanOtp)) {
      setRecoveryError('Please enter the 6-digit verification OTP.');
      return;
    }

    setRecoveryVerifying(true);
    try {
      const data = await verifyRecoveryEmailOtpApi(cleanOtp);
      updateAuthState(data.user, null);
      setRecoveryOtp('');
      setRecoveryOtpSent(false);
      setRecoverySuccess(data.message || 'Recovery email verified.');
    } catch (err) {
      if (err.status === 401) {
        logout();
        navigate('/login', { replace: true });
        return;
      }
      setRecoveryError(err.message || 'Invalid or expired OTP.');
    } finally {
      setRecoveryVerifying(false);
    }
  };

  const handleSaveShopProfile = async (event) => {
    event.preventDefault();
    setShopError('');
    setShopDetails([]);
    setShopSuccess('');

    const cleanName = shopName.trim();
    const cleanPhone = shopPhone.trim();
    const cleanAddress = shopAddress.trim();
    const issues = [];

    if (cleanName.length < 2) {
      issues.push('Shop name must be at least 2 characters long.');
    } else if (cleanName.length > 120) {
      issues.push('Shop name cannot exceed 120 characters.');
    }
    if (!INDIAN_MOBILE_REGEX.test(cleanPhone)) {
      issues.push(
        'Shop phone number must be a valid 10-digit Indian mobile number starting with 6-9.'
      );
    }
    if (!cleanAddress) {
      issues.push('Shop address is required.');
    } else if (cleanAddress.length < 5) {
      issues.push('Shop address must be at least 5 characters long.');
    } else if (cleanAddress.length > 300) {
      issues.push('Shop address cannot exceed 300 characters.');
    }

    const parsedInterval = Number(reminderIntervalDays);
    if (
      !Number.isInteger(parsedInterval) ||
      parsedInterval < 1 ||
      parsedInterval > 90
    ) {
      issues.push('Reminder interval must be a whole number between 1 and 90 days.');
    }

    if (issues.length > 0) {
      setShopError('Please correct the highlighted fields below.');
      setShopDetails(issues);
      return;
    }

    setShopSaving(true);
    try {
      const data = await updateMyShopProfile({
        shopName: cleanName,
        shopPhone: cleanPhone,
        address: cleanAddress,
        timezone: shopTimezone,
        reminderIntervalDays: parsedInterval,
        remindersEnabled,
      });
      updateAuthState(null, data.shop);
      setShopSuccess('Shop profile updated successfully.');
    } catch (err) {
      if (err.status === 401) {
        logout();
        navigate('/login', { replace: true });
        return;
      }
      setShopError(
        err.message || 'Unable to update shop profile. Please try again.'
      );
      setShopDetails(Array.isArray(err.details) ? err.details : []);
    } finally {
      setShopSaving(false);
    }
  };

  const handleGoogleCredential = (idToken) => {
    setError('');
    setSuccess('');
    const preview = decodeGoogleTokenPreview(idToken);
    setPendingGoogle({
      idToken,
      emailPreview: preview?.email || 'Verified Google account',
    });
    setCurrentPassword('');
  };

  const handleCancelLink = () => {
    setPendingGoogle(null);
    setCurrentPassword('');
    setError('');
  };

  const handleConfirmLink = async (event) => {
    event.preventDefault();
    if (!pendingGoogle) return;

    setError('');
    setSuccess('');

    if (!currentPassword) {
      setError(
        'Please enter your current Smart Khata password to confirm linking.'
      );
      return;
    }

    setSubmitting(true);
    try {
      const data = await linkGoogleAccountApi({
        idToken: pendingGoogle.idToken,
        currentPassword,
      });
      updateAuthState(data.user, data.shop);
      setPendingGoogle(null);
      setCurrentPassword('');
      setSuccess(
        `Google account (${data.user.googleEmail}) is now linked to ${data.user.email} (${data.shop.shopName}).`
      );
    } catch (err) {
      if (
        err.status === 401 &&
        !/incorrect password/i.test(err.message || '')
      ) {
        logout();
        navigate('/login', { replace: true });
        return;
      }
      setError(
        err.message || 'Unable to link Google account. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AppShell
      title="Account Settings"
      subtitle="Manage your shop profile, identity, and linked sign-in methods"
    >
      <section className="panel-card">
        <div className="panel-header">
          <h2>Shop Profile</h2>
          <span
            className={isShopProfileIncomplete ? 'pill-amber' : 'pill-green'}
          >
            {isShopProfileIncomplete ? 'Incomplete' : 'Complete'}
          </span>
        </div>

        {isShopProfileIncomplete && !shopSuccess && (
          <div className="alert alert-warning" role="status">
            <p>
              Please complete your shop phone number and address below. Updating
              your shop profile preserves your account, Google link, and all
              existing records.
            </p>
          </div>
        )}

        {shopSuccess && (
          <div className="alert alert-success" role="status">
            <p>{shopSuccess}</p>
          </div>
        )}

        {shopError && (
          <div className="alert alert-error" role="alert">
            <p>{shopError}</p>
            {shopDetails.length > 0 && (
              <ul className="alert-list">
                {shopDetails.map((detail) => (
                  <li key={detail}>{detail}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <form
          onSubmit={handleSaveShopProfile}
          className="customer-form"
          noValidate
        >
          <div className="form-grid-3">
            <div className="form-field">
              <label htmlFor="settings-shopName">Shop name *</label>
              <input
                id="settings-shopName"
                type="text"
                maxLength={120}
                value={shopName}
                onChange={(e) => setShopName(e.target.value)}
                disabled={shopSaving}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="settings-shopPhone">Shop phone number *</label>
              <input
                id="settings-shopPhone"
                type="tel"
                inputMode="numeric"
                maxLength={10}
                placeholder="10-digit mobile (6-9...)"
                value={shopPhone}
                onChange={(e) => setShopPhone(e.target.value)}
                disabled={shopSaving}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="settings-shopAddress">Shop address *</label>
              <input
                id="settings-shopAddress"
                type="text"
                maxLength={300}
                placeholder="Street, area, city"
                value={shopAddress}
                onChange={(e) => setShopAddress(e.target.value)}
                disabled={shopSaving}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="shop-timezone">Shop Timezone (IANA)</label>
              <select
                id="shop-timezone"
                value={shopTimezone}
                onChange={(e) => setShopTimezone(e.target.value)}
                disabled={shopSaving}
              >
                {!COMMON_SHOP_TIMEZONES.some(
                  (tz) => tz.value === shopTimezone
                ) && (
                  <option value={shopTimezone}>{shopTimezone}</option>
                )}
                {COMMON_SHOP_TIMEZONES.map((tz) => (
                  <option key={tz.value} value={tz.value}>
                    {tz.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-field">
              <label htmlFor="shop-reminder-interval">
                Reminder Interval (Days)
              </label>
              <input
                id="shop-reminder-interval"
                type="number"
                min={1}
                max={90}
                value={reminderIntervalDays}
                onChange={(e) => setReminderIntervalDays(e.target.value)}
                disabled={shopSaving}
                required
              />
            </div>

            <div className="form-field">
              <label htmlFor="shop-reminders-enabled">
                Automated Payment Reminders
              </label>
              <select
                id="shop-reminders-enabled"
                value={remindersEnabled ? 'enabled' : 'disabled'}
                onChange={(e) =>
                  setRemindersEnabled(e.target.value === 'enabled')
                }
                disabled={shopSaving}
              >
                <option value="enabled">Enabled</option>
                <option value="disabled">Disabled</option>
              </select>
            </div>
          </div>

          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={shopSaving}
            >
              {shopSaving ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  Saving profile...
                </>
              ) : (
                'Save Shop Profile'
              )}
            </button>
          </div>
        </form>
      </section>

      <section className="dashboard-two-col">
        <article className="panel-card">
          <div className="panel-header">
            <h2>Active Smart Khata Account</h2>
            <span className="pill-green">Authenticated</span>
          </div>

          <dl className="detail-list">
            <div className="detail-row">
              <dt>Shop name</dt>
              <dd>{shop.shopName}</dd>
            </div>
            <div className="detail-row">
              <dt>Owner name</dt>
              <dd>{user.name}</dd>
            </div>
            <div className="detail-row">
              <dt>Primary email</dt>
              <dd>{user.email}</dd>
            </div>
            <div className="detail-row">
              <dt>Owner phone</dt>
              <dd className="cell-mono">{user.phone || 'Not provided'}</dd>
            </div>
            <div className="detail-row">
              <dt>Email verified</dt>
              <dd>
                <span
                  className={user.emailVerified ? 'pill-green' : 'pill-neutral'}
                >
                  {user.emailVerified ? 'Verified' : 'Not verified'}
                </span>
              </dd>
            </div>
          </dl>
        </article>

        <article className="panel-card">
          <div className="panel-header">
            <h2>Google Sign-In</h2>
            <span className={user.googleLinked ? 'pill-green' : 'pill-neutral'}>
              {user.googleLinked ? 'Linked' : 'Not linked'}
            </span>
          </div>

          {success && (
            <div className="alert alert-success" role="status">
              <p>{success}</p>
            </div>
          )}

          {error && (
            <div className="alert alert-error" role="alert">
              <p>{error}</p>
            </div>
          )}

          {user.googleLinked ? (
            <div className="action-box">
              <dl className="detail-list full-width-list">
                <div className="detail-row">
                  <dt>Linked Google email</dt>
                  <dd>{user.googleEmail || 'Linked'}</dd>
                </div>
              </dl>
              <p className="action-description">
                You can sign in to <strong>{shop.shopName}</strong> using this
                Google account. Your primary email ({user.email}) and password
                remain unchanged.
              </p>
            </div>
          ) : pendingGoogle ? (
            <form
              onSubmit={handleConfirmLink}
              className="customer-form"
              noValidate
            >
              <div className="link-confirm-box">
                <p className="link-confirm-title">Confirm account linking</p>
                <dl className="detail-list">
                  <div className="detail-row">
                    <dt>Google account</dt>
                    <dd>{pendingGoogle.emailPreview}</dd>
                  </div>
                  <div className="detail-row">
                    <dt>Smart Khata account</dt>
                    <dd>{user.email}</dd>
                  </div>
                  <div className="detail-row">
                    <dt>Shop</dt>
                    <dd>{shop.shopName}</dd>
                  </div>
                </dl>
                <p className="link-confirm-note">
                  Linking does not merge accounts or change your primary email
                  or password. The backend verifies this Google token before
                  saving.
                </p>
              </div>

              <div className="form-field">
                <label htmlFor="link-current-password">
                  Current Smart Khata password *
                </label>
                <div className="password-input-wrap">
                  <input
                    id="link-current-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    placeholder="Re-enter your password to confirm"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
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

              <div className="form-actions">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={submitting}
                >
                  {submitting ? (
                    <>
                      <span className="btn-spinner" aria-hidden="true" />
                      Linking...
                    </>
                  ) : (
                    'Confirm & Link Google Account'
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={handleCancelLink}
                  disabled={submitting}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="action-box">
              <p className="action-description">
                Link your Google account to{' '}
                <strong>
                  {user.email} ({shop.shopName})
                </strong>{' '}
                for faster sign-in. You will confirm the selected Google email
                and re-enter your current Smart Khata password before linking.
              </p>
              <GoogleSignInButton
                text="continue_with"
                onCredential={handleGoogleCredential}
                onError={(msg) => setError(msg)}
              />
            </div>
          )}
        </article>
      </section>

      <section className="panel-card">
        <div className="panel-header">
          <h2>Recovery Email</h2>
          <span
            className={
              user.recoveryEmailVerified
                ? 'pill-green'
                : user.recoveryEmail
                  ? 'pill-amber'
                  : 'pill-neutral'
            }
          >
            {user.recoveryEmailVerified
              ? 'Verified'
              : user.recoveryEmail
                ? 'Unverified'
                : 'Not set'}
          </span>
        </div>

        <p className="action-description">
          Password reset OTPs are sent <strong>only</strong> to a verified
          recovery email. Updating your recovery email preserves your primary
          email ({user.email}) and Google link.
        </p>

        {recoverySuccess && (
          <div className="alert alert-success" role="status">
            <p>{recoverySuccess}</p>
          </div>
        )}

        {recoveryError && (
          <div className="alert alert-error" role="alert">
            <p>{recoveryError}</p>
          </div>
        )}

        <form
          onSubmit={handleRequestRecoveryOtp}
          className="customer-form"
          noValidate
        >
          <div className="form-field">
            <label htmlFor="settings-recovery-email">Recovery email</label>
            <input
              id="settings-recovery-email"
              type="email"
              placeholder="recovery@example.com"
              value={recoveryEmailInput}
              onChange={(e) => setRecoveryEmailInput(e.target.value)}
              disabled={recoverySending || recoveryVerifying}
              required
            />
          </div>

          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={
                recoverySending || recoveryVerifying || recoveryCooldown > 0
              }
            >
              {recoverySending ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  Sending OTP...
                </>
              ) : recoveryCooldown > 0 ? (
                `Resend OTP in ${recoveryCooldown}s`
              ) : (
                'Send Verification OTP'
              )}
            </button>
          </div>
        </form>

        {(recoveryOtpSent ||
          (user.recoveryEmail && !user.recoveryEmailVerified)) && (
          <form
            onSubmit={handleVerifyRecoveryOtp}
            className="customer-form recovery-verify-form"
            noValidate
          >
            <div className="form-field">
              <label htmlFor="settings-recovery-otp">
                Enter 6-digit verification OTP
              </label>
              <input
                id="settings-recovery-otp"
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder="6-digit OTP"
                value={recoveryOtp}
                onChange={(e) =>
                  setRecoveryOtp(e.target.value.replace(/\D/g, ''))
                }
                disabled={recoveryVerifying}
                required
              />
            </div>

            <div className="form-actions">
              <button
                type="submit"
                className="btn btn-outline"
                disabled={recoveryVerifying}
              >
                {recoveryVerifying ? (
                  <>
                    <span className="btn-spinner-dark" aria-hidden="true" />
                    Verifying...
                  </>
                ) : (
                  'Verify Recovery Email'
                )}
              </button>
            </div>
          </form>
        )}
      </section>
    </AppShell>
  );
}
