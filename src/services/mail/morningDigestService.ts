import prisma from '../../database';
import { isNextApprover } from '../../utils/approvalUtils';
import {
  MAIL_SECTION_LABELS,
  MailSectionKey,
  parseSections,
} from './mailPackageDefaults';
import { addDaysYmd, dayWindow, ymdInZone } from './mailTime';
import { appBaseUrl } from './mailTransport';

const SECTION_CAP = 15;
const DONE = ['completed', 'approved'];
/** Statuses where the assignee has submitted and the task now waits on approvers. */
const SUBMITTED_FOR_APPROVAL = ['pending_approval', 'completed'];

type DigestTask = {
  id: string;
  title: string;
  status: string;
  dueDate: Date | null;
  assigneeId: string | null;
  createdAt: Date;
  requiresResubmission: boolean;
};

/** One item waiting on this user's decision — mirrors the Approval Bucket (task, MOM, due-date change). */
type ApprovalDigestItem = {
  id: string;
  title: string;
  href: string;
  kind: 'task' | 'document' | 'due_date_change';
  requester: string;
  /** When it became this user's turn. */
  since: Date;
  dueDate: Date | null;
  step: string | null;
};

const APPROVAL_KIND_LABEL: Record<ApprovalDigestItem['kind'], string> = {
  task: 'Task',
  document: 'MOM / document',
  due_date_change: 'Due-date change',
};
/** Waiting this many days or more is flagged as delayed in the mail. */
const APPROVAL_DELAY_DAYS = 3;

export type DigestSection = {
  key: MailSectionKey;
  label: string;
  count: number;
  items: {
    id: string;
    title: string;
    status: string;
    dueDate: string | null;
    href: string;
    meta?: string;
    late?: boolean;
  }[];
  stats?: { label: string; value: string; alert?: boolean }[];
};

export type UserDigest = {
  userId: string;
  email: string;
  name: string;
  empty: boolean;
  subject: string;
  dateLabel: string;
  sections: DigestSection[];
  /** Snag points from the nightly snapshot; shown as a number only, never listed. */
  snag?: { toFix: number; toVerify: number };
};

type DigestUser = {
  id: string;
  name: string;
  email: string;
  snagToFix?: number | null;
  snagToVerify?: number | null;
};

type OrgSnapshot = {
  users: DigestUser[];
  tasks: DigestTask[];
  yesterdayForwardTo: Set<string>;
  approvalsByUser: Map<string, ApprovalDigestItem[]>;
};

/** Latest action by an earlier approval level, else the fallback (submission time). */
function turnStartedAt(
  levelOrder: number,
  levels: { levelOrder: number; actionAt: Date | null }[],
  fallback: Date,
): Date {
  let latest: Date | null = null;
  for (const l of levels) {
    if (l.levelOrder >= levelOrder || !l.actionAt) continue;
    if (!latest || l.actionAt > latest) latest = l.actionAt;
  }
  return latest ?? fallback;
}

function daysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 86_400_000));
}

function waitingLabel(days: number): string {
  if (days === 0) return 'Since today';
  return `Waiting ${days} day${days === 1 ? '' : 's'}`;
}

function dueYmd(due: Date | null, tz: string): string | null {
  if (!due) return null;
  return ymdInZone(due, tz);
}

function isOverdue(task: DigestTask, today: string, tz: string): boolean {
  if (DONE.includes(task.status) || task.status === 'pending_approval') return false;
  if (task.status === 'overdue') return true;
  const due = dueYmd(task.dueDate, tz);
  return !!due && due < today;
}

function formatDue(due: Date | null, tz: string): string | null {
  if (!due) return null;
  return dueYmd(due, tz);
}

export async function loadOrgSnapshot(organizationId: string, timezone: string): Promise<OrgSnapshot> {
  const today = ymdInZone(new Date(), timezone);
  const yesterday = addDaysYmd(today, -1);
  const yWin = dayWindow(yesterday, timezone);

  const [users, tasks, forwards, approvalsByUser] = await Promise.all([
    prisma.user.findMany({
      where: { organizationId, active: true },
      select: { id: true, name: true, email: true, snagToFix: true, snagToVerify: true },
    }),
    prisma.task.findMany({
      where: {
        organizationId,
        status: { notIn: DONE },
      },
      select: {
        id: true,
        title: true,
        status: true,
        dueDate: true,
        assigneeId: true,
        createdAt: true,
        requiresResubmission: true,
      },
    }),
    prisma.taskNode.findMany({
      where: {
        forwardedAt: { gte: yWin.start, lt: yWin.end },
        task: { organizationId },
      },
      select: { taskId: true, toUserId: true },
    }),
    loadPendingApprovalsByUser(organizationId),
  ]);

  const yesterdayForwardTo = new Set(forwards.map((f) => `${f.toUserId}:${f.taskId}`));

  return { users, tasks, yesterdayForwardTo, approvalsByUser };
}

