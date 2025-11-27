import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { createTaskFromActionItem } from '../services/documentService';
import { buildOrganizationFilter, verifyOrganizationAccess } from '../utils/organizationFilter';

// Get all documents by project and document type (projectId is optional)
export const getDocumentsByProjectAndType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { projectId, documentTypeId } = req.params;
    const { departmentId } = req.query; // Optional department filter

    const where: any = {
      documentTypeId,
    };

    // Only add projectId filter if it's provided and not 'all'
    if (projectId && projectId !== 'all') {
      where.projectId = projectId;
    }

    if (departmentId) {
      where.departmentId = departmentId;
    }

    // Add organization filtering via project
    // BUT: Only apply if projectId is not specified (to avoid conflicts)
    // OR: If projectId is specified, verify it belongs to user's org
    const orgFilter = buildOrganizationFilter(req);
    if (orgFilter.organizationId) {
      // If a specific project is selected, verify it belongs to the org
      if (projectId && projectId !== 'all') {
        const project = await prisma.project.findUnique({
          where: { id: projectId },
          select: { organizationId: true },
        });
        
        // If project exists but doesn't belong to user's org, deny access
        if (project && project.organizationId && project.organizationId !== orgFilter.organizationId) {
          res.status(403).json({ error: 'Access denied: Project belongs to a different organization' });
          return;
        }
        
        // If project doesn't have organizationId, allow access (backward compatibility)
        // Don't add organization filter in this case
      } else {
        // No specific project - filter by organization
        where.project = {
          organizationId: orgFilter.organizationId,
        };
      }
    }

    const documents = await prisma.document.findMany({
      where,
      include: {
        documentType: {
          select: {
            id: true,
            name: true,
            displayName: true,
            icon: true,
            color: true,
          },
        },
        project: {
          select: {
            id: true,
            name: true,
            color: true,
            organizationId: true,
          },
        },
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        _count: {
          select: {
            agendaItems: true,
            participants: true,
            attachments: true,
          },
        },
      },
      orderBy: {
        sequenceNumber: 'desc',
      },
    });

    res.json(documents);
  } catch (error: any) {
    console.error('Get documents error:', error);
    res.status(500).json({ error: 'Failed to fetch documents' });
  }
};

// Legacy: Get all documents in a folder (for backward compatibility)
export const getDocumentsByFolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { folderId } = req.params;

    const documents = await prisma.document.findMany({
      where: {
        folderId,
      },
      include: {
        documentType: {
          select: {
            id: true,
            name: true,
            displayName: true,
            icon: true,
            color: true,
          },
        },
        project: {
          select: {
            id: true,
            name: true,
            color: true,
            organizationId: true,
          },
        },
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        _count: {
          select: {
            agendaItems: true,
            participants: true,
            attachments: true,
          },
        },
      },
      orderBy: {
        sequenceNumber: 'desc',
      },
    });

    res.json(documents);
  } catch (error: any) {
    console.error('Get documents error:', error);
    res.status(500).json({ error: 'Failed to fetch documents' });
  }
};

// Get document by ID
export const getDocumentById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    if (!id) {
      res.status(400).json({ error: 'Document ID is required' });
      return;
    }

    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            color: true,
            organizationId: true,
          },
        },
        folder: {
          select: {
            id: true,
            name: true,
            description: true,
            color: true,
          },
        },
        department: {
          select: {
            id: true,
            name: true,
          },
        },
        documentType: {
          select: {
            id: true,
            name: true,
            displayName: true,
            icon: true,
            color: true,
          },
        },
        template: {
          select: {
            id: true,
            name: true,
            templateJson: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        updatedBy: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        agendaItems: {
          include: {
            assignedTo: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            decisionMaker: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          orderBy: {
            itemNumber: 'asc',
          },
        },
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
          orderBy: {
            role: 'asc',
          },
        },
        // Note: approvers are fetched separately to handle deleted users
        attachments: {
          orderBy: {
            createdAt: 'desc',
          },
        },
        comments: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          orderBy: {
            createdAt: 'desc',
          },
        },
      },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    // Verify organization access via project
    const hasAccess = await verifyOrganizationAccess(req, document.project?.organizationId || null);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Document belongs to a different organization' });
      return;
    }

    // Fetch approvers separately to handle cases where approver user was deleted
    // We use a try-catch here because some approvers might reference deleted users
    let approvers: any[] = [];
    try {
      approvers = await prisma.documentApprover.findMany({
        where: {
          documentId: id,
        },
        include: {
          approver: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
        orderBy: {
          levelOrder: 'asc',
        },
      });
      // Filter out any approvers where the approver user was deleted
      approvers = approvers.filter((a: any) => a.approver !== null);
    } catch (approverError: any) {
      console.warn('Failed to fetch approvers, continuing without them:', approverError.message);
      // Continue without approvers if there's an error
    }

    // Add approvers to document
    const documentWithApprovers = {
      ...document,
      approvers,
    };

    res.json(documentWithApprovers);
  } catch (error: any) {
    const documentId = req.params.id;
    console.error('Get document error:', error);
    console.error('Error message:', error.message);
    console.error('Error stack:', error.stack);
    console.error('Error code:', error.code);
    console.error('Error meta:', error.meta);
    console.error('Document ID:', documentId);
    
    // Check for specific Prisma errors
    if (error.code === 'P2025') {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    
    if (error.code === 'P2003') {
      res.status(500).json({ 
        error: 'Database constraint violation',
        details: 'A referenced record does not exist'
      });
      return;
    }
    
    res.status(500).json({ 
      error: 'Failed to fetch document',
      details: error.message || 'Unknown error',
      code: error.code || 'UNKNOWN'
    });
  }
};

