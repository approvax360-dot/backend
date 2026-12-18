import { TASK_SUMMARY_CONTRACT } from '../contracts/taskSummary.contract';
import {
  DueDateUrgency,
  TaskSummaryItemDto,
} from '../dtos/taskSummary.dto';
import {
  buildSortKey,
  computeDueDateAttention,
  formatDateOnly,
  truncateComment,
} from '../utils/dueDateAttention';

type RawTaskRow = {
  id: string;
  title: string;
  status: string;
  priority: string | null;
  approvalType: string;
  requiresResubmission: boolean;
  startDate: Date | null;
  dueDate: Date | null;
  updatedAt: Date;
  creatorId: string;
  creator: { id: string; name: string; email: string } | null;
  assignee: {
    id: string;
    name: string;
    email: string;
    department?: { id: string; name: string } | null;
  } | null;
  project: { id: string; name: string; color?: string | null } | null;
  folder: { id: string; name: string; color?: string | null } | null;
  departmentId?: string | null;
  parentTaskId?: string | null;
  recurrenceType?: string | null;
  reminderType?: string | null;
  lastReminderSentAt?: Date | null;
  reminderAcknowledgedAt?: Date | null;
  flag: { id: string; name: string; color?: string | null } | null;
  _count: {
    subtasks: number;
    comments: number;
    attachments?: number;
    approvers?: number;
  };
};

export function mapTaskToSummaryItem(
  task: RawTaskRow,
  extras: {
    latestComment: TaskSummaryItemDto['latestComment'];
    pendingApprovers: number;
    permissions?: TaskSummaryItemDto['permissions'];
  },
): TaskSummaryItemDto {
  const { urgency, label, sortPriority } = computeDueDateAttention(task.dueDate, task.status);

  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    flag: task.flag
      ? { id: task.flag.id, name: task.flag.name, color: task.flag.color ?? null }
      : null,
    startDate: formatDateOnly(task.startDate),
    dueDate: formatDateOnly(task.dueDate),
    dueDateUrgency: urgency,
    dueDateLabel: label,
    updatedAt: task.updatedAt.toISOString(),
    assignee: task.assignee
      ? {
          id: task.assignee.id,
          name: task.assignee.name,
          email: task.assignee.email,
          department: task.assignee.department ?? null,
        }
      : null,
    creator: task.creator
      ? { id: task.creator.id, name: task.creator.name, email: task.creator.email }
      : null,
    project: task.project
      ? { id: task.project.id, name: task.project.name, color: task.project.color ?? null }
      : null,
    folder: task.folder
      ? { id: task.folder.id, name: task.folder.name, color: task.folder.color ?? null }
      : null,
    departmentId: task.departmentId ?? null,
    parentTaskId: task.parentTaskId ?? null,
    recurrenceType: task.recurrenceType ?? null,
    reminderType: task.reminderType ?? null,
    lastReminderSentAt: task.lastReminderSentAt
      ? task.lastReminderSentAt.toISOString()
      : null,
    reminderAcknowledgedAt: task.reminderAcknowledgedAt
      ? task.reminderAcknowledgedAt.toISOString()
      : null,
    approvalType: task.approvalType,
    requiresResubmission: task.requiresResubmission,
    permissions: extras.permissions ?? {
      canView: true,
      canEdit: false,
      canDelete: false,
    },
    counts: {
      subtasks: task._count.subtasks ?? 0,
      comments: task._count.comments ?? 0,
      attachments: task._count.attachments ?? 0,
      pendingApprovers: extras.pendingApprovers,
    },
    latestComment: extras.latestComment,
    sortKey: buildSortKey(sortPriority, task.updatedAt),
  };
}

export function mapLatestComment(
  comment: {
    id: string;
    content: string;
    createdAt: Date;
    user: { id: string; name: string; email: string };
  } | undefined,
): TaskSummaryItemDto['latestComment'] {
  if (!comment) return null;
  return {
    id: comment.id,
    content: truncateComment(
      comment.content,
      TASK_SUMMARY_CONTRACT.cognitiveBudget.latestCommentMaxChars,
    ),
    createdAt: comment.createdAt.toISOString(),
    user: { id: comment.user.id, name: comment.user.name },
  };
}

/** Re-sort page when DB null ordering differs — overdue → today → tomorrow → rest. */
export function sortByDueDateAttention(items: TaskSummaryItemDto[]): TaskSummaryItemDto[] {
  return [...items].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
}

export function urgencyRank(u: DueDateUrgency): number {
  const order: Record<DueDateUrgency, number> = {
    overdue: 0,
    today: 1,
    tomorrow: 2,
    upcoming: 3,
    none: 4,
  };
  return order[u];
}
