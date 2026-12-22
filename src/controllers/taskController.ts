// Force load .env before checking Cloudinary vars
import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

import { Response } from 'express';
import { getTaskListOrder } from '../services/userTaskPrefs';
import { AuthRequest } from '../middleware/auth';
import prisma from '../database';
import { buildTaskOrganizationFilter, getOrganizationUserIds, verifyOrganizationAccess } from '../utils/organizationFilter';
import { countPendingRemindersForUser } from '../utils/reminderCounts';
import { buildTaskAccessFilter, checkTaskAccess } from '../utils/taskAccessFilter';
import { differenceInDays, addDays } from 'date-fns';
import {
  processTaskCompletion,
  processApproval,
  processRejection,
} from '../services/approvalEngine';
import {
  calculateNextRecurrenceDate,
  parseRecurrenceRule,
  processRecurringTasks,
} from '../services/recurringTaskService';
import {
  validateRecurrenceConfig,
  computeInitialNextRecurrenceDate,
} from '../utils/recurrenceValidation';
import {
  assertRecurringTaskOrgAccess,
  requireRecurringAdmin,
  recurringBulkOrgScope,
  resolveTaskOrganizationId,
} from '../utils/recurringTaskAccess';
import {
  countPendingApprovalBucket,
  approvalBucketListKey,
  invalidateApprovalBucketForUser,
  APPROVAL_BUCKET_TTL_MS,
} from '../services/approvalBucketCount';
import { cache } from '../utils/cacheProvider';
import { buildAuthorizedContext } from '../middleware/authorizedContext';
import { authorizeTask } from '../access/taskAccess';
import { approvalAttentionProvider } from '../information/providers/approval/ApprovalAttentionProvider';
import { invalidateTaskListCachesForOrg } from '../information/providers/task/taskListCache';
import { waitingOnCacheKey } from '../information/providers/task/taskReadCache';
import { buildCacheKey, moduleReadCache, SHORT_TTL_MS, TAB_NS } from '../information/cache/tabCache';
import { buildOrgWaitingOnItems, buildWaitingOnItems } from '../services/waitingOnService';
import { resolveViewScope } from '../utils/viewScope';
import {
  initializeReminder,
} from '../services/reminderService';
import {
  recordMomentumSignal,
  MomentumSignalTypes,
} from '../services/momentumService';
import { isMomentumV2Active } from '../services/momentumConfigService';
import {
  onMomentumCommentAdded,
  onMomentumFastAck,
  onMomentumTaskCompleted,
  onMomentumTaskCreated,
} from '../services/momentumEvents';
import {
  notifyTaskAssigned,
  notifyTaskForwarded,
  notifyStatusChange,
  notifyCommentAdded,
  notifyCommentMention,
  createNotification,
  NotificationTypes,
} from '../services/notificationService';
import { createTaskMentionMessage } from '../services/chatService';
import fs from 'fs/promises';
import ExcelJS from 'exceljs';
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
import { sheetToJson } from '../utils/excelUtils';
import { buildTaskListWhere } from '../utils/taskListQuery';
import { generateTasksExport } from '../services/taskExportService';

// Helper function to safely convert query parameter to boolean
const isQueryParamTrue = (value: any): boolean => {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return false;
};

/** Treat null, undefined, and 'none' as no schedule type. */
const normalizeScheduleType = (value: string | null | undefined): string | null => {
  if (!value || value === 'none') return null;
  return value;
};

/** Compare recurrence rule payloads (object or JSON string). */
const recurrenceRulesEqual = (
  a: string | object | null | undefined,
  b: string | null | undefined
): boolean => {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  try {
    const parsedA = typeof a === 'string' ? JSON.parse(a) : a;
    const parsedB = typeof b === 'string' ? JSON.parse(b) : b;
    return JSON.stringify(parsedA) === JSON.stringify(parsedB);
  } catch {
    return String(a) === String(b);
  }
};

/** Parse API date input to UTC midnight (matches task create/update storage). */
const parseApiDateToUtcMidnight = (value: unknown): Date | null => {
  if (!value) return null;
  if (typeof value === 'string') {
    if (!value.includes('T')) {
      const [year, month, day] = value.split('-').map(Number);
      if (year && month && day) {
        return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      }
    } else {
      const datePart = value.split('T')[0];
      const [year, month, day] = datePart.split('-').map(Number);
      if (year && month && day) {
        return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      }
    }
  }
  try {
    const d = new Date(value as string | number | Date);
    if (isNaN(d.getTime())) return null;
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
  } catch {
    return null;
  }
};

export const createTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      title,
      description,
      assigneeId,
      assigneeType,
      departmentId,
      amount,
      approvalType,
      approvalTemplateId,
      manualApprovers, // Array of { levelOrder: number, approverUserId: string }
      startDate,
      dueDate,
      recurrenceType,
      recurrenceRule,
      projectId,      // Optional: Project ID
      folderId,       // Optional: Folder ID (must belong to projectId if both provided)
      flagId,         // Optional: Flag ID
      flag,           // Optional: Flag name (alternative to flagId)
      priorityFlag,   // Optional: Priority flag name (frontend sends this)
      // Reminder fields
      reminderType,
      reminderFrequency,
      reminderRule,
      reminderStartDate,
      reminderEndDate,
    } = req.body;

    if (!title || !approvalType) {
      res.status(400).json({ error: 'Title and approvalType are required' });
      return;
    }

    if (!['360', 'specific', 'predefined', 'none'].includes(approvalType)) {
      res.status(400).json({ error: 'Invalid approvalType. Must be 360, specific, predefined, or none' });
      return;
    }

    // Validate that specific approval type has at least one approver
    if (approvalType === 'specific') {
      const validApprovers = Array.isArray(manualApprovers)
        ? manualApprovers.filter((a: any) => a.approverUserId)
        : [];
      if (validApprovers.length === 0) {
        res.status(400).json({
          error: 'At least one approver is required when using "Specific Approver" approval type'
        });
        return;
      }
    }

    // Get organization settings to check if back-dated entries are allowed
    let allowBackDatedEntries = false;
    if (req.user?.organizationId) {
      try {
        const organization = await prisma.organization.findUnique({
          where: { id: req.user.organizationId },
          select: { settings: true },
        });
        if (organization?.settings) {
          try {
            const settings = JSON.parse(organization.settings);
            allowBackDatedEntries = settings.allowBackDatedEntries === true;
          } catch {
            // Invalid JSON, use default
          }
        }
      } catch (error) {
        // If error fetching org, continue with default (false)
        console.error('Error fetching organization settings:', error);
      }
    }

    // Validate date ranges - start date cannot be greater than due date
    if (startDate && dueDate) {
      try {
        const start = new Date(startDate);
        const end = new Date(dueDate);
        if (isNaN(start.getTime()) || isNaN(end.getTime())) {
          res.status(400).json({ error: 'Invalid date format' });
          return;
        }
        if (start > end) {
          res.status(400).json({ 
            error: 'Start date cannot be greater than due date' 
          });
          return;
        }
      } catch (error) {
        res.status(400).json({ error: 'Invalid date values' });
        return;
      }
    }

    // Validate back-dated entries if not allowed
    if (!allowBackDatedEntries) {
      // Get today's date in UTC (date-only, no time)
      const now = new Date();
      const todayUTC = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      
      // Helper function to extract date-only from input (handles both YYYY-MM-DD strings and Date objects)
      const extractDateOnly = (dateInput: string | Date | null): Date | null => {
        if (!dateInput) return null;
        
        let year: number, month: number, day: number;
        
        if (typeof dateInput === 'string') {
          // Handle YYYY-MM-DD format
          if (!dateInput.includes('T')) {
            const parts = dateInput.split('-');
            if (parts.length === 3) {
              year = parseInt(parts[0], 10);
              month = parseInt(parts[1], 10) - 1; // Month is 0-indexed
              day = parseInt(parts[2], 10);
            } else {
              return null;
            }
          } else {
            // Handle ISO string - extract date part
            const datePart = dateInput.split('T')[0];
            const parts = datePart.split('-');
            if (parts.length === 3) {
              year = parseInt(parts[0], 10);
              month = parseInt(parts[1], 10) - 1;
              day = parseInt(parts[2], 10);
            } else {
              return null;
            }
          }
        } else {
          // Handle Date object - use UTC components
          year = dateInput.getUTCFullYear();
          month = dateInput.getUTCMonth();
          day = dateInput.getUTCDate();
        }
        
        // Create date in UTC at midnight
        return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
      };
      
      if (startDate) {
        const start = extractDateOnly(startDate);
        if (start && start < todayUTC) {
          res.status(400).json({ 
            error: 'Back-dated start dates are not allowed. Please contact an administrator to enable this feature.' 
          });
          return;
        }
      }
      
      if (dueDate) {
        const due = extractDateOnly(dueDate);
        if (due && due < todayUTC) {
          res.status(400).json({ 
            error: 'Back-dated due dates are not allowed. Please contact an administrator to enable this feature.' 
          });
          return;
        }
      }
    }

    // Validate assignee if required for approval workflows
    if (!assigneeId && approvalType !== 'none' && approvalType !== '360') {
      res.status(400).json({ 
        error: 'Assignee is required for tasks with approval workflow' 
      });
      return;
    }

    // Validate folder belongs to project if both provided
    if (folderId && projectId) {
      const folder = await prisma.taskFolder.findUnique({
        where: { id: folderId },
      });
      if (folder && folder.projectId !== projectId) {
        res.status(400).json({ error: 'Folder does not belong to the specified project' });
        return;
      }
    }

    // Organization validation - ensure all related entities belong to the same organization
    const userOrgId = req.user?.organizationId;
    if (!userOrgId && !req.user?.isSuperAdmin) {
      res.status(403).json({ error: 'Organization required to create task' });
      return;
    }

    // Verify assignee belongs to same organization
    if (assigneeId && userOrgId) {
      const assignee = await prisma.user.findUnique({
        where: { id: assigneeId },
        select: { organizationId: true },
      });
      if (assignee && assignee.organizationId !== userOrgId) {
        res.status(403).json({ error: 'Assignee must belong to the same organization' });
        return;
      }
    }

    // Verify department belongs to same organization
    if (departmentId && userOrgId) {
      const department = await prisma.department.findUnique({
        where: { id: departmentId },
        select: { organizationId: true },
      });
      if (department && department.organizationId !== userOrgId) {
        res.status(403).json({ error: 'Department must belong to the same organization' });
        return;
      }
    }

    // Verify project belongs to same organization
    if (projectId && userOrgId) {
      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { organizationId: true },
      });
      if (project && project.organizationId !== userOrgId) {
        res.status(403).json({ error: 'Project must belong to the same organization' });
        return;
      }
    }

    // Resolve flag ID from flag name or priorityFlag
    let resolvedFlagId: string | null = null;
    if (flagId) {
      resolvedFlagId = flagId;
    } else if (flag || priorityFlag) {
      const flagName = flag || priorityFlag;
      if (flagName && flagName !== 'NONE' && flagName !== 'none' && flagName !== '') {
        const flagRecord = await prisma.flag.findUnique({
          where: { name: flagName },
        });
        if (flagRecord) {
          resolvedFlagId = flagRecord.id;
        } else {
          console.warn(`Flag not found: ${flagName}`);
        }
      }
    }

    // Validate that recurrence and reminder are mutually exclusive
    if (recurrenceType && recurrenceType !== 'none' && reminderType && reminderType !== 'none') {
      res.status(400).json({ 
        error: 'Task cannot have both recurrence and reminder. Please choose one.' 
      });
      return;
    }

    // Calculate nextRecurrenceDate if recurrence is enabled (now async)
    let calculatedNextRecurrenceDate: Date | null = null;
    let storedRecurrenceRule: string | null = null;
    if (recurrenceType && recurrenceType !== 'none') {
      const parsedStart = parseApiDateToUtcMidnight(startDate);
      const parsedDue = parseApiDateToUtcMidnight(dueDate);

      const validation = validateRecurrenceConfig(recurrenceType, recurrenceRule, {
        startDate: parsedStart,
        dueDate: parsedDue,
      });
      if (!validation.ok) {
        res.status(400).json({ error: validation.error });
        return;
      }

      storedRecurrenceRule = validation.ruleJson ?? null;
      const baseDate = parsedStart ?? new Date();

      if (validation.rule) {
        calculatedNextRecurrenceDate = await computeInitialNextRecurrenceDate(
          recurrenceType,
          validation.rule,
          baseDate,
          req.user?.organizationId || null
        );
      }

      if (!calculatedNextRecurrenceDate) {
        res.status(400).json({
          error: 'Could not compute next recurrence date. Check start date and recurrence rule.',
        });
        return;
      }
    }

    // Calculate nextReminderDate if reminder is enabled
    let calculatedNextReminderDate: Date | null = null;
    if (reminderType && reminderType !== 'none') {
      // If reminderStartDate is missing, use current date as default
      const startDateForReminder = reminderStartDate 
        ? (typeof reminderStartDate === 'string' 
          ? new Date(reminderStartDate) 
          : reminderStartDate)
        : (startDate 
          ? (typeof startDate === 'string' 
            ? new Date(startDate) 
            : startDate)
          : new Date()); // Default to current date if no start date provided
      
      const endDateForReminder = reminderEndDate
        ? (typeof reminderEndDate === 'string'
          ? new Date(reminderEndDate)
          : reminderEndDate)
        : (dueDate
          ? (typeof dueDate === 'string'
            ? new Date(dueDate)
            : dueDate)
          : null);

      calculatedNextReminderDate = await initializeReminder(
        '', // taskId not needed for calculation
        reminderType,
        reminderFrequency || 1,
        startDateForReminder,
        endDateForReminder,
        reminderRule || null
      );
    }

    // Create task
    const task = await prisma.task.create({
      data: {
        title,
        description,
        creatorId: req.user!.userId,
        // Track B dual-write: stamp tenant scope at creation (from the creator's org).
        organizationId: req.user!.organizationId ?? null,
        assigneeId,
        assigneeType,
        departmentId,
        amount: amount ? parseFloat(amount) : null,
        approvalType,
        approvalTemplateId: approvalType === 'predefined' ? approvalTemplateId : null,
        status: 'open',
        startDate: startDate ? (() => {
          // Handle date-only strings (YYYY-MM-DD) by creating at UTC midnight to avoid timezone issues
          if (typeof startDate === 'string') {
            if (!startDate.includes('T')) {
              // Date-only string (YYYY-MM-DD)
              const [year, month, day] = startDate.split('-').map(Number);
              if (year && month && day) {
                return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
              }
            } else {
              // ISO string with time - extract date part to avoid timezone conversion
              const datePart = startDate.split('T')[0];
              const [year, month, day] = datePart.split('-').map(Number);
              if (year && month && day) {
                return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
              }
            }
          }
          // For Date objects, extract date components in UTC
          try {
            const d = new Date(startDate);
            if (isNaN(d.getTime())) return null;
            const year = d.getUTCFullYear();
            const month = d.getUTCMonth();
            const day = d.getUTCDate();
            return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
          } catch {
            return null;
          }
        })() : null,
        dueDate: dueDate ? (() => {
          // Handle date-only strings (YYYY-MM-DD) by creating at UTC midnight to avoid timezone issues
          if (typeof dueDate === 'string') {
            if (!dueDate.includes('T')) {
              // Date-only string (YYYY-MM-DD)
              const [year, month, day] = dueDate.split('-').map(Number);
              if (year && month && day) {
                return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
              }
            } else {
              // ISO string with time - extract date part to avoid timezone conversion
              const datePart = dueDate.split('T')[0];
              const [year, month, day] = datePart.split('-').map(Number);
              if (year && month && day) {
                return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
              }
            }
          }
          // For Date objects, extract date components in UTC
          try {
            const d = new Date(dueDate);
            if (isNaN(d.getTime())) return null;
            const year = d.getUTCFullYear();
            const month = d.getUTCMonth();
            const day = d.getUTCDate();
            return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
          } catch {
            return null;
          }
        })() : null,
        // Handle recurrence fields
        recurrenceType: recurrenceType && recurrenceType !== 'none' ? recurrenceType : null,
        recurrenceRule: storedRecurrenceRule,
        nextRecurrenceDate: calculatedNextRecurrenceDate,
        ...(recurrenceType && recurrenceType !== 'none' ? { recurrenceActive: true } : {}),
        // Handle reminder fields
        ...(reminderType && reminderType !== 'none' ? {
          reminderType: reminderType,
          reminderFrequency: reminderFrequency || 1,
          reminderRule: reminderRule ? (typeof reminderRule === 'string' ? reminderRule : JSON.stringify(reminderRule)) : null,
          reminderStartDate: reminderStartDate
            ? (typeof reminderStartDate === 'string'
              ? new Date(reminderStartDate)
              : reminderStartDate)
            : new Date(), // Default to current date if missing
          reminderEndDate: reminderEndDate
            ? (typeof reminderEndDate === 'string'
              ? new Date(reminderEndDate)
              : reminderEndDate)
            : null,
          nextReminderDate: calculatedNextReminderDate,
        } : {}),
        projectId: projectId || null,
        folderId: folderId || null,
        flagId: resolvedFlagId,
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
        approvalTemplate: true,
        project: { select: { id: true, name: true, color: true } },
        folder: { select: { id: true, name: true, color: true } },
      },
    });

    {
      const orgId = req.user?.organizationId ?? null;
      if (orgId && (await isMomentumV2Active(orgId))) {
        await onMomentumTaskCreated({
          organizationId: orgId,
          userId: req.user!.userId,
          taskId: task.id,
          description: task.description,
          assigneeId: task.assigneeId,
          dueDate: task.dueDate,
        });
      } else {
        await recordMomentumSignal({
          userId: req.user!.userId,
          organizationId: orgId,
          signalType: MomentumSignalTypes.TASK_CREATED,
          sourceType: 'task',
          sourceId: task.id,
          metadata: { approvalType },
        });

        if (typeof description === 'string' && description.trim().length >= 40) {
          await recordMomentumSignal({
            userId: req.user!.userId,
            organizationId: orgId,
            signalType: MomentumSignalTypes.CLEAR_CREATION,
            sourceType: 'task',
            sourceId: task.id,
          });
        }
      }
    }

    // If specific approval type, create manual approvers
    if (approvalType === 'specific' && manualApprovers && Array.isArray(manualApprovers)) {
      for (const approver of manualApprovers) {
        await prisma.taskApprover.create({
          data: {
            taskId: task.id,
            levelOrder: approver.levelOrder,
            approverUserId: approver.approverUserId,
            status: 'pending',
          },
        });
      }
    }

    // Create notification if task is assigned
    if (task.assigneeId) {
      try {
        const io = req.app.get('io');
        await notifyTaskAssigned(
          task.assigneeId,
          task.id,
          task.title,
          req.user!.userId,
          io
        );
      } catch (error) {
        // Log error but don't fail task creation
        console.error('Failed to create assignment notification:', error);
      }
    }

    res.status(201).json(task);
  } catch (error: any) {
    console.error('Create task error:', error);
    res.status(500).json({ error: 'Failed to create task' });
  }
};

export const getTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { page, pageSize } = req.query;

    // Parse pagination params
    const pageNum = parseInt(page as string, 10) || 1;
    const pageSizeNum = Math.min(parseInt(pageSize as string, 10) || 50, 100); // Default 50, max 100
    const skip = (pageNum - 1) * pageSizeNum;

    const whereWithValidCreator = await buildTaskListWhere(req);

    // Get total count for pagination
    const totalCount = await prisma.task.count({
      where: whereWithValidCreator,
    });

    // Fetch tasks with pagination - use select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const tasks = await prisma.task.findMany({
      where: whereWithValidCreator,
      skip,
      take: pageSizeNum,
      select: {
        id: true,
        title: true,
        description: true,
        creatorId: true,
        assigneeId: true,
        assigneeType: true,
        departmentId: true,
        projectId: true,
        folderId: true,
        amount: true,
        approvalType: true,
        approvalTemplateId: true,
        status: true,
        statusId: true,
        priority: true,
        flagId: true,
        requiresResubmission: true,
        rejectionReason: true,
        subtasksReviewed: true,
        // subtasksReviewedAt: excluded - will fetch via raw MongoDB
        subtasksReviewedBy: true,
        startDate: true,
        dueDate: true,
        recurrenceType: true,
        recurrenceRule: true,
        nextRecurrenceDate: true,
        parentTaskId: true,
        recurrenceActive: true,
        reminderType: true,
        reminderFrequency: true,
        reminderRule: true,
        reminderStartDate: true,
        reminderEndDate: true,
        nextReminderDate: true,
        lastReminderSentAt: true,
        reminderAcknowledgedAt: true,
        reminderCount: true,
        sourceDocumentId: true,
        sourceAgendaItemId: true,
        duplicatedFromTaskId: true,
        createdAt: true,
        updatedAt: true,
        creator: { select: { id: true, name: true, email: true } },
        assignee: { 
          select: { 
            id: true, 
            name: true, 
            email: true,
            department: { select: { id: true, name: true } }
          } 
        },
        department: true,
        flag: { select: { id: true, name: true, color: true } },
        project: { select: { id: true, name: true, color: true } },
        folder: { select: { id: true, name: true, color: true } },
        approvers: {
          select: {
            id: true,
            levelOrder: true,
            status: true,
            approver: { select: { id: true, name: true, email: true } },
          },
        },
        subtasks: {
          select: {
            id: true,
            title: true,
            description: true,
            status: true,
            startDate: true,
            dueDate: true,
            completedAt: true,
            priority: true,
            estimatedHours: true,
            orderIndex: true,
            updatedAt: true,
            createdAt: true,
            assignee: {
              select: { 
                id: true, 
                name: true, 
                email: true,
                departmentId: true,
                department: { select: { id: true, name: true } }
              }
            },
            createdBy: {
              select: { id: true, name: true, email: true }
            },
            comments: {
              select: {
                id: true,
                content: true,
                createdAt: true,
                user: { select: { id: true, name: true, email: true } }
              },
              orderBy: { createdAt: 'desc' },
              take: 1
            },
            _count: {
              select: { comments: true }
            }
          },
          orderBy: { orderIndex: 'asc' }
        },
        _count: {
          select: {
            approvers: true,
            comments: true,
            childTasks: true,
            subtasks: true,
          },
        },
      },
      orderBy: { createdAt: getTaskListOrder(req.user?.userId) === 'oldest' ? 'asc' : 'desc' },
    });

    // Fetch subtasksReviewedAt via raw MongoDB (may be ISODate, string, or Extended JSON)
    const allTaskIds = tasks.map(t => t.id);
    let subtasksReviewedAtMap = new Map<string, string | null>();
    if (allTaskIds.length > 0) {
      try {
        const reviewData: any = await prisma.$runCommandRaw({
          find: 'tasks',
          filter: { _id: { $in: allTaskIds } },
          projection: { _id: 1, subtasksReviewedAt: 1 }
        });
        (reviewData.cursor?.firstBatch || []).forEach((r: any) => {
          let parsed: string | null = null;
          if (r.subtasksReviewedAt) {
            try {
              const val = r.subtasksReviewedAt;
              if (typeof val === 'string') {
                parsed = new Date(val).toISOString();
              } else if (val.$date) {
                parsed = typeof val.$date === 'string'
                  ? new Date(val.$date).toISOString()
                  : new Date(parseInt(val.$date.$numberLong)).toISOString();
              } else if (val instanceof Date) {
                parsed = val.toISOString();
              }
            } catch (e) {
              console.warn(`[getTasks] Failed to parse subtasksReviewedAt for task ${r._id}:`, e);
            }
          }
          subtasksReviewedAtMap.set(r._id, parsed);
        });
      } catch (mongoError: any) {
        console.error(`[getTasks] MongoDB subtasksReviewedAt query failed:`, mongoError);
        // Continue without subtasksReviewedAt if query fails
      }
    }

    // Merge subtasksReviewedAt into tasks
    const filteredTasks = tasks.map((task: any) => {
      const subtasksReviewedAt = subtasksReviewedAtMap.get(task.id) || null;
      return {
        ...task,
        subtasksReviewedAt: subtasksReviewedAt,
      };
    });

    // Fetch ONLY the latest comment per task (DATA_ACCESS_STANDARDS §6 — never
    // "fetch all to pick one"). `distinct: ['taskId']` + `orderBy desc` returns
    // the single newest comment for each task instead of every comment on the page.
    const taskIds = filteredTasks.map(t => t.id);
    const latestComments = taskIds.length > 0 ? await prisma.comment.findMany({
      where: {
        taskId: { in: taskIds },
      },
      distinct: ['taskId'],
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    }) : [];

    // Each row is already the latest comment for its task.
    const latestCommentsMap = new Map<string, typeof latestComments[0]>();
    latestComments.forEach(comment => {
      latestCommentsMap.set(comment.taskId, comment);
    });

    // OPTIMIZATION: Batch fetch all pending approvers and count in JavaScript
    // (MongoDB/Prisma groupBy may not work, so we fetch all and count)
    const allPendingApprovers = taskIds.length > 0 ? await prisma.taskApprover.findMany({
      where: {
        taskId: { in: taskIds },
        status: 'pending',
      },
      select: {
        taskId: true,
      },
    }) : [];

    // Create a map for quick lookup - count pending approvers per task
    const pendingApproversMap = new Map<string, number>();
    allPendingApprovers.forEach(approver => {
      const currentCount = pendingApproversMap.get(approver.taskId) || 0;
      pendingApproversMap.set(approver.taskId, currentCount + 1);
    });

    // Map tasks with pre-fetched data (no more N+1 queries!)
    const tasksWithCounts = filteredTasks.map((task) => {
      const latestComment = latestCommentsMap.get(task.id);
      const pendingApproversCount = pendingApproversMap.get(task.id) || 0;
      
      return {
        ...task,
        // Include flag name for frontend (frontend expects flag as string name, not object)
        flag: task.flag?.name || null, // Convert flag object to flag name string
        // Ensure dates are properly serialized as date-only strings (YYYY-MM-DD)
        createdAt: task.createdAt ? new Date(task.createdAt).toISOString() : null,
        updatedAt: task.updatedAt ? new Date(task.updatedAt).toISOString() : null,
        startDate: task.startDate ? (() => {
          const d = new Date(task.startDate);
          const year = d.getFullYear();
          const month = String(d.getMonth() + 1).padStart(2, '0');
          const day = String(d.getDate()).padStart(2, '0');
          return `${year}-${month}-${day}`;
        })() : null,
        dueDate: task.dueDate ? (() => {
          const d = new Date(task.dueDate);
          const year = d.getFullYear();
          const month = String(d.getMonth() + 1).padStart(2, '0');
          const day = String(d.getDate()).padStart(2, '0');
          return `${year}-${month}-${day}`;
        })() : null,
        latestComment: latestComment ? {
          id: latestComment.id,
          content: latestComment.content,
          createdAt: latestComment.createdAt ? new Date(latestComment.createdAt).toISOString() : null,
          user: latestComment.user,
        } : null,
        _count: {
          ...task._count,
          pendingApprovers: pendingApproversCount,
        },
      };
    });

    // Total count is already calculated correctly above (before pagination for parent recurring filter)

    // Return paginated response
    res.json({
      tasks: tasksWithCounts,
      pagination: {
        page: pageNum,
        pageSize: pageSizeNum,
        total: totalCount,
        totalPages: Math.ceil(totalCount / pageSizeNum),
      },
    });
  } catch (error: any) {
    console.error('Get tasks error:', error);
    console.error('Error details:', error.message, error.stack);
    res.status(500).json({ error: 'Failed to fetch tasks', details: error.message });
  }
};

