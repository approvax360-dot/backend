import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import * as folderPermissionController from '../controllers/folderPermissionController';

const router = Router();

router.use(authenticate);

router.post('/:id/permissions', folderPermissionController.grantFolderAccess);
router.get('/:id/permissions', folderPermissionController.getFolderPermissions);
router.delete('/:id/permissions/:permissionId', folderPermissionController.revokeFolderAccess);

export default router;



