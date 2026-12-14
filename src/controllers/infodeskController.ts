import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { buildOrganizationFilter } from '../utils/organizationFilter';
import { createNotification, NotificationTypes } from '../services/notificationService';
import { differenceInDays, isAfter, addHours } from 'date-fns';
import {
  buildCacheKey,
  fingerprintQuery,
  invalidateInfoDeskCachesForOrg,
  moduleReadCache,
  TAB_NS,
} from '../information/cache/tabCache';

/**
 * Calculate recipients based on target audience settings
 */
const calculateRecipients = async (
  targetAudience: string,
  targetUserIds: string[],
  targetRoleIds: string[],
  targetDepartmentIds: string[],
  organizationId: string | null
): Promise<string[]> => {
  const recipientUserIds = new Set<string>();

  if (targetAudience === 'entire_organisation') {
    // Get all users in the organization
    const users = await prisma.user.findMany({
      where: {
        organizationId: organizationId || undefined,
        active: true,
      },
      select: { id: true },
    });
    users.forEach((u) => recipientUserIds.add(u.id));
  } else if (targetAudience === 'specific_persons') {
    // Add specific users
    targetUserIds.forEach((id) => recipientUserIds.add(id));
  } else if (targetAudience === 'group_role') {
    // Get users by roles
    const users = await prisma.user.findMany({
      where: {
        organizationId: organizationId || undefined,
        active: true,
        role: { in: targetRoleIds },
      },
      select: { id: true },
    });
    users.forEach((u) => recipientUserIds.add(u.id));
  } else if (targetAudience === 'department') {
    // Get users by departments
    if (targetDepartmentIds.length > 0) {
      const users = await prisma.user.findMany({
        where: {
          organizationId: organizationId || undefined,
          active: true,
          departmentId: { in: targetDepartmentIds },
        },
        select: { id: true },
      });
      users.forEach((u) => recipientUserIds.add(u.id));
    }
  }

  return Array.from(recipientUserIds);
};

/**
 * POST /api/infodesk
 * Create a new InfoDesk item (draft)
 */
export const createInfoDeskItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      title,
      informationType,
      content,
      targetAudience,
      targetUserIds = [],
      targetRoleIds = [],
      targetDepartmentIds = [],
      acknowledgmentRequired = 'optional',
      acknowledgeBy,
      autoReminderEnabled = false,
      autoReminderInterval,
      contactUserId,
      contactDepartmentId,
      contactNote,
      editableAfterPublish = false,
      pinned = false,
      expiryDate,
      attachments = [],
    } = req.body;

    if (!title || !informationType || !content) {
      res.status(400).json({ error: 'Title, information type, and content are required' });
      return;
    }

    const organizationId = req.user!.organizationId;

    // Create InfoDesk item
    const infoDeskItem = await prisma.infoDeskItem.create({
      data: {
        title,
        informationType,
        content,
        status: 'draft',
        targetAudience,
        targetUserIds,
        targetRoleIds,
        targetDepartmentIds,
        acknowledgmentRequired,
        acknowledgeBy: acknowledgeBy ? new Date(acknowledgeBy) : null,
        autoReminderEnabled,
        autoReminderInterval,
        contactUserId: contactUserId || null,
        contactDepartmentId: contactDepartmentId || null,
        contactNote: contactNote || null,
        editableAfterPublish,
        pinned,
        expiryDate: expiryDate ? new Date(expiryDate) : null,
        organizationId,
        createdById: req.user!.userId,
        attachments: attachments.length > 0 ? {
          create: attachments.map((att: any) => ({
            filename: att.filename,
            filepath: att.filepath,
            fileSize: att.fileSize,
            mimeType: att.mimeType,
            uploadedById: req.user!.userId,
          })),
        } : undefined,
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        contactUser: { select: { id: true, name: true, email: true } },
        contactDepartment: { select: { id: true, name: true } },
        attachments: true,
      },
    });

    invalidateInfoDeskCachesForOrg(req.user?.organizationId);
    res.status(201).json(infoDeskItem);
  } catch (error: any) {
    console.error('Create InfoDesk item error:', error);
    res.status(500).json({ error: 'Failed to create InfoDesk item' });
  }
};

/**
 * PUT /api/infodesk/:id
 * Update an InfoDesk item (only if draft or editable after publish)
 */
