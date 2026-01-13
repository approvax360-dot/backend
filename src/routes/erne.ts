/**
 * ERNE Routes
 */

import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  parseInput,
  createTaskFromSlots,
  processConversational,
  confirmConversational,
} from '../controllers/erneController';

const router = Router();

// All ERNE routes require authentication
router.use(authenticate);

// Original ERNE endpoints (single-shot generation)
router.post('/parse', parseInput);
router.post('/create', createTaskFromSlots);

// Conversational ERNE endpoints (multi-turn, session-based)
router.post('/process-conversational', processConversational);
router.post('/confirm-conversational', confirmConversational);

export default router;

