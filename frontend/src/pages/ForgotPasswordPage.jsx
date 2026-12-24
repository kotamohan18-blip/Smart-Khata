import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { BrandLogo } from '../components/BrandLogo.jsx';
import { BackendStatusBadge } from '../components/BackendStatusBadge.jsx';
import {
  forgotPasswordApi,
  resetPasswordApi,
  verifyForgotPasswordOtpApi,
} from '../services/api.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_REGEX = /^\d{6}$/;

const utf8ByteLength = (text) => new TextEncoder().encode(text).length;

export function ForgotPasswordPage() {
  const navigate = useNavigate();

  const [step, setStep] = useState('email'); // email | otp | password | done
  const [email, setEmail] = useState('');
  const [maskedRecoveryEmail, setMaskedRecoveryEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);

  const [cooldown, setCooldown] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState('');
  const [errorDetails, setErrorDetails] = useState([]);
  const [infoMessage, setInfoMessage] = useState('');

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = setInterval(() => {
      setCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  useEffect(() => {
    if (step !== 'done') return undefined;
    const timer = setTimeout(() => {
      navigate('/login', { replace: true });
    }, 3000);
    return () => clearTimeout(timer);
  }, [step, navigate]);

  const handleRequestOtp = async (event) => {
    event.preventDefault();
    setError('');
    setErrorDetails([]);
    setInfoMessage('');

    const cleanEmail = email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) {
      setError('Please enter a valid registered email address.');
      return;
    }

    setSubmitting(true);
    try {
      const data = await forgotPasswordApi(cleanEmail);
      setEmail(cleanEmail);
      setMaskedRecoveryEmail(
        typeof data.maskedRecoveryEmail === 'string' &&
          data.maskedRecoveryEmail.trim()
          ? data.maskedRecoveryEmail.trim()
          : ''
      );
      setInfoMessage(data.message);
      setCooldown(Number(data.cooldownSeconds || 60));
      setOtp('');
      setStep('otp');
    } catch (err) {
      setError(
        err.message || 'Unable to process your request. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (cooldown > 0 || resending) return;
    setError('');
    setErrorDetails([]);
    setResending(true);

    try {
      const data = await forgotPasswordApi(email);
      setMaskedRecoveryEmail(
        typeof data.maskedRecoveryEmail === 'string' &&
          data.maskedRecoveryEmail.trim()
          ? data.maskedRecoveryEmail.trim()
          : ''
      );
      setInfoMessage(data.message);
      setCooldown(Number(data.cooldownSeconds || 60));
      setOtp('');
    } catch (err) {
      setError(err.message || 'Unable to resend OTP. Please try again.');
    } finally {
      setResending(false);
    }
  };

  const handleVerifyOtp = async (event) => {
    event.preventDefault();
    setError('');
    setErrorDetails([]);

    const cleanOtp = otp.trim();
    if (!OTP_REGEX.test(cleanOtp)) {
      setError('Please enter the 6-digit OTP sent to your verified recovery email.');
      return;
    }

    setSubmitting(true);
    try {
      const data = await verifyForgotPasswordOtpApi({
        email,
        otp: cleanOtp,
      });
      setResetToken(data.resetToken);
      setInfoMessage(data.message || 'OTP verified. Enter your new password.');
      setStep('password');
    } catch (err) {
      const remaining =
        err.status === 400 && err.message ? err.message : err.message;
      setError(remaining || 'Invalid or expired OTP.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetPassword = async (event) => {
    event.preventDefault();
    setError('');
    setErrorDetails([]);

    const issues = [];
    if (newPassword.length < 8) {
      issues.push('New password must be at least 8 characters long.');
    } else if (utf8ByteLength(newPassword) > 72) {
      issues.push('New password cannot exceed 72 bytes for bcrypt.');
    }
    if (newPassword !== confirmPassword) {
      issues.push('Passwords do not match.');
    }

    if (issues.length > 0) {
      setError('Please correct the highlighted fields below.');
      setErrorDetails(issues);
      return;
    }

    setSubmitting(true);
    try {
      const data = await resetPasswordApi({
        resetToken,
        newPassword,
      });
      setResetToken('');
      setNewPassword('');
      setConfirmPassword('');
      setInfoMessage(
        data.message ||
          'Password reset successfully. Redirecting you to Sign in...'
      );
      setStep('done');
    } catch (err) {
      setError(
        err.message || 'Unable to reset password. Please start again.'
      );
      setErrorDetails(Array.isArray(err.details) ? err.details : []);
    } finally {
      setSubmitting(false);
    }
  };

  const stepNumber =
    step === 'email' ? 1 : step === 'otp' ? 2 : step === 'password' ? 3 : 3;

  return (
    <div className="auth-shell">
      <aside className="auth-brand-panel">
        <div className="auth-brand-top">
          <BrandLogo inverted />
          <p className="auth-tagline">Digital Credit Management System</p>
        </div>

        <div className="auth-brand-copy">
          <h1>Recover your account securely.</h1>
          <p>
            Password reset codes are sent only to your verified recovery email.
            Resetting your password automatically signs out all older sessions.
          </p>
          <ul className="auth-points">
            <li>5-minute expiring 6-digit OTP</li>
            <li>5-attempt lockout protection</li>
            <li>Automatic revocation of previous JWTs</li>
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
            {step !== 'done' && (
              <p className="step-indicator">Step {stepNumber} of 3</p>
            )}
            <h2>
              {step === 'email' && 'Forgot your password?'}
              {step === 'otp' && 'Enter verification OTP'}
              {step === 'password' && 'Set a new password'}
              {step === 'done' && 'Password reset complete'}
            </h2>
            <p>
              {step === 'email' &&
                'Enter your Smart Khata login email. Any password reset OTP is sent to the verified recovery email associated with that account.'}
              {step === 'otp' &&
                (maskedRecoveryEmail
                  ? `Enter the 6-digit OTP sent to ${maskedRecoveryEmail}.`
                  : 'Enter the 6-digit OTP sent to the verified recovery email associated with this Smart Khata login account.')}
              {step === 'password' &&
                'Choose a strong new password (8–72 bytes).'}
              {step === 'done' &&
                'You can now sign in with your new password.'}
            </p>
          </div>

          {infoMessage && step !== 'email' && (
            <div
              className={`alert ${
                step === 'done' ? 'alert-success' : 'alert-warning'
              }`}
              role="status"
            >
              <p>{infoMessage}</p>
            </div>
          )}

          {error && (
            <div className="alert alert-error" role="alert">
              <p>{error}</p>
              {errorDetails.length > 0 && (
                <ul className="alert-list">
                  {errorDetails.map((detail) => (
                    <li key={detail}>{detail}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {step === 'email' && (
            <form onSubmit={handleRequestOtp} className="auth-form" noValidate>
              <div className="form-field">
                <label htmlFor="forgot-email">Smart Khata Login Email</label>
                <input
                  id="forgot-email"
                  type="email"
                  autoComplete="email"
                  placeholder="owner@yourshop.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={submitting}
                  required
                />
                <span className="field-hint">
                  Enter the email you use to log in to Smart Khata, not your
                  alternate recovery email. The OTP will be sent to the verified
                  recovery email associated with that account.
                </span>
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-full"
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <span className="btn-spinner" aria-hidden="true" />
                    Sending OTP...
                  </>
                ) : (
                  'Send Reset OTP'
                )}
              </button>

              <p className="recovery-note">
                Google-only accounts without a Smart Khata password cannot use
                password reset — please{' '}
                <Link to="/login">sign in using Google</Link>.
              </p>
            </form>
          )}

          {step === 'otp' && (
            <form onSubmit={handleVerifyOtp} className="auth-form" noValidate>
              <p className="recovery-note">
                Account login email: <strong>{email}</strong>
                {maskedRecoveryEmail && (
                  <>
                    {' '}
                    · Recovery destination:{' '}
                    <strong>{maskedRecoveryEmail}</strong>
                  </>
                )}
                . Google-only accounts without a password and accounts without a
                verified recovery email will not receive a reset OTP.
              </p>

              <div className="form-field">
                <label htmlFor="forgot-otp">6-digit OTP</label>
                <input
                  id="forgot-otp"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="Enter 6-digit code"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                  disabled={submitting}
                  required
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-full"
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <span className="btn-spinner" aria-hidden="true" />
                    Verifying OTP...
                  </>
                ) : (
                  'Verify OTP'
                )}
              </button>

              <div className="form-actions-between">
                <button
                  type="button"
                  className="link-button"
                  onClick={handleResendOtp}
                  disabled={cooldown > 0 || resending}
                >
                  {resending
                    ? 'Resending...'
                    : cooldown > 0
                      ? `Resend OTP in ${cooldown}s`
                      : 'Resend OTP'}
                </button>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setStep('email');
                    setMaskedRecoveryEmail('');
                    setError('');
                    setOtp('');
                  }}
                >
                  Change email
                </button>
              </div>
            </form>
          )}

          {step === 'password' && (
            <form
              onSubmit={handleResetPassword}
              className="auth-form"
              noValidate
            >
              <div className="form-field">
                <label htmlFor="reset-new-password">New password *</label>
                <div className="password-input-wrap">
                  <input
                    id="reset-new-password"
                    type={showNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder="Minimum 8 characters"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    disabled={submitting}
                    required
                  />
                  <button
                    type="button"
                    className="password-toggle"
                    onClick={() => setShowNewPassword((prev) => !prev)}
                    aria-label={
                      showNewPassword ? 'Hide password' : 'Show password'
                    }
                  >
                    {showNewPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>

              <div className="form-field">
                <label htmlFor="reset-confirm-password">
                  Confirm new password *
                </label>
                <input
                  id="reset-confirm-password"
                  type={showNewPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="Re-enter your new password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={submitting}
                  required
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary btn-full"
                disabled={submitting}
              >
                {submitting ? (
                  <>
                    <span className="btn-spinner" aria-hidden="true" />
                    Resetting password...
                  </>
                ) : (
                  'Reset Password'
                )}
              </button>
            </form>
          )}

          {step === 'done' && (
            <Link to="/login" className="btn btn-primary btn-full">
              Go to Sign in
            </Link>
          )}

          {step !== 'done' && (
            <p className="auth-switch">
              Remembered your password? <Link to="/login">Back to Sign in</Link>
            </p>
          )}
        </div>
      </main>
    </div>
  );
}
