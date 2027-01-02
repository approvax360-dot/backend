const rows = new Map<string, any>();
const sessions = new Map<string, boolean>();

jest.mock('../../database', () => ({
  __esModule: true,
  default: {
    attendancePhoto: {
      findUnique: async ({ where }: any) => rows.get(where.id) ?? null,
      create: async ({ data }: any) => {
        const row = { createdAt: new Date(), ...data };
        rows.set(row.id, row);
        return row;
      },
      findMany: async ({ where }: any) =>
        [...rows.values()].filter((r) => (where.OR ? r.expiresAt <= where.OR[0].expiresAt.lte : r.data !== '')),
      updateMany: async ({ where, data }: any) => {
        const r = rows.get(where.id);
        if (!r) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      },
      deleteMany: async ({ where }: any) => ({ count: rows.delete(where.id) ? 1 : 0 }),
    },
    attendanceSession: {
      updateMany: async ({ where, data }: any) => {
        sessions.set(where.id, data.hasPhoto);
        return { count: 1 };
      },
    },
  },
}));

jest.mock('../../utils/cloudinary', () => ({
  uploadBufferToCloudinary: jest.fn(async () => ({ secure_url: 'https://cdn/x.jpg', public_id: 'Attendance/x' })),
  deleteFileFromCloudinary: jest.fn(async () => undefined),
}));

import { deleteFileFromCloudinary, uploadBufferToCloudinary } from '../../utils/cloudinary';
import { maintainAttendancePhotos, PHOTO_TTL_MS, readAttendancePhoto, saveAttendancePhoto } from '../attendancePhotos';

const photo = { data: Buffer.from('jpeg').toString('base64'), mimeType: 'image/jpeg' };

beforeEach(() => {
  rows.clear();
  sessions.clear();
  jest.clearAllMocks();
});

it('stores selfies on Cloudinary and deletes them after 7 days', async () => {
  await saveAttendancePhoto('s1', 'o', 'u', photo);
  const row = rows.get('s1');
  expect(row.data).toBe('');
  expect(row.publicId).toBe('Attendance/x');
  expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(PHOTO_TTL_MS - 5000);

  expect(await maintainAttendancePhotos()).toEqual({ deleted: 0, uploaded: 0 });
  row.expiresAt = new Date(Date.now() - 1);
  expect(await readAttendancePhoto('s1')).toBe('expired');
  expect(await maintainAttendancePhotos()).toEqual({ deleted: 1, uploaded: 0 });
  expect(deleteFileFromCloudinary).toHaveBeenCalledWith('Attendance/x');
  expect(rows.has('s1')).toBe(false);
  expect(sessions.get('s1')).toBe(false);
});

it('keeps the selfie and retries when Cloudinary is unavailable', async () => {
  (uploadBufferToCloudinary as jest.Mock).mockRejectedValueOnce(new Error('down'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  await saveAttendancePhoto('s2', 'o', 'u', photo);
  expect(rows.get('s2').data).toBe(photo.data);
  expect(await maintainAttendancePhotos()).toEqual({ deleted: 0, uploaded: 1 });
  expect(rows.get('s2').data).toBe('');
  warn.mockRestore();
});
