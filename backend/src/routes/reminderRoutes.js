import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import {
  getShopReminders,
  runShopReminders,
} from '../controllers/reminderController.js';

const router = Router();

router.use(requireAuth);

router.get('/', getShopReminders);
router.post('/run', runShopReminders);

export default router;
