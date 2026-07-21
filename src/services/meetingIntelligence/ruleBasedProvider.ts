/**
 * Phase 2.2: Rule-based meeting intelligence provider.
 * Deterministic, no LLM calls. Designed to be replaced/augmented by an AI
 * provider implementing the same contract.
 */
import {
  MeetingIntelligenceProvider,
  IntelligenceDocument,
  IntelligenceAgendaItem,
  IntelligenceTaskSnapshot,
  ExecutiveSummary,
  ExtractedDecision,
  ResponsibilityRow,
  DetectedRisk,
  CarryForwardSuggestion,
  IntelligenceUserRef,
} from './types';
import { OVERDUE_EXEMPT_STATUSES } from '../../information/utils/overdueStatus';

const OVERDUE_EXEMPT_STATUS_SET = new Set(OVERDUE_EXEMPT_STATUSES);

const toIso = (d?: Date | string | null): string | null => {
  if (!d) return null;
  try {
    return new Date(d).toISOString();
  } catch {
    return null;
  }
};

const isOverdue = (d?: Date | string | null): boolean => {
  if (!d) return false;
  try {
    return new Date(d).getTime() < Date.now();
  } catch {
    return false;
  }
};

/** True for statuses where a past due date should not be surfaced as "overdue" — resolved or workflow-held work. */
const isCompletedTaskStatus = (s?: string | null) => Boolean(s && OVERDUE_EXEMPT_STATUS_SET.has(s));

const buildExecutiveSummary = (
  document: IntelligenceDocument,
  agendaItems: IntelligenceAgendaItem[]
): ExecutiveSummary => {
  const decisions = agendaItems.filter(
    (a) => a.category === 'decision' || (a.decision && a.decision.trim().length > 0)
  );
  const actionItems = agendaItems.filter((a) => a.category === 'action_item');
  const owners = new Set(
    actionItems
      .map((a) => a.assignedTo?.name)
      .filter((n): n is string => Boolean(n))
  );

  const headlineParts: string[] = [];
  if (document.meetingType) headlineParts.push(`${document.meetingType.replace(/_/g, ' ')} meeting`);
  if (document.chair?.name) headlineParts.push(`chaired by ${document.chair.name}`);
  if (decisions.length) headlineParts.push(`${decisions.length} decision${decisions.length === 1 ? '' : 's'}`);
  if (actionItems.length)
    headlineParts.push(`${actionItems.length} action item${actionItems.length === 1 ? '' : 's'}`);
  const headline = headlineParts.length
    ? headlineParts.join(' · ')
    : `Meeting "${document.title}" recorded`;

  const bullets: string[] = [];
  if (document.summary && document.summary.trim()) {
    bullets.push(document.summary.trim());
  }
  if (decisions.length) {
    const top = decisions.slice(0, 3).map((d) => d.title).join('; ');
    bullets.push(`Key decisions: ${top}${decisions.length > 3 ? ` (+${decisions.length - 3} more)` : ''}`);
  }
  if (actionItems.length) {
    bullets.push(
      `${actionItems.length} action item${actionItems.length === 1 ? '' : 's'} created across ${owners.size || 0} owner${owners.size === 1 ? '' : 's'}.`
    );
  }
  if (document.conclusion && document.conclusion.trim()) {
    bullets.push(`Conclusion: ${document.conclusion.trim()}`);
  }
  if (bullets.length === 0) {
    bullets.push('No discussion notes captured yet. Add a summary, decisions, or action items to populate this brief.');
  }

  return { headline, bullets, generatedBy: 'rules' };
};

const extractDecisions = (agendaItems: IntelligenceAgendaItem[]): ExtractedDecision[] => {
  return agendaItems
    .filter(
      (a) => a.category === 'decision' || (a.decision && a.decision.trim().length > 0)
    )
    .map((a) => ({
      agendaItemId: a.id,
      displayNumber: a.displayNumber || null,
      topic: a.title,
      decision: (a.decision && a.decision.trim()) || a.description?.trim() || a.title,
      decisionMaker: a.decisionMaker || null,
    }));
};

