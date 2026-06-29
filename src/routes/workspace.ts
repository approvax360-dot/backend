import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { tenantPipeline } from '../middleware/authPipeline';
import { getWorkspaceFocus } from '../controllers/workspaceFocusController';

const router = Router();

router.use(authenticate, ...tenantPipeline);
router.get('/focus', getWorkspaceFocus);

export default router;
