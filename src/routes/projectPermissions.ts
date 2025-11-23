import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import * as projectPermissionController from '../controllers/projectPermissionController';

const router = Router();

router.use(authenticate);

router.post('/:id/permissions', projectPermissionController.grantProjectAccess);
router.get('/:id/permissions', projectPermissionController.getProjectPermissions);
router.delete('/:id/permissions/:permissionId', projectPermissionController.revokeProjectAccess);

export default router;



