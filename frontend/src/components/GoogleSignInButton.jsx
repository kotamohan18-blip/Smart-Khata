import { useEffect, useRef, useState } from 'react';

const GOOGLE_CLIENT_ID = (
  import.meta.env.VITE_GOOGLE_CLIENT_ID || ''
).trim();

/**
 * Decodes the JWT payload purely for displaying a preview of the chosen Google
 * email BEFORE the user confirms account linking.
 *
 * SECURITY: This payload is UNVERIFIED client-side and must NEVER be trusted
 * for authentication or authorization. The backend verifies the full Google ID
 * token signature, issuer, audience, expiry, and email_verified claim.
 */
export const decodeGoogleTokenPreview = (idToken) => {
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(
      base64.length + ((4 - (base64.length % 4)) % 4),
      '='
    );
    const json = atob(padded);
    const payload = JSON.parse(json);
    return {
      email: typeof payload.email === 'string' ? payload.email : null,
    };
  } catch {
    return null;
  }
};

export function GoogleSignInButton({
  onCredential,
  onError,
  text = 'signin_with',
  disabled = false,
}) {
  const buttonContainerRef = useRef(null);
  const onCredentialRef = useRef(onCredential);
  const onErrorRef = useRef(onError);
  const [sdkState, setSdkState] = useState(
    GOOGLE_CLIENT_ID ? 'loading' : 'unconfigured'
  );

  onCredentialRef.current = onCredential;
  onErrorRef.current = onError;

  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) {
      setSdkState('unconfigured');
      return;
    }

    let cancelled = false;
    let pollTimer = null;
    let attempts = 0;

    const renderButton = () => {
      if (cancelled || !buttonContainerRef.current) return false;
      const gsi = window.google?.accounts?.id;
      if (!gsi) return false;

      try {
        gsi.initialize({
          client_id: GOOGLE_CLIENT_ID,
          callback: (response) => {
            if (response && response.credential) {
              onCredentialRef.current?.(response.credential);
            } else {
              onErrorRef.current?.(
                'Google did not return a valid credential. Please try again.'
              );
            }
          },
        });

        buttonContainerRef.current.innerHTML = '';
        gsi.renderButton(buttonContainerRef.current, {
          theme: 'outline',
          size: 'large',
          text,
          width: Math.min(340, buttonContainerRef.current.offsetWidth || 320),
        });
        setSdkState('ready');
        return true;
      } catch {
        setSdkState('error');
        return true;
      }
    };

    if (!renderButton()) {
      pollTimer = setInterval(() => {
        attempts += 1;
        if (renderButton() || attempts >= 25) {
          clearInterval(pollTimer);
          if (!cancelled && !window.google?.accounts?.id) {
            setSdkState('error');
          }
        }
      }, 200);
    }

    return () => {
      cancelled = true;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [text]);

  if (sdkState === 'unconfigured') {
    return (
      <div className="google-notice" role="note">
        Google Sign-In is not configured yet. Add{' '}
        <code>VITE_GOOGLE_CLIENT_ID</code> to <code>frontend/.env</code> and{' '}
        <code>GOOGLE_CLIENT_ID</code> to <code>backend/.env</code> to enable it.
      </div>
    );
  }

  if (sdkState === 'error') {
    return (
      <div className="google-notice" role="note">
        Unable to load Google Identity Services right now. Check your internet
        connection or sign in with email and password.
      </div>
    );
  }

  return (
    <div
      className={`google-btn-wrap ${disabled ? 'google-btn-disabled' : ''}`}
      aria-busy={sdkState === 'loading'}
    >
      <div ref={buttonContainerRef} className="google-btn-container" />
      {sdkState === 'loading' && (
        <span className="google-loading-text">Loading Google Sign-In...</span>
      )}
    </div>
  );
}
