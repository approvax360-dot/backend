import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import {
  getOrCreateDirectConversation,
  calculateUnreadCount,
  formatMessageForSocket,
} from '../services/chatService';
import { getOrganizationUserIds } from '../utils/organizationFilter';

/**
 * Get user's conversations with last message and unread counts
 */
export const getConversations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const now = new Date();
    let orgUserIds = await getOrganizationUserIds(req);
    // Ensure current user is included so their own conversations always appear
    if (orgUserIds.length > 0 && !orgUserIds.includes(userId)) {
      orgUserIds = [...orgUserIds, userId];
    }

    // Get all conversations where user is a participant
    // Also filter to only include conversations with participants from the same organization
    const whereClause: any = {
      userId,
      archived: false,
      // Mongo stores optional fields as "unset" in many records (not null).
      // Include conversations when snooze is not set OR snooze has expired.
      OR: [
        { snoozedUntil: { isSet: false } },
        { snoozedUntil: { lt: now } },
      ],
    };

    // If user has organization, only show conversations with users from same org
    if (orgUserIds.length > 0) {
      whereClause.conversation = {
        participants: {
          some: {
            userId: { in: orgUserIds },
          },
        },
      };
    }

    const participants = await prisma.conversationParticipant.findMany({
      where: whereClause,
      include: {
        conversation: {
          include: {
            createdBy: {
              select: { id: true, name: true, email: true },
            },
            participants: {
              include: {
                user: {
                  select: { id: true, name: true, email: true },
                },
              },
            },
            messages: {
              where: {
                OR: [
                  { deletedAt: { isSet: false } },
                  { deletedAt: null },
                ],
              },
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: {
                sender: {
                  select: { id: true, name: true, email: true },
                },
              },
            },
          },
        },
      },
      orderBy: {
        conversation: {
          lastMessageAt: 'desc',
        },
      },
    });

    // Format conversations with unread counts
    const conversations = await Promise.all(
      participants.map(async (participant) => {
        const conversation = participant.conversation;
        const unreadCount = await calculateUnreadCount(conversation.id, userId);

        // Get other participants for direct chats
        const otherParticipants = conversation.participants.filter(
          (p) => p.userId !== userId
        );

        return {
          id: conversation.id,
          type: conversation.type,
          name:
            conversation.type === 'direct'
              ? otherParticipants[0]?.user?.name || 
                otherParticipants[0]?.user?.email?.split('@')[0] || 
                'Unknown User'
              : conversation.name,
          avatar: conversation.avatar,
          lastMessage: conversation.messages[0]
            ? formatMessageForSocket(conversation.messages[0])
            : null,
          participants: conversation.participants.map((p) => ({
            id: p.user?.id || 'unknown',
            name: p.user?.name || 'Unknown User',
            email: p.user?.email || '',
          })),
          unreadCount,
          muted: participant.muted,
          snoozedUntil: participant.snoozedUntil,
          lastMessageAt: conversation.lastMessageAt,
          createdAt: conversation.createdAt,
        };
      })
    );

    res.json(conversations);
  } catch (error: any) {
    console.error('Get conversations error:', error);
    res.status(500).json({ error: 'Failed to fetch conversations' });
  }
};

/**
 * Create a new conversation (direct or group)
 */