export const updateInfoDeskItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const updateData = req.body;

    const existingItem = await prisma.infoDeskItem.findUnique({
      where: { id },
    });

    if (!existingItem) {
      res.status(404).json({ error: 'InfoDesk item not found' });
      return;
    }

    // Check permissions
    const isCreator = existingItem.createdById === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';

    if (!isCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the creator or admin can update this item' });
      return;
    }

    // Check if editable
    if (existingItem.status === 'published' && !existingItem.editableAfterPublish) {
      res.status(403).json({ error: 'This item cannot be edited after publishing' });
      return;
    }

    // Prepare update data
    const data: any = {};
    if (updateData.title !== undefined) data.title = updateData.title;
    if (updateData.informationType !== undefined) data.informationType = updateData.informationType;
    if (updateData.content !== undefined) data.content = updateData.content;
    if (updateData.targetAudience !== undefined) data.targetAudience = updateData.targetAudience;
    if (updateData.targetUserIds !== undefined) data.targetUserIds = updateData.targetUserIds;
    if (updateData.targetRoleIds !== undefined) data.targetRoleIds = updateData.targetRoleIds;
    if (updateData.targetDepartmentIds !== undefined) data.targetDepartmentIds = updateData.targetDepartmentIds;
    if (updateData.acknowledgmentRequired !== undefined) data.acknowledgmentRequired = updateData.acknowledgmentRequired;
    if (updateData.acknowledgeBy !== undefined) data.acknowledgeBy = updateData.acknowledgeBy ? new Date(updateData.acknowledgeBy) : null;
    if (updateData.autoReminderEnabled !== undefined) data.autoReminderEnabled = updateData.autoReminderEnabled;
    if (updateData.autoReminderInterval !== undefined) data.autoReminderInterval = updateData.autoReminderInterval;
    if (updateData.contactUserId !== undefined) data.contactUserId = updateData.contactUserId || null;
    if (updateData.contactDepartmentId !== undefined) data.contactDepartmentId = updateData.contactDepartmentId || null;
    if (updateData.contactNote !== undefined) data.contactNote = updateData.contactNote || null;
    if (updateData.editableAfterPublish !== undefined) data.editableAfterPublish = updateData.editableAfterPublish;
    if (updateData.pinned !== undefined) data.pinned = updateData.pinned;
    if (updateData.expiryDate !== undefined) data.expiryDate = updateData.expiryDate ? new Date(updateData.expiryDate) : null;

    const updated = await prisma.infoDeskItem.update({
      where: { id },
      data,
      include: {
        creator: { select: { id: true, name: true, email: true } },
        contactUser: { select: { id: true, name: true, email: true } },
        contactDepartment: { select: { id: true, name: true } },
        attachments: true,
      },
    });

    invalidateInfoDeskCachesForOrg(req.user?.organizationId);
    res.json(updated);
  } catch (error: any) {
    console.error('Update InfoDesk item error:', error);
    res.status(500).json({ error: 'Failed to update InfoDesk item' });
  }
};

/**
 * POST /api/infodesk/:id/publish
 * Publish an InfoDesk item and create recipients
 */