export const getTaskById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Progressive loading (DATA_ACCESS_STANDARDS §9): `?view=overview` returns the
    // P0 task header + bounded relations only, omitting the unbounded comments /
    // attachments / checklistItems arrays. The detail screen loads those lazily via
    // their dedicated endpoints (/timeline, /attachments, /checklist), so shipping
    // them here is pure over-fetch. Default (no flag) keeps the full payload for
    // legacy consumers (TaskDetail, TaskEdit, subtask pages).
    const overviewOnly = req.query.view === 'overview';

    // These three are the only unbounded includes; everything else is bounded.
    const heavyIncludes = overviewOnly
      ? {}
      : {
          comments: {
            include: {
              user: { select: { id: true, name: true, email: true } },
            },
            orderBy: { createdAt: 'desc' as const },
          },
          attachments: {
            include: {
              user: { select: { id: true, name: true, email: true } },
            },
            orderBy: { createdAt: 'desc' as const },
          },
          checklistItems: {
            include: {
              user: { select: { id: true, name: true, email: true } },
            },
            orderBy: { createdAt: 'asc' as const },
          },
        };

    // Fetch task with select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const task = await prisma.task.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        description: true,
        creatorId: true,
        assigneeId: true,
        assigneeType: true,
        departmentId: true,
        projectId: true,
        folderId: true,
        amount: true,
        approvalType: true,
        approvalTemplateId: true,
        status: true,
        statusId: true,
        priority: true,
        flagId: true,
        requiresResubmission: true,
        rejectionReason: true,
        subtasksReviewed: true,
        // subtasksReviewedAt: excluded - will fetch via raw MongoDB
        subtasksReviewedBy: true,
        startDate: true,
        dueDate: true,
        recurrenceType: true,
        recurrenceRule: true,
        nextRecurrenceDate: true,
        parentTaskId: true,
        recurrenceActive: true,
        reminderType: true,
        reminderFrequency: true,
        reminderRule: true,
        reminderStartDate: true,
        reminderEndDate: true,
        nextReminderDate: true,
        lastReminderSentAt: true,
        reminderAcknowledgedAt: true,
        reminderCount: true,
        sourceDocumentId: true,
        sourceAgendaItemId: true,
        duplicatedFromTaskId: true,
        createdAt: true,
        updatedAt: true,
        creator: { select: { id: true, name: true, email: true, organizationId: true } },
        assignee: { select: { id: true, name: true, email: true, organizationId: true } },
        department: { select: { id: true, name: true, organizationId: true } },
        project: { select: { id: true, name: true, color: true, organizationId: true } },
        folder: { select: { id: true, name: true, color: true } },
        approvalTemplate: { include: { stages: { orderBy: { levelOrder: 'asc' } } } },
        nodes: {
          include: {
            fromUser: { select: { id: true, name: true, email: true } },
            toUser: { select: { id: true, name: true, email: true } },
          },
          orderBy: { forwardedAt: 'asc' },
        },
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
        // Cheap aggregate so the detail screen can show a subtask badge without
        // loading the (potentially large) subtask tree up front.
        _count: { select: { subtasks: true } },
        ...heavyIncludes,
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check role-based access
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    // NOTE: Type assertion needed due to Prisma 6.19.2 bug not generating subtasksReviewed fields
    const taskWithIncludes = task as any;

    // Verify organization access - check if task belongs to user's organization
    const taskOrgId = taskWithIncludes.creator?.organizationId || 
                      taskWithIncludes.assignee?.organizationId || 
                      taskWithIncludes.department?.organizationId || 
                      taskWithIncludes.project?.organizationId;
    
    const hasAccess = await verifyOrganizationAccess(req, taskOrgId || null);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Task belongs to a different organization' });
      return;
    }

    // Fetch subtasksReviewedAt via raw MongoDB (may be ISODate, string, or Extended JSON)
    let subtasksReviewedAt: string | null = null;
    try {
      const reviewData: any = await prisma.$runCommandRaw({
        find: 'tasks',
        filter: { _id: id },
        projection: { _id: 1, subtasksReviewedAt: 1 }
      });
      const reviewResult = reviewData.cursor?.firstBatch?.[0];
      if (reviewResult?.subtasksReviewedAt) {
        try {
          const val = reviewResult.subtasksReviewedAt;
          if (typeof val === 'string') {
            subtasksReviewedAt = new Date(val).toISOString();
          } else if (val.$date) {
            // MongoDB Extended JSON: { $date: "..." } or { $date: { $numberLong: "..." } }
            subtasksReviewedAt = typeof val.$date === 'string'
              ? new Date(val.$date).toISOString()
              : new Date(parseInt(val.$date.$numberLong)).toISOString();
          } else if (val instanceof Date) {
            subtasksReviewedAt = val.toISOString();
          }
        } catch (e) {
          console.warn(`[getTaskById] Failed to parse subtasksReviewedAt for task ${id}:`, e);
        }
      }
    } catch (mongoError: any) {
      console.error(`[getTaskById] MongoDB subtasksReviewedAt query failed:`, mongoError);
      // Continue without subtasksReviewedAt if query fails
    }

    // Resolve subtasksReviewedByUser via raw MongoDB (workaround for Prisma 6.19.2 bug)
    let subtasksReviewedByUser = null;
    if (taskWithIncludes.subtasksReviewedBy) {
      try {
        const reviewerResult: any = await prisma.$runCommandRaw({
          find: 'users',
          filter: { _id: taskWithIncludes.subtasksReviewedBy },
          projection: { _id: 1, name: 1, email: 1 }
        });
        const reviewer = reviewerResult.cursor?.firstBatch?.[0];
        if (reviewer) {
          subtasksReviewedByUser = { id: reviewer._id, name: reviewer.name, email: reviewer.email };
        }
      } catch (userErr) {
        console.error('Failed to resolve subtasksReviewedByUser:', userErr);
      }
    }

    // Ensure dates are properly serialized
    const serializedTask = {
      ...taskWithIncludes,
      subtasksReviewedByUser,
      createdAt: taskWithIncludes.createdAt ? new Date(taskWithIncludes.createdAt).toISOString() : null,
      updatedAt: taskWithIncludes.updatedAt ? new Date(taskWithIncludes.updatedAt).toISOString() : null,
      // Serialize nested dates
      nodes: taskWithIncludes.nodes?.map((node: any) => ({
        ...node,
        forwardedAt: node.forwardedAt ? new Date(node.forwardedAt).toISOString() : null,
      })),
      approvers: taskWithIncludes.approvers?.map((approver: any) => ({
        ...approver,
        actionAt: approver.actionAt ? new Date(approver.actionAt).toISOString() : null,
      })),
      comments: taskWithIncludes.comments?.map((comment: any) => ({
        ...comment,
        createdAt: comment.createdAt ? new Date(comment.createdAt).toISOString() : null,
      })),
      attachments: taskWithIncludes.attachments?.map((attachment: any) => ({
        ...attachment,
        createdAt: attachment.createdAt ? new Date(attachment.createdAt).toISOString() : null,
      })),
      // Serialize checklistItems dates
      checklistItems: taskWithIncludes.checklistItems?.map((item: any) => ({
        ...item,
        createdAt: item.createdAt ? new Date(item.createdAt).toISOString() : null,
        updatedAt: item.updatedAt ? new Date(item.updatedAt).toISOString() : null,
        completedAt: item.completedAt ? new Date(item.completedAt).toISOString() : null,
      })),
      // Serialize subtask review dates (fetched via raw MongoDB)
      subtasksReviewedAt: subtasksReviewedAt || null,
    };

    res.json(serializedTask);
  } catch (error: any) {
    console.error('Get task error:', error);
    res.status(500).json({ error: 'Failed to fetch task' });
  }
};

// Get task timeline (activities)
export const getTaskTimeline = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Use select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const task = await prisma.task.findUnique({
      where: { id },
      select: {
        id: true,
        creatorId: true,
        assigneeId: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        // Exclude subtasksReviewedAt - not needed for timeline
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        nodes: {
          include: {
            fromUser: { select: { id: true, name: true, email: true } },
            toUser: { select: { id: true, name: true, email: true } },
          },
          orderBy: { forwardedAt: 'asc' },
        },
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
        comments: {
          include: {
            user: { select: { id: true, name: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        attachments: {
          include: {
            user: { select: { id: true, name: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
        activities: {
          include: {
            user: { select: { id: true, name: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check role-based access
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    // Build timeline from task data
    const timeline: any[] = [];

    // Task created
    timeline.push({
      id: `created-${task.id}`,
      action: 'created',
      user: task.creator,
      timestamp: task.createdAt,
      type: 'activity',
      description: `${task.creator.name} created this task`,
    });

    // Task assigned
    if (task.assignee) {
      timeline.push({
        id: `assigned-${task.id}`,
        action: 'assigned',
        user: task.creator,
        targetUser: task.assignee,
        timestamp: task.createdAt,
        type: 'activity',
        description: `Assigned to ${task.assignee.name}`,
      });
    }

    // Status changes
    if (task.status !== 'open') {
      timeline.push({
        id: `status-${task.id}-${task.status}`,
        action: 'status_changed',
        user: task.assignee || task.creator,
        timestamp: task.updatedAt,
        type: 'activity',
        description: `Status changed to ${task.status}`,
        status: task.status,
      });
    }

    // Forward nodes
    task.nodes.forEach((node) => {
      timeline.push({
        id: `forward-${node.id}`,
        action: 'forwarded',
        user: node.fromUser,
        targetUser: node.toUser,
        timestamp: node.forwardedAt,
        type: 'activity',
        description: `${node.fromUser.name} forwarded to ${node.toUser.name}`,
      });
    });

    // Approval workflow
    if (task.approvers.length > 0) {
      timeline.push({
        id: `approval-workflow-${task.id}`,
        action: 'approval_workflow_created',
        user: task.creator,
        timestamp: task.createdAt,
        type: 'activity',
        description: `Approval workflow created with ${task.approvers.length} approver(s)`,
      });

      // Approval actions
      task.approvers.forEach((approver) => {
        if (approver.status === 'approved' && approver.actionAt) {
          timeline.push({
            id: `approved-${approver.id}`,
            action: 'approved',
            user: approver.approver,
            timestamp: approver.actionAt,
            type: 'activity',
            description: `${approver.approver.name} approved at level ${approver.levelOrder}`,
            levelOrder: approver.levelOrder,
          });
        } else if (approver.status === 'rejected' && approver.actionAt) {
          timeline.push({
            id: `rejected-${approver.id}`,
            action: 'rejected',
            user: approver.approver,
            timestamp: approver.actionAt,
            type: 'activity',
            description: `${approver.approver.name} rejected at level ${approver.levelOrder}`,
            levelOrder: approver.levelOrder,
          });
        }
      });
    }

    // Comments
    task.comments.forEach((comment) => {
      timeline.push({
        id: `comment-${comment.id}`,
        commentId: comment.id,
        editedAt: (comment as any).editedAt ?? null,
        action: 'commented',
        user: comment.user,
        timestamp: comment.createdAt,
        type: 'comment',
        content: comment.content,
        description: `${comment.user.name} commented`,
      });
    });

    // Attachments
    task.attachments.forEach((attachment) => {
      timeline.push({
        id: `attachment-${attachment.id}`,
        action: 'attachment_added',
        user: attachment.user,
        timestamp: attachment.createdAt,
        type: 'activity',
        description: `${attachment.user.name} added attachment: ${attachment.filename}`,
        filename: attachment.filename,
      });
    });

    // Task Activities (field changes)
    task.activities.forEach((activity: {
      id: string;
      action: string;
      fieldName: string | null;
      oldValue: string | null;
      newValue: string | null;
      description: string;
      createdAt: Date;
      user: { id: string; name: string; email: string };
    }) => {
      timeline.push({
        id: `activity-${activity.id}`,
        action: activity.action,
        user: activity.user,
        timestamp: activity.createdAt,
        type: 'activity',
        description: activity.description,
        fieldName: activity.fieldName,
        oldValue: activity.oldValue,
        newValue: activity.newValue,
      });
    });

    // Deduplicate timeline items by id to prevent duplicates
    const uniqueTimelineMap = new Map<string, any>();
    timeline.forEach((item) => {
      // Use id as key, or create a composite key if id might be missing
      const key = item.id || `${item.action}-${item.timestamp}-${item.user?.id}`;
      if (!uniqueTimelineMap.has(key)) {
        uniqueTimelineMap.set(key, item);
      }
    });

    const uniqueTimeline = Array.from(uniqueTimelineMap.values());

    // Sort by timestamp and ensure dates are properly serialized
    uniqueTimeline.sort((a, b) => {
      const dateA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
      const dateB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
      if (isNaN(dateA) || isNaN(dateB)) return 0;
      return dateB - dateA; // Most recent first
    });

    // Serialize all dates to ISO strings
    const serializedTimeline = uniqueTimeline.map((item) => ({
      ...item,
      timestamp: item.timestamp ? new Date(item.timestamp).toISOString() : null,
    }));

    res.json(serializedTimeline);
  } catch (error: any) {
    console.error('Get timeline error:', error);
    res.status(500).json({ error: 'Failed to fetch timeline' });
  }
};

// Get task approvers
export const getTaskApprovers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Check role-based access
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    const approvers = await prisma.taskApprover.findMany({
      where: { taskId: id },
      include: {
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { levelOrder: 'asc' },
    });

    res.json(approvers);
  } catch (error: any) {
    console.error('Get approvers error:', error);
    res.status(500).json({ error: 'Failed to fetch approvers' });
  }
};

// Add or override approvers for a task (Admin only)
export const addOrOverrideApprovers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { approvers, overrideExisting } = req.body;

    // Only admins can do this
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only admins can add or override approvers' });
      return;
    }

    if (!Array.isArray(approvers) || approvers.length === 0) {
      res.status(400).json({ error: 'Approvers array is required' });
      return;
    }

    // Use select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const task = await prisma.task.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        // Exclude subtasksReviewedAt - not needed for setting approvers
        approvers: true,
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // If overrideExisting is true, delete existing approvers
    if (overrideExisting && task.approvers.length > 0) {
      await prisma.taskApprover.deleteMany({
        where: { taskId: id },
      });
    }

    // Create new approvers
    const createdApprovers = [];
    for (const approver of approvers) {
      const { approverUserId, levelOrder } = approver;
      
      if (!approverUserId || !levelOrder) {
        continue; // Skip invalid entries
      }

      // Check if approver already exists at this level
      const existing = await prisma.taskApprover.findFirst({
        where: {
          taskId: id,
          levelOrder: levelOrder,
        },
      });

      if (existing) {
        // Update existing approver
        const updated = await prisma.taskApprover.update({
          where: { id: existing.id },
          data: {
            approverUserId,
            status: 'pending', // Reset to pending
            actionAt: null,
          },
        });
        createdApprovers.push(updated);
      } else {
        // Create new approver
        const newApprover = await prisma.taskApprover.create({
          data: {
            taskId: id,
            approverUserId,
            levelOrder,
            status: 'pending',
          },
        });
        createdApprovers.push(newApprover);
      }
    }

    // Update task status if it was completed/rejected and now has approvers
    if (task.status === 'completed' || task.status === 'rejected' || task.status === 'open') {
      await prisma.task.update({
        where: { id },
        data: { status: 'pending_approval' },
      });
    }

    // Create activity log
    const admin = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { name: true },
    });

    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'approvers_modified',
        fieldName: 'approvers',
        oldValue: JSON.stringify(task.approvers),
        newValue: JSON.stringify(createdApprovers),
        description: `Admin ${admin?.name || 'Unknown'} ${overrideExisting ? 'overrode' : 'added'} approvers for this task`,
      },
    });

    // Fetch updated approvers with user details
    const updatedApprovers = await prisma.taskApprover.findMany({
      where: { taskId: id },
      include: {
        approver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { levelOrder: 'asc' },
    });

    res.json({
      message: overrideExisting ? 'Approvers overridden successfully' : 'Approvers added successfully',
      approvers: updatedApprovers,
    });
  } catch (error: any) {
    console.error('Add/override approvers error:', error);
    res.status(500).json({ error: 'Failed to add/override approvers', details: error.message });
  }
};

// Admin override approval (approve on behalf of approver)
export const adminOverrideApproval = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { approverId, action } = req.body; // action: 'approve' | 'reject'

    // Only admins can do this
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only admins can override approvals' });
      return;
    }

    if (!approverId || !['approve', 'reject'].includes(action)) {
      res.status(400).json({ error: 'approverId and action (approve/reject) are required' });
      return;
    }

    const approver = await prisma.taskApprover.findUnique({
      where: { id: approverId },
      include: {
        task: true,
        approver: { select: { id: true, name: true, email: true } },
      },
    });

    if (!approver || approver.taskId !== id) {
      res.status(404).json({ error: 'Approver not found for this task' });
      return;
    }

    // Update approver status
    await prisma.taskApprover.update({
      where: { id: approverId },
      data: {
        status: action === 'approve' ? 'approved' : 'rejected',
        actionAt: new Date(),
      },
    });

    // If approved, check if all approvers are approved
    if (action === 'approve') {
      const allApprovers = await prisma.taskApprover.findMany({
        where: { taskId: id },
      });

      const allApproved = allApprovers.every(a => a.status === 'approved');
      
      if (allApproved) {
        await prisma.task.update({
          where: { id },
          data: { status: 'completed' },
        });
        // Same completion choke point as approvalEngine (admin override path).
        setImmediate(() => {
          void onMomentumTaskCompleted({
            taskId: id,
            actingApproverUserId: req.user!.userId,
            taskApproverId: approverId,
          });
        });
      }
    } else {
      // If rejected, update task status
      await prisma.task.update({
        where: { id },
        data: { status: 'rejected' },
      });
    }

    // Create activity log
    const admin = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { name: true },
    });

    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'admin_override',
        fieldName: 'approval',
        oldValue: approver.status,
        newValue: action === 'approve' ? 'approved' : 'rejected',
        description: `Admin ${admin?.name || 'Unknown'} ${action === 'approve' ? 'approved' : 'rejected'} on behalf of ${approver.approver.name}`,
      },
    });

    res.json({
      message: `Approval ${action === 'approve' ? 'approved' : 'rejected'} successfully by admin`,
    });
  } catch (error: any) {
    console.error('Admin override approval error:', error);
    res.status(500).json({ error: 'Failed to override approval', details: error.message });
  }
};

// Get task attachments
export const getTaskAttachments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Check role-based access
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    const attachments = await prisma.attachment.findMany({
      where: { taskId: id },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(attachments);
  } catch (error: any) {
    console.error('Get attachments error:', error);
    res.status(500).json({ error: 'Failed to fetch attachments' });
  }
};

// Serve attachment file (view or download)
export const serveTaskAttachmentFile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, taskId, attachmentId } = req.params;
    const actualTaskId = taskId || id;
    const disposition = req.query.disposition === 'attachment' ? 'attachment' : 'inline';

    const accessCheck = await checkTaskAccess(req, actualTaskId);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ error: accessCheck.reason || 'Access denied' });
      return;
    }

    const attachment = await prisma.attachment.findUnique({
      where: { id: attachmentId },
    });

    if (!attachment || attachment.taskId !== actualTaskId) {
      res.status(404).json({ error: 'Attachment not found' });
      return;
    }

    const { filepath, filename } = attachment;
    const mimeType = attachment.mimeType || getMimeTypeForFilename(filename);

    if (isCloudinaryUrl(filepath)) {
      res.redirect(getCloudinaryDeliveryUrl(filepath, filename, disposition));
      return;
    }

    const fullPath = findLocalUploadFile(filepath);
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
      `${disposition}; filename="${filename.replace(/"/g, '')}"`
    );
    res.sendFile(path.resolve(fullPath));
  } catch (error: any) {
    console.error('Serve attachment error:', error);
    res.status(500).json({ error: 'Failed to serve attachment', details: error.message });
  }
};

// Upload attachment
export const uploadAttachment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, taskId } = req.params;
    const actualTaskId = taskId || id;
    const file = (req as any).file;

    // Debug logging
    if (file) {
      console.log('[Upload] Received file:', {
        originalname: file.originalname,
        filename: file.filename,
        mimetype: file.mimetype,
        size: file.size
      });
    }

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

    const task = await prisma.task.findUnique({
      where: { id: actualTaskId },
      include: {
        creator: { select: { id: true, name: true } },
      },
    });

    if (!task) {
      await fs.unlink(file.path).catch(() => {});
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const uploadDecision = await authorizeTask(
      buildAuthorizedContext(req),
      actualTaskId,
      'attach',
      true,
    );
    if (!uploadDecision.allowed) {
      await fs.unlink(file.path).catch(() => {});
      res.status(403).json({ error: uploadDecision.reason });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { id: true, name: true, email: true },
    });

    // Check if Cloudinary is configured (support both CLOUDINARY_URL and separate variables)
    const hasCloudinaryUrl = !!process.env.CLOUDINARY_URL;
    const hasSeparateVars = !!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
    
    if (!hasCloudinaryUrl && !hasSeparateVars) {
      await fs.unlink(file.path).catch(() => {});
      res.status(500).json({ error: 'Cloudinary is not configured. Please set either CLOUDINARY_URL or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in .env' });
      return;
    }

    // If this filename already exists on the task, prefix with date_time
    // e.g. report.xlsx → 20261212_171522_report.xlsx
    const existing = await prisma.attachment.findMany({
      where: { taskId: actualTaskId },
      select: { filename: true },
    });
    const displayName = uniquifyAttachmentFilename(
      file.originalname,
      existing.map((a) => a.filename),
    );

    // Prefer disk upload (multer already wrote the file) — more reliable for
    // Excel ~900KB–2MB than streaming the whole buffer in one shot.
    let cloudinaryResult;
    try {
      cloudinaryResult = await uploadFileToCloudinary(file.path, displayName);
    } catch (diskErr: any) {
      console.warn('[Upload] Disk Cloudinary upload failed, retrying via buffer:', diskErr?.message);
      try {
        const fileBuffer = await fs.readFile(file.path);
        cloudinaryResult = await uploadBufferToCloudinary(
          fileBuffer,
          displayName,
          file.mimetype,
        );
      } catch (cloudinaryError: any) {
        await fs.unlink(file.path).catch(() => {});
        console.error('Cloudinary upload error:', cloudinaryError);
        res.status(500).json({
          error: `Failed to upload “${displayName}” (${(file.size / 1024).toFixed(0)} KB). Please try again.`,
          details: cloudinaryError.message,
        });
        return;
      }
    }

    // Delete local file after upload
    await fs.unlink(file.path).catch(() => {});

    // Store Cloudinary URL in database
    const attachment = await prisma.attachment.create({
      data: {
        taskId: actualTaskId,
        userId: req.user!.userId,
        filename: displayName,
        filepath: cloudinaryResult.secure_url, // Store Cloudinary URL
        fileSize: file.size,
        mimeType: file.mimetype,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: actualTaskId,
        userId: req.user!.userId,
        action: 'attachment_added',
        fieldName: null,
        oldValue: null,
        newValue: displayName,
        description: `${user?.name || 'Someone'} uploaded ${displayName}`,
      },
    });

    res.status(201).json(attachment);
  } catch (error: any) {
    console.error('Upload attachment error:', error);
    // Clean up local file on error
    if ((req as any).file?.path) {
      await fs.unlink((req as any).file.path).catch(() => {});
    }
    res.status(500).json({ error: 'Failed to upload attachment', details: error.message });
  }
};

