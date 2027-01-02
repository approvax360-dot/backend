// Capture console output for /api/ops/logs before anything else logs.
import './utils/logBuffer';
// Load environment variables FIRST, before any other imports
import dotenv from 'dotenv';
import { resolve as resolvePath } from 'path';
// PM2 may start the app from another directory, so load the .env next to package.json first.
dotenv.config({ path: resolvePath(__dirname, '..', '.env') });
dotenv.config();

import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import { failureRateLimiter } from './middleware/failureRateLimiter';
import swaggerUi from 'swagger-ui-express';
import yaml from 'js-yaml';
import fsSync from 'fs';
import path from 'path';
import fs from 'fs';
import { Server } from 'socket.io';
import { createServer } from 'http';
import { execSync } from 'child_process';

import authRoutes from './routes/auth';
import userRoutes from './routes/users';
import departmentRoutes from './routes/departments';
import roleRoutes from './routes/roles';
import taskRoutes from './routes/tasks';
import approvalAttentionRoutes from './routes/approvalAttention';
import workspaceRoutes from './routes/workspace';
import subtaskRoutes from './routes/subtasks';
import approvalTemplateRoutes from './routes/approvalTemplates';
import dashboardRoutes from './routes/dashboard';
import executiveRoutes from './routes/executive';
import opsLogsRoutes from './routes/opsLogs';
import adminLoadTestRoutes from './routes/adminLoadTest';
import { isInternalLoadBurst } from './utils/loadBurst';
import attendanceRoutes from './routes/attendance';
import { maintainAttendancePhotos } from './services/attendancePhotos';
import userDashboardRoutes from './routes/userDashboard';
import documentRoutes from './routes/documents';
import meetingRoutes from './routes/meetings';
import calendarSyncRoutes from './routes/calendarSync';
import settingsRoutes from './routes/settings';
import personalTaskRoutes from './routes/personalTasks';
import projectRoutes from './routes/projects';
import taskFolderRoutes from './routes/taskFolders';
import notificationRoutes from './routes/notifications';
import projectPermissionRoutes from './routes/projectPermissions';
import folderPermissionRoutes from './routes/folderPermissions';
import accessRightsRoutes from './routes/accessRights';
import organizationRoutes from './routes/organizations';
import superAdminRoutes from './routes/superAdmin';
import subscriptionPlanRoutes from './routes/subscriptionPlans';
import subscriptionRoutes from './routes/subscriptions';
import chatRoutes from './routes/chat';
import reminderRoutes from './routes/reminders';
import bankHolidaysRoutes from './routes/bankHolidays';
import chequeRoutes from './routes/cheques';
import workflowTemplateRoutes from './routes/workflowTemplates';
import vendorRoutes from './routes/vendors';
import uploadRoutes from './routes/upload';
import broadcastRoutes from './routes/broadcasts';
import { legacyUploadFallback } from './middleware/legacyUploadFallback';
import infodeskRoutes from './routes/infodesk';
import notesRoutes from './routes/notes';
import erneRoutes from './routes/erne';
import momentumRoutes from './routes/momentum';
import personalRhythmRoutes from './routes/personalRhythm';
import mobileAuditRoutes from './routes/mobileAudit';
import eventRoutes from './routes/events';
import { mobileSyncGuard } from './middleware/mobileSyncGuard';
import { sseEventMiddleware } from './middleware/sseEventMiddleware';
import { invalidateAllTaskCaches } from './information/cache/tabCache';
import pcsRoutes from './pcs/routes';
import snagRoutes from './routes/snag';
import mailPackageRoutes from './routes/mailPackages';
import recruitmentRoutes from './routes/recruitment';
import appReleaseRoutes from './routes/appReleases';
import gmailRoutes from './routes/gmail';
import interviewResponseRoutes from './routes/interviewResponse';
import { seedMorningMailPackages } from './services/mail/seedMailPackages';
import { tickMailPackages } from './services/mail/mailPackageRunner';
import prisma, { runOnHeavyPool, runOnWritePool } from './database';
import { queryGuardResponseMiddleware, startQueryGuardWatchdog } from './utils/mongoQueryGuard';
import { warmActiveUserCaches } from './jobs/userCacheWarm';
import { ensureDefaultFlags } from './services/flagService';
import cron from 'node-cron';
import { processRecurringTasks } from './services/recurringTaskService';
import { updateOverdueTasks } from './services/overdueTaskService';
import { processReminders } from './services/reminderService';
import { prewarmCache as prewarmElevenLabsCache } from './services/elevenLabsService';
import { moduleReadCache } from './information/cache/tabCache';
import { startLookupWarmAndIdleKeepAlive } from './services/lookupWarmService';
import { ensureLoadTestUsers } from './services/loadTestUsers';
import { computeDailySnapshots } from './jobs/snapshotJob';
import { computePersonalSnapshots } from './jobs/personalSnapshotJob';
import { registerCalendarSyncCrons } from './jobs/calendarSyncJob';
import { ensureSnagDailyCounts, refreshSnagDailyCounts } from './services/snagDailyCounts';
import { reconcilePendingAwardClaims } from './services/momentumAwardService';

