import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  listNotes,
  getNote,
  createNote,
  updateNote,
  deleteNote,
  updateNoteItem,
} from '../controllers/notesController';

const router = Router();

router.use(authenticate);

router.get('/', listNotes);
router.post('/', createNote);
router.get('/:id', getNote);
router.patch('/:id', updateNote);
router.delete('/:id', deleteNote);
router.patch('/:id/items/:itemId', updateNoteItem);

export default router;