// Delete attachment
export const deleteAttachment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, taskId, attachmentId } = req.params;
    const actualTaskId = taskId || id;

    const attachment = await prisma.attachment.findUnique({
      where: { id: attachmentId },
    });

    if (!attachment || attachment.taskId !== actualTaskId) {
      res.status(404).json({ error: 'Attachment not found' });
      return;
    }

    // Check permissions - only creator, assignee, or admin can delete
    const task = await prisma.task.findUnique({
      where: { id: actualTaskId },
      select: { creatorId: true, assigneeId: true },
    });

    const isCreator = task?.creatorId === req.user!.userId;
    const isAssignee = task?.assigneeId === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const isAttachmentOwner = attachment.userId === req.user!.userId;

    if (!isCreator && !isAssignee && !isAdmin && !isAttachmentOwner) {
      res.status(403).json({ error: 'You do not have permission to delete this attachment' });
      return;
    }

    await prisma.attachment.delete({
      where: { id: attachmentId },
    });

    if (attachment.filepath) {
      if (isCloudinaryUrl(attachment.filepath)) {
        const publicId = extractPublicIdFromUrl(attachment.filepath);
        if (publicId) {
          await deleteFileFromCloudinary(publicId).catch((err) => {
            console.warn(`Failed to delete Cloudinary file: ${publicId}`, err);
          });
        }
      } else {
        const absolutePath = path.join(__dirname, '../..', attachment.filepath);
        await fs.unlink(absolutePath).catch(() => {
          console.warn(`Failed to delete file: ${absolutePath}`);
        });
      }
    }

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: actualTaskId,
        userId: req.user!.userId,
        action: 'attachment_removed',
        fieldName: null,
        oldValue: attachment.filename,
        newValue: null,
        description: `Attachment ${attachment.filename} was removed`,
      },
    });

    res.json({ success: true, message: 'Attachment deleted successfully' });
  } catch (error: any) {
    console.error('Delete attachment error:', error);
    res.status(500).json({ error: 'Failed to delete attachment', details: error.message });
  }
};

export const forwardTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { toUserId, instruction } = req.body; // Add instruction parameter

    if (!toUserId) {
      res.status(400).json({ error: 'toUserId is required' });
      return;
    }

    // Verify target user exists
    const targetUser = await prisma.user.findUnique({
      where: { id: toUserId },
      select: { id: true, name: true, email: true, active: true },
    });

    if (!targetUser) {
      res.status(400).json({ error: 'Target user not found' });
      return;
    }

    if (!targetUser.active) {
      res.status(400).json({ error: 'Target user is inactive' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check if user is current assignee, creator, or admin
    const isAssignee = task.assigneeId === req.user!.userId;
    const isCreator = task.creatorId === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const isApprover = await prisma.taskApprover.findFirst({
      where: {
        taskId: id,
        approverUserId: req.user!.userId,
        status: 'pending',
      },
    });

    if (!isAssignee && !isCreator && !isAdmin && !isApprover) {
      res.status(403).json({ error: 'Only assignee, creator, admin, or current approver can forward task' });
      return;
    }

    // Get old assignee name for activity log
    const oldAssigneeName = task.assignee?.name || 'Unassigned';

    // Create forward node
    const node = await prisma.taskNode.create({
      data: {
        taskId: id,
        fromUserId: req.user!.userId,
        toUserId,
      },
      include: {
        fromUser: { select: { id: true, name: true, email: true } },
        toUser: { select: { id: true, name: true, email: true } },
      },
    });

    // Update task assignee
    const updatedTask = await prisma.task.update({
      where: { id },
      data: {
        assigneeId: toUserId,
        // Reset to 'open' so the new assignee sees "Start Task"
        status: (task.status === 'open' || task.status === 'in_progress') ? 'open' : task.status,
      },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    // Create activity log entry for forwarding
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'forwarded',
        fieldName: 'assignee',
        oldValue: oldAssigneeName,
        newValue: targetUser.name,
        description: `Task forwarded from ${oldAssigneeName} to ${targetUser.name}`,
      },
    });

    // v2: forwarding is weight 0 — do not award. Legacy path keeps historical behaviour.
    {
      const orgId = req.user?.organizationId ?? null;
      if (!(orgId && (await isMomentumV2Active(orgId)))) {
        await recordMomentumSignal({
          userId: req.user!.userId,
          organizationId: orgId,
          signalType: MomentumSignalTypes.TASK_FORWARDED,
          sourceType: 'task',
          sourceId: id,
        });
      }
    }

    // Create comment with instruction if provided
    if (instruction && instruction.trim()) {
      try {
        await prisma.comment.create({
          data: {
            taskId: id,
            userId: req.user!.userId,
            content: `**Forwarding instructions:** ${instruction.trim()}`,
          },
        });
      } catch (error) {
        console.error('Failed to create forwarding instruction comment:', error);
        // Don't fail the forward operation if comment creation fails
      }
    }

    // Send notification to new assignee
    try {
      const io = req.app.get('io');
      // Fetch user name from database for notification
      const fromUser = await prisma.user.findUnique({
        where: { id: req.user!.userId },
        select: { name: true, email: true },
      });
      await notifyTaskForwarded(
        toUserId,
        id,
        updatedTask.title,
        fromUser?.name || fromUser?.email || 'Someone',
        io
      );
    } catch (error) {
      console.error('Failed to send forward notification:', error);
    }

    res.json(node);
  } catch (error: any) {
    console.error('Forward task error:', error);
    console.error('Error details:', error.message, error.stack);
    res.status(500).json({ 
      error: 'Failed to forward task', 
      details: process.env.NODE_ENV === 'development' ? error.message : undefined 
    });
  }
};

export const completeTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Use select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const task = await prisma.task.findUnique({
      where: { id },
      select: {
        id: true,
        assigneeId: true,
        status: true,
        approvalType: true,
        // Exclude subtasksReviewedAt - not needed for completion check
        subtasks: {
          select: { 
            id: true, 
            status: true, 
            title: true 
          }
        }
      }
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check if user is assignee
    if (task.assigneeId !== req.user!.userId) {
      res.status(403).json({ error: 'Only assignee can complete task' });
      return;
    }

    // ✅ Check if task was started before allowing completion
    if (task.status === 'open') {
      res.status(400).json({
        error: 'Cannot complete task. Task must be started first.',
        message: 'Please start the task (change status to "In Progress") before completing it.',
        currentStatus: task.status,
        requiredStatus: 'in_progress'
      });
      return;
    }

    // ✅ Enhanced validation: Check for blocked and incomplete subtasks
    if (task.subtasks && task.subtasks.length > 0) {
      // Import helper functions
      const { updateSubtaskBlockedStatus, canSubtaskStart, detectAllCycles } = await import('../utils/subtaskHelpers');
      
      // 1. Refresh all blocked statuses first to ensure they're current
      await Promise.all(
        task.subtasks.map(s => updateSubtaskBlockedStatus(s.id))
      );
      
      // 2. Re-fetch subtasks with updated statuses
      const updatedSubtasks = await prisma.subtask.findMany({
        where: { parentTaskId: id },
        select: { 
          id: true, 
          status: true, 
          title: true 
        }
      });
      
      // 3. Check for circular dependencies (deadlocks)
      const { hasCycle, cycles, affectedSubtasks } = await detectAllCycles(id);
      if (hasCycle) {
        res.status(400).json({
          error: 'Cannot complete task: Circular dependencies detected (deadlock)',
          deadlock: true,
          cycles: cycles.map(cycle => cycle.join(' → ')),
          affectedSubtasks: affectedSubtasks,
          message: `The following subtasks are in a circular dependency:\n${cycles.map((cycle, i) => 
            `Cycle ${i + 1}: ${cycle.join(' → ')}`
          ).join('\n')}\n\nPlease remove dependencies to break the cycle.`
        });
        return;
      }
      
      // 4. Check for blocked subtasks (most critical)
      const blockedSubtasks = updatedSubtasks.filter(s => s.status === 'blocked');
      if (blockedSubtasks.length > 0) {
        // Get detailed blocking reasons
        const blockedDetails = await Promise.all(
          blockedSubtasks.map(async (s) => {
            const { blockedBy, reason, blockingDetails } = await canSubtaskStart(s.id);
            return {
              id: s.id,
              title: s.title,
              status: s.status,
              blockedBy,
              reason,
              blockingDetails
            };
          })
        );
        
        res.status(400).json({
          error: `Cannot complete task: ${blockedSubtasks.length} subtask(s) are blocked by dependencies`,
          blocked: true,
          blockedSubtasks: blockedDetails,
          message: `The following subtasks are blocked:\n${blockedDetails.map(s => 
            `• ${s.title}: ${s.reason}${s.blockedBy.length > 0 ? `\n  Blocked by: ${s.blockedBy.join(', ')}` : ''}`
          ).join('\n')}\n\nPlease resolve dependencies before completing the task.`
        });
        return;
      }
      
      // 5. Check for incomplete subtasks (not completed and not blocked)
      const incompleteSubtasks = updatedSubtasks.filter(
        s => s.status !== 'completed' && s.status !== 'blocked'
      );
      
      if (incompleteSubtasks.length > 0) {
        res.status(400).json({
          error: `Cannot complete task: ${incompleteSubtasks.length} subtask(s) must be completed first`,
          incompleteSubtasks: incompleteSubtasks.map(s => ({
            id: s.id,
            title: s.title,
            status: s.status
          })),
          message: `The following subtasks are not completed:\n${incompleteSubtasks.map(s => 
            `• ${s.title} (${s.status})`
          ).join('\n')}`
        });
        return;
      }
      
      // 6. Check if all subtasks are individually approved using raw MongoDB
      const allSubtasksCompleted = updatedSubtasks.every(s => s.status === 'completed');
      if (allSubtasksCompleted && task.approvalType && task.approvalType !== 'none') {
        // Use raw MongoDB to get review status (workaround for Prisma bug)
        const result: any = await prisma.$runCommandRaw({
          find: 'subtasks',
          filter: { parentTaskId: id, status: 'completed' },
          projection: { _id: 1, title: 1, reviewStatus: 1, reviewedAt: 1, reviewComments: 1 }
        });
        
        const subtasksWithReview = result.cursor.firstBatch || [];
        
        // Check if all completed subtasks are approved
        const unapprovedSubtasks = subtasksWithReview.filter((s: any) => s.reviewStatus !== 'approved');
        const pendingReviewSubtasks = subtasksWithReview.filter((s: any) => s.reviewStatus === 'pending_review');
        const revisionNeededSubtasks = subtasksWithReview.filter((s: any) => s.reviewStatus === 'revision_needed');
        
        if (unapprovedSubtasks.length > 0) {
          res.status(400).json({
            error: 'Cannot submit for approval: All subtasks must be individually approved',
            message: pendingReviewSubtasks.length > 0 
              ? `${pendingReviewSubtasks.length} subtask(s) are pending your review. Please approve or request changes on each subtask.`
              : revisionNeededSubtasks.length > 0
              ? `${revisionNeededSubtasks.length} subtask(s) need revision. Wait for assignees to resubmit.`
              : `${unapprovedSubtasks.length} subtask(s) must be reviewed and approved first.`,
            unapprovedSubtasks: unapprovedSubtasks.map((s: any) => ({
              id: s._id,
              title: s.title,
              reviewStatus: s.reviewStatus || 'not_submitted'
            })),
            pendingReviewCount: pendingReviewSubtasks.length,
            revisionNeededCount: revisionNeededSubtasks.length,
            requiresIndividualReview: true
          });
          return;
        }
      }
    }

    // Get old status before completion
    const oldStatus = task.status;

    const io = req.app.get('io');
    const result = await processTaskCompletion(id, req.user!.userId, io);

    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }

    // Fetch updated task with select to exclude subtasksReviewedAt (stored as string in MongoDB)
    const updatedTask = await prisma.task.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        description: true,
        creatorId: true,
        assigneeId: true,
        assigneeType: true,
        departmentId: true,
        projectId: true,
        folderId: true,
        amount: true,
        approvalType: true,
        approvalTemplateId: true,
        status: true,
        statusId: true,
        priority: true,
        flagId: true,
        requiresResubmission: true,
        rejectionReason: true,
        subtasksReviewed: true,
        // subtasksReviewedAt: excluded - will fetch via raw MongoDB if needed
        subtasksReviewedBy: true,
        startDate: true,
        dueDate: true,
        recurrenceType: true,
        recurrenceRule: true,
        nextRecurrenceDate: true,
        parentTaskId: true,
        recurrenceActive: true,
        reminderType: true,
        reminderFrequency: true,
        reminderRule: true,
        reminderStartDate: true,
        reminderEndDate: true,
        nextReminderDate: true,
        lastReminderSentAt: true,
        reminderAcknowledgedAt: true,
        reminderCount: true,
        sourceDocumentId: true,
        sourceAgendaItemId: true,
        duplicatedFromTaskId: true,
        createdAt: true,
        updatedAt: true,
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
      },
    });

    // Create activity log entry for task completion
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'submitted_for_approval',
        fieldName: 'status',
        oldValue: oldStatus,
        newValue: 'pending_approval',
        description: `Task submitted for approval with ${result.approvers.length} approver(s)`,
      },
    });

    invalidateTaskListCachesForOrg(req.user!.organizationId);

    res.json({ task: updatedTask, approvers: result.approvers });
  } catch (error: any) {
    console.error('Complete task error:', error);
    res.status(500).json({ error: 'Failed to complete task' });
  }
};

/**
 * Review subtasks summary - DEPRECATED: Use individual subtask review endpoints instead
 * This endpoint now just returns the review status
 */
export const reviewSubtasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    // Fetch task with basic subtask info (no review fields via Prisma due to 6.19.2 bug)
    const task = await prisma.task.findUnique({
      where: { id },
      include: { 
        subtasks: {
          select: {
            id: true,
            title: true,
            status: true,
          }
        }
      }
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check if user is the task assignee (owner)
    if (task.assigneeId !== userId) {
      res.status(403).json({ error: 'Only task assignee can review subtasks' });
      return;
    }

    // Check if task has subtasks
    if (!task.subtasks || task.subtasks.length === 0) {
      res.status(400).json({ 
        error: 'Task has no subtasks to review' 
      });
      return;
    }

    // Check subtask review status
    const allCompleted = task.subtasks.every((s: any) => s.status === 'completed');
    if (!allCompleted) {
      const incompleteCount = task.subtasks.filter((s: any) => s.status !== 'completed').length;
      res.status(400).json({ 
        error: 'Cannot review: All subtasks must be completed first',
        incompleteCount,
        message: `${incompleteCount} subtask(s) are not yet completed. Please wait for all subtasks to be completed before reviewing.`
      });
      return;
    }

    // Fetch review fields for all subtasks via raw MongoDB (workaround for Prisma 6.19.2 bug)
    const reviewData: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { parentTaskId: id },
      projection: { _id: 1, reviewStatus: 1, reviewedBy: 1, reviewedAt: 1 }
    });

    const reviewMap = new Map<string, any>();
    (reviewData.cursor?.firstBatch || []).forEach((r: any) => {
      reviewMap.set(r._id, r);
    });

    // Merge review data with subtasks
    const subtasksWithReview = task.subtasks.map((s: any) => {
      const review = reviewMap.get(s.id) || {};
      return {
        ...s,
        reviewStatus: review.reviewStatus || 'not_submitted',
        reviewedAt: review.reviewedAt || null,
        reviewedBy: review.reviewedBy || null,
      };
    });

    // Check individual review status of each subtask
    const approvedCount = subtasksWithReview.filter((s: any) => s.reviewStatus === 'approved').length;
    const pendingCount = subtasksWithReview.filter((s: any) => s.reviewStatus === 'pending_review').length;
    const revisionNeededCount = subtasksWithReview.filter((s: any) => s.reviewStatus === 'revision_needed').length;
    const notSubmittedCount = subtasksWithReview.filter((s: any) => s.reviewStatus === 'not_submitted').length;

    const allApproved = approvedCount === task.subtasks.length;

    // Return review summary
    res.json({
      message: allApproved 
        ? 'All subtasks are approved. You can now submit the task for approval.'
        : 'Some subtasks still need review. Please review each subtask individually.',
      subtaskCount: task.subtasks.length,
      approvedCount,
      pendingCount,
      revisionNeededCount,
      notSubmittedCount,
      allApproved,
      subtasks: subtasksWithReview.map((s: any) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        reviewStatus: s.reviewStatus,
        reviewedAt: s.reviewedAt,
        reviewedBy: s.reviewedBy,
      }))
    });

    // Keep activity log for compatibility
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: userId,
        action: 'subtasks_reviewed',
        fieldName: 'subtasksReviewed',
        oldValue: 'false',
        newValue: 'true',
        description: `Subtask review summary checked: ${approvedCount}/${task.subtasks.length} approved`,
      },
    });
  } catch (error: any) {
    console.error('Review subtasks error:', error);
    res.status(500).json({ error: 'Failed to review subtasks' });
  }
};

export const approveTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Get task before approval to check current status
    const taskBefore = await prisma.task.findUnique({
      where: { id },
      include: {
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
      },
    });

    if (!taskBefore) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const io = req.app.get('io');
    const result = await processApproval(id, req.user!.userId, io);

    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }

    // The acting approver expects this item to leave their bucket immediately.
    invalidateApprovalBucketForUser(req.user!.userId, req.user!.organizationId);
    invalidateTaskListCachesForOrg(req.user!.organizationId);

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
      },
    });

    // Find the approver that was just approved
    const approvedApprover = taskBefore.approvers.find(
      (a) => a.approverUserId === req.user!.userId && a.status === 'pending'
    );

    // Create activity log entry
    if (result.isComplete) {
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          userId: req.user!.userId,
          action: 'completed',
          fieldName: 'status',
          oldValue: taskBefore.status,
          newValue: 'completed',
          description: `Task approved and completed by ${req.user!.email}`,
        },
      });
    } else {
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          userId: req.user!.userId,
          action: 'approved',
          fieldName: 'approval',
          oldValue: 'pending',
          newValue: 'approved',
          description: `Approved at level ${approvedApprover?.levelOrder || 'unknown'}`,
        },
      });
    }

    res.json({
      task,
      isComplete: result.isComplete,
      message: result.isComplete ? 'Task approved and completed' : 'Approval recorded',
    });
  } catch (error: any) {
    console.error('Approve task error:', error);
    res.status(500).json({ error: 'Failed to approve task' });
  }
};

export const rejectTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { forwardToUserId, reason, rejectionType } = req.body;

    // Get task before rejection
    const taskBefore = await prisma.task.findUnique({
      where: { id },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    if (!taskBefore) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const io = req.app.get('io');
    const result = await processRejection(
      id, 
      req.user!.userId, 
      forwardToUserId, 
      reason, 
      rejectionType || 'reject',
      io
    );

    if (!result.success) {
      res.status(400).json({ error: result.error });
      return;
    }

    // The acting approver expects this item to leave their bucket immediately.
    invalidateApprovalBucketForUser(req.user!.userId, req.user!.organizationId);
    invalidateTaskListCachesForOrg(req.user!.organizationId);

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        nodes: {
          include: {
            fromUser: { select: { id: true, name: true, email: true } },
            toUser: { select: { id: true, name: true, email: true } },
          },
          orderBy: { forwardedAt: 'desc' },
        },
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    // Activity log is now created in processRejection function
    // This duplicate log is removed to avoid redundancy

    res.json({
      task,
      message: 'Task rejected and forwarded back',
    });
  } catch (error: any) {
    console.error('Reject task error:', error);
    res.status(500).json({ error: 'Failed to reject task' });
  }
};

export const getResubmissionTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const scoped = resolveViewScope(req.query.scope, req.user);
    if ('error' in scoped) {
      res.status(scoped.status).json({ error: scoped.error });
      return;
    }
    const orgId = req.user!.isSuperAdmin ? undefined : req.user!.organizationId;

    // scope=me: tasks assigned to current user. scope=all (admin): every assignee in the org.
    // Only show tasks with status 'changes_requested' or 'rejected'
    const tasks = await prisma.task.findMany({
      where: {
        requiresResubmission: true,
        ...(scoped.scope === 'me' ? { assigneeId: userId } : orgId ? { organizationId: orgId } : {}),
        // Only show tasks with status 'changes_requested' or 'rejected'
        status: { in: ['changes_requested', 'rejected'] },
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
        nodes: {
          include: {
            fromUser: { select: { id: true, name: true, email: true } },
            toUser: { select: { id: true, name: true, email: true } },
          },
          orderBy: { forwardedAt: 'desc' },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    res.json(tasks);
  } catch (error: any) {
    console.error('Get resubmission tasks error:', error);
    res.status(500).json({ error: 'Failed to fetch resubmission tasks' });
  }
};

// Get waiting-on tasks - tasks that current user forwarded and are waiting for response
// Also includes tasks that user created and assigned to someone
export const getWaitingOnTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const scoped = resolveViewScope(req.query.scope, req.user);
    if ('error' in scoped) {
      res.status(scoped.status).json({ error: scoped.error });
      return;
    }
    const items =
      scoped.scope === 'all'
        ? await moduleReadCache.getOrLoad(
            waitingOnCacheKey(orgId, 'scope-all'),
            () => buildOrgWaitingOnItems(req.user!.isSuperAdmin ? undefined : orgId),
            { route: 'waiting-on', orgId },
          )
        : await moduleReadCache.getOrLoad(
            waitingOnCacheKey(orgId, userId),
            () => buildWaitingOnItems(userId),
            { route: 'waiting-on', orgId },
          );
    res.json(items);
  } catch (error: any) {
    console.error('Get waiting-on tasks error:', error);
    res.status(500).json({ error: 'Failed to fetch waiting-on tasks' });
  }
};

