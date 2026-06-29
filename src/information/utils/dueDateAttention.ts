import { DueDateUrgency } from '../dtos/taskSummary.dto';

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
  const isCompleted = status === 'completed';

  if (!parsed) {
    if (isOverdueStatus && !isCompleted) {
      return { urgency: 'overdue', label: 'Overdue', sortPriority: 0 };
    }
    return { urgency: 'none', label: '—', sortPriority: 5 };
  }

  const due = startOfDayUtc(parsed);
  const diffDays = Math.round((due.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));

  if (isOverdueStatus || (!isCompleted && diffDays < 0)) {
    return { urgency: 'overdue', label: 'Overdue', sortPriority: 0 };
  }
  if (diffDays === 0) {
    return { urgency: 'today', label: 'Today', sortPriority: 1 };
  }
  if (diffDays === 1) {
    return { urgency: 'tomorrow', label: 'Tomorrow', sortPriority: 2 };
  }
  if (isCompleted) {
    const label = `${MONTHS[due.getUTCMonth()]} ${due.getUTCDate()}`;
    return { urgency: 'upcoming', label, sortPriority: 4 };
  }

  const label = `${MONTHS[due.getUTCMonth()]} ${due.getUTCDate()}`;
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
