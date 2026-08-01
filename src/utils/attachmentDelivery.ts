import path from 'path';
import fs from 'fs';

export type AttachmentDisposition = 'inline' | 'attachment';

export function isCloudinaryUrl(filepath: string): boolean {
  return filepath.startsWith('http') && filepath.includes('res.cloudinary.com');
}

/**
 * Cloudinary parses `.` and `,` as transformation separators and rejects most
 * punctuation, so `fl_attachment:report (2).xlsx` fails with "Invalid flag in
 * transformation". The extension is dropped because Cloudinary appends the
 * asset's own format to the download filename.
 */
export function sanitizeAttachmentFilename(filename: string): string {
  const withoutExtension = filename.replace(/\.[^./\\]+$/, '');
  const safe = withoutExtension
    .replace(/[^A-Za-z0-9 _-]+/g, '_')
    .replace(/[\s_]*_[\s_]*/g, '_')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s_]+|[\s_]+$/g, '');
  return safe || 'download';
}

/**
 * Build a Cloudinary delivery URL. Forced downloads get an `fl_attachment`
 * flag; inline viewing gets no flag at all, since Cloudinary already serves
 * assets with their correct Content-Type and there is no `fl_inline` flag.
 */
export function getCloudinaryDeliveryUrl(
  secureUrl: string,
  filename: string,
  disposition: AttachmentDisposition = 'inline'
): string {
  if (!isCloudinaryUrl(secureUrl)) return secureUrl;

  const cleanUrl = secureUrl.replace('/upload/fl_inline/', '/upload/');

  if (disposition === 'inline' || cleanUrl.includes('fl_attachment')) {
    return cleanUrl;
  }

  if (cleanUrl.includes('/upload/')) {
    const flag = `fl_attachment:${encodeURIComponent(sanitizeAttachmentFilename(filename))}`;
    return cleanUrl.replace('/upload/', `/upload/${flag}/`);
  }

  return cleanUrl;
}

export function resolveLocalUploadPath(storedPath: string, uploadsRoot: string): string {
  const normalized = storedPath.replace(/^\//, '').replace(/^uploads\/?/, '');
  return path.join(uploadsRoot, normalized);
}

/**
 * Every directory that has been used as an uploads root across dev, PM2 and
 * compiled builds. `__dirname` differs between `src/utils` and `dist/utils`, and
 * scripts run from varying working directories, so a stored path must be probed
 * against all of them before it can be declared missing.
 */
export function getUploadRootCandidates(preferredRoot?: string): string[] {
  const candidates = [
    preferredRoot,
    path.join(__dirname, '../../uploads'),
    path.join(__dirname, '../uploads'),
    path.join(process.cwd(), 'uploads'),
    path.join(process.cwd(), '../uploads'),
  ].filter((value): value is string => Boolean(value));

  return Array.from(new Set(candidates.map((value) => path.resolve(value))));
}

/** Return the first uploads root that actually holds the file, or null. */
export function findLocalUploadFile(storedPath: string, preferredRoot?: string): string | null {
  if (!storedPath || isCloudinaryUrl(storedPath)) return null;

  for (const root of getUploadRootCandidates(preferredRoot)) {
    const fullPath = resolveLocalUploadPath(storedPath, root);
    if (fs.existsSync(fullPath)) return fullPath;
  }

  return null;
}

export function localUploadExists(storedPath: string, uploadsRoot: string): boolean {
  return findLocalUploadFile(storedPath, uploadsRoot) !== null;
}

/** Build path variants used when matching legacy /uploads/... requests to DB rows. */
export function buildUploadPathVariants(requestPath: string): string[] {
  const decoded = decodeURIComponent(requestPath).replace(/\\/g, '/');
  const trimmed = decoded.replace(/^\/+/, '');
  const withUploadsPrefix = trimmed.startsWith('uploads/') ? trimmed : `uploads/${trimmed}`;

  return Array.from(
    new Set([
      decoded,
      `/${trimmed}`,
      trimmed,
      withUploadsPrefix,
      `/${withUploadsPrefix}`,
    ])
  );
}

export function getMimeTypeForFilename(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  const mimeTypes: Record<string, string> = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv: 'text/csv',
  };
  return mimeTypes[ext] || 'application/octet-stream';
}

export function canPreviewInline(mimeType?: string | null, filename?: string): boolean {
  if (mimeType?.startsWith('image/')) return true;
  if (mimeType === 'application/pdf') return true;

  const ext = filename?.split('.').pop()?.toLowerCase() || '';
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf'].includes(ext);
}