// Create document
export const createDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      projectId,
      folderId, // Optional: for backward compatibility
      documentTypeId,
      departmentId, // Optional: department tag
      templateId,
      title,
      meetingDate,
      meetingTime,
      meetingLocation,
      meetingDuration,
      summary,
      notes,
      conclusion,
      participants,
      agendaItems,
    } = req.body;

    if (!projectId || !documentTypeId || !title) {
      res.status(400).json({ error: 'Project ID, document type ID, and title are required' });
      return;
    }

    // Verify document type exists
    const documentType = await prisma.documentType.findUnique({
      where: { id: documentTypeId },
    });

    if (!documentType) {
      res.status(404).json({ error: 'Document type not found' });
      return;
    }

    // Get next sequence number for this project + document type combination
    const lastDocument = await prisma.document.findFirst({
      where: {
        projectId,
        documentTypeId,
      },
      orderBy: { sequenceNumber: 'desc' },
    });

    const sequenceNumber = lastDocument ? lastDocument.sequenceNumber + 1 : 1;

    // Parse meeting date if provided
    let parsedMeetingDate: Date | null = null;
    if (meetingDate) {
      if (typeof meetingDate === 'string') {
        if (!meetingDate.includes('T')) {
          const [year, month, day] = meetingDate.split('-').map(Number);
          if (year && month && day) {
            parsedMeetingDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
          }
        } else {
          parsedMeetingDate = new Date(meetingDate);
        }
      } else {
        parsedMeetingDate = new Date(meetingDate);
      }
    }

    // Create document with relations
    const document = await prisma.document.create({
      data: {
        projectId,
        documentTypeId,
        departmentId: departmentId || null,
        folderId: folderId || null, // Optional: for backward compatibility
        templateId: templateId || null,
        title,
        sequenceNumber,
        meetingDate: parsedMeetingDate,
        meetingTime: meetingTime || null,
        meetingLocation: meetingLocation || null,
        meetingDuration: meetingDuration || null,
        summary: summary || null,
        notes: notes || null,
        conclusion: conclusion || null,
        status: 'draft',
        createdById: req.user!.userId,
        participants: {
          create: (participants || []).map((p: any) => ({
            userId: p.userId || null,
            role: p.role || 'attendee',
            name: p.name || null,
            email: p.email || null,
          })),
        },
        agendaItems: {
          create: (agendaItems || []).map((item: any, index: number) => ({
            itemNumber: index + 1,
            title: item.title,
            description: item.description || null,
            category: item.category || 'discussion',
            actionRequired: item.actionRequired || false,
            assignedToId: item.assignedToId || null,
            dueDate: item.dueDate ? new Date(item.dueDate) : null,
            status: item.status || 'open',
            priority: item.priority || null,
            autoCreateTask: item.autoCreateTask !== undefined ? item.autoCreateTask : true,
            decision: item.decision || null,
            decisionMakerId: item.decisionMakerId || null,
            decisionDate: item.decisionDate ? new Date(item.decisionDate) : null,
            followUpRequired: item.followUpRequired || false,
            followUpDate: item.followUpDate ? new Date(item.followUpDate) : null,
          })),
        },
      },
      include: {
        documentType: {
          select: {
            id: true,
            name: true,
            displayName: true,
          },
        },
        agendaItems: true,
        participants: true,
      },
    });

    // Create tasks from action items if document is submitted
    // (We'll handle this in submitDocument function)

    res.status(201).json(document);
  } catch (error: any) {
    console.error('Create document error:', error);
    res.status(500).json({ error: 'Failed to create document' });
  }
};