// Every cron job (here and in jobs/*) is background work: its queries use the heavy pool.
const scheduleOnCron = cron.schedule.bind(cron);
(cron as any).schedule = (expression: string, fn: (...args: any[]) => any, options?: any) =>
  scheduleOnCron(expression, (...args: any[]) => runOnHeavyPool(() => fn(...args)), options);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

/**
 * Kill any process using the specified port (Windows only)
 * This prevents EADDRINUSE errors when restarting the dev server
 */
async function killProcessOnPort(port: number): Promise<void> {
  if (process.platform !== 'win32') {
    // Only works on Windows, skip on other platforms
    return;
  }

  try {
    // Find process using the port
    const result = execSync(`netstat -ano | findstr :${port}`, { encoding: 'utf-8' });
    const lines = result.trim().split('\n');
    const pids = new Set<string>();

    for (const line of lines) {
      const match = line.match(/\s+(\d+)\s*$/);
      if (match && match[1] !== '0') {
        pids.add(match[1]);
      }
    }

    // Kill each process
    for (const pid of pids) {
      try {
        execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
        console.log(`⚠️  Killed existing process ${pid} on port ${port}`);
      } catch (e) {
        // Process might already be gone, ignore
      }
    }

    // Wait a moment for port to be released
    if (pids.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  } catch (e) {
    // Port is free, continue
  }
}

// Create HTTP server for Socket.IO
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
    credentials: true,
  },
  allowEIO3: true, // Allow Engine.IO v3 clients for backward compatibility
  transports: ['polling', 'websocket'],
  pingTimeout: 60000,
  pingInterval: 25000,
});

// Socket.io connection handling
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  // Join user-specific room for notifications
  socket.on('join', (userId: string) => {
    socket.join(`user:${userId}`);
    console.log(`User ${userId} joined their notification room`);
  });

  // Chat: Join conversation room
  socket.on('join_conversation', ({ conversationId, userId }: { conversationId: string; userId: string }) => {
    socket.join(`conversation:${conversationId}`);
    console.log(`User ${userId} joined conversation ${conversationId}`);
  });

  // Chat: Leave conversation room
  socket.on('leave_conversation', ({ conversationId, userId }: { conversationId: string; userId: string }) => {
    socket.leave(`conversation:${conversationId}`);
    console.log(`User ${userId} left conversation ${conversationId}`);
  });

  // Chat: Typing indicator
  socket.on('typing_start', ({ conversationId, userId, userName }: { conversationId: string; userId: string; userName: string }) => {
    socket.to(`conversation:${conversationId}`).emit('typing', {
      conversationId,
      userId,
      userName,
      isTyping: true,
    });
  });

  socket.on('typing_stop', ({ conversationId, userId }: { conversationId: string; userId: string }) => {
    socket.to(`conversation:${conversationId}`).emit('typing', {
      conversationId,
      userId,
      isTyping: false,
    });
  });

  socket.on('disconnect', (reason) => {
    console.log('Client disconnected:', socket.id, 'Reason:', reason);
  });

  socket.on('error', (error) => {
    console.error('Socket error:', error);
  });
});

