import { Response } from 'express';


import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { createTasksFromMOMActionItems, createDocumentVersionSnapshot, buildSeriesInstanceTitle } from '../services/documentService';
import { generateMeetingIntelligence } from '../services/meetingIntelligence';
import {
  collectSeriesDocumentIds,
  fetchAllCarryForwardCandidates,
  isCarryContainerTitle,
  parseSessionTaskReviews,
  resolveInheritedTaskId,
  type SessionTaskReview,
} from '../services/carryForwardService';
import {
  addParkingLotItem,
  appendSessionEvent,
  extractDecisionText,
  parseParkingLotItems,
  parseSessionEvents,
  removeParkingLotItem,
  promoteParkingLotItem,
} from '../services/sessionStateService';
import { buildOrganizationFilter, verifyOrganizationAccess } from '../utils/organizationFilter';
import { invalidateApprovalBucketForUser } from '../services/approvalBucketCount';
import {
  buildCacheKey,
  invalidateMeetingsCachesForOrg,
  moduleReadCache,
  SHORT_TTL_MS,
  TAB_NS,
} from '../information/cache/tabCache';
import { createNotification, NotificationTypes, createNotificationsForUsers } from '../services/notificationService';
import { scheduleMeetingSync } from '../services/calendarSync/syncEngine';
import { format } from 'date-fns';

function bustMeetingCaches(organizationId: string | null | undefined): void {
  invalidateMeetingsCachesForOrg(organizationId);
}

// Helper function to compute displayNumber from itemNumber and parent
const computeDisplayNumber = (itemNumber: number, parentItemNumber?: number | null): string => {
  if (parentItemNumber) {
    // Action item: extract sub-index from itemNumber (e.g., 101 -> 1.1, 102 -> 1.2)
    const subIndex = itemNumber % 100;
    return `${parentItemNumber}.${subIndex}`;
  }
  // Main agenda item
  return String(itemNumber);
};