// Update document
export const updateDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      title,
      meetingDate,
      meetingTime,
      meetingLocation,
      meetingDuration,
      summary,
      notes,
      conclusion,
      participants,
      agendaItems,
    } = req.body;

    const document = await prisma.document.findUnique({
      where: { id },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    // Parse meeting date if provided
    let parsedMeetingDate: Date | null | undefined = undefined;
    if (meetingDate !== undefined) {
      if (meetingDate === null) {
        parsedMeetingDate = null;
      } else if (typeof meetingDate === 'string') {
        if (!meetingDate.includes('T')) {
          const [year, month, day] = meetingDate.split('-').map(Number);
          if (year && month && day) {
            parsedMeetingDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
          }
        } else {
          parsedMeetingDate = new Date(meetingDate);
        }
      } else {
        parsedMeetingDate = new Date(meetingDate);
      }
    }

    // Update document
    const updated = await prisma.document.update({
      where: { id },
      data: {
        title: title || undefined,
        meetingDate: parsedMeetingDate,
        meetingTime: meetingTime !== undefined ? meetingTime : undefined,
        meetingLocation: meetingLocation !== undefined ? meetingLocation : undefined,
        meetingDuration: meetingDuration !== undefined ? meetingDuration : undefined,
        summary: summary !== undefined ? summary : undefined,
        notes: notes !== undefined ? notes : undefined,
        conclusion: conclusion !== undefined ? conclusion : undefined,
        updatedById: req.user!.userId,
      },
    });

    // Update participants if provided
    if (participants !== undefined) {
      // Delete existing participants
      await prisma.documentParticipant.deleteMany({
        where: { documentId: id },
      });

      // Create new participants
      if (participants.length > 0) {
        await prisma.documentParticipant.createMany({
          data: participants.map((p: any) => ({
            documentId: id,
            userId: p.userId || null,
            role: p.role || 'attendee',
            name: p.name || null,
            email: p.email || null,
          })),
        });
      }
    }

    // Update agenda items if provided
    if (agendaItems !== undefined) {
      // Delete existing agenda items
      await prisma.agendaItem.deleteMany({
        where: { documentId: id },
      });

      // Create new agenda items
      if (agendaItems.length > 0) {
        await prisma.agendaItem.createMany({
          data: agendaItems.map((item: any, index: number) => ({
            documentId: id,
            itemNumber: index + 1,
            title: item.title,
            description: item.description || null,
            category: item.category || 'discussion',
            actionRequired: item.actionRequired || false,
            assignedToId: item.assignedToId || null,
            dueDate: item.dueDate ? new Date(item.dueDate) : null,
            status: item.status || 'open',
            priority: item.priority || null,
            autoCreateTask: item.autoCreateTask !== undefined ? item.autoCreateTask : true,
            decision: item.decision || null,
            decisionMakerId: item.decisionMakerId || null,
            decisionDate: item.decisionDate ? new Date(item.decisionDate) : null,
            followUpRequired: item.followUpRequired || false,
            followUpDate: item.followUpDate ? new Date(item.followUpDate) : null,
          })),
        });
      }
    }

    // Fetch updated document with relations
    const documentWithRelations = await prisma.document.findUnique({
      where: { id },
      include: {
        documentType: {
          select: {
            id: true,
            name: true,
            displayName: true,
          },
        },
        agendaItems: {
          include: {
            assignedTo: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
            // Note: task relation removed - use taskId field to fetch task separately if needed
          },
        },
        participants: true,
      },
    });

    res.json(documentWithRelations);
  } catch (error: any) {
    console.error('Update document error:', error);
    res.status(500).json({ error: 'Failed to update document' });
  }
};

