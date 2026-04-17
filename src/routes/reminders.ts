import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { acknowledgeReminderInstance, listReminderInstances } from '../controllers/reminderInboxController';

const router = Router();

router.use(authenticate);

// True instance inbox: one row per reminder instance
router.get('/instances', listReminderInstances);
router.post('/instances/:instanceId/acknowledge', acknowledgeReminderInstance);

export default router;

