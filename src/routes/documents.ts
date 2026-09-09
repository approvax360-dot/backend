import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { tenantPipeline } from '../middleware/authPipeline';
import {
  getFoldersByProject,
  getFolderById,
  createFolder,
  updateFolder,
  deleteFolder,
} from '../controllers/documentFolderController';
import {
  getDocumentsByProjectAndType,
  getDocumentsByFolder,
  getDocumentById,
  createDocument,
  updateDocument,
  submitDocument,
  approveDocument,
  addDocumentComment,
  respondToInvitation,
  getMyInvitations,
  getInvitationDetails,
  acknowledgeAgendaItem,
  generateTasksForDocument,
  bulkGenerateTasks,
  getMeetingSeries,
  getCarryForwardCandidates,
  getPreReadContext,
  getSeriesMeetings,
  getDocumentVersions,
  getDocumentVersionDetail,
  getMeetingIntelligence,
  updateMeetingPhase,
  patchAgendaItemSession,
  finishMeeting,
  createSessionActionItem,
  updateSessionActionItem,
  deleteSessionActionItem,
  createSessionTopic,
  getSessionContext,
  patchSessionTaskReviews,
  postParkingLotItem,
  deleteParkingLotItem,
  promoteParkingLotItemHandler,
} from '../controllers/documentController';
import {
  getDocumentTypes,
  getDocumentTypeById,
} from '../controllers/documentTypeController';

const router = Router();

// All routes require authentication
router.use(authenticate);

// Document Type routes
router.get('/types', getDocumentTypes);
router.get('/types/:id', getDocumentTypeById);

// Folder routes
router.get('/folders/project/:projectId', getFoldersByProject);
router.get('/folders/:id', getFolderById);
router.post('/folders', createFolder);
router.put('/folders/:id', updateFolder);
router.delete('/folders/:id', deleteFolder);

// Document routes
router.get('/project/:projectId/type/:documentTypeId', getDocumentsByProjectAndType);
router.get('/type/:documentTypeId', getDocumentsByProjectAndType); // Allow fetching without project
router.get('/folders/:folderId/documents', getDocumentsByFolder); // Legacy route
// Handle /templates route before /:id to prevent matching "templates" as an ID
router.get('/templates', (req, res) => {
  res.status(404).json({ error: 'Document templates route not found. Use /admin/templates for approval templates.' });
});
router.get('/invitations', getMyInvitations);
router.get('/:id', getDocumentById);
router.post('/', createDocument);
router.put('/:id', updateDocument);
router.post('/:id/submit', submitDocument);
router.post('/:id/approve', ...tenantPipeline, approveDocument);
router.post('/:id/generate-tasks', generateTasksForDocument);
router.post('/:id/comments', addDocumentComment);
router.get('/:documentId/invitation', getInvitationDetails);
router.post('/:documentId/invitation/respond', respondToInvitation);
router.post('/agenda-items/:itemId/acknowledge', acknowledgeAgendaItem);
router.post('/bulk-generate-tasks', bulkGenerateTasks);

// === Phase 1: Recurrence / Series / Carry-forward endpoints ===
router.get('/:id/series', getMeetingSeries);
router.get('/:documentId/carry-forward-candidates', getCarryForwardCandidates);

// === Live meeting session ===
router.patch('/:id/meeting-phase', updateMeetingPhase);
router.patch('/agenda-items/:itemId/session', patchAgendaItemSession);
router.post('/:id/session-topics', createSessionTopic);
router.post('/:id/session-actions', createSessionActionItem);
router.patch('/session-actions/:itemId', updateSessionActionItem);
router.delete('/session-actions/:itemId', deleteSessionActionItem);
router.get('/:id/session-context', getSessionContext);
router.patch('/:id/session-task-reviews', patchSessionTaskReviews);
router.post('/:id/parking-lot', postParkingLotItem);
router.post('/:id/parking-lot/:itemId/promote', promoteParkingLotItemHandler);
router.delete('/:id/parking-lot/:itemId', deleteParkingLotItem);
router.post('/:id/finish-meeting', finishMeeting);

// === Phase 2.1: Pre-read, series listing, versioning ===
router.get('/:id/preread', getPreReadContext);
router.get('/series/:seriesId/meetings', getSeriesMeetings);
router.get('/:id/versions', getDocumentVersions);
router.get('/:id/versions/:versionId', getDocumentVersionDetail);

// === Phase 2.2: Meeting intelligence (rule-based today, pluggable to AI later) ===
router.get('/:id/intelligence', getMeetingIntelligence);

export default router;
