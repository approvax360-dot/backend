import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createCheque,
  bulkUploadCheques,
  listCheques,
  getChequeById,
  issueCheque,
  acceptCheque,
  generateOtp,
  verifyOtpAndHandover,
  cancelCheque,
  getAuditTrail,
  getCustodyHistory,
  getChequeWorkflow,
  getAvailableStages,
  upload,
} from '../controllers/chequeController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Cheque CRUD routes
router.post('/', createCheque);
router.post('/bulk-upload', upload.single('file'), bulkUploadCheques);
router.get('/', listCheques);
router.get('/:id', getChequeById);
router.get('/:id/audit', getAuditTrail);
router.get('/:id/custody', getCustodyHistory);
router.get('/:id/workflow', getChequeWorkflow);

// Workflow routes
router.post('/:id/issue', issueCheque);
router.post('/:id/accept', acceptCheque);
router.get('/:id/available-stages', getAvailableStages);

// OTP and handover routes
router.post('/:id/generate-otp', generateOtp);
router.post('/:id/verify-otp', verifyOtpAndHandover);

// Cancel route
router.post('/:id/cancel', cancelCheque);

export default router;

