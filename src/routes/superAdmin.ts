import express from 'express';
import { authenticate, requireSuperAdmin } from '../middleware/auth';
import {
  getAllOrganizations,
  getOrganizationById,
  createOrganization,
  updateOrganization,
  suspendOrganization,
  activateOrganization,
  updateOrganizationFeatures,
  createOrganizationAdmin,
  updateOrganizationAdmin,
} from '../controllers/superAdminController';
import {
  getSuperAdminAnalytics,
  getOrganizationAnalytics,
} from '../controllers/analyticsController';

const router = express.Router();

// All routes require super admin access
router.use(authenticate);
router.use(requireSuperAdmin);

router.get('/organizations', getAllOrganizations);
router.get('/organizations/:id', getOrganizationById);
router.post('/organizations', createOrganization);
router.put('/organizations/:id', updateOrganization);
router.post('/organizations/:id/suspend', suspendOrganization);
router.post('/organizations/:id/activate', activateOrganization);
router.put('/organizations/:id/features', updateOrganizationFeatures);

// Admin user management
router.post('/organizations/:id/admin-user', createOrganizationAdmin);
router.put('/organizations/:id/admin-user', updateOrganizationAdmin);

// Analytics routes
router.get('/analytics', getSuperAdminAnalytics);
router.get('/organizations/:id/analytics', getOrganizationAnalytics);

export default router;

