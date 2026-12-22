import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { authenticate } from '../middleware/auth';
import { requireFeature } from '../middleware/featureAccess';
import { tenantPipeline } from '../middleware/authPipeline';
import { getMyTaskPrefs, updateMyTaskPrefs } from '../controllers/taskPrefsController';
import {
  createTask,
  getTasks,
  getTaskById,
  forwardTask,
  completeTask,
  approveTask,
  rejectTask,
  updateTask,
  updateTaskStatus,
  getApprovalBucket,
  getTaskCounts,
  addComment,
  updateComment,
  deleteComment,
  getResubmissionTasks,
  resubmitTask,
  getTaskTimeline,
  getTaskApprovers,
  getTaskAttachments,
  uploadAttachment,
  deleteAttachment,
  serveTaskAttachmentFile,
  getWaitingOnTasks,
  exportTasks,
  importTasks,
  downloadTaskTemplate,
  notifyMentions,
  deleteTask,
  testRecurringTasks,
  stopRecurringTask,
  syncChecklistToChildren,
  recoverDeletedRecurringParents,
  softDeleteRecurringTask,
  restoreRecurringTask,
  resetAllRecurringTasks,
  forceStopAllRecurringTasks,
  getReminderDiagnostics,
  getTasksNeedingApprovalManagement,
  replaceUserInTasks,
  replaceUserInApprovals,
  getInactiveUsersWithCounts,
  addOrOverrideApprovers,
  adminOverrideApproval,
  duplicateTask,
  reviewSubtasks,
  cleanupDuplicateInstances,
} from '../controllers/taskController';
import { getTaskSummary } from '../controllers/taskSummaryController';
import { getTaskWorkspace } from '../controllers/taskWorkspaceController';
import {
  getChecklistItems,
  createChecklistItem,
  updateChecklistItem,
  deleteChecklistItem,
  bulkUpdateChecklistItems,
} from '../controllers/checklistController';
import {
  acknowledgeReminder,
  getReminderHistory,
  updateReminderSettings,
} from '../controllers/reminderController';
import {
  requestDueDateChange,
  getDueDateChangeRequests,
  approveDueDateChangeRequest,
  rejectDueDateChangeRequest,
} from '../controllers/taskController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Configure multer for file uploads with 2MB limit
const uploadsRoot = path.join(__dirname, '../../uploads');

// Ensure uploads directory exists
if (!fs.existsSync(uploadsRoot)) {
  fs.mkdirSync(uploadsRoot, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const taskId = req.params.taskId || req.params.id || 'general';
    const taskDir = path.join(uploadsRoot, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    cb(null, taskDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path.basename(file.originalname, ext);
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${baseName}-${uniqueSuffix}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 2 * 1024 * 1024, // 2MB limit
  },
});

// Configure multer for Excel import (increase limit to 10MB)
const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/excel',
    ];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel files (.xlsx, .xls) are allowed'));
    }
  },
});

