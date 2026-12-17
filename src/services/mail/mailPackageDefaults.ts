export const MORNING_PACKAGE_SLUG = 'morning-digest';

export const MAIL_SECTION_KEYS = [
  'new_yesterday',
  'in_progress',
  'pending',
  'approaching',
  'due_today',
  'overdue',
  'resubmission',
  'approvals',
] as const;

export type MailSectionKey = (typeof MAIL_SECTION_KEYS)[number];

export const DEFAULT_MORNING_SECTIONS: MailSectionKey[] = [...MAIL_SECTION_KEYS];

export const MAIL_SECTION_LABELS: Record<MailSectionKey, string> = {
  new_yesterday: 'New yesterday — not started',
  in_progress: 'In progress',
  pending: 'Pending',
  approaching: 'Approaching deadline',
  due_today: 'Due today',
  overdue: 'Overdue',
  resubmission: 'Needs resubmission',
  approvals: 'Waiting on my approval',
};

export const SEND_CONCURRENCY = 2;
export const ESTIMATED_MS_PER_EMAIL = 400;

export function parseSections(raw: string | null | undefined): MailSectionKey[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) return [...DEFAULT_MORNING_SECTIONS];
    const allowed = new Set<string>(MAIL_SECTION_KEYS);
    const next = parsed.filter((k): k is MailSectionKey => typeof k === 'string' && allowed.has(k));
    return next.length ? next : [...DEFAULT_MORNING_SECTIONS];
  } catch {
    return [...DEFAULT_MORNING_SECTIONS];
  }
}
