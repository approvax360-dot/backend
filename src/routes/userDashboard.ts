import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getUserSlaSummary,
  getUserOpenBeyondSla,
  getUserOverdue,
  getUserPendingApprovals,
  getUserPendingDocs,
  getUserResubmissionTasks,
  getUserUnacknowledgedReminders,
  getUserTasksNotTouched,
} from '../controllers/userDashboardController';

const router = Router();

// All routes require authentication (no executive role required)
router.use(authenticate);

router.get('/sla-summary', getUserSlaSummary);
router.get('/open-beyond-sla', getUserOpenBeyondSla);
router.get('/overdue', getUserOverdue);
router.get('/pending-approvals', getUserPendingApprovals);
router.get('/pending-docs', getUserPendingDocs);
router.get('/resubmission', getUserResubmissionTasks);
router.get('/unacknowledged-reminders', getUserUnacknowledgedReminders);
router.get('/tasks-not-touched', getUserTasksNotTouched);

export default router;

