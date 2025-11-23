import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { signup, login, resetPassword, verifyToken, changePassword } from '../controllers/authController';

const router = Router();

router.post('/signup', signup);
router.post('/login', login);
router.post('/reset-password', resetPassword);
router.post('/change-password', authenticate, changePassword);
router.get('/verify', authenticate, verifyToken);

export default router;
