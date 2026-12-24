import { Router } from 'express';
import {
  register,
  login,
  logout,
  getCsrfToken,
  getMe,
  googleLogin,
  googleRegister,
  linkGoogleAccount,
} from '../controllers/authController.js';
import {
  requestRecoveryEmailOtp,
  verifyRecoveryEmailOtp,
  forgotPassword,
  verifyForgotPasswordOtp,
  resetPassword,
} from '../controllers/recoveryController.js';
import { requireAuth } from '../middleware/authMiddleware.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';

const router = Router();

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_LIMIT_MAX || 30),
  message: 'Too many login attempts. Please try again later.',
});

const registerLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.REGISTER_RATE_LIMIT_MAX || 25),
  message: 'Too many registration attempts. Please try again later.',
});

const googleAuthLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.GOOGLE_AUTH_RATE_LIMIT_MAX || 20),
  message: 'Too many Google authentication attempts. Please try again later.',
});

const recoveryRequestLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RECOVERY_OTP_RATE_LIMIT_MAX || 10),
  message: 'Too many OTP requests. Please try again later.',
});

const recoveryVerifyLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RECOVERY_VERIFY_RATE_LIMIT_MAX || 20),
  message: 'Too many OTP verification attempts. Please try again later.',
});

const forgotPasswordLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.FORGOT_PASSWORD_RATE_LIMIT_MAX || 10),
  message: 'Too many password reset requests. Please try again later.',
});

const verifyResetLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RESET_VERIFY_RATE_LIMIT_MAX || 15),
  message: 'Too many verification attempts. Please try again later.',
});

router.post('/register', registerLimiter, register);
router.post('/login', loginLimiter, login);
router.post('/logout', logout);
router.get('/csrf', getCsrfToken);
router.post('/google', googleAuthLimiter, googleLogin);
router.post('/google/register', googleAuthLimiter, googleRegister);
router.post('/google/link', requireAuth, googleAuthLimiter, linkGoogleAccount);
router.post(
  '/recovery-email/request-otp',
  requireAuth,
  recoveryRequestLimiter,
  requestRecoveryEmailOtp
);
router.post(
  '/recovery-email/verify',
  requireAuth,
  recoveryVerifyLimiter,
  verifyRecoveryEmailOtp
);
router.post('/forgot-password', forgotPasswordLimiter, forgotPassword);
router.post(
  '/forgot-password/verify-otp',
  verifyResetLimiter,
  verifyForgotPasswordOtp
);
router.post('/reset-password', verifyResetLimiter, resetPassword);
router.get('/me', requireAuth, getMe);

export default router;
