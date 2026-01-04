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
  getMySubtasks,
  reorderSubtasks
} from '../controllers/subtaskController';
import { authenticateToken } from '../middleware/auth';

const router = express.Router();

// All routes require authentication
router.use(authenticateToken);

// My subtasks
router.get('/my-subtasks', getMySubtasks);

// Parent task subtasks
router.post('/tasks/:parentTaskId/subtasks', createSubtask);
router.get('/tasks/:parentTaskId/subtasks', getSubtasks);
router.put('/tasks/:parentTaskId/reorder', reorderSubtasks);

// Individual subtask
router.get('/:id', getSubtask);
router.put('/:id', updateSubtask);
router.delete('/:id', deleteSubtask);

// Dependencies
router.post('/:id/dependencies', addDependency);
router.delete('/:id/dependencies/:dependencyId', removeDependency);

// Comments
router.post('/:id/comments', addComment);

export default router;


