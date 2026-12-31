import fs from 'fs';
import path from 'path';
import prisma from '../../database';

export type EvaluationCriterion = {
  key: string;
  name: string;
  lookFor: string;
  maxMarks: 5;
};

export type EvaluationRound = {
  key: string;
  order: number;
  name: string;
  interviewerRole: string;
  focus: string;
  maxMarks: 20;
  passMark: 12;
  criteria: EvaluationCriterion[];
};

export type EvaluationTemplate = {
  id: string;
  name: string;
  description: string;
  totalMarks: 60;
  passPercent: 60;
  scoreLabels: string[];
  rounds: EvaluationRound[];
  finalDecision: {
    strongHireMin: 48;
    hireMin: 39;
  };
  directorDecisions: { value: string; label: string }[];
};

type Store = {
  defaults: Record<string, string>;
  requisitions: Record<string, string>;
};

export const TEMPLATE_1_ID = 'template-1';

export const LEGACY_STAGE_NAMES = [
  'Technical Screening',
  'Technical Deep Dive',
  'Managerial Round',
  'HR Discussion',
];

export const TEMPLATE_1: EvaluationTemplate = {
  id: TEMPLATE_1_ID,
  name: 'Template 1 — Candidate Evaluation Sheet',
  description: 'Three interview rounds totaling 60 marks. Rate each criterion 1–5. A candidate proceeds only if the round score reaches 60% (12 of 20).',
  totalMarks: 60,
  passPercent: 60,
  scoreLabels: ['Poor', 'Weak', 'Acceptable', 'Good', 'Outstanding'],
  rounds: [
    {
      key: 'screening',
      order: 1,
      name: 'Screening (HR)',
      interviewerRole: 'HR',
      focus: 'CV and experience match, communication, practical fit, attitude and stability',
      maxMarks: 20,
      passMark: 12,
      criteria: [
        { key: 'cv_experience', name: 'CV & experience match', lookFor: 'Similar role, projects and scale; clear career track', maxMarks: 5 },
        { key: 'communication', name: 'Communication', lookFor: 'Clear, concise, listens; answers to the point', maxMarks: 5 },
        { key: 'practical_fit', name: 'Practical fit', lookFor: 'CTC within budget, notice workable, can travel to site', maxMarks: 5 },
        { key: 'attitude_stability', name: 'Attitude & stability', lookFor: 'Sound reasons for leaving; likely to stay 2+ years', maxMarks: 5 },
      ],
    },
    {
      key: 'technical',
      order: 2,
      name: 'Technical (Dept head)',
      interviewerRole: 'Department head',
      focus: 'Role knowledge, problem-solving, past results, tools and systems',
      maxMarks: 20,
      passMark: 12,
      criteria: [
        { key: 'role_knowledge', name: 'Role knowledge & skills', lookFor: 'Knows the processes, rules and standards the job needs', maxMarks: 5 },
        { key: 'problem_solving', name: 'Problem-solving', lookFor: 'Works through a real case or scenario correctly', maxMarks: 5 },
        { key: 'past_results', name: 'Past results', lookFor: 'Specific outcomes with numbers, not just duties', maxMarks: 5 },
        { key: 'tools_systems', name: 'Tools & systems', lookFor: 'Excel, ERP, AutoCAD or role software as relevant', maxMarks: 5 },
      ],
    },
    {
      key: 'operational',
      order: 3,
      name: 'Operational (Ops head)',
      interviewerRole: 'Operations head',
      focus: 'Execution, coordination, ownership, integrity and culture fit',
      maxMarks: 20,
      passMark: 12,
      criteria: [
        { key: 'execution_planning', name: 'Execution & planning', lookFor: 'Plans work, tracks timelines, follows to closure', maxMarks: 5 },
        { key: 'coordination', name: 'Coordination', lookFor: 'Handles site staff, vendors, consultants and clients', maxMarks: 5 },
        { key: 'ownership', name: 'Ownership & accountability', lookFor: 'Owns mistakes, escalates on time, documents decisions', maxMarks: 5 },
        { key: 'integrity_culture', name: 'Integrity & culture fit', lookFor: 'Consistent story, honest answers, matches our values', maxMarks: 5 },
      ],
    },
  ],
  finalDecision: { strongHireMin: 48, hireMin: 39 },
  directorDecisions: [
    { value: 'approve', label: 'Approve' },
    { value: 'approve_with_conditions', label: 'Approve with conditions' },
    { value: 'hold', label: 'Hold' },
    { value: 'reject', label: 'Reject' },
  ],
};

