import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../middleware/auth';
import {
  listSnagProjects,
  listEligibleProjects,
  enableSnagProject,
  getSnagProject,
  upsertSnagMembers,
  upsertSnagLevelPools,
  updateSnagLevelNames,
  createSnagLocation,
  downloadSnagLocationTemplate,
  importSnagLocations,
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

const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/excel',
    ];
    if (allowed.includes(file.mimetype) || /\.xlsx?$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel files (.xlsx) are allowed'));
    }
  },
});

router.get('/projects', listSnagProjects);
router.get('/eligible-projects', listEligibleProjects);
router.post('/projects/:projectId/enable', enableSnagProject);
router.get('/projects/:projectId', getSnagProject);
router.put('/projects/:projectId/members', upsertSnagMembers);
router.put('/projects/:projectId/level-pools', upsertSnagLevelPools);
router.put('/projects/:projectId/level-names', updateSnagLevelNames);
router.post('/projects/:projectId/locations', createSnagLocation);
router.get('/projects/:projectId/locations/import/template', downloadSnagLocationTemplate);
router.post(
  '/projects/:projectId/locations/import',
  excelUpload.single('file'),
  importSnagLocations
);
router.post('/projects/:projectId/items', createSnagItem);

router.get('/items/:id', getSnagItem);
router.delete('/items/:id', deleteSnagItem);
router.put('/items/:id/assign', assignSnagDenager);
router.post('/items/:id/proof', submitSnagProof);
router.post('/items/:id/decide', decideSnagLevel);
router.post('/items/:id/customer-ready', markSnagCustomerReady);

export default router;
