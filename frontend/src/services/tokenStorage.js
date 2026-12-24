/**
 * In-memory CSRF token holder for cookie-authenticated sessions.
 * Authentication JWTs are stored exclusively in HttpOnly cookies managed by the
 * backend and are never persisted in sessionStorage or localStorage.
 */

let inMemoryCsrfToken = null;

export const getCsrfToken = () => inMemoryCsrfToken;

export const setCsrfToken = (token) => {
  inMemoryCsrfToken = typeof token === 'string' && token ? token : null;
};

export const clearCsrfToken = () => {
  inMemoryCsrfToken = null;
};