const TEMPLATES: EvaluationTemplate[] = [TEMPLATE_1];
const STORE_PATH = path.join(process.cwd(), 'data', 'recruitment-evaluation-templates.json');

function readStore(): Store {
  try {
    if (!fs.existsSync(STORE_PATH)) return { defaults: {}, requisitions: {} };
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return {
      defaults: parsed?.defaults && typeof parsed.defaults === 'object' ? parsed.defaults : {},
      requisitions: parsed?.requisitions && typeof parsed.requisitions === 'object' ? parsed.requisitions : {},
    };
  } catch {
    return { defaults: {}, requisitions: {} };
  }
}

function writeStore(store: Store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function listEvaluationTemplates(): EvaluationTemplate[] {
  return TEMPLATES;
}

export function getEvaluationTemplate(templateId?: string | null): EvaluationTemplate {
  return TEMPLATES.find((row) => row.id === templateId) || TEMPLATE_1;
}

export function getDefaultEvaluationTemplateId(organizationId: string): string {
  const stored = readStore().defaults[organizationId];
  return getEvaluationTemplate(stored).id;
}

export function getDefaultEvaluationTemplate(organizationId: string): EvaluationTemplate {
  return getEvaluationTemplate(getDefaultEvaluationTemplateId(organizationId));
}

export function setDefaultEvaluationTemplate(organizationId: string, templateId: string): EvaluationTemplate {
  const template = TEMPLATES.find((row) => row.id === templateId);
  if (!template) {
    throw new Error('Unknown evaluation template');
  }
  const store = readStore();
  store.defaults[organizationId] = template.id;
  writeStore(store);
  return template;
}

export function getRequisitionTemplateId(requisitionId: string, organizationId: string): string {
  const stored = readStore().requisitions[requisitionId];
  return getEvaluationTemplate(stored || getDefaultEvaluationTemplateId(organizationId)).id;
}

export function hasRequisitionTemplate(requisitionId: string): boolean {
  return !!readStore().requisitions[requisitionId];
}

export function getRequisitionEvaluationTemplate(requisitionId: string, organizationId: string): EvaluationTemplate {
  return getEvaluationTemplate(getRequisitionTemplateId(requisitionId, organizationId));
}

export function bindRequisitionTemplate(requisitionId: string, templateId: string): EvaluationTemplate {
  const template = getEvaluationTemplate(templateId);
  const store = readStore();
  store.requisitions[requisitionId] = template.id;
  writeStore(store);
  return template;
}

export function stagesForTemplate(template: EvaluationTemplate) {
  return template.rounds.map((round) => ({
    name: round.name,
    roundOrder: round.order,
    focus: round.focus,
  }));
}

export function resolveRound(template: EvaluationTemplate, stage?: { name?: string | null; roundOrder?: number | null } | null): EvaluationRound {
  const name = String(stage?.name || '').toLowerCase();
  const byName = template.rounds.find((round) => {
    const short = round.name.toLowerCase();
    return name.includes(round.key) || name.includes(short) || short.includes(name);
  });
  if (byName) return byName;
  const byOrder = template.rounds.find((round) => round.order === Number(stage?.roundOrder));
  return byOrder || template.rounds[Math.min(template.rounds.length, Math.max(1, Number(stage?.roundOrder) || 1)) - 1] || template.rounds[0];
}

function clampRating(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < 1 || rounded > 5) return null;
  return rounded;
}

