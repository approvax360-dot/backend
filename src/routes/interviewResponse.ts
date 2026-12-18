import { Router, Request, Response } from 'express';
import {
  CandidateResponse,
  isResponseAction,
  loadScheduleForResponse,
  recordInterviewResponse,
  ResponseAction,
} from '../services/recruitment/interviewConfirmation';

const router = Router();

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${escapeHtml(title)}</title>
  </head>
  <body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <div style="max-width:560px;margin:32px auto;padding:0 12px;">
      <div style="background:#ffffff;border-radius:16px;overflow:hidden;">
        <div style="background:#312e81;padding:22px 24px;">
          <div style="color:#c7d2fe;font-size:11px;letter-spacing:.12em;text-transform:uppercase;">ApprovaX360 HR</div>
          <div style="margin-top:6px;color:#ffffff;font-size:22px;font-weight:700;">${escapeHtml(title)}</div>
        </div>
        <div style="padding:22px 24px;font-size:14px;line-height:1.55;color:#334155;">${body}</div>
      </div>
    </div>
  </body>
</html>`;
}

const RESPONSE_TEXT: Record<CandidateResponse, string> = {
  pending: 'Waiting for your confirmation',
  accepted: 'You confirmed this interview',
  reschedule_requested: 'You asked for a new time',
  declined: 'You declined this interview',
};

const ACTION_COPY: Record<ResponseAction, { title: string; button: string; color: string }> = {
  accept: { title: 'Confirm your interview', button: 'Confirm I will attend', color: '#059669' },
  reschedule: { title: 'Request a new time', button: 'Send reschedule request', color: '#d97706' },
  decline: { title: 'Decline the interview', button: 'Decline interview', color: '#e11d48' },
};

const field =
  'width:100%;box-sizing:border-box;border:1px solid #cbd5e1;border-radius:10px;padding:10px 12px;font-size:14px;font-family:inherit;';

router.get('/:token', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const loaded = await loadScheduleForResponse(req.params.token);
  if ('error' in loaded) {
    res.status(410).send(page('Interview link', `<p>${escapeHtml(loaded.error as string)}</p>`));
    return;
  }
  const { schedule, confirmation } = loaded;
  const action: ResponseAction = isResponseAction(req.query.action) ? req.query.action : 'accept';
  const copy = ACTION_COPY[action];
  const whenLabel = schedule.scheduledAt.toLocaleString('en-IN', { timeZone: schedule.timezone, dateStyle: 'full', timeStyle: 'short' });
  const current = confirmation && confirmation.response !== 'pending'
    ? `<p style="background:#eef2ff;border-radius:10px;padding:10px 12px;color:#3730a3;">${escapeHtml(RESPONSE_TEXT[confirmation.response])}. You can change your answer below.</p>`
    : '';
  const extraFields =
    action === 'reschedule'
      ? `<label style="display:block;margin-top:14px;font-weight:600;">Preferred date and time</label>
         <input name="preferredSlot" style="${field}" placeholder="e.g. Monday 22 Dec, after 3 PM" />
         <label style="display:block;margin-top:14px;font-weight:600;">Reason (optional)</label>
         <textarea name="note" rows="3" style="${field}"></textarea>`
      : action === 'decline'
        ? `<label style="display:block;margin-top:14px;font-weight:600;">Reason (optional)</label>
           <textarea name="note" rows="3" style="${field}"></textarea>`
        : '';
  const otherActions = (['accept', 'reschedule', 'decline'] as ResponseAction[])
    .filter((a) => a !== action)
    .map((a) => `<a href="?action=${a}" style="color:#4f46e5;margin-right:14px;">${escapeHtml(ACTION_COPY[a].title)}</a>`)
    .join('');

  res.send(
    page(
      copy.title,
      `<p>Hi ${escapeHtml(schedule.application.candidate.name)},</p>
       ${current}
       <table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 4px;">
         <tr><td style="padding:6px 0;color:#64748b;width:120px;">Position</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(schedule.application.requisition.jobTitle)}</td></tr>
         <tr><td style="padding:6px 0;color:#64748b;">Round</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(schedule.stage.name)}</td></tr>
         <tr><td style="padding:6px 0;color:#64748b;">When</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(whenLabel)}</td></tr>
         <tr><td style="padding:6px 0;color:#64748b;">Duration</td><td style="padding:6px 0;font-weight:600;">${schedule.durationMinutes} minutes</td></tr>
       </table>
       <form method="post" action="" style="margin-top:10px;">
         <input type="hidden" name="action" value="${action}" />
         ${extraFields}
         <button type="submit" style="margin-top:18px;background:${copy.color};color:#ffffff;border:0;border-radius:10px;padding:12px 18px;font-size:14px;font-weight:700;cursor:pointer;">${escapeHtml(copy.button)}</button>
       </form>
       <p style="margin-top:20px;font-size:13px;">${otherActions}</p>`,
    ),
  );
});

router.post('/:token', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const action = req.body?.action;
  if (!isResponseAction(action)) {
    res.status(400).send(page('Interview link', '<p>Choose confirm, reschedule, or decline.</p>'));
    return;
  }
  const result = await recordInterviewResponse(req.params.token, action, {
    note: req.body?.note,
    preferredSlot: req.body?.preferredSlot,
  });
  if (!result.ok) {
    res.status(410).send(page('Interview link', `<p>${escapeHtml(result.error)}</p>`));
    return;
  }
  const message: Record<CandidateResponse, string> = {
    pending: '',
    accepted: 'Thank you. Your interview is confirmed and the panel has been informed.',
    reschedule_requested: 'Thank you. HR will get back to you with a new time.',
    declined: 'Thank you for letting us know. HR has been informed.',
  };
  res.send(page(RESPONSE_TEXT[result.response], `<p>${escapeHtml(message[result.response])}</p>`));
});

export default router;
