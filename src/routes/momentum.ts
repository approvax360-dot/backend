import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getMyMomentumSummary,
  getMomentumActivity,
  getMomentumDiagnostic,
  getMomentumHealth,
  getOrganizationMomentumConfig,
  getOrganizationMomentumConfigHistory,
  reconcileMomentumAwards,
  resetOrganizationMomentumConfig,
  updateOrganizationMomentumConfig,
} from '../controllers/momentumController';

const router = Router();

// Public health check (no auth required)
router.get('/health', getMomentumHealth);

// Protected routes (require authentication)
router.use(authenticate);

router.get('/me', getMyMomentumSummary);
router.get('/activity', getMomentumActivity);
router.get('/diagnostic', getMomentumDiagnostic);

// Configuration (read: any org member; write: admin)
router.get('/config', getOrganizationMomentumConfig);
router.put('/config', updateOrganizationMomentumConfig);
router.post('/config/reset', resetOrganizationMomentumConfig);
router.get('/config/history', getOrganizationMomentumConfigHistory);

// Recoverable award claims (admin)
router.post('/awards/reconcile', reconcileMomentumAwards);

export default router;