// Get all documents by project and document type (projectId is optional)
export const getDocumentsByProjectAndType = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { projectId, documentTypeId } = req.params;
    const { departmentId, purpose, excludeDocumentId } = req.query as {
      departmentId?: string;
      purpose?: string;
      excludeDocumentId?: string;
    };
    const userId = req.user!.userId;
    const isContinuationPicker = purpose === 'continuation';

    if (isContinuationPicker && (!projectId || projectId === 'all')) {
      res.status(400).json({ error: 'A specific project is required to list previous meetings' });
      return;
    }

    const where: any = {
      documentTypeId,
    };

    // Only add projectId filter if it's provided and not 'all'
    if (projectId && projectId !== 'all') {
      where.projectId = projectId;
    }

    if (isContinuationPicker && excludeDocumentId) {
      where.id = { not: excludeDocumentId };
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

    // Check if this is a MOM document type
    const documentType = await prisma.documentType.findUnique({
      where: { id: documentTypeId },
      select: { id: true, name: true, displayName: true },
    });

    const isMOMDocumentType = documentType && (
      documentType.name?.toLowerCase().includes('mom') ||
      documentType.name?.toLowerCase().includes('minutes') ||
      documentType.displayName?.toLowerCase().includes('mom') ||
      documentType.displayName?.toLowerCase().includes('minutes')
    );

    let documents;
    try {
      // Try to fetch documents with project relation
      // Include participants and sourceTasks for MOM access filtering
      documents = await prisma.document.findMany({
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
        ...(isMOMDocumentType && {
          participants: {
            select: {
              userId: true,
              role: true,
              name: true,
              email: true,
            },
          },
          sourceTasks: {
            select: {
              id: true,
              assigneeId: true,
              creatorId: true,
            },
          },
        }),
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
    } catch (queryError: any) {
      // If error is due to null/invalid project references, handle gracefully
      if (queryError.message?.includes('Field project is required') || 
          queryError.message?.includes('got `null` instead')) {
        console.warn('Some documents have invalid project references. Filtering out orphaned documents...');
        
        // Step 1: Fetch documents without project relation to get all matching documents
        const docsWithoutProject = await prisma.document.findMany({
          where: {
            documentTypeId: where.documentTypeId,
            ...(where.projectId && { projectId: where.projectId }),
            ...(where.departmentId && { departmentId: where.departmentId }),
            // Don't include project filter here - we'll filter manually
          },
          select: {
            id: true,
            projectId: true,
          },
        });
        
        // Step 2: Get all unique projectIds from documents
        const projectIds = [...new Set(docsWithoutProject.map(d => d.projectId).filter(Boolean))];
        
        if (projectIds.length === 0) {
          // No valid documents found
          res.json([]);
          return;
        }
        
        // Step 3: Verify which projects exist
        const projectIdParam = req.params.projectId;
        const validProjects = await prisma.project.findMany({
          where: {
            id: { in: projectIds },
            ...(orgFilter.organizationId && !projectIdParam && {
              organizationId: orgFilter.organizationId,
            }),
          },
          select: { id: true },
        });
        
        const validProjectIdSet = new Set(validProjects.map(p => p.id));
        
        // Step 4: Filter documents to only those with valid projects
        const validDocumentIds = docsWithoutProject
          .filter(d => d.projectId && validProjectIdSet.has(d.projectId))
          .map(d => d.id);
        
        if (validDocumentIds.length === 0) {
          // No valid documents after filtering
          res.json([]);
          return;
        }
        
        // Step 5: Fetch full document data with relations, only for valid documents
        documents = await prisma.document.findMany({
          where: {
            id: { in: validDocumentIds },
            documentTypeId: where.documentTypeId,
            ...(where.departmentId && { departmentId: where.departmentId }),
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
            ...(isMOMDocumentType && {
              participants: {
                select: {
                  userId: true,
                  role: true,
                  name: true,
                  email: true,
                },
              },
              sourceTasks: {
                select: {
                  id: true,
                  assigneeId: true,
                  creatorId: true,
                },
              },
            }),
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
      } else {
        // Re-throw if it's a different error
        throw queryError;
      }
    }

    // Filter MOM documents based on user access (skip for continuation picker — linking
    // only needs project-scoped meeting list; org access already verified above)
    if (isMOMDocumentType && !isContinuationPicker) {
      // User can only see MOM documents if they are:
      // 1. Creator
      // 2. Participant (any role: attendee, guest, cc)
      // 3. Have a related task (assignee or creator of task from this document)
      documents = documents.filter((doc: any) => {
        // Check if user is creator
        if (doc.createdById === userId) {
          return true;
        }

        // Check if user is a participant (any role)
        const isParticipant = doc.participants?.some(
          (p: any) => p.userId === userId
        );
        if (isParticipant) {
          return true;
        }

        // Check if user has a related task (assignee or creator)
        const hasRelatedTask = doc.sourceTasks?.some(
          (task: any) => task.assigneeId === userId || task.creatorId === userId
        );
        if (hasRelatedTask) {
          return true;
        }

        // User doesn't have access
        return false;
      });

      // Remove sourceTasks from response (not needed in frontend)
      documents = documents.map((doc: any) => {
        const { sourceTasks, ...rest } = doc;
        return rest;
      });
    } else if (isMOMDocumentType && isContinuationPicker) {
      documents = documents.map((doc: any) => {
        const { sourceTasks, ...rest } = doc;
        return rest;
      });
    }

    if (isContinuationPicker) {
      res.json(
        documents.map((doc: any) => ({
          id: doc.id,
          title: doc.title,
          sequenceNumber: doc.sequenceNumber,
          meetingDate: doc.meetingDate,
          status: doc.status,
        }))
      );
      return;
    }

    res.json(documents);
  } catch (error: any) {
    console.error('Get documents error:', error);
    console.error('Error details:', {
      message: error.message,
      code: error.code,
    });
    res.status(500).json({ 
      error: 'Failed to fetch documents',
      ...(process.env.NODE_ENV === 'development' && { details: error.message })
    });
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
    const userId = req.user!.userId;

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
        chair: {
          select: { id: true, name: true, email: true },
        },
        parentMeeting: {
          select: {
            id: true,
            title: true,
            sequenceNumber: true,
            meetingDate: true,
            status: true,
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
            reportTo: {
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
            parentAgendaItem: {
              select: {
                id: true,
                itemNumber: true,
                title: true,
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
        sourceTasks: {
          select: {
            id: true,
            assigneeId: true,
            creatorId: true,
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

    // Check MOM document access restriction
    const isMOMDocumentType = document.documentType && (
      document.documentType.name?.toLowerCase().includes('mom') ||
      document.documentType.name?.toLowerCase().includes('minutes') ||
      document.documentType.displayName?.toLowerCase().includes('mom') ||
      document.documentType.displayName?.toLowerCase().includes('minutes')
    );

    if (isMOMDocumentType) {
      // User can only access MOM documents if they are:
      // 1. Creator
      // 2. Participant (any role: attendee, guest, cc)
      // 3. Have a related task (assignee or creator of task from this document)
      const isCreator = document.createdById === userId;
      const isParticipant = document.participants?.some(
        (p: any) => p.userId === userId
      );
      const hasRelatedTask = document.sourceTasks?.some(
        (task: any) => task.assigneeId === userId || task.creatorId === userId
      );

      if (!isCreator && !isParticipant && !hasRelatedTask) {
        res.status(403).json({ error: 'Access denied: You can only view MOM documents where you are the creator, a participant, or have a related task' });
        return;
      }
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

    // Compute displayNumber for agenda items if not present
    const agendaItemsWithDisplay = document.agendaItems.map((item: any) => {
      if (!item.displayNumber) {
        const parentItemNumber = item.parentAgendaItem?.itemNumber;
        item.displayNumber = computeDisplayNumber(item.itemNumber, parentItemNumber);
      }
      return item;
    });

    // Add approvers and updated agenda items to document
    // Remove sourceTasks from response (not needed in frontend)
    const { sourceTasks, ...documentWithoutSourceTasks } = document;
    const documentWithApprovers = {
      ...documentWithoutSourceTasks,
      approvers,
      agendaItems: agendaItemsWithDisplay,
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
      // === Phase 1 additions ===
      meetingType,
      meetingPriority,
      confidentiality,
      chairUserId,
      recurrenceType,
      recurrenceRule,
      meetingSeriesId,
      nextMeetingDate,
      parentMeetingId,
      continuationType,
      carryForwardItems, // Array of { agendaItemId, documentId } from previous MOM
    } = req.body;

    // Title may be omitted for series instances — it is auto-generated below.
    if (!projectId || !documentTypeId || (!title && !parentMeetingId && !meetingSeriesId)) {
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

    // Separate agenda items from action items
    const allItems = agendaItems || [];
    const mainAgendaItems = allItems.filter((item: any) => !item.parentAgendaItemId && item.category !== 'action_item');
    const actionItems = allItems.filter((item: any) => item.parentAgendaItemId || item.category === 'action_item');

    // Parse next meeting date for recurring series
    let parsedNextMeetingDate: Date | null = null;
    if (nextMeetingDate) {
      if (typeof nextMeetingDate === 'string') {
        if (!nextMeetingDate.includes('T')) {
          const [y, m, d] = nextMeetingDate.split('-').map(Number);
          if (y && m && d) parsedNextMeetingDate = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
        } else {
          parsedNextMeetingDate = new Date(nextMeetingDate);
        }
      } else {
        parsedNextMeetingDate = new Date(nextMeetingDate);
      }
    }

    // If parentMeetingId is provided but no meetingSeriesId, inherit series from parent
    let resolvedSeriesId: string | null = meetingSeriesId || null;
    if (parentMeetingId && !resolvedSeriesId) {
      const parent = await prisma.document.findUnique({
        where: { id: parentMeetingId },
        select: { meetingSeriesId: true, id: true },
      });
      if (parent) {
        resolvedSeriesId = parent.meetingSeriesId || parent.id;
      }
    }

    // Series instances get an auto-generated title for naming consistency:
    // "{base title} #{n} — {date}". User-typed titles are ignored for instances.
    let finalTitle: string = title;
    if (resolvedSeriesId && parentMeetingId) {
      try {
        const generated = await buildSeriesInstanceTitle(resolvedSeriesId, parsedMeetingDate);
        if (generated) finalTitle = generated;
      } catch (titleError: any) {
        console.warn('Series title generation failed, using provided title:', titleError?.message);
      }
    }
    if (!finalTitle) {
      res.status(400).json({ error: 'Title is required' });
      return;
    }

    // Create document with main agenda items and participants first
    const document = await prisma.document.create({
      data: {
        projectId,
        documentTypeId,
        departmentId: departmentId || null,
        folderId: folderId || null,
        templateId: templateId || null,
        title: finalTitle,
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
        // === Phase 1 fields ===
        meetingType: meetingType || null,
        meetingPriority: meetingPriority || null,
        confidentiality: confidentiality || null,
        chairUserId: chairUserId || null,
        recurrenceType: recurrenceType || null,
        recurrenceRule: recurrenceRule || null,
        meetingSeriesId: resolvedSeriesId,
        nextMeetingDate: parsedNextMeetingDate,
        parentMeetingId: parentMeetingId || null,
        continuationType: continuationType || null,
        participants: {
          create: (participants || []).map((p: any) => ({
            userId: p.userId || null,
            role: p.role || 'attendee',
            name: p.name || null,
            email: p.email || null,
          })),
        },
        agendaItems: {
          create: mainAgendaItems.map((item: any, index: number) => ({
            itemNumber: index + 1,
            displayNumber: String(index + 1),
            title: item.title,
            description: item.description || null,
            category: item.category || 'discussion',
            parentAgendaItemId: null,
            assignedToId: null,
            reportToId: null,
            dueDate: null,
            status: 'open',
            priority: null,
            autoCreateTask: false,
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
        agendaItems: {
          orderBy: { itemNumber: 'asc' },
        },
        participants: true,
      },
    });

    // === Carry-forward open loops from previous meeting(s) ===
    let effectiveCarryForward = Array.isArray(carryForwardItems) ? carryForwardItems : [];
    if (effectiveCarryForward.length === 0 && parentMeetingId) {
      const parentDoc = await prisma.document.findUnique({
        where: { id: parentMeetingId },
        select: { pendingCarryForwardItems: true },
      });
      if (Array.isArray(parentDoc?.pendingCarryForwardItems)) {
        effectiveCarryForward = parentDoc!.pendingCarryForwardItems as any[];
      }
    }

    if (effectiveCarryForward.length > 0) {
      try {
        const sourceItemIds = Array.from(
          new Set(effectiveCarryForward.map((c: any) => c?.agendaItemId).filter(Boolean))
        ) as string[];
        if (sourceItemIds.length > 0) {
          const sourceItems = await prisma.agendaItem.findMany({
            where: { id: { in: sourceItemIds } },
          });

          // Dedupe actions by inherited task: the same logical task can be selected
          // via multiple meetings in the series (original + carried copies).
          const actionCandidates = await Promise.all(
            sourceItems
              .filter((s) => s.category === 'action_item')
              .map(async (src) => ({
                src,
                inheritedTaskId: src.taskId || (await resolveInheritedTaskId(src.id)),
              }))
          );
          const seenActionKeys = new Set<string>();
          const actionSources = actionCandidates.filter(({ src, inheritedTaskId }) => {
            const key = inheritedTaskId || src.carriedFromAgendaItemId || src.id;
            if (seenActionKeys.has(key)) return false;
            seenActionKeys.add(key);
            return true;
          });

          // Dedupe topics by their carry-chain root (or own id).
          const seenTopicKeys = new Set<string>();
          const topicSources = sourceItems
            .filter((s) => s.category !== 'action_item')
            .filter((s) => {
              const key = s.carriedFromAgendaItemId || s.id;
              if (seenTopicKeys.has(key)) return false;
              seenTopicKeys.add(key);
              return true;
            });

          let topLevelMax = Math.max(
            0,
            ...(document.agendaItems || [])
              .filter((i) => !i.parentAgendaItemId)
              .map((i) => i.itemNumber)
          );

          if (actionSources.length > 0) {
            const carryParentNumber = topLevelMax + 1;
            topLevelMax = carryParentNumber;
            const carryParent = await prisma.agendaItem.create({
              data: {
                documentId: document.id,
                itemNumber: carryParentNumber,
                displayNumber: String(carryParentNumber),
                title: 'Carried Forward Items',
                description: `Open actions from previous meeting${parentMeetingId ? ' (continuation)' : ''}`,
                category: 'discussion',
                parentAgendaItemId: null,
                status: 'open',
                autoCreateTask: false,
                followUpRequired: false,
              },
            });

            const carryRows = actionSources.map(({ src, inheritedTaskId }, idx) => ({
              documentId: document.id,
              itemNumber: carryParent.itemNumber * 100 + (idx + 1),
              displayNumber: `${carryParent.itemNumber}.${idx + 1}`,
              title: src.title,
              description: src.description,
              category: 'action_item' as const,
              parentAgendaItemId: carryParent.id,
              assignedToId: src.assignedToId,
              reportToId: src.reportToId,
              dueDate: src.dueDate,
              priority: src.priority,
              status: 'open',
              autoCreateTask: true,
              taskId: inheritedTaskId,
              followUpRequired: false,
              isCarriedForward: true,
              carriedFromAgendaItemId: src.id,
              carriedFromDocumentId: src.documentId,
            }));
            await prisma.agendaItem.createMany({ data: carryRows });
          }

          for (const src of topicSources) {
            topLevelMax += 1;
            const priorNote = src.description ? `${src.description}\n\n` : '';
            await prisma.agendaItem.create({
              data: {
                documentId: document.id,
                itemNumber: topLevelMax,
                displayNumber: String(topLevelMax),
                title: src.title,
                description: `${priorNote}(Carried forward — not discussed in a prior meeting)`.trim(),
                category: src.category || 'discussion',
                parentAgendaItemId: null,
                status: 'open',
                autoCreateTask: false,
                followUpRequired: false,
                isCarriedForward: true,
                carriedFromAgendaItemId: src.id,
                carriedFromDocumentId: src.documentId,
              },
            });
          }
        }
      } catch (carryErr) {
        console.error('Carry-forward import failed (non-fatal):', carryErr);
      }
    }

    // Now create action items with parent references
    if (actionItems.length > 0) {
      // Create a map of parent item numbers to their IDs
      const parentMap = new Map<number, string>();
      document.agendaItems.forEach((item) => {
        parentMap.set(item.itemNumber, item.id);
      });

      // Group action items by parent and create with hierarchical numbering
      const actionItemsByParent = new Map<string, any[]>();
      actionItems.forEach((item: any) => {
        const parentKey = item.parentItemNumber || item.parentAgendaItemId || '';
        if (!actionItemsByParent.has(parentKey)) {
          actionItemsByParent.set(parentKey, []);
        }
        actionItemsByParent.get(parentKey)!.push(item);
      });

      // Create action items for each parent
      for (const [parentKey, items] of actionItemsByParent.entries()) {
        const parentItemNumber = parseInt(parentKey);
        const parentId = parentMap.get(parentItemNumber);
        if (!parentId) continue; // Skip if parent not found

        const parentItem = document.agendaItems.find((item) => item.id === parentId);
        if (!parentItem) continue;

        // Create action items with numeric itemNumber: parent * 100 + subIndex
        // This allows up to 99 action items per parent
        await prisma.agendaItem.createMany({
          data: items.map((item: any, subIndex: number) => {
            const itemNumber = parentItem.itemNumber * 100 + (subIndex + 1);
            const displayNumber = `${parentItem.itemNumber}.${subIndex + 1}`;
            return {
              documentId: document.id,
              itemNumber,
              displayNumber,
              title: item.title,
              description: item.description || null,
              category: 'action_item',
              parentAgendaItemId: parentId,
              assignedToId: item.assignedToId || null,
              reportToId: item.reportToId || null,
              dueDate: item.dueDate ? new Date(item.dueDate) : null,
              status: item.status || 'open',
              priority: item.priority || null,
              autoCreateTask: true,
              decision: null,
              decisionMakerId: null,
              decisionDate: null,
              followUpRequired: false,
              followUpDate: null,
            };
          }),
        });
      }
    }

    // Fetch document with all agenda items (including action items)
    const documentWithAllItems = await prisma.document.findUnique({
      where: { id: document.id },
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
            reportTo: {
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
          orderBy: [
            { itemNumber: 'asc' },
          ],
        },
        participants: true,
      },
    });

    // Compute displayNumber for agenda items if not present
    if (documentWithAllItems) {
      const agendaItemsWithDisplay = documentWithAllItems.agendaItems.map((item: any) => {
        if (!item.displayNumber) {
          const parentItemNumber = item.parentAgendaItem?.itemNumber;
          item.displayNumber = computeDisplayNumber(item.itemNumber, parentItemNumber);
        }
        return item;
      });
      documentWithAllItems.agendaItems = agendaItemsWithDisplay;
    }

    bustMeetingCaches(req.user?.organizationId);
    res.status(201).json(documentWithAllItems);
    if (documentWithAllItems?.id && documentWithAllItems.meetingDate) {
      setImmediate(() => scheduleMeetingSync(documentWithAllItems!.id));
    }
  } catch (error: any) {
    console.error('Create document error:', error);
    res.status(500).json({ error: 'Failed to create document' });
  }
};

// Roles that participate in the meeting and must RSVP. CC is informational only.
const RSVP_PARTICIPANT_ROLES = ['attendee', 'decision_maker', 'contributor'];

// Helper function to send meeting invitations
const sendMeetingInvitations = async (documentId: string, participants: any[]) => {
  try {
    const rsvpUserIds = participants
      .filter(p => p.userId && RSVP_PARTICIPANT_ROLES.includes(p.role || 'attendee'))
      .map(p => p.userId!);
    const ccUserIds = participants
      .filter(p => p.userId && p.role === 'cc')
      .map(p => p.userId!);

    if (rsvpUserIds.length === 0 && ccUserIds.length === 0) return;

    const document = await prisma.document.findUnique({
      where: { id: documentId },
      select: {
        title: true,
        meetingDate: true,
        meetingTime: true,
        meetingLocation: true,
        createdBy: {
          select: { name: true }
        }
      }
    });
    if (!document) return;

    const meetingDateStr = document.meetingDate
      ? format(new Date(document.meetingDate), 'PPP')
      : 'TBD';
    const meetingTimeStr = document.meetingTime || '';
    const locationStr = document.meetingLocation || '';

    const dateTimeLocation = [meetingDateStr, meetingTimeStr, locationStr]
      .filter(Boolean)
      .join(' • ');

    if (rsvpUserIds.length > 0) {
      await createNotificationsForUsers(rsvpUserIds, {
        type: NotificationTypes.MEETING_INVITATION,
        title: 'Meeting Invitation',
        message: `You've been invited to "${document.title}"${dateTimeLocation ? ` on ${dateTimeLocation}` : ''}`,
        link: `/documents/${documentId}/invitation`,
        metadata: { documentId, invitationType: 'meeting' }
      });
    }

    // CC recipients get a plain informational notification without an RSVP link.
    if (ccUserIds.length > 0) {
      await createNotificationsForUsers(ccUserIds, {
        type: NotificationTypes.MEETING_INVITATION,
        title: 'Meeting shared with you (FYI)',
        message: `"${document.title}"${dateTimeLocation ? ` on ${dateTimeLocation}` : ''} was shared with you for information. No response needed.`,
        link: `/documents/${documentId}`,
        metadata: { documentId, invitationType: 'cc' }
      });
    }
  } catch (error) {
    console.error('Error sending meeting invitations:', error);
    // Don't throw - invitations are non-critical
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
      // === Phase 1 additions ===
      meetingType,
      meetingPriority,
      confidentiality,
      chairUserId,
      recurrenceType,
      recurrenceRule,
      meetingSeriesId,
      nextMeetingDate,
      parentMeetingId,
      continuationType,
    } = req.body;

    const document = await prisma.document.findUnique({
      where: { id },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    // Check permissions: only creator or admin can update
    const isCreator = document.createdById === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    
    if (!isCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the document creator or admin can edit this document' });
      return;
    }

    // Additional check: if status is 'changes_requested', only creator can edit (not admin unless they're also creator)
    if (document.status === 'changes_requested' && !isCreator) {
      res.status(403).json({ error: 'Only the document creator can edit when changes are requested' });
      return;
    }

    // Allow editing if status is 'submitted' but not all approvers have approved
    if (document.status === 'submitted') {
      // Check if all approvers have approved
      const allApprovers = await prisma.documentApprover.findMany({
        where: { documentId: id },
      });
      
      const allApproved = allApprovers.length > 0 && allApprovers.every(a => a.status === 'approved');
      
      if (allApproved) {
        res.status(403).json({ error: 'Document has been fully approved and cannot be edited' });
        return;
      }
      
      // If not all approved, only creator can edit (not admin unless they're also creator)
      if (!isCreator) {
        res.status(403).json({ error: 'Only the document creator can edit a submitted document that is still pending approval' });
        return;
      }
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

    // Parse next meeting date
    let parsedNextMeetingDate: Date | null | undefined = undefined;
    if (nextMeetingDate !== undefined) {
      if (nextMeetingDate === null) {
        parsedNextMeetingDate = null;
      } else if (typeof nextMeetingDate === 'string') {
        if (!nextMeetingDate.includes('T')) {
          const [y, m, d] = nextMeetingDate.split('-').map(Number);
          if (y && m && d) parsedNextMeetingDate = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
        } else {
          parsedNextMeetingDate = new Date(nextMeetingDate);
        }
      } else {
        parsedNextMeetingDate = new Date(nextMeetingDate);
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
        // === Phase 1 fields ===
        meetingType: meetingType !== undefined ? (meetingType || null) : undefined,
        meetingPriority: meetingPriority !== undefined ? (meetingPriority || null) : undefined,
        confidentiality: confidentiality !== undefined ? (confidentiality || null) : undefined,
        chairUserId: chairUserId !== undefined ? (chairUserId || null) : undefined,
        recurrenceType: recurrenceType !== undefined ? (recurrenceType || null) : undefined,
        recurrenceRule: recurrenceRule !== undefined ? (recurrenceRule || null) : undefined,
        meetingSeriesId: meetingSeriesId !== undefined ? (meetingSeriesId || null) : undefined,
        nextMeetingDate: parsedNextMeetingDate,
        parentMeetingId: parentMeetingId !== undefined ? (parentMeetingId || null) : undefined,
        continuationType: continuationType !== undefined ? (continuationType || null) : undefined,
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
      // IMPORTANT: Before deleting agenda items, find and delete linked tasks
      // Get all agenda items that will be deleted (both parent and child)
      const agendaItemsToDelete = await prisma.agendaItem.findMany({
        where: { 
          documentId: id,
        },
        select: { id: true },
      });

      const agendaItemIdsToDelete = agendaItemsToDelete.map(item => item.id);

      // Find and delete tasks linked to these agenda items
      if (agendaItemIdsToDelete.length > 0) {
        const linkedTasks = await prisma.task.findMany({
          where: {
            sourceAgendaItemId: { in: agendaItemIdsToDelete },
          },
          select: { id: true },
        });

        // Delete the linked tasks
        if (linkedTasks.length > 0) {
          const taskIdsToDelete = linkedTasks.map(t => t.id);
          await prisma.task.deleteMany({
            where: {
              id: { in: taskIdsToDelete },
            },
          });
          console.log(`Deleted ${linkedTasks.length} task(s) linked to agenda items`);
        }
      }

      // IMPORTANT: Delete child agenda items (action items) FIRST
      // This must be done before deleting parent items due to the relation constraint
      // The relation has onDelete: NoAction, so we must delete children before parents
      await prisma.agendaItem.deleteMany({
        where: { 
          documentId: id,
          parentAgendaItemId: { not: null } // Only delete action items (children)
        },
      });

      // Now delete parent agenda items
      await prisma.agendaItem.deleteMany({
        where: { 
          documentId: id,
          parentAgendaItemId: null // Only delete main agenda items (parents)
        },
      });

      // Separate main agenda items from action items
      const mainAgendaItems = agendaItems.filter((item: any) => !item.parentAgendaItemId && item.category !== 'action_item');
      const actionItems = agendaItems.filter((item: any) => item.parentAgendaItemId || item.category === 'action_item');

      // Create main agenda items first
      if (mainAgendaItems.length > 0) {
        const createdMainItems = await Promise.all(
          mainAgendaItems.map((item: any, index: number) =>
            prisma.agendaItem.create({
              data: {
                documentId: id,
                itemNumber: index + 1,
                displayNumber: String(index + 1),
                title: item.title,
                description: item.description || null,
                category: item.category || 'discussion',
                parentAgendaItemId: null,
                assignedToId: null,
                reportToId: null,
                dueDate: null,
                status: 'open',
                priority: null,
                autoCreateTask: false,
                decision: item.decision || null,
                decisionMakerId: item.decisionMakerId || null,
                decisionDate: item.decisionDate ? new Date(item.decisionDate) : null,
                followUpRequired: item.followUpRequired || false,
                followUpDate: item.followUpDate ? new Date(item.followUpDate) : null,
              },
            })
          )
        );

        // Create action items with parent references
        if (actionItems.length > 0) {
          // Group action items by parent item number
          const actionItemsByParent = new Map<string, any[]>();
          actionItems.forEach((item: any) => {
            // Use parentItemNumber if available (it's the display number like 1, 2, 3)
            // This should match the index in the mainAgendaItems array
            let parentKey: string;
            if (item.parentItemNumber !== undefined && item.parentItemNumber !== null) {
              parentKey = String(item.parentItemNumber);
            } else {
              console.warn('Action item missing parentItemNumber:', item);
              return; // Skip this item
            }
            
            if (!actionItemsByParent.has(parentKey)) {
              actionItemsByParent.set(parentKey, []);
            }
            actionItemsByParent.get(parentKey)!.push(item);
          });

          // Create action items for each parent
          for (const [parentKey, items] of actionItemsByParent.entries()) {
            const parentIndex = parseInt(parentKey) - 1;
            
            // Validate parentIndex
            if (isNaN(parentIndex) || parentIndex < 0 || parentIndex >= createdMainItems.length) {
              console.error(`Invalid parent index: ${parentKey} (parsed as ${parentIndex})`);
              console.error(`Created main items count: ${createdMainItems.length}`);
              continue; // Skip this group
            }
            
            const parentItem = createdMainItems[parentIndex];
            if (!parentItem) {
              console.error(`Parent item not found at index ${parentIndex}`);
              continue; // Skip this group
            }

            try {
              await prisma.agendaItem.createMany({
                data: items.map((item: any, subIndex: number) => {
                  const itemNumber = parentItem.itemNumber * 100 + (subIndex + 1);
                  const displayNumber = `${parentItem.itemNumber}.${subIndex + 1}`;
                  return {
                    documentId: id,
                    itemNumber,
                    displayNumber,
                    title: item.title,
                    description: item.description || null,
                    category: 'action_item',
                    parentAgendaItemId: parentItem.id,
                    assignedToId: item.assignedToId || null,
                    reportToId: item.reportToId || null,
                    dueDate: item.dueDate ? new Date(item.dueDate) : null,
                    status: item.status || 'open',
                    priority: item.priority || null,
                    autoCreateTask: true,
                    decision: null,
                    decisionMakerId: null,
                    decisionDate: null,
                    followUpRequired: false,
                    followUpDate: null,
                  };
                }),
              });
            } catch (createError: any) {
              console.error('Error creating action items for parent:', parentKey, createError);
              // Continue with other parents even if one fails
            }
          }
        }
      }
    }

    // If document is already submitted/approved and agenda items were updated,
    // recreate tasks for the new action items (old tasks were deleted above)
    if (agendaItems !== undefined && (document.status === 'submitted' || document.status === 'approved' || document.status === 'changes_requested')) {
      try {
        const { created, errors: momErrs } = await createTasksFromMOMActionItems(id, req.user!.userId);
        if (momErrs.length > 0) {
          console.warn('[updateDocument] Some MOM tasks failed to recreate:', momErrs);
        }
        if (created > 0) {
          console.log(`[updateDocument] Recreated ${created} task(s) from updated MOM action items`);
        }
      } catch (momErr) {
        console.error('[updateDocument] createTasksFromMOMActionItems error:', momErr);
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
            reportTo: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
        },
        participants: true,
      },
    });

    // Compute displayNumber for agenda items if not present
    if (documentWithRelations) {
      const agendaItemsWithDisplay = documentWithRelations.agendaItems.map((item: any) => {
        if (!item.displayNumber) {
          const parentItemNumber = item.parentAgendaItem?.itemNumber;
          item.displayNumber = computeDisplayNumber(item.itemNumber, parentItemNumber);
        }
        return item;
      });
      documentWithRelations.agendaItems = agendaItemsWithDisplay;
    }

    bustMeetingCaches(req.user?.organizationId);
    res.json(documentWithRelations);
    if (documentWithRelations?.id) {
      setImmediate(() => scheduleMeetingSync(documentWithRelations!.id));
    }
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
        // All participants: invitations go to attendee/decision_maker/contributor,
        // CC gets an informational notification. Approvers stay attendees-only below.
        participants: {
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
        .filter((p) => p.userId && p.role === 'attendee')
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

    // Phase 2.1: snapshot the document BEFORE updating status so we capture the submitted-as-of state.
    try {
      const snapshotReason = document.status === 'changes_requested' ? 'resubmission' : 'submission';
      await createDocumentVersionSnapshot(id, req.user!.userId, snapshotReason);
    } catch (snapErr: any) {
      console.warn('[submitDocument] Failed to create version snapshot:', snapErr?.message || snapErr);
    }

    // Update document status (and create approvers if new submission)
    await prisma.document.update({
      where: { id },
      data: updateData,
    });

    // Send meeting invitations to participants (only for new submissions, not resubmissions)
    if (document.status === 'draft') {
      await sendMeetingInvitations(id, document.participants);
    }

    // Create tasks from action items (idempotent; partial failures logged, submit still succeeds)
    const { created: tasksCreated, errors: momTaskErrors } = await createTasksFromMOMActionItems(id, req.user!.userId);
    if (momTaskErrors.length > 0) {
      console.warn('[submitDocument] Some MOM tasks failed to create:', momTaskErrors);
    }

    // Return updated document with full relations including agenda items with taskId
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
        agendaItems: {
          include: {
            assignedTo: {
              select: { id: true, name: true, email: true },
            },
            reportTo: {
              select: { id: true, name: true, email: true },
            },
          },
          orderBy: { itemNumber: 'asc' },
        },
      },
    });

    bustMeetingCaches(req.user?.organizationId);
    res.json({
      ...updatedWithRelations,
      _taskCreation: {
        created: tasksCreated,
        errors: momTaskErrors.length > 0 ? momTaskErrors : undefined,
      },
    });
    setImmediate(() => scheduleMeetingSync(id));
  } catch (error: any) {
    console.error('Submit document error:', error);
    console.error('Error details:', error.message, error.stack);
    res.status(500).json({
      error: 'Failed to submit document',
      details: error.message,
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

    // When any approver approves, create tasks from MOM action items (idempotent; repeats are no-ops)
    if (action === 'approve') {
      try {
        const { created, errors: momErrs } = await createTasksFromMOMActionItems(id, document.createdById);
        if (momErrs.length > 0) {
          console.warn('[approveDocument] Some MOM tasks failed to create:', momErrs);
        } else if (created > 0) {
          console.log(`[approveDocument] Created ${created} task(s) from MOM action items`);
        }
      } catch (momErr) {
        console.error('[approveDocument] createTasksFromMOMActionItems:', momErr);
      }
    }

    // If suggesting changes with comments, create a document comment so it appears in comments panel
    if (action === 'suggest_changes' && comments && comments.trim()) {
      try {
        await prisma.documentComment.create({
          data: {
            documentId: id,
            userId: req.user!.userId,
            content: `[Suggested Changes] ${comments.trim()}`,
          },
        });
      } catch (commentError) {
        console.error('Failed to create comment for suggested changes:', commentError);
        // Don't fail the request if comment creation fails
      }
    }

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
        agendaItems: {
          include: {
            assignedTo: {
              select: { id: true, name: true, email: true },
            },
            reportTo: {
              select: { id: true, name: true, email: true },
            },
          },
          orderBy: { itemNumber: 'asc' },
        },
      },
    });

    invalidateApprovalBucketForUser(req.user!.userId, req.user!.organizationId);
    bustMeetingCaches(req.user?.organizationId);
    res.json(updated);
    setImmediate(() => scheduleMeetingSync(id));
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

// List meeting invitations for the current user
export const getMyInvitations = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const status = (req.query.status as string) || 'pending';
    const validStatuses = ['pending', 'accepted', 'declined', 'all'];
    if (!validStatuses.includes(status)) {
      res.status(400).json({ error: 'Invalid status. Must be pending, accepted, declined, or all' });
      return;
    }

    const userId = req.user!.userId;
    const where: { userId: string; invitationStatus?: string } = { userId };
    if (status !== 'all') {
      where.invitationStatus = status;
    }

    const payload = await moduleReadCache.getOrLoad(
      buildCacheKey(TAB_NS.docInvitations, req.user!.organizationId, userId, status),
      () => loadMyInvitations(userId, where),
      { route: 'doc-invitations', orgId: req.user!.organizationId },
      SHORT_TTL_MS,
    );
    res.json(payload);
  } catch (error: any) {
    console.error('Get my invitations error:', error);
    res.status(500).json({ error: 'Failed to fetch meeting invitations' });
  }
};

async function loadMyInvitations(userId: string, where: { userId: string; invitationStatus?: string }) {
  {
    const [participants, pendingCount, acceptedCount, declinedCount] = await Promise.all([
      prisma.documentParticipant.findMany({
        where,
        include: {
          document: {
            select: {
              id: true,
              title: true,
              meetingDate: true,
              meetingTime: true,
              meetingLocation: true,
              meetingDuration: true,
              status: true,
              projectId: true,
              createdById: true,
            },
          },
        },
        orderBy: { invitedAt: 'desc' },
      }),
      prisma.documentParticipant.count({ where: { userId, invitationStatus: 'pending' } }),
      prisma.documentParticipant.count({ where: { userId, invitationStatus: 'accepted' } }),
      prisma.documentParticipant.count({ where: { userId, invitationStatus: 'declined' } }),
    ]);

    const projectIds = [...new Set(participants.map((p) => p.document.projectId))];
    const creatorIds = [...new Set(participants.map((p) => p.document.createdById))];
    const [projects, creators] = await Promise.all([
      projectIds.length > 0
        ? prisma.project.findMany({
            where: { id: { in: projectIds } },
            select: { id: true, name: true },
          })
        : [],
      creatorIds.length > 0
        ? prisma.user.findMany({
            where: { id: { in: creatorIds } },
            select: { id: true, name: true, email: true },
          })
        : [],
    ]);
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const creatorById = new Map(creators.map((creator) => [creator.id, creator]));

    return {
      items: participants.map((p) => {
        const { projectId, createdById, ...documentFields } = p.document;
        return {
          id: p.id,
          documentId: p.documentId,
          invitationStatus: p.invitationStatus,
          invitedAt: p.invitedAt,
          respondedAt: p.respondedAt,
          responseComment: p.responseComment,
          role: p.role,
          document: {
            ...documentFields,
            project: projectById.get(projectId) ?? null,
            createdBy: creatorById.get(createdById) ?? null,
          },
        };
      }),
      summary: { pendingCount, acceptedCount, declinedCount },
    };
  }
}

// Respond to meeting invitation (accept or decline)
export const respondToInvitation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { documentId } = req.params;
    const { status, comment } = req.body; // status: 'accepted' | 'declined'
    
    if (!['accepted', 'declined'].includes(status)) {
      res.status(400).json({ error: 'Invalid status. Must be accepted or declined' });
      return;
    }
    
    const participant = await prisma.documentParticipant.findFirst({
      where: {
        documentId,
        userId: req.user!.userId
      }
    });
    
    if (!participant) {
      res.status(404).json({ error: 'Invitation not found' });
      return;
    }
    
    const updated = await prisma.documentParticipant.update({
      where: { id: participant.id },
      data: {
        invitationStatus: status,
        respondedAt: new Date(),
        responseComment: comment || null
      }
    });
    
    // Notify document creator
    const document = await prisma.document.findUnique({
      where: { id: documentId },
      select: { 
        id: true,
        title: true, 
        createdById: true
      }
    });
    
    if (document && document.createdById !== req.user!.userId) {
      const user = await prisma.user.findUnique({
        where: { id: req.user!.userId },
        select: { name: true }
      });
      
      await createNotification({
        userId: document.createdById,
        type: NotificationTypes.MEETING_INVITATION_RESPONSE,
        title: 'Invitation Response',
        message: `${user?.name} ${status} the invitation to "${document.title}"`,
        link: `/documents/${documentId}`,
        metadata: { documentId, participantId: participant.id, status }
      });
    }
    
    bustMeetingCaches(req.user?.organizationId);
    res.json(updated);
  } catch (error: any) {
    console.error('Respond to invitation error:', error);
    res.status(500).json({ error: 'Failed to respond to invitation' });
  }
};

// Get invitation details for current user
export const getInvitationDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { documentId } = req.params;
    
    const document = await prisma.document.findUnique({
      where: { id: documentId },
      include: {
        agendaItems: {
          orderBy: { itemNumber: 'asc' },
          include: {
            acknowledgments: {
              include: {
                participant: {
                  select: {
                    userId: true,
                    id: true
                  }
                }
              }
            } as any
          } as any
        } as any,
        participants: {
          include: {
            user: {
              select: { id: true, name: true, email: true }
            }
          }
        }
      } as any
    }) as any;
    
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    
    const participant = (document as any).participants?.find((p: any) => p.userId === req.user!.userId);
    if (!participant) {
      res.status(403).json({ error: 'You are not invited to this meeting' });
      return;
    }
    
    // Filter acknowledgments for current user's participant record
    const agendaItemsWithUserAcks = ((document as any).agendaItems || []).map((item: any) => {
      const userAck = item.acknowledgments?.find((ack: any) => 
        ack.participant?.userId === req.user!.userId
      );
      return {
        ...item,
        acknowledgment: userAck ? {
          status: userAck.status,
          comments: userAck.comments,
          acknowledgedAt: userAck.acknowledgedAt
        } : null
      };
    });
    
    res.json({
      document: {
        id: document.id,
        title: document.title,
        meetingDate: document.meetingDate,
        meetingTime: document.meetingTime,
        meetingLocation: document.meetingLocation,
        meetingDuration: document.meetingDuration,
        summary: document.summary,
        notes: document.notes,
        conclusion: document.conclusion
      },
      participant: {
        invitationStatus: participant.invitationStatus,
        respondedAt: participant.respondedAt,
        responseComment: participant.responseComment
      },
      agendaItems: agendaItemsWithUserAcks.map((item: any) => {
        const { acknowledgments, ...rest } = item;
        return rest;
      })
    });
  } catch (error: any) {
    console.error('Get invitation details error:', error);
    res.status(500).json({ error: 'Failed to fetch invitation details' });
  }
};

// Acknowledge agenda item
export const acknowledgeAgendaItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;
    const { status, comments } = req.body; // status: 'acknowledged' | 'disagreed' | 'needs_clarification'
    
    if (!['acknowledged', 'disagreed', 'needs_clarification'].includes(status)) {
      res.status(400).json({ error: 'Invalid status. Must be acknowledged, disagreed, or needs_clarification' });
      return;
    }
    
    // Find agenda item
    const agendaItem = await prisma.agendaItem.findUnique({
      where: { id: itemId },
      include: {
        document: {
          select: { id: true }
        }
      }
    });
    
    if (!agendaItem) {
      res.status(404).json({ error: 'Agenda item not found' });
      return;
    }
    
    // Find participant
    const participant = await prisma.documentParticipant.findFirst({
      where: {
        documentId: agendaItem.documentId,
        userId: req.user!.userId
      }
    });
    
    if (!participant) {
      res.status(403).json({ error: 'You are not a participant in this meeting' });
      return;
    }
    
    // Create or update acknowledgment
    const acknowledgment = await prisma.agendaItemAcknowledgment.upsert({
      where: {
        agendaItemId_participantId: {
          agendaItemId: itemId,
          participantId: participant.id
        }
      },
      create: {
        agendaItemId: itemId,
        participantId: participant.id,
        status,
        comments: comments || null
      },
      update: {
        status,
        comments: comments || null,
        acknowledgedAt: new Date()
      }
    });
    
    res.json(acknowledgment);
  } catch (error: any) {
    console.error('Acknowledge agenda item error:', error);
    res.status(500).json({ error: 'Failed to acknowledge agenda item' });
  }
};

/**
 * Trigger task creation for a specific document's action items.
 * Useful for older documents where tasks were never generated.
 */
export const generateTasksForDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const document = await prisma.document.findUnique({
      where: { id },
      select: { id: true, title: true, status: true, createdById: true },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const { created, skipped, errors } = await createTasksFromMOMActionItems(id, document.createdById);

    const updatedDoc = await prisma.document.findUnique({
      where: { id },
      include: {
        agendaItems: {
          include: {
            assignedTo: { select: { id: true, name: true, email: true } },
            reportTo: { select: { id: true, name: true, email: true } },
          },
          orderBy: { itemNumber: 'asc' },
        },
      },
    });

    res.json({
      message: `Task generation complete: ${created} created, ${skipped} already existed, ${errors.length} failed`,
      created,
      skipped,
      errors: errors.length > 0 ? errors : undefined,
      agendaItems: updatedDoc?.agendaItems || [],
    });
  } catch (error: any) {
    console.error('Generate tasks error:', error);
    res.status(500).json({ error: 'Failed to generate tasks' });
  }
};

/**
 * Phase 2.1: Pre-Read context for a MOM.
 * Returns:
 *   - parent meeting summary (if linked via parentMeetingId)
 *   - sibling meetings in same series (last 3) + their carried-forward / open items
 *   - overdue tasks for current participants
 *   - unresolved comments / changes-requested approvers
 */
export const getPreReadContext = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        participants: { include: { user: { select: { id: true, name: true, email: true } } } },
        agendaItems: { select: { taskId: true, carriedFromAgendaItemId: true } },
        parentMeeting: {
          select: {
            id: true,
            title: true,
            sequenceNumber: true,
            meetingDate: true,
            summary: true,
            conclusion: true,
            status: true,
          },
        },
      },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    // Items already on this meeting's agenda (carried forward) must not repeat in pre-read.
    const agendaTaskIdSet = new Set(
      (document.agendaItems || []).map((a) => a.taskId).filter((x): x is string => Boolean(x))
    );
    const carriedFromIdSet = new Set(
      (document.agendaItems || [])
        .map((a) => a.carriedFromAgendaItemId)
        .filter((x): x is string => Boolean(x))
    );

    // 1. Last 3 sibling meetings in same series (excluding self)
    let siblings: any[] = [];
    if (document.meetingSeriesId) {
      siblings = await prisma.document.findMany({
        where: {
          meetingSeriesId: document.meetingSeriesId,
          id: { not: id },
        },
        select: {
          id: true,
          title: true,
          sequenceNumber: true,
          meetingDate: true,
          status: true,
          continuationType: true,
        },
        orderBy: { meetingDate: 'desc' },
        take: 3,
      });
    }

    // 2. Open action items across (parent + last 3 siblings)
    const sourceDocIds: string[] = [];
    if (document.parentMeetingId) sourceDocIds.push(document.parentMeetingId);
    siblings.forEach((s) => {
      if (!sourceDocIds.includes(s.id)) sourceDocIds.push(s.id);
    });

    let openActionItems: any[] = [];
    if (sourceDocIds.length > 0) {
      const items = await prisma.agendaItem.findMany({
        where: {
          documentId: { in: sourceDocIds },
          category: 'action_item',
          status: { in: ['open', 'in_progress'] },
        },
        include: {
          assignedTo: { select: { id: true, name: true, email: true } },
          reportTo: { select: { id: true, name: true, email: true } },
          document: { select: { id: true, title: true, sequenceNumber: true, meetingDate: true } },
        },
        orderBy: { dueDate: 'asc' },
      });

      // Enrich with linked task status (so we can mark Completed items even if agenda item still says "open")
      const linkedTaskIds = items.map((i) => i.taskId).filter((x): x is string => Boolean(x));
      const tasks = linkedTaskIds.length
        ? await prisma.task.findMany({
            where: { id: { in: linkedTaskIds } },
            select: { id: true, status: true, dueDate: true },
          })
        : [];
      const taskMap = new Map(tasks.map((t) => [t.id, t]));

      openActionItems = items
        .map((it) => {
          const linked = it.taskId ? taskMap.get(it.taskId) : null;
          return {
            id: it.id,
            title: it.title,
            displayNumber: it.displayNumber,
            documentId: it.documentId,
            documentTitle: it.document?.title,
            documentSequence: it.document?.sequenceNumber,
            documentDate: it.document?.meetingDate,
            assignedTo: it.assignedTo,
            reportTo: it.reportTo,
            dueDate: it.dueDate,
            priority: it.priority,
            taskId: it.taskId,
            taskStatus: linked?.status || null,
            isCompleted: linked?.status === 'completed',
          };
        })
        .filter((it) => !it.isCompleted)
        // Already carried into this meeting's agenda → shown there, not here
        .filter(
          (it) =>
            !(it.taskId && agendaTaskIdSet.has(it.taskId)) && !carriedFromIdSet.has(it.id)
        );
    }

    // 3. Overdue tasks for current participants
    const participantUserIds = (document.participants || [])
      .map((p) => p.userId)
      .filter((x): x is string => Boolean(x));

    const now = new Date();
    let overdueTasks: any[] = [];
    if (participantUserIds.length > 0) {
      overdueTasks = await prisma.task.findMany({
        where: {
          assigneeId: { in: participantUserIds },
          status: { notIn: ['completed', 'rejected'] },
          dueDate: { lt: now },
        },
        select: {
          id: true,
          title: true,
          status: true,
          dueDate: true,
          assignee: { select: { id: true, name: true, email: true } },
          project: { select: { id: true, name: true } },
          sourceDocumentId: true,
        },
        orderBy: { dueDate: 'asc' },
        take: 50,
      });
      // Tasks already on this agenda (e.g. carried forward) are shown in the agenda, not here
      overdueTasks = overdueTasks.filter((t) => !agendaTaskIdSet.has(t.id));
    }

    // 4. Unresolved comments + changes-requested approvers on parent meeting
    let parentChangesRequested: any[] = [];
    if (document.parentMeetingId) {
      parentChangesRequested = await prisma.documentApprover.findMany({
        where: {
          documentId: document.parentMeetingId,
          status: 'changes_requested',
        },
        include: { approver: { select: { id: true, name: true, email: true } } },
      });
    }

    res.json({
      meetingId: id,
      parentMeeting: document.parentMeeting,
      seriesId: document.meetingSeriesId,
      siblings,
      openActionItems,
      overdueTasks,
      parentChangesRequested,
      summary: {
        openItemCount: openActionItems.length,
        overdueTaskCount: overdueTasks.length,
        siblingCount: siblings.length,
      },
    });
  } catch (error: any) {
    console.error('Pre-read context error:', error);
    res.status(500).json({ error: 'Failed to fetch pre-read context' });
  }
};

/**
 * Phase 2.1: Get all meetings in a series with status rollup.
 */
export const getSeriesMeetings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { seriesId } = req.params;
    if (!seriesId) {
      res.status(400).json({ error: 'seriesId is required' });
      return;
    }

    const meetings = await prisma.document.findMany({
      where: { meetingSeriesId: seriesId },
      include: {
        project: { select: { id: true, name: true, color: true } },
        department: { select: { id: true, name: true } },
        documentType: { select: { id: true, name: true, displayName: true } },
        createdBy: { select: { id: true, name: true, email: true } },
        chair: { select: { id: true, name: true, email: true } },
        agendaItems: {
          select: { id: true, category: true, status: true, taskId: true },
        },
        _count: { select: { participants: true, agendaItems: true } },
      },
      orderBy: { meetingDate: 'desc' },
    });

    // For each meeting, compute action item rollup (open/in-progress/completed)
    // We treat linked task status as authoritative when present.
    const enriched = await Promise.all(
      meetings.map(async (m: any) => {
        const actionItems = (m.agendaItems || []).filter((a: any) => a.category === 'action_item');
        const taskIds = actionItems.map((a: any) => a.taskId).filter(Boolean);
        const tasks = taskIds.length
          ? await prisma.task.findMany({
              where: { id: { in: taskIds } },
              select: { id: true, status: true },
            })
          : [];
        const taskStatusById = new Map(tasks.map((t) => [t.id, t.status]));
        let completed = 0;
        let openOrInProgress = 0;
        for (const a of actionItems) {
          const ts = a.taskId ? taskStatusById.get(a.taskId) : a.status;
          if (ts === 'completed') completed++;
          else openOrInProgress++;
        }
        const { agendaItems, ...rest } = m;
        return {
          ...rest,
          actionRollup: {
            total: actionItems.length,
            completed,
            openOrInProgress,
          },
        };
      })
    );

    res.json({
      seriesId,
      total: enriched.length,
      meetings: enriched,
    });
  } catch (error: any) {
    console.error('Get series meetings error:', error);
    res.status(500).json({ error: 'Failed to fetch series meetings' });
  }
};

/**
 * Phase 2.1: Get version history for a document.
 */
export const getDocumentVersions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const versions = await prisma.documentVersion.findMany({
      where: { documentId: id },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        createdById: true,
        createdAt: true,
      },
    });

    // Hydrate creator names
    const creatorIds = [...new Set(versions.map((v) => v.createdById))];
    const creators = creatorIds.length
      ? await prisma.user.findMany({
          where: { id: { in: creatorIds } },
          select: { id: true, name: true, email: true },
        })
      : [];
    const creatorMap = new Map(creators.map((u) => [u.id, u]));

    res.json({
      documentId: id,
      versions: versions.map((v) => ({
        ...v,
        createdBy: creatorMap.get(v.createdById) || null,
      })),
    });
  } catch (error: any) {
    console.error('Get versions error:', error);
    res.status(500).json({ error: 'Failed to fetch versions' });
  }
};

