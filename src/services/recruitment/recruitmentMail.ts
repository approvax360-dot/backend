import { sendMail } from '../mail/mailTransport';
import { MAIL_DOMAIN } from '../mail/mailSenders';
import { appBaseUrl } from '../mail/mailTransport';
import { canSendViaGmail, sendViaUserGmail } from '../gmail/gmailService';

const HR_FROM = `hr@${MAIL_DOMAIN}`;

export type RecruitmentMailSender = {
  userId: string;
  organizationId?: string | null;
  name?: string | null;
};

async function sendCandidateMail(
  sender: RecruitmentMailSender | undefined,
  trigger: string,
  mail: { to: string; subject: string; html: string; attachments?: { filename: string; path: string }[] },
): Promise<{ ok: boolean; error?: string; via: 'gmail' | 'hr' }> {
  if (sender && canSendViaGmail(sender.organizationId, sender.userId)) {
    const viaGmail = await sendViaUserGmail(sender.userId, {
      ...mail,
      trigger,
      fromName: sender.name || undefined,
    });
    if (viaGmail.ok) return { ok: true, via: 'gmail' };
    console.warn(`[recruitmentMail] Gmail send failed for ${sender.userId}, using HR mailbox:`, viaGmail.error);
  }
  const sent = await sendMail({ ...mail, fromEmail: HR_FROM });
  return { ...sent, via: 'hr' };
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrap(title: string, body: string): string {
  return `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f1f5f9;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
            <tr>
              <td style="background:#312e81;padding:22px 24px;">
                <div style="color:#c7d2fe;font-size:11px;letter-spacing:.12em;text-transform:uppercase;">ApprovaX360 HR</div>
                <div style="margin-top:6px;color:#ffffff;font-size:22px;font-weight:700;">${escapeHtml(title)}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:22px 24px;font-size:14px;line-height:1.55;color:#334155;">${body}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function row(label: string, value?: string | null): string {
  if (!value) return '';
  return `<tr><td style="padding:6px 0;color:#64748b;width:150px;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:6px 0;color:#0f172a;font-weight:600;">${escapeHtml(value)}</td></tr>`;
}

export async function sendInterviewScheduledMails(opts: {
  candidate: { name: string; email: string };
  interviewers: { name: string; email: string }[];
  jobTitle: string;
  roundName: string;
  whenLabel: string;
  mode: string;
  location?: string | null;
  meetingLink?: string | null;
  durationMinutes: number;
  resumeUrl?: string | null;
  jobDescription?: string | null;
  panelNames: string[];
  workspaceUrl: string;
  rescheduled?: boolean;
  sender?: RecruitmentMailSender;
  responseUrls?: { accept: string; reschedule: string; decline: string };
}): Promise<{ candidateOk: boolean; candidateVia?: 'gmail' | 'hr'; interviewerOk: number; errors: string[] }> {
  const errors: string[] = [];
  const place =
    opts.mode === 'offline'
      ? opts.location || 'Office'
      : opts.meetingLink || opts.location || 'Online';
  const heading = opts.rescheduled ? 'Interview rescheduled' : 'Interview scheduled';
  const intro = opts.rescheduled
    ? `Your interview for <strong>${escapeHtml(opts.jobTitle)}</strong> has been moved to a new time.`
    : `Your interview for <strong>${escapeHtml(opts.jobTitle)}</strong> is scheduled.`;

  const candidateHtml = wrap(
    heading,
    `<p>Hi ${escapeHtml(opts.candidate.name)},</p>
     <p>${intro}</p>
     <table width="100%" cellpadding="0" cellspacing="0">
       ${row('Round', opts.roundName)}
       ${row('When', opts.whenLabel)}
       ${row('Duration', `${opts.durationMinutes} minutes`)}
       ${row('Mode', opts.mode === 'offline' ? 'Offline' : 'Online')}
       ${row(opts.mode === 'offline' ? 'Address' : 'Meeting link', place)}
     </table>
     ${
       opts.responseUrls
         ? `<p style="margin-top:18px;font-weight:700;color:#0f172a;">Please confirm your availability</p>
     <table cellpadding="0" cellspacing="0"><tr>
       <td style="padding:0 8px 8px 0;"><a href="${opts.responseUrls.accept}" style="display:inline-block;background:#059669;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:10px;">Accept</a></td>
       <td style="padding:0 8px 8px 0;"><a href="${opts.responseUrls.reschedule}" style="display:inline-block;background:#d97706;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:10px;">Request reschedule</a></td>
       <td style="padding:0 0 8px 0;"><a href="${opts.responseUrls.decline}" style="display:inline-block;background:#e11d48;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:10px;">Decline</a></td>
     </tr></table>
     <p style="color:#64748b;font-size:12px;">Your interview is confirmed once you accept.</p>`
         : '<p>If you need to reschedule, reply to this email or contact HR.</p>'
     }`,
  );

  let candidateOk = false;
  let candidateVia: 'gmail' | 'hr' | undefined;
  if (opts.candidate.email) {
    const sent = await sendCandidateMail(opts.sender, opts.rescheduled ? 'interview_rescheduled' : 'interview_scheduled', {
      to: opts.candidate.email,
      subject: `${opts.rescheduled ? 'Interview rescheduled' : 'Interview scheduled'} — ${opts.jobTitle}`,
      html: candidateHtml,
    });
    candidateOk = sent.ok;
    candidateVia = sent.via;
    if (!sent.ok) errors.push(sent.error || 'Candidate mail failed');
  } else {
    errors.push('Candidate has no email');
  }

  let interviewerOk = 0;
  for (const interviewer of opts.interviewers) {
    if (!interviewer.email) continue;
    const html = wrap(
      opts.rescheduled ? 'Interview rescheduled' : 'Interview assigned',
      `<p>Hi ${escapeHtml(interviewer.name)},</p>
       <p>${opts.rescheduled ? 'An interview assigned to you has been rescheduled.' : 'You are assigned to interview'} <strong>${escapeHtml(opts.candidate.name)}</strong>.</p>
       <table width="100%" cellpadding="0" cellspacing="0">
         ${row('Position', opts.jobTitle)}
         ${row('Round', opts.roundName)}
         ${row('When', opts.whenLabel)}
         ${row('Duration', `${opts.durationMinutes} minutes`)}
         ${row('Mode', opts.mode === 'offline' ? 'Offline' : 'Online')}
         ${row(opts.mode === 'offline' ? 'Address' : 'Meeting link', place)}
         ${row('Panel', opts.panelNames.join(', '))}
         ${row('Resume', opts.resumeUrl || 'Available in ApprovaX360')}
         ${opts.responseUrls ? row('Status', 'Draft, waiting for candidate confirmation') : ''}
       </table>
       ${opts.jobDescription ? `<p style="margin-top:16px;"><strong>Job description</strong><br/>${escapeHtml(opts.jobDescription).slice(0, 1200)}</p>` : ''}
       <p style="margin-top:18px;"><a href="${opts.workspaceUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:10px;">Open evaluation</a></p>`,
    );
    const sent = await sendMail({
      to: interviewer.email,
      subject: `${opts.rescheduled ? 'Interview rescheduled' : 'Interview assigned'} — ${opts.candidate.name} · ${opts.roundName}`,
      html,
      fromEmail: HR_FROM,
    });
    if (sent.ok) interviewerOk += 1;
    else errors.push(sent.error || `Mail failed for ${interviewer.email}`);
  }

  return { candidateOk, candidateVia, interviewerOk, errors };
}

export async function sendOfferLetterMail(opts: {
  candidate: { name: string; email: string };
  jobTitle: string;
  designation: string;
  departmentName: string;
  offeredCtc?: string | number | null;
  joiningDate?: string | null;
  reportingManager?: string | null;
  employmentType?: string | null;
  workLocation?: string | null;
  notes?: string | null;
  emailSubject?: string | null;
  emailBody?: string | null;
  attachments?: { filename: string; path: string }[];
  sender?: RecruitmentMailSender;
}): Promise<{ ok: boolean; error?: string; via?: 'gmail' | 'hr' }> {
  if (!opts.candidate.email) return { ok: false, error: 'Candidate has no email' };
  const customBody = String(opts.emailBody || '').trim();
  const bodyHtml = customBody
    ? customBody
        .split(/\n{2,}/)
        .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br/>')}</p>`)
        .join('')
    : `<p>Dear ${escapeHtml(opts.candidate.name)},</p>
     <p>We are pleased to offer you the position of <strong>${escapeHtml(opts.designation || opts.jobTitle)}</strong> in <strong>${escapeHtml(opts.departmentName)}</strong>.</p>
     <table width="100%" cellpadding="0" cellspacing="0">
       ${row('Candidate', opts.candidate.name)}
       ${row('Position', opts.designation || opts.jobTitle)}
       ${row('Department', opts.departmentName)}
       ${row('Employment type', opts.employmentType || '')}
       ${row('Work location', opts.workLocation || '')}
       ${row('Offered CTC', opts.offeredCtc != null && opts.offeredCtc !== '' ? String(opts.offeredCtc) : '')}
       ${row('Joining date', opts.joiningDate || '')}
       ${row('Reporting manager', opts.reportingManager || '')}
     </table>
     ${opts.notes ? `<p style="margin-top:16px;"><strong>Additional terms</strong><br/>${escapeHtml(opts.notes)}</p>` : ''}
     <p style="margin-top:16px;">Please reply to this email to confirm acceptance or decline the offer.</p>
     <p>Regards,<br/>HR Team<br/>ApprovaX360</p>`;
  const html = wrap('Offer letter', bodyHtml);
  return sendCandidateMail(opts.sender, 'offer_letter', {
    to: opts.candidate.email,
    subject: String(opts.emailSubject || '').trim() || `Offer letter — ${opts.designation || opts.jobTitle}`,
    html,
    attachments: opts.attachments,
  });
}

export function recruitmentWorkspaceUrl(requisitionId: string): string {
  return `${appBaseUrl()}/recruitment/requisitions/${requisitionId}`;
}
