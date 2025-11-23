import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import {
  getRoles,
  getRoleStats,
  createRole,
  updateRole,
  deleteRole,
} from '../controllers/roleController';

const router = Router();

// All routes require authentication
router.use(authenticate);

router.get('/', getRoles);
router.get('/stats', getRoleStats);
router.post('/', requireRole(['admin']), createRole);
router.put('/:oldRole', requireRole(['admin']), updateRole);
router.delete('/:role', requireRole(['admin']), deleteRole);

export default router;

