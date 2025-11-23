import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import * as projectController from '../controllers/projectController';

const router = Router();

router.use(authenticate);

router.post('/', projectController.createProject);
router.get('/', projectController.getProjects);
router.get('/:id', projectController.getProjectById);
router.put('/:id', projectController.updateProject);
router.delete('/:id', projectController.deleteProject);
router.post('/:id/archive', projectController.archiveProject);
router.post('/:id/duplicate', projectController.duplicateProject);

export default router;

