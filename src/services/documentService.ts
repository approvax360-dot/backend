import prisma from '../database';
import { Document, AgendaItem } from '@prisma/client';
import { resolveInheritedTaskId } from './carryForwardService';

/**
 * Phase 1: Compute readiness of an action item for task creation.
 * An action item is "task-ready" only if: title + assignee + dueDate + reportTo (approver).
 */
export type ActionItemReadiness =
  | 'ready'
  | 'missing_assignee'
  | 'missing_due_date'
  | 'missing_approver'
  | 'missing_title'
  | 'not_action_item'
  | 'auto_create_disabled'
  | 'task_already_exists';

export const computeActionItemReadiness = (item: AgendaItem): ActionItemReadiness => {
  if (item.category !== 'action_item') return 'not_action_item';
  if (item.autoCreateTask === false) return 'auto_create_disabled';
  if (item.taskId) return 'task_already_exists';
  if (!item.title || !item.title.trim()) return 'missing_title';
  if (!item.assignedToId) return 'missing_assignee';
  if (!item.dueDate) return 'missing_due_date';
  if (!item.reportToId) return 'missing_approver';
  return 'ready';
};

/**
 * Create a task from an action item in a MOM document
 */
export const createTaskFromActionItem = async (
  agendaItem: AgendaItem,
  document: Document,
  userId: string
): Promise<any> => {
  // Phase 1: enforce strict readiness before task creation.
  const readiness = computeActionItemReadiness(agendaItem);
  if (readiness !== 'ready' && readiness !== 'task_already_exists') {
    return null;
  }

  if (agendaItem.autoCreateTask === false) {
    return null;
  }

  // CHECK: If a task already exists for this agenda item, return it instead of creating a new one
  if (agendaItem.taskId) {
    // Task already exists, fetch and return it
    const existingTask = await prisma.task.findUnique({
      where: { id: agendaItem.taskId },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
        department: true,
        project: { select: { id: true, name: true, color: true } },
      },
    });
    
    if (existingTask) {
      console.log(`Task ${existingTask.id} already exists for agenda item ${agendaItem.id}, skipping creation`);
      return existingTask;
    }
  }

  // Additional safeguard: Check if a task with this sourceAgendaItemId already exists
  const existingTaskBySource = await prisma.task.findFirst({
    where: {
      sourceAgendaItemId: agendaItem.id,
    },
  });

  if (existingTaskBySource) {
    console.log(`Task ${existingTaskBySource.id} already exists for agenda item ${agendaItem.id} via sourceAgendaItemId, updating agenda item link`);
    
    // Update agenda item to link to existing task
    await prisma.agendaItem.update({
      where: { id: agendaItem.id },
      data: { taskId: existingTaskBySource.id },
    });
    
    return existingTaskBySource;
  }

  // Reuse task from carry-forward chain (same canonical action across meetings)
  if (agendaItem.carriedFromAgendaItemId) {
    const inheritedTaskId = await resolveInheritedTaskId(agendaItem.carriedFromAgendaItemId);
    if (inheritedTaskId) {
      const inheritedTask = await prisma.task.findUnique({
        where: { id: inheritedTaskId },
        include: {
          creator: { select: { id: true, name: true, email: true } },
          assignee: { select: { id: true, name: true, email: true } },
          department: true,
          project: { select: { id: true, name: true, color: true } },
        },
      });
      if (inheritedTask) {
        await prisma.agendaItem.update({
          where: { id: agendaItem.id },
          data: { taskId: inheritedTaskId },
        });
        return inheritedTask;
      }
    }
  }

  // Get document with department info
  const docWithDept = await prisma.document.findUnique({
    where: { id: document.id },
    select: {
      departmentId: true,
      projectId: true,
      // Track B dual-write: derive tenant scope (project org preferred, per blueprint).
      project: { select: { organizationId: true } },
      department: { select: { organizationId: true } },
    },
  });

  // Resolve org: project → department → creating user (fallback).
  let resolvedOrganizationId: string | null =
    docWithDept?.project?.organizationId ?? docWithDept?.department?.organizationId ?? null;
  if (!resolvedOrganizationId) {
    const creator = await prisma.user.findUnique({
      where: { id: userId },
      select: { organizationId: true },
    });
    resolvedOrganizationId = creator?.organizationId ?? null;
  }

  // Parse due date
  let parsedDueDate: Date | null = null;
  if (agendaItem.dueDate) {
    parsedDueDate = new Date(agendaItem.dueDate);
  }

  // Determine approval type: 'specific' if reportToId exists, otherwise '360'
  const approvalType = agendaItem.reportToId ? 'specific' : '360';

  // Create task with MOM context
  const task = await prisma.task.create({
    data: {
      title: agendaItem.title,
      description: `Action item from MOM: ${document.title}\n\n${agendaItem.description || ''}`,
      creatorId: userId,
      organizationId: resolvedOrganizationId, // Track B dual-write
      assigneeId: agendaItem.assignedToId,
      dueDate: parsedDueDate,
      startDate: document.meetingDate || new Date(),
      status: 'open',
      approvalType,
      departmentId: docWithDept?.departmentId || null,
      projectId: docWithDept?.projectId || null,
      // Link back to MOM
      sourceDocumentId: document.id,
      sourceAgendaItemId: agendaItem.id,
    },
  });

  // Create approver if reportToId is specified
  if (agendaItem.reportToId && approvalType === 'specific') {
    // Check if approver already exists to prevent duplicates
    const existingApprover = await prisma.taskApprover.findFirst({
      where: {
        taskId: task.id,
        approverUserId: agendaItem.reportToId,
      },
    });

    if (!existingApprover) {
      await prisma.taskApprover.create({
        data: {
          taskId: task.id,
          organizationId: resolvedOrganizationId, // Track B dual-write
          levelOrder: 1,
          approverUserId: agendaItem.reportToId,
          status: 'pending',
        },
      });
    }
  }

  // Update agenda item with task link
  await prisma.agendaItem.update({
    where: { id: agendaItem.id },
    data: { taskId: task.id },
  });

  return task;
};

