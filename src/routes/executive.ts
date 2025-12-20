import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireExecutiveView } from '../middleware/executiveAuth';
import {
  getSlaSummary,
  getOpenBeyondSla,
  getOverdue,
  getPendingApprovals,
  getPendingDocs,
  getPendingWithWhom,
  getDepartmentHealth,
} from '../controllers/executiveController';

const router = Router();

// All routes require authentication and executive view access
router.use(authenticate);
router.use(requireExecutiveView);

router.get('/sla-summary', getSlaSummary);
router.get('/open-beyond-sla', getOpenBeyondSla);
router.get('/overdue', getOverdue);
router.get('/pending-approvals', getPendingApprovals);
router.get('/pending-docs', getPendingDocs);
router.get('/pending-with-whom', getPendingWithWhom);
router.get('/department-health', getDepartmentHealth);

export default router;