export const publishInfoDeskItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const item = await prisma.infoDeskItem.findUnique({
      where: { id },
    });

    if (!item) {
      res.status(404).json({ error: 'InfoDesk item not found' });
      return;
    }

    // Check permissions
    const isCreator = item.createdById === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';

    if (!isCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the creator or admin can publish this item' });
      return;
    }

    if (item.status === 'published') {
      res.status(400).json({ error: 'Item is already published' });
      return;
    }

    // Calculate recipients
    const recipientUserIds = await calculateRecipients(
      item.targetAudience,
      item.targetUserIds,
      item.targetRoleIds,
      item.targetDepartmentIds,
      item.organizationId
    );

    if (recipientUserIds.length === 0) {
      res.status(400).json({ error: 'No recipients found for the selected target audience' });
      return;
    }

    // Update item status and create recipients
    const published = await prisma.infoDeskItem.update({
      where: { id },
      data: {
        status: 'published',
        publishedAt: new Date(),
        publishedById: req.user!.userId,
        recipients: {
          create: recipientUserIds.map((userId) => ({
            userId,
            isRead: false,
          })),
        },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        contactUser: { select: { id: true, name: true, email: true } },
        contactDepartment: { select: { id: true, name: true } },
        attachments: true,
        recipients: {
          include: {
            user: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    // Send notifications to all recipients
    try {
      await Promise.all(
        recipientUserIds.map((userId) =>
          createNotification({
            userId,
            type: NotificationTypes.INFO_DESK_PUBLISHED,
            title: 'New Information',
            message: `${item.title}`,
            link: `/infodesk/${id}`,
            metadata: { infoDeskItemId: id },
          })
        )
      );
    } catch (notifError) {
      console.error('Failed to send notifications:', notifError);
      // Don't fail the publish if notifications fail
    }

    invalidateInfoDeskCachesForOrg(req.user?.organizationId);
    res.json(published);
  } catch (error: any) {
    console.error('Publish InfoDesk item error:', error);
    res.status(500).json({ error: 'Failed to publish InfoDesk item' });
  }
};

/**
 * GET /api/infodesk/inbox
 * Get user's InfoDesk inbox with filters
 */
export const getInfoDeskInbox = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { tab = 'all' } = req.query; // 'all' | 'unread' | 'pending_acknowledgment' | 'acknowledged' | 'expired'
    const orgId = req.user!.organizationId;
    const inboxKey = buildCacheKey(
      TAB_NS.infoDeskInbox,
      orgId,
      userId,
      fingerprintQuery([tab]),
    );
    const cachedInbox = moduleReadCache.get<unknown>(inboxKey);
    if (cachedInbox !== undefined) {
      res.json(cachedInbox);
      return;
    }

    // Get user's organization
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { organizationId: true },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Get all published items where user is a recipient
    const recipientItems = await prisma.infoDeskRecipient.findMany({
      where: {
        userId,
        infoDeskItem: {
          status: 'published',
          organizationId: user.organizationId || null,
        },
      },
      include: {
        infoDeskItem: {
          include: {
            creator: { select: { id: true, name: true, email: true } },
            acknowledgments: {
              where: { userId },
            },
            _count: {
              select: {
                recipients: true,
                acknowledgments: true,
              },
            },
          },
        },
      },
    });

    // Get items created by the user (even if not a recipient) - for "All" tab
    const createdItems = await prisma.infoDeskItem.findMany({
      where: {
        createdById: userId,
        status: 'published',
        organizationId: user.organizationId || null,
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        acknowledgments: {
          where: { userId },
        },
        recipients: {
          where: { userId },
        },
        _count: {
          select: {
            recipients: true,
            acknowledgments: true,
          },
        },
      },
    });

    const now = new Date();
    
    // Map recipient items
    const recipientItemsMap = new Map();
    recipientItems.forEach((r) => {
      recipientItemsMap.set(r.infoDeskItem.id, {
        ...r.infoDeskItem,
        isRead: r.isRead,
        readAt: r.readAt,
        isAcknowledged: r.infoDeskItem.acknowledgments.length > 0,
        acknowledgment: r.infoDeskItem.acknowledgments[0] || null,
        isExpired: r.infoDeskItem.expiryDate ? isAfter(now, r.infoDeskItem.expiryDate) : false,
        isOverdue: r.infoDeskItem.acknowledgmentRequired === 'mandatory' &&
                   r.infoDeskItem.acknowledgeBy &&
                   !r.infoDeskItem.acknowledgments.length &&
                   isAfter(now, r.infoDeskItem.acknowledgeBy),
      });
    });

    // Map created items (if not already in recipientItemsMap)
    createdItems.forEach((item) => {
      if (!recipientItemsMap.has(item.id)) {
        const recipient = item.recipients && item.recipients.length > 0 ? item.recipients[0] : null;
        const mappedItem = {
          ...item,
          recipients: undefined, // Remove recipients array to avoid serialization issues
          isRead: recipient?.isRead ?? true, // Creator sees it as read
          readAt: recipient?.readAt ?? null,
          isAcknowledged: item.acknowledgments && item.acknowledgments.length > 0,
          acknowledgment: item.acknowledgments && item.acknowledgments.length > 0 ? item.acknowledgments[0] : null,
          isExpired: item.expiryDate ? isAfter(now, item.expiryDate) : false,
          isOverdue: item.acknowledgmentRequired === 'mandatory' &&
                     item.acknowledgeBy &&
                     (!item.acknowledgments || item.acknowledgments.length === 0) &&
                     isAfter(now, item.acknowledgeBy),
        };
        // Explicitly remove recipients to avoid any issues
        delete mappedItem.recipients;
        recipientItemsMap.set(item.id, mappedItem);
      }
    });

    let filteredItems = Array.from(recipientItemsMap.values());

    // Sort by pinned first, then by publishedAt (descending)
    filteredItems.sort((a, b) => {
      if (a.pinned !== b.pinned) {
        return a.pinned ? -1 : 1;
      }
      const aDate = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
      const bDate = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
      return bDate - aDate;
    });

    // Apply tab filter
    if (tab === 'unread') {
      filteredItems = filteredItems.filter((item) => !item.isRead);
    } else if (tab === 'pending_acknowledgment') {
      filteredItems = filteredItems.filter(
        (item) => item.acknowledgmentRequired === 'mandatory' && !item.isAcknowledged
      );
    } else if (tab === 'acknowledged') {
      filteredItems = filteredItems.filter((item) => item.isAcknowledged);
    } else if (tab === 'expired') {
      filteredItems = filteredItems.filter((item) => item.isExpired);
    }

    moduleReadCache.set(inboxKey, filteredItems);
    res.json(filteredItems);
  } catch (error: any) {
    console.error('Get InfoDesk inbox error:', error);
    res.status(500).json({ error: 'Failed to fetch InfoDesk inbox', details: error.message });
  }
};

/**
 * GET /api/infodesk/my-drafts
 * Get InfoDesk items created by the current user (drafts)
 */
export const getMyDrafts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const orgId = req.user!.organizationId;
    const draftsKey = buildCacheKey(TAB_NS.infoDeskDrafts, orgId, userId);
    const myItems = await moduleReadCache.getOrLoad(
      draftsKey,
      async () =>
        prisma.infoDeskItem.findMany({
          where: {
            createdById: userId,
            status: { in: ['draft', 'published'] },
          },
          include: {
            creator: { select: { id: true, name: true, email: true } },
            contactUser: { select: { id: true, name: true, email: true } },
            contactDepartment: { select: { id: true, name: true } },
            attachments: true,
            _count: {
              select: {
                recipients: true,
                acknowledgments: true,
              },
            },
          },
          orderBy: {
            updatedAt: 'desc',
          },
        }),
      { route: 'infodesk-drafts', orgId },
    );

    res.json(myItems);
  } catch (error: any) {
    console.error('Get my drafts error:', error);
    res.status(500).json({ error: 'Failed to fetch drafts', details: error.message });
  }
};

