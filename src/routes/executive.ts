import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireExecutiveView } from '../middleware/executiveAuth';
import {
  getControlTowerSnapshot,
  getSlaSummary,
  getOpenBeyondSla,
  getOverdue,
  getPendingApprovals,
  getPendingDocs,
  getPendingWithWhom,
  getDepartmentHealth,
  getDepartmentPendingApprovals,
  getDepartmentOpenBeyondSla,
  getDepartmentOverdue,
  getResubmissionTasks,
  getUnacknowledgedReminders,
  getTasksNotTouched,
} from '../controllers/executiveController';
import { getOrgHealthSummary, getExecutionFlow, getDecisionVelocity, getCongestion } from '../controllers/orgHealthController';

const router = Router();

// All routes require authentication and executive view access
router.use(authenticate);
router.use(requireExecutiveView);

router.get('/snapshot', getControlTowerSnapshot);
router.get('/sla-summary', getSlaSummary);
router.get('/org-health-summary', getOrgHealthSummary);
router.get('/execution-flow', getExecutionFlow);
router.get('/decision-velocity', getDecisionVelocity);
router.get('/congestion', getCongestion);
router.get('/open-beyond-sla', getOpenBeyondSla);
router.get('/overdue', getOverdue);
router.get('/pending-approvals', getPendingApprovals);
router.get('/pending-docs', getPendingDocs);
router.get('/pending-with-whom', getPendingWithWhom);
router.get('/department-health', getDepartmentHealth);
router.get('/department/:departmentId/pending-approvals', getDepartmentPendingApprovals);
router.get('/department/:departmentId/open-beyond-sla', getDepartmentOpenBeyondSla);
router.get('/department/:departmentId/overdue', getDepartmentOverdue);
router.get('/resubmission', getResubmissionTasks);
router.get('/unacknowledged-reminders', getUnacknowledgedReminders);
router.get('/tasks-not-touched', getTasksNotTouched);

export default router;







