import { Request, Response, NextFunction } from 'express';
import path from 'path';
import prisma from '../database';
import {
  buildUploadPathVariants,
  findLocalUploadFile,
  getCloudinaryDeliveryUrl,
  isCloudinaryUrl,
} from '../utils/attachmentDelivery';

const MISSING_FILE_MESSAGE =
  'This attachment was uploaded before files moved to cloud storage, and the original copy is no longer on the server. Ask the person who added it to upload it again.';

/** Browsers open attachments in a tab, so serve them a readable page instead of raw JSON. */
function respondMissing(req: Request, res: Response, filename: string, message: string): void {
  res.status(404);

  if (!req.accepts('html')) {
    res.json({ error: 'Attachment file not found', message, path: req.originalUrl });
    return;
  }

  const escape = (value: string) =>
    value.replace(/[&<>"]/g, (char) =>
      char === '&' ? '&amp;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : '&quot;'
    );

  res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Attachment unavailable</title>
  </head>
  <body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc;font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;color:#0f172a">
    <main style="max-width:26rem;padding:2rem;text-align:center">
      <p style="margin:0 0 .5rem;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#94a3b8">Attachment unavailable</p>
      <h1 style="margin:0 0 .75rem;font-size:1.125rem;font-weight:600;word-break:break-word">${escape(filename)}</h1>
      <p style="margin:0;font-size:.875rem;line-height:1.6;color:#475569">${escape(message)}</p>
    </main>
  </body>
</html>`);
}

/**
 * Runs after express.static for /uploads. If the file is missing on disk,
 * try resolving the attachment from the database (Cloudinary URL or alternate path).
 */
export async function legacyUploadFallback(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (req.method !== 'GET') {
    next();
    return;
  }

  try {
    const uploadsRoot = (req as any).uploadsRoot as string | undefined;
    if (!uploadsRoot) {
      next();
      return;
    }

    const relativePath = decodeURIComponent(req.path).replace(/\\/g, '/');
    const pathVariants = buildUploadPathVariants(relativePath);

    const attachment = await prisma.attachment.findFirst({
      where: {
        OR: pathVariants.flatMap((variant) => [
          { filepath: variant },
          { filepath: { endsWith: variant.split('/').pop() || variant } },
        ]),
      },
      select: { filepath: true, filename: true, mimeType: true },
    });

    const subtaskAttachment = attachment
      ? null
      : await prisma.subtaskAttachment.findFirst({
          where: {
            OR: pathVariants.flatMap((variant) => [
              { fileUrl: variant },
              { fileUrl: { endsWith: variant.split('/').pop() || variant } },
            ]),
          },
          select: { fileUrl: true, fileName: true, mimeType: true },
        });

    const storedPath = attachment?.filepath || subtaskAttachment?.fileUrl;
    const filename = attachment?.filename || subtaskAttachment?.fileName || path.basename(relativePath);
    const mimeType = attachment?.mimeType || subtaskAttachment?.mimeType || undefined;

    if (!storedPath) {
      respondMissing(req, res, filename, 'No attachment record matches this upload path.');
      return;
    }

    if (isCloudinaryUrl(storedPath)) {
      res.redirect(getCloudinaryDeliveryUrl(storedPath, filename, 'inline'));
      return;
    }

    const fullPath = findLocalUploadFile(storedPath, uploadsRoot);
    if (fullPath) {
      res.setHeader('Content-Type', mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/"/g, '')}"`);
      res.sendFile(path.resolve(fullPath));
      return;
    }

    respondMissing(req, res, filename, MISSING_FILE_MESSAGE);
  } catch (error) {
    console.error('[legacyUploadFallback] Error:', error);
    next();
  }
}