// Handle connection errors
io.engine.on('connection_error', (err: any) => {
  console.warn(`Socket.IO connection error [code ${err.code}]: ${err.message}`);
});

// Handle invalid session IDs (400 errors)
io.engine.on('upgrade_error', (err: any) => {
  console.warn(`Socket.IO upgrade error: ${err.message || err}`);
});

// Make io available to routes/controllers
app.set('io', io);

// Trust proxy - Configure securely for Render
// Render uses a reverse proxy, so we need to trust it, but we should limit to 1 hop
// Setting to 1 means we only trust the first proxy (Render's load balancer)
// This prevents IP spoofing while still working with Render's infrastructure
app.set('trust proxy', 1);

// Skip middleware for Socket.IO requests
app.use((req, res, next) => {
  if (req.path.startsWith('/socket.io/')) {
    return next();
  }
  next();
});

// Handle preflight OPTIONS requests FIRST - before ANY other middleware
app.options('*', (req, res) => {
  const origin = req.headers.origin;
  
  // Allow all origins (for development and production)
  // Explicitly allow the production domains
  const allowedOrigins = [
    'https://www.approvax360.cloud',
    'https://approvax360.cloud',
    'https://testing.approvax360.cloud',
    'https://api-testing.approvax360.cloud',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://localhost:5174',
  ];
  
  if (origin && (allowedOrigins.includes(origin) || process.env.NODE_ENV === 'development')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.status(200).end();
  } else if (origin) {
    // Allow any origin in production (for flexibility)
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.status(200).end();
  }
  
  // No origin header - still respond with CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
  res.status(204).end();
});

// CORS configuration - Allow all origins
const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    // Allow all origins
    callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
  exposedHeaders: ['Content-Range', 'X-Content-Range'],
  maxAge: 86400, // 24 hours
  preflightContinue: false,
  optionsSuccessStatus: 200,
};

// Apply CORS middleware
app.use(cors(corsOptions));

// Additional CORS headers middleware - ensure headers are always set for all requests
app.use((req, res, next) => {
  const origin = req.headers.origin;
  
  // Set CORS headers for all requests
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
  } else {
    // If no origin, allow all (for same-origin requests)
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  
  next();
});

// Security middleware - Configure helmet to work with CORS
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
  })
);

// Gzip/deflate response compression. Dramatically shrinks JSON dashboard/list
// payloads (70-90% smaller) at negligible CPU cost. Exclude SSE event streams
// so chunks flush immediately without proxy/gzip buffering.
app.use(
  compression({
    filter: (req, res) => {
      if (req.originalUrl.startsWith('/api/events/stream')) return false;
      if (req.headers.accept && req.headers.accept.includes('text/event-stream')) {
        return false;
      }
      return compression.filter(req, res);
    },
  })
);

// Slow-request reporter. Logs method, path (no query string) and duration only.
// Threshold is configurable with SLOW_REQUEST_MS (default 1000ms).
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 1000;
app.use((req, res, next) => {
  if (req.originalUrl.startsWith('/api/events/stream')) {
    next();
    return;
  }
  const startedAt = process.hrtime.bigint();
  // 'close' fires both for completed responses and for connections cut off
  // early (client/proxy timeout), so aborted slow requests are still reported.
  res.on('close', () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    if (ms >= SLOW_REQUEST_MS) {
      const outcome = res.writableFinished ? String(res.statusCode) : 'ABORTED';
      console.warn(
        `[slow-request] ${Math.round(ms)}ms ${req.method} ${req.originalUrl.split('?')[0]} -> ${outcome}`,
      );
    }
  });
  next();
});

// Load-test runner bypass: only when LOADTEST_BYPASS_KEY is set on this server and the
// request carries the same value in `x-loadtest-key` (all virtual users share one IP).
const isLoadTestBypass = (req: express.Request): boolean => {
  const key = process.env.LOADTEST_BYPASS_KEY;
  return !!key && req.headers['x-loadtest-key'] === key;
};