const buildResponsibilityMatrix = (
  agendaItems: IntelligenceAgendaItem[],
  taskMap: Map<string, IntelligenceTaskSnapshot>
): ResponsibilityRow[] => {
  const actionItems = agendaItems.filter((a) => a.category === 'action_item');
  const groups = new Map<string, ResponsibilityRow>();

  for (const a of actionItems) {
    const key = a.assignedToId || '__unassigned__';
    if (!groups.has(key)) {
      groups.set(key, {
        ownerId: a.assignedToId || null,
        owner: a.assignedTo || null,
        approver: a.reportTo || null,
        itemCount: 0,
        earliestDue: null,
        overdueCount: 0,
        items: [],
      });
    }
    const row = groups.get(key)!;
    const linkedTask = a.taskId ? taskMap.get(a.taskId) : undefined;
    const taskStatus = linkedTask?.status || a.status;
    const overdue = !isCompletedTaskStatus(taskStatus) && isOverdue(a.dueDate);

    row.itemCount += 1;
    if (overdue) row.overdueCount += 1;

    const dueIso = toIso(a.dueDate);
    if (dueIso) {
      if (!row.earliestDue || dueIso < row.earliestDue) row.earliestDue = dueIso;
    }
    // Use the most-recent reportTo we see for this owner (avoid mismatched approvers across items)
    if (!row.approver && a.reportTo) row.approver = a.reportTo;

    row.items.push({
      agendaItemId: a.id,
      displayNumber: a.displayNumber || null,
      title: a.title,
      dueDate: dueIso,
      priority: a.priority || null,
      taskId: a.taskId || null,
      taskStatus: taskStatus || null,
    });
  }

  return Array.from(groups.values()).sort((x, y) => {
    // Unassigned bucket first (it's a risk), then by overdue desc, then itemCount desc
    if (x.ownerId === null && y.ownerId !== null) return -1;
    if (y.ownerId === null && x.ownerId !== null) return 1;
    if (y.overdueCount !== x.overdueCount) return y.overdueCount - x.overdueCount;
    return y.itemCount - x.itemCount;
  });
};

const detectRisks = (
  agendaItems: IntelligenceAgendaItem[],
  taskMap: Map<string, IntelligenceTaskSnapshot>
): DetectedRisk[] => {
  const risks: DetectedRisk[] = [];
  // Carried-forward items belong to previous meetings; risks here cover only
  // items created in this meeting (carried overdue work shows in its own section).
  const actionItems = agendaItems.filter(
    (a) => a.category === 'action_item' && !a.isCarriedForward
  );
  const decisions = agendaItems.filter((a) => a.category === 'decision');

  if (actionItems.length === 0 && decisions.length === 0) {
    risks.push({
      severity: 'medium',
      type: 'no_action_items',
      title: 'Meeting has no action items or decisions',
      detail:
        'Without action items or decisions this MOM may not produce executable outcomes. Consider adding at least one action item.',
    });
  }

  for (const a of actionItems) {
    if (!a.assignedToId) {
      risks.push({
        agendaItemId: a.id,
        severity: 'high',
        type: 'missing_owner',
        title: a.title,
        detail: 'No owner assigned. Assign a person so a task can be created and tracked.',
      });
    }
    if (!a.dueDate) {
      risks.push({
        agendaItemId: a.id,
        severity: 'medium',
        type: 'missing_due_date',
        title: a.title,
        detail: 'No due date. Add a deadline so the task is actionable.',
      });
    }
    if (!a.reportToId) {
      risks.push({
        agendaItemId: a.id,
        severity: 'high',
        type: 'missing_approver',
        title: a.title,
        detail:
          'No approver (Report To). The Report To person validates task completion — required for the task to be created.',
      });
    }
    const linkedTask = a.taskId ? taskMap.get(a.taskId) : undefined;
    const taskStatus = linkedTask?.status || a.status;
    if (!isCompletedTaskStatus(taskStatus) && isOverdue(a.dueDate)) {
      risks.push({
        agendaItemId: a.id,
        severity: 'high',
        type: 'overdue',
        title: a.title,
        detail: `Due ${new Date(a.dueDate as any).toLocaleDateString()} — already past. Reassign or extend.`,
      });
    }
  }

  for (const d of decisions) {
    if (!d.decisionMaker && !d.decision) {
      risks.push({
        agendaItemId: d.id,
        severity: 'low',
        type: 'no_decision_maker',
        title: d.title,
        detail: 'Decision is recorded but has no decision maker. Attribute it to strengthen accountability.',
      });
    }
    if (d.decisionMaker && !d.decision) {
      risks.push({
        agendaItemId: d.id,
        severity: 'low',
        type: 'unowned_decision',
        title: d.title,
        detail: 'Decision maker assigned but no decision text recorded.',
      });
    }
  }

  // Sort by severity (high → low), then by type
  const sevWeight: Record<string, number> = { high: 0, medium: 1, low: 2 };
  return risks.sort((x, y) => {
    const s = (sevWeight[x.severity] ?? 3) - (sevWeight[y.severity] ?? 3);
    if (s !== 0) return s;
    return x.type.localeCompare(y.type);
  });
};

