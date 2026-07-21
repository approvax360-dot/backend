import path from 'path';
import fs from 'fs';

export type AttachmentDisposition = 'inline' | 'attachment';

export function isCloudinaryUrl(filepath: string): boolean {
  return filepath.startsWith('http') && filepath.includes('res.cloudinary.com');
}

export function sanitizeAttachmentFilename(filename: string): string {
  return filename.replace(/,/g, '_');
}

/**
 * Build a Cloudinary delivery URL with inline viewing or forced download.
 * PDFs and images use the image resource type; other formats use raw.
 */
export function getCloudinaryDeliveryUrl(
  secureUrl: string,
  filename: string,
  disposition: AttachmentDisposition = 'inline'
): string {
  if (!isCloudinaryUrl(secureUrl)) return secureUrl;

  if (secureUrl.includes('fl_attachment') || secureUrl.includes('fl_inline')) {
    return secureUrl;
  }

  const flag =
    disposition === 'attachment'
      ? `fl_attachment:${sanitizeAttachmentFilename(filename)}`
      : 'fl_inline';

  if (secureUrl.includes('/upload/')) {
    return secureUrl.replace('/upload/', `/upload/${flag}/`);
  }

  return secureUrl;
}

export function resolveLocalUploadPath(storedPath: string, uploadsRoot: string): string {
  const normalized = storedPath.replace(/^\//, '').replace(/^uploads\/?/, '');
  return path.join(uploadsRoot, normalized);
}

export function localUploadExists(storedPath: string, uploadsRoot: string): boolean {
  if (!storedPath || isCloudinaryUrl(storedPath)) return false;
  const fullPath = resolveLocalUploadPath(storedPath, uploadsRoot);
  return fs.existsSync(fullPath);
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
