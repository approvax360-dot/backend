import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createVendor,
  getVendors,
  getVendorById,
  updateVendor,
  deleteVendor,
} from '../controllers/vendorController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Vendor routes
router.get('/', getVendors);
router.get('/:id', getVendorById);
router.post('/', createVendor);
router.put('/:id', updateVendor);
router.delete('/:id', deleteVendor);

export default router;



