import { Response } from 'express';
import { randomUUID } from 'crypto';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';

const ITEM_INCLUDE = {
  assignee: { select: { id: true, name: true, email: true } },
  task: { select: { id: true, title: true, status: true } },
} as const;

const NOTE_INCLUDE = {
  items: {
    orderBy: { position: 'asc' as const },
    include: ITEM_INCLUDE,
  },
};

const PREVIEW_INCLUDE = {
  items: {
    orderBy: { position: 'asc' as const },
    select: {
      id: true,
      text: true,
      type: true,
      completed: true,
    },
  },
};

const parseUtcDate = (value: unknown): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') {
    const datePart = value.includes('T') ? value.split('T')[0] : value;
    const [year, month, day] = datePart.split('-').map(Number);
    if (year && month && day) {
      return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    }
  }
  try {
    const d = new Date(value as string | number | Date);
    if (Number.isNaN(d.getTime())) return null;
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
  } catch {
    return null;
  }
};

const noteOwnerWhere = (req: AuthRequest) => {
  const where: { createdById: string; organizationId?: string } = {
    createdById: req.user!.userId,
  };
  if (req.user?.organizationId) {
    where.organizationId = req.user.organizationId;
  }
  return where;
};

const loadOwnedNote = async (req: AuthRequest, id: string) => {
  return prisma.note.findFirst({
    where: { id, ...noteOwnerWhere(req) },
    include: NOTE_INCLUDE,
  });
};

type IncomingItem = {
  id?: string;
  text?: string;
  type?: string;
  completed?: boolean;
  assigneeId?: string | null;
  dueDate?: string | Date | null;
  taskId?: string | null;
  position?: number;
};

const normalizeItemType = (type: unknown): string =>
  type === 'checklist' ? 'checklist' : 'text';

const syncItems = async (noteId: string, incoming: IncomingItem[]) => {
  const existing = await prisma.noteItem.findMany({ where: { noteId } });
  const existingById = new Map(existing.map((item) => [item.id, item]));
  const keepIds = new Set<string>();

  const ordered = incoming.map((item, index) => ({
    ...item,
    position: typeof item.position === 'number' ? item.position : index,
  }));

  for (const item of ordered) {
    const id = item.id && typeof item.id === 'string' ? item.id : randomUUID();
    keepIds.add(id);
    const prev = existingById.get(id);
    const type = normalizeItemType(item.type ?? prev?.type);
    const isChecklist = type === 'checklist';

    const data = {
      text: typeof item.text === 'string' ? item.text : prev?.text ?? '',
      type,
      completed: isChecklist ? Boolean(item.completed ?? prev?.completed) : false,
      assigneeId: isChecklist
        ? (item.assigneeId === undefined ? prev?.assigneeId ?? null : item.assigneeId || null)
        : null,
      dueDate: isChecklist
        ? (item.dueDate === undefined ? prev?.dueDate ?? null : parseUtcDate(item.dueDate))
        : null,
      taskId: prev?.taskId ?? (item.taskId || null),
      position: item.position,
    };

    if (prev) {
      await prisma.noteItem.update({
        where: { id },
        data: {
          ...data,
          // Never unlink a converted task from a bulk save
          taskId: prev.taskId ?? data.taskId,
        },
      });
    } else {
      await prisma.noteItem.create({
        data: {
          id,
          noteId,
          ...data,
        },
      });
    }
  }

  const toDelete = existing.filter((item) => !keepIds.has(item.id)).map((item) => item.id);
  if (toDelete.length > 0) {
    await prisma.noteItem.deleteMany({
      where: { noteId, id: { in: toDelete } },
    });
  }
};

export const listNotes = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const notes = await prisma.note.findMany({
      where: noteOwnerWhere(req),
      include: PREVIEW_INCLUDE,
      orderBy: { updatedAt: 'desc' },
    });
    res.json(notes);
  } catch (error) {
    console.error('Failed to list notes', error);
    res.status(500).json({ error: 'Failed to load notes' });
  }
};

export const getNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const note = await loadOwnedNote(req, req.params.id);
    if (!note) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }
    res.json(note);
  } catch (error) {
    console.error('Failed to get note', error);
    res.status(500).json({ error: 'Failed to load note' });
  }
};

export const createNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title : '';
    const note = await prisma.note.create({
      data: {
        title,
        createdById: req.user!.userId,
        organizationId: req.user?.organizationId ?? null,
        items: {
          create: {
            text: '',
            type: 'text',
            position: 0,
          },
        },
      },
      include: NOTE_INCLUDE,
    });
    res.status(201).json(note);
  } catch (error) {
    console.error('Failed to create note', error);
    res.status(500).json({ error: 'Failed to create note' });
  }
};

export const updateNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const existing = await loadOwnedNote(req, req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    const { title, items } = req.body as { title?: string; items?: IncomingItem[] };

    if (Array.isArray(items)) {
      await syncItems(existing.id, items);
    }

    const note = await prisma.note.update({
      where: { id: existing.id },
      data: {
        ...(typeof title === 'string' ? { title } : {}),
        updatedAt: new Date(),
      },
      include: NOTE_INCLUDE,
    });

    res.json(note);
  } catch (error) {
    console.error('Failed to update note', error);
    res.status(500).json({ error: 'Failed to update note' });
  }
};

export const deleteNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const existing = await prisma.note.findFirst({
      where: { id: req.params.id, ...noteOwnerWhere(req) },
      select: { id: true },
    });
    if (!existing) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    await prisma.noteItem.deleteMany({ where: { noteId: existing.id } });
    await prisma.note.delete({ where: { id: existing.id } });
    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete note', error);
    res.status(500).json({ error: 'Failed to delete note' });
  }
};

export const updateNoteItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const note = await prisma.note.findFirst({
      where: { id: req.params.id, ...noteOwnerWhere(req) },
      select: { id: true },
    });
    if (!note) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    const item = await prisma.noteItem.findFirst({
      where: { id: req.params.itemId, noteId: note.id },
    });
    if (!item) {
      res.status(404).json({ error: 'Note item not found' });
      return;
    }

    const { text, type, completed, assigneeId, dueDate, taskId } = req.body as IncomingItem;
    const nextType = type === undefined ? item.type : normalizeItemType(type);
    const isChecklist = nextType === 'checklist';

    let nextTaskId = item.taskId;
    if (typeof taskId === 'string' && taskId && !item.taskId) {
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { id: true, creatorId: true, organizationId: true },
      });
      if (!task) {
        res.status(404).json({ error: 'Task not found' });
        return;
      }
      if (req.user?.organizationId && task.organizationId && task.organizationId !== req.user.organizationId) {
        res.status(403).json({ error: 'Task is not in your organization' });
        return;
      }
      nextTaskId = task.id;
    }

    await prisma.noteItem.update({
      where: { id: item.id },
      data: {
        ...(typeof text === 'string' ? { text } : {}),
        type: nextType,
        completed: isChecklist ? (completed === undefined ? item.completed : Boolean(completed)) : false,
        assigneeId: isChecklist
          ? (assigneeId === undefined ? item.assigneeId : assigneeId || null)
          : null,
        dueDate: isChecklist
          ? (dueDate === undefined ? item.dueDate : parseUtcDate(dueDate))
          : null,
        taskId: nextTaskId,
      },
    });

    await prisma.note.update({
      where: { id: note.id },
      data: { updatedAt: new Date() },
    });

    const updated = await loadOwnedNote(req, note.id);
    res.json(updated);
  } catch (error) {
    console.error('Failed to update note item', error);
    res.status(500).json({ error: 'Failed to update note item' });
  }
};