// Rate limiting: only failed requests count (200 per minute per IP), so busy-but-healthy
// traffic from a shared office IP is never blocked. Skips OPTIONS and the SSE stream.
// Note: With trust proxy set to 1, we trust the reverse proxy's client IP.
const generalLimiter = failureRateLimiter({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000'),
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '200'),
  code: 'RATE_LIMIT_EXCEEDED',
  message: 'Server is busy. Please wait a moment and try again.',
  retryAfterS: Math.ceil(parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000') / 1000),
  skip: (req) =>
    req.method === 'OPTIONS' ||
    req.originalUrl.startsWith('/api/events/stream') ||
    isLoadTestBypass(req) ||
    isInternalLoadBurst(req),
});

// Auth endpoints: 50 failed attempts per 30 seconds per IP (brute-force guard).
const authLimiter = failureRateLimiter({
  windowMs: 30000,
  max: 50,
  code: 'AUTH_RATE_LIMIT',
  message: 'Too many authentication requests. Please wait a moment.',
  retryAfterS: 5,
  skip: (req) => req.method === 'OPTIONS' || isLoadTestBypass(req) || isInternalLoadBurst(req),
});

// Apply general limiter to all routes (OPTIONS already handled above)
app.use(generalLimiter);

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve static files (for test page) - handle both dev and production paths
const publicPath = path.join(__dirname, '../public');
const publicPathAlt = path.join(__dirname, '../../public');
if (fs.existsSync(publicPath)) {
  app.use(express.static(publicPath));
  console.log(`[Server] Serving static files from: ${publicPath}`);
} else if (fs.existsSync(publicPathAlt)) {
  app.use(express.static(publicPathAlt));
  console.log(`[Server] Serving static files from: ${publicPathAlt}`);
} else {
  console.warn('[Server] Public directory not found, static files not served');
}

// Serve uploads directory for attachments
const uploadsPath = path.join(__dirname, '../uploads');
const uploadsPathAlt = path.join(__dirname, '../../uploads');
const activeUploadsPath = fs.existsSync(uploadsPath)
  ? uploadsPath
  : fs.existsSync(uploadsPathAlt)
    ? uploadsPathAlt
    : (fs.mkdirSync(uploadsPathAlt, { recursive: true }), uploadsPathAlt);

app.use('/uploads', (req, _res, next) => {
  (req as any).uploadsRoot = activeUploadsPath;
  next();
});
app.use('/uploads', express.static(activeUploadsPath));
app.use('/uploads', legacyUploadFallback);
console.log(`[Server] Serving uploads from: ${activeUploadsPath}`);

// API Documentation
try {
  const swaggerPath = path.join(__dirname, '../swagger.yaml');
  const swaggerDocument = yaml.load(fsSync.readFileSync(swaggerPath, 'utf8')) as object;
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
} catch (error) {
  console.warn('Swagger documentation not found, skipping...');
}

// Root endpoint - show API information
app.get('/', (req, res) => {
  res.json({
    message: 'TaskFlow Backend API',
    version: '1.0.0',
    status: 'running',
    timestamp: new Date().toISOString(),
    endpoints: {
      health: 'GET /health',
      routes: 'GET /api/routes',
      auth: {
        login: 'POST /api/auth/login',
        signup: 'POST /api/auth/signup',
      },
      api: {
        users: 'GET /api/users',
        departments: 'GET /api/departments',
        tasks: 'GET /api/tasks',
        dashboard: 'GET /api/dashboard',
        personalTasks: 'GET /api/personal-tasks',
      },
    },
    documentation: '/api/docs',
  });
});

// Health check endpoint
// Identifies the running build so a deploy can be verified (stale dist / skipped prisma generate).
const BUILD_COMMIT = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'unknown';
  }
})();
const STARTED_AT = new Date().toISOString();

app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    commit: BUILD_COMMIT,
    startedAt: STARTED_AT,
    prismaClientCurrent: typeof (prisma as any).reminderInstance?.count === 'function',
    cache: moduleReadCache.getStats(),
  });
});

