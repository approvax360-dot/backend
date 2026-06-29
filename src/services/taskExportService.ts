import ExcelJS from 'exceljs';
import prisma from '../database';
import { AuthRequest } from '../middleware/auth';
import { buildTaskListWhere } from '../utils/taskListQuery';

const EXPORT_COLUMNS = [
  'Task ID',
  'Task Title',
  'Parent Task Title',
  'Task Owner',
  'Task Assignee',
  'Department',
  'Subtask',
  'Subtask Owner',
  'Subtask Assignee',
  'Subtask Status',
  'Checklist Item',
  'Checklist Assignee',
  'Latest Comment',
  'Start Date',
  'Due Date',
  'Task Status',
] as const;

const COLUMN_WIDTHS = [36, 40, 40, 25, 25, 20, 40, 25, 25, 18, 40, 25, 60, 14, 14, 18];

const MAX_EXPORT_TASKS = 5000;

const TASK_STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  in_progress: 'In Progress',
  pending_approval: 'Pending Approval',
  completed: 'Completed',
  overdue: 'Overdue',
  rejected: 'Rejected',
  approved: 'Approved',
};

const SUBTASK_STATUS_LABELS: Record<string, string> = {
  pending: 'Pending',
  in_progress: 'In Progress',
  completed: 'Completed',
  blocked: 'Blocked',
};

type ExportRow = Record<(typeof EXPORT_COLUMNS)[number], string>;

type UserRef = { id: string; name: string; email: string; department?: { id: string; name: string } | null } | null;
type CommentRef = { content: string; createdAt: Date; user: { name: string } } | null | undefined;
type ChecklistRef = {
  title: string;
  assignee?: UserRef;
};
type SubtaskRef = {
  id: string;
  title: string;
  status: string;
  startDate: Date | null;
  dueDate: Date | null;
  baselineStartDate: Date | null;
  baselineDueDate: Date | null;
  forecastStartDate: Date | null;
  forecastDueDate: Date | null;
  orderIndex: number;
  assignee?: UserRef;
  createdBy?: UserRef;
  comments?: CommentRef[];
  checklistItems?: ChecklistRef[];
};

type TaskExportRecord = {
  id: string;
  title: string;
  status: string;
  startDate: Date | null;
  dueDate: Date | null;
  creator: UserRef;
  assignee?: UserRef;
  parentTask?: { title: string } | null;
  comments?: CommentRef[];
  checklistItems?: ChecklistRef[];
  subtasks?: SubtaskRef[];
  project?: { name: string } | null;
};

function formatDate(value: Date | string | null | undefined): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().split('T')[0];
}

function formatStatus(status: string, labels: Record<string, string>): string {
  return labels[status] || status;
}

function resolveSubtaskStartDate(subtask: SubtaskRef): string {
  return formatDate(subtask.forecastStartDate ?? subtask.baselineStartDate ?? subtask.startDate);
}

function resolveSubtaskDueDate(subtask: SubtaskRef): string {
  return formatDate(subtask.forecastDueDate ?? subtask.baselineDueDate ?? subtask.dueDate);
}

function formatLatestComment(comment: CommentRef): string {
  if (!comment) return '';
  const date = formatDate(comment.createdAt);
  const author = comment.user?.name || 'Unknown';
  return `[${date}] ${author}: ${comment.content}`;
}

function resolveDepartment(task: TaskExportRecord, subtask?: SubtaskRef): string {
  if (subtask) {
    return subtask.assignee?.department?.name || task.assignee?.department?.name || '';
  }
  return task.assignee?.department?.name || '';
}

function buildTaskColumns(task: TaskExportRecord): Pick<
  ExportRow,
  'Task ID' | 'Task Title' | 'Parent Task Title' | 'Task Owner' | 'Task Assignee' | 'Task Status'
> {
  return {
    'Task ID': task.id,
    'Task Title': task.title,
    'Parent Task Title': task.parentTask?.title || '',
    'Task Owner': task.creator?.name || '',
    'Task Assignee': task.assignee?.name || 'Unassigned',
    'Task Status': formatStatus(task.status, TASK_STATUS_LABELS),
  };
}

function emptyDetailColumns(): Pick<
  ExportRow,
  | 'Department'
  | 'Subtask'
  | 'Subtask Owner'
  | 'Subtask Assignee'
  | 'Subtask Status'
  | 'Checklist Item'
  | 'Checklist Assignee'
  | 'Latest Comment'
  | 'Start Date'
  | 'Due Date'
> {
  return {
    Department: '',
    Subtask: '',
    'Subtask Owner': '',
    'Subtask Assignee': '',
    'Subtask Status': '',
    'Checklist Item': '',
    'Checklist Assignee': '',
    'Latest Comment': '',
    'Start Date': '',
    'Due Date': '',
  };
}

