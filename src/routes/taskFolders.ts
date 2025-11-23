import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import * as taskFolderController from '../controllers/taskFolderController';

const router = Router();

router.use(authenticate);

router.post('/', taskFolderController.createTaskFolder);
router.get('/', taskFolderController.getTaskFolders);
router.get('/:id', taskFolderController.getTaskFolderById);
router.put('/:id', taskFolderController.updateTaskFolder);
router.delete('/:id', taskFolderController.deleteTaskFolder);
router.post('/:id/archive', taskFolderController.archiveTaskFolder);
router.post('/:id/duplicate', taskFolderController.duplicateTaskFolder);
router.put('/:id/move', taskFolderController.moveTaskFolder);

export default router;

