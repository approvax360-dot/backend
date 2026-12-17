import fs from 'fs';
import { Resend } from 'resend';
import { formatFromHeader, resolveFromEmail } from './mailSenders';

let client: Resend | null = null;

export function isMailerConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

function getClient(): Resend | null {
  if (!process.env.RESEND_API_KEY) return null;
  if (!client) client = new Resend(process.env.RESEND_API_KEY);
  return client;
}

export async function sendMail(opts: {
  to: string;
  subject: string;
  html: string;
  fromEmail?: string | null;
  attachments?: { filename: string; path: string }[];
}): Promise<{ ok: boolean; error?: string }> {
  const resend = getClient();
  const fromEmail = resolveFromEmail(opts.fromEmail || process.env.MAIL_FROM_EMAIL);
  const from = formatFromHeader(fromEmail);
  if (!resend) {
    return { ok: false, error: 'Mailer not configured' };
  }
  try {
    const attachments = (opts.attachments || [])
      .filter((file) => file?.path && fs.existsSync(file.path))
      .map((file) => ({
        filename: file.filename,
        content: fs.readFileSync(file.path),
      }));
    const { error } = await resend.emails.send({
      from,
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      ...(attachments.length ? { attachments } : {}),
    });
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || 'Send failed' };
  }
}

export function appBaseUrl(): string {
  return (process.env.APP_URL || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
}
