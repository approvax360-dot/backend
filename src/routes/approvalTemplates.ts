import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import {
  getTemplates,
  getTemplateById,
  createTemplate,
  updateTemplate,
  deleteTemplate,
} from '../controllers/approvalTemplateController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// GET routes are available to all authenticated users (for task creation)
router.get('/', getTemplates);
router.get('/:id', getTemplateById);

// Create, update, delete require admin role
router.post('/', requireRole(['admin']), createTemplate);
router.put('/:id', requireRole(['admin']), updateTemplate);
router.delete('/:id', requireRole(['admin']), deleteTemplate);

export default router;
