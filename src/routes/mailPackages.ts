import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createMailPackage,
  deleteMailPackage,
  getMailPackageEstimate,
  listMailPackages,
  previewMailPackage,
  sendMailPackageNow,
  sendMailPackageTestNow,
  updateMailPackage,
} from '../controllers/mailPackageController';

const router = Router();

router.use(authenticate);

router.get('/', listMailPackages);
router.post('/', createMailPackage);
router.put('/:id', updateMailPackage);
router.delete('/:id', deleteMailPackage);
router.get('/:id/estimate', getMailPackageEstimate);
router.get('/:id/preview', previewMailPackage);
router.post('/:id/send-now', sendMailPackageNow);
router.post('/:id/send-test', sendMailPackageTestNow);

export default router;
