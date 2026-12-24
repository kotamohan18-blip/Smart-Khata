export const extractAuthSession = (res, data = null) => {
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
  const cookiePairs = [];
  let authToken = null;
  let csrfToken = data?.csrfToken || null;

  for (const raw of setCookies) {
    const firstPart = raw.split(';')[0];
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    cookiePairs.push(`${name}=${val}`);
    if (name === 'smart_khata_auth') {
      authToken = decodeURIComponent(val);
    }
    if (name === 'smart_khata_csrf' && !csrfToken) {
      csrfToken = decodeURIComponent(val);
    }
  }

  return {
    cookieHeader: cookiePairs.join('; '),
    csrfToken,
    authToken,
    headers: {
      ...(cookiePairs.length ? { Cookie: cookiePairs.join('; ') } : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
  };
};

export const buildCookieAuthHeaders = (
  authToken,
  csrfToken = 'test-csrf-token-0000000000000000'
) => ({
  Cookie: `smart_khata_auth=${encodeURIComponent(authToken)}; smart_khata_csrf=${encodeURIComponent(csrfToken)}`,
  'X-CSRF-Token': csrfToken,
});
