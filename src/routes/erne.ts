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
  tts,
} from '../controllers/erneController';

const router = Router();

// All ERNE routes require authentication
router.use(authenticate);

// Log route registration
console.log('[ERNE Routes] Registering ERNE endpoints...');
console.log('[ERNE Routes] POST /api/erne/parse');
console.log('[ERNE Routes] POST /api/erne/create');
console.log('[ERNE Routes] POST /api/erne/process-conversational');
console.log('[ERNE Routes] POST /api/erne/confirm-conversational');
console.log('[ERNE Routes] POST /api/erne/tts');

// Original ERNE endpoints (single-shot generation)
router.post('/parse', parseInput);
router.post('/create', createTaskFromSlots);

// Conversational ERNE endpoints (multi-turn, session-based)
router.post('/process-conversational', (req, res, next) => {
  console.log('[ERNE] process-conversational route hit!');
  next();
}, processConversational);
router.post('/confirm-conversational', (req, res, next) => {
  console.log('[ERNE] confirm-conversational route hit!');
  next();
}, confirmConversational);

// TTS endpoint
router.post('/tts', tts);

// Test endpoint to verify route registration
router.get('/test', (req, res) => {
  res.json({ message: 'ERNE routes are working!', timestamp: new Date().toISOString() });
});

export default router;