export const resubmitTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    // Verify task requires resubmission and is assigned to current user
    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        approvers: {
          where: { status: 'rejected' },
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { actionAt: 'desc' },
        },
        // Include activity logs as fallback for old rejected tasks
        activities: {
          where: { action: 'rejected' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: {
            user: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    if (!task.requiresResubmission) {
      res.status(400).json({ error: 'Task does not require resubmission' });
      return;
    }

    if (task.assigneeId !== userId) {
      res.status(403).json({ error: 'Only the assignee can resubmit this task' });
      return;
    }

    // Find who rejected the task - try approvers first, then activity logs (for backward compatibility)
    let rejectedBy = task.approvers.find(a => a.status === 'rejected' && a.actionAt);
    let rejectedByUserId = rejectedBy?.approverUserId;
    let rejectedByName = rejectedBy?.approver.name || 'previous approver';

    // Fallback: Check activity logs if no approver found (for old rejected tasks)
    if (!rejectedByUserId && task.activities && task.activities.length > 0) {
      const rejectionActivity = task.activities[0];
      rejectedByUserId = rejectionActivity.userId;
      rejectedByName = rejectionActivity.user?.name || 'previous approver';
    }

    // If still no rejected user found, try to get from task nodes (last forward)
    if (!rejectedByUserId) {
      const lastNode = await prisma.taskNode.findFirst({
        where: { taskId: id },
        orderBy: { forwardedAt: 'desc' },
        include: {
          fromUser: { select: { id: true, name: true, email: true } },
        },
      });
      
      if (lastNode && lastNode.fromUserId !== userId) {
        // The person who forwarded it back is likely the one who rejected
        rejectedByUserId = lastNode.fromUserId;
        rejectedByName = lastNode.fromUser.name || 'previous approver';
      }
    }

    // Final fallback: If we still can't find who rejected, use task creator or admin
    // This handles edge cases where old tasks don't have proper rejection records
    if (!rejectedByUserId) {
      // For old rejected tasks without proper records, we'll regenerate approvers
      // based on the task's approval configuration
      console.warn(`[Resubmit] Could not find rejected approver for task ${id}. Will regenerate approvers.`);
      
      // Determine status based on due date
      let fallbackStatus = 'in_progress';
      const now = new Date();
      if (task.dueDate) {
        const dueDate = new Date(task.dueDate);
        // If due date has passed, set status to 'overdue' instead of 'in_progress'
        if (dueDate < now) {
          fallbackStatus = 'overdue';
        }
      }
      
      // Clear resubmission flag and reset status
      await prisma.task.update({
        where: { id },
        data: {
          requiresResubmission: false,
          rejectionReason: null,
          status: fallbackStatus,
        },
      });

      // Get assignee information for activity log
      const assignee = await prisma.user.findUnique({
        where: { id: userId },
        select: { name: true, email: true },
      });
      
      const statusLabel = fallbackStatus === 'overdue' ? 'Overdue' : 'In Progress';
      const dueDateInfo = task.dueDate 
        ? ` (Due date: ${new Date(task.dueDate).toLocaleDateString()})`
        : '';

      // Create comprehensive activity log
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          userId: userId,
          action: 'resubmitted',
          fieldName: 'status',
          oldValue: task.status,
          newValue: fallbackStatus,
          description: `Task RESUBMITTED by ${assignee?.name || 'Unknown'} (${assignee?.email || 'N/A'}). Status set to ${statusLabel}${dueDateInfo}. Approvers will be regenerated when task is completed. ${task.rejectionReason ? `Original feedback: "${task.rejectionReason}"` : ''}`,
        },
      });

      {
        const orgId = req.user?.organizationId ?? null;
        if (!(orgId && (await isMomentumV2Active(orgId)))) {
          await recordMomentumSignal({
            userId,
            organizationId: orgId,
            signalType: MomentumSignalTypes.TASK_RESUBMITTED,
            sourceType: 'task',
            sourceId: id,
          });
        }
      }

      const updatedTask = await prisma.task.findUnique({
        where: { id },
        include: {
          creator: { select: { id: true, name: true, email: true } },
          assignee: { select: { id: true, name: true, email: true } },
          approvers: {
            include: {
              approver: { select: { id: true, name: true, email: true } },
            },
            orderBy: { levelOrder: 'asc' },
          },
        },
      });

      res.json({
        task: updatedTask,
        message: 'Task resubmitted successfully. Complete the task to send it back for approval. Approvers will be regenerated based on task configuration.',
      });
      return;
    }

    // Determine the new status based on due date
    let newStatus = 'in_progress';
    const now = new Date();
    if (task.dueDate) {
      const dueDate = new Date(task.dueDate);
      // If due date has passed, set status to 'overdue' instead of 'in_progress'
      if (dueDate < now) {
        newStatus = 'overdue';
      }
    }

    // Clear resubmission flag and reset status
    await prisma.task.update({
      where: { id },
      data: {
        requiresResubmission: false,
        rejectionReason: null,
        status: newStatus, // Use calculated status (in_progress or overdue)
      },
    });

    // Specific rejection keeps the configured chain and marks the actor rejected.
    // Re-queue that person instead of inserting a second approver row.
    if (rejectedBy) {
      await prisma.taskApprover.update({
        where: { id: rejectedBy.id },
        data: { status: 'pending', actionAt: null },
      });
    } else {
      // Older rejections deleted the approver rows. Restore the person who rejected.
      await prisma.taskApprover.create({
        data: {
          taskId: id,
          levelOrder: 1,
          approverUserId: rejectedByUserId,
          status: 'pending',
        },
      });
    }

    // Get assignee information for activity log
    const assignee = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });

    // Create comprehensive activity log entry for resubmission
    const statusLabel = newStatus === 'overdue' ? 'Overdue' : 'In Progress';
    const dueDateInfo = task.dueDate 
      ? ` (Due date: ${new Date(task.dueDate).toLocaleDateString()})`
      : '';

    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: userId,
        action: 'resubmitted',
        fieldName: 'status',
        oldValue: task.status,
        newValue: newStatus,
        description: `Task RESUBMITTED by ${assignee?.name || 'Unknown'} (${assignee?.email || 'N/A'}) for approval by ${rejectedByName}. Status set to ${statusLabel}${dueDateInfo}. ${task.rejectionReason ? `Original feedback: "${task.rejectionReason}"` : ''}`,
      },
    });

    {
      const orgId = req.user?.organizationId ?? null;
      if (!(orgId && (await isMomentumV2Active(orgId)))) {
        await recordMomentumSignal({
          userId,
          organizationId: orgId,
          signalType: MomentumSignalTypes.TASK_RESUBMITTED,
          sourceType: 'task',
          sourceId: id,
        });
      }
    }

    const updatedTask = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
      },
    });

    res.json({
      task: updatedTask,
      message: 'Task resubmitted successfully. Complete the task to send it back for approval.',
    });
  } catch (error: any) {
    console.error('Resubmit task error:', error);
    res.status(500).json({ error: 'Failed to resubmit task', details: error.message });
  }
};

// General task update endpoint
export const updateTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      assigneeId,
      departmentId,
      amount,
      startDate,
      dueDate,
      flagId,
      flag, // Accept flag name as alternative to flagId
      projectId,      // Project ID
      folderId,       // Folder ID (must belong to projectId if both provided)
      recurrenceType,
      recurrenceRule,
      // Reminder fields
      reminderType,
      reminderFrequency,
      reminderRule,
      reminderStartDate,
      reminderEndDate,
      // Approval workflow (optional; only applied when approvalType is sent — see guard below)
      approvalType,
      approvalTemplateId,
      manualApprovers,
    } = req.body;

    const task = await prisma.task.findUnique({
      where: { id },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const isCreator = task.creatorId === req.user!.userId;
    const editDecision = await authorizeTask(buildAuthorizedContext(req), id, 'edit', true);
    if (!editDecision.allowed) {
      res.status(403).json({ 
        error: editDecision.reason,
      });
      return;
    }

    // Get old task data to detect changes
    const oldTask = await prisma.task.findUnique({
      where: { id },
      include: {
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    if (!oldTask) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Build update data and track changes
    const updateData: any = {};
    const activities: Array<{
      action: string;
      fieldName: string;
      oldValue: string | null;
      newValue: string | null;
      description: string;
    }> = [];

    // Helper to format date for display
    const formatDateForDisplay = (date: Date | string | null): string => {
      if (!date) return '—';
      try {
        const d = new Date(date);
        return isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      } catch {
        return '—';
      }
    };

    // Track title changes
    if (title !== undefined && title !== oldTask.title) {
      updateData.title = title;
      activities.push({
        action: 'title_changed',
        fieldName: 'title',
        oldValue: oldTask.title,
        newValue: title,
        description: `Title changed from "${oldTask.title}" to "${title}"`,
      });
    }

    // Track assignee changes
    if (assigneeId !== undefined) {
      // Normalize assigneeId: convert empty string to null
      const normalizedAssigneeId = assigneeId && assigneeId.trim() !== '' ? assigneeId : null;
      const normalizedOldAssigneeId = oldTask.assigneeId || null;
      
      // Only track if actually changed
      if (normalizedAssigneeId !== normalizedOldAssigneeId) {
        updateData.assigneeId = normalizedAssigneeId;
        
        // Get old assignee name
        let oldAssigneeName = 'Unassigned';
        if (oldTask.assigneeId && oldTask.assignee) {
          oldAssigneeName = oldTask.assignee.name;
        } else if (oldTask.assigneeId) {
          // Fetch if not included
          const oldAssignee = await prisma.user.findUnique({
            where: { id: oldTask.assigneeId },
            select: { name: true },
          });
          oldAssigneeName = oldAssignee?.name || 'Unknown User';
        }
        
        // Get new assignee name
        let newAssigneeName = 'Unassigned';
        if (normalizedAssigneeId) {
          const newAssignee = await prisma.user.findUnique({
            where: { id: normalizedAssigneeId },
            select: { name: true },
          });
          if (!newAssignee) {
            console.error(`User not found for assigneeId: ${normalizedAssigneeId}`);
            newAssigneeName = 'Unknown User';
          } else {
            newAssigneeName = newAssignee.name;
          }
        }
        
        activities.push({
          action: 'assignee_changed',
          fieldName: 'assignee',
          oldValue: oldAssigneeName,
          newValue: newAssigneeName,
          description: `Assignee changed from ${oldAssigneeName} to ${newAssigneeName}`,
        });

        // Create notification if task is assigned to a new user
        if (normalizedAssigneeId && normalizedAssigneeId !== normalizedOldAssigneeId) {
          try {
            await notifyTaskAssigned(
              normalizedAssigneeId,
              id,
              oldTask.title,
              req.user!.userId
            );
          } catch (error) {
            // Log error but don't fail task update
            console.error('Failed to create assignment notification:', error);
          }
        }
      }
    }

    // Track due date changes - ONLY CREATOR CAN CHANGE DUE DATE
    if (dueDate !== undefined) {
      const oldDueDate = oldTask.dueDate;
      // Handle date string (YYYY-MM-DD) or ISO string or Date object
      let newDueDate: Date | null = null;
      if (dueDate) {
        if (typeof dueDate === 'string') {
          // Check if it's an ISO string with time or date-only string
          if (dueDate.includes('T')) {
            // ISO string - extract date part only to avoid timezone conversion
            const datePart = dueDate.split('T')[0];
            const [year, month, day] = datePart.split('-').map(Number);
            if (year && month && day) {
              newDueDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
            }
          } else {
            // Date-only string (YYYY-MM-DD), parse it and create at UTC midnight to avoid timezone issues
            const [year, month, day] = dueDate.split('-').map(Number);
            if (year && month && day) {
              newDueDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
            }
          }
        } else {
          // For Date objects, extract date components in UTC
          try {
            const d = new Date(dueDate);
            if (!isNaN(d.getTime())) {
              const year = d.getUTCFullYear();
              const month = d.getUTCMonth();
              const day = d.getUTCDate();
              newDueDate = new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
            }
          } catch {
            newDueDate = null;
          }
        }
        if (newDueDate && isNaN(newDueDate.getTime())) {
          newDueDate = null;
        }
      }
      const oldDateStr = formatDateForDisplay(oldDueDate);
      const newDateStr = formatDateForDisplay(newDueDate);
      
      // Only enforce creator restriction if the due date is actually changing
      if (oldDateStr !== newDateStr) {
        // Check if user is creator (only when due date is changing)
        if (!isCreator) {
          res.status(403).json({ 
            error: 'Only the task creator can change the due date. Please use "Request to change due date" option.' 
          });
          return;
        }
        
        updateData.dueDate = newDueDate;
        activities.push({
          action: 'due_date_changed',
          fieldName: 'dueDate',
          oldValue: oldDateStr,
          newValue: newDateStr,
          description: `Due date changed from ${oldDateStr} to ${newDateStr}`,
        });
        
        // ✅ FIX: If task is overdue and new due date is in the future, reset status
        if (oldTask.status === 'overdue' && newDueDate) {
          const now = new Date();
          const nowUTC = new Date(Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate(),
            0, 0, 0, 0
          ));
          
          // Normalize new due date to UTC midnight for comparison
          const newDueDateUTC = new Date(Date.UTC(
            newDueDate.getUTCFullYear(),
            newDueDate.getUTCMonth(),
            newDueDate.getUTCDate(),
            0, 0, 0, 0
          ));
          
          // If new due date is today or in the future, reset status
          if (newDueDateUTC >= nowUTC) {
            // Reset to 'open' if task was 'open' or 'in_progress' before becoming overdue
            // Check activity logs to find previous status, or default to 'open'
            const previousStatusActivity = await prisma.taskActivity.findFirst({
              where: {
                taskId: id,
                fieldName: 'status',
                action: 'status_changed',
                NOT: {
                  newValue: 'overdue'
                }
              },
              orderBy: {
                createdAt: 'desc'
              }
            });
            
            // Determine the appropriate status to restore
            // If we found a previous status that's not overdue, use it
            // Otherwise, default to 'open'
            let restoredStatus = 'open';
            if (previousStatusActivity && previousStatusActivity.newValue) {
              const previousStatus = previousStatusActivity.newValue;
              // Only restore to valid statuses
              if (['open', 'in_progress'].includes(previousStatus)) {
                restoredStatus = previousStatus;
              }
            }
            
            updateData.status = restoredStatus;
            activities.push({
              action: 'status_changed',
              fieldName: 'status',
              oldValue: 'overdue',
              newValue: restoredStatus,
              description: `Status reset from Overdue to ${restoredStatus === 'in_progress' ? 'In Progress' : 'Open'} because due date was extended`,
            });
          }
        }
      }
    }

    // Track start date changes
    if (startDate !== undefined) {
      const oldStartDate = oldTask.startDate;
      // Handle date string (YYYY-MM-DD) or ISO string or Date object
      let newStartDate: Date | null = null;
      if (startDate) {
        if (typeof startDate === 'string') {
          // Check if it's an ISO string with time or date-only string
          if (startDate.includes('T')) {
            // ISO string - extract date part only to avoid timezone conversion
            const datePart = startDate.split('T')[0];
            const [year, month, day] = datePart.split('-').map(Number);
            if (year && month && day) {
              newStartDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
            }
          } else {
            // Date-only string (YYYY-MM-DD), parse it and create at UTC midnight to avoid timezone issues
            const [year, month, day] = startDate.split('-').map(Number);
            if (year && month && day) {
              newStartDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
            }
          }
        } else {
          // For Date objects, extract date components in UTC
          try {
            const d = new Date(startDate);
            if (!isNaN(d.getTime())) {
              const year = d.getUTCFullYear();
              const month = d.getUTCMonth();
              const day = d.getUTCDate();
              newStartDate = new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
            }
          } catch {
            newStartDate = null;
          }
        }
        if (newStartDate && isNaN(newStartDate.getTime())) {
          newStartDate = null;
        }
      }
      const oldDateStr = formatDateForDisplay(oldStartDate);
      const newDateStr = formatDateForDisplay(newStartDate);
      
      if (oldDateStr !== newDateStr) {
        updateData.startDate = newStartDate;
        activities.push({
          action: 'start_date_changed',
          fieldName: 'startDate',
          oldValue: oldDateStr,
          newValue: newDateStr,
          description: `Start date changed from ${oldDateStr} to ${newDateStr}`,
        });
      }
    }

    // Track other field changes
    if (description !== undefined && description !== oldTask.description) {
      updateData.description = description;
      activities.push({
        action: 'description_changed',
        fieldName: 'description',
        oldValue: oldTask.description || '',
        newValue: description || '',
        description: 'Description updated',
      });
    }

    if (amount !== undefined) {
      const oldAmount = oldTask.amount;
      const newAmount = amount ? parseFloat(amount) : null;
      if (oldAmount !== newAmount) {
        updateData.amount = newAmount;
        activities.push({
          action: 'amount_changed',
          fieldName: 'amount',
          oldValue: oldAmount ? `$${oldAmount.toLocaleString()}` : '—',
          newValue: newAmount ? `$${newAmount.toLocaleString()}` : '—',
          description: `Amount changed from ${oldAmount ? `$${oldAmount.toLocaleString()}` : '—'} to ${newAmount ? `$${newAmount.toLocaleString()}` : '—'}`,
        });
      }
    }

    if (departmentId !== undefined && departmentId !== oldTask.departmentId) {
      updateData.departmentId = departmentId || null;
      const oldDept = oldTask.departmentId ? await prisma.department.findUnique({
        where: { id: oldTask.departmentId },
        select: { name: true },
      }) : null;
      const newDept = departmentId ? await prisma.department.findUnique({
        where: { id: departmentId },
        select: { name: true },
      }) : null;
      
      activities.push({
        action: 'department_changed',
        fieldName: 'department',
        oldValue: oldDept?.name || '—',
        newValue: newDept?.name || '—',
        description: `Department changed from ${oldDept?.name || '—'} to ${newDept?.name || '—'}`,
      });
    }

    // Track flag changes - handle both flagId and flag name
    if (flagId !== undefined || flag !== undefined) {
      let resolvedFlagId: string | null = null;
      
      // Handle explicit null/empty to clear flag
      if (flag === null || flag === '' || flag === 'NONE') {
        resolvedFlagId = null;
      }
      // If flag name is provided, find the flag by name
      else if (flag !== undefined && flag !== null && flag !== 'NONE') {
        const flagRecord = await prisma.flag.findUnique({
          where: { name: flag },
        });
        if (flagRecord) {
          resolvedFlagId = flagRecord.id;
        } else {
          console.warn(`Flag not found: ${flag}`);
          // Don't update if flag name not found - keep existing flag
          resolvedFlagId = oldTask.flagId;
        }
      } 
      // If flagId is provided directly
      else if (flagId !== undefined) {
        resolvedFlagId = flagId || null;
      }
      
      const oldFlagId = oldTask.flagId;
      if (resolvedFlagId !== oldFlagId) {
        updateData.flagId = resolvedFlagId;
        
        // Get flag names for activity log
        const oldFlag = oldFlagId ? await prisma.flag.findUnique({
          where: { id: oldFlagId },
          select: { name: true },
        }) : null;
        const newFlag = resolvedFlagId ? await prisma.flag.findUnique({
          where: { id: resolvedFlagId },
          select: { name: true },
        }) : null;
        
        activities.push({
          action: 'flag_changed',
          fieldName: 'flag',
          oldValue: oldFlag?.name || 'None',
          newValue: newFlag?.name || 'None',
          description: `Flag changed from ${oldFlag?.name || 'None'} to ${newFlag?.name || 'None'}`,
        });
      }
    }

    // Track reminder changes
    if (reminderType !== undefined || reminderFrequency !== undefined || reminderRule !== undefined || 
        reminderStartDate !== undefined || reminderEndDate !== undefined) {
      // Validation: Recurrence and Reminder are mutually exclusive
      const newReminderType = reminderType !== undefined ? reminderType : oldTask.reminderType;
      if (newReminderType && newReminderType !== 'none' && oldTask.recurrenceType && oldTask.recurrenceType !== 'none') {
        res.status(400).json({ 
          error: 'Task cannot have both recurrence and reminder. Please remove the recurrence first.' 
        });
        return;
      }

      // If setting to 'none', clear reminders only when one was configured
      const hadReminder = normalizeScheduleType(oldTask.reminderType) !== null;
      if (reminderType === 'none' || reminderType === null) {
        if (hadReminder) {
          updateData.reminderType = 'none';
          updateData.reminderFrequency = 1;
          updateData.reminderRule = null;
          updateData.reminderStartDate = null;
          updateData.reminderEndDate = null;
          updateData.nextReminderDate = null;
          updateData.lastReminderSentAt = null;
          updateData.reminderAcknowledgedAt = null;
          updateData.reminderCount = 0;

          activities.push({
            action: 'reminder_changed',
            fieldName: 'reminder',
            oldValue: oldTask.reminderType || 'none',
            newValue: 'none',
            description: 'Reminder removed',
          });
        }
      } else if (newReminderType && newReminderType !== 'none') {
        // Calculate nextReminderDate if reminder is being enabled/updated
        // If reminderStartDate is missing, use current date as default
        const startDateForReminder = reminderStartDate !== undefined
          ? (reminderStartDate
            ? (typeof reminderStartDate === 'string'
              ? new Date(reminderStartDate)
              : reminderStartDate)
            : new Date()) // Default to current date if explicitly set to null/empty
          : (oldTask.reminderStartDate || oldTask.startDate || new Date()); // Default to current date if missing
        
        const endDateForReminder = reminderEndDate !== undefined
          ? (reminderEndDate
            ? (typeof reminderEndDate === 'string'
              ? new Date(reminderEndDate)
              : reminderEndDate)
            : null)
          : (oldTask.reminderEndDate || oldTask.dueDate || null);

        const frequency = reminderFrequency !== undefined ? (reminderFrequency || 1) : (oldTask.reminderFrequency || 1);
        const rule = reminderRule !== undefined 
          ? (reminderRule ? (typeof reminderRule === 'string' ? reminderRule : JSON.stringify(reminderRule)) : null)
          : oldTask.reminderRule;

        // Calculate next reminder date
        const calculatedNextReminderDate = await initializeReminder(
          id,
          newReminderType,
          frequency,
          startDateForReminder,
          endDateForReminder,
          rule
        );

        updateData.reminderType = newReminderType;
        if (reminderFrequency !== undefined) {
          updateData.reminderFrequency = frequency;
        }
        if (reminderRule !== undefined) {
          updateData.reminderRule = rule;
        }
        // Always set reminderStartDate - use provided value or default to task startDate or current date
        if (reminderStartDate !== undefined) {
          updateData.reminderStartDate = startDateForReminder || new Date();
        } else if (!oldTask.reminderStartDate) {
          // If enabling reminder and no start date exists, use task startDate or current date
          updateData.reminderStartDate = oldTask.startDate || new Date();
        }
        if (reminderEndDate !== undefined) {
          updateData.reminderEndDate = endDateForReminder;
        }
        updateData.nextReminderDate = calculatedNextReminderDate;

        const oldReminderSummary = oldTask.reminderType 
          ? `${oldTask.reminderType} (${oldTask.reminderFrequency || 1})` 
          : 'none';
        const newReminderSummary = `${newReminderType} (${frequency})`;

        activities.push({
          action: 'reminder_changed',
          fieldName: 'reminder',
          oldValue: oldReminderSummary,
          newValue: newReminderSummary,
          description: `Reminder changed from ${oldReminderSummary} to ${newReminderSummary}`,
        });
      }
    }

    // Track recurrence changes
    if (recurrenceType !== undefined || recurrenceRule !== undefined) {
      if (oldTask.parentTaskId) {
        res.status(400).json({
          error: 'Recurrence can only be configured on a parent task, not on a child instance.',
        });
        return;
      }

      // Validation: Recurrence and Reminder are mutually exclusive
      const newRecurrenceType = recurrenceType !== undefined ? recurrenceType : oldTask.recurrenceType;
      if (newRecurrenceType && newRecurrenceType !== 'none' && oldTask.reminderType && oldTask.reminderType !== 'none') {
        res.status(400).json({ 
          error: 'Task cannot have both recurrence and reminder. Please remove the reminder first.' 
        });
        return;
      }

      const newRecurrenceRule = recurrenceRule !== undefined ? recurrenceRule : oldTask.recurrenceRule;
      const oldRecurrenceEffective = normalizeScheduleType(oldTask.recurrenceType);
      const newRecurrenceEffective = normalizeScheduleType(newRecurrenceType);
      const ruleChanged =
        newRecurrenceRule !== undefined &&
        !recurrenceRulesEqual(newRecurrenceRule, oldTask.recurrenceRule);

      // Only update when recurrence actually changes
      if (newRecurrenceEffective !== oldRecurrenceEffective || ruleChanged) {
        
        // If setting to 'none', clear recurrence only when it was previously set
        if (!newRecurrenceEffective) {
          if (oldRecurrenceEffective) {
          updateData.recurrenceType = null;
          updateData.recurrenceRule = null;
          updateData.nextRecurrenceDate = null;
          updateData.recurrenceActive = false;
          
          activities.push({
            action: 'recurrence_changed',
            fieldName: 'recurrence',
            oldValue: oldTask.recurrenceType || 'none',
            newValue: 'none',
            description: 'Recurrence removed',
          });
          }
        } else {
          const effectiveStartDate =
            (updateData.startDate as Date | undefined) ??
            (startDate !== undefined ? parseApiDateToUtcMidnight(startDate) : null) ??
            oldTask.startDate;
          const effectiveDueDate =
            (updateData.dueDate as Date | undefined) ??
            (dueDate !== undefined ? parseApiDateToUtcMidnight(dueDate) : null) ??
            oldTask.dueDate;

          const validation = validateRecurrenceConfig(newRecurrenceType, newRecurrenceRule, {
            startDate: effectiveStartDate,
            dueDate: effectiveDueDate,
            isChild: false,
          });
          if (!validation.ok) {
            res.status(400).json({ error: validation.error });
            return;
          }

          let calculatedNextRecurrenceDate: Date | null = null;
          if (validation.rule && effectiveStartDate) {
            calculatedNextRecurrenceDate = await computeInitialNextRecurrenceDate(
              newRecurrenceType,
              validation.rule,
              effectiveStartDate,
              req.user?.organizationId || null
            );
          }

          if (!calculatedNextRecurrenceDate) {
            res.status(400).json({
              error: 'Could not compute next recurrence date. Check start date and recurrence rule.',
            });
            return;
          }

          updateData.recurrenceType = newRecurrenceType;
          updateData.recurrenceRule = validation.ruleJson ?? null;
          updateData.nextRecurrenceDate = calculatedNextRecurrenceDate;
          updateData.recurrenceActive = true;

          const typeChanged = newRecurrenceType !== oldTask.recurrenceType;
          const ruleOnlyChanged = !typeChanged && newRecurrenceRule !== oldTask.recurrenceRule;

          const shortSummary = (type: string | null, ruleStr: string | null): string => {
            if (!type || type === 'none') return 'none';
            try {
              const r = parseRecurrenceRule(ruleStr ? (typeof ruleStr === 'string' ? ruleStr : JSON.stringify(ruleStr)) : null);
              if (!r) return type;
              const parts: string[] = [];
              if (r.durationDays) parts.push(`duration ${r.durationDays} day(s)`);
              if (r.interval && r.interval > 1) parts.push(`every ${r.interval}`);
              return parts.length ? `${type} (${parts.join(', ')})` : type;
            } catch {
              return type;
            }
          };

          if (ruleOnlyChanged) {
            activities.push({
              action: 'recurrence_changed',
              fieldName: 'recurrence',
              oldValue: shortSummary(oldTask.recurrenceType, oldTask.recurrenceRule),
              newValue: shortSummary(newRecurrenceType, newRecurrenceRule),
              description: 'Recurrence rule updated',
            });
          } else {
            const oldShort = shortSummary(oldTask.recurrenceType, oldTask.recurrenceRule);
            const newShort = shortSummary(newRecurrenceType, newRecurrenceRule);
            activities.push({
              action: 'recurrence_changed',
              fieldName: 'recurrence',
              oldValue: oldShort,
              newValue: newShort,
              description: typeChanged
                ? `Recurrence changed from ${oldShort} to ${newShort}`
                : 'Recurrence rule updated',
            });
          }
        }
      }
    }

    // Track project changes
    if (projectId !== undefined && projectId !== oldTask.projectId) {
      // Validate folder belongs to new project if folder is also being set
      if (folderId && folderId !== oldTask.folderId) {
        const folder = await prisma.taskFolder.findUnique({
          where: { id: folderId },
        });
        if (folder && folder.projectId !== projectId) {
          res.status(400).json({ error: 'Folder does not belong to the specified project' });
          return;
        }
      }
      
      // If project changes and folder doesn't, clear folder if it doesn't belong to new project
      if (oldTask.folderId && folderId === undefined) {
        const oldFolder = await prisma.taskFolder.findUnique({
          where: { id: oldTask.folderId },
        });
        if (oldFolder && oldFolder.projectId !== projectId) {
          // Clear folder if it doesn't belong to new project
          updateData.folderId = null;
        }
      }
      
      updateData.projectId = projectId || null;
      
      const oldProject = oldTask.projectId ? await prisma.project.findUnique({
        where: { id: oldTask.projectId },
        select: { name: true },
      }) : null;
      const newProject = projectId ? await prisma.project.findUnique({
        where: { id: projectId },
        select: { name: true },
      }) : null;
      
      activities.push({
        action: 'project_changed',
        fieldName: 'project',
        oldValue: oldProject?.name || '—',
        newValue: newProject?.name || '—',
        description: `Project changed from ${oldProject?.name || '—'} to ${newProject?.name || '—'}`,
      });
    }

    // Track folder changes
    if (folderId !== undefined && folderId !== oldTask.folderId) {
      // Validate folder belongs to project
      if (folderId) {
        const folder = await prisma.taskFolder.findUnique({
          where: { id: folderId },
        });
        const currentProjectId = projectId !== undefined ? projectId : oldTask.projectId;
        if (folder && currentProjectId && folder.projectId !== currentProjectId) {
          res.status(400).json({ error: 'Folder does not belong to the specified project' });
          return;
        }
      }
      
      updateData.folderId = folderId || null;
      
      const oldFolder = oldTask.folderId ? await prisma.taskFolder.findUnique({
        where: { id: oldTask.folderId },
        select: { name: true },
      }) : null;
      const newFolder = folderId ? await prisma.taskFolder.findUnique({
        where: { id: folderId },
        select: { name: true },
      }) : null;
      
      activities.push({
        action: 'folder_changed',
        fieldName: 'folder',
        oldValue: oldFolder?.name || '—',
        newValue: newFolder?.name || '—',
        description: `Folder changed from ${oldFolder?.name || '—'} to ${newFolder?.name || '—'}`,
      });
    }

    // --- Approval workflow (task owner / admin only; before first submission for approval) ---
    if (approvalType !== undefined && approvalType !== null) {
      if (oldTask.status === 'pending_approval' || oldTask.status === 'completed') {
        res.status(400).json({
          error:
            'Approval workflow cannot be changed after the task has been submitted for approval or completed.',
        });
        return;
      }

      if (!['360', 'specific', 'predefined', 'none'].includes(approvalType)) {
        res.status(400).json({ error: 'Invalid approvalType. Must be 360, specific, predefined, or none' });
        return;
      }

      const incomingAssignee =
        assigneeId !== undefined
          ? assigneeId && String(assigneeId).trim() !== ''
            ? assigneeId
            : null
          : undefined;
      const effectiveAssigneeId =
        incomingAssignee !== undefined ? incomingAssignee : oldTask.assigneeId;

      if (!effectiveAssigneeId && approvalType !== 'none' && approvalType !== '360') {
        res.status(400).json({
          error: 'Assignee is required for tasks with this approval workflow',
        });
        return;
      }

      let validManualApprovers: Array<{ levelOrder: number; approverUserId: string }> = [];
      if (approvalType === 'specific') {
        validManualApprovers = Array.isArray(manualApprovers)
          ? manualApprovers.filter((a: any) => a?.approverUserId)
          : [];
        if (validManualApprovers.length === 0) {
          res.status(400).json({
            error: 'At least one approver is required when using "Specific Approver" approval type',
          });
          return;
        }
      }

      if (approvalType === 'predefined') {
        if (!approvalTemplateId) {
          res.status(400).json({ error: 'approvalTemplateId is required for predefined approval type' });
          return;
        }
        const tmpl = await prisma.approvalTemplate.findFirst({
          where: { id: approvalTemplateId, isActive: true },
          select: { id: true },
        });
        if (!tmpl) {
          res.status(400).json({ error: 'Approval template not found or inactive' });
          return;
        }
      }

      updateData.approvalType = approvalType;
      updateData.approvalTemplateId = approvalType === 'predefined' ? approvalTemplateId : null;

      const oldType = oldTask.approvalType || '—';
      const newType = approvalType;
      activities.push({
        action: 'approval_workflow_changed',
        fieldName: 'approvalType',
        oldValue: String(oldType),
        newValue: String(newType),
        description: `Approval workflow changed from ${oldType} to ${newType}`,
      });
    }

    // Update task (+ reset/create approvers) atomically to avoid mixed workflow state
    const updatedTask = await prisma.$transaction(async (tx) => {
      if (approvalType !== undefined && approvalType !== null) {
        await tx.taskApprover.deleteMany({ where: { taskId: id } });
        if (approvalType === 'specific') {
          const specificApprovers = Array.isArray(manualApprovers)
            ? manualApprovers.filter((a: any) => a?.approverUserId)
            : [];
          for (const approver of specificApprovers) {
            await tx.taskApprover.create({
              data: {
                taskId: id,
                levelOrder: Number(approver.levelOrder) || 1,
                approverUserId: approver.approverUserId,
                status: 'pending',
              },
            });
          }
        }
      }

      return tx.task.update({
        where: { id },
        data: updateData,
        include: {
          creator: { select: { id: true, name: true, email: true } },
          assignee: { select: { id: true, name: true, email: true } },
          department: true,
          project: { select: { id: true, name: true, color: true } },
          folder: { select: { id: true, name: true, color: true } },
        },
      });
    });

    // Create activity log entries for all changes
    // Prevent duplicates by checking for recent identical activities
    const recentTimeWindow = new Date(Date.now() - 5000); // 5 seconds ago
    
    for (const activity of activities) {
      // Check if a similar activity was created recently (within last 5 seconds)
      const existingActivity = await prisma.taskActivity.findFirst({
        where: {
          taskId: id,
          userId: req.user!.userId,
          action: activity.action,
          fieldName: activity.fieldName,
          oldValue: activity.oldValue,
          newValue: activity.newValue,
          createdAt: {
            gte: recentTimeWindow,
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      // Only create if no duplicate exists
      if (!existingActivity) {
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          userId: req.user!.userId,
          action: activity.action,
          fieldName: activity.fieldName,
          oldValue: activity.oldValue,
          newValue: activity.newValue,
          description: activity.description,
        },
      });
      }
    }

    res.json(updatedTask);
  } catch (error: any) {
    console.error('Update task error:', error);
    res.status(500).json({ error: 'Failed to update task', details: error.message });
  }
};

export const updateTaskStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!status) {
      res.status(400).json({ error: 'Status is required' });
      return;
    }

    // Validate status — workflow transitions use dedicated endpoints (complete, approve)
    const allowedStatuses = ['open', 'in_progress', 'rejected'];
    if (!allowedStatuses.includes(status)) {
      res.status(400).json({
        error: `Invalid status "${status}". Use POST /tasks/:id/complete to submit for approval or POST /tasks/:id/approve to approve.`,
      });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check if user is assignee
    if (task.assigneeId !== req.user!.userId) {
      res.status(403).json({ error: 'Only assignee can update task status' });
      return;
    }

    // Don't allow status change if task is already completed or in approval
    if (['pending_approval', 'completed'].includes(task.status)) {
      res.status(400).json({
        error:
          task.status === 'pending_approval'
            ? 'Task is awaiting approval — use POST /tasks/:id/approve or /reject'
            : 'Completed tasks cannot be changed via this endpoint',
      });
      return;
    }

    // Only log if status actually changed
    if (task.status !== status) {
      const updatedTask = await prisma.task.update({
        where: { id },
        data: { status },
        include: {
          creator: { select: { id: true, name: true, email: true } },
          assignee: { select: { id: true, name: true, email: true } },
          department: true,
        },
      });

      // Create activity log entry for status change
      // Prevent duplicates by checking for recent identical activities
      const recentTimeWindow = new Date(Date.now() - 5000); // 5 seconds ago
      const existingActivity = await prisma.taskActivity.findFirst({
        where: {
          taskId: id,
          userId: req.user!.userId,
          action: 'status_changed',
          fieldName: 'status',
          oldValue: task.status,
          newValue: status,
          createdAt: {
            gte: recentTimeWindow,
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      // Only create if no duplicate exists
      if (!existingActivity) {
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          userId: req.user!.userId,
          action: 'status_changed',
          fieldName: 'status',
          oldValue: task.status,
          newValue: status,
          description: `Status changed from ${task.status} to ${status}`,
        },
      });
      }

      if (status === 'in_progress') {
        const orgId = req.user?.organizationId ?? null;
        if (orgId && (await isMomentumV2Active(orgId))) {
          await onMomentumFastAck({
            organizationId: orgId,
            userId: req.user!.userId,
            taskId: id,
            assigneeId: task.assigneeId,
            assignedAt: new Date(task.createdAt),
          });
        } else {
          const hoursSinceCreation =
            (Date.now() - new Date(task.createdAt).getTime()) / (1000 * 60 * 60);
          if (!Number.isNaN(hoursSinceCreation) && hoursSinceCreation <= 24) {
            await recordMomentumSignal({
              userId: req.user!.userId,
              organizationId: orgId,
              signalType: MomentumSignalTypes.FAST_ACK,
              sourceType: 'task',
              sourceId: id,
            });
          }
        }
      }

      res.json(updatedTask);
    } else {
      // Status unchanged, return current task
      const currentTask = await prisma.task.findUnique({
        where: { id },
        include: {
          creator: { select: { id: true, name: true, email: true } },
          assignee: { select: { id: true, name: true, email: true } },
          department: true,
        },
      });
      res.json(currentTask);
    }
  } catch (error: any) {
    console.error('Update task status error:', error);
    res.status(500).json({ error: 'Failed to update task status' });
  }
};

// Get task counts for sidebar badges (must match list pages)
export const getTaskCounts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const counts = await moduleReadCache.getOrLoad(
      buildCacheKey(TAB_NS.taskCounts, req.user!.organizationId, userId),
      () => loadTaskCounts(req, userId),
      { route: 'task-counts', orgId: req.user!.organizationId },
      SHORT_TTL_MS,
    );
    res.json(counts);
  } catch (error: any) {
    console.error('Get task counts error:', error);
    res.status(500).json({ error: 'Failed to fetch task counts' });
  }
};

