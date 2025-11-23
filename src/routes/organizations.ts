import express from 'express';
import { authenticate } from '../middleware/auth';
import {
  getCurrentOrganization,
  getOrganizationFeatures,
  updateOrganizationSettings,
  signupOrganization,
  checkSlugAvailability,
} from '../controllers/organizationController';

const router = express.Router();

// Public routes - No auth required
router.get('/check-slug', checkSlugAvailability);
router.post('/signup', signupOrganization);

// All other routes require authentication
router.use(authenticate);

router.get('/current', getCurrentOrganization);
router.get('/features', getOrganizationFeatures);
router.put('/settings', updateOrganizationSettings);

export default router;

