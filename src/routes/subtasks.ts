import express from 'express';
import {
  createSubtask,
  getSubtasks,
  getSubtask,
  updateSubtask,
  deleteSubtask,
  addDependency,
  removeDependency,
  addComment,
  updateComment,
  deleteComment,
  getMySubtasks,
  reorderSubtasks,
  getCriticalPath,
  checkDeadlocks,
  rebaselineSubtask,
  setSubtaskScheduleMode
} from '../controllers/subtaskController';
import {
  createChecklistItem,
  getChecklistItems,
  updateChecklistItem,
  deleteChecklistItem,
  reorderChecklistItems,
  bulkUpdateChecklistItems
} from '../controllers/subtaskChecklistController';
import {
  getSubtaskAttachments,
  uploadSubtaskAttachment,
  deleteSubtaskAttachment,
  serveSubtaskAttachmentFile,
} from '../controllers/subtaskAttachmentController';
import {
  submitSubtaskForReview,
  approveSubtask,
  requestSubtaskChanges,
  getPendingReviewSubtasks
} from '../controllers/subtaskReviewController';
import { authenticateToken } from '../middleware/auth';
import { upload } from '../controllers/uploadController';

const router = express.Router();

// All routes require authentication
router.use(authenticateToken);

// My subtasks
router.get('/my-subtasks', getMySubtasks);
router.get('/pending-review', getPendingReviewSubtasks);

// Parent task subtasks
router.post('/tasks/:parentTaskId/subtasks', createSubtask);
router.get('/tasks/:parentTaskId/subtasks', getSubtasks);
router.put('/tasks/:parentTaskId/reorder', reorderSubtasks);
router.get('/tasks/:parentTaskId/critical-path', getCriticalPath);
router.get('/tasks/:parentTaskId/deadlocks', checkDeadlocks);

// Individual subtask
router.get('/:id', getSubtask);
router.put('/:id', updateSubtask);
router.delete('/:id', deleteSubtask);

// Re-baseline & schedule mode
router.post('/:id/rebaseline', rebaselineSubtask);
router.post('/:id/schedule-mode', setSubtaskScheduleMode);

// Review endpoints
router.post('/:id/submit-for-review', submitSubtaskForReview);
router.post('/:id/approve', approveSubtask);
router.post('/:id/request-changes', requestSubtaskChanges);

// Dependencies
router.post('/:id/dependencies', addDependency);
router.delete('/:id/dependencies/:dependencyId', removeDependency);

// Comments
router.post('/:id/comments', addComment);
router.put('/:id/comments/:commentId', updateComment);
router.delete('/:id/comments/:commentId', deleteComment);

// Checklist
router.post('/:subtaskId/checklist', createChecklistItem);
router.get('/:subtaskId/checklist', getChecklistItems);
router.patch('/:subtaskId/checklist/bulk', bulkUpdateChecklistItems);
router.patch('/:subtaskId/checklist/:itemId', updateChecklistItem);
router.delete('/:subtaskId/checklist/:itemId', deleteChecklistItem);
router.put('/:subtaskId/checklist/reorder', reorderChecklistItems);

// Attachments
router.get('/:subtaskId/attachments', getSubtaskAttachments);
router.get('/:subtaskId/attachments/:attachmentId/file', serveSubtaskAttachmentFile);
router.post('/:subtaskId/attachments', upload.single('file'), uploadSubtaskAttachment);
router.delete('/:subtaskId/attachments/:attachmentId', deleteSubtaskAttachment);

export default router;
