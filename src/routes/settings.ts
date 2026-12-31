import express from 'express';
import {
  getStatuses,
  createStatus,
  updateStatus,
  deleteStatus,
  getFlags,
  createFlag,
  updateFlag,
  deleteFlag,
} from '../controllers/settingsController';
import { authenticate, requireRole } from '../middleware/auth';
import { getMyTaskPrefs, updateMyTaskPrefs } from '../controllers/taskPrefsController';

const router = express.Router();

// Public routes (read-only) - anyone authenticated can read
router.use(authenticate);

router.get('/preferences', getMyTaskPrefs);
router.put('/preferences', updateMyTaskPrefs);

// Status routes - GET is public, others require admin
router.route('/statuses').get(getStatuses);
router.route('/statuses').post(requireRole(['admin']), createStatus);
router.route('/statuses/:id').put(requireRole(['admin']), updateStatus);
router.route('/statuses/:id').delete(requireRole(['admin']), deleteStatus);

// Flag routes - GET is public (for filtering), others require admin
router.route('/flags').get(getFlags);
router.route('/flags').post(requireRole(['admin']), createFlag);
router.route('/flags/:id').put(requireRole(['admin']), updateFlag);
router.route('/flags/:id').delete(requireRole(['admin']), deleteFlag);

export default router;
