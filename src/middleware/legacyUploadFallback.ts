import { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import prisma from '../database';
import {
  buildUploadPathVariants,
  getCloudinaryDeliveryUrl,
  isCloudinaryUrl,
  localUploadExists,
  resolveLocalUploadPath,
} from '../utils/attachmentDelivery';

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
      res.status(404).json({
        error: 'Attachment file not found',
        message: 'No attachment record matches this upload path.',
        path: req.originalUrl,
      });
      return;
    }

    if (isCloudinaryUrl(storedPath)) {
      res.redirect(getCloudinaryDeliveryUrl(storedPath, filename, 'inline'));
      return;
    }

    if (localUploadExists(storedPath, uploadsRoot)) {
      const fullPath = resolveLocalUploadPath(storedPath, uploadsRoot);
      res.setHeader('Content-Type', mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/"/g, '')}"`);
      res.sendFile(path.resolve(fullPath));
      return;
    }

    res.status(404).json({
      error: 'Attachment file not found',
      message:
        'This attachment was stored locally but the file is no longer on the server. Re-upload the file or ask an admin to run the Cloudinary migration.',
      path: req.originalUrl,
    });
  } catch (error) {
    console.error('[legacyUploadFallback] Error:', error);
    next();
  }
}
