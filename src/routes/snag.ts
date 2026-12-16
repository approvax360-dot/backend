import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  listSnagProjects,
  listEligibleProjects,
  enableSnagProject,
  getSnagProject,
  upsertSnagMembers,
  createSnagLocation,
  createSnagItem,
  getSnagItem,
  assignSnagDenager,
  submitSnagProof,
  decideSnagLevel,
  markSnagCustomerReady,
  deleteSnagItem,
} from '../controllers/snagController';

const router = Router();
router.use(authenticate);

router.get('/projects', listSnagProjects);
router.get('/eligible-projects', listEligibleProjects);
router.post('/projects/:projectId/enable', enableSnagProject);
router.get('/projects/:projectId', getSnagProject);
router.put('/projects/:projectId/members', upsertSnagMembers);
router.post('/projects/:projectId/locations', createSnagLocation);
router.post('/projects/:projectId/items', createSnagItem);

router.get('/items/:id', getSnagItem);
router.delete('/items/:id', deleteSnagItem);
router.put('/items/:id/assign', assignSnagDenager);
router.post('/items/:id/proof', submitSnagProof);
router.post('/items/:id/decide', decideSnagLevel);
router.post('/items/:id/customer-ready', markSnagCustomerReady);

export default router;
