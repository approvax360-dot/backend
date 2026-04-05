import { Router } from 'express';
import { authenticate } from '../middleware/auth';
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
  getInvitationDetails,
  acknowledgeAgendaItem,
  generateTasksForDocument,
  bulkGenerateTasks,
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
router.get('/:id', getDocumentById);
router.post('/', createDocument);
router.put('/:id', updateDocument);
router.post('/:id/submit', submitDocument);
router.post('/:id/approve', approveDocument);
router.post('/:id/generate-tasks', generateTasksForDocument);
router.post('/:id/comments', addDocumentComment);
router.get('/:documentId/invitation', getInvitationDetails);
router.post('/:documentId/invitation/respond', respondToInvitation);
router.post('/agenda-items/:itemId/acknowledge', acknowledgeAgendaItem);
router.post('/bulk-generate-tasks', bulkGenerateTasks);

export default router;
