import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { signup, login, googleLogin, googleConfig, resetPassword, verifyToken, changePassword } from '../controllers/authController';

const router = Router();

router.post('/signup', signup);
router.post('/login', login);
router.get('/google-config', googleConfig);
router.post('/google', googleLogin);
// Reset is now an admin-only operation scoped to the admin's own org.
// Self-service password reset (via emailed token) should be added separately.
router.post('/reset-password', authenticate, resetPassword);
router.post('/change-password', authenticate, changePassword);
router.get('/verify', authenticate, verifyToken);

export default router;
