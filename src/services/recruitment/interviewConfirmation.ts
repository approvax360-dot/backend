import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import prisma from '../../database';
import { createNotification } from '../notificationService';
import { logActivity } from './recruitmentAccess';

export type CandidateResponse = 'pending' | 'accepted' | 'reschedule_requested' | 'declined';
export type ResponseAction = 'accept' | 'reschedule' | 'decline';

export type InterviewConfirmation = {
  response: CandidateResponse;
  scheduledAt: string;
  scheduledBy: string | null;
  note?: string;
  preferredSlot?: string;
  respondedAt?: string;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'interview-confirmations.json');
const TOKEN_PURPOSE = 'interview_response';
const TOKEN_TTL = '60d';

const ACTION_TO_RESPONSE: Record<ResponseAction, CandidateResponse> = {
  accept: 'accepted',
  reschedule: 'reschedule_requested',
  decline: 'declined',
};

let cache: { mtimeMs: number; data: Record<string, InterviewConfirmation> } | null = null;

function readStore(): Record<string, InterviewConfirmation> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const { mtimeMs } = fs.statSync(STORE_PATH);
    if (cache && cache.mtimeMs === mtimeMs) return cache.data;
    const data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) || {};
    cache = { mtimeMs, data };
    return data;
  } catch {
    return {};
  }
}

function writeStore(data: Record<string, InterviewConfirmation>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(data, null, 2));
  cache = null;
}

export function getInterviewConfirmation(scheduleId: string): InterviewConfirmation | null {
  return readStore()[scheduleId] || null;
}

/** Marks a schedule as a draft that waits for the candidate to confirm. */
export function resetInterviewConfirmation(scheduleId: string, scheduledAt: Date, scheduledBy: string | null) {
  const store = readStore();
  store[scheduleId] = { response: 'pending', scheduledAt: scheduledAt.toISOString(), scheduledBy };
  writeStore(store);
}

function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET required for interview response links');
  return secret;
}

function apiBase(): string {
  return (process.env.PUBLIC_API_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, '');
}

export function signInterviewResponseToken(scheduleId: string, scheduledAt: Date): string {
  return jwt.sign({ sid: scheduleId, at: scheduledAt.getTime(), purpose: TOKEN_PURPOSE }, jwtSecret(), { expiresIn: TOKEN_TTL });
}

export function interviewResponseUrls(scheduleId: string, scheduledAt: Date): Record<ResponseAction, string> {
  const token = signInterviewResponseToken(scheduleId, scheduledAt);
  const base = `${apiBase()}/api/interview-response/${encodeURIComponent(token)}`;
  return { accept: `${base}?action=accept`, reschedule: `${base}?action=reschedule`, decline: `${base}?action=decline` };
}

export function verifyInterviewResponseToken(token: string): { scheduleId: string; at: number } | null {
  try {
    const decoded = jwt.verify(token, jwtSecret()) as jwt.JwtPayload & { sid?: string; at?: number; purpose?: string };
    if (decoded?.purpose !== TOKEN_PURPOSE || typeof decoded.sid !== 'string' || typeof decoded.at !== 'number') return null;
    return { scheduleId: decoded.sid, at: decoded.at };
  } catch {
    return null;
  }
}

export async function loadScheduleForResponse(token: string) {
  const parsed = verifyInterviewResponseToken(token);
  if (!parsed) return { error: 'This link is invalid or has expired.' as const };
  const schedule = await prisma.interviewSchedule.findUnique({
    where: { id: parsed.scheduleId },
    include: {
      stage: { select: { name: true } },
      application: {
        select: {
          id: true,
          requisitionId: true,
          candidate: { select: { name: true } },
          requisition: { select: { jobTitle: true } },
        },
      },
    },
  });
  if (!schedule) return { error: 'This interview no longer exists.' as const };
  if (schedule.scheduledAt.getTime() !== parsed.at) {
    return { error: 'This interview time has changed. Please use the buttons in the latest email from us.' as const };
  }
  if (schedule.status === 'cancelled') return { error: 'This interview has been cancelled.' as const };
  if (schedule.status === 'completed') return { error: 'This interview has already taken place.' as const };
  return { schedule, confirmation: getInterviewConfirmation(schedule.id) };
}

export function isResponseAction(value: unknown): value is ResponseAction {
  return value === 'accept' || value === 'reschedule' || value === 'decline';
}

export async function recordInterviewResponse(
  token: string,
  action: ResponseAction,
  input: { note?: string; preferredSlot?: string },
): Promise<{ ok: true; response: CandidateResponse } | { ok: false; error: string }> {
  const loaded = await loadScheduleForResponse(token);
  if ('error' in loaded) return { ok: false, error: loaded.error as string };
  const { schedule, confirmation } = loaded;
  const response = ACTION_TO_RESPONSE[action];
  const note = String(input.note || '').trim().slice(0, 1000);
  const preferredSlot = String(input.preferredSlot || '').trim().slice(0, 200);

  const store = readStore();
  store[schedule.id] = {
    response,
    scheduledAt: schedule.scheduledAt.toISOString(),
    scheduledBy: confirmation?.scheduledBy || null,
    ...(note ? { note } : {}),
    ...(preferredSlot ? { preferredSlot } : {}),
    respondedAt: new Date().toISOString(),
  };
  writeStore(store);

  const candidateName = schedule.application.candidate.name;
  const roundName = schedule.stage.name;
  const summary =
    response === 'accepted'
      ? `${candidateName} confirmed ${roundName}`
      : response === 'reschedule_requested'
        ? `${candidateName} requested a new time for ${roundName}${preferredSlot ? ` (prefers ${preferredSlot})` : ''}`
        : `${candidateName} declined ${roundName}`;

  await logActivity({
    requisitionId: schedule.application.requisitionId,
    applicationId: schedule.application.id,
    actorId: null,
    type: `interview_${response}`,
    message: note ? `${summary}: ${note}` : summary,
  }).catch(() => undefined);

  let interviewerIds: string[] = [];
  try {
    interviewerIds = JSON.parse(schedule.interviewerIds || '[]');
  } catch {
    interviewerIds = [];
  }
  const recipients = new Set<string>(confirmation?.scheduledBy ? [confirmation.scheduledBy] : []);
  if (response === 'accepted' || response === 'declined') interviewerIds.forEach((id) => recipients.add(id));
  const titles: Record<CandidateResponse, string> = {
    pending: 'Interview pending',
    accepted: 'Interview confirmed by candidate',
    reschedule_requested: 'Candidate requested reschedule',
    declined: 'Candidate declined interview',
  };
  for (const userId of recipients) {
    await createNotification({
      userId,
      type: `interview_${response}`,
      title: titles[response],
      message: summary,
      link: `/recruitment/requisitions/${schedule.application.requisitionId}`,
    }).catch(() => undefined);
  }

  return { ok: true, response };
}
