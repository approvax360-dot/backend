import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import { getDepartments, createDepartment, updateDepartment, deleteDepartment } from '../controllers/departmentController';

const router = Router();

// All routes require authentication
router.use(authenticate);

router.get('/', getDepartments);
router.post('/', requireRole(['admin']), createDepartment);
router.put('/:id', requireRole(['admin']), updateDepartment);
router.delete('/:id', requireRole(['admin']), deleteDepartment);

export default router;
