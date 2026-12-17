export const MAIL_DOMAIN = process.env.MAIL_DOMAIN || 'approvax360.cloud';

export type MailSenderId = 'task' | 'hr' | 'meetings' | 'finance' | 'snag' | 'general';

export type MailSender = {
  id: MailSenderId;
  localPart: string;
  email: string;
  name: string;
  workflow: string;
};

const BRAND = 'ApprovaX360';

const DEFS: Array<Omit<MailSender, 'email'>> = [
  { id: 'task', localPart: 'task', name: `${BRAND} Tasks`, workflow: 'Tasks' },
  { id: 'hr', localPart: 'hr', name: `${BRAND} HR`, workflow: 'HR' },
  { id: 'meetings', localPart: 'meetings', name: `${BRAND} Meetings`, workflow: 'Meetings' },
  { id: 'finance', localPart: 'finance', name: `${BRAND} Finance`, workflow: 'Finance' },
  { id: 'snag', localPart: 'snag', name: `${BRAND} Snagger`, workflow: 'Snagger' },
  { id: 'general', localPart: 'hello', name: BRAND, workflow: 'General' },
];

export const DEFAULT_MAIL_SENDER_ID: MailSenderId = 'task';

export function listMailSenders(domain = MAIL_DOMAIN): MailSender[] {
  return DEFS.map((d) => ({ ...d, email: `${d.localPart}@${domain}` }));
}

export function defaultFromEmail(): string {
  return process.env.MAIL_FROM_EMAIL || `task@${MAIL_DOMAIN}`;
}

export function resolveFromEmail(raw?: string | null): string {
  const allowed = new Set(listMailSenders().map((s) => s.email.toLowerCase()));
  const candidate = (raw || '').trim().toLowerCase();
  if (candidate && allowed.has(candidate)) return candidate;
  const fallback = defaultFromEmail().toLowerCase();
  return allowed.has(fallback) ? fallback : listMailSenders()[0].email;
}

export function formatFromHeader(fromEmail?: string | null): string {
  const email = resolveFromEmail(fromEmail);
  const sender = listMailSenders().find((s) => s.email === email);
  const name = sender?.name || BRAND;
  return `${name} <${email}>`;
}

export function isAllowedFromEmail(raw?: string | null): boolean {
  if (!raw) return false;
  const candidate = raw.trim().toLowerCase();
  return listMailSenders().some((s) => s.email.toLowerCase() === candidate);
}