async function loadTaskCounts(req: AuthRequest, userId: string) {
  {
    const [approvalBucketCount, waitingOnItems, resubmissionCount, remindersCount] =
      await Promise.all([
        countPendingApprovalBucket(userId, req.user!.organizationId),
        buildWaitingOnItems(userId),
        prisma.task.count({
          where: {
            requiresResubmission: true,
            assigneeId: userId,
            status: { in: ['changes_requested', 'rejected'] },
          },
        }),
        countPendingRemindersForUser(req, userId),
      ]);

    return {
      approvalBucket: approvalBucketCount,
      waitingOn: waitingOnItems.length,
      resubmission: resubmissionCount,
      reminders: remindersCount,
    };
  }
}

export const getApprovalBucket = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { all } = req.query;
    const ctx = buildAuthorizedContext(req);
    const scope = all === 'true' ? 'all' : 'pending';

    const cacheKey = approvalBucketListKey(ctx.organizationId, ctx.userId, scope);
    const cached = cache.get<unknown[]>(cacheKey);
    if (cached !== undefined) {
      res.json(cached);
      return;
    }

    const allApprovals = await approvalAttentionProvider.getLegacyBucket(ctx, scope);
    cache.set(cacheKey, allApprovals, APPROVAL_BUCKET_TTL_MS);
    res.json(allApprovals);
  } catch (error: any) {
    console.error('Get approval bucket error:', error);
    res.status(500).json({ error: 'Failed to fetch approval bucket' });
  }
};

export const addComment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { content, mentionedUserIds } = req.body;

    if (!content) {
      res.status(400).json({ error: 'Content is required' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true } },
        assignee: { select: { id: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check role-based access
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    const mentionedIds = Array.isArray(mentionedUserIds) ? mentionedUserIds : [];
    const mentionedUserIdsJson = mentionedIds.length > 0 ? JSON.stringify(mentionedIds) : null;

    const comment = await prisma.comment.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        content,
        mentionedUserIds: mentionedUserIdsJson,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    }) as any;

    {
      const orgId = req.user?.organizationId ?? null;
      if (orgId && (await isMomentumV2Active(orgId))) {
        await onMomentumCommentAdded({
          organizationId: orgId,
          userId: req.user!.userId,
          taskId: id,
          commentId: comment.id,
          content,
          creatorId: task.creatorId,
          assigneeId: task.assigneeId,
        });
      } else {
        await recordMomentumSignal({
          userId: req.user!.userId,
          organizationId: orgId,
          signalType: MomentumSignalTypes.COMMENT_ADDED,
          sourceType: 'task',
          sourceId: id,
          metadata: { length: content.length },
        });
      }
    }

    // Send notifications to task creator and assignee (if not the commenter)
    try {
      const io = req.app.get('io');
      const userIdsToNotify: string[] = [];
      if (task.creatorId && task.creatorId !== req.user!.userId) {
        userIdsToNotify.push(task.creatorId);
      }
      if (task.assigneeId && task.assigneeId !== req.user!.userId && !userIdsToNotify.includes(task.assigneeId)) {
        userIdsToNotify.push(task.assigneeId);
      }

      if (userIdsToNotify.length > 0) {
        await Promise.all(
          userIdsToNotify.map((userId) =>
            notifyCommentAdded(
              userId,
              id,
              task.title,
              comment.user.name || comment.user.email,
              io
            )
          )
        );
      }

      // Mirror @mention comments into chat (task-chat bridge)
      if (mentionedIds.length > 0 && io) {
        const taskStatus = (task as any).status ?? 'open';
        for (const mentionedUserId of mentionedIds) {
          try {
            await createTaskMentionMessage({
              commenterId: req.user!.userId,
              mentionedUserId,
              taskId: id,
              commentId: comment.id,
              content,
              taskTitle: task.title,
              taskStatus,
              io,
            });
          } catch (err: any) {
            console.error('[Task-Chat] Failed to create mention message:', err?.message || err);
          }
        }
        // Also notify mentioned users via existing notification
        await Promise.all(
          mentionedIds.map((mentionedUserId: string) =>
            notifyCommentMention(
              mentionedUserId,
              id,
              task.title,
              comment.user.name || comment.user.email,
              io
            )
          )
        );
      }
    } catch (error) {
      console.error('Failed to send comment notifications:', error);
    }

    res.status(201).json(comment);
  } catch (error: any) {
    console.error('Add comment error:', error);
    res.status(500).json({ error: 'Failed to add comment' });
  }
};

// System-generated comments (e.g. reminder acknowledgements) are part of the audit trail.
const isSystemComment = (content: string) => content.startsWith('[Reminder #');

const parseMentionedIds = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

// Load a comment and confirm the current user is allowed to modify it (author only).
const loadOwnComment = async (
  req: AuthRequest,
  res: Response,
): Promise<{ comment: any; task: any } | null> => {
  const { id, commentId } = req.params;

  const accessCheck = await checkTaskAccess(req, id);
  if (!accessCheck.hasAccess) {
    res.status(403).json({ error: accessCheck.reason || 'Access denied' });
    return null;
  }

  const comment = await prisma.comment.findUnique({
    where: { id: commentId },
    include: { user: { select: { id: true, name: true, email: true } } },
  });

  if (!comment || comment.taskId !== id) {
    res.status(404).json({ error: 'Comment not found' });
    return null;
  }

  if (comment.userId !== req.user!.userId) {
    res.status(403).json({ error: 'You can only modify your own comments' });
    return null;
  }

  if (isSystemComment(comment.content)) {
    res.status(400).json({ error: 'System comments cannot be modified' });
    return null;
  }

  const task = await prisma.task.findUnique({
    where: { id },
    select: { id: true, title: true },
  });

  return { comment, task };
};

// Edit own comment
export const updateComment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { content, mentionedUserIds } = req.body;

    if (typeof content !== 'string' || content.trim() === '') {
      res.status(400).json({ error: 'Content is required' });
      return;
    }

    const loaded = await loadOwnComment(req, res);
    if (!loaded) return;
    const { comment: existing, task } = loaded;

    const newContent = content.trim();
    if (isSystemComment(newContent)) {
      res.status(400).json({ error: 'Invalid comment content' });
      return;
    }

    const mentionedIds: string[] = Array.isArray(mentionedUserIds)
      ? mentionedUserIds.map(String)
      : parseMentionedIds(existing.mentionedUserIds);

    const updated = await prisma.comment.update({
      where: { id: existing.id },
      data: {
        content: newContent,
        mentionedUserIds: mentionedIds.length > 0 ? JSON.stringify(mentionedIds) : null,
        editedAt: new Date(),
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    // Only notify people who were not already mentioned in the original comment.
    try {
      const io = req.app.get('io');
      const previouslyMentioned = new Set(parseMentionedIds(existing.mentionedUserIds));
      const newlyMentioned = mentionedIds.filter(
        (uid) => !previouslyMentioned.has(uid) && uid !== req.user!.userId,
      );
      if (task && newlyMentioned.length > 0) {
        await Promise.all(
          newlyMentioned.map((uid) =>
            notifyCommentMention(
              uid,
              id,
              task.title,
              updated.user.name || updated.user.email,
              io,
            ),
          ),
        );
      }
    } catch (error) {
      console.error('Failed to send comment mention notifications:', error);
    }

    invalidateTaskListCachesForOrg(req.user!.organizationId);

    res.json(updated);
  } catch (error: any) {
    console.error('Update comment error:', error);
    res.status(500).json({ error: 'Failed to update comment' });
  }
};

// Delete own comment
export const deleteComment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const loaded = await loadOwnComment(req, res);
    if (!loaded) return;

    await prisma.comment.delete({ where: { id: loaded.comment.id } });

    invalidateTaskListCachesForOrg(req.user!.organizationId);

    res.json({ message: 'Comment deleted' });
  } catch (error: any) {
    console.error('Delete comment error:', error);
    res.status(500).json({ error: 'Failed to delete comment' });
  }
};

// Notify mentioned users in comments
export const notifyMentions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { mentionedUserIds } = req.body;

    if (!Array.isArray(mentionedUserIds) || mentionedUserIds.length === 0) {
      res.status(400).json({ error: 'mentionedUserIds array is required' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      select: { id: true, title: true },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check role-based access
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    const commenter = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { id: true, name: true, email: true },
    });

    try {
      const io = req.app.get('io');
      await Promise.all(
        mentionedUserIds.map((userId: string) =>
          notifyCommentMention(
            userId,
            id,
            task.title,
            commenter?.name || commenter?.email || 'Someone',
            io
          )
        )
      );
    } catch (error) {
      console.error('Failed to send mention notifications:', error);
    }

    res.json({ message: 'Mentions notified successfully' });
  } catch (error: any) {
    console.error('Notify mentions error:', error);
    res.status(500).json({ error: 'Failed to notify mentions' });
  }
};

export const exportTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { buffer, filename, taskCount, rowCount } = await generateTasksExport(req);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Export-Task-Count', String(taskCount));
    res.setHeader('X-Export-Row-Count', String(rowCount));

    res.send(buffer);
  } catch (error: any) {
    console.error('Export tasks error:', error);
    res.status(500).json({ error: 'Failed to export tasks', details: error.message });
  }
};

export const importTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'Excel file is required' });
      return;
    }

    const userOrgId = req.user?.organizationId;
    if (!userOrgId && !req.user?.isSuperAdmin) {
      res.status(403).json({ error: 'Organization access required' });
      return;
    }

    // Read Excel file
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer as any);
    const worksheet = workbook.worksheets[0];
    if (!worksheet) {
      res.status(400).json({ error: 'Excel file has no worksheets' });
      return;
    }
    const data = sheetToJson(worksheet);

    if (!Array.isArray(data) || data.length === 0) {
      res.status(400).json({ error: 'Excel file is empty or invalid' });
      return;
    }

    // Get organization users, departments, projects for validation
    const orgUsers = await prisma.user.findMany({
      where: { organizationId: userOrgId },
      select: { id: true, name: true, email: true },
    });

    const orgDepartments = await prisma.department.findMany({
      where: { organizationId: userOrgId },
      select: { id: true, name: true },
    });

    const orgProjects = await prisma.project.findMany({
      where: { organizationId: userOrgId },
      select: { id: true, name: true },
    });

    const results = {
      success: [] as string[],
      errors: [] as Array<{ row: number; error: string }>,
    };

    // Process each row
    for (let i = 0; i < data.length; i++) {
      const row = data[i] as any;
      const rowNumber = i + 2; // Excel row number (1-indexed, +1 for header)

      try {
        // Validate required fields
        if (!row['Title'] || !row['Approval Type']) {
          results.errors.push({
            row: rowNumber,
            error: 'Title and Approval Type are required',
          });
          continue;
        }

        // Find assignee by email or name
        let assigneeId: string | null = null;
        if (row['Assignee Email']) {
          const assignee = orgUsers.find((u) => u.email === row['Assignee Email']);
          if (assignee) assigneeId = assignee.id;
        } else if (row['Assignee']) {
          const assignee = orgUsers.find((u) => u.name === row['Assignee']);
          if (assignee) assigneeId = assignee.id;
        }

        // Find department
        let departmentId: string | null = null;
        if (row['Department']) {
          const dept = orgDepartments.find((d) => d.name === row['Department']);
          if (dept) departmentId = dept.id;
        }

        // Find project
        let projectId: string | null = null;
        if (row['Project']) {
          const proj = orgProjects.find((p) => p.name === row['Project']);
          if (proj) projectId = proj.id;
        }

        // Parse dates
        let startDate: Date | null = null;
        let dueDate: Date | null = null;
        if (row['Start Date']) {
          const parsed = new Date(row['Start Date']);
          if (!isNaN(parsed.getTime())) startDate = parsed;
        }
        if (row['Due Date']) {
          const parsed = new Date(row['Due Date']);
          if (!isNaN(parsed.getTime())) dueDate = parsed;
        }

        const rowRecurrenceType = row['Recurrence Type'] || null;
        let rowRecurrenceRule: string | null = row['Recurrence Rule'] || null;
        let rowNextRecurrenceDate: Date | null = null;

        if (rowRecurrenceType && rowRecurrenceType !== 'none') {
          const validation = validateRecurrenceConfig(rowRecurrenceType, rowRecurrenceRule, {
            startDate,
            dueDate,
          });
          if (!validation.ok) {
            results.errors.push({
              row: rowNumber,
              error: validation.error || 'Invalid recurrence configuration',
            });
            continue;
          }
          rowRecurrenceRule = validation.ruleJson ?? null;
          if (validation.rule && startDate) {
            rowNextRecurrenceDate = await computeInitialNextRecurrenceDate(
              rowRecurrenceType,
              validation.rule,
              startDate,
              req.user!.organizationId ?? null
            );
          }
          if (!rowNextRecurrenceDate) {
            results.errors.push({
              row: rowNumber,
              error: 'Could not compute next recurrence date for imported recurring task',
            });
            continue;
          }
        }

        // Create task
        const task = await prisma.task.create({
          data: {
            title: row['Title'],
            description: row['Description'] || null,
            creatorId: req.user!.id,
            // Track B dual-write: stamp tenant scope from the importing user's org.
            organizationId: req.user!.organizationId ?? null,
            assigneeId: assigneeId || null,
            assigneeType: row['Assignee Type'] || (assigneeId ? 'user' : null),
            departmentId: departmentId || null,
            projectId: projectId || null,
            amount: row['Amount'] ? parseFloat(row['Amount']) : null,
            approvalType: row['Approval Type'],
            status: row['Status'] || 'open',
            startDate: startDate,
            dueDate: dueDate,
            recurrenceType: rowRecurrenceType && rowRecurrenceType !== 'none' ? rowRecurrenceType : null,
            recurrenceRule: rowRecurrenceRule,
            nextRecurrenceDate: rowNextRecurrenceDate,
            ...(rowRecurrenceType && rowRecurrenceType !== 'none' ? { recurrenceActive: true } : {}),
            requiresResubmission: row['Requires Resubmission'] === 'Yes',
            rejectionReason: row['Rejection Reason'] || null,
          },
        });

        results.success.push(`Row ${rowNumber}: Task "${task.title}" created successfully`);
      } catch (error: any) {
        results.errors.push({
          row: rowNumber,
          error: error.message || 'Unknown error',
        });
      }
    }

    res.json({
      message: `Import completed: ${results.success.length} successful, ${results.errors.length} errors`,
      success: results.success,
      errors: results.errors,
    });
  } catch (error: any) {
    console.error('Import tasks error:', error);
    res.status(500).json({ error: 'Failed to import tasks', details: error.message });
  }
};

