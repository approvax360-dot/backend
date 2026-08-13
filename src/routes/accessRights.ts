import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import {
  createAccessProfile,
  deleteAccessProfile,
  deleteMembership,
  getAccessResources,
  getEffectiveUserAccess,
  listAccessProfiles,
  listAuthorizationAudit,
  listDepartmentMemberships,
  updateAccessProfile,
  updateMembership,
  upsertDepartmentMemberships,
} from '../controllers/accessRightsController';

const router = Router();

router.use(authenticate, requireRole(['admin']));

router.get('/resources', getAccessResources);
router.get('/profiles', listAccessProfiles);
router.post('/profiles', createAccessProfile);
router.put('/profiles/:id', updateAccessProfile);
router.delete('/profiles/:id', deleteAccessProfile);

router.get('/departments/:departmentId/memberships', listDepartmentMemberships);
router.post('/memberships', upsertDepartmentMemberships);
router.put('/memberships/:id', updateMembership);
router.delete('/memberships/:id', deleteMembership);

router.get('/users/:userId/effective', getEffectiveUserAccess);
router.get('/audit', listAuthorizationAudit);

export default router;