/**
 * Phase 2.1: Get a single version snapshot (full content JSON).
 */
export const getDocumentVersionDetail = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, versionId } = req.params;
    const version = await prisma.documentVersion.findFirst({
      where: { id: versionId, documentId: id },
    });
    if (!version) {
      res.status(404).json({ error: 'Version not found' });
      return;
    }
    let parsed: any = null;
    try {
      parsed = JSON.parse(version.contentJson);
    } catch {
      parsed = { raw: version.contentJson };
    }
    res.json({ id: version.id, version: version.version, createdAt: version.createdAt, content: parsed });
  } catch (error: any) {
    console.error('Get version detail error:', error);
    res.status(500).json({ error: 'Failed to fetch version detail' });
  }
};

/**
 * Phase 2.2: Generate meeting intelligence (executive summary, decisions,
 * responsibility matrix, risks, carry-forward). Rule-based today; pluggable
 * provider behind the scenes so an LLM can replace it later.
 */
export const getMeetingIntelligence = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const result = await generateMeetingIntelligence(id);
    if (!result) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    res.json(result);
  } catch (error: any) {
    console.error('Meeting intelligence error:', error);
    res.status(500).json({ error: 'Failed to generate meeting intelligence' });
  }
};

/**
 * Get meeting series (siblings in same series + parent chain).
 * Returns lightweight metadata for use in continuation pickers.
 */
