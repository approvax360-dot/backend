import { Response } from 'express';
import { randomUUID } from 'crypto';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import {
  buildCacheKey,
  invalidateNotesCachesForOrg,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

type NoteAccessRole = 'owner' | 'viewer' | 'editor';

const ITEM_INCLUDE = {
  assignee: { select: { id: true, name: true, email: true } },
  task: { select: { id: true, title: true, status: true } },
} as const;

const NOTE_INCLUDE = {
  items: {
    orderBy: { position: 'asc' as const },
    include: ITEM_INCLUDE,
  },
  createdBy: { select: { id: true, name: true, email: true } },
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
  createdBy: { select: { id: true, name: true, email: true } },
};

const PERMISSION_INCLUDE = {
  user: { select: { id: true, name: true, email: true } },
  grantedByUser: { select: { id: true, name: true, email: true } },
} as const;

const VALID_SHARE_ROLES = new Set(['viewer', 'editor']);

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

const orgScopedNoteFilter = (req: AuthRequest) => {
  if (req.user?.organizationId) {
    return { organizationId: req.user.organizationId };
  }
  return {};
};

const noteAccessWhere = (req: AuthRequest) => {
  const userId = req.user!.userId;
  return {
    ...orgScopedNoteFilter(req),
    OR: [
      { createdById: userId },
      { permissions: { some: { userId } } },
    ],
  };
};

const withAccessMeta = <T extends { createdById: string; id: string }>(
  note: T,
  accessRole: NoteAccessRole,
) => ({
  ...note,
  accessRole,
  isOwner: accessRole === 'owner',
  canEdit: accessRole === 'owner' || accessRole === 'editor',
});

const resolveAccessRole = async (
  req: AuthRequest,
  note: { id: string; createdById: string; organizationId?: string | null },
): Promise<NoteAccessRole | null> => {
  if (note.createdById === req.user!.userId) return 'owner';

  if (
    req.user?.organizationId &&
    note.organizationId &&
    note.organizationId !== req.user.organizationId
  ) {
    return null;
  }

  const permission = await prisma.notePermission.findUnique({
    where: {
      noteId_userId: {
        noteId: note.id,
        userId: req.user!.userId,
      },
    },
    select: { role: true },
  });

  if (!permission) return null;
  return permission.role === 'editor' ? 'editor' : 'viewer';
};

const loadAccessibleNote = async (req: AuthRequest, id: string) => {
  const note = await prisma.note.findFirst({
    where: { id, ...noteAccessWhere(req) },
    include: NOTE_INCLUDE,
  });
  if (!note) return null;

  const accessRole = await resolveAccessRole(req, note);
  if (!accessRole) return null;

  return withAccessMeta(note, accessRole);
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

const assertSameOrganizationUser = async (
  req: AuthRequest,
  userId: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, organizationId: true, active: true },
  });
  if (!user || user.active === false) {
    return { ok: false, status: 404, error: `User ${userId} not found` };
  }
  if (req.user?.organizationId && user.organizationId !== req.user.organizationId) {
    return { ok: false, status: 403, error: 'Can only share notes within your organization' };
  }
  return { ok: true };
};

export const listNotes = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const orgId = req.user!.organizationId;
    const key = buildCacheKey(TAB_NS.notesList, orgId, userId);
    const payload = await moduleReadCache.getOrLoad(
      key,
      async () => {
        const notes = await prisma.note.findMany({
          where: noteAccessWhere(req),
          include: {
            ...PREVIEW_INCLUDE,
            permissions: {
              where: { userId },
              select: { role: true },
            },
          },
          orderBy: { updatedAt: 'desc' },
        });

        return notes.map((note) => {
          const accessRole: NoteAccessRole =
            note.createdById === userId
              ? 'owner'
              : note.permissions[0]?.role === 'editor'
                ? 'editor'
                : 'viewer';
          const { permissions: _permissions, ...rest } = note;
          return withAccessMeta(rest, accessRole);
        });
      },
      { route: 'notes-list', orgId },
    );
    res.json(payload);
  } catch (error) {
    console.error('Failed to list notes', error);
    res.status(500).json({ error: 'Failed to load notes' });
  }
};

export const getNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const note = await loadAccessibleNote(req, req.params.id);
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
    invalidateNotesCachesForOrg(req.user?.organizationId);
    res.status(201).json(withAccessMeta(note, 'owner'));
  } catch (error) {
    console.error('Failed to create note', error);
    res.status(500).json({ error: 'Failed to create note' });
  }
};

export const updateNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const existing = await loadAccessibleNote(req, req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }
    if (!existing.canEdit) {
      res.status(403).json({ error: 'You have view-only access to this note' });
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

    invalidateNotesCachesForOrg(req.user?.organizationId);
    res.json(withAccessMeta(note, existing.accessRole));
  } catch (error) {
    console.error('Failed to update note', error);
    res.status(500).json({ error: 'Failed to update note' });
  }
};

