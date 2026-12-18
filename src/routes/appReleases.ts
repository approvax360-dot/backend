import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  appReleaseUpload,
  downloadAppRelease,
  listAppReleases,
  uploadAppRelease,
} from '../controllers/appReleaseController';

const router = Router();

router.get('/', listAppReleases);
router.get('/:platform/download', downloadAppRelease);
router.post('/:platform', authenticate, (req, res, next) => {
  appReleaseUpload.single('file')(req, res, (error) => {
    if (error) {
      res.status(400).json({ error: error.message || 'Failed to upload app file' });
      return;
    }
    next();
  });
}, uploadAppRelease);

export default router;
