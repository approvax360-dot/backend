import express from 'express';
import { authenticate, requireSuperAdmin } from '../middleware/auth';
import {
  getAllPlans,
  getPlanById,
  createPlan,
  updatePlan,
  deletePlan,
} from '../controllers/subscriptionPlanController';

const router = express.Router();

// All routes require super admin access
router.use(authenticate);
router.use(requireSuperAdmin);

router.get('/', getAllPlans);
router.get('/:id', getPlanById);
router.post('/', createPlan);
router.put('/:id', updatePlan);
router.delete('/:id', deletePlan);

export default router;

