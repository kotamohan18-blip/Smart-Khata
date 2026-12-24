import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';
import {
  recordPayment,
  getPayments,
  getPaymentById,
} from '../controllers/paymentController.js';
import {
  createPaymentReversal,
  getPaymentReversals,
} from '../controllers/paymentReversalController.js';

const router = Router();

const paymentWriteLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.PAYMENT_WRITE_RATE_LIMIT_MAX || 120),
  keyGenerator: (req) => String(req.shopId || req.ip || 'unknown'),
  message: 'Too many payment requests. Please try again later.',
});

// Every payment route requires a valid authenticated shopkeeper JWT.
// Historical payment and reversal records are append-only (no PUT/PATCH/DELETE endpoints).
router.use(requireAuth);

router.post('/', paymentWriteLimiter, recordPayment);
router.get('/', getPayments);
router.post('/:paymentId/reversals', paymentWriteLimiter, createPaymentReversal);
router.get('/:paymentId/reversals', getPaymentReversals);
router.get('/:id', getPaymentById);

export default router;