// Submit document for approval
export const submitDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        participants: {
          where: {
            role: 'attendee',
          },
          include: {
            user: true,
          },
        },
        agendaItems: {
          // Get all agenda items, not just action items, for task creation
          // We'll filter in the loop below
        },
      },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    // Allow resubmission if status is 'changes_requested' or 'draft'
    if (document.status !== 'draft' && document.status !== 'changes_requested') {
      res.status(400).json({ error: 'Document is already submitted and cannot be resubmitted' });
      return;
    }

    // Prepare update data
    const updateData: any = {
      status: 'submitted',
      submittedAt: new Date(),
    };

    // If resubmitting after changes requested, only reset approvers who suggested changes
    if (document.status === 'changes_requested') {
      // Reset only approvers who have 'changes_requested' status back to 'pending'
      // All other approvers keep their current status (approved, pending, etc.)
      await prisma.documentApprover.updateMany({
        where: { 
          documentId: id,
          status: 'changes_requested'
        },
        data: {
          status: 'pending',
          actionAt: null,
          comments: null,
        },
      });
      
      // Clear rejection fields
      updateData.rejectedAt = null;
      updateData.rejectionReason = null;
    } else {
      // Only create approvers if this is a new submission (draft status)
      // Create approvers from attendees (only internal users with userId)
      const approvers = document.participants
        .filter((p) => p.userId)
        .map((p, index) => ({
          // documentId is automatically set by Prisma in nested create
          levelOrder: index + 1,
          approverUserId: p.userId!,
          status: 'pending' as const,
        }));

      // Check if there are any approvers
      if (approvers.length === 0) {
        res.status(400).json({ error: 'No internal participants found. Please add at least one internal user as an attendee to submit for approval.' });
        return;
      }

      // Add approvers creation to update data
      updateData.approvers = approvers.length > 0 ? {
        create: approvers,
      } : undefined;
    }

    // Update document status (and create approvers if new submission)
    await prisma.document.update({
      where: { id },
      data: updateData,
    });

    // Create tasks from action items
    for (const agendaItem of document.agendaItems) {
      if (agendaItem.assignedToId && agendaItem.autoCreateTask) {
        await createTaskFromActionItem(agendaItem, document, req.user!.userId);
      }
    }

    // Return updated document with relations
    const updatedWithRelations = await prisma.document.findUnique({
      where: { id },
      include: {
        approvers: {
          include: {
            approver: {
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

    res.json(updatedWithRelations);
  } catch (error: any) {
    console.error('Submit document error:', error);
    console.error('Error details:', error.message, error.stack);
    res.status(500).json({ 
      error: 'Failed to submit document',
      details: error.message 
    });
  }
};

// Approve/Suggest Changes document
export const approveDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { action, comments } = req.body; // action: 'approve' | 'suggest_changes'

    if (!['approve', 'suggest_changes'].includes(action)) {
      res.status(400).json({ error: 'Action must be approve or suggest_changes' });
      return;
    }

    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        approvers: {
          where: {
            approverUserId: req.user!.userId,
            status: 'pending',
          },
        },
        createdBy: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const approver = document.approvers[0];
    if (!approver) {
      res.status(403).json({ error: 'You are not authorized to approve this document' });
      return;
    }

    // Get Socket.IO instance for notifications
    const io = req.app.get('io');

    // Fetch approver user details for notification
    const approverUser = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { name: true, email: true },
    });

    // Update approver status
    await prisma.documentApprover.update({
      where: { id: approver.id },
      data: {
        status: action === 'approve' ? 'approved' : 'changes_requested',
        actionAt: new Date(),
        comments: comments || null,
      },
    });

    // Check if all approvers have approved
    const allApprovers = await prisma.documentApprover.findMany({
      where: { documentId: id },
    });

    const allApproved = allApprovers.every((a) => a.status === 'approved');
    const anyChangesRequested = allApprovers.some((a) => a.status === 'changes_requested');

    // Update document status
    if (anyChangesRequested) {
      await prisma.document.update({
        where: { id },
        data: {
          status: 'changes_requested',
          rejectedAt: new Date(),
          rejectionReason: comments || null,
        },
      });

      // Notify the creator that changes have been requested
      if (document.createdBy && io) {
        try {
          const { createNotification } = await import('../services/notificationService');
          await createNotification(
            {
              userId: document.createdById,
              type: 'document_changes_requested',
              title: 'Changes Requested',
              message: `${approverUser?.name || approverUser?.email || 'An approver'} has requested changes to "${document.title}". ${comments ? `Comments: ${comments}` : ''}`,
              link: `/documents/${id}`,
              metadata: { documentId: id, requestedBy: req.user!.userId, comments },
            },
            io
          );
        } catch (notifError) {
          console.error('Error sending notification:', notifError);
          // Don't fail the request if notification fails
        }
      }
    } else if (allApproved) {
      await prisma.document.update({
        where: { id },
        data: {
          status: 'approved',
          approvedAt: new Date(),
        },
      });
    }

    const updated = await prisma.document.findUnique({
      where: { id },
      include: {
        approvers: {
          include: {
            approver: {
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

    res.json(updated);
  } catch (error: any) {
    console.error('Approve document error:', error);
    res.status(500).json({ error: 'Failed to process approval' });
  }
};

// Add comment to document
export const addDocumentComment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { content } = req.body;

    if (!content || !content.trim()) {
      res.status(400).json({ error: 'Comment content is required' });
      return;
    }

    const document = await prisma.document.findUnique({
      where: { id },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const comment = await prisma.documentComment.create({
      data: {
        documentId: id,
        userId: req.user!.userId,
        content: content.trim(),
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    res.status(201).json(comment);
  } catch (error: any) {
    console.error('Add document comment error:', error);
    res.status(500).json({ error: 'Failed to add comment' });
  }
};