export const getMeetingSeries = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const document = await prisma.document.findUnique({
      where: { id },
      select: { id: true, meetingSeriesId: true, parentMeetingId: true, projectId: true },
    });

    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const seriesId = document.meetingSeriesId;
    let siblings: any[] = [];
    if (seriesId) {
      siblings = await prisma.document.findMany({
        where: {
          meetingSeriesId: seriesId,
          id: { not: id },
        },
        select: {
          id: true,
          title: true,
          sequenceNumber: true,
          meetingDate: true,
          status: true,
          continuationType: true,
        },
        orderBy: { meetingDate: 'desc' },
      });
    }

    res.json({
      seriesId,
      parentMeetingId: document.parentMeetingId,
      siblings,
    });
  } catch (error: any) {
    console.error('Get meeting series error:', error);
    res.status(500).json({ error: 'Failed to fetch meeting series' });
  }
};

/**
 * Get carry-forward candidates for a referenced previous meeting.
 * Returns action items that are still open (not completed) so the new meeting can pull them forward.
 */
export const getCarryForwardCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { documentId } = req.params;
    const scope = (req.query.scope as string) || 'parent';
    const excludeDocumentId = req.query.excludeDocumentId as string | undefined;

    const document = await prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true, title: true, meetingDate: true, meetingSeriesId: true },
    });

    if (!document) {
      res.status(404).json({ error: 'Source document not found' });
      return;
    }

    let sourceDocIds: string[];
    if (scope === 'series') {
      sourceDocIds = await collectSeriesDocumentIds(documentId, excludeDocumentId);
    } else {
      sourceDocIds = [documentId];
    }

    const open = await fetchAllCarryForwardCandidates(sourceDocIds, scope === 'series');

    const parentPending = await prisma.document.findUnique({
      where: { id: documentId },
      select: { pendingCarryForwardItems: true },
    });

    res.json({
      sourceDocument: document,
      scope,
      candidates: open,
      pendingCarryForwardItems: parentPending?.pendingCarryForwardItems || [],
    });
  } catch (error: any) {
    console.error('Get carry-forward candidates error:', error);
    res.status(500).json({ error: 'Failed to fetch carry-forward candidates' });
  }
};