export const createConversation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { type, userIds, name, description, avatar } = req.body;
    const creatorId = req.user!.userId;

    if (!type || !['direct', 'group'].includes(type)) {
      res.status(400).json({ error: 'Invalid conversation type' });
      return;
    }

    if (type === 'direct') {
      if (!userIds || !Array.isArray(userIds) || userIds.length !== 1) {
        res.status(400).json({ error: 'Direct conversation requires exactly one other user' });
        return;
      }

      // Prevent self-chat
      if (userIds[0] === creatorId) {
        res.status(400).json({ error: 'Cannot create conversation with yourself' });
        return;
      }

      const conversation = await getOrCreateDirectConversation(creatorId, userIds[0]);
      
      // Format response to match getConversations format
      const unreadCount = await calculateUnreadCount(conversation.id, creatorId);
      const otherParticipants = conversation.participants.filter(
        (p) => p.userId !== creatorId
      );
      
      // Get participant record for current user
      const currentParticipant = conversation.participants.find(
        (p) => p.userId === creatorId
      );
      
      const formattedConversation = {
        id: conversation.id,
        type: conversation.type,
        name:
          conversation.type === 'direct'
            ? otherParticipants[0]?.user?.name || 
              otherParticipants[0]?.user?.email?.split('@')[0] || 
              'Unknown User'
            : conversation.name,
        avatar: conversation.avatar,
        lastMessage: null,
        participants: conversation.participants.map((p) => ({
          id: p.user?.id || 'unknown',
          name: p.user?.name || 'Unknown User',
          email: p.user?.email || '',
        })),
        unreadCount,
        muted: currentParticipant?.muted || false,
        snoozedUntil: currentParticipant?.snoozedUntil || null,
        lastMessageAt: conversation.lastMessageAt,
        createdAt: conversation.createdAt,
      };
      
      res.status(201).json(formattedConversation);
      return;
    }

    // Group conversation
    if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
      res.status(400).json({ error: 'Group conversation requires at least one other user' });
      return;
    }

    if (!name) {
      res.status(400).json({ error: 'Group conversation requires a name' });
      return;
    }

    // Include creator in participants
    const allUserIds = [creatorId, ...userIds];
    const uniqueUserIds = Array.from(new Set(allUserIds));

    const conversation = await prisma.conversation.create({
      data: {
        type: 'group',
        name,
        description,
        avatar,
        createdById: creatorId,
        participants: {
          create: uniqueUserIds.map((uid, index) => ({
            userId: uid,
            role: uid === creatorId ? 'admin' : 'member',
          })),
        },
      },
      include: {
        participants: {
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
          },
        },
        createdBy: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    res.status(201).json(conversation);
  } catch (error: any) {
    console.error('Create conversation error:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
      meta: error.meta,
      stack: error.stack,
    });
    res.status(500).json({ 
      error: 'Failed to create conversation', 
      details: process.env.NODE_ENV === 'development' ? error.message : undefined 
    });
  }
};

/**
 * Get conversation details
 */
export const getConversation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    // Verify user is participant
    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId,
        },
      },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const conversation = await prisma.conversation.findUnique({
      where: { id },
      include: {
        createdBy: {
          select: { id: true, name: true, email: true },
        },
        participants: {
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
          },
        },
      },
    });

    if (!conversation) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    res.json(conversation);
  } catch (error: any) {
    console.error('Get conversation error:', error);
    res.status(500).json({ error: 'Failed to fetch conversation' });
  }
};

/**
 * Get messages for a conversation (paginated)
 */