/**
 * Everything currently waiting on each user's decision, using the same rules as the
 * Approval Bucket: task + MOM approvals where the user is the next level, and pending
 * due-date change requests on tasks the user created.
 */
async function loadPendingApprovalsByUser(
  organizationId: string,
): Promise<Map<string, ApprovalDigestItem[]>> {
  const base = appBaseUrl();
  const levelsSelect = {
    orderBy: { levelOrder: 'asc' as const },
    select: { levelOrder: true, status: true, actionAt: true },
  };

  const [taskApprovals, documentApprovals, dueDateRequests] = await Promise.all([
    prisma.taskApprover.findMany({
      where: {
        status: 'pending',
        task: { is: { organizationId, status: { in: SUBMITTED_FOR_APPROVAL } } },
      },
      select: {
        approverUserId: true,
        levelOrder: true,
        status: true,
        task: {
          select: {
            id: true,
            title: true,
            dueDate: true,
            createdAt: true,
            updatedAt: true,
            creator: { select: { name: true } },
            approvers: levelsSelect,
          },
        },
      },
    }),
    prisma.documentApprover.findMany({
      where: {
        status: 'pending',
        document: {
          status: { in: ['submitted', 'changes_requested'] },
          project: { organizationId },
        },
      },
      select: {
        approverUserId: true,
        levelOrder: true,
        status: true,
        document: {
          select: {
            id: true,
            title: true,
            createdAt: true,
            updatedAt: true,
            createdBy: { select: { name: true } },
            approvers: levelsSelect,
          },
        },
      },
    }),
    prisma.dueDateChangeRequest.findMany({
      where: { status: 'pending', task: { is: { organizationId } } },
      select: {
        id: true,
        requestedDate: true,
        task: { select: { id: true, title: true, dueDate: true, creatorId: true } },
        requestedBy: { select: { name: true } },
      },
    }),
  ]);

  const byUser = new Map<string, ApprovalDigestItem[]>();
  const seen = new Set<string>();
  const add = (userId: string, item: ApprovalDigestItem) => {
    const key = `${userId}:${item.kind}:${item.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const list = byUser.get(userId) || [];
    list.push(item);
    byUser.set(userId, list);
  };

  for (const row of taskApprovals) {
    const task = row.task;
    if (!task || !isNextApprover(row, task.approvers)) continue;
    add(row.approverUserId, {
      id: task.id,
      title: task.title,
      href: `${base}/tasks/${task.id}`,
      kind: 'task',
      requester: task.creator?.name || 'Unknown',
      since: turnStartedAt(row.levelOrder, task.approvers, task.updatedAt ?? task.createdAt),
      dueDate: task.dueDate,
      step: task.approvers.length > 1 ? `Level ${row.levelOrder} of ${task.approvers.length}` : null,
    });
  }
  for (const row of documentApprovals) {
    const doc = row.document;
    if (!doc || !isNextApprover(row, doc.approvers)) continue;
    add(row.approverUserId, {
      id: doc.id,
      title: doc.title,
      href: `${base}/documents/${doc.id}`,
      kind: 'document',
      requester: doc.createdBy?.name || 'Unknown',
      since: turnStartedAt(row.levelOrder, doc.approvers, doc.updatedAt ?? doc.createdAt),
      dueDate: null,
      step: doc.approvers.length > 1 ? `Level ${row.levelOrder} of ${doc.approvers.length}` : null,
    });
  }
  for (const req of dueDateRequests) {
    if (!req.task?.creatorId) continue;
    add(req.task.creatorId, {
      id: req.id,
      title: req.task.title,
      href: `${base}/tasks/${req.task.id}`,
      kind: 'due_date_change',
      requester: req.requestedBy?.name || 'Unknown',
      since: req.requestedDate,
      dueDate: req.task.dueDate,
      step: null,
    });
  }

  // Oldest decision first — the longest wait is the most urgent.
  for (const list of byUser.values()) {
    list.sort((a, b) => a.since.getTime() - b.since.getTime());
  }
  return byUser;
}

function takeApprovalSection(items: ApprovalDigestItem[], tz: string): DigestSection {
  const now = new Date();
  const today = ymdInZone(now, tz);
  const ages = items.map((i) => daysBetween(i.since, now));
  const delayed = ages.filter((d) => d >= APPROVAL_DELAY_DAYS).length;
  const pastDue = items.filter((i) => {
    const due = dueYmd(i.dueDate, tz);
    return !!due && due < today;
  }).length;
  const oldest = ages.length ? Math.max(...ages) : 0;
  const avg = ages.length ? Math.round(ages.reduce((s, d) => s + d, 0) / ages.length) : 0;

  const byKind = (['task', 'document', 'due_date_change'] as const)
    .map((kind) => ({ kind, n: items.filter((i) => i.kind === kind).length }))
    .filter((k) => k.n > 0);

  const stats: NonNullable<DigestSection['stats']> = [
    { label: 'Waiting on you', value: String(items.length) },
    { label: 'Oldest wait', value: `${oldest} d`, alert: oldest >= APPROVAL_DELAY_DAYS },
    { label: 'Average wait', value: `${avg} d` },
    { label: `Waiting ${APPROVAL_DELAY_DAYS}+ days`, value: String(delayed), alert: delayed > 0 },
    { label: 'Task past due date', value: String(pastDue), alert: pastDue > 0 },
    ...byKind.map((k) => ({ label: APPROVAL_KIND_LABEL[k.kind], value: String(k.n) })),
  ];

  return {
    key: 'approvals',
    label: MAIL_SECTION_LABELS.approvals,
    count: items.length,
    stats,
    items: items.slice(0, SECTION_CAP).map((item, index) => {
      const days = ages[index];
      const due = dueYmd(item.dueDate, tz);
      const parts = [
        APPROVAL_KIND_LABEL[item.kind],
        `from ${item.requester}`,
        waitingLabel(days),
        item.step,
      ].filter(Boolean);
      return {
        id: item.id,
        title: item.title,
        status: item.kind === 'due_date_change' ? 'due_date_change' : 'pending_approval',
        dueDate: due,
        href: item.href,
        meta: parts.join(' · '),
        late: days >= APPROVAL_DELAY_DAYS || (!!due && due < today),
      };
    }),
  };
}

function takeSection(
  key: MailSectionKey,
  tasks: DigestTask[],
  tz: string,
): DigestSection {
  const base = appBaseUrl();
  return {
    key,
    label: MAIL_SECTION_LABELS[key],
    count: tasks.length,
    items: tasks.slice(0, SECTION_CAP).map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      dueDate: formatDue(t.dueDate, tz),
      href: `${base}/tasks/${t.id}`,
    })),
  };
}

export function buildUserDigest(
  snapshot: OrgSnapshot,
  user: DigestUser,
  sections: MailSectionKey[],
  timezone: string,
): UserDigest {
  const today = ymdInZone(new Date(), timezone);
  const yesterday = addDaysYmd(today, -1);
  const yWin = dayWindow(yesterday, timezone);
  const approachingEnd = addDaysYmd(today, 3);

  const mine = snapshot.tasks.filter((t) => t.assigneeId === user.id);
  const used = new Set<string>();

  const pick = (pred: (t: DigestTask) => boolean) => {
    const out: DigestTask[] = [];
    for (const t of mine) {
      if (used.has(t.id)) continue;
      if (!pred(t)) continue;
      used.add(t.id);
      out.push(t);
    }
    return out;
  };

  const buckets: Record<MailSectionKey, DigestTask[]> = {
    overdue: pick((t) => isOverdue(t, today, timezone)),
    due_today: pick((t) => dueYmd(t.dueDate, timezone) === today && t.status !== 'pending_approval'),
    approaching: pick((t) => {
      const due = dueYmd(t.dueDate, timezone);
      return !!due && due > today && due <= approachingEnd;
    }),
    resubmission: pick(
      (t) => t.requiresResubmission && ['rejected', 'changes_requested'].includes(t.status),
    ),
    new_yesterday: pick((t) => {
      if (t.status !== 'open') return false;
      const createdYesterday = t.createdAt >= yWin.start && t.createdAt < yWin.end;
      const forwardedYesterday = snapshot.yesterdayForwardTo.has(`${user.id}:${t.id}`);
      return createdYesterday || forwardedYesterday;
    }),
    in_progress: pick((t) => t.status === 'in_progress'),
    pending: pick((t) => t.status === 'open'),
    approvals: [],
  };

  const approvals = snapshot.approvalsByUser.get(user.id) || [];

  const built: DigestSection[] = [];
  for (const key of sections) {
    if (key === 'approvals') {
      if (approvals.length) built.push(takeApprovalSection(approvals, timezone));
      continue;
    }
    const list = buckets[key] || [];
    if (!list.length) continue;
    built.push(takeSection(key, list, timezone));
  }
  const approvalsShown = sections.includes('approvals') ? approvals.length : 0;

  const counts = {
    overdue: buckets.overdue.length,
    dueToday: buckets.due_today.length,
    approaching: buckets.approaching.length,
    pending: buckets.pending.length + buckets.in_progress.length + buckets.new_yesterday.length,
  };

  const approvalPart = approvalsShown
    ? `, ${approvalsShown} approval${approvalsShown === 1 ? '' : 's'} waiting on you`
    : '';
  const subject = built.length
    ? `Your work today — ${counts.overdue} overdue, ${counts.dueToday} due today, ${counts.approaching} due soon, ${counts.pending} pending${approvalPart}`
    : 'Your work today';

  const dateLabel = new Date().toLocaleDateString('en-IN', {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: timezone,
  });

  const snagToFix = user.snagToFix ?? 0;
  const snagToVerify = user.snagToVerify ?? 0;
  const snag = snagToFix + snagToVerify > 0 ? { toFix: snagToFix, toVerify: snagToVerify } : undefined;

  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    empty: built.length === 0 && !snag,
    subject,
    dateLabel,
    sections: built,
    snag,
  };
}

function snagNoteHtml(snag: UserDigest['snag'], home: string): string {
  if (!snag) return '';
  const parts = [
    snag.toFix ? `<b>${snag.toFix}</b> to fix` : '',
    snag.toVerify ? `<b>${snag.toVerify}</b> to verify` : '',
  ].filter(Boolean);
  return `<tr>
        <td style="padding:0 24px 8px;">
          <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:12px 14px;color:#9a3412;font-size:13px;line-height:1.5;">
            <b>Snag points</b> — ${parts.join(' · ')}.
            <a href="${home}/pcs" style="color:#c2410c;font-weight:700;margin-left:6px;">Open Snagger</a>
          </div>
        </td>
      </tr>`;
}

const SECTION_THEME: Record<MailSectionKey, { bar: string; tint: string; ink: string }> = {
  overdue: { bar: '#e11d48', tint: '#fff1f2', ink: '#9f1239' },
  due_today: { bar: '#d97706', tint: '#fffbeb', ink: '#92400e' },
  approaching: { bar: '#4f46e5', tint: '#eef2ff', ink: '#3730a3' },
  resubmission: { bar: '#c026d3', tint: '#fdf4ff', ink: '#86198f' },
  new_yesterday: { bar: '#0284c7', tint: '#f0f9ff', ink: '#075985' },
  in_progress: { bar: '#0f766e', tint: '#f0fdfa', ink: '#115e59' },
  pending: { bar: '#475569', tint: '#f8fafc', ink: '#334155' },
  approvals: { bar: '#7c3aed', tint: '#f5f3ff', ink: '#5b21b6' },
};

function formatStatus(status: string): string {
  const labels: Record<string, string> = {
    open: 'Not started',
    in_progress: 'In progress',
    overdue: 'Overdue',
    pending_approval: 'Waiting approval',
    rejected: 'Rejected',
    changes_requested: 'Changes requested',
    completed: 'Completed',
    approved: 'Approved',
    due_date_change: 'Due-date request',
  };
  return labels[status] || status.replace(/_/g, ' ');
}

export function digestToHtml(digest: UserDigest, opts?: { test?: boolean }): string {
  const home = appBaseUrl();
  const firstName = digest.name.trim().split(/\s+/)[0] || digest.name;
  const totalItems = digest.sections.reduce((sum, s) => sum + s.count, 0);

  const summary = digest.sections
    .map((section) => {
      const theme = SECTION_THEME[section.key] || SECTION_THEME.pending;
      return `<td style="padding:4px;">
        <div style="background:${theme.tint};border-radius:10px;padding:10px 12px;min-width:88px;">
          <div style="font-size:18px;font-weight:700;color:${theme.ink};line-height:1;">${section.count}</div>
          <div style="margin-top:4px;font-size:11px;color:${theme.ink};">${escapeHtml(section.label)}</div>
        </div>
      </td>`;
    })
    .join('');

  const blocks = digest.sections
    .map((section) => {
      const theme = SECTION_THEME[section.key] || SECTION_THEME.pending;
      const items = section.items
        .map(
          (item, index) =>
            `<tr>
              <td style="padding:12px 0;${index < section.items.length - 1 ? 'border-bottom:1px solid #e2e8f0;' : ''}">
                <a href="${item.href}" style="color:#0f172a;text-decoration:none;font-size:14px;font-weight:600;">${escapeHtml(item.title)}</a>
                <div style="margin-top:6px;">
                  <span style="display:inline-block;background:${theme.tint};color:${theme.ink};font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;">${escapeHtml(formatStatus(item.status))}</span>
                  ${item.late ? `<span style="display:inline-block;margin-left:6px;background:#fff1f2;color:#be123c;font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;">Delayed</span>` : ''}
                  ${item.dueDate ? `<span style="margin-left:8px;color:#64748b;font-size:12px;">Due ${escapeHtml(item.dueDate)}</span>` : ''}
                </div>
                ${item.meta ? `<div style="margin-top:6px;color:${item.late ? '#be123c' : '#64748b'};font-size:12px;">${escapeHtml(item.meta)}</div>` : ''}
              </td>
            </tr>`,
        )
        .join('');
      const more =
        section.count > section.items.length
          ? `<tr><td style="padding:10px 0 0;color:#64748b;font-size:12px;">and ${section.count - section.items.length} more</td></tr>`
          : '';
      const stats = section.stats?.length
        ? `<div style="margin:10px 0 4px;">${section.stats
            .map(
              (s) =>
                `<span style="display:inline-block;margin:0 6px 6px 0;padding:5px 9px;border-radius:8px;background:${s.alert ? '#fff1f2' : theme.tint};color:${s.alert ? '#be123c' : theme.ink};font-size:11px;"><b style="font-size:13px;">${escapeHtml(s.value)}</b> ${escapeHtml(s.label)}</span>`,
            )
            .join('')}</div>`
        : '';
      return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
        <tr>
          <td style="width:4px;background:${theme.bar};"></td>
          <td style="padding:14px 16px;">
            <div style="font-size:13px;font-weight:700;color:#0f172a;">${escapeHtml(section.label)} <span style="color:#64748b;font-weight:600;">· ${section.count}</span></div>
            ${stats}
            <table width="100%" cellpadding="0" cellspacing="0">${items}${more}</table>
          </td>
        </tr>
      </table>`;
    })
    .join('');

  const testNote = opts?.test
    ? `<tr>
        <td style="padding:0 24px 8px;">
          <div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;padding:10px 12px;color:#3730a3;font-size:12px;">
            This is a test send to your inbox only.
          </div>
        </td>
      </tr>`
    : '';

  const snagNote = snagNoteHtml(digest.snag, home);

  const body = digest.sections.length === 0
    ? `${snagNote}<tr>
        <td style="padding:8px 24px 8px;">
          <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;padding:18px;color:#475569;font-size:14px;">
            ${digest.snag ? 'No tasks are waiting on you today.' : 'Nothing is waiting on you today. You are all caught up.'}
          </div>
        </td>
      </tr>`
    : `${snagNote}<tr>
        <td style="padding:0 24px 8px;">
          <p style="margin:0 0 12px;color:#475569;font-size:14px;line-height:1.5;">Here is what needs your attention. ${totalItems} item${totalItems === 1 ? '' : 's'} across ${digest.sections.length} list${digest.sections.length === 1 ? '' : 's'}.</p>
          <table width="100%" cellpadding="0" cellspacing="0"><tr>${summary}</tr></table>
        </td>
      </tr>
      <tr>
        <td style="padding:8px 24px 4px;">${blocks}</td>
      </tr>`;

  return `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f1f5f9;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
            <tr>
              <td style="background:#312e81;padding:22px 24px;">
                <div style="color:#c7d2fe;font-size:11px;letter-spacing:.12em;text-transform:uppercase;">ApprovaX360</div>
                <div style="margin-top:6px;color:#ffffff;font-size:22px;font-weight:700;">Your work today</div>
                <div style="margin-top:4px;color:#e0e7ff;font-size:13px;">${escapeHtml(digest.dateLabel)}</div>
              </td>
            </tr>
            ${testNote}
            <tr>
              <td style="padding:22px 24px 8px;">
                <div style="font-size:18px;font-weight:700;">Hi ${escapeHtml(firstName)}</div>
                <p style="margin:8px 0 0;color:#475569;font-size:14px;line-height:1.5;">A clear view of the tasks and approvals on your plate.</p>
              </td>
            </tr>
            ${body}
            <tr>
              <td style="padding:8px 24px 24px;">
                <a href="${home}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:10px;">Open ApprovaX360</a>
              </td>
            </tr>
            <tr>
              <td style="padding:0 24px 22px;color:#94a3b8;font-size:12px;line-height:1.5;">
                You are receiving this daily work summary from your organisation.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
