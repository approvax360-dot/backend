import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { getMyMomentumSummary, getMomentumDiagnostic, getMomentumHealth } from '../controllers/momentumController';

const router = Router();

// Public health check (no auth required)
router.get('/health', getMomentumHealth);

// Protected routes (require authentication)
router.use(authenticate);

router.get('/me', getMyMomentumSummary);
router.get('/diagnostic', getMomentumDiagnostic);

export default router;
