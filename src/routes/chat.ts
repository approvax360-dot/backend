import express from 'express';
import {
  getConversations,
  createConversation,
  getConversation,
  getMessages,
  sendMessage,
  markAsRead,
  addReaction,
  updateConversation,
  addParticipant,
  removeParticipant,
  searchUsers,
  snoozeConversation,
} from '../controllers/chatController';
import { authenticate } from '../middleware/auth';

const router = express.Router();

// All routes require authentication
router.use(authenticate);

// Conversation routes
router.get('/conversations', getConversations);
router.post('/conversations', createConversation);
router.get('/conversations/:id', getConversation);
router.put('/conversations/:id', updateConversation);
router.post('/conversations/:id/snooze', snoozeConversation);

// Message routes
router.get('/conversations/:id/messages', getMessages);
router.post('/conversations/:id/messages', sendMessage);
router.post('/messages/:id/read', markAsRead);
router.post('/messages/:id/reactions', addReaction);

// Participant routes
router.post('/conversations/:id/participants', addParticipant);
router.delete('/conversations/:id/participants/:userId', removeParticipant);

// Search
router.get('/users/search', searchUsers);

export default router;