// API root endpoint
app.get('/api', (req, res) => {
  res.json({
    message: 'ApprovaX360 API',
    version: '1.0.0',
    status: 'running',
    timestamp: new Date().toISOString(),
    endpoints: {
      health: 'GET /api/health',
      routes: 'GET /api/routes',
      auth: {
        login: 'POST /api/auth/login',
        signup: 'POST /api/auth/signup',
      },
      tasks: 'GET /api/tasks',
      dashboard: 'GET /api/dashboard',
      momentum:
        'GET /api/momentum/health (public), GET /api/momentum/me, GET /api/momentum/config, PUT /api/momentum/config (admin)',
    },
  });
});

// API health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// CORS test endpoint - simple GET to verify CORS works
app.get('/api/test-cors', (req, res) => {
  const origin = req.headers.origin;
  console.log(`[CORS Test] Request from origin: ${origin}`);
  res.json({ 
    message: 'CORS is working!',
    origin: origin,
    timestamp: new Date().toISOString(),
    corsHeaders: {
      'Access-Control-Allow-Origin': res.getHeader('Access-Control-Allow-Origin'),
      'Access-Control-Allow-Credentials': res.getHeader('Access-Control-Allow-Credentials'),
    }
  });
});

// NOTE: The previous `POST /api/test-signup` (unauthenticated public user
// creation) and `POST /api/seed` (HTTP-triggered DB seed) endpoints were
// removed for security reasons. Use `npm run seed` from the host machine
// for one-off seeding, and the proper `/api/auth/signup` route for users.

// Route verification endpoint (for debugging)
app.get('/api/routes', (req, res) => {
  res.json({
    routes: [
      '/api/auth',
      '/api/users',
      '/api/departments',
      '/api/tasks',
      '/api/admin/templates',
      '/api/dashboard',
      '/api/documents',
      '/api/settings',
      '/api/personal-tasks',
    ],
    timestamp: new Date().toISOString(),
  });
});

// API routes
// Key-protected diagnostics; failed key attempts count toward the brute-force limiter.
app.use('/api/ops', authLimiter, opsLogsRoutes);
// Batched location uploads use the background pool, away from interactive writes.
app.use('/api/attendance/sync', (_req, _res, next) => runOnHeavyPool(() => next()));
// Stopped/busy reads become 503 so the client can retry once the pool is free.
app.use('/api', queryGuardResponseMiddleware);
// Writes get their own connection pool so they never queue behind reads.
app.use('/api', (req, _res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.path === '/attendance/sync') return next();
  return runOnWritePool(() => next());
});
// Mobile sync safety checkpoints (idempotency, conflict guard, user-wise audit log)
app.use('/api', mobileSyncGuard);
// Real-time SSE post-mutation event bridge
app.use('/api', sseEventMiddleware);
app.use('/api/events', eventRoutes);
app.use('/api/mobile-audit', mobileAuditRoutes);
// Apply more lenient limiter to auth routes (user switching)
app.use('/api/auth', authLimiter);
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/access-rights', accessRightsRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/approvals', approvalAttentionRoutes);
app.use('/api/workspace', workspaceRoutes);
app.use('/api/subtasks', subtaskRoutes);
app.use('/api/admin/templates', approvalTemplateRoutes);
app.use('/api/admin', adminLoadTestRoutes);
app.use('/api/dashboard', dashboardRoutes);
// Org-wide executive aggregates run on the heavy pool, away from per-user requests.
app.use('/api/executive', (_req, _res, next) => runOnHeavyPool(() => next()), executiveRoutes);
app.use('/api/user-dashboard', userDashboardRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/meetings', meetingRoutes);
app.use('/api/calendar-sync', calendarSyncRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/projects', projectPermissionRoutes); // Project permissions routes
app.use('/api/task-folders', taskFolderRoutes);
app.use('/api/task-folders', folderPermissionRoutes); // Folder permissions routes
app.use('/api/notifications', notificationRoutes);
app.use('/api/organizations', organizationRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/super-admin/subscription-plans', subscriptionPlanRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/reminders', reminderRoutes);
app.use('/api/bank-holidays', bankHolidaysRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/cheques', chequeRoutes);
app.use('/api/workflow-templates', workflowTemplateRoutes);
app.use('/api/vendors', vendorRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/broadcasts', broadcastRoutes);
app.use('/api/infodesk', infodeskRoutes);
app.use('/api/notes', notesRoutes);
app.use('/api/erne', erneRoutes);
app.use('/api/momentum', momentumRoutes);
app.use('/api/my-rhythm', personalRhythmRoutes);
app.use('/api/pcs', pcsRoutes);
app.use('/api/snag', snagRoutes);
app.use('/api/mail-packages', mailPackageRoutes);
app.use('/api/recruitment', recruitmentRoutes);
app.use('/api/app-releases', appReleaseRoutes);
app.use('/api/gmail', gmailRoutes);
app.use('/api/interview-response', interviewResponseRoutes);
// Register personal tasks routes - FORCE REBUILD v2
console.log('[Server] About to register personal tasks routes...');
app.use('/api/personal-tasks', (req, res, next) => {
  console.log(`[Server] Personal tasks route matched: ${req.method} ${req.originalUrl}`);
  next();
}, personalTaskRoutes);
console.log('✅ Personal tasks routes registered at /api/personal-tasks (v2)');

// Error handling middleware - MUST set CORS headers before sending error response
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  // Set CORS headers even on errors
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  
  if (err?.name === 'MulterError') {
    console.warn(`[Upload] rejected ${req.method} ${req.originalUrl}: ${err.code}`);
    if (!res.headersSent) {
      res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        error:
          err.code === 'LIMIT_FILE_SIZE'
            ? 'Each attachment must be 2 MB or less.'
            : `Upload rejected: ${err.message}`,
        code: err.code,
      });
    }
    return;
  }

  console.error('Error:', err.stack || err.message);
  
  // Only send response if headers haven't been sent
  if (!res.headersSent) {
    res.status(500).json({
      error: 'Something went wrong!',
      message: process.env.NODE_ENV === 'development' ? err.message : 'Internal server error',
    });
  }
});

