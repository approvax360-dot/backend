import prisma from '../database';
import { deleteFileFromCloudinary, uploadBufferToCloudinary } from '../utils/cloudinary';

const FOLDER = 'Attendance';
export const PHOTO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const END_PHOTO_SUFFIX = ':out';
export const endPhotoId = (sessionId: string) => `${sessionId}${END_PHOTO_SUFFIX}`;

type PhotoRow = {
  id: string;
  data: string;
  mimeType: string;
  url: string | null;
  publicId: string | null;
  expiresAt: Date | null;
  createdAt: Date;
};

export function photoExpired(p: Pick<PhotoRow, 'expiresAt' | 'createdAt'>, now = Date.now()): boolean {
  const expires = p.expiresAt ? p.expiresAt.getTime() : p.createdAt.getTime() + PHOTO_TTL_MS;
  return expires <= now;
}

async function upload(data: string, mimeType: string) {
  const ext = mimeType === 'image/png' ? 'png' : 'jpg';
  return uploadBufferToCloudinary(Buffer.from(data, 'base64'), `attendance_${Date.now()}.${ext}`, mimeType, FOLDER);
}

export async function saveAttendancePhoto(
  id: string,
  organizationId: string,
  userId: string,
  photo: { data: string; mimeType: string },
): Promise<void> {
  const existing = await prisma.attendancePhoto.findUnique({ where: { id } });
  if (existing) return;

  let url: string | null = null;
  let publicId: string | null = null;
  try {
    const uploaded = await upload(photo.data, photo.mimeType);
    url = uploaded.secure_url;
    publicId = uploaded.public_id;
  } catch (err: any) {
    // Keep the bytes in the database and retry the upload from the cleanup job.
    console.warn('[attendance] selfie upload postponed:', err?.message || err);
  }

  try {
    await prisma.attendancePhoto.create({
      data: {
        id,
        organizationId,
        userId,
        data: url ? '' : photo.data,
        mimeType: photo.mimeType,
        url,
        publicId,
        expiresAt: new Date(Date.now() + PHOTO_TTL_MS),
      },
    });
  } catch (err) {
    if (publicId) await deleteFileFromCloudinary(publicId).catch(() => undefined);
    throw err;
  }
}

export async function readAttendancePhoto(id: string): Promise<{ body: Buffer; mimeType: string } | 'expired' | null> {
  const photo = await prisma.attendancePhoto.findUnique({ where: { id } });
  if (!photo) return null;
  if (photoExpired(photo)) return 'expired';
  if (photo.data) return { body: Buffer.from(photo.data, 'base64'), mimeType: photo.mimeType };
  if (!photo.url) return null;
  const res = await fetch(photo.url, { signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Selfie download failed (${res.status})`);
  return { body: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || photo.mimeType };
}

let running = false;

/** Deletes selfies older than 7 days and retries postponed Cloudinary uploads. */
export async function maintainAttendancePhotos(): Promise<{ deleted: number; uploaded: number }> {
  if (running) return { deleted: 0, uploaded: 0 };
  running = true;
  let deleted = 0;
  let uploaded = 0;
  try {
    const now = new Date();
    const legacyCutoff = new Date(now.getTime() - PHOTO_TTL_MS);
    for (let round = 0; round < 20; round++) {
      const expired = await prisma.attendancePhoto.findMany({
        where: {
          OR: [
            { expiresAt: { lte: now } },
            { expiresAt: { isSet: false }, createdAt: { lte: legacyCutoff } },
            { expiresAt: null, createdAt: { lte: legacyCutoff } },
          ],
        },
        select: { id: true, publicId: true },
        take: 100,
      });
      if (!expired.length) break;
      let progress = 0;
      for (const p of expired) {
        try {
          if (p.publicId) await deleteFileFromCloudinary(p.publicId);
          if (p.id.endsWith(END_PHOTO_SUFFIX)) {
            await prisma.attendanceSession.updateMany({
              where: { id: p.id.slice(0, -END_PHOTO_SUFFIX.length) },
              data: { hasEndPhoto: false },
            });
          } else {
            await prisma.attendanceSession.updateMany({ where: { id: p.id }, data: { hasPhoto: false } });
          }
          await prisma.attendancePhoto.deleteMany({ where: { id: p.id } });
          deleted++;
          progress++;
        } catch (err: any) {
          console.warn('[attendance] selfie cleanup failed:', err?.message || err);
        }
      }
      if (!progress || expired.length < 100) break;
    }

    const pending = await prisma.attendancePhoto.findMany({
      where: { data: { not: '' } },
      take: 50,
    });
    for (const p of pending) {
      if (photoExpired(p)) continue;
      try {
        const result = await upload(p.data, p.mimeType);
        const { count } = await prisma.attendancePhoto.updateMany({
          where: { id: p.id, data: { not: '' } },
          data: {
            data: '',
            url: result.secure_url,
            publicId: result.public_id,
            expiresAt: p.expiresAt ?? new Date(p.createdAt.getTime() + PHOTO_TTL_MS),
          },
        });
        if (count) uploaded++;
        else await deleteFileFromCloudinary(result.public_id).catch(() => undefined);
      } catch (err: any) {
        console.warn('[attendance] selfie upload retry failed:', err?.message || err);
        break;
      }
    }
  } finally {
    running = false;
  }
  return { deleted, uploaded };
}
