import prisma from '../database';

/**
 * Get or create a direct conversation between two users
 */
export const getOrCreateDirectConversation = async (
  userId1: string,
  userId2: string
) => {
  try {
    // Check if direct conversation already exists
    // Use a more reliable query: find conversations where user is participant, then filter
    const user1Conversations = await prisma.conversationParticipant.findMany({
      where: {
        userId: userId1,
        conversation: {
          type: 'direct',
        },
      },
      include: {
        conversation: {
          include: {
            participants: {
              include: {
                user: {
                  select: {
                    id: true,
                    name: true,
                    email: true,
                  },
                },
              },
            },
            createdBy: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
      },
    });

    // Check if any of these conversations also has userId2 as participant
    for (const participant of user1Conversations) {
      const conversation = participant.conversation;
      if (conversation.participants.length === 2) {
        const participantIds = conversation.participants.map((p) => p.userId);
        if (participantIds.includes(userId1) && participantIds.includes(userId2)) {
          return conversation;
        }
      }
    }

    // Create new direct conversation
    const conversation = await prisma.conversation.create({
      data: {
        type: 'direct',
        createdById: userId1,
        participants: {
          create: [
            { userId: userId1, role: 'member' },
            { userId: userId2, role: 'member' },
          ],
        },
      },
      include: {
        participants: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return conversation;
  } catch (error: any) {
    console.error('getOrCreateDirectConversation error:', error);
    console.error('Error details:', {
      userId1,
      userId2,
      message: error.message,
      code: error.code,
      meta: error.meta,
    });
    throw error; // Re-throw to be caught by controller
  }
};

/**
 * Calculate unread message count for a conversation
 */
export const calculateUnreadCount = async (
  conversationId: string,
  userId: string
): Promise<number> => {
  const participant = await prisma.conversationParticipant.findUnique({
    where: {
      conversationId_userId: {
        conversationId,
        userId,
      },
    },
  });

  if (!participant || !participant.lastReadAt) {
    // Count all messages if never read
    return await prisma.message.count({
      where: {
        conversationId,
        OR: [
          { deletedAt: { isSet: false } },
          { deletedAt: null },
        ],
        senderId: { not: userId }, // Don't count own messages
      },
    });
  }

  // Count messages after last read
  return await prisma.message.count({
    where: {
      conversationId,
      createdAt: { gt: participant.lastReadAt },
      OR: [
        { deletedAt: { isSet: false } },
        { deletedAt: null },
      ],
      senderId: { not: userId },
    },
  });
};

/**
 * Format message for Socket.IO emission
 */
export const formatMessageForSocket = (message: any) => {
  return {
    id: message.id,
    conversationId: message.conversationId,
    senderId: message.senderId,
    sender: message.sender
      ? {
          id: message.sender.id,
          name: message.sender.name,
          email: message.sender.email,
        }
      : null,
    content: message.content,
    type: message.type,
    fileUrl: message.fileUrl,
    fileName: message.fileName,
    fileSize: message.fileSize,
    replyToId: message.replyToId,
    taskId: message.taskId ?? null,
    commentId: message.commentId ?? null,
    taskMetadata: (() => {
      if (!message.taskMetadata) {
        return message.taskId
          ? { title: 'Open task', link: `/tasks/${message.taskId}` }
          : null;
      }
      try {
        return typeof message.taskMetadata === 'string' ? JSON.parse(message.taskMetadata) : message.taskMetadata;
      } catch {
        return null;
      }
    })(),
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
};

/**
 * Create a task_mention message in chat when user is @mentioned in a task comment.
 * Creates or reuses direct conversation between commenter and mentioned user.
 */
export const createTaskMentionMessage = async (params: {
  commenterId: string;
  mentionedUserId: string;
  taskId: string;
  commentId: string;
  content: string;
  taskTitle: string;
  taskStatus?: string | null;
  io?: any;
}) => {
  const { commenterId, mentionedUserId, taskId, commentId, content, taskTitle, taskStatus, io } = params;
  if (commenterId === mentionedUserId) return;  const conversation = await getOrCreateDirectConversation(commenterId, mentionedUserId);
  const taskMetadata = JSON.stringify({
    title: taskTitle,
    status: taskStatus ?? 'open',
    link: `/tasks/${taskId}`,
  });  const message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      senderId: commenterId,
      content,
      type: 'task_mention',
      taskId,
      commentId,
      taskMetadata,
    },
    include: {
      sender: { select: { id: true, name: true, email: true } },
    },
  });  await prisma.conversation.update({
    where: { id: conversation.id },
    data: { lastMessageAt: new Date() },
  });  if (io) {
    const formattedMsg = formatMessageForSocket(message);

    // Emit to conversation room (for sender if they happen to be viewing it)
    io.to(`conversation:${conversation.id}`).emit('new_message', {
      message: formattedMsg,
      conversationId: conversation.id,
    });    // Emit to the mentioned user's personal room so their unread badge updates
    // even if the chat panel is closed or they're viewing another conversation
    io.to(`user:${mentionedUserId}`).emit('new_chat_notification', {
      conversationId: conversation.id,
      message: formattedMsg,
      senderId: commenterId,
    });
  }

  return message;
};