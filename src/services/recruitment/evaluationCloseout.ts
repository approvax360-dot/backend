import fs from 'fs';
import path from 'path';

export type EvaluationCloseout = {
  offeredCtc?: string;
  joiningDate?: string;
  approvedBy?: string;
  directorRemarks?: string;
  directorDecision?: string;
  directorSignature?: string;
  operationsHeadSignature?: string;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'recruitment-evaluation-closeout.json');
const DIRECTOR_DECISIONS = ['approve', 'approve_with_conditions', 'hold', 'reject'];

function readStore(): Record<string, EvaluationCloseout> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, EvaluationCloseout>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

function clean(value: unknown) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

export function emptyEvaluationCloseout(): EvaluationCloseout {
  return {};
}

export function getEvaluationCloseout(applicationId: string): EvaluationCloseout {
  const row = readStore()[applicationId];
  return row && typeof row === 'object' ? row : emptyEvaluationCloseout();
}

export function saveEvaluationCloseout(applicationId: string, patch: Partial<EvaluationCloseout>): EvaluationCloseout {
  const current = getEvaluationCloseout(applicationId);
  const decision = patch.directorDecision === undefined ? current.directorDecision : clean(patch.directorDecision);
  if (decision && !DIRECTOR_DECISIONS.includes(decision)) {
    throw new Error('Choose Approve, Approve with conditions, Hold, or Reject');
  }
  const next: EvaluationCloseout = {
    offeredCtc: patch.offeredCtc === undefined ? current.offeredCtc : clean(patch.offeredCtc),
    joiningDate: patch.joiningDate === undefined ? current.joiningDate : clean(patch.joiningDate),
    approvedBy: patch.approvedBy === undefined ? current.approvedBy : clean(patch.approvedBy),
    directorRemarks: patch.directorRemarks === undefined ? current.directorRemarks : String(patch.directorRemarks || '').trim(),
    directorDecision: decision || undefined,
    directorSignature: patch.directorSignature === undefined ? current.directorSignature : clean(patch.directorSignature),
    operationsHeadSignature: patch.operationsHeadSignature === undefined ? current.operationsHeadSignature : clean(patch.operationsHeadSignature),
  };
  const store = readStore();
  store[applicationId] = next;
  writeStore(store);
  return next;
}