router.get('/counts', getTaskCounts);
router.get('/preferences', getMyTaskPrefs);
router.put('/preferences', updateMyTaskPrefs);
router.get('/summary', ...tenantPipeline, getTaskSummary);
router.get('/reminder-diagnostics', getReminderDiagnostics);
router.get('/approval/bucket', requireFeature('approval_bucket'), ...tenantPipeline, getApprovalBucket);
// Approval Management Routes (Admin only)
router.get('/admin/approval-management', getTasksNeedingApprovalManagement);
router.post('/admin/replace-user-tasks', replaceUserInTasks);
router.post('/admin/replace-user-approvals', replaceUserInApprovals);
router.get('/admin/inactive-users', getInactiveUsersWithCounts);
router.get('/resubmission', getResubmissionTasks);
router.get('/waiting-on', getWaitingOnTasks);
router.get('/export', exportTasks);
router.get('/import/template', downloadTaskTemplate);
router.post('/test-recurring', testRecurringTasks);
router.post('/cleanup-duplicate-instances', cleanupDuplicateInstances); // Admin-only: Cleanup duplicate instances created today
router.post('/recover-deleted-parents', recoverDeletedRecurringParents); // Admin-only recovery endpoint
router.post('/recurring/reset-all', resetAllRecurringTasks); // Admin-only: Soft delete all recurring tasks
router.post('/recurring/force-stop-all', forceStopAllRecurringTasks); // Admin-only: HARD STOP all recurring tasks (destructive)
router.post('/:id/stop-recurring', stopRecurringTask);
router.post('/:id/sync-checklist-to-children', syncChecklistToChildren);
router.post('/:id/recurring/soft-delete', softDeleteRecurringTask); // Admin-only: Soft delete single recurring task
router.post('/:id/recurring/restore', restoreRecurringTask); // Admin-only: Restore soft-deleted recurring task
router.get('/', getTasks);
// Specific routes must come before /:id route
router.get('/:id/workspace', ...tenantPipeline, getTaskWorkspace);
router.get('/:id/timeline', getTaskTimeline);
router.get('/:id/approvers', getTaskApprovers);
router.post('/:id/approvers', addOrOverrideApprovers);
router.post('/:id/approvers/override', adminOverrideApproval);
router.get('/:id/attachments', getTaskAttachments);
router.get('/:id/attachments/:attachmentId/file', serveTaskAttachmentFile);
router.get('/:taskId/attachments/:attachmentId/file', serveTaskAttachmentFile);
router.get('/:id/reminder-history', getReminderHistory);
// Checklist routes - MUST come before /:id to avoid route conflicts
// Bulk update route must come before individual item routes to avoid route conflicts
router.get('/:taskId/checklist', getChecklistItems);
router.post('/:taskId/checklist', createChecklistItem);
router.patch('/:taskId/checklist/bulk', bulkUpdateChecklistItems);
router.patch('/:taskId/checklist/:itemId', updateChecklistItem);
router.delete('/:taskId/checklist/:itemId', deleteChecklistItem);
router.get('/:id', getTaskById);
router.post('/', createTask);
// PATCH routes - specific routes must come before general /:id route
router.patch('/:id/status', updateTaskStatus); // Status-specific update
router.patch('/:id', updateTask); // General task update (dates, assignee, etc.) - must be last
router.post('/:id/forward', forwardTask);
router.post('/:id/complete', completeTask);
router.post('/:id/review-subtasks', reviewSubtasks);
router.post('/:id/approve', ...tenantPipeline, approveTask);
router.post('/:id/reject', ...tenantPipeline, rejectTask);
router.post('/:id/resubmit', resubmitTask);
router.post('/:id/duplicate', duplicateTask);
router.post('/:id/comments', addComment);
router.put('/:id/comments/:commentId', updateComment);
router.delete('/:id/comments/:commentId', deleteComment);
router.post('/:id/comments/mentions', notifyMentions);
router.post('/:id/acknowledge-reminder', acknowledgeReminder);
router.put('/:id/reminder-settings', updateReminderSettings);

// Due date change request routes
router.post('/:id/request-due-date-change', requestDueDateChange);
router.get('/:id/due-date-change-requests', getDueDateChangeRequests);
router.post('/:id/due-date-change-requests/:requestId/approve', ...tenantPipeline, approveDueDateChangeRequest);
router.post('/:id/due-date-change-requests/:requestId/reject', ...tenantPipeline, rejectDueDateChangeRequest);
router.post('/import', excelUpload.single('file'), importTasks);
router.post('/:id/attachments', upload.single('file'), uploadAttachment);
router.post('/:taskId/attachments', upload.single('file'), uploadAttachment); // Alternative route format
router.delete('/:id/attachments/:attachmentId', deleteAttachment);
router.delete('/:taskId/attachments/:attachmentId', deleteAttachment); // Alternative route format
router.delete('/:id', deleteTask); // Delete task (must be after specific routes but before PATCH)

export default router;
