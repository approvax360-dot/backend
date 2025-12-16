import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import {
  getActiveBroadcasts,
  getAllBroadcasts,
  getBroadcastById,
  createBroadcast,
  updateBroadcast,
  deleteBroadcast,
} from '../controllers/broadcastController';

const router = Router();

// Get active broadcasts (all authenticated users)
router.get('/active', authenticate, getActiveBroadcasts);

// Admin routes
router.use(authenticate);
router.use(requireRole(['admin']));

router.get('/', getAllBroadcasts);
router.get('/:id', getBroadcastById);
router.post('/', createBroadcast);
router.put('/:id', updateBroadcast);
router.delete('/:id', deleteBroadcast);

export default router;