export const downloadTaskTemplate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Create template with headers and one example row
    const templateData = [
      {
        'Title': 'Example Task Title',
        'Description': 'This is an example task description',
        'Status': 'open',
        'Approval Type': '360',
        'Priority Flag': 'HIGH',
        'Creator': '', // Will be set to current user
        'Creator Email': '', // Will be set to current user
        'Assignee': 'John Doe', // Use name or email
        'Assignee Email': 'john.doe@example.com',
        'Assignee Type': 'user',
        'Department': 'IT Department',
        'Project': 'Project Name',
        'Folder': 'Folder Name',
        'Amount': '1000.00',
        'Start Date': '2024-01-15',
        'Due Date': '2024-01-30',
        'Recurrence Type': 'none',
        'Recurrence Rule': '',
        'Requires Resubmission': 'No',
        'Rejection Reason': '',
      },
    ];

    // Create workbook and worksheets
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Tasks');
    const templateKeys = Object.keys(templateData[0]);
    worksheet.columns = templateKeys.map((k) => ({ header: k, key: k }));
    worksheet.addRows(templateData);
    [40, 50, 15, 15, 15, 25, 30, 25, 30, 15, 20, 20, 20, 12, 12, 12, 15, 30, 20, 40].forEach((w, i) => { worksheet.getColumn(i + 1).width = w; });

    const instructions = [
      { 'Column': 'Title', 'Required': 'Yes', 'Description': 'Task title (required)' },
      { 'Column': 'Description', 'Required': 'No', 'Description': 'Task description' },
      { 'Column': 'Status', 'Required': 'No', 'Description': 'open, in_progress, pending_approval, completed, rejected (default: open)' },
      { 'Column': 'Approval Type', 'Required': 'Yes', 'Description': '360, specific, predefined, or none (required)' },
      { 'Column': 'Priority Flag', 'Required': 'No', 'Description': 'HIGH, BLOCKED, CLIENT_WAIT, INTERNAL_WAIT, or NONE' },
      { 'Column': 'Assignee', 'Required': 'No', 'Description': 'Assignee name (use Assignee Email if available)' },
      { 'Column': 'Assignee Email', 'Required': 'No', 'Description': 'Assignee email address (preferred over name)' },
      { 'Column': 'Assignee Type', 'Required': 'No', 'Description': 'user or department' },
      { 'Column': 'Department', 'Required': 'No', 'Description': 'Department name (must exist in your organization)' },
      { 'Column': 'Project', 'Required': 'No', 'Description': 'Project name (must exist in your organization)' },
      { 'Column': 'Folder', 'Required': 'No', 'Description': 'Folder name (must belong to the specified project)' },
      { 'Column': 'Amount', 'Required': 'No', 'Description': 'Numeric amount' },
      { 'Column': 'Start Date', 'Required': 'No', 'Description': 'YYYY-MM-DD format' },
      { 'Column': 'Due Date', 'Required': 'No', 'Description': 'YYYY-MM-DD format' },
      { 'Column': 'Recurrence Type', 'Required': 'No', 'Description': 'none, daily, weekly, monthly' },
      { 'Column': 'Recurrence Rule', 'Required': 'No', 'Description': 'JSON string for recurrence configuration' },
      { 'Column': 'Requires Resubmission', 'Required': 'No', 'Description': 'Yes or No' },
      { 'Column': 'Rejection Reason', 'Required': 'No', 'Description': 'Reason for rejection if applicable' },
    ];
    const instructionsSheet = workbook.addWorksheet('Instructions');
    const instKeys = Object.keys(instructions[0]);
    instructionsSheet.columns = instKeys.map((k) => ({ header: k, key: k }));
    instructionsSheet.addRows(instructions);
    instructionsSheet.getColumn(1).width = 20;
    instructionsSheet.getColumn(2).width = 10;
    instructionsSheet.getColumn(3).width = 60;

    const excelBuffer = await workbook.xlsx.writeBuffer();

    // Set response headers
    const filename = `task_import_template.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    res.send(excelBuffer);
  } catch (error: any) {
    console.error('Download template error:', error);
    res.status(500).json({ error: 'Failed to download template', details: error.message });
  }
};

// Delete task (Admin only)
export const deleteTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    if (!id) {
      res.status(400).json({ error: 'Task ID is required' });
      return;
    }

    // Check if task exists and verify organization access
    const task = await prisma.task.findUnique({
      where: { id },
      select: {
        id: true,
        parentTaskId: true,
        creator: { select: { organizationId: true } },
        assignee: { select: { organizationId: true } },
        department: { select: { organizationId: true } },
        project: { select: { organizationId: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const deleteDecision = await authorizeTask(buildAuthorizedContext(req), id, 'delete', true);
    if (!deleteDecision.allowed) {
      res.status(403).json({ error: deleteDecision.reason });
      return;
    }

    // NOTE: Type assertion needed due to Prisma 6.19.2 bug not generating subtasksReviewed fields
    const taskWithIncludes = task as any;

    // Verify organization access - check if task belongs to user's organization
    const taskOrgId = taskWithIncludes.creator?.organizationId || 
                      taskWithIncludes.assignee?.organizationId || 
                      taskWithIncludes.department?.organizationId || 
                      taskWithIncludes.project?.organizationId;
    
    const hasAccess = await verifyOrganizationAccess(req, taskOrgId || null);
    if (!hasAccess) {
      res.status(403).json({ error: 'Access denied: Task belongs to a different organization' });
      return;
    }

    // Check if task has child instances (recurring task children)
    const childTasksCount = await prisma.task.count({
      where: { parentTaskId: id },
    });

    if (childTasksCount > 0) {
      res.status(400).json({ 
        error: `Cannot delete this task. It has ${childTasksCount} child instance(s). Please delete child instances first or stop the recurring task.` 
      });
      return;
    }

    // Delete task and all related records in a transaction (database operations only)
    await prisma.$transaction(async (tx) => {
      // Cascade subtasks first (Subtask.parentTask uses onDelete: NoAction)
      const subtasks = await tx.subtask.findMany({
        where: { parentTaskId: id },
        select: { id: true },
      });
      for (const subtask of subtasks) {
        await tx.subtaskDependency.deleteMany({
          where: { OR: [{ subtaskId: subtask.id }, { dependsOnId: subtask.id }] },
        });
        await tx.subtaskChecklistItem.deleteMany({ where: { subtaskId: subtask.id } });
        await tx.subtaskAttachment.deleteMany({ where: { subtaskId: subtask.id } });
        await tx.subtaskActivity.deleteMany({ where: { subtaskId: subtask.id } });
        await tx.subtaskComment.deleteMany({ where: { subtaskId: subtask.id } });
        // baselineHistory cascades via schema; delete explicitly for clarity on Mongo
        await tx.subtaskBaselineHistory.deleteMany({ where: { subtaskId: subtask.id } });
        await tx.subtask.delete({ where: { id: subtask.id } });
      }

      // Delete related records first (cascade deletion)
      await tx.taskNode.deleteMany({ where: { taskId: id } });
      await tx.taskApprover.deleteMany({ where: { taskId: id } });
      await tx.comment.deleteMany({ where: { taskId: id } });
      await tx.attachment.deleteMany({ where: { taskId: id } });
      await tx.checklistItem.deleteMany({ where: { taskId: id } });
      await tx.taskActivity.deleteMany({ where: { taskId: id } });
      await tx.reminderAcknowledgment.deleteMany({ where: { taskId: id } });
      await tx.dueDateChangeRequest.deleteMany({ where: { taskId: id } });
      
      // Delete child tasks (recurring task instances) - remove parent reference first
      await tx.task.updateMany({
        where: { parentTaskId: id },
        data: { parentTaskId: null },
      });
      
      // Finally, delete the task itself
      await tx.task.delete({
        where: { id },
      });
    });

    // Delete task attachments from filesystem OUTSIDE transaction
    // This prevents filesystem operations from affecting database transaction
    const uploadsRoot = path.join(__dirname, '../../uploads');
    const taskDir = path.join(uploadsRoot, id);
    
    try {
      // Check if directory exists before trying to delete
      try {
        await fs.access(taskDir);
        await fs.rm(taskDir, { recursive: true, force: true });
      } catch (accessError: any) {
        // Directory doesn't exist, which is fine
        if (accessError.code !== 'ENOENT') {
          throw accessError;
        }
      }
    } catch (fsError: any) {
      // Log filesystem error but don't fail the request
      // Task is already deleted from database, so this is just cleanup
      console.error(`[Delete Task] Failed to delete attachment directory ${taskDir}:`, fsError);
      console.error(`[Delete Task] Filesystem error details:`, {
        code: fsError.code,
        message: fsError.message,
        path: taskDir,
      });
      // Continue - task is already deleted from database
    }

    res.json({ message: 'Task deleted successfully' });
  } catch (error: any) {
    console.error('[Delete Task] Database error:', error);
    console.error('[Delete Task] Error details:', {
      message: error.message,
      code: error.code,
      name: error.name,
      stack: error.stack?.split('\n').slice(0, 5).join('\n'),
    });
    res.status(500).json({ 
      error: 'Failed to delete task',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

/**
 * Test endpoint to manually trigger recurring task processing
 * Useful for debugging and testing recurring task functionality
 */
/**
 * Stop recurring task - clears recurrence settings
 * Only creator or admin can stop recurring
 */
export const stopRecurringTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;
    const { reason } = req.body ?? {};

    // Get task
    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true, name: true, email: true, organizationId: true } },
        department: { select: { organizationId: true } },
        project: { select: { organizationId: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const orgAccess = await assertRecurringTaskOrgAccess(req, task);
    if (!orgAccess.allowed) {
      res.status(403).json({ error: orgAccess.error });
      return;
    }

    // Check if task is recurring
    if (!task.recurrenceType || task.recurrenceType === 'none') {
      res.status(400).json({ error: 'Task is not a recurring task' });
      return;
    }

    // Only parent tasks can stop recurring (child instances inherit recurrence but don't control it)
    if (task.parentTaskId) {
      res.status(400).json({ error: 'Cannot stop recurrence on a child task instance. Please stop recurrence on the parent task.' });
      return;
    }

    // Check permissions: only creator or admin can stop recurring
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });

    const isAdmin = user?.role === 'admin';
    const isCreator = task.creatorId === userId;

    if (!isAdmin && !isCreator) {
      res.status(403).json({ error: 'Only task creator or admin can stop recurring' });
      return;
    }

    const stopReason =
      typeof reason === 'string' && reason.trim().length > 0
        ? reason.trim()
        : null;

    // Stop recurring by clearing recurrence fields and marking inactive
    const updatedTask = await prisma.task.update({
      where: { id },
      data: {
        recurrenceType: null,
        recurrenceRule: null,
        nextRecurrenceDate: null,
        recurrenceActive: false,
      },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
        approvalTemplate: true,
        project: { select: { id: true, name: true, color: true } },
        folder: { select: { id: true, name: true, color: true } },
        flag: { select: { name: true } },
      },
    });

    const taskOrgId = resolveTaskOrganizationId(task);

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        organizationId: taskOrgId,
        userId,
        action: 'recurrence_stopped',
        fieldName: 'recurrence',
        oldValue: task.recurrenceType || 'none',
        newValue: 'none',
        description: stopReason
          ? `Recurring task stopped by ${isAdmin ? 'admin' : 'creator'}: ${stopReason}`
          : `Recurring task stopped by ${isAdmin ? 'admin' : 'creator'}`,
      },
    });

    res.json({
      ...updatedTask,
      flag: updatedTask.flag?.name || null, // Convert flag object to flag name string
    });
  } catch (error: any) {
    console.error('Stop recurring task error:', error);
    res.status(500).json({ error: 'Failed to stop recurring task' });
  }
};

/**
 * Sync checklist items from parent recurring task to all incomplete child instances
 * Only syncs to tasks with status: open, in_progress, pending_approval, overdue
 * Skips: completed, rejected
 */
export const syncChecklistToChildren = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params; // Parent task ID
    
    // Verify task exists and is a parent recurring task
    const parentTask = await prisma.task.findUnique({
      where: { id },
      include: {
        checklistItems: true,
        childTasks: {
          select: { id: true, title: true, status: true }
        }
      }
    });

    if (!parentTask) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    if (parentTask.parentTaskId) {
      res.status(400).json({ error: 'This is a child task. Only parent tasks can sync checklist items.' });
      return;
    }

    if (!parentTask.recurrenceType || parentTask.recurrenceType === 'none') {
      res.status(400).json({ error: 'This task is not a recurring task.' });
      return;
    }

    const orgAccess = await assertRecurringTaskOrgAccess(req, parentTask);
    if (!orgAccess.allowed) {
      res.status(403).json({ error: orgAccess.error });
      return;
    }

    if (parentTask.checklistItems.length === 0) {
      res.status(400).json({ error: 'Parent task has no checklist items to sync.' });
      return;
    }

    // Check permissions - only creator or admin can sync
    const isCreator = parentTask.creatorId === req.user!.userId;
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { role: true },
    });
    const isAdmin = user?.role === 'admin';
    
    if (!isCreator && !isAdmin) {
      res.status(403).json({ error: 'Only the task creator or admin can sync checklist items.' });
      return;
    }

    // Filter to only incomplete child tasks (Option A)
    // Only sync to: open, in_progress, pending_approval, overdue
    // Skip: completed, rejected
    const incompleteStatuses = ['open', 'in_progress', 'pending_approval', 'overdue'];
    const eligibleChildren = parentTask.childTasks.filter(child => 
      incompleteStatuses.includes(child.status)
    );

    if (eligibleChildren.length === 0) {
      res.json({
        success: true,
        synced: 0,
        skipped: 0,
        totalEligible: 0,
        message: 'No incomplete child tasks found to sync.',
      });
      return;
    }

    let syncedCount = 0;
    let skippedCount = 0;
    const skippedTasks: string[] = [];

    // Sync to eligible child tasks
    for (const childTask of eligibleChildren) {
      // Check if child already has checklist items
      const existingItems = await prisma.checklistItem.findMany({
        where: { taskId: childTask.id }
      });

      if (existingItems.length > 0) {
        // Skip if already has items (don't overwrite)
        skippedCount++;
        skippedTasks.push(childTask.title || childTask.id);
        continue;
      }

      // Copy checklist items from parent to child
      for (const item of parentTask.checklistItems) {
        await prisma.checklistItem.create({
          data: {
            taskId: childTask.id,
            userId: item.userId,
            title: item.title,
            description: item.description,
            completed: false, // Always start as incomplete
            assigneeId: item.assigneeId,
          },
        });
      }

      syncedCount++;
    }

    // Create activity log on parent task
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'checklist_synced_to_children',
        fieldName: 'checklist',
        description: `Checklist items synced to ${syncedCount} incomplete child task(s)${skippedCount > 0 ? ` (${skippedCount} skipped - already had items)` : ''}`,
      },
    });

    res.json({
      success: true,
      synced: syncedCount,
      skipped: skippedCount,
      totalEligible: eligibleChildren.length,
      skippedTasks: skippedTasks.length > 0 ? skippedTasks : undefined,
      message: `Checklist items synced to ${syncedCount} incomplete child task(s)${skippedCount > 0 ? `. ${skippedCount} child task(s) already had checklist items and were skipped.` : ''}`,
    });
  } catch (error: any) {
    console.error('Sync checklist error:', error);
    res.status(500).json({ error: 'Failed to sync checklist items' });
  }
};

export const testRecurringTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Only admins can trigger recurring task processing' });
      return;
    }

    const { organizationId, global } = recurringBulkOrgScope(req);
    if (!global && !organizationId) {
      res.status(403).json({ error: 'Organization context required for recurring task processing' });
      return;
    }

    const now = new Date();
    now.setHours(0, 0, 0, 0);

    const processResult = await processRecurringTasks({
      organizationId: global ? undefined : organizationId,
    });

    const verbose = isQueryParamTrue(req.query.verbose);

    let dueTasksCount = 0;
    if (verbose) {
      const allRecurringTasksRaw = await prisma.task.findMany({
        where: {
          recurrenceType: { not: null },
          ...(global || !organizationId ? {} : { organizationId }),
        },
        select: {
          id: true,
          title: true,
          recurrenceType: true,
          nextRecurrenceDate: true,
          status: true,
          parentTaskId: true,
        },
      });

      const validRecurrenceTypes = ['daily', 'weekly', 'monthly'];
      dueTasksCount = allRecurringTasksRaw.filter((task) => {
        if (!task.recurrenceType || !validRecurrenceTypes.includes(task.recurrenceType)) return false;
        if (task.parentTaskId !== null) return false;
        if (!task.nextRecurrenceDate) return false;
        const nextDate = new Date(task.nextRecurrenceDate);
        nextDate.setHours(0, 0, 0, 0);
        return nextDate <= now && task.status !== 'rejected';
      }).length;
    }

    res.json({
      success: true,
      message: `Processed recurring tasks. Created ${processResult.createdCount} instance(s).`,
      scope: global ? 'global' : organizationId,
      ...processResult,
      ...(verbose ? { dueTasksBeforeRun: dueTasksCount } : {}),
      currentDate: now.toISOString(),
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[Test Recurring] Error:', error);
    console.error('[Test Recurring] Stack:', error?.stack);
    res.status(500).json({
      success: false,
      error: 'Failed to process recurring tasks',
      message: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
};

// Add these functions at the end of the file, before the closing

/**
 * Recover deleted parent recurring tasks from orphaned child tasks
 * Admin-only operation
 */
export const recoverDeletedRecurringParents = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;

    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Only admins can recover deleted parent tasks' });
      return;
    }

    const { organizationId, global } = recurringBulkOrgScope(req);

    // Find all child tasks that have a parentTaskId but the parent doesn't exist
    const allChildTasks = await prisma.task.findMany({
      where: {
        parentTaskId: { not: null },
        ...(global || !organizationId ? {} : { organizationId }),
      },
      include: {
        creator: { select: { id: true, organizationId: true } },
        department: { select: { id: true, organizationId: true } },
        project: { select: { id: true, organizationId: true } },
      },
    });

    // Group by parentTaskId
    const childrenByParent = new Map<string, typeof allChildTasks>();
    for (const child of allChildTasks) {
      if (child.parentTaskId) {
        if (!childrenByParent.has(child.parentTaskId)) {
          childrenByParent.set(child.parentTaskId, []);
        }
        childrenByParent.get(child.parentTaskId)!.push(child);
      }
    }

    // Check which parents don't exist
    const orphanedParents = new Map<string, typeof allChildTasks>();
    for (const [parentId, children] of childrenByParent.entries()) {
      const parent = await prisma.task.findUnique({
        where: { id: parentId },
      });
      if (!parent) {
        orphanedParents.set(parentId, children);
      }
    }

    if (orphanedParents.size === 0) {
      res.json({
        success: true,
        message: 'No orphaned child tasks found. All parent tasks exist.',
        recovered: 0,
      });
      return;
    }

    // Recover each parent from its most recent child
    const recovered: any[] = [];
    for (const [parentId, children] of orphanedParents.entries()) {
      // Sort children by createdAt (most recent first)
      const sortedChildren = [...children].sort((a, b) => 
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      const mostRecentChild = sortedChildren[0];

      // Rebuild parent task from child
      const parentTask = await prisma.task.create({
        data: {
          title: mostRecentChild.title,
          description: mostRecentChild.description,
          creatorId: mostRecentChild.creatorId,
          // Track B dual-write: inherit tenant scope from the child instance.
          organizationId: mostRecentChild.organizationId
            ?? mostRecentChild.creator?.organizationId
            ?? null,
          assigneeId: mostRecentChild.assigneeId,
          assigneeType: mostRecentChild.assigneeType,
          departmentId: mostRecentChild.departmentId,
          projectId: mostRecentChild.projectId,
          folderId: mostRecentChild.folderId,
          amount: mostRecentChild.amount,
          approvalType: mostRecentChild.approvalType,
          approvalTemplateId: mostRecentChild.approvalTemplateId,
          status: 'open',
          startDate: mostRecentChild.startDate,
          dueDate: mostRecentChild.dueDate,
          recurrenceType: mostRecentChild.recurrenceType,
          recurrenceRule: mostRecentChild.recurrenceRule,
          nextRecurrenceDate: mostRecentChild.nextRecurrenceDate,
          parentTaskId: null, // This is the parent
          recurrenceActive: true,
        },
      });

      // Update all children to point to the new parent
      await prisma.task.updateMany({
        where: { parentTaskId: parentId },
        data: { parentTaskId: parentTask.id },
      });

      // Copy approvers from most recent child
      const childApprovers = await prisma.taskApprover.findMany({
        where: { taskId: mostRecentChild.id },
      });
      for (const approver of childApprovers) {
        await prisma.taskApprover.create({
          data: {
            taskId: parentTask.id,
            approverUserId: approver.approverUserId,
            levelOrder: approver.levelOrder,
            status: 'pending',
          },
        });
      }

      recovered.push({
        oldParentId: parentId,
        newParentId: parentTask.id,
        title: parentTask.title,
        childrenCount: children.length,
      });
    }

    res.json({
      success: true,
      message: `Recovered ${recovered.length} deleted parent task(s)`,
      recovered: recovered.length,
      details: recovered,
    });
  } catch (error: any) {
    console.error('[Recover Deleted Parents] Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to recover deleted parent tasks',
      message: error.message,
    });
  }
};

/**
 * Soft delete a recurring task (sets recurrenceActive to false)
 * Admin-only operation
 */
export const softDeleteRecurringTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Only admins can soft delete recurring tasks' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { organizationId: true } },
        department: { select: { organizationId: true } },
        project: { select: { organizationId: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const orgAccess = await assertRecurringTaskOrgAccess(req, task);
    if (!orgAccess.allowed) {
      res.status(403).json({ error: orgAccess.error });
      return;
    }

    if (!task.parentTaskId && task.recurrenceType && task.recurrenceType !== 'none') {
      // This is a parent recurring task
      await prisma.task.update({
        where: { id },
        data: { recurrenceActive: false },
      });

      const taskOrgId = resolveTaskOrganizationId(task);

      // Create activity log
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          organizationId: taskOrgId,
          userId,
          action: 'recurrence_deactivated',
          fieldName: 'recurrence',
          oldValue: 'active',
          newValue: 'inactive',
          description: 'Recurring task deactivated (soft deleted)',
        },
      });

      res.json({ 
        success: true, 
        message: 'Recurring task deactivated successfully',
        task: { id: task.id, title: task.title, recurrenceActive: false },
      });
    } else {
      res.status(400).json({ error: 'Task is not a parent recurring task' });
    }
  } catch (error: any) {
    console.error('[Soft Delete Recurring Task] Error:', error);
    res.status(500).json({ 
      error: 'Failed to soft delete recurring task',
      message: error.message,
    });
  }
};

/**
 * Restore a soft-deleted recurring task (sets recurrenceActive to true)
 * Admin-only operation
 */
export const restoreRecurringTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.userId;

    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Only admins can restore recurring tasks' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { organizationId: true } },
        department: { select: { organizationId: true } },
        project: { select: { organizationId: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    const orgAccess = await assertRecurringTaskOrgAccess(req, task);
    if (!orgAccess.allowed) {
      res.status(403).json({ error: orgAccess.error });
      return;
    }

    if (!task.parentTaskId && task.recurrenceType && task.recurrenceType !== 'none') {
      const restoreData: {
        recurrenceActive: boolean;
        nextRecurrenceDate?: Date | null;
      } = { recurrenceActive: true };

      if (!task.nextRecurrenceDate && task.startDate && task.recurrenceRule) {
        const rule = parseRecurrenceRule(task.recurrenceRule);
        if (rule) {
          const orgId = resolveTaskOrganizationId(task);
          restoreData.nextRecurrenceDate = await calculateNextRecurrenceDate(
            task.startDate,
            task.recurrenceType,
            rule,
            orgId
          );
        }
      }

      await prisma.task.update({
        where: { id },
        data: restoreData,
      });

      const taskOrgId = resolveTaskOrganizationId(task);

      // Create activity log
      await prisma.taskActivity.create({
        data: {
          taskId: id,
          organizationId: taskOrgId,
          userId,
          action: 'recurrence_activated',
          fieldName: 'recurrence',
          oldValue: 'inactive',
          newValue: 'active',
          description: restoreData.nextRecurrenceDate
            ? 'Recurring task restored with recomputed schedule'
            : 'Recurring task restored (activated)',
        },
      });

      res.json({ 
        success: true, 
        message: 'Recurring task restored successfully',
        task: {
          id: task.id,
          title: task.title,
          recurrenceActive: true,
          nextRecurrenceDate: restoreData.nextRecurrenceDate ?? task.nextRecurrenceDate,
        },
      });
    } else {
      res.status(400).json({ error: 'Task is not a parent recurring task' });
    }
  } catch (error: any) {
    console.error('[Restore Recurring Task] Error:', error);
    res.status(500).json({ 
      error: 'Failed to restore recurring task',
      message: error.message,
    });
  }
};

/**
 * Reset all recurring tasks (soft delete - sets recurrenceActive to false)
 * Admin-only operation
 */
export const resetAllRecurringTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;

    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Only admins can reset recurring tasks' });
      return;
    }

    const { organizationId, global } = recurringBulkOrgScope(req);
    if (!global && !organizationId) {
      res.status(403).json({ error: 'Organization context required for bulk recurring reset' });
      return;
    }

    const orgFilter = global || !organizationId ? {} : { organizationId };

    // Find all parent recurring tasks in scope
    const parentRecurringTasks = await prisma.task.findMany({
      where: {
        parentTaskId: null,
        recurrenceType: { in: ['daily', 'weekly', 'monthly'] },
        ...orgFilter,
      },
      select: { id: true, title: true, recurrenceType: true, recurrenceActive: true },
    });

    // Soft delete parent recurring tasks in scope
    const updateResult = await prisma.task.updateMany({
      where: {
        parentTaskId: null,
        recurrenceType: { in: ['daily', 'weekly', 'monthly'] },
        ...orgFilter,
      },
      data: {
        recurrenceActive: false,
      },
    });

    // Create activity log for each task
    for (const task of parentRecurringTasks) {
      await prisma.taskActivity.create({
        data: {
          taskId: task.id,
          organizationId: organizationId ?? null,
          userId,
          action: 'recurrence_deactivated',
          fieldName: 'recurrence',
          oldValue: 'active',
          newValue: 'inactive',
          description: global
            ? 'Recurring task deactivated via bulk reset (global)'
            : 'Recurring task deactivated via bulk reset',
        },
      });
    }

    res.json({
      success: true,
      message: global
        ? 'All recurring tasks have been soft deleted (deactivated)'
        : 'Organization recurring tasks have been soft deleted (deactivated)',
      scope: global ? 'global' : organizationId,
      summary: {
        tasksDeactivated: updateResult.count,
      },
      deactivatedTasks: parentRecurringTasks.map(t => ({
        id: t.id,
        title: t.title,
        recurrenceType: t.recurrenceType,
        recurrenceActive: false,
      })),
    });
  } catch (error: any) {
    console.error('[Reset Recurring Tasks] Reset operation failed:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to reset recurring tasks',
      message: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
};

/**
 * Force stop recurring tasks in scope — clears recurrence fields on parents and legacy child metadata.
 * Preserves parentTaskId on child instances for recoverability.
 * Admin-only operation
 */
export const forceStopAllRecurringTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.userId;

    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Only admins can force stop recurring tasks' });
      return;
    }

    const { organizationId, global } = recurringBulkOrgScope(req);
    if (!global && !organizationId) {
      res.status(403).json({ error: 'Organization context required for bulk force-stop' });
      return;
    }

    const orgFilter = global || !organizationId ? {} : { organizationId };

    const parentTasks = await prisma.task.findMany({
      where: {
        parentTaskId: null,
        recurrenceType: { in: ['daily', 'weekly', 'monthly'] },
        ...orgFilter,
      },
      select: { id: true, title: true, recurrenceType: true },
    });

    const parentIds = parentTasks.map((t) => t.id);

    const clearParents = await prisma.task.updateMany({
      where: {
        id: { in: parentIds.length > 0 ? parentIds : ['__none__'] },
      },
      data: {
        recurrenceType: null,
        recurrenceRule: null,
        nextRecurrenceDate: null,
        recurrenceActive: false,
      },
    });

    // Clear legacy recurrence metadata cloned onto child rows (keep parentTaskId)
    const clearChildRecurrenceMetadata = await prisma.task.updateMany({
      where: {
        parentTaskId: { in: parentIds.length > 0 ? parentIds : ['__none__'] },
        OR: [
          { recurrenceType: { not: null } },
          { recurrenceRule: { not: null } },
          { nextRecurrenceDate: { not: null } },
        ],
      },
      data: {
        recurrenceType: null,
        recurrenceRule: null,
        nextRecurrenceDate: null,
      },
    });

    const activityLogs = parentTasks.map((task) =>
      prisma.taskActivity.create({
        data: {
          taskId: task.id,
          organizationId: organizationId ?? null,
          userId,
          action: 'recurrence_stopped',
          fieldName: 'recurrence',
          oldValue: task.recurrenceType || 'unknown',
          newValue: 'stopped',
          description: global
            ? 'Recurring task forcefully stopped (global)'
            : 'Recurring task forcefully stopped',
        },
      })
    );

    await Promise.all(activityLogs);

    res.json({
      success: true,
      message: global
        ? 'All recurring tasks in scope have been forcefully stopped'
        : 'Organization recurring tasks have been forcefully stopped',
      scope: global ? 'global' : organizationId,
      warning: 'Recurrence scheduling was cleared. Child instances retain parentTaskId for audit/recovery.',
      summary: {
        parentTasksStopped: parentTasks.length,
        recurrenceFieldsCleared: clearParents.count,
        childRecurrenceMetadataCleared: clearChildRecurrenceMetadata.count,
        activityLogsCreated: parentTasks.length,
      },
    });
  } catch (error: any) {
    console.error('[Force Stop All Recurring Tasks] Operation failed:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to force stop all recurring tasks',
      message: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
};

// Request to change due date
export const requestDueDateChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { newDueDate, reason } = req.body;

    if (!newDueDate) {
      res.status(400).json({ error: 'New due date is required' });
      return;
    }

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true, name: true, email: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check if user is creator - creators can change directly, no need to request
    if (task.creatorId === req.user!.userId) {
      res.status(400).json({ error: 'You are the task creator. You can change the due date directly.' });
      return;
    }

    // Check if task is already overdue - prevent due date change requests
    const now = new Date();
    const todayUTC = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0, 0, 0, 0
    ));

    // Check if task is overdue by status
    if (task.status === 'overdue') {
      res.status(400).json({ 
        error: 'Cannot request due date change for tasks that are already overdue. Please contact the task creator or administrator.' 
      });
      return;
    }

    // Check if task is overdue by due date (even if status hasn't been updated yet)
    if (task.dueDate) {
      const dueDateUTC = new Date(Date.UTC(
        task.dueDate.getUTCFullYear(),
        task.dueDate.getUTCMonth(),
        task.dueDate.getUTCDate(),
        0, 0, 0, 0
      ));
      
      // If due date is before today, task is overdue
      if (dueDateUTC < todayUTC) {
        res.status(400).json({ 
          error: 'Cannot request due date change for tasks that are already overdue. Please contact the task creator or administrator.' 
        });
        return;
      }
    }

    // Check permissions: Only assignee, admin, or approver can request due date change
    const isAssignee = task.assigneeId === req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    
    // Check if user is a pending approver for this task
    const isApprover = await prisma.taskApprover.findFirst({
      where: {
        taskId: id,
        approverUserId: req.user!.userId,
        status: 'pending',
      },
    });

    if (!isAssignee && !isAdmin && !isApprover) {
      res.status(403).json({ 
        error: 'Only task assignee, admin, or pending approver can request due date changes.' 
      });
      return;
    }

    // Parse new due date
    let parsedNewDueDate: Date;
    if (typeof newDueDate === 'string') {
      if (newDueDate.includes('T')) {
        const datePart = newDueDate.split('T')[0];
        const [year, month, day] = datePart.split('-').map(Number);
        parsedNewDueDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      } else {
        const [year, month, day] = newDueDate.split('-').map(Number);
        parsedNewDueDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
      }
    } else {
      const d = new Date(newDueDate);
      const year = d.getUTCFullYear();
      const month = d.getUTCMonth();
      const day = d.getUTCDate();
      parsedNewDueDate = new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
    }

    if (isNaN(parsedNewDueDate.getTime())) {
      res.status(400).json({ error: 'Invalid due date format' });
      return;
    }

    // Check if there's already a pending request
    const existingRequest = await prisma.dueDateChangeRequest.findFirst({
      where: {
        taskId: id,
        status: 'pending',
      },
    });

    if (existingRequest) {
      res.status(400).json({ error: 'A pending due date change request already exists for this task' });
      return;
    }

    // Create the request
    const request = await prisma.dueDateChangeRequest.create({
      data: {
        taskId: id,
        requestedById: req.user!.userId,
        newDueDate: parsedNewDueDate,
        reason: reason || null,
        status: 'pending',
      },
      include: {
        requestedBy: { select: { id: true, name: true, email: true } },
      },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'due_date_change_requested',
        description: `Requested to change due date from ${task.dueDate ? new Date(task.dueDate).toLocaleDateString() : 'N/A'} to ${parsedNewDueDate.toLocaleDateString()}${reason ? `: ${reason}` : ''}`,
        fieldName: 'dueDate',
        oldValue: task.dueDate ? new Date(task.dueDate).toLocaleDateString() : null,
        newValue: parsedNewDueDate.toLocaleDateString(),
      },
    });

    {
      const orgId = req.user?.organizationId ?? null;
      if (!(orgId && (await isMomentumV2Active(orgId)))) {
        await recordMomentumSignal({
          userId: req.user!.userId,
          organizationId: orgId,
          signalType: MomentumSignalTypes.DUE_DATE_REQUESTED,
          sourceType: 'task',
          sourceId: id,
        });
      }
    }

    // Notify creator
    const io = req.app.get('io');
    const requester = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { name: true },
    });
    await createNotification({
      userId: task.creatorId,
      type: NotificationTypes.DUE_DATE_CHANGE_REQUESTED,
      title: 'Due Date Change Requested',
      message: `${requester?.name || 'Someone'} requested to change the due date for "${task.title}" to ${parsedNewDueDate.toLocaleDateString()}`,
      link: `/tasks/${id}`,
      metadata: { taskId: id, requestId: request.id },
    }, io);

    res.status(201).json(request);
  } catch (error: any) {
    console.error('Request due date change error:', error);
    res.status(500).json({ error: 'Failed to create due date change request', details: error.message });
  }
};

// Get due date change requests for a task
export const getDueDateChangeRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    const task = await prisma.task.findUnique({
      where: { id },
      select: { id: true, creatorId: true },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Only creator can see all requests, others can only see their own
    const where: any = { taskId: id };
    if (task.creatorId !== req.user!.userId) {
      where.requestedById = req.user!.userId;
    }

    const requests = await prisma.dueDateChangeRequest.findMany({
      where,
      include: {
        requestedBy: { select: { id: true, name: true, email: true } },
        reviewedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(requests);
  } catch (error: any) {
    console.error('Get due date change requests error:', error);
    res.status(500).json({ error: 'Failed to fetch due date change requests', details: error.message });
  }
};

// Approve due date change request
export const approveDueDateChangeRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, requestId } = req.params;
    const { reviewComment } = req.body;

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        creator: { select: { id: true, name: true, email: true } },
      },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Only creator can approve
    if (task.creatorId !== req.user!.userId) {
      res.status(403).json({ error: 'Only the task creator can approve due date change requests' });
      return;
    }

    const request = await prisma.dueDateChangeRequest.findUnique({
      where: { id: requestId },
      include: {
        requestedBy: { select: { id: true, name: true, email: true } },
      },
    });

    if (!request) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }

    if (request.taskId !== id) {
      res.status(400).json({ error: 'Request does not belong to this task' });
      return;
    }

    if (request.status !== 'pending') {
      res.status(400).json({ error: 'Request has already been processed' });
      return;
    }

    // Update request status
    await prisma.dueDateChangeRequest.update({
      where: { id: requestId },
      data: {
        status: 'approved',
        reviewedById: req.user!.userId,
        reviewedAt: new Date(),
        reviewComment: reviewComment || null,
      },
    });

    // Update task due date
    const oldDueDate = task.dueDate;
    
    // ✅ FIX: If task is overdue and new due date is in the future, reset status
    const updateData: any = {
      dueDate: request.newDueDate,
    };
    
    if (task.status === 'overdue' && request.newDueDate) {
      const now = new Date();
      const nowUTC = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        0, 0, 0, 0
      ));
      
      // Normalize new due date to UTC midnight for comparison
      const newDueDateUTC = new Date(Date.UTC(
        request.newDueDate.getUTCFullYear(),
        request.newDueDate.getUTCMonth(),
        request.newDueDate.getUTCDate(),
        0, 0, 0, 0
      ));
      
      // If new due date is today or in the future, reset status
      if (newDueDateUTC >= nowUTC) {
        // Check activity logs to find previous status, or default to 'open'
        const previousStatusActivity = await prisma.taskActivity.findFirst({
          where: {
            taskId: id,
            fieldName: 'status',
            action: 'status_changed',
            NOT: {
              newValue: 'overdue'
            }
          },
          orderBy: {
            createdAt: 'desc'
          }
        });
        
        // Determine the appropriate status to restore
        let restoredStatus = 'open';
        if (previousStatusActivity && previousStatusActivity.newValue) {
          const previousStatus = previousStatusActivity.newValue;
          if (['open', 'in_progress'].includes(previousStatus)) {
            restoredStatus = previousStatus;
          }
        }
        
        updateData.status = restoredStatus;
      }
    }
    
    await prisma.task.update({
      where: { id },
      data: updateData,
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'due_date_changed',
        description: `Due date changed from ${oldDueDate ? new Date(oldDueDate).toLocaleDateString() : 'N/A'} to ${request.newDueDate.toLocaleDateString()} (approved request from ${request.requestedBy.name})${reviewComment ? `: ${reviewComment}` : ''}`,
        fieldName: 'dueDate',
        oldValue: oldDueDate ? new Date(oldDueDate).toLocaleDateString() : null,
        newValue: request.newDueDate.toLocaleDateString(),
      },
    });

    {
      const orgId = req.user?.organizationId ?? null;
      if (!(orgId && (await isMomentumV2Active(orgId)))) {
        await recordMomentumSignal({
          userId: req.user!.userId,
          organizationId: orgId,
          signalType: MomentumSignalTypes.DUE_DATE_APPROVED,
          sourceType: 'task',
          sourceId: id,
        });
      }
    }

    // Notify requester
    const io = req.app.get('io');
    await createNotification({
      userId: request.requestedById,
      type: NotificationTypes.DUE_DATE_CHANGE_APPROVED,
      title: 'Due Date Change Approved',
      message: `Your request to change the due date for "${task.title}" has been approved`,
      link: `/tasks/${id}`,
      metadata: { taskId: id, requestId: request.id },
    }, io);

    // Due-date requests show in the creator's bucket; drop it now that it's actioned.
    invalidateApprovalBucketForUser(req.user!.userId, req.user!.organizationId);
    invalidateTaskListCachesForOrg(req.user!.organizationId);

    res.json({ message: 'Due date change request approved', task: await prisma.task.findUnique({ where: { id } }) });
  } catch (error: any) {
    console.error('Approve due date change request error:', error);
    res.status(500).json({ error: 'Failed to approve due date change request', details: error.message });
  }
};

// Reject due date change request
export const rejectDueDateChangeRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id, requestId } = req.params;
    const { reviewComment } = req.body;

    const task = await prisma.task.findUnique({
      where: { id },
    });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Only creator can reject
    if (task.creatorId !== req.user!.userId) {
      res.status(403).json({ error: 'Only the task creator can reject due date change requests' });
      return;
    }

    const request = await prisma.dueDateChangeRequest.findUnique({
      where: { id: requestId },
      include: {
        requestedBy: { select: { id: true, name: true, email: true } },
      },
    });

    if (!request) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }

    if (request.taskId !== id) {
      res.status(400).json({ error: 'Request does not belong to this task' });
      return;
    }

    if (request.status !== 'pending') {
      res.status(400).json({ error: 'Request has already been processed' });
      return;
    }

    // Update request status
    await prisma.dueDateChangeRequest.update({
      where: { id: requestId },
      data: {
        status: 'rejected',
        reviewedById: req.user!.userId,
        reviewedAt: new Date(),
        reviewComment: reviewComment || null,
      },
    });

    // Create activity log
    await prisma.taskActivity.create({
      data: {
        taskId: id,
        userId: req.user!.userId,
        action: 'due_date_change_rejected',
        description: `Rejected request to change due date to ${request.newDueDate.toLocaleDateString()} from ${request.requestedBy.name}${reviewComment ? `: ${reviewComment}` : ''}`,
        fieldName: 'dueDate',
        oldValue: null,
        newValue: null,
      },
    });

    // Notify requester
    const io = req.app.get('io');
    await createNotification({
      userId: request.requestedById,
      type: NotificationTypes.DUE_DATE_CHANGE_REJECTED,
      title: 'Due Date Change Rejected',
      message: `Your request to change the due date for "${task.title}" has been rejected${reviewComment ? `: ${reviewComment}` : ''}`,
      link: `/tasks/${id}`,
      metadata: { taskId: id, requestId: request.id },
    }, io);

    // Due-date requests show in the creator's bucket; drop it now that it's actioned.
    invalidateApprovalBucketForUser(req.user!.userId, req.user!.organizationId);
    invalidateTaskListCachesForOrg(req.user!.organizationId);

    res.json({ message: 'Due date change request rejected' });
  } catch (error: any) {
    console.error('Reject due date change request error:', error);
    res.status(500).json({ error: 'Failed to reject due date change request', details: error.message });
  }
};

/**
 * Diagnostic endpoint: Get statistics about tasks with reminders
 */
export const getReminderDiagnostics = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const now = new Date();

    // Count all tasks with reminders enabled
    const allTasksWithReminders = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } }
        ]
      },
      select: {
        id: true,
        title: true,
        reminderType: true,
        reminderFrequency: true,
        nextReminderDate: true,
        reminderStartDate: true,
        reminderEndDate: true,
        reminderAcknowledgedAt: true,
        status: true,
        assigneeId: true,
        reminderCount: true,
        lastReminderSentAt: true
      }
    });

    // Count tasks that should receive reminders now
    // Use same approach as processReminders - query first, then filter in JS
    const tasksWithPastReminders = await prisma.task.findMany({
      where: {
        AND: [
          { reminderType: { not: 'none' } },
          { reminderType: { not: null } }
        ],
        nextReminderDate: { lte: now },
        assigneeId: { not: null }
      },
      select: {
        id: true,
        title: true,
        reminderType: true,
        nextReminderDate: true,
        reminderStartDate: true,
        reminderEndDate: true,
        reminderAcknowledgedAt: true,
        status: true,
        assigneeId: true
      }
    });

    // Filter in JavaScript (same logic as processReminders)
    const filterStats = {
      total: tasksWithPastReminders.length,
      completed: 0,
      startDateFuture: 0,
      endDatePast: 0,
      passed: 0
    };
    
    const tasksNeedingReminders = tasksWithPastReminders.filter(task => {
      // Removed acknowledgment check - reminders should recur until task completion
      // Acknowledgment only marks that specific reminder as seen, doesn't stop future reminders
      
      if (task.status === 'completed') {
        filterStats.completed++;
        return false;
      }
      // Convert to Date objects for comparison
      // If reminderStartDate is missing, use current date as default
      const startDate = task.reminderStartDate ? new Date(task.reminderStartDate) : now;
      const endDate = task.reminderEndDate ? new Date(task.reminderEndDate) : null;
      
      // Compare dates only (ignore time) - if startDate is today or in past, allow
      const startDateOnly = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
      const nowDateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if (startDateOnly > nowDateOnly) {
        filterStats.startDateFuture++;
        return false;
      }
      
      if (endDate) {
        // Compare dates only (ignore time) - if endDate is today or in future, allow
        // End date should be inclusive (reminders can be sent on the end date)
        const endDateOnly = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
        if (endDateOnly < nowDateOnly) {
          filterStats.endDatePast++;
          return false;
        }
      }
      filterStats.passed++;
      return true;
    });
    
    const tasksNeedingRemindersMapped = tasksNeedingReminders.map(t => ({
      id: t.id,
      title: t.title,
      reminderType: t.reminderType,
      nextReminderDate: t.nextReminderDate,
      assigneeId: t.assigneeId,
      status: t.status
    }));

    // Group by reminder type
    const byType = allTasksWithReminders.reduce((acc, task) => {
      const type = task.reminderType || 'unknown';
      acc[type] = (acc[type] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    // Count tasks without nextReminderDate
    const withoutNextDate = allTasksWithReminders.filter(t => !t.nextReminderDate).length;

    // Count tasks without assignee
    const withoutAssignee = allTasksWithReminders.filter(t => !t.assigneeId).length;

    // Count completed tasks
    const completed = allTasksWithReminders.filter(t => t.status === 'completed').length;

    // Count tasks with nextReminderDate in the past
    const pastDue = allTasksWithReminders.filter(t => 
      t.nextReminderDate && new Date(t.nextReminderDate) <= now
    ).length;

    res.json({
      totalTasksWithReminders: allTasksWithReminders.length,
      tasksNeedingRemindersNow: tasksNeedingRemindersMapped.length,
      byReminderType: byType,
      withoutNextReminderDate: withoutNextDate,
      withoutAssignee: withoutAssignee,
      completed: completed,
      pastDue: pastDue,
      details: {
        allTasks: allTasksWithReminders.map(t => ({
          id: t.id,
          title: t.title,
          reminderType: t.reminderType,
          reminderFrequency: t.reminderFrequency,
          nextReminderDate: t.nextReminderDate?.toISOString(),
          reminderStartDate: t.reminderStartDate?.toISOString(),
          reminderEndDate: t.reminderEndDate?.toISOString(),
          hasAssignee: !!t.assigneeId,
          status: t.status,
          reminderCount: t.reminderCount,
          lastReminderSentAt: t.lastReminderSentAt?.toISOString(),
          acknowledged: !!t.reminderAcknowledgedAt
        })),
        needingReminders: tasksNeedingRemindersMapped.map(t => ({
          id: t.id,
          title: t.title,
          reminderType: t.reminderType,
          nextReminderDate: t.nextReminderDate?.toISOString(),
          hasAssignee: !!t.assigneeId,
          status: t.status
        }))
      }
    });
  } catch (error: any) {
    console.error('Get reminder diagnostics error:', error);
    res.status(500).json({ error: 'Failed to get reminder diagnostics', details: error.message });
  }
};

// Get tasks needing approval management (admin only)
export const getTasksNeedingApprovalManagement = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only admins can access this endpoint' });
      return;
    }

    const { includeCompleted } = req.query;
    
    // Build organization filter for admin
    let orgTaskFilter: any = {};
    try {
      orgTaskFilter = await buildTaskOrganizationFilter(req);
    } catch (filterError: any) {
      console.error('[Approval Management] Error building org filter:', filterError);
      // Continue without org filter if it fails
    }

    // Build base where clause (skip 360 — auto-managed via forward path)
    const baseWhere: any = {
      approvalType: { notIn: ['none', '360'] },
      ...(includeCompleted !== 'true' ? { status: { not: 'completed' } } : {}),
    };

    // Add organization filter if available
    if (Object.keys(orgTaskFilter).length > 0) {
      baseWhere.AND = baseWhere.AND || [];
      baseWhere.AND.push(orgTaskFilter);
    }
    
    // Rejected tasks are waiting on the assignee, not on a missing approver.
    const tasksWithoutApprovers = await prisma.task.findMany({
      where: {
        ...baseWhere,
        status: includeCompleted === 'true'
          ? { notIn: ['rejected', 'changes_requested'] }
          : { notIn: ['completed', 'rejected', 'changes_requested'] },
        requiresResubmission: false,
        approvers: { none: {} },
      },
      include: {
        creator: { select: { id: true, name: true, email: true, active: true } },
        assignee: { select: { id: true, name: true, email: true, active: true } },
        department: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Get tasks with inactive approvers
    // First, get all pending approvers and check their users separately
    // This avoids Prisma errors when approver is null (deleted users)
    const pendingApprovers = await prisma.taskApprover.findMany({
      where: {
        status: 'pending',
      },
      select: {
        taskId: true,
        approverUserId: true,
      },
    });

    // Get unique approver user IDs (filter out nulls)
    const approverUserIds = [...new Set(pendingApprovers.map(a => a.approverUserId).filter(Boolean))];

    // Check which users are inactive
    const inactiveUsers = approverUserIds.length > 0 ? await prisma.user.findMany({
      where: {
        id: { in: approverUserIds },
        active: false,
      },
      select: {
        id: true,
      },
    }) : [];

    const inactiveUserIds = new Set(inactiveUsers.map(u => u.id));

    // Get task IDs with inactive approvers
    const taskIdsWithInactiveApprovers = [
      ...new Set(
        pendingApprovers
          .filter((record) => record.approverUserId && inactiveUserIds.has(record.approverUserId))
          .map((record) => record.taskId)
      ),
    ];

    const tasksWithInactiveApprovers =
      taskIdsWithInactiveApprovers.length > 0
        ? await prisma.task.findMany({
            where: {
              id: { in: taskIdsWithInactiveApprovers },
              ...baseWhere,
            },
            include: {
              creator: { select: { id: true, name: true, email: true, active: true } },
              assignee: { select: { id: true, name: true, email: true, active: true } },
              department: { select: { id: true, name: true } },
              approvers: {
                include: {
                  approver: { select: { id: true, name: true, email: true, active: true } },
                },
                orderBy: { levelOrder: 'asc' },
              },
            },
            orderBy: { createdAt: 'desc' },
          })
        : [];

    // Get tasks stuck in approval (pending for too long)
    // Use task creation date instead of approver createdAt (which might not exist)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    
    const stuckApprovals = await prisma.task.findMany({
      where: {
        ...baseWhere,
        status: 'pending_approval',
        createdAt: { lte: thirtyDaysAgo },
        approvers: {
          some: {
            status: 'pending',
          },
        },
      },
      include: {
        creator: { select: { id: true, name: true, email: true, active: true } },
        assignee: { select: { id: true, name: true, email: true, active: true } },
        department: { select: { id: true, name: true } },
        approvers: {
          include: {
            approver: { select: { id: true, name: true, email: true, active: true } },
          },
          orderBy: { levelOrder: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    res.json({
      tasksWithoutApprovers,
      tasksWithInactiveApprovers,
      stuckApprovals,
      summary: {
        noApprovers: tasksWithoutApprovers.length,
        inactiveApprovers: tasksWithInactiveApprovers.length,
        stuckApprovals: stuckApprovals.length,
      },
    });
  } catch (error: any) {
    console.error('Get tasks needing approval management error:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ 
      error: 'Failed to fetch tasks', 
      details: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined,
    });
  }
};

// Replace user in tasks (Admin only)
export const replaceUserInTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only admins can replace users' });
      return;
    }

    const { oldUserId, newUserId, replaceType } = req.body; // replaceType: 'assignee' | 'creator' | 'both'

    if (!oldUserId || !newUserId) {
      res.status(400).json({ error: 'oldUserId and newUserId are required' });
      return;
    }

    if (oldUserId === newUserId) {
      res.status(400).json({ error: 'Old and new user cannot be the same' });
      return;
    }

    // Verify users exist
    const [oldUser, newUser] = await Promise.all([
      prisma.user.findUnique({ where: { id: oldUserId } }),
      prisma.user.findUnique({ where: { id: newUserId } }),
    ]);

    if (!oldUser || !newUser) {
      res.status(404).json({ error: 'One or both users not found' });
      return;
    }

    if (!newUser.active) {
      res.status(400).json({ error: 'New user must be active' });
      return;
    }

    const updates: any = {};
    let updateCount = 0;

    // ── Task-level replacements ──

    // Replace task assignee
    if (replaceType === 'assignee' || replaceType === 'both') {
      const assigneeTasks = await prisma.task.updateMany({
        where: { assigneeId: oldUserId },
        data: { assigneeId: newUserId },
      });
      updateCount += assigneeTasks.count;
      updates.assigneeTasks = assigneeTasks.count;
    }

    // Replace task creator
    if (replaceType === 'creator' || replaceType === 'both') {
      const creatorTasks = await prisma.task.updateMany({
        where: { creatorId: oldUserId },
        data: { creatorId: newUserId },
      });
      updateCount += creatorTasks.count;
      updates.creatorTasks = creatorTasks.count;
    }

    // ── Subtask-level replacements ──

    // Replace subtask assignee
    if (replaceType === 'assignee' || replaceType === 'both') {
      const subtaskAssignees = await prisma.subtask.updateMany({
        where: { assigneeId: oldUserId },
        data: { assigneeId: newUserId },
      });
      updateCount += subtaskAssignees.count;
      updates.subtaskAssignees = subtaskAssignees.count;
    }

    // Replace subtask creator
    if (replaceType === 'creator' || replaceType === 'both') {
      const subtaskCreators = await prisma.subtask.updateMany({
        where: { createdById: oldUserId },
        data: { createdById: newUserId },
      });
      updateCount += subtaskCreators.count;
      updates.subtaskCreators = subtaskCreators.count;
    }

    // ── Checklist-level replacements (always replace) ──

    // Replace task checklist item assignees
    const checklistAssignees = await prisma.checklistItem.updateMany({
      where: { assigneeId: oldUserId },
      data: { assigneeId: newUserId },
    });
    updateCount += checklistAssignees.count;
    updates.checklistAssignees = checklistAssignees.count;

    // Replace subtask checklist item assignees
    const subtaskChecklistAssignees = await prisma.subtaskChecklistItem.updateMany({
      where: { assigneeId: oldUserId },
      data: { assigneeId: newUserId },
    });
    updateCount += subtaskChecklistAssignees.count;
    updates.subtaskChecklistAssignees = subtaskChecklistAssignees.count;

    // Replace subtask checklist item creators
    if (replaceType === 'creator' || replaceType === 'both') {
      const subtaskChecklistCreators = await prisma.subtaskChecklistItem.updateMany({
        where: { createdById: oldUserId },
        data: { createdById: newUserId },
      });
      updateCount += subtaskChecklistCreators.count;
      updates.subtaskChecklistCreators = subtaskChecklistCreators.count;
    }

    // ── Document-level replacements ──

    // Replace document creator
    if (replaceType === 'creator' || replaceType === 'both') {
      const documentCreators = await prisma.document.updateMany({
        where: { createdById: oldUserId },
        data: { createdById: newUserId },
      });
      updateCount += documentCreators.count;
      updates.documentCreators = documentCreators.count;
    }

    // Replace document approvers (always replace)
    const documentApprovers = await prisma.documentApprover.updateMany({
      where: { approverUserId: oldUserId },
      data: { approverUserId: newUserId },
    });
    updateCount += documentApprovers.count;
    updates.documentApprovers = documentApprovers.count;

    // ── Activity logs ──

    // Create activity log for affected tasks (limit to avoid too many logs)
    const affectedTasks = await prisma.task.findMany({
      where: {
        OR: [
          ...(replaceType === 'assignee' || replaceType === 'both' ? [{ assigneeId: newUserId }] : []),
          ...(replaceType === 'creator' || replaceType === 'both' ? [{ creatorId: newUserId }] : []),
        ],
      },
      select: { id: true },
      take: 100, // Limit to avoid too many logs
    });

    if (affectedTasks.length > 0) {
      await prisma.taskActivity.createMany({
        data: affectedTasks.map(task => ({
          taskId: task.id,
          userId: req.user!.userId,
          action: 'user_replaced',
          fieldName: replaceType,
          oldValue: oldUser.name,
          newValue: newUser.name,
          description: `Admin transferred ownership from ${oldUser.name} to ${newUser.name} (${replaceType}) — includes tasks, subtasks, checklists & documents`,
        })),
      });
    }

    res.json({
      message: 'Ownership transferred successfully across tasks, subtasks, checklists & documents',
      updates,
      totalUpdated: updateCount,
    });
  } catch (error: any) {
    console.error('Replace user in tasks error:', error);
    res.status(500).json({ error: 'Failed to replace user', details: error.message });
  }
};

// Replace user in approvals (Admin only)
export const replaceUserInApprovals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only admins can replace approvers' });
      return;
    }

    const { oldUserId, newUserId, taskId } = req.body; // taskId is optional - if provided, only replace in that task

    if (!oldUserId || !newUserId) {
      res.status(400).json({ error: 'oldUserId and newUserId are required' });
      return;
    }

    if (oldUserId === newUserId) {
      res.status(400).json({ error: 'Old and new user cannot be the same' });
      return;
    }

    // Verify users exist
    const [oldUser, newUser] = await Promise.all([
      prisma.user.findUnique({ where: { id: oldUserId } }),
      prisma.user.findUnique({ where: { id: newUserId } }),
    ]);

    if (!oldUser || !newUser) {
      res.status(404).json({ error: 'One or both users not found' });
      return;
    }

    if (!newUser.active) {
      res.status(400).json({ error: 'New user must be active' });
      return;
    }

    const where: any = {
      approverUserId: oldUserId,
    };

    if (taskId) {
      where.taskId = taskId;
    }

    // Replace approvers
    const approversUpdated = await prisma.taskApprover.updateMany({
      where,
      data: { approverUserId: newUserId },
    });

    // Create activity logs for affected tasks
    const affectedTasks = await prisma.taskApprover.findMany({
      where: { approverUserId: newUserId, ...(taskId ? { taskId } : {}) },
      select: { taskId: true },
      distinct: ['taskId'],
    });

    if (affectedTasks.length > 0) {
      await prisma.taskActivity.createMany({
        data: affectedTasks.map(({ taskId }) => ({
          taskId,
          userId: req.user!.userId,
          action: 'approver_replaced',
          fieldName: 'approver',
          oldValue: oldUser.name,
          newValue: newUser.name,
          description: `Admin replaced approver ${oldUser.name} with ${newUser.name}`,
        })),
      });
    }

    res.json({
      message: 'User replaced successfully in approvals',
      approversUpdated: approversUpdated.count,
      tasksAffected: affectedTasks.length,
    });
  } catch (error: any) {
    console.error('Replace user in approvals error:', error);
    res.status(500).json({ error: 'Failed to replace approver', details: error.message });
  }
};

// Get inactive users with their task/approval counts
export const getInactiveUsersWithCounts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Only admins can access this endpoint' });
      return;
    }

    const inactiveUsers = await prisma.user.findMany({
      where: { active: false },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: { select: { id: true, name: true } },
      },
    });

    const usersWithCounts = await Promise.all(
      inactiveUsers.map(async (user) => {
        const [assigneeTasks, creatorTasks, approverCount, subtaskAssignee, subtaskCreator, checklistAssignee, documentCreator] = await Promise.all([
          prisma.task.count({ where: { assigneeId: user.id } }),
          prisma.task.count({ where: { creatorId: user.id } }),
          prisma.taskApprover.count({ where: { approverUserId: user.id, status: 'pending' } }),
          prisma.subtask.count({ where: { assigneeId: user.id } }),
          prisma.subtask.count({ where: { createdById: user.id } }),
          prisma.checklistItem.count({ where: { assigneeId: user.id } }),
          prisma.document.count({ where: { createdById: user.id } }),
        ]);

        return {
          ...user,
          counts: {
            assignedTasks: assigneeTasks,
            createdTasks: creatorTasks,
            pendingApprovals: approverCount,
            subtaskAssignee,
            subtaskCreator,
            checklistAssignee,
            documentCreator,
          },
        };
      })
    );

    res.json(usersWithCounts);
  } catch (error: any) {
    console.error('Get inactive users error:', error);
    res.status(500).json({ error: 'Failed to fetch inactive users', details: error.message });
  }
};

/**
 * POST /api/tasks/:id/duplicate
 * Duplicate a task (and optionally its subtasks) to the same or different project
 */
export const duplicateTask = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      projectId,        // Target project ID (optional, defaults to same project)
      folderId,         // Target folder ID (optional)
      includeSubtasks = true,  // Whether to copy subtasks
      resetDates = false,      // Whether to clear start/due dates
      resetStatus = true,      // Whether to reset status to 'open'
    } = req.body;

    const userId = req.user!.userId;
    const organizationId = req.user!.organizationId;

    // Fetch the original task with all related data
    const originalTask = await prisma.task.findUnique({
      where: { id },
      include: {
        approvers: {
          orderBy: { levelOrder: 'asc' },
        },
        checklistItems: {
          orderBy: { createdAt: 'asc' },
        },
        subtasks: includeSubtasks ? {
          include: {
            checklistItems: {
              orderBy: { orderIndex: 'asc' },
            },
          },
          orderBy: { orderIndex: 'asc' },
        } : false,
        project: {
          select: { id: true, name: true },
        },
        folder: {
          select: { id: true, name: true },
        },
      },
    });

    if (!originalTask) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Check access to original task
    const accessCheck = await checkTaskAccess(req, id);
    if (!accessCheck.hasAccess) {
      res.status(403).json({ 
        error: accessCheck.reason || 'Access denied' 
      });
      return;
    }

    // Validate target project if provided
    let targetProjectId = originalTask.projectId;
    let targetFolderId = originalTask.folderId;

    if (projectId) {
      const targetProject = await prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, organizationId: true },
      });

      if (!targetProject) {
        res.status(404).json({ error: 'Target project not found' });
        return;
      }

      if (targetProject.organizationId !== organizationId) {
        res.status(403).json({ error: 'Target project belongs to a different organization' });
        return;
      }

      targetProjectId = projectId;

      // Validate folder if provided
      if (folderId) {
        const targetFolder = await prisma.taskFolder.findUnique({
          where: { id: folderId },
          select: { id: true, projectId: true },
        });

        if (!targetFolder) {
          res.status(404).json({ error: 'Target folder not found' });
          return;
        }

        if (targetFolder.projectId !== targetProjectId) {
          res.status(400).json({ error: 'Target folder does not belong to the target project' });
          return;
        }

        targetFolderId = folderId;
      } else {
        // If project changed but no folder specified, clear folder
        targetFolderId = null;
      }
    }

    // Calculate smart relative due date if resetDates is false
    const calculateNewDueDate = (): Date | null => {
      if (resetDates || !originalTask.dueDate || !originalTask.createdAt) {
        return null;
      }

      const daysOffset = differenceInDays(originalTask.dueDate, originalTask.createdAt);
      const today = new Date();
      const newDueDate = addDays(today, daysOffset);

      // If calculated date is in the past, clear it
      if (newDueDate < today) {
        return null;
      }

      // Cap at 180 days (6 months) if offset is too large
      if (daysOffset > 180) {
        return addDays(today, 180);
      }

      return newDueDate;
    };

    // Calculate smart relative start date if resetDates is false
    const calculateNewStartDate = (): Date | null => {
      if (resetDates || !originalTask.startDate || !originalTask.createdAt) {
        return null;
      }

      const daysOffset = differenceInDays(originalTask.startDate, originalTask.createdAt);
      const today = new Date();
      const newStartDate = addDays(today, daysOffset);

      // If calculated date is in the past, clear it
      if (newStartDate < today) {
        return null;
      }

      // Cap at 180 days if offset is too large
      if (daysOffset > 180) {
        return addDays(today, 180);
      }

      return newStartDate;
    };

    // Use transaction to ensure all-or-nothing duplication
    const duplicatedTask = await prisma.$transaction(async (tx) => {
      // Create the duplicated task
      // Build task data object, omitting undefined/null optional fields to avoid Prisma validation issues
      const taskData: any = {
        title: `${originalTask.title} (Copy)`,
        description: originalTask.description,
        creatorId: userId,
        // Track B dual-write: the copy stays in the original task's tenant.
        organizationId: originalTask.organizationId ?? organizationId ?? null,
        approvalType: originalTask.approvalType,
        status: resetStatus ? 'open' : originalTask.status,
        recurrenceActive: false,
        reminderCount: 0,
        // duplicatedFromTaskId: id,  // TODO: Re-enable after Prisma client recognizes this field
      };

      // Add optional fields only if they have values
      if (originalTask.assigneeType) taskData.assigneeType = originalTask.assigneeType;
      if (originalTask.assigneeId) taskData.assigneeId = originalTask.assigneeId;
      if (originalTask.departmentId) taskData.departmentId = originalTask.departmentId;
      if (targetProjectId) taskData.projectId = targetProjectId;
      if (targetFolderId) taskData.folderId = targetFolderId;
      if (originalTask.amount) taskData.amount = originalTask.amount;
      if (originalTask.approvalTemplateId) taskData.approvalTemplateId = originalTask.approvalTemplateId;
      if (!resetStatus && originalTask.statusId) taskData.statusId = originalTask.statusId;
      if (originalTask.priority) taskData.priority = originalTask.priority;
      if (originalTask.flagId) taskData.flagId = originalTask.flagId;
      
      const newStartDate = calculateNewStartDate();
      if (newStartDate) taskData.startDate = newStartDate;
      
      const newDueDate = calculateNewDueDate();
      if (newDueDate) taskData.dueDate = newDueDate;

      const newTask = await tx.task.create({
        data: taskData,
      });

      // Copy approvers (reset their status to pending)
      if (originalTask.approvers.length > 0) {
        await tx.taskApprover.createMany({
          data: originalTask.approvers.map((approver) => ({
            taskId: newTask.id,
            organizationId: newTask.organizationId, // Track B dual-write
            levelOrder: approver.levelOrder,
            approverUserId: approver.approverUserId,
            status: 'pending',
            actionAt: null,
          })),
        });
      }

      // Copy checklist items
      if (originalTask.checklistItems.length > 0) {
        await tx.checklistItem.createMany({
          data: originalTask.checklistItems.map((item) => ({
            taskId: newTask.id,
            organizationId: newTask.organizationId, // Track B dual-write
            userId: userId, // Current user becomes the creator
            assigneeId: item.assigneeId,
            title: item.title,
            description: item.description,
            completed: false, // Reset completion status
            completedAt: null,
            completedBy: null,
            // Note: ChecklistItem doesn't have orderIndex field
          })),
        });
      }

      // Copy subtasks if requested
      if (includeSubtasks && originalTask.subtasks.length > 0) {
        for (const originalSubtask of originalTask.subtasks) {
          // Calculate subtask dates
          let subtaskStartDate: Date | null = null;
          let subtaskDueDate: Date | null = null;

          if (!resetDates && originalSubtask.startDate && originalSubtask.createdAt) {
            const daysOffset = differenceInDays(originalSubtask.startDate, originalSubtask.createdAt);
            const today = new Date();
            const newStartDate = addDays(today, daysOffset);
            if (newStartDate >= today && daysOffset <= 180) {
              subtaskStartDate = newStartDate;
            }
          }

          if (!resetDates && originalSubtask.dueDate && originalSubtask.createdAt) {
            const daysOffset = differenceInDays(originalSubtask.dueDate, originalSubtask.createdAt);
            const today = new Date();
            const newDueDate = addDays(today, daysOffset);
            if (newDueDate >= today && daysOffset <= 180) {
              subtaskDueDate = newDueDate;
            }
          }

          const newSubtask = await tx.subtask.create({
            data: {
              parentTaskId: newTask.id,
              title: originalSubtask.title,
              description: originalSubtask.description,
              status: 'pending', // Reset to pending
              priority: originalSubtask.priority,
              assigneeId: originalSubtask.assigneeId,
              createdById: userId,
              organizationId: organizationId || undefined,
              startDate: subtaskStartDate,
              dueDate: subtaskDueDate,
              estimatedHours: originalSubtask.estimatedHours,
              actualHours: null, // Reset actual hours
              orderIndex: originalSubtask.orderIndex,
              completedAt: null, // Reset completion
            },
          });

          // Copy subtask checklist items
          // Type guard: check if checklistItems exists and is an array (it will when includeSubtasks is true)
          const subtaskChecklistItems = 'checklistItems' in originalSubtask 
            ? (originalSubtask as any).checklistItems 
            : null;
          
          if (subtaskChecklistItems && Array.isArray(subtaskChecklistItems) && subtaskChecklistItems.length > 0) {
            await tx.subtaskChecklistItem.createMany({
              data: subtaskChecklistItems.map((item: {
                id: string;
                assigneeId: string | null;
                title: string;
                description: string | null;
                orderIndex: number;
              }) => ({
                subtaskId: newSubtask.id,
                createdById: userId,
                assigneeId: item.assigneeId,
                title: item.title,
                description: item.description,
                completed: false, // Reset completion
                completedAt: null,
                completedBy: null,
                orderIndex: item.orderIndex,
              })),
            });
          }
        }
      }

      // Fetch the created task with relations for response
      return await tx.task.findUnique({
        where: { id: newTask.id },
        include: {
          creator: { select: { id: true, name: true, email: true } },
          assignee: { select: { id: true, name: true, email: true } },
          department: { select: { id: true, name: true } },
          project: { select: { id: true, name: true } },
          folder: { select: { id: true, name: true } },
          // duplicatedFromTask: {
          //   select: { id: true, title: true },
          // },  // TODO: Re-enable after Prisma client recognizes duplicatedFromTaskId
          approvers: {
            include: {
              approver: { select: { id: true, name: true, email: true } },
            },
            orderBy: { levelOrder: 'asc' },
          },
          checklistItems: {
            include: {
              assignee: { select: { id: true, name: true, email: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
          subtasks: includeSubtasks ? {
            include: {
              assignee: { select: { id: true, name: true, email: true } },
              checklistItems: {
                orderBy: { orderIndex: 'asc' },
              },
            },
            orderBy: { orderIndex: 'asc' },
          } : false,
        },
      });
    });

    res.status(201).json({
      message: 'Task duplicated successfully',
      task: duplicatedTask,
    });
  } catch (error: any) {
    console.error('Error duplicating task:', error);
    res.status(500).json({ 
      error: 'Failed to duplicate task',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};

/**
 * Cleanup duplicate recurring task instances created today
 * Admin-only operation
 * Removes duplicate instances that were created due to server restarts
 */
export const cleanupDuplicateInstances = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminCheck = await requireRecurringAdmin(req);
    if (!adminCheck.allowed) {
      res.status(403).json({ error: adminCheck.error || 'Access denied: Admin only' });
      return;
    }

    const { organizationId, global } = recurringBulkOrgScope(req);
    if (!global && !organizationId) {
      res.status(403).json({ error: 'Organization context required for duplicate cleanup' });
      return;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Find recurring task instances created today in scope
    const instancesCreatedToday = await prisma.task.findMany({
      where: {
        parentTaskId: { not: null },
        createdAt: {
          gte: today,
          lt: tomorrow,
        },
        ...(global || !organizationId ? {} : { organizationId }),
      },
      select: {
        id: true,
        parentTaskId: true,
        startDate: true,
        createdAt: true,
        title: true,
      },
      orderBy: {
        createdAt: 'asc', // Oldest first
      },
    });

    if (instancesCreatedToday.length === 0) {
      res.json({
        success: true,
        message: 'No duplicate instances found created today',
        deleted: 0,
        kept: 0,
        details: [],
      });
      return;
    }

    // Group by parentTaskId + startDate (normalized to date only)
    const groups = new Map<string, typeof instancesCreatedToday>();
    
    for (const instance of instancesCreatedToday) {
      if (!instance.parentTaskId || !instance.startDate) continue;
      
      // Normalize startDate to date only (ignore time)
      const startDate = new Date(instance.startDate);
      startDate.setHours(0, 0, 0, 0);
      const key = `${instance.parentTaskId}_${startDate.toISOString().split('T')[0]}`;
      
      if (!groups.has(key)) {
        groups.set(key, []);
      }
      groups.get(key)!.push(instance);
    }

    let deletedCount = 0;
    let keptCount = 0;
    const details: Array<{
      parentTaskId: string;
      startDate: string;
      kept: string;
      deleted: string[];
    }> = [];

    // Process each group
    for (const [key, instances] of groups.entries()) {
      if (instances.length <= 1) {
        // No duplicates in this group
        keptCount += instances.length;
        continue;
      }

      // Keep the first one (oldest createdAt), delete the rest
      const [keepInstance, ...duplicates] = instances;
      keptCount++;
      deletedCount += duplicates.length;

      // Delete duplicate instances and their related records
      for (const duplicate of duplicates) {
        await prisma.$transaction(async (tx) => {
          // Delete related records
          await tx.taskNode.deleteMany({ where: { taskId: duplicate.id } });
          await tx.taskApprover.deleteMany({ where: { taskId: duplicate.id } });
          await tx.comment.deleteMany({ where: { taskId: duplicate.id } });
          await tx.attachment.deleteMany({ where: { taskId: duplicate.id } });
          await tx.checklistItem.deleteMany({ where: { taskId: duplicate.id } });
          await tx.taskActivity.deleteMany({ where: { taskId: duplicate.id } });
          
          // Delete the task instance
          await tx.task.delete({
            where: { id: duplicate.id },
          });
        });
      }

      details.push({
        parentTaskId: keepInstance.parentTaskId!,
        startDate: keepInstance.startDate!.toISOString().split('T')[0],
        kept: keepInstance.id,
        deleted: duplicates.map(d => d.id),
      });
    }

    res.json({
      success: true,
      message: `Cleanup complete. Deleted ${deletedCount} duplicate instance(s), kept ${keptCount} instance(s).`,
      deleted: deletedCount,
      kept: keptCount,
      totalFound: instancesCreatedToday.length,
      groupsProcessed: groups.size,
      details,
    });
  } catch (error: any) {
    console.error('Cleanup duplicate instances error:', error);
    res.status(500).json({ 
      error: 'Failed to cleanup duplicate instances',
      message: error.message 
    });
  }
};
