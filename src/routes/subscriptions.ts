import express from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import { upgradePlan, getAvailablePlans } from '../controllers/subscriptionController';

const router = express.Router();

router.use(authenticate);

// Get available plans for current organization
router.get('/plans', getAvailablePlans);

// Upgrade plan (admin only)
router.post('/upgrade', requireRole(['admin']), upgradePlan);

export default router;