async function assertLiveSessionAccess(
  document: { createdById: string; chairUserId: string | null },
  userId: string,
  role: string,
): Promise<boolean> {
  return (
    document.createdById === userId ||
    role === 'admin' ||
    document.chairUserId === userId
  );
}

/**
 * Update meeting lifecycle phase (prepare | live | finalized).
 */
export const updateMeetingPhase = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { meetingPhase } = req.body;
    const allowed = ['prepare', 'live', 'finalized'];
    if (!allowed.includes(meetingPhase)) {
      res.status(400).json({ error: 'Invalid meetingPhase. Must be prepare, live, or finalized' });
      return;
    }

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can change meeting phase' });
      return;
    }

    const enteringLive = meetingPhase === 'live' && document.meetingPhase !== 'live';

    const updated = await prisma.document.update({
      where: { id },
      data: {
        meetingPhase,
        updatedById: req.user!.userId,
        ...(meetingPhase === 'finalized' ? { meetingFinishedAt: new Date() } : {}),
        ...(enteringLive && !document.meetingStartedAt ? { meetingStartedAt: new Date() } : {}),
      },
    });

    if (enteringLive) {
      await appendSessionEvent(id, {
        type: 'meeting_started',
        userId: req.user!.userId,
      });
    }

    bustMeetingCaches(req.user?.organizationId);
    res.json(updated);
    setImmediate(() => scheduleMeetingSync(id));
  } catch (error: any) {
    console.error('Update meeting phase error:', error);
    res.status(500).json({ error: 'Failed to update meeting phase' });
  }
};