export const deleteNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const existing = await prisma.note.findFirst({
      where: {
        id: req.params.id,
        createdById: req.user!.userId,
        ...orgScopedNoteFilter(req),
      },
      select: { id: true },
    });
    if (!existing) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    await prisma.notePermission.deleteMany({ where: { noteId: existing.id } });
    await prisma.noteItem.deleteMany({ where: { noteId: existing.id } });
    await prisma.note.delete({ where: { id: existing.id } });
    invalidateNotesCachesForOrg(req.user?.organizationId);
    res.json({ success: true });
  } catch (error) {
    console.error('Failed to delete note', error);
    res.status(500).json({ error: 'Failed to delete note' });
  }
};

export const updateNoteItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const accessible = await loadAccessibleNote(req, req.params.id);
    if (!accessible) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }
    if (!accessible.canEdit) {
      res.status(403).json({ error: 'You have view-only access to this note' });
      return;
    }

    const item = await prisma.noteItem.findFirst({
      where: { id: req.params.itemId, noteId: accessible.id },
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
      where: { id: accessible.id },
      data: { updatedAt: new Date() },
    });

    const updated = await loadAccessibleNote(req, accessible.id);
    invalidateNotesCachesForOrg(req.user?.organizationId);
    res.json(updated);
  } catch (error) {
    console.error('Failed to update note item', error);
    res.status(500).json({ error: 'Failed to update note item' });
  }
};

export const listNoteShares = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const note = await prisma.note.findFirst({
      where: { id: req.params.id, ...noteAccessWhere(req) },
      select: { id: true, createdById: true, organizationId: true },
    });
    if (!note) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    const accessRole = await resolveAccessRole(req, note);
    if (!accessRole) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    const permissions = await prisma.notePermission.findMany({
      where: { noteId: note.id },
      include: PERMISSION_INCLUDE,
      orderBy: { grantedAt: 'asc' },
    });

    res.json({
      noteId: note.id,
      isOwner: accessRole === 'owner',
      permissions,
    });
  } catch (error) {
    console.error('Failed to list note shares', error);
    res.status(500).json({ error: 'Failed to load note shares' });
  }
};

export const shareNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const note = await prisma.note.findFirst({
      where: {
        id: req.params.id,
        createdById: req.user!.userId,
        ...orgScopedNoteFilter(req),
      },
      select: { id: true, createdById: true, organizationId: true, title: true },
    });
    if (!note) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    const { userIds, role } = req.body as { userIds?: string | string[]; role?: string };
    if (!userIds || !role) {
      res.status(400).json({ error: 'User IDs and role are required' });
      return;
    }
    if (!VALID_SHARE_ROLES.has(role)) {
      res.status(400).json({ error: 'Invalid role. Must be viewer or editor' });
      return;
    }

    const userIdArray = Array.isArray(userIds) ? userIds : [userIds];
    if (userIdArray.length === 0) {
      res.status(400).json({ error: 'Select at least one person' });
      return;
    }

    const permissions = [];
    for (const userId of userIdArray) {
      if (userId === req.user!.userId) continue;

      const orgCheck = await assertSameOrganizationUser(req, userId);
      if (!orgCheck.ok) {
        res.status(orgCheck.status).json({ error: orgCheck.error });
        return;
      }

      const permission = await prisma.notePermission.upsert({
        where: {
          noteId_userId: {
            noteId: note.id,
            userId,
          },
        },
        update: {
          role,
          grantedBy: req.user!.userId,
          grantedAt: new Date(),
        },
        create: {
          noteId: note.id,
          userId,
          role,
          grantedBy: req.user!.userId,
        },
        include: PERMISSION_INCLUDE,
      });
      permissions.push(permission);
    }

    invalidateNotesCachesForOrg(req.user?.organizationId);
    res.status(201).json({ permissions });
  } catch (error: any) {
    console.error('Failed to share note', error);
    res.status(500).json({ error: error.message || 'Failed to share note' });
  }
};

export const revokeNoteShare = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const note = await prisma.note.findFirst({
      where: {
        id: req.params.id,
        createdById: req.user!.userId,
        ...orgScopedNoteFilter(req),
      },
      select: { id: true },
    });
    if (!note) {
      res.status(404).json({ error: 'Note not found' });
      return;
    }

    const { userId } = req.params;
    const existing = await prisma.notePermission.findUnique({
      where: {
        noteId_userId: {
          noteId: note.id,
          userId,
        },
      },
    });
    if (!existing) {
      res.status(404).json({ error: 'Share not found' });
      return;
    }

    await prisma.notePermission.delete({
      where: { id: existing.id },
    });

    invalidateNotesCachesForOrg(req.user?.organizationId);
    res.json({ success: true });
  } catch (error) {
    console.error('Failed to revoke note share', error);
    res.status(500).json({ error: 'Failed to revoke share' });
  }
};
