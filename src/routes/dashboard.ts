import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import { getDashboardStats, getAdminDashboardStats } from '../controllers/dashboardController';

const router = Router();

// All routes require authentication
router.use(authenticate);

router.get('/', getDashboardStats);
router.get('/admin', requireRole(['admin']), getAdminDashboardStats);

export default router;