/**
 * Patch agenda item fields during live session (discussed flag, notes).
 */
export const patchAgendaItemSession = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;
    const { discussed, discussionNotes } = req.body;

    const item = await prisma.agendaItem.findUnique({
      where: { id: itemId },
      include: {
        document: { select: { id: true, createdById: true, chairUserId: true, meetingPhase: true } },
      },
    });
    if (!item) {
      res.status(404).json({ error: 'Agenda item not found' });
      return;
    }

    const doc = item.document;
    if (!(await assertLiveSessionAccess(doc, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can update session notes' });
      return;
    }

    const data: { discussedAt?: Date | null; discussionNotes?: string | null } = {};
    if (discussed !== undefined) {
      data.discussedAt = discussed ? new Date() : null;
    }
    if (discussionNotes !== undefined) {
      data.discussionNotes = discussionNotes || null;
    }

    const updated = await prisma.agendaItem.update({
      where: { id: itemId },
      data,
    });

    const userId = req.user!.userId;
    if (discussed === true && !item.discussedAt) {
      await appendSessionEvent(doc.id, {
        type: 'topic_discussed',
        userId,
        agendaItemId: itemId,
        payload: { topicTitle: item.title },
      });
    } else if (discussed === false && item.discussedAt) {
      await appendSessionEvent(doc.id, {
        type: 'topic_undiscussed',
        userId,
        agendaItemId: itemId,
        payload: { topicTitle: item.title },
      });
    }

    if (discussionNotes !== undefined) {
      const prevDecision = extractDecisionText(item.discussionNotes);
      const nextDecision = extractDecisionText(discussionNotes);
      if (nextDecision && nextDecision !== prevDecision) {
        await appendSessionEvent(doc.id, {
          type: 'decision_recorded',
          userId,
          agendaItemId: itemId,
          payload: { topicTitle: item.title, decision: nextDecision },
        });
      }
    }

    res.json(updated);
  } catch (error: any) {
    console.error('Patch agenda session error:', error);
    res.status(500).json({ error: 'Failed to update agenda item' });
  }
};