function parseScoreObject(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object') return raw as Record<string, any>;
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function normalizeEvaluationScores(
  raw: unknown,
  template: EvaluationTemplate,
  stage?: { name?: string | null; roundOrder?: number | null } | null,
): { ok: true; scores: Record<string, unknown> } | { ok: false; error: string } {
  const parsed = parseScoreObject(raw);
  const round = resolveRound(template, stage);
  const incoming = parsed.criteria && typeof parsed.criteria === 'object' ? parsed.criteria : parsed;
  const criteria: Record<string, { rating: number; notes: string }> = {};
  let roundTotal = 0;
  for (const item of round.criteria) {
    const cell = incoming[item.key];
    const rating = clampRating(cell && typeof cell === 'object' ? cell.rating : cell);
    if (rating == null) {
      return { ok: false, error: `Rate ${item.name} from 1 to 5` };
    }
    const notes = cell && typeof cell === 'object' ? String(cell.notes || '').trim() : '';
    criteria[item.key] = { rating, notes };
    roundTotal += rating;
  }
  return {
    ok: true,
    scores: {
      templateId: template.id,
      roundKey: round.key,
      roundName: round.name,
      criteria,
      roundTotal,
      maxMarks: round.maxMarks,
      passMark: round.passMark,
      passed: roundTotal >= round.passMark,
    },
  };
}

export function roundTotalFromScores(raw: unknown): number | null {
  const parsed = parseScoreObject(raw);
  if (Number.isFinite(Number(parsed.roundTotal))) return Number(parsed.roundTotal);
  if (parsed.criteria && typeof parsed.criteria === 'object') {
    const ratings = Object.values(parsed.criteria).map((cell: any) => Number(cell?.rating ?? cell));
    if (ratings.length && ratings.every((n) => Number.isFinite(n))) return ratings.reduce((sum, n) => sum + n, 0);
  }
  const legacy = [parsed.technical, parsed.communication].map(Number).filter((n) => Number.isFinite(n));
  if (legacy.length) return legacy.reduce((sum, n) => sum + n, 0);
  return null;
}

export function hireRecommendation(total: number, template: EvaluationTemplate = TEMPLATE_1): string {
  if (total >= template.finalDecision.strongHireMin) return 'Strong hire';
  if (total >= template.finalDecision.hireMin) return 'Hire';
  return 'Do not hire';
}

function isLegacyPipeline(stages: { name: string }[]) {
  if (!stages.length) return true;
  return stages.length === LEGACY_STAGE_NAMES.length && stages.every((stage, index) => stage.name === LEGACY_STAGE_NAMES[index]);
}

function isTemplatePipeline(stages: { name: string }[], template: EvaluationTemplate) {
  return stages.length === template.rounds.length && stages.every((stage, index) => stage.name === template.rounds[index].name);
}

export async function applyTemplateRounds(requisitionId: string, template: EvaluationTemplate): Promise<{ applied: boolean; reason?: string }> {
  const existing = await prisma.interviewStage.findMany({
    where: { requisitionId },
    include: { _count: { select: { interviews: true } } },
    orderBy: { roundOrder: 'asc' },
  });
  if (existing.some((stage) => stage._count.interviews > 0)) {
    bindRequisitionTemplate(requisitionId, template.id);
    return { applied: false, reason: 'Interviews are already scheduled, so the current rounds were kept.' };
  }
  if (existing.length) {
    await prisma.interviewStage.deleteMany({ where: { requisitionId } });
  }
  await prisma.interviewStage.createMany({
    data: template.rounds.map((round, index) => ({
      requisitionId,
      name: round.name,
      roundOrder: round.order,
      focus: round.focus,
      interviewerIds: existing[index]?.interviewerIds || '[]',
    })),
  });
  bindRequisitionTemplate(requisitionId, template.id);
  return { applied: true };
}

export async function ensureRequisitionPipeline(organizationId: string, requisitionId: string): Promise<EvaluationTemplate> {
  const template = getRequisitionEvaluationTemplate(requisitionId, organizationId);
  if (!hasRequisitionTemplate(requisitionId)) bindRequisitionTemplate(requisitionId, template.id);
  const stages = await prisma.interviewStage.findMany({
    where: { requisitionId },
    orderBy: { roundOrder: 'asc' },
    select: { name: true },
  });
  if (isTemplatePipeline(stages, template)) return template;
  if (isLegacyPipeline(stages) || !stages.length) {
    await applyTemplateRounds(requisitionId, template);
  }
  return template;
}