const suggestCarryForward = (
  agendaItems: IntelligenceAgendaItem[],
  taskMap: Map<string, IntelligenceTaskSnapshot>
): CarryForwardSuggestion[] => {
  // Only this meeting's own open actions; carried items are already tracked by the series picker
  const actionItems = agendaItems.filter(
    (a) => a.category === 'action_item' && !a.isCarriedForward
  );
  const out: CarryForwardSuggestion[] = [];

  for (const a of actionItems) {
    const linkedTask = a.taskId ? taskMap.get(a.taskId) : undefined;
    const status = linkedTask?.status || a.status;
    if (status === 'completed' || status === 'rejected' || status === 'cancelled') continue;
    let reason: CarryForwardSuggestion['reason'] = 'still_open';
    if (isOverdue(a.dueDate)) reason = 'overdue';
    else if (status === 'in_progress') reason = 'in_progress';

    out.push({
      agendaItemId: a.id,
      displayNumber: a.displayNumber || null,
      title: a.title,
      reason,
      assignedTo: a.assignedTo || null,
      dueDate: toIso(a.dueDate),
    });
  }

  return out.sort((x, y) => {
    const w: Record<string, number> = { overdue: 0, in_progress: 1, still_open: 2 };
    return (w[x.reason] ?? 3) - (w[y.reason] ?? 3);
  });
};

export class RuleBasedMeetingIntelligenceProvider implements MeetingIntelligenceProvider {
  readonly name = 'rules' as const;

  async generate(input: {
    document: IntelligenceDocument;
    agendaItems: IntelligenceAgendaItem[];
    linkedTasks: IntelligenceTaskSnapshot[];
  }) {
    const { document, agendaItems, linkedTasks } = input;
    const taskMap = new Map<string, IntelligenceTaskSnapshot>(
      linkedTasks.map((t) => [t.id, t] as [string, IntelligenceTaskSnapshot])
    );

    return {
      executiveSummary: buildExecutiveSummary(document, agendaItems),
      decisions: extractDecisions(agendaItems),
      responsibilityMatrix: buildResponsibilityMatrix(agendaItems, taskMap),
      risks: detectRisks(agendaItems, taskMap),
      carryForward: suggestCarryForward(agendaItems, taskMap),
    };
  }
}

// Suppress unused-import lint for IntelligenceUserRef (kept for future provider strict-typing)
export type _IntelligenceUserRef = IntelligenceUserRef;
