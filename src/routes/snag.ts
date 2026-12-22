import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../middleware/auth';
import {
  listSnagProjects,
  listEligibleProjects,
  enableSnagProject,
  getSnagProject,
  listSnagItemsForLocations,
  upsertSnagMembers,
  updateSnagProjectManagers,
  upsertSnagLevelPools,
  updateSnagLevelNames,
  createSnagLocation,
  downloadSnagLocationTemplate,
  importSnagLocations,
  getSnagImportJobStatus,
  updateSnagLocation,
  deleteSnagLocation,
  bulkDeleteSnagLocations,
  exportSnagList,
  listSnagWorkfronts,
  createSnagWorkfront,
  updateSnagWorkfront,
  deleteSnagWorkfront,
  adoptSnagWorkfrontType,
  createSnagItem,
  getSnagItem,
  assignSnagDenager,
  submitSnagProof,
  decideSnagLevel,
  markSnagCustomerReady,
  deleteSnagItem,
  uploadSnagPhoto,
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

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/') || /\.(jpe?g|png|webp|heic)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  },
});

router.post('/photos', photoUpload.single('file'), uploadSnagPhoto);
router.get('/projects', listSnagProjects);
router.get('/eligible-projects', listEligibleProjects);
router.post('/projects/:projectId/enable', enableSnagProject);
router.get('/projects/:projectId', getSnagProject);
router.get('/projects/:projectId/items', listSnagItemsForLocations);
router.put('/projects/:projectId/members', upsertSnagMembers);
router.put('/projects/:projectId/managers', updateSnagProjectManagers);
router.put('/projects/:projectId/level-pools', upsertSnagLevelPools);
router.put('/projects/:projectId/level-names', updateSnagLevelNames);
router.post('/projects/:projectId/locations', createSnagLocation);
router.get('/projects/:projectId/locations/import/template', downloadSnagLocationTemplate);
router.post(
  '/projects/:projectId/locations/import',
  excelUpload.single('file'),
  importSnagLocations
);
router.get('/projects/:projectId/import-jobs/:jobId', getSnagImportJobStatus);
router.post('/projects/:projectId/locations/bulk-delete', bulkDeleteSnagLocations);
router.put('/projects/:projectId/locations/:id', updateSnagLocation);
router.delete('/projects/:projectId/locations/:id', deleteSnagLocation);
router.get('/projects/:projectId/snags/export', exportSnagList);
router.get('/projects/:projectId/workfronts', listSnagWorkfronts);
router.post('/projects/:projectId/workfronts', createSnagWorkfront);
router.put('/projects/:projectId/workfronts/:id', updateSnagWorkfront);
router.delete('/projects/:projectId/workfronts/:id', deleteSnagWorkfront);
router.post('/projects/:projectId/workfronts/:id/adopt', adoptSnagWorkfrontType);
router.post('/projects/:projectId/items', createSnagItem);

router.get('/items/:id', getSnagItem);
router.delete('/items/:id', deleteSnagItem);
router.put('/items/:id/assign', assignSnagDenager);
router.post('/items/:id/proof', submitSnagProof);
router.post('/items/:id/decide', decideSnagLevel);
router.post('/items/:id/customer-ready', markSnagCustomerReady);

export default router;
