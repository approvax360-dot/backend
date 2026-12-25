import { Response } from 'express';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import path from 'path';
import fs from 'fs/promises';
import {
  uploadFileToCloudinary,
  uploadBufferToCloudinary,
  deleteFileFromCloudinary,
  extractPublicIdFromUrl,
  uniquifyAttachmentFilename,
} from '../utils/cloudinary';
import {
  findLocalUploadFile,
  getCloudinaryDeliveryUrl,
  getMimeTypeForFilename,
  isCloudinaryUrl,
} from '../utils/attachmentDelivery';

// ============================================
// GET SUBTASK ATTACHMENTS
// ============================================
export const getSubtaskAttachments = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId } = req.params;
    const userId = req.user!.userId;

    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          }
        }
      }
    });

    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Permission check: subtask creator, assignee, parent task creator/assignee, or admin
    const canView = subtask.createdById === userId ||
                    subtask.assigneeId === userId ||
                    subtask.parentTask.creatorId === userId ||
                    subtask.parentTask.assigneeId === userId ||
                    req.user!.role === 'admin';

    if (!canView) {
      res.status(403).json({ error: 'You do not have permission to view attachments for this subtask' });
      return;
    }

    const attachments = await prisma.subtaskAttachment.findMany({
      where: { subtaskId },
      include: {
        uploadedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(attachments);
  } catch (error: any) {
    console.error('Error fetching subtask attachments:', error);
    res.status(500).json({ error: 'Failed to fetch attachments', details: error.message });
  }
};

// ============================================
// SERVE SUBTASK ATTACHMENT FILE
// ============================================
export const serveSubtaskAttachmentFile = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId, attachmentId } = req.params;
    const userId = req.user!.userId;
    const disposition = req.query.disposition === 'attachment' ? 'attachment' : 'inline';

    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          },
        },
      },
    });

    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    const canView =
      subtask.createdById === userId ||
      subtask.assigneeId === userId ||
      subtask.parentTask.creatorId === userId ||
      subtask.parentTask.assigneeId === userId ||
      req.user!.role === 'admin';

    if (!canView) {
      res.status(403).json({ error: 'You do not have permission to view attachments for this subtask' });
      return;
    }

    const attachment = await prisma.subtaskAttachment.findUnique({
      where: { id: attachmentId },
    });

    if (!attachment || attachment.subtaskId !== subtaskId) {
      res.status(404).json({ error: 'Attachment not found' });
      return;
    }

    const { fileUrl, fileName } = attachment;
    const mimeType = attachment.mimeType || getMimeTypeForFilename(fileName);

    if (isCloudinaryUrl(fileUrl)) {
      res.redirect(getCloudinaryDeliveryUrl(fileUrl, fileName, disposition));
      return;
    }

    const fullPath = findLocalUploadFile(fileUrl);
    if (!fullPath) {
      res.status(404).json({
        error: 'Attachment file not found',
        message: 'The file is no longer available on the server. Please re-upload the attachment.',
      });
      return;
    }

    res.setHeader('Content-Type', mimeType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${fileName.replace(/"/g, '')}"`
    );
    res.sendFile(path.resolve(fullPath));
  } catch (error: any) {
    console.error('Error serving subtask attachment:', error);
    res.status(500).json({ error: 'Failed to serve attachment', details: error.message });
  }
};

// ============================================
// UPLOAD SUBTASK ATTACHMENT
// ============================================
export const uploadSubtaskAttachment = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId } = req.params;
    const userId = req.user!.userId;
    const file = (req as any).file;

    if (!file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }

    // Validate file size (2MB limit)
    const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB
    if (file.size > MAX_FILE_SIZE) {
      // Clean up uploaded file
      await fs.unlink(file.path).catch(() => {});
      res.status(400).json({ error: `File size exceeds 2MB limit. File size: ${(file.size / 1024 / 1024).toFixed(2)}MB` });
      return;
    }

    // Exclude submittedForReviewAt (stored as string, causes Prisma error)
    const subtask = await prisma.subtask.findUnique({
      where: { id: subtaskId },
      select: {
        id: true,
        createdById: true,
        assigneeId: true,
        parentTask: {
          select: {
            id: true,
            creatorId: true,
            assigneeId: true,
          }
        }
      }
    });

    if (!subtask) {
      res.status(404).json({ error: 'Subtask not found' });
      return;
    }

    // Permission check: subtask creator, assignee, parent task creator/assignee, or admin
    const canUpload = subtask.createdById === userId ||
                      subtask.assigneeId === userId ||
                      subtask.parentTask.creatorId === userId ||
                      subtask.parentTask.assigneeId === userId ||
                      req.user!.role === 'admin';

    if (!canUpload) {
      await fs.unlink(file.path).catch(() => {});
      res.status(403).json({ error: 'You do not have permission to upload attachments to this subtask' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true },
    });

    const existing = await prisma.subtaskAttachment.findMany({
      where: { subtaskId },
      select: { fileName: true },
    });
    const displayName = uniquifyAttachmentFilename(
      file.originalname,
      existing.map((a) => a.fileName),
    );

    let cloudinaryResult;
    try {
      cloudinaryResult = await uploadFileToCloudinary(file.path, displayName);
    } catch (diskErr: any) {
      console.warn('[SubtaskUpload] Disk upload failed, retrying buffer:', diskErr?.message);
      const fileBuffer = await fs.readFile(file.path);
      cloudinaryResult = await uploadBufferToCloudinary(
        fileBuffer,
        displayName,
        file.mimetype,
      );
    }

    // Delete local file
    await fs.unlink(file.path).catch(() => {});

    // One retry — the file is already in the cloud.
    const saveAttachment = () =>
      prisma.subtaskAttachment.create({
        data: {
          subtaskId,
          uploadedById: userId,
          fileName: displayName,
          fileUrl: cloudinaryResult.secure_url, // Store Cloudinary URL
          fileSize: file.size,
          mimeType: file.mimetype,
        },
        include: {
          uploadedBy: { select: { id: true, name: true, email: true } },
        },
      });
    let attachment;
    try {
      attachment = await saveAttachment().catch(async (firstErr) => {
        console.warn(`[SubtaskUpload] attachment save failed, retrying subtask=${subtaskId}: ${firstErr?.message}`);
        await new Promise((r) => setTimeout(r, 500));
        return saveAttachment();
      });
    } catch (saveErr: any) {
      console.error(
        `[SubtaskUpload] attachment NOT saved subtask=${subtaskId} file="${displayName}" cloud=${cloudinaryResult.public_id}: ${saveErr?.message}`,
      );
      res.status(500).json({ error: `“${displayName}” could not be saved. Please try again.` });
      return;
    }
    console.log(
      `[SubtaskUpload] saved subtask=${subtaskId} attachment=${attachment.id} file="${displayName}" size=${file.size}`,
    );

    // The attachment is saved; a failed activity entry must not report the upload as failed.
    void prisma.subtaskActivity
      .create({
        data: {
          subtaskId,
          userId,
          action: 'attachment_added',
          details: JSON.stringify({
            fileName: displayName,
            fileSize: file.size,
          }),
        },
      })
      .catch((err) => console.warn(`[SubtaskUpload] activity log failed subtask=${subtaskId}: ${err?.message}`));

    res.status(201).json(attachment);
  } catch (error: any) {
    console.error('Error uploading subtask attachment:', error);
    if ((req as any).file?.path) {
      await fs.unlink((req as any).file.path).catch(() => {});
    }
    res.status(500).json({ error: 'Failed to upload attachment', details: error.message });
  }
};

// ============================================
// DELETE SUBTASK ATTACHMENT
// ============================================
export const deleteSubtaskAttachment = async (req: AuthRequest, res: Response) => {
  try {
    const { subtaskId, attachmentId } = req.params;
    const userId = req.user!.userId;

    // Exclude submittedForReviewAt from subtask (stored as string, causes Prisma error)
    const attachment = await prisma.subtaskAttachment.findUnique({
      where: { id: attachmentId },
      include: {
        subtask: {
          select: {
            id: true,
            createdById: true,
            parentTask: {
              select: {
                id: true,
                creatorId: true,
              }
            }
          }
        }
      }
    });

    if (!attachment || attachment.subtaskId !== subtaskId) {
      res.status(404).json({ error: 'Attachment not found' });
      return;
    }

    // Permission check: attachment uploader, subtask creator, parent task creator, or admin
    const canDelete = attachment.uploadedById === userId ||
                      attachment.subtask.createdById === userId ||
                      attachment.subtask.parentTask.creatorId === userId ||
                      req.user!.role === 'admin';

    if (!canDelete) {
      res.status(403).json({ error: 'You do not have permission to delete this attachment' });
      return;
    }

    if (attachment.fileUrl) {
      if (isCloudinaryUrl(attachment.fileUrl)) {
        const publicId = extractPublicIdFromUrl(attachment.fileUrl);
        if (publicId) {
          await deleteFileFromCloudinary(publicId).catch((err) => {
            console.warn(`Failed to delete Cloudinary file: ${publicId}`, err);
          });
        }
      } else {
        const absolutePath = path.join(__dirname, '../..', attachment.fileUrl);
        await fs.unlink(absolutePath).catch(() => {
          console.warn(`Failed to delete file: ${absolutePath}`);
        });
      }
    }

    await prisma.subtaskAttachment.delete({
      where: { id: attachmentId },
    });

    // Create activity log
    await prisma.subtaskActivity.create({
      data: {
        subtaskId,
        userId,
        action: 'attachment_removed',
        details: JSON.stringify({
          fileName: attachment.fileName,
        }),
      },
    });

    res.json({ success: true, message: 'Attachment deleted successfully' });
  } catch (error: any) {
    console.error('Error deleting subtask attachment:', error);
    res.status(500).json({ error: 'Failed to delete attachment', details: error.message });
  }
};