/**
 * GET /api/infodesk/:id
 * Get InfoDesk item detail
 */
export const getInfoDeskItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const item = await prisma.infoDeskItem.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        publishedBy: { select: { id: true, name: true, email: true } },
        contactUser: { select: { id: true, name: true, email: true } },
        contactDepartment: { select: { id: true, name: true } },
        attachments: {
          include: {
            uploadedBy: { select: { id: true, name: true, email: true } },
          },
        },
        acknowledgments: {
          where: { userId },
        },
        recipients: {
          where: { userId },
        },
        _count: {
          select: {
            recipients: true,
            acknowledgments: true,
          },
        },
      },
    });

    if (!item) {
      res.status(404).json({ error: 'InfoDesk item not found' });
      return;
    }

    // Mark as read if user is a recipient
    if (item.recipients.length > 0 && !item.recipients[0].isRead) {
      await prisma.infoDeskRecipient.update({
        where: { id: item.recipients[0].id },
        data: {
          isRead: true,
          readAt: new Date(),
        },
      });
    }

    const now = new Date();
    const result = {
      ...item,
      isRead: item.recipients[0]?.isRead || false,
      isAcknowledged: item.acknowledgments.length > 0,
      acknowledgment: item.acknowledgments[0] || null,
      isExpired: item.expiryDate ? isAfter(now, item.expiryDate) : false,
      isOverdue: item.acknowledgmentRequired === 'mandatory' &&
                 item.acknowledgeBy &&
                 !item.acknowledgments.length &&
                 isAfter(now, item.acknowledgeBy),
    };

    res.json(result);
  } catch (error: any) {
    console.error('Get InfoDesk item error:', error);
    res.status(500).json({ error: 'Failed to fetch InfoDesk item' });
  }
};

/**
 * POST /api/infodesk/:id/acknowledge
 * Acknowledge an InfoDesk item (reuse reminder acknowledgment logic)
 */
export const acknowledgeInfoDeskItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { comment } = req.body;
    const userId = req.user!.userId;

    const item = await prisma.infoDeskItem.findUnique({
      where: { id },
      include: {
        acknowledgments: {
          where: { userId },
        },
      },
    });

    if (!item) {
      res.status(404).json({ error: 'InfoDesk item not found' });
      return;
    }

    // Check if already acknowledged
    if (item.acknowledgments.length > 0) {
      res.status(400).json({ error: 'Item already acknowledged' });
      return;
    }

    // Check if user is a recipient
    const recipient = await prisma.infoDeskRecipient.findFirst({
      where: {
        infoDeskItemId: id,
        userId,
      },
    });

    if (!recipient) {
      res.status(403).json({ error: 'You are not a recipient of this item' });
      return;
    }

    // Create acknowledgment
    const acknowledgment = await prisma.infoDeskAcknowledgment.create({
      data: {
        infoDeskItemId: id,
        userId,
        comment: comment || null,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    invalidateInfoDeskCachesForOrg(req.user?.organizationId);
    res.json(acknowledgment);
  } catch (error: any) {
    console.error('Acknowledge InfoDesk item error:', error);
    res.status(500).json({ error: 'Failed to acknowledge InfoDesk item' });
  }
};

/**
 * GET /api/infodesk/:id/tracking
 * Get acknowledgment tracking for an InfoDesk item (admin/sender view)
 */
export const getInfoDeskTracking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const item = await prisma.infoDeskItem.findUnique({
      where: { id },
      include: {
        recipients: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                department: { select: { id: true, name: true } },
              },
            },
            department: { select: { id: true, name: true } },
          },
        },
        acknowledgments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                department: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });

    if (!item) {
      res.status(404).json({ error: 'InfoDesk item not found' });
      return;
    }

    // Check permissions (creator or admin)
    const isCreator = item.createdById === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';

    if (!isCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the creator or admin can view tracking' });
      return;
    }

    const now = new Date();
    const acknowledgmentMap = new Map(
      item.acknowledgments.map((ack) => [ack.userId, ack])
    );

    const trackingData = item.recipients.map((recipient) => {
      const acknowledgment = acknowledgmentMap.get(recipient.userId || '');
      const isOverdue = item.acknowledgmentRequired === 'mandatory' &&
                       item.acknowledgeBy &&
                       !acknowledgment &&
                       isAfter(now, item.acknowledgeBy);

      return {
        id: recipient.id,
        userId: recipient.userId,
        userName: recipient.user?.name || 'Unknown',
        userEmail: recipient.user?.email || '',
        department: recipient.user?.department?.name || recipient.department?.name || 'No Department',
        status: acknowledgment ? 'acknowledged' : (isOverdue ? 'overdue' : 'pending'),
        acknowledgedAt: acknowledgment?.acknowledgedAt || null,
        comment: acknowledgment?.comment || null,
        isRead: recipient.isRead,
        readAt: recipient.readAt,
        lastSeen: recipient.readAt || null,
      };
    });

    const stats = {
      totalSent: item.recipients.length,
      acknowledged: item.acknowledgments.length,
      pending: item.recipients.length - item.acknowledgments.length,
      overdue: trackingData.filter((t) => t.status === 'overdue').length,
    };

    res.json({
      item: {
        id: item.id,
        title: item.title,
        informationType: item.informationType,
        publishedAt: item.publishedAt,
      },
      stats,
      tracking: trackingData,
    });
  } catch (error: any) {
    console.error('Get InfoDesk tracking error:', error);
    res.status(500).json({ error: 'Failed to fetch InfoDesk tracking' });
  }
};

/**
 * POST /api/infodesk/:id/remind
 * Send reminders to pending users
 */
export const remindPendingUsers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const item = await prisma.infoDeskItem.findUnique({
      where: { id },
      include: {
        recipients: {
          include: {
            user: true,
          },
        },
        acknowledgments: {
          select: { userId: true },
        },
      },
    });

    if (!item) {
      res.status(404).json({ error: 'InfoDesk item not found' });
      return;
    }

    // Check permissions
    const isCreator = item.createdById === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';

    if (!isCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the creator or admin can send reminders' });
      return;
    }

    const acknowledgedUserIds = new Set(item.acknowledgments.map((a) => a.userId));
    const pendingRecipients = item.recipients.filter(
      (r) => r.userId && !acknowledgedUserIds.has(r.userId)
    );

    // Create reminder records and send notifications
    const reminders = await Promise.all(
      pendingRecipients.map(async (recipient) => {
        if (!recipient.userId) return null;

        const reminder = await prisma.infoDeskReminder.create({
          data: {
            infoDeskItemId: id,
            userId: recipient.userId,
            reminderType: 'manual',
          },
        });

        // Send notification
        await createNotification({
          userId: recipient.userId,
          type: NotificationTypes.INFO_DESK_REMINDER,
          title: 'Reminder: Action Required',
          message: `Please acknowledge: ${item.title}`,
          link: `/infodesk/${id}`,
          metadata: { infoDeskItemId: id },
        });

        return reminder;
      })
    );

    invalidateInfoDeskCachesForOrg(req.user?.organizationId);
    res.json({
      message: `Reminders sent to ${reminders.filter((r) => r !== null).length} users`,
      reminders: reminders.filter((r) => r !== null),
    });
  } catch (error: any) {
    console.error('Remind pending users error:', error);
    res.status(500).json({ error: 'Failed to send reminders' });
  }
};

