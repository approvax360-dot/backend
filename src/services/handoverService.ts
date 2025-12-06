import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export enum HandoverType {
  INTERNAL = 'INTERNAL',  // Issue/Accept within organization
  EXTERNAL = 'EXTERNAL',  // OTP-based to vendor/third party
}

export interface IssueHandoverParams {
  entityType: 'cheque' | 'document' | 'file'; // Extensible for future use
  entityId: string;
  fromUserId: string;
  toUserId?: string; // For internal transfers
  toRole?: string;   // For role-based transfers
  notes?: string;
  metadata?: Record<string, any>;
}

export interface AcceptHandoverParams {
  entityType: 'cheque' | 'document' | 'file';
  entityId: string;
  acceptedBy: string;
  notes?: string;
  metadata?: Record<string, any>;
}

export class HandoverService {
  /**
   * Issue a handover (internal transfer)
   */
  static async issueHandover(params: IssueHandoverParams) {
    const { entityType, entityId, fromUserId, toUserId, toRole, notes, metadata } = params;

    // Get from user
    const fromUser = await prisma.user.findUnique({
      where: { id: fromUserId },
      select: { id: true, name: true, role: true, organizationId: true },
    });

    if (!fromUser) {
      throw new Error('From user not found');
    }

    // Create custody log (only for cheques currently)
    if (entityType !== 'cheque') {
      throw new Error('Custody log currently only supports cheques. Document/file support coming soon.');
    }

    const custodyLog = await prisma.custodyLog.create({
      data: {
        chequeId: entityId,
        fromRole: fromUser.role,
        toRole: toRole || 'UNKNOWN',
        notes: notes || `Handed over by ${fromUser.name}`,
        createdBy: fromUserId,
        attachmentRefs: metadata ? JSON.stringify(metadata) : null,
      },
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        chequeId: entityType === 'cheque' ? entityId : null,
        action: 'HANDOVER_ISSUED',
        userId: fromUserId,
        details: JSON.stringify({
          entityType,
          entityId,
          toUserId,
          toRole,
          custodyLogId: custodyLog.id,
          metadata,
        }),
      },
    });

    return custodyLog;
  }

  /**
   * Accept a handover (internal transfer)
   */
  static async acceptHandover(params: AcceptHandoverParams) {
    const { entityType, entityId, acceptedBy, notes, metadata } = params;

    // Get accepting user
    const acceptingUser = await prisma.user.findUnique({
      where: { id: acceptedBy },
      select: { id: true, name: true, role: true },
    });

    if (!acceptingUser) {
      throw new Error('Accepting user not found');
    }

    // Find the latest custody log for this entity (only for cheques currently)
    if (entityType !== 'cheque') {
      throw new Error('Custody log currently only supports cheques. Document/file support coming soon.');
    }

    const latestCustodyLog = await prisma.custodyLog.findFirst({
      where: {
        chequeId: entityId,
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!latestCustodyLog) {
      throw new Error('No pending handover found');
    }

    // Update custody log
    const updatedLog = await prisma.custodyLog.update({
      where: { id: latestCustodyLog.id },
      data: {
        toRole: acceptingUser.role,
        notes: notes || `${latestCustodyLog.notes} - Accepted by ${acceptingUser.name}`,
      },
    });

    // Create audit log
    await prisma.auditLog.create({
      data: {
        chequeId: entityType === 'cheque' ? entityId : null,
        action: 'HANDOVER_ACCEPTED',
        userId: acceptedBy,
        details: JSON.stringify({
          entityType,
          entityId,
          custodyLogId: updatedLog.id,
          metadata,
        }),
      },
    });

    return updatedLog;
  }

  /**
   * Get custody history for an entity (currently only supports cheques)
   */
  static async getCustodyHistory(entityType: 'cheque' | 'document' | 'file', entityId: string) {
    if (entityType !== 'cheque') {
      throw new Error('Custody history currently only supports cheques. Document/file support coming soon.');
    }

    return await prisma.custodyLog.findMany({
      where: {
        chequeId: entityId,
      },
      include: {
        createdByUser: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
  }
}