// 404 handler - ignore favicon requests
app.use('*', (req, res) => {
  // Set CORS headers for 404 responses
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, Accept, Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  
  // Ignore favicon requests
  if (req.originalUrl === '/favicon.ico') {
    return res.status(204).end();
  }
  
  const availableRoutes = [
    'GET /',
    'GET /health',
    'GET /api/routes',
    'POST /api/auth/login',
    'POST /api/auth/signup',
    'GET /api/users',
    'GET /api/departments',
    'GET /api/tasks',
    'PATCH /api/tasks/:id',
    'GET /api/dashboard',
    'GET /api/personal-tasks',
    'POST /api/erne/parse',
    'POST /api/erne/create',
    'POST /api/erne/process-conversational',
    'POST /api/erne/confirm-conversational',
    'POST /api/erne/tts',
    'GET /api/erne/test',
  ];
  console.log(`[404] Available routes: ${availableRoutes.join(', ')}`);
  res.status(404).json({ 
    error: 'Route not found',
    method: req.method,
    path: req.originalUrl,
    availableRoutes,
    message: `The route ${req.method} ${req.originalUrl} was not found on this server.`,
    hint: 'Try GET / or GET /api/routes to see available endpoints'
  });
});

// Set up recurring tasks cron job
// Runs daily at 2:00 AM UTC (adjust timezone as needed)
cron.schedule('0 2 * * *', async () => {
  console.log('[Cron] Starting recurring tasks processing...');
  console.log('[Cron] Current time:', new Date().toISOString());
  try {
    const processResult = await processRecurringTasks();
    invalidateAllTaskCaches();
    console.log(
      `[Cron] Recurring tasks processed. Created ${processResult.createdCount} new instance(s); ` +
      `skipped ${processResult.skippedCount}, errors ${processResult.errorCount}, advanced ${processResult.advancedCount}.`
    );
  } catch (error: any) {
    console.error('[Cron] Error processing recurring tasks:', error);
    console.error('[Cron] Error stack:', error?.stack);
    console.error('[Cron] Error details:', JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
  }
}, {
  timezone: 'UTC'
});

// Set up overdue tasks cron job
// Runs daily at 3:00 AM UTC (after recurring tasks)
cron.schedule('0 3 * * *', async () => {
  console.log('[Cron] Starting overdue tasks update...');
  try {
    const updatedCount = await updateOverdueTasks(io);
    invalidateAllTaskCaches();
    console.log(`[Cron] Overdue tasks updated. Marked ${updatedCount} tasks as overdue.`);
  } catch (error) {
    console.error('[Cron] Error updating overdue tasks:', error);
  }
}, {
  timezone: 'UTC'
});

// Set up reminder processing cron job
// Runs once daily at 2:00 AM UTC (every 24 hours)
// 02:15 UTC = 07:45 IST — per-user caches are warm before the 8 AM logins.
cron.schedule(
  '15 2 * * *',
  () => warmActiveUserCaches('morning').catch((err: any) => {
    console.warn('[user-warm] morning warm failed:', err?.message || err);
  }),
  { timezone: 'UTC' },
);

cron.schedule('0 2 * * *', async () => {
  console.log('[Cron] Starting reminder processing...');
  try {
    const result = await processReminders(io);
    invalidateAllTaskCaches();
    console.log(`[Cron] Reminders processed. Sent ${result.sent} reminders, ${result.errors} errors.`);
  } catch (error) {
    console.error('[Cron] Error processing reminders:', error);
  }
}, {
  timezone: 'UTC'
});

// Daily execution snapshot for Momentum Field analytics
// Runs at 00:15 UTC — captures previous day's metrics
cron.schedule('15 0 * * *', async () => {
  console.log('[Cron] Starting daily execution snapshot...');
  try {
    const result = await computeDailySnapshots();
    console.log(`[Cron] Snapshots complete — ${result.orgs} orgs, ${result.depts} departments.`);
    const personalCount = await computePersonalSnapshots();
    console.log(`[Cron] Personal snapshots complete — ${personalCount} users.`);
  } catch (error) {
    console.error('[Cron] Error computing daily snapshots:', error);
  }
}, {
  timezone: 'UTC'
});

registerCalendarSyncCrons();

// Snag points per user for the morning mail — refreshed nightly at 21:00 UTC (02:30 IST).
cron.schedule('0 21 * * *', async () => {
  try {
    const res = await refreshSnagDailyCounts();
    console.log(`[Cron] Snag counts refreshed — ${res.users} user(s) with snag points`);
  } catch (error) {
    console.error('[Cron] Snag counts refresh error:', error);
  }
}, {
  timezone: 'UTC'
});
void ensureSnagDailyCounts().catch((err) => console.error('[SnagCounts] Initial fill failed', err));

// Mail packages: seed default Morning package, then check every minute whether a package is due.
void seedMorningMailPackages()
  .then((n) => {
    if (n > 0) console.log(`[MailPackage] Seeded Morning package for ${n} organisation(s)`);
  })
  .catch((err) => console.error('[MailPackage] Seed failed', err));

cron.schedule('* * * * *', async () => {
  try {
    await tickMailPackages();
  } catch (error) {
    console.error('[Cron] Mail package tick error:', error);
  }
}, {
  timezone: 'UTC'
});

// Attendance selfies are kept for 7 days.
const runAttendancePhotoMaintenance = async () => {
  try {
    const { deleted, uploaded } = await maintainAttendancePhotos();
    if (deleted || uploaded) console.log(`[Cron] Attendance selfies — deleted ${deleted}, uploaded ${uploaded}`);
  } catch (error) {
    console.error('[Cron] Attendance selfie maintenance error:', error);
  }
};
cron.schedule('20 * * * *', runAttendancePhotoMaintenance, { timezone: 'UTC' });
setTimeout(() => void runOnHeavyPool(runAttendancePhotoMaintenance), 2 * 60 * 1000).unref();

// Recover stuck Momentum award claims (claim without confirmed signal).
// Runs every 15 minutes; no-op when the claim collection is empty.
cron.schedule('*/15 * * * *', async () => {
  try {
    const result = await reconcilePendingAwardClaims({ olderThanMs: 60_000, limit: 200 });
    if (result.scanned > 0) {
      console.log(
        `[Cron] Momentum award reconcile — scanned ${result.scanned}, completed ${result.completed}, failed ${result.failed}`
      );
    }
  } catch (error) {
    console.error('[Cron] Momentum award reconcile error:', error);
  }
}, {
  timezone: 'UTC'
});

// ❌ DISABLED: Dev mode initialization removed
// Recurring tasks should only be created by the cron job (runs daily at 2:00 AM UTC)
// If you need to test recurring tasks in development, use the manual trigger endpoint:
// POST /api/tasks/dev/trigger-recurring-tasks
// 
// if (process.env.NODE_ENV === 'development') {
//   console.log('[Dev] Running initial recurring tasks check...');
//   processRecurringTasks().then(count => {
//     console.log(`[Dev] Initial check complete. Created ${count} instances.`);
//   }).catch(err => {
//     console.error('[Dev] Error in initial recurring tasks check:', err);
//   });
//
//   console.log('[Dev] Running initial overdue tasks check...');
//   updateOverdueTasks(io).then(count => {
//     console.log(`[Dev] Initial overdue check complete. Updated ${count} tasks.`);
//   }).catch(err => {
//     console.error('[Dev] Error in initial overdue tasks check:', err);
//   });
//
//   console.log('[Dev] Running initial reminder check...');
//   processReminders(io).then(result => {
//     console.log(`[Dev] Initial reminder check complete. Sent ${result.sent} reminders.`);
//   }).catch(err => {
//     console.error('[Dev] Error in initial reminder check:', err);
//   });
// }

// Start server
const startServer = async () => {
  try {
    // Log all registered routes
    console.log('\n📋 Registered API Routes:');
    console.log('  - /api/auth');
    console.log('  - /api/users');
    console.log('  - /api/departments');
    console.log('  - /api/tasks');
    console.log('  - /api/admin/templates');
    console.log('  - /api/dashboard');
    console.log('  - /api/documents');
    console.log('  - /api/settings');
    console.log('  - /api/projects');
    console.log('  - /api/task-folders');
    console.log('  - /api/personal-tasks ✅');
    console.log('  - /api/erne ✅');
    console.log('  - Recurring tasks cron job: Daily at 2:00 AM UTC 🔄');
    console.log('  - Overdue tasks cron job: Daily at 3:00 AM UTC ⏰');
    console.log('  - Mail packages cron: every minute (admin schedule) ✉️');
    console.log('');
    
    // Clean up any process using the port before starting
    await killProcessOnPort(PORT);
    
    httpServer.listen(PORT, () => {
      console.log(`🚀 Nagrik TaskFlow Server running on port ${PORT}`);
      console.log(`📚 API Documentation available at http://localhost:${PORT}/api/docs`);
      console.log(`🔒 Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`🔗 Test personal tasks route: http://localhost:${PORT}/api/personal-tasks/test`);
      console.log(`🔔 Socket.IO server initialized`);

      // Shared tab + lookup read cache: Plan B on cold miss, Plan A on hits.
      const cacheStats = moduleReadCache.getStats();
      console.log(
        `[module-cache] ready (empty=${moduleReadCache.isEmpty} size=${cacheStats.size} log=logs/module-read-cache.log)`,
      );
      startQueryGuardWatchdog();

      // Phase 2: boot-warm slim users/projects/depts + idle Mongo ping/re-warm.
      void runOnHeavyPool(() => startLookupWarmAndIdleKeepAlive()).catch((err: any) => {
        console.warn('[lookup-warm] start failed:', err?.message || err);
      });

      // Refill per-user counts after a restart so the first logins are not cold.
      const bootWarm = setTimeout(() => {
        void runOnHeavyPool(() => warmActiveUserCaches('boot')).catch((err: any) => {
          console.warn('[user-warm] boot warm failed:', err?.message || err);
        });
      }, 90_000);
      if (typeof bootWarm.unref === 'function') bootWarm.unref();

      void ensureDefaultFlags().catch((err: any) => {
        console.warn('[flags] ensure defaults failed:', err?.message || err);
      });

      void ensureLoadTestUsers().catch((err: any) => {
        console.warn('[load-test-users] seed failed:', err?.message || err);
      });

      // Warm frequently used ERNE TTS responses in background.
      void prewarmElevenLabsCache().catch((err: any) => {
        console.warn('[ElevenLabs] Cache prewarm failed:', err?.message || err);
      });
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

if (require.main === module) {
  startServer();
}

export { app };
