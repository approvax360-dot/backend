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
        deletedAt: null,
        senderId: { not: userId }, // Don't count own messages
      },
    });
  }

  // Count messages after last read
  return await prisma.message.count({
    where: {
      conversationId,
      createdAt: { gt: participant.lastReadAt },
      deletedAt: null,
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
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
};