/**
 * Add a top-level discussion topic during live session.
 */
export const createSessionTopic = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { title, description, category = 'discussion' } = req.body;

    if (!title?.trim()) {
      res.status(400).json({ error: 'title is required' });
      return;
    }

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can add topics' });
      return;
    }

    const topLevel = await prisma.agendaItem.findMany({
      where: { documentId: id, parentAgendaItemId: null },
      select: { itemNumber: true },
    });
    const nextNumber = topLevel.length > 0 ? Math.max(...topLevel.map((i) => i.itemNumber)) + 1 : 1;

    const allowedCategories = ['discussion', 'decision', 'information'];
    const itemCategory = allowedCategories.includes(category) ? category : 'discussion';

    const created = await prisma.agendaItem.create({
      data: {
        documentId: id,
        itemNumber: nextNumber,
        displayNumber: String(nextNumber),
        title: title.trim(),
        description: description?.trim() || null,
        category: itemCategory,
        parentAgendaItemId: null,
        status: 'open',
        autoCreateTask: false,
        followUpRequired: false,
      },
    });

    await appendSessionEvent(id, {
      type: 'topic_added',
      userId: req.user!.userId,
      agendaItemId: created.id,
      payload: { topicTitle: created.title },
    });

    res.status(201).json(created);
  } catch (error: any) {
    console.error('Create session topic error:', error);
    res.status(500).json({ error: 'Failed to create topic' });
  }
};

/**
 * Live session context: overdue tasks (deduped vs agenda) + saved reviews.
 */
export const getSessionContext = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        participants: { select: { userId: true } },
        agendaItems: { select: { taskId: true } },
      },
    });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const agendaTaskIds = new Set(
      document.agendaItems.map((a) => a.taskId).filter((x): x is string => Boolean(x))
    );

    const participantUserIds = document.participants
      .map((p) => p.userId)
      .filter((x): x is string => Boolean(x));

    const now = new Date();
    let overdueTasks: any[] = [];
    if (participantUserIds.length > 0) {
      overdueTasks = await prisma.task.findMany({
        where: {
          assigneeId: { in: participantUserIds },
          status: { notIn: ['completed', 'rejected'] },
          dueDate: { lt: now },
        },
        select: {
          id: true,
          title: true,
          status: true,
          dueDate: true,
          assignee: { select: { id: true, name: true, email: true } },
          project: { select: { id: true, name: true } },
          sourceDocumentId: true,
        },
        orderBy: { dueDate: 'asc' },
        take: 50,
      });
    }

    overdueTasks = overdueTasks.filter((t) => !agendaTaskIds.has(t.id));

    const reviews = parseSessionTaskReviews(document.sessionTaskReviews);

    let meetingStartedAt = document.meetingStartedAt;
    if (document.meetingPhase === 'live' && !meetingStartedAt) {
      const patched = await prisma.document.update({
        where: { id },
        data: { meetingStartedAt: new Date() },
        select: { meetingStartedAt: true },
      });
      meetingStartedAt = patched.meetingStartedAt;
    }

    res.json({
      overdueTasks,
      sessionTaskReviews: reviews,
      agendaTaskIds: Array.from(agendaTaskIds),
      meetingStartedAt: meetingStartedAt?.toISOString() ?? null,
      sessionEvents: parseSessionEvents(document.sessionEvents),
      parkingLotItems: parseParkingLotItems(document.parkingLotItems),
    });
  } catch (error: any) {
    console.error('Get session context error:', error);
    res.status(500).json({ error: 'Failed to fetch session context' });
  }
};

/**
 * Save overdue task review checkboxes for this meeting session.
 */
export const patchSessionTaskReviews = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { reviews } = req.body as { reviews: SessionTaskReview[] };

    if (!Array.isArray(reviews)) {
      res.status(400).json({ error: 'reviews array is required' });
      return;
    }

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can save task reviews' });
      return;
    }

    const sanitized: SessionTaskReview[] = reviews
      .filter((r) => r?.taskId)
      .map((r) => ({
        taskId: r.taskId,
        reviewedAt: r.reviewedAt || new Date().toISOString(),
        notes: r.notes || null,
      }));

    const updated = await prisma.document.update({
      where: { id },
      data: { sessionTaskReviews: sanitized as any, updatedById: req.user!.userId },
    });

    res.json({ sessionTaskReviews: parseSessionTaskReviews(updated.sessionTaskReviews) });
  } catch (error: any) {
    console.error('Patch session task reviews error:', error);
    res.status(500).json({
      error: 'Failed to save task reviews',
      detail: process.env.NODE_ENV === 'development' ? error?.message : undefined,
    });
  }
};

/**
 * Add an item to the in-session parking lot.
 */
export const postParkingLotItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { title, notes, sourceAgendaItemId } = req.body;

    if (!title?.trim()) {
      res.status(400).json({ error: 'title is required' });
      return;
    }

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can update parking lot' });
      return;
    }

    const items = await addParkingLotItem(
      id,
      { title: title.trim(), notes, sourceAgendaItemId },
      req.user!.userId,
    );
    const added = items[items.length - 1];

    await appendSessionEvent(id, {
      type: 'parking_added',
      userId: req.user!.userId,
      agendaItemId: sourceAgendaItemId ?? null,
      payload: { title: added.title, notes: added.notes ?? undefined },
    });

    res.status(201).json({ parkingLotItems: items, item: added });
  } catch (error: any) {
    console.error('Post parking lot item error:', error);
    res.status(500).json({ error: 'Failed to add parking lot item' });
  }
};

/**
 * Remove an item from the in-session parking lot.
 */
export const deleteParkingLotItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, itemId } = req.params;

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can update parking lot' });
      return;
    }

    const existing = parseParkingLotItems(document.parkingLotItems);
    const removed = existing.find((i) => i.id === itemId);
    if (!removed) {
      res.status(404).json({ error: 'Parking lot item not found' });
      return;
    }

    const items = await removeParkingLotItem(id, itemId);

    await appendSessionEvent(id, {
      type: 'parking_removed',
      userId: req.user!.userId,
      payload: { title: removed.title },
    });

    res.json({ parkingLotItems: items });
  } catch (error: any) {
    console.error('Delete parking lot item error:', error);
    res.status(500).json({ error: 'Failed to remove parking lot item' });
  }
};

/**
 * Promote a parking lot item to a discussion topic on the agenda.
 */
export const promoteParkingLotItemHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, itemId } = req.params;

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can promote parking lot items' });
      return;
    }

    const result = await promoteParkingLotItem(id, itemId, req.user!.userId);
    res.json(result);
  } catch (error: any) {
    const message = error?.message || 'Failed to promote parking lot item';
    const status = message.includes('not found') ? 404 : message.includes('already promoted') ? 409 : 500;
    console.error('Promote parking lot item error:', error);
    res.status(status).json({ error: message });
  }
};

/**
 * Add an action item under a discussion block during live session.
 */
export const createSessionActionItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { parentAgendaItemId, title, description, assignedToId, reportToId, dueDate, priority } =
      req.body;

    if (!parentAgendaItemId || !title?.trim()) {
      res.status(400).json({ error: 'parentAgendaItemId and title are required' });
      return;
    }

    const document = await prisma.document.findUnique({ where: { id } });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can add action items' });
      return;
    }

    const parent = await prisma.agendaItem.findFirst({
      where: { id: parentAgendaItemId, documentId: id },
    });
    if (!parent) {
      res.status(400).json({ error: 'Parent agenda item not found on this document' });
      return;
    }

    const siblings = await prisma.agendaItem.findMany({
      where: { documentId: id, parentAgendaItemId },
      select: { itemNumber: true },
    });
    const subIndex = siblings.length + 1;
    const itemNumber = parent.itemNumber * 100 + subIndex;

    const created = await prisma.agendaItem.create({
      data: {
        documentId: id,
        itemNumber,
        displayNumber: `${parent.itemNumber}.${subIndex}`,
        title: title.trim(),
        description: description || null,
        category: 'action_item',
        parentAgendaItemId,
        assignedToId: assignedToId || null,
        reportToId: reportToId || null,
        dueDate: dueDate ? new Date(dueDate) : null,
        priority: priority || null,
        status: 'open',
        autoCreateTask: true,
      },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        reportTo: { select: { id: true, name: true, email: true } },
      },
    });

    await appendSessionEvent(id, {
      type: 'action_created',
      userId: req.user!.userId,
      agendaItemId: parentAgendaItemId,
      payload: { actionTitle: created.title, topicTitle: parent.title },
    });

    res.status(201).json(created);
  } catch (error: any) {
    console.error('Create session action error:', error);
    res.status(500).json({ error: 'Failed to create action item' });
  }
};