function flattenTaskToRows(task: TaskExportRecord): ExportRow[] {
  const rows: ExportRow[] = [];
  const subtasks = [...(task.subtasks || [])].sort((a, b) => a.orderIndex - b.orderIndex);
  const taskChecklist = task.checklistItems || [];
  const latestTaskComment = formatLatestComment(task.comments?.[0]);

  if (subtasks.length > 0) {
    for (const subtask of subtasks) {
      const subtaskChecklist = subtask.checklistItems || [];
      const latestSubtaskComment = formatLatestComment(subtask.comments?.[0]);

      if (subtaskChecklist.length > 0) {
        for (const item of subtaskChecklist) {
          rows.push({
            ...buildTaskColumns(task),
            ...emptyDetailColumns(),
            Department: resolveDepartment(task, subtask),
            Subtask: subtask.title,
            'Subtask Owner': subtask.createdBy?.name || '',
            'Subtask Assignee': subtask.assignee?.name || '',
            'Subtask Status': formatStatus(subtask.status, SUBTASK_STATUS_LABELS),
            'Checklist Item': item.title,
            'Checklist Assignee': item.assignee?.name || '',
            'Latest Comment': latestSubtaskComment,
            'Start Date': resolveSubtaskStartDate(subtask),
            'Due Date': resolveSubtaskDueDate(subtask),
          });
        }
      } else {
        rows.push({
          ...buildTaskColumns(task),
          ...emptyDetailColumns(),
          Department: resolveDepartment(task, subtask),
          Subtask: subtask.title,
          'Subtask Owner': subtask.createdBy?.name || '',
          'Subtask Assignee': subtask.assignee?.name || '',
          'Subtask Status': formatStatus(subtask.status, SUBTASK_STATUS_LABELS),
          'Latest Comment': latestSubtaskComment,
          'Start Date': resolveSubtaskStartDate(subtask),
          'Due Date': resolveSubtaskDueDate(subtask),
        });
      }
    }
    return rows;
  }

  if (taskChecklist.length > 0) {
    for (const item of taskChecklist) {
      rows.push({
        ...buildTaskColumns(task),
        ...emptyDetailColumns(),
        Department: resolveDepartment(task),
        'Checklist Item': item.title,
        'Checklist Assignee': item.assignee?.name || '',
        'Latest Comment': latestTaskComment,
        'Start Date': formatDate(task.startDate),
        'Due Date': formatDate(task.dueDate),
      });
    }
    return rows;
  }

  rows.push({
    ...buildTaskColumns(task),
    ...emptyDetailColumns(),
    Department: resolveDepartment(task),
    'Latest Comment': latestTaskComment,
    'Start Date': formatDate(task.startDate),
    'Due Date': formatDate(task.dueDate),
  });

  return rows;
}

const taskExportInclude = {
  creator: { select: { id: true, name: true, email: true } },
  assignee: {
    select: {
      id: true,
      name: true,
      email: true,
      department: { select: { id: true, name: true } },
    },
  },
  parentTask: { select: { id: true, title: true } },
  project: { select: { id: true, name: true } },
  comments: {
    select: {
      content: true,
      createdAt: true,
      user: { select: { name: true } },
    },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
  checklistItems: {
    select: {
      title: true,
      assignee: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: 'asc' as const },
  },
  subtasks: {
    select: {
      id: true,
      title: true,
      status: true,
      startDate: true,
      dueDate: true,
      baselineStartDate: true,
      baselineDueDate: true,
      forecastStartDate: true,
      forecastDueDate: true,
      orderIndex: true,
      assignee: {
        select: {
          id: true,
          name: true,
          email: true,
          department: { select: { id: true, name: true } },
        },
      },
      createdBy: { select: { id: true, name: true, email: true } },
      comments: {
        select: {
          content: true,
          createdAt: true,
          user: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' as const },
        take: 1,
      },
      checklistItems: {
        select: {
          title: true,
          orderIndex: true,
          assignee: { select: { id: true, name: true, email: true } },
        },
        orderBy: { orderIndex: 'asc' as const },
      },
    },
    orderBy: { orderIndex: 'asc' as const },
  },
};

export async function generateTasksExport(req: AuthRequest): Promise<{
  buffer: Buffer;
  filename: string;
  taskCount: number;
  rowCount: number;
}> {
  const where = await buildTaskListWhere(req);

  const tasks = (await prisma.task.findMany({
    where,
    include: taskExportInclude,
    orderBy: [{ project: { name: 'asc' } }, { title: 'asc' }],
    take: MAX_EXPORT_TASKS,
  })) as TaskExportRecord[];

  const exportRows = tasks.flatMap(flattenTaskToRows);

  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Tasks');

  worksheet.columns = EXPORT_COLUMNS.map((header, index) => ({
    header,
    key: header,
    width: COLUMN_WIDTHS[index],
  }));

  worksheet.addRows(exportRows);

  const headerRow = worksheet.getRow(1);
  headerRow.font = { bold: true };
  worksheet.views = [{ state: 'frozen', ySplit: 1 }];

  const projectName = tasks[0]?.project?.name?.replace(/[^\w\-]+/g, '_') || 'All';
  const dateStamp = new Date().toISOString().split('T')[0];
  const filename = `ApprovaX360_Tasks_${projectName}_${dateStamp}.xlsx`;

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

  return {
    buffer,
    filename,
    taskCount: tasks.length,
    rowCount: exportRows.length,
  };
}
