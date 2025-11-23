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

const router = express.Router();

// All settings routes should be admin-only
router.use(authenticate);
router.use(requireRole(['admin']));

// Status routes
router.route('/statuses').get(getStatuses).post(createStatus);
router.route('/statuses/:id').put(updateStatus).delete(deleteStatus);

// Flag routes
router.route('/flags').get(getFlags).post(createFlag);
router.route('/flags/:id').put(updateFlag).delete(deleteFlag);

export default router;