/**
 * Edit an action item captured during (or before) a live session.
 * Used by both the Prepare and Live meeting screens for quick inline edits.
 */
export const updateSessionActionItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;
    const { title, description, assignedToId, reportToId, dueDate, priority } = req.body;

    const item = await prisma.agendaItem.findUnique({
      where: { id: itemId },
      include: {
        document: { select: { id: true, createdById: true, chairUserId: true } },
        parentAgendaItem: { select: { title: true } },
      },
    });
    if (!item || item.category !== 'action_item') {
      res.status(404).json({ error: 'Action item not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(item.document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can edit action items' });
      return;
    }

    if (title !== undefined && !title.trim()) {
      res.status(400).json({ error: 'title cannot be empty' });
      return;
    }

    const data: Record<string, any> = {};
    if (title !== undefined) data.title = title.trim();
    if (description !== undefined) data.description = description || null;
    if (assignedToId !== undefined) data.assignedToId = assignedToId || null;
    if (reportToId !== undefined) data.reportToId = reportToId || null;
    if (dueDate !== undefined) data.dueDate = dueDate ? new Date(dueDate) : null;
    if (priority !== undefined) data.priority = priority || null;

    const updated = await prisma.agendaItem.update({
      where: { id: itemId },
      data,
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        reportTo: { select: { id: true, name: true, email: true } },
      },
    });

    await appendSessionEvent(item.document.id, {
      type: 'action_updated',
      userId: req.user!.userId,
      agendaItemId: item.parentAgendaItemId || undefined,
      payload: { actionTitle: updated.title, topicTitle: item.parentAgendaItem?.title },
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Update session action error:', error);
    res.status(500).json({ error: 'Failed to update action item' });
  }
};

/**
 * Delete an action item captured during (or before) a live session.
 * Only allowed while it has not yet been converted into a task.
 */
export const deleteSessionActionItem = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { itemId } = req.params;

    const item = await prisma.agendaItem.findUnique({
      where: { id: itemId },
      include: {
        document: { select: { id: true, createdById: true, chairUserId: true } },
        parentAgendaItem: { select: { title: true } },
      },
    });
    if (!item || item.category !== 'action_item') {
      res.status(404).json({ error: 'Action item not found' });
      return;
    }

    if (!(await assertLiveSessionAccess(item.document, req.user!.userId, req.user!.role))) {
      res.status(403).json({ error: 'Only creator, chair, or admin can delete action items' });
      return;
    }

    if (item.taskId) {
      res.status(400).json({ error: 'This action item already has a linked task and cannot be deleted here' });
      return;
    }

    await prisma.agendaItem.delete({ where: { id: itemId } });

    await appendSessionEvent(item.document.id, {
      type: 'action_deleted',
      userId: req.user!.userId,
      agendaItemId: item.parentAgendaItemId || undefined,
      payload: { actionTitle: item.title, topicTitle: item.parentAgendaItem?.title },
    });

    res.status(204).send();
  } catch (error: any) {
    console.error('Delete session action error:', error);
    res.status(500).json({ error: 'Failed to delete action item' });
  }
};

export type FinishMeetingWarning = {
  type: 'undiscussed' | 'empty_notes' | 'incomplete_action' | 'unreviewed_carry';
  agendaItemId?: string;
  taskId?: string;
  title: string;
  message: string;
};

function isDiscussableAgendaBlock(item: { category: string; parentAgendaItemId: string | null; title: string }) {
  return (
    (item.category === 'discussion' ||
      item.category === 'decision' ||
      item.category === 'information') &&
    !item.parentAgendaItemId &&
    !isCarryContainerTitle(item.title)
  );
}

/**
 * Finish live meeting: validate, optionally apply AI summary, set phase finalized.
 */
export const finishMeeting = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      force = false,
      applySummary = true,
      carryForwardOnFinish,
    } = req.body || {};

    const document = await prisma.document.findUnique({
      where: { id },
      include: {
        agendaItems: { orderBy: { itemNumber: 'asc' } },
        participants: { select: { userId: true } },
      },
    });
    if (!document) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const isCreator = document.createdById === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const isChair = document.chairUserId === req.user!.userId;
    if (!isCreator && !isAdmin && !isChair) {
      res.status(403).json({ error: 'Only creator, chair, or admin can finish the meeting' });
      return;
    }

    const discussionItems = document.agendaItems.filter(isDiscussableAgendaBlock);
    const actionItems = document.agendaItems.filter((i) => i.category === 'action_item');

    const warnings: FinishMeetingWarning[] = [];
    const undiscussedTopics = discussionItems
      .filter((item) => !item.discussedAt)
      .map((item) => ({
        id: item.id,
        title: item.title,
        documentId: item.documentId,
        candidateType: 'topic' as const,
      }));

    for (const item of discussionItems) {
      if (!item.discussedAt) {
        warnings.push({
          type: 'undiscussed',
          agendaItemId: item.id,
          title: item.title,
          message: `"${item.title}" was not marked as discussed`,
        });
      } else if (!item.discussionNotes?.trim()) {
        warnings.push({
          type: 'empty_notes',
          agendaItemId: item.id,
          title: item.title,
          message: `"${item.title}" has no discussion notes`,
        });
      }
    }

    for (const item of actionItems) {
      if (!item.assignedToId || !item.dueDate || !item.reportToId) {
        warnings.push({
          type: 'incomplete_action',
          agendaItemId: item.id,
          title: item.title,
          message: `Action "${item.title}" is missing assignee, due date, or report-to`,
        });
      }
    }

    // Carried-forward action items must be explicitly reviewed (checkbox) in the session.
    // Carried topics are discussion blocks and already covered by the 'undiscussed' warning.
    const carriedActions = document.agendaItems.filter(
      (i) => i.isCarriedForward && i.category === 'action_item'
    );
    for (const item of carriedActions) {
      if (!item.discussedAt) {
        warnings.push({
          type: 'unreviewed_carry',
          agendaItemId: item.id,
          taskId: item.taskId || undefined,
          title: item.title,
          message: `Carried-forward item "${item.title}" was not reviewed in this session`,
        });
      }
    }

    if (warnings.length > 0 && !force) {
      res.status(409).json({
        error: 'Meeting has unresolved items',
        warnings,
        undiscussedTopics,
        canForce: true,
      });
      return;
    }

    let pendingCarry: Array<{ agendaItemId: string; documentId: string; candidateType?: string }> | undefined;
    if (Array.isArray(carryForwardOnFinish)) {
      pendingCarry = carryForwardOnFinish
        .filter((c: any) => c?.agendaItemId && c?.documentId)
        .map((c: any) => ({
          agendaItemId: c.agendaItemId,
          documentId: c.documentId,
          candidateType: c.candidateType || 'topic',
        }));
    }

    let intelligence: Awaited<ReturnType<typeof generateMeetingIntelligence>> | null = null;
    let summaryUpdate: string | undefined;
    let conclusionUpdate: string | undefined;

    if (applySummary) {
      intelligence = await generateMeetingIntelligence(id);
      if (intelligence?.executiveSummary) {
        const bullets = intelligence.executiveSummary.bullets?.length
          ? `\n\n${intelligence.executiveSummary.bullets.map((b) => `• ${b}`).join('\n')}`
          : '';
        summaryUpdate = `${intelligence.executiveSummary.headline}${bullets}`.trim();
        if (intelligence.decisions?.length) {
          conclusionUpdate = `Decisions: ${intelligence.decisions.map((d) => d.decision).join('; ')}`;
        }
      }
    }

    const updated = await prisma.document.update({
      where: { id },
      data: {
        meetingPhase: 'finalized',
        meetingFinishedAt: new Date(),
        updatedById: req.user!.userId,
        ...(summaryUpdate ? { summary: summaryUpdate } : {}),
        ...(conclusionUpdate ? { conclusion: conclusionUpdate } : {}),
        ...(pendingCarry !== undefined ? { pendingCarryForwardItems: pendingCarry as any } : {}),
      },
    });

    res.json({
      document: updated,
      warnings,
      undiscussedTopics,
      intelligence,
    });
    setImmediate(() => scheduleMeetingSync(id));
  } catch (error: any) {
    console.error('Finish meeting error:', error);
    res.status(500).json({ error: 'Failed to finish meeting' });
  }
};

/**
 * Bulk-generate tasks for ALL documents that have action items without linked tasks.
 * Admin-only endpoint for fixing older data.
 */
export const bulkGenerateTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Admin access required' });
      return;
    }

    const documentsWithOrphanedActions = await prisma.document.findMany({
      where: {
        agendaItems: {
          some: {
            category: 'action_item',
            assignedToId: { not: null },
            autoCreateTask: true,
            taskId: null,
          },
        },
      },
      select: { id: true, title: true, createdById: true },
    });

    console.log(`[Bulk Tasks] Found ${documentsWithOrphanedActions.length} documents with action items missing tasks`);

    let totalCreated = 0;
    let totalSkipped = 0;
    let totalErrors = 0;
    const results: Array<{ documentId: string; title: string; created: number; errors: number }> = [];

    for (const doc of documentsWithOrphanedActions) {
      const { created, skipped, errors } = await createTasksFromMOMActionItems(doc.id, doc.createdById);
      totalCreated += created;
      totalSkipped += skipped;
      totalErrors += errors.length;
      results.push({ documentId: doc.id, title: doc.title, created, errors: errors.length });
    }

    res.json({
      message: `Processed ${documentsWithOrphanedActions.length} documents: ${totalCreated} tasks created, ${totalSkipped} skipped, ${totalErrors} errors`,
      documentsProcessed: documentsWithOrphanedActions.length,
      totalCreated,
      totalSkipped,
      totalErrors,
      details: results,
    });
  } catch (error: any) {
    console.error('Bulk generate tasks error:', error);
    res.status(500).json({ error: 'Failed to bulk generate tasks' });
  }
};