export const getMessages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    const { cursor, limit = 50 } = req.query;

    // Verify user is participant
    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId,
        },
      },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const messages = await prisma.message.findMany({
      where: {
        conversationId: id,
        OR: [
          { deletedAt: { isSet: false } },
          { deletedAt: null },
        ],
        ...(cursor
          ? {
              createdAt: {
                lt: new Date(cursor as string),
              },
            }
          : {}),
      },
      include: {
        sender: {
          select: { id: true, name: true, email: true },
        },
        replyTo: {
          include: {
            sender: {
              select: { id: true, name: true, email: true },
            },
          },
        },
        reactions: {
          include: {
            user: {
              select: { id: true, name: true },
            },
          },
        },
        readBy: {
          select: {
            userId: true,
            readAt: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: Number(limit),
    });

    // Reverse to show oldest first
    messages.reverse();

    res.json({
      messages: messages.map(formatMessageForSocket),
      nextCursor: messages.length > 0 ? messages[messages.length - 1].createdAt : null,
    });
  } catch (error: any) {
    console.error('Get messages error:', error);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
};

/**
 * Send a message
 */
export const sendMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { content, type = 'text', fileUrl, fileName, fileSize, replyToId } = req.body;
    const senderId = req.user!.userId;

    if (!content && type === 'text') {
      res.status(400).json({ error: 'Message content is required' });
      return;
    }

    // Verify user is participant
    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId: senderId,
        },
      },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // Create message
    const message = await prisma.message.create({
      data: {
        conversationId: id,
        senderId,
        content: content || '',
        type,
        fileUrl,
        fileName,
        fileSize,
        replyToId,
      },
      include: {
        sender: {
          select: { id: true, name: true, email: true },
        },
        replyTo: {
          include: {
            sender: {
              select: { id: true, name: true, email: true },
            },
          },
        },
      },
    });

    // Update conversation lastMessageAt
    await prisma.conversation.update({
      where: { id },
      data: { lastMessageAt: new Date() },
    });

    // Emit via Socket.IO
    const io = req.app.get('io');
    if (io) {
      const formattedMessage = formatMessageForSocket(message);

      // Emit to the conversation room (for users actively viewing it)
      io.to(`conversation:${id}`).emit('new_message', {
        message: formattedMessage,
        conversationId: id,
      });

      // Also emit to each participant's personal room so unread badges update
      // even when the recipient is not currently viewing that conversation
      const allParticipants = await prisma.conversationParticipant.findMany({
        where: { conversationId: id },
        select: { userId: true },
      });
      for (const p of allParticipants) {
        io.to(`user:${p.userId}`).emit('new_chat_notification', {
          conversationId: id,
          message: formattedMessage,
          senderId,
        });
      }
    }

    res.status(201).json(formatMessageForSocket(message));
  } catch (error: any) {
    console.error('Send message error:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
};

/**
 * Mark messages as read
 */
export const markAsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const message = await prisma.message.findUnique({
      where: { id },
      include: { conversation: true },
    });

    if (!message) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    // Verify user is participant
    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: message.conversationId,
          userId,
        },
      },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // Create or update read receipt
    await prisma.messageRead.upsert({
      where: {
        messageId_userId: {
          messageId: id,
          userId,
        },
      },
      create: {
        messageId: id,
        userId,
      },
      update: {
        readAt: new Date(),
      },
    });

    // Update participant lastReadAt
    await prisma.conversationParticipant.update({
      where: {
        conversationId_userId: {
          conversationId: message.conversationId,
          userId,
        },
      },
      data: {
        lastReadAt: new Date(),
      },
    });

    // Emit read receipt
    const io = req.app.get('io');
    if (io) {
      io.to(`conversation:${message.conversationId}`).emit('message_read', {
        messageId: id,
        userId,
        readAt: new Date(),
      });
    }

    res.json({ success: true });
  } catch (error: any) {
    console.error('Mark as read error:', error);
    res.status(500).json({ error: 'Failed to mark as read' });
  }
};

/**
 * Add or remove reaction
 */
export const addReaction = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { emoji } = req.body;
    const userId = req.user!.userId;

    if (!emoji) {
      res.status(400).json({ error: 'Emoji is required' });
      return;
    }

    const message = await prisma.message.findUnique({
      where: { id },
    });

    if (!message) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    // Check if reaction already exists
    const existing = await prisma.messageReaction.findUnique({
      where: {
        messageId_userId_emoji: {
          messageId: id,
          userId,
          emoji,
        },
      },
    });

    if (existing) {
      // Remove reaction
      await prisma.messageReaction.delete({
        where: {
          messageId_userId_emoji: {
            messageId: id,
            userId,
            emoji,
          },
        },
      });
      res.json({ action: 'removed' });
    } else {
      // Add reaction
      await prisma.messageReaction.create({
        data: {
          messageId: id,
          userId,
          emoji,
        },
      });
      res.json({ action: 'added' });
    }

    // Emit update
    const io = req.app.get('io');
    if (io) {
      io.to(`conversation:${message.conversationId}`).emit('reaction_updated', {
        messageId: id,
        conversationId: message.conversationId,
      });
    }
  } catch (error: any) {
    console.error('Add reaction error:', error);
    res.status(500).json({ error: 'Failed to update reaction' });
  }
};

/**
 * Update conversation (name, avatar, etc.)
 */
