import {
  clearCsrfToken,
  getCsrfToken,
  setCsrfToken,
} from './tokenStorage.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const API_BASE_URL = (
  import.meta.env.VITE_API_URL || 'http://localhost:5000'
).replace(/\/+$/, '');

export class ApiError extends Error {
  constructor(
    message,
    {
      status = 0,
      details = [],
      code = null,
      attemptsRemaining = null,
      retryAfterSeconds = null,
    } = {}
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
    this.code = code;
    this.attemptsRemaining = attemptsRemaining;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const apiRequest = async (
  path,
  { method = 'GET', body, auth = false, headers: extraHeaders = {} } = {}
) => {
  const headers = { ...extraHeaders };

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (auth && STATE_CHANGING_METHODS.has(method.toUpperCase())) {
    const csrfToken = getCsrfToken();
    if (csrfToken) {
      headers['X-CSRF-Token'] = csrfToken;
    }
  }

  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      credentials: 'include',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(
      'Unable to reach the server. Please make sure the backend is running.',
      { status: 0 }
    );
  }

  let data = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const message =
      (data && data.error) || `Request failed with status ${response.status}`;
    const details =
      data && Array.isArray(data.details) ? data.details : [];
    const code = data && typeof data.code === 'string' ? data.code : null;
    const attemptsRemaining =
      data && typeof data.attemptsRemaining === 'number'
        ? data.attemptsRemaining
        : null;
    const retryAfterSeconds =
      data && typeof data.retryAfterSeconds === 'number'
        ? data.retryAfterSeconds
        : null;
    throw new ApiError(message, {
      status: response.status,
      details,
      code,
      attemptsRemaining,
      retryAfterSeconds,
    });
  }

  if (data && typeof data.csrfToken === 'string') {
    setCsrfToken(data.csrfToken);
  }

  return data;
};

// Preserved backend health check endpoint
export const checkBackendHealth = async () => {
  return apiRequest('/api/health');
};

// Authentication endpoints
export const registerShopkeeper = async (payload) => {
  return apiRequest('/api/auth/register', {
    method: 'POST',
    body: payload,
  });
};

export const loginShopkeeper = async (payload) => {
  return apiRequest('/api/auth/login', {
    method: 'POST',
    body: payload,
  });
};

export const logoutShopkeeper = async () => {
  try {
    return await apiRequest('/api/auth/logout', {
      method: 'POST',
      auth: true,
    });
  } finally {
    clearCsrfToken();
  }
};

export const fetchCurrentUser = async () => {
  return apiRequest('/api/auth/me', {
    method: 'GET',
    auth: true,
  });
};

export const loginWithGoogleToken = async (idToken) => {
  return apiRequest('/api/auth/google', {
    method: 'POST',
    body: { idToken },
  });
};

export const registerWithGoogleToken = async ({
  idToken,
  shopName,
  shopPhone,
  address,
}) => {
  return apiRequest('/api/auth/google/register', {
    method: 'POST',
    body: { idToken, shopName, shopPhone, address },
  });
};

export const updateMyShopProfile = async ({
  shopName,
  shopPhone,
  address,
  timezone,
  reminderIntervalDays,
  remindersEnabled,
}) => {
  const body = { shopName, shopPhone, address };
  if (timezone !== undefined) {
    body.timezone = timezone;
  }
  if (reminderIntervalDays !== undefined) {
    body.reminderIntervalDays = reminderIntervalDays;
  }
  if (remindersEnabled !== undefined) {
    body.remindersEnabled = remindersEnabled;
  }
  return apiRequest('/api/shops/me', {
    method: 'PATCH',
    body,
    auth: true,
  });
};

// Recovery email & Forgot password endpoints
export const requestRecoveryEmailOtpApi = async (recoveryEmail) => {
  return apiRequest('/api/auth/recovery-email/request-otp', {
    method: 'POST',
    body: { recoveryEmail },
    auth: true,
  });
};

export const verifyRecoveryEmailOtpApi = async (otp) => {
  return apiRequest('/api/auth/recovery-email/verify', {
    method: 'POST',
    body: { otp },
    auth: true,
  });
};

export const forgotPasswordApi = async (email) => {
  return apiRequest('/api/auth/forgot-password', {
    method: 'POST',
    body: { email },
  });
};

export const verifyForgotPasswordOtpApi = async ({ email, otp }) => {
  return apiRequest('/api/auth/forgot-password/verify-otp', {
    method: 'POST',
    body: { email, otp },
  });
};

export const resetPasswordApi = async ({ resetToken, newPassword }) => {
  return apiRequest('/api/auth/reset-password', {
    method: 'POST',
    body: { resetToken, newPassword },
  });
};

export const linkGoogleAccountApi = async ({ idToken, currentPassword }) => {
  return apiRequest('/api/auth/google/link', {
    method: 'POST',
    body: { idToken, currentPassword },
    auth: true,
  });
};

// Customer endpoints (all require JWT Bearer token)
export const fetchCustomers = async () => {
  return apiRequest('/api/customers', {
    method: 'GET',
    auth: true,
  });
};

