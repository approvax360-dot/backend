const mockNoteFindMany = jest.fn();
const mockNoteFindFirst = jest.fn();
const mockNoteCreate = jest.fn();
const mockNoteUpdate = jest.fn();
const mockNoteDelete = jest.fn();
const mockNoteItemFindMany = jest.fn();
const mockNoteItemFindFirst = jest.fn();
const mockNoteItemCreate = jest.fn();
const mockNoteItemUpdate = jest.fn();
const mockNoteItemDeleteMany = jest.fn();
const mockNotePermissionFindUnique = jest.fn();
const mockNotePermissionFindMany = jest.fn();
const mockNotePermissionUpsert = jest.fn();
const mockNotePermissionDelete = jest.fn();
const mockNotePermissionDeleteMany = jest.fn();
const mockTaskFindUnique = jest.fn();
const mockUserFindUnique = jest.fn();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    note: {
      findMany: (...args: unknown[]) => mockNoteFindMany(...args),
      findFirst: (...args: unknown[]) => mockNoteFindFirst(...args),
      create: (...args: unknown[]) => mockNoteCreate(...args),
      update: (...args: unknown[]) => mockNoteUpdate(...args),
      delete: (...args: unknown[]) => mockNoteDelete(...args),
    },
    noteItem: {
      findMany: (...args: unknown[]) => mockNoteItemFindMany(...args),
      findFirst: (...args: unknown[]) => mockNoteItemFindFirst(...args),
      create: (...args: unknown[]) => mockNoteItemCreate(...args),
      update: (...args: unknown[]) => mockNoteItemUpdate(...args),
      deleteMany: (...args: unknown[]) => mockNoteItemDeleteMany(...args),
    },
    notePermission: {
      findUnique: (...args: unknown[]) => mockNotePermissionFindUnique(...args),
      findMany: (...args: unknown[]) => mockNotePermissionFindMany(...args),
      upsert: (...args: unknown[]) => mockNotePermissionUpsert(...args),
      delete: (...args: unknown[]) => mockNotePermissionDelete(...args),
      deleteMany: (...args: unknown[]) => mockNotePermissionDeleteMany(...args),
    },
    task: {
      findUnique: (...args: unknown[]) => mockTaskFindUnique(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
  },
}));

import { createNote, listNotes, updateNoteItem } from '../notesController';
import { AuthRequest } from '../../middleware/auth';
import { Response } from 'express';

const mockRes = () => {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
};

const req = {
  user: { userId: 'user-1', organizationId: 'org-1' },
  params: {},
  body: {},
} as unknown as AuthRequest;

describe('notesController', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    req.params = {};
    req.body = {};
  });

  it('lists owned and shared notes for the current organization', async () => {
    mockNoteFindMany.mockResolvedValue([
      {
        id: 'n1',
        title: 'Site notes',
        createdById: 'user-1',
        permissions: [],
      },
      {
        id: 'n2',
        title: 'Shared note',
        createdById: 'user-2',
        permissions: [{ role: 'viewer' }],
      },
    ]);
    const res = mockRes();
    await listNotes(req, res);
    expect(mockNoteFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-1',
          OR: [
            { createdById: 'user-1' },
            { permissions: { some: { userId: 'user-1' } } },
          ],
        },
      }),
    );
    expect(res.json).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'n1',
        accessRole: 'owner',
        isOwner: true,
        canEdit: true,
      }),
      expect.objectContaining({
        id: 'n2',
        accessRole: 'viewer',
        isOwner: false,
        canEdit: false,
      }),
    ]);
  });

  it('creates a note with a blank text line and no extra configuration', async () => {
    const created = { id: 'n1', title: '', createdById: 'user-1', items: [{ type: 'text', text: '' }] };
    mockNoteCreate.mockResolvedValue(created);
    const res = mockRes();
    await createNote(req, res);
    expect(mockNoteCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          createdById: 'user-1',
          organizationId: 'org-1',
        }),
      }),
    );
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'n1',
        accessRole: 'owner',
        isOwner: true,
        canEdit: true,
      }),
    );
  });

  it('links a converted task onto the original note item', async () => {
    req.params = { id: 'n1', itemId: 'i1' };
    req.body = { taskId: 't1' };
    mockNoteFindFirst
      .mockResolvedValueOnce({
        id: 'n1',
        createdById: 'user-1',
        organizationId: 'org-1',
        items: [],
      })
      .mockResolvedValueOnce({
        id: 'n1',
        createdById: 'user-1',
        organizationId: 'org-1',
        items: [{ id: 'i1', taskId: 't1' }],
      });
    mockNoteItemFindFirst.mockResolvedValue({
      id: 'i1',
      noteId: 'n1',
      type: 'checklist',
      completed: false,
      assigneeId: null,
      dueDate: null,
      taskId: null,
      text: 'Check waterproofing',
    });
    mockTaskFindUnique.mockResolvedValue({
      id: 't1',
      creatorId: 'user-1',
      organizationId: 'org-1',
    });
    mockNoteItemUpdate.mockResolvedValue({});
    mockNoteUpdate.mockResolvedValue({});

    const res = mockRes();
    await updateNoteItem(req, res);
    expect(mockNoteItemUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'i1' },
        data: expect.objectContaining({ taskId: 't1' }),
      }),
    );
    expect(res.json).toHaveBeenCalled();
  });
});
