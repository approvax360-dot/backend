import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createWorkflowTemplate,
  getWorkflowTemplates,
  getWorkflowTemplateById,
  updateWorkflowTemplate,
  deleteWorkflowTemplate,
  getActiveWorkflowTemplate,
} from '../controllers/workflowTemplateController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Workflow template routes
router.get('/active', getActiveWorkflowTemplate);
router.get('/', getWorkflowTemplates);
router.get('/:id', getWorkflowTemplateById);
router.post('/', createWorkflowTemplate);
router.put('/:id', updateWorkflowTemplate);
router.delete('/:id', deleteWorkflowTemplate);

export default router;



