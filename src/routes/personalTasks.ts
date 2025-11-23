import express from 'express';
import {
  getPersonalTasks,
  createPersonalTask,
  updatePersonalTask,
  deletePersonalTask,
} from '../controllers/personalTaskController';
import { authenticate } from '../middleware/auth';

const router = express.Router();

// Debug: Log when router is created
console.log('[PersonalTasks Router] Router created and exported');

// Test endpoint (no auth required) to verify route is registered
router.get('/test', (req, res) => {
  console.log('[PersonalTasks] Test endpoint hit!', req.path);
  res.json({ 
    message: 'Personal tasks route is working!',
    timestamp: new Date().toISOString(),
    path: req.path,
    method: req.method,
    originalUrl: req.originalUrl,
    baseUrl: req.baseUrl
  });
});

// Debug middleware to log all requests (runs for all routes)
router.use((req, res, next) => {
  console.log(`[PersonalTasks] ${req.method} ${req.path}`, {
    originalUrl: req.originalUrl,
    baseUrl: req.baseUrl,
    body: req.body,
    query: req.query,
    params: req.params,
    headers: { authorization: req.headers.authorization ? 'present' : 'missing' }
  });
  next();
});

// All personal task routes require authentication (except /test which is above)
router.use((req, res, next) => {
  // Skip auth for test endpoint
  if (req.path === '/test' || req.path === '/test/') {
    console.log('[PersonalTasks] Skipping auth for test endpoint');
    return next();
  }
  console.log('[PersonalTasks] Applying authentication middleware for:', req.path);
  // authenticate is async and doesn't call next() on error, so we need to handle it
  authenticate(req, res, next).catch((err) => {
    console.error('[PersonalTasks] Auth error:', err);
    if (!res.headersSent) {
      res.status(401).json({ error: 'Authentication failed' });
    }
  });
});

router.route('/').get((req, res, next) => {
  console.log('[PersonalTasks] GET / handler called');
  getPersonalTasks(req as any, res).catch(next);
}).post((req, res, next) => {
  console.log('[PersonalTasks] POST / handler called');
  createPersonalTask(req as any, res).catch(next);
});

router.route('/:id').put((req, res, next) => {
  console.log('[PersonalTasks] PUT /:id handler called', req.params.id);
  updatePersonalTask(req as any, res).catch(next);
}).delete((req, res, next) => {
  console.log('[PersonalTasks] DELETE /:id handler called', req.params.id);
  deletePersonalTask(req as any, res).catch(next);
});

export default router;
