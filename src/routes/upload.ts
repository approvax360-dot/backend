import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { uploadFile, upload } from '../controllers/uploadController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// File upload route
router.post('/', upload.single('file'), uploadFile);

export default router;