/**
 * Create tasks for all MOM action items. Per-item try/catch so one failure does not block others.
 * Idempotent: createTaskFromActionItem skips items that already have a task.
 *
 * Phase 1 changes:
 *  - Enforce readiness (assignee + dueDate + approver/reportTo).
 *  - Return per-item skipReasons so the UI can surface "missing approver", etc.
 */
export async function createTasksFromMOMActionItems(
  documentId: string,
  creatorUserId: string
): Promise<{
  created: number;
  skipped: number;
  errors: Array<{ agendaItemId: string; title: string; message: string }>;
  skipReasons?: Array<{ agendaItemId: string; title: string; reason: ActionItemReadiness }>;
}> {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: { agendaItems: true },
  });
  if (!document) {
    console.error(`[MOM Tasks] Document ${documentId} not found`);
    return { created: 0, skipped: 0, errors: [{ agendaItemId: '', title: '', message: 'Document not found' }] };
  }

  const actionItems = document.agendaItems.filter((ai) => ai.category === 'action_item');
  console.log(
    `[MOM Tasks] Document "${document.title}" (${documentId}): ${document.agendaItems.length} total, ${actionItems.length} action items`
  );

  let created = 0;
  let skipped = 0;
  const errors: Array<{ agendaItemId: string; title: string; message: string }> = [];
  const skipReasons: Array<{ agendaItemId: string; title: string; reason: ActionItemReadiness }> = [];

  for (const agendaItem of actionItems) {
    const readiness = computeActionItemReadiness(agendaItem);
    if (readiness !== 'ready' && readiness !== 'task_already_exists') {
      skipped++;
      skipReasons.push({ agendaItemId: agendaItem.id, title: agendaItem.title, reason: readiness });
      continue;
    }

    try {
      const task = await createTaskFromActionItem(agendaItem, document, creatorUserId);
      if (task && !agendaItem.taskId) {
        created++;
        console.log(`[MOM Tasks] Created task "${task.id}" for action item "${agendaItem.title}"`);
      } else {
        skipped++;
        skipReasons.push({ agendaItemId: agendaItem.id, title: agendaItem.title, reason: 'task_already_exists' });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[MOM Tasks] Failed for "${agendaItem.title}" (${agendaItem.id}):`, message);
      errors.push({ agendaItemId: agendaItem.id, title: agendaItem.title, message });
    }
  }

  console.log(
    `[MOM Tasks] Result: ${created} created, ${skipped} skipped, ${errors.length} errors. Skip reasons: ${JSON.stringify(skipReasons)}`
  );
  return { created, skipped, errors, skipReasons };
}

/**
 * Phase 2.1: Snapshot a document into DocumentVersion at the moment of submission/resubmission.
 * Stores a JSON blob of the document + agenda items + participants so we can show diffs later.
 * Auto-increments the version number per document.
 */
export async function createDocumentVersionSnapshot(
  documentId: string,
  createdById: string,
  reason?: string
): Promise<{ id: string; version: number } | null> {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: {
      agendaItems: true,
      participants: { include: { user: { select: { id: true, name: true, email: true } } } },
      department: { select: { id: true, name: true } },
      project: { select: { id: true, name: true } },
      documentType: { select: { id: true, name: true, displayName: true } },
    },
  });
  if (!document) return null;

  const last = await prisma.documentVersion.findFirst({
    where: { documentId },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const nextVersion = (last?.version || 0) + 1;

  const snapshot = {
    snapshotReason: reason || 'submission',
    snapshotAt: new Date().toISOString(),
    document: {
      id: document.id,
      title: document.title,
      status: document.status,
      meetingType: document.meetingType,
      meetingPriority: document.meetingPriority,
      confidentiality: document.confidentiality,
      meetingDate: document.meetingDate,
      meetingTime: document.meetingTime,
      duration: document.meetingDuration,
      location: document.meetingLocation,
      summary: document.summary,
      conclusion: document.conclusion,
      chairUserId: document.chairUserId,
      recurrenceType: document.recurrenceType,
      meetingSeriesId: document.meetingSeriesId,
      parentMeetingId: document.parentMeetingId,
      department: document.department,
      project: document.project,
      documentType: document.documentType,
    },
    agendaItems: document.agendaItems.map((a) => ({
      id: a.id,
      parentId: a.parentAgendaItemId,
      displayNumber: a.displayNumber,
      orderIndex: a.itemNumber,
      title: a.title,
      description: a.description,
      category: a.category,
      assignedToId: a.assignedToId,
      reportToId: a.reportToId,
      dueDate: a.dueDate,
      priority: a.priority,
      status: a.status,
      taskId: a.taskId,
      autoCreateTask: a.autoCreateTask,
    })),
    participants: document.participants.map((p) => ({
      id: p.id,
      role: p.role,
      userId: p.userId,
      user: p.user,
      externalEmail: p.email,
      externalName: p.name,
    })),
  };

  const created = await prisma.documentVersion.create({
    data: {
      documentId,
      version: nextVersion,
      contentJson: JSON.stringify(snapshot),
      createdById,
    },
    select: { id: true, version: true },
  });
  return created;
}

/**
 * Series title consistency: instances of a meeting series get auto-generated titles
 * "{base title} #{n} — {date}". Base title = first meeting in the series with any
 * "#N …" suffix stripped. The series root may be the parent document itself (its own
 * meetingSeriesId is null), so match on meetingSeriesId OR id.
 */
export async function buildSeriesInstanceTitle(
  seriesId: string,
  meetingDate?: Date | null
): Promise<string | null> {
  const siblings = await prisma.document.findMany({
    where: { OR: [{ meetingSeriesId: seriesId }, { id: seriesId }] },
    select: { title: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });
  if (siblings.length === 0) return null;

  const first = siblings[0].title || 'Meeting';
  const base = first.replace(/\s*#\d+.*$/, '').trim() || first;
  const instanceNumber = siblings.length + 1;

  let dateSuffix = '';
  if (meetingDate && !isNaN(meetingDate.getTime())) {
    dateSuffix = ` — ${meetingDate.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    })}`;
  }

  return `${base} #${instanceNumber}${dateSuffix}`;
}
