import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  backfillNow,
  disconnect,
  getConnectUrl,
  getStatus,
  oauthCallback,
  webhook,
} from '../controllers/calendarSyncController';

const router = Router();

router.get('/connect-url', authenticate, getConnectUrl);
router.get('/callback', oauthCallback);
router.get('/status', authenticate, getStatus);
router.post('/backfill', authenticate, backfillNow);
router.delete('/', authenticate, disconnect);
router.post('/webhook', webhook);

export default router;
