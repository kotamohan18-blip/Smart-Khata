import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import {
  createCustomer,
  getCustomers,
  getCustomerById,
  getCustomerSummaries,
  getCustomerLedger,
} from '../controllers/customerController.js';

const router = Router();

// All customer routes require a valid shopkeeper JWT.
// req.shopId is derived from the verified authenticated shopkeeper's shop.
router.use(requireAuth);

router.post('/', createCustomer);
router.get('/', getCustomers);
router.get('/summaries', getCustomerSummaries);
router.get('/:id/ledger', getCustomerLedger);
router.get('/:id', getCustomerById);

export default router;
