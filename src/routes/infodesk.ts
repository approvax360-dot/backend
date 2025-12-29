import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createInfoDeskItem,
  updateInfoDeskItem,
  publishInfoDeskItem,
  getInfoDeskInbox,
  getMyDrafts,
  getInfoDeskItem,
  acknowledgeInfoDeskItem,
  getInfoDeskTracking,
  remindPendingUsers,
} from '../controllers/infodeskController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Create InfoDesk item (draft)
router.post('/', createInfoDeskItem);

// Update InfoDesk item
router.put('/:id', updateInfoDeskItem);

// Publish InfoDesk item
router.post('/:id/publish', publishInfoDeskItem);

// Get user's inbox
router.get('/inbox', getInfoDeskInbox);

// Get my drafts
router.get('/my-drafts', getMyDrafts);

// Get InfoDesk item detail
router.get('/:id', getInfoDeskItem);

// Acknowledge InfoDesk item
router.post('/:id/acknowledge', acknowledgeInfoDeskItem);

// Get tracking/statistics (admin/creator only)
router.get('/:id/tracking', getInfoDeskTracking);

// Send reminders to pending users
router.post('/:id/remind', remindPendingUsers);

export default router;

