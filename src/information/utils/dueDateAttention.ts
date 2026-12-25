import { DueDateUrgency } from '../dtos/taskSummary.dto';
import { OVERDUE_EXEMPT_STATUSES } from './overdueStatus';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function startOfDayUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function utcDayBounds(now: Date = new Date()): { todayStart: Date; todayEnd: Date } {
  const todayStart = startOfDayUtc(now);
  const todayEnd = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000 - 1);
  return { todayStart, todayEnd };
}

export function utcMonthStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function parseDueDate(dueDate: string | Date | null | undefined): Date | null {
  if (!dueDate) return null;
  const d = dueDate instanceof Date ? dueDate : new Date(String(dueDate));
  return isNaN(d.getTime()) ? null : d;
}

export function computeDueDateAttention(
  dueDate: string | Date | null | undefined,
  status: string,
  now: Date = new Date(),
): { urgency: DueDateUrgency; label: string; sortPriority: number } {
  const today = startOfDayUtc(now);
  const parsed = parseDueDate(dueDate);

  const isOverdueStatus = status === 'overdue';
  const isCompleted = status === 'completed' || status === 'approved';
  // Same exempt set the Overdue focus-card bucket and showOverdueOnly list filter
  // use — keeps the status pill in sync with the numbers everywhere else.
  const isDueOverdueExempt = OVERDUE_EXEMPT_STATUSES.includes(status);

  if (!parsed) {
    // No due date to show — fall back to the word since there's nothing to render in red.
    if (isOverdueStatus && !isCompleted) {
      return { urgency: 'overdue', label: 'Overdue', sortPriority: 0 };
    }
    return { urgency: 'none', label: '—', sortPriority: 5 };
  }

  const due = startOfDayUtc(parsed);
  const diffDays = Math.round((due.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));

  if (isOverdueStatus || (!isCompleted && !isDueOverdueExempt && diffDays < 0)) {
    // Show the actual due date (styled bold red on the client) instead of the word
    // "Overdue" — the date itself is more useful at a glance than a generic label.
    const label = `${MONTHS[due.getUTCMonth()]} ${due.getUTCDate()}, ${due.getUTCFullYear()}`;
    return { urgency: 'overdue', label, sortPriority: 0 };
  }
  if (diffDays === 0) {
    return { urgency: 'today', label: 'Today', sortPriority: 1 };
  }
  if (diffDays === 1) {
    return { urgency: 'tomorrow', label: 'Tomorrow', sortPriority: 2 };
  }
  // Year is shown whenever it differs from the current one, so "Aug 6" can't be mistaken for this year.
  const yearSuffix = due.getUTCFullYear() !== today.getUTCFullYear() ? `, ${due.getUTCFullYear()}` : '';
  const label = `${MONTHS[due.getUTCMonth()]} ${due.getUTCDate()}${yearSuffix}`;
  if (isCompleted) {
    return { urgency: 'upcoming', label, sortPriority: 4 };
  }
  return { urgency: 'upcoming', label, sortPriority: 3 + Math.min(diffDays, 100) * 0.001 };
}

export function formatDateOnly(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(String(d));
  if (isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function buildSortKey(sortPriority: number, updatedAt: Date | string): string {
  const ts = updatedAt instanceof Date ? updatedAt.getTime() : new Date(updatedAt).getTime();
  const invUpdated = Number.MAX_SAFE_INTEGER - (isNaN(ts) ? 0 : ts);
  return `${String(sortPriority).padStart(2, '0')}:${String(invUpdated).padStart(15, '0')}`;
}

export function truncateComment(content: string, maxChars: number): string {
  const trimmed = content.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}
