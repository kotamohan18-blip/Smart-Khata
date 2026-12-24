import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';
import {
  createDebt,
  getDebts,
  getDebtById,
} from '../controllers/debtController.js';
import {
  getDebtPayments,
  getDebtBalance,
} from '../controllers/paymentController.js';
import {
  requestConfirmation,
  resendOtp,
  confirmDebt,
  getDebtReceipt,
} from '../controllers/confirmationController.js';
import {
  submitCustomerDispute,
  getDebtDisputes,
  resolveDebtDispute,
  cancelDebt,
} from '../controllers/disputeController.js';
import { getDebtReminders } from '../controllers/reminderController.js';
import { getDebtRepaymentAdvisory } from '../controllers/repaymentAdvisoryController.js';

const router = Router();

const publicTxRateKey = (req) => {
  const txId =
    req.body && typeof req.body.transactionId === 'string'
      ? req.body.transactionId.trim()
      : 'unknown';
  return `${req.ip || 'unknown'}:${txId}`;
};

const confirmRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.OTP_CONFIRM_RATE_LIMIT_MAX || 10),
  keyGenerator: publicTxRateKey,
  message: 'Too many confirmation attempts. Please try again later.',
});

const resendRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.OTP_RESEND_RATE_LIMIT_MAX || 5),
  keyGenerator: publicTxRateKey,
  message: 'Too many OTP resend requests. Please try again later.',
});

const disputeRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.DISPUTE_RATE_LIMIT_MAX || 10),
  keyGenerator: publicTxRateKey,
  message: 'Too many dispute attempts. Please try again later.',
});

// Public customer-facing routes (protected by rate limiting, phone check, and OTP)
router.post('/confirm', confirmRateLimiter, confirmDebt);
router.post('/resend-otp', resendRateLimiter, resendOtp);
router.post('/dispute', disputeRateLimiter, submitCustomerDispute);

// Every route below requires a valid authenticated shopkeeper JWT
router.use(requireAuth);

router.post('/', createDebt);
router.get('/', getDebts);
router.post('/:id/request-confirmation', requestConfirmation);
router.get('/:id/disputes', getDebtDisputes);
router.get('/:id/reminders', getDebtReminders);
router.post('/:id/resolve-dispute', resolveDebtDispute);
router.post('/:id/cancel', cancelDebt);
router.get('/:id/receipt', getDebtReceipt);
router.get('/:debtId/payments', getDebtPayments);
router.get('/:debtId/balance', getDebtBalance);
router.get('/:debtId/repayment-advisory', getDebtRepaymentAdvisory);
router.get('/:id', getDebtById);

export default router;
