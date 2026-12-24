import { Router } from 'express';
import { requireAuth } from '../middleware/authMiddleware.js';
import { getMyShopDashboard, updateMyShop } from '../controllers/shopController.js';

const router = Router();

router.use(requireAuth);

router.get('/me/dashboard', getMyShopDashboard);
router.patch('/me', updateMyShop);

export default router;
