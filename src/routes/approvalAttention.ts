import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireFeature } from '../middleware/featureAccess';
import { assertTenant, attachAuthorizedContext } from '../middleware/authPipeline';
import {
  getApprovalCount,
  getApprovalHistory,
  getApprovalPending,
} from '../controllers/approvalAttentionController';

const router = Router();

router.use(authenticate, attachAuthorizedContext, assertTenant, requireFeature('approval_bucket'));

router.get('/count', getApprovalCount);
router.get('/pending', getApprovalPending);
router.get('/history', getApprovalHistory);

export default router;