export const updateConversation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, description, avatar } = req.body;
    const userId = req.user!.userId;

    // Verify user is admin of conversation
    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId,
        },
      },
      include: {
        conversation: true,
      },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const isAdmin = participant.role === 'admin' || participant.conversation.createdById === userId;
    if (!isAdmin) {
      res.status(403).json({ error: 'Only admins can update conversation' });
      return;
    }

    const conversation = await prisma.conversation.update({
      where: { id },
      data: {
        ...(name !== undefined && { name }),
        ...(description !== undefined && { description }),
        ...(avatar !== undefined && { avatar }),
      },
      include: {
        participants: {
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
          },
        },
      },
    });

    res.json(conversation);
  } catch (error: any) {
    console.error('Update conversation error:', error);
    res.status(500).json({ error: 'Failed to update conversation' });
  }
};

/**
 * Add participant to group chat
 */
export const addParticipant = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { userId: newUserId } = req.body;
    const userId = req.user!.userId;

    if (!newUserId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }

    // Verify user is admin and conversation is group
    const conversation = await prisma.conversation.findUnique({
      where: { id },
    });

    if (!conversation || conversation.type !== 'group') {
      res.status(400).json({ error: 'Conversation not found or not a group chat' });
      return;
    }

    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId,
        },
      },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const isAdmin = participant.role === 'admin' || conversation.createdById === userId;
    if (!isAdmin) {
      res.status(403).json({ error: 'Only admins can add participants' });
      return;
    }

    // Check if already participant
    const existing = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId: newUserId,
        },
      },
    });

    if (existing) {
      res.status(400).json({ error: 'User is already a participant' });
      return;
    }

    await prisma.conversationParticipant.create({
      data: {
        conversationId: id,
        userId: newUserId,
        role: 'member',
      },
    });

    res.json({ success: true });
  } catch (error: any) {
    console.error('Add participant error:', error);
    res.status(500).json({ error: 'Failed to add participant' });
  }
};

/**
 * Remove participant from group chat
 */
export const removeParticipant = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, userId: targetUserId } = req.params;
    const userId = req.user!.userId;

    // Verify user is admin or removing themselves
    const participant = await prisma.conversationParticipant.findUnique({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId,
        },
      },
      include: { conversation: true },
    });

    if (!participant) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    const isAdmin = participant.role === 'admin' || participant.conversation.createdById === userId;
    const isSelf = targetUserId === userId;

    if (!isAdmin && !isSelf) {
      res.status(403).json({ error: 'Only admins can remove other participants' });
      return;
    }

    await prisma.conversationParticipant.delete({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId: targetUserId,
        },
      },
    });

    res.json({ success: true });
  } catch (error: any) {
    console.error('Remove participant error:', error);
    res.status(500).json({ error: 'Failed to remove participant' });
  }
};

/**
 * Search users for starting conversations
 * Scoped to same organization when user has org (team chat)
 */
export const searchUsers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { q } = req.query;
    const userId = req.user!.userId;
    const orgId = req.user?.organizationId;

    if (!q || typeof q !== 'string') {
      res.status(400).json({ error: 'Search query is required' });
      return;
    }

    const whereClause: any = {
      id: { not: userId },
      active: true,
      OR: [
        { name: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ],
    };
    // Restrict to same organization for team chat (super admins see all)
    if (orgId && !req.user?.isSuperAdmin) {
      whereClause.organizationId = orgId;
    }

    const users = await prisma.user.findMany({
      where: whereClause,
      select: {
        id: true,
        name: true,
        email: true,
      },
      take: 20,
    });

    res.json(users);
  } catch (error: any) {
    console.error('Search users error:', error);
    res.status(500).json({ error: 'Failed to search users' });
  }
};

/**
 * Snooze conversation
 */
export const snoozeConversation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { duration } = req.body; // Duration in hours
    const userId = req.user!.userId;

    const snoozedUntil = duration
      ? new Date(Date.now() + duration * 60 * 60 * 1000)
      : null;

    await prisma.conversationParticipant.update({
      where: {
        conversationId_userId: {
          conversationId: id,
          userId,
        },
      },
      data: {
        snoozedUntil,
      },
    });

    res.json({ success: true, snoozedUntil });
  } catch (error: any) {
    console.error('Snooze conversation error:', error);
    res.status(500).json({ error: 'Failed to snooze conversation' });
  }
};

