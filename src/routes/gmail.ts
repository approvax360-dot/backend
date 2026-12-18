import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  disconnectGmailAccount,
  getGmailConnectUrl,
  getGmailStatus,
  gmailOAuthCallback,
  listGmailPermissions,
  sendGmailTest,
  updateGmailPermissions,
} from '../controllers/gmailController';

const router = Router();

router.get('/callback', gmailOAuthCallback);
router.get('/status', authenticate, getGmailStatus);
router.get('/connect-url', authenticate, getGmailConnectUrl);
router.delete('/', authenticate, disconnectGmailAccount);
router.post('/send-test', authenticate, sendGmailTest);
router.get('/permissions', authenticate, listGmailPermissions);
router.put('/permissions', authenticate, updateGmailPermissions);

export default router;
