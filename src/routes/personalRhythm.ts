import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { getMyRhythmDashboard } from '../controllers/personalRhythmController';

const router = Router();

router.use(authenticateToken);
router.get('/dashboard', getMyRhythmDashboard);

export default router;