export const fetchCustomerById = async (id) => {
  return apiRequest(`/api/customers/${encodeURIComponent(id)}`, {
    method: 'GET',
    auth: true,
  });
};

export const createCustomer = async (payload) => {
  return apiRequest('/api/customers', {
    method: 'POST',
    body: payload,
    auth: true,
  });
};

// Debt endpoints (all require JWT Bearer token)
export const fetchDebts = async () => {
  return apiRequest('/api/debts', {
    method: 'GET',
    auth: true,
  });
};

export const fetchDebtById = async (id) => {
  return apiRequest(`/api/debts/${encodeURIComponent(id)}`, {
    method: 'GET',
    auth: true,
  });
};

export const createDebt = async (payload) => {
  return apiRequest('/api/debts', {
    method: 'POST',
    body: payload,
    auth: true,
  });
};

export const requestDebtConfirmation = async (id) => {
  return apiRequest(`/api/debts/${encodeURIComponent(id)}/request-confirmation`, {
    method: 'POST',
    auth: true,
  });
};

export const fetchDebtReceipt = async (id) => {
  return apiRequest(`/api/debts/${encodeURIComponent(id)}/receipt`, {
    method: 'GET',
    auth: true,
  });
};

// Public customer-facing debt confirmation endpoints (no shopkeeper JWT)
export const confirmCustomerDebt = async ({ transactionId, phone, otp }) => {
  return apiRequest('/api/debts/confirm', {
    method: 'POST',
    body: { transactionId, phone, otp },
  });
};

export const resendCustomerDebtOtp = async ({ transactionId, phone }) => {
  return apiRequest('/api/debts/resend-otp', {
    method: 'POST',
    body: { transactionId, phone },
  });
};

export const submitCustomerDispute = async ({
  transactionId,
  phone,
  reason,
  details,
}) => {
  const body = { transactionId, phone, reason };
  if (details !== undefined && details !== '') {
    body.details = details;
  }
  return apiRequest('/api/debts/dispute', {
    method: 'POST',
    body,
  });
};

export const fetchDebtDisputes = async (debtId) => {
  return apiRequest(`/api/debts/${encodeURIComponent(debtId)}/disputes`, {
    method: 'GET',
    auth: true,
  });
};

export const resolveDebtDispute = async (debtId, { resolution, reason }) => {
  return apiRequest(
    `/api/debts/${encodeURIComponent(debtId)}/resolve-dispute`,
    {
      method: 'POST',
      body: { resolution, reason },
      auth: true,
    }
  );
};

export const cancelDebt = async (debtId, { reason }) => {
  return apiRequest(`/api/debts/${encodeURIComponent(debtId)}/cancel`, {
    method: 'POST',
    body: { reason },
    auth: true,
  });
};

export const fetchDebtReminders = async (debtId) => {
  return apiRequest(`/api/debts/${encodeURIComponent(debtId)}/reminders`, {
    method: 'GET',
    auth: true,
  });
};

export const runShopRemindersApi = async () => {
  return apiRequest('/api/reminders/run', {
    method: 'POST',
    auth: true,
  });
};

// Payment & Balance endpoints (all require JWT Bearer token)
export const fetchPayments = async () => {
  return apiRequest('/api/payments', {
    method: 'GET',
    auth: true,
  });
};

export const fetchPaymentById = async (id) => {
  return apiRequest(`/api/payments/${encodeURIComponent(id)}`, {
    method: 'GET',
    auth: true,
  });
};

export const recordPayment = async (payload, idempotencyKey) => {
  const headers = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  return apiRequest('/api/payments', {
    method: 'POST',
    body: payload,
    auth: true,
    headers,
  });
};

export const fetchDebtPayments = async (debtId) => {
  return apiRequest(`/api/debts/${encodeURIComponent(debtId)}/payments`, {
    method: 'GET',
    auth: true,
  });
};

export const fetchDebtBalance = async (debtId) => {
  return apiRequest(`/api/debts/${encodeURIComponent(debtId)}/balance`, {
    method: 'GET',
    auth: true,
  });
};

export const fetchPaymentReversals = async (paymentId) => {
  return apiRequest(
    `/api/payments/${encodeURIComponent(paymentId)}/reversals`,
    {
      method: 'GET',
      auth: true,
    }
  );
};

export const createPaymentReversal = async (
  paymentId,
  payload,
  idempotencyKey
) => {
  const headers = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  return apiRequest(
    `/api/payments/${encodeURIComponent(paymentId)}/reversals`,
    {
      method: 'POST',
      body: payload,
      auth: true,
      headers,
    }
  );
};

export const fetchShopDashboard = async () => {
  return apiRequest('/api/shops/me/dashboard', {
    method: 'GET',
    auth: true,
  });
};

export const fetchCustomerSummaries = async () => {
  return apiRequest('/api/customers/summaries', {
    method: 'GET',
    auth: true,
  });
};

export const fetchCustomerLedger = async (id) => {
  return apiRequest(`/api/customers/${encodeURIComponent(id)}/ledger`, {
    method: 'GET',
    auth: true,
  });
};
