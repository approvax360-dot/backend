import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getBankHolidays,
  getSaturdayConfig,
  createBankHoliday,
  deleteBankHoliday,
  updateSaturdayConfig,
  importHolidays,
} from '../controllers/bankHolidayController';

const router = Router();
router.use(authenticate);

router.get('/', getBankHolidays);
router.get('/saturday-config', getSaturdayConfig);
router.post('/', createBankHoliday);
router.post('/import', importHolidays);
router.put('/saturday-config', updateSaturdayConfig);
router.delete('/:id', deleteBankHoliday);

export default router;

