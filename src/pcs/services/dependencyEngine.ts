/**
 * PCS Dependency Engine v1
 *
 * Phase 1A: finish_to_start (hard/soft via violationBehavior) + lag.
 * approval_gate / constraint_gate / start_to_start → not configured (1B).
 *
 * Critical chain = longest currently-blocking predecessor path (not full CPM).
 */

import { addDays } from 'date-fns';
import prisma from '../../database';
import {
  getOrganizationSettings,
  isWorkingDay,
  OrganizationWorkingDaysSettings,
} from '../../utils/workingDaysCalculator';

export type PcsDependencyEntityType = 'work_package_instance' | 'work_item';

export type PcsDependencyRuleType =
  | 'finish_to_start'
  | 'start_to_start'
  | 'lag'
  | 'approval_gate'
  | 'constraint_gate'
  | 'hard'
  | 'soft';

export const PHASE_1A_RULE_TYPES = ['finish_to_start', 'lag', 'hard', 'soft'] as const;
export const NOT_CONFIGURED_RULE_TYPES = [
  'approval_gate',
  'constraint_gate',
  'start_to_start',
] as const;

export interface DependencyEvaluationInput {
  organizationId: string;
  projectId: string;
  entityType: PcsDependencyEntityType;
  entityId: string;
  asOf?: Date;
}

export interface DependencyBlocker {
  type: string;
  id: string;
  ruleCode?: string;
  ruleType?: string;
  bindingId?: string;
  reason: string;
  severity: 'block' | 'warn' | 'escalate';
}

export interface DependencyEvaluationResult {
  blockedBy: DependencyBlocker[];
  warnings: DependencyBlocker[];
  criticalChain: string[];
  ruleTypesNotConfigured: string[];
  cyclesDetected: string[][];
}

export interface DependencyEntitySnapshot {
  type: PcsDependencyEntityType;
  id: string;
  lifecycleStatus: string;
  percentComplete?: number | null;
  actualStart?: Date | null;
  actualFinish?: Date | null;
  plannedStart?: Date | null;
  plannedFinish?: Date | null;
}

export interface DependencyRuleSnapshot {
  id: string;
  code: string;
  ruleType: string;
  lagDays?: number | null;
  lagType?: string | null;
  violationBehavior: string;
}

export interface DependencyBindingSnapshot {
  id: string;
  ruleDefinitionId: string;
  predecessorType: string;
  predecessorId: string;
  successorType: string;
  successorId: string;
  overrideLagDays?: number | null;
  isActive: boolean;
}

export interface DependencyGraphInput {
  entityType: PcsDependencyEntityType;
  entityId: string;
  entities: Map<string, DependencyEntitySnapshot>;
  bindings: DependencyBindingSnapshot[];
  rules: Map<string, DependencyRuleSnapshot>;
  asOf: Date;
  addLagDays: (from: Date, days: number, lagType: 'calendar' | 'working') => Date;
}

export function entityKey(type: string, id: string): string {
  return `${type}:${id}`;
}

export function parseEntityKey(key: string): { type: string; id: string } {
  const idx = key.indexOf(':');
  if (idx < 0) return { type: 'unknown', id: key };
  return { type: key.slice(0, idx), id: key.slice(idx + 1) };
}

const FINISHED_STATUSES = new Set(['completed', 'verified']);

export function isEntityFinished(entity: DependencyEntitySnapshot): boolean {
  if (FINISHED_STATUSES.has(entity.lifecycleStatus)) return true;
  if (entity.type === 'work_item' && (entity.percentComplete ?? 0) >= 100) return true;
  return false;
}

function predecessorFinishDate(entity: DependencyEntitySnapshot): Date | null {
  return entity.actualFinish ?? entity.plannedFinish ?? null;
}

function normalizeSeverity(behavior: string): 'block' | 'warn' | 'escalate' {
  if (behavior === 'warn') return 'warn';
  if (behavior === 'escalate') return 'escalate';
  return 'block';
}

/** Hard rules block; warn is soft; escalate blocks in 1A (acts as hard until escalation wiring). */
function isHardBlock(severity: 'block' | 'warn' | 'escalate'): boolean {
  return severity === 'block' || severity === 'escalate';
}

function resolveEffectiveRuleType(rule: DependencyRuleSnapshot): string {
  // Allow org libraries to use hard/soft as ruleType aliases for FS
  if (rule.ruleType === 'hard' || rule.ruleType === 'soft') {
    return 'finish_to_start';
  }
  return rule.ruleType;
}

function resolveViolationBehavior(rule: DependencyRuleSnapshot): string {
  if (rule.ruleType === 'soft') return 'warn';
  if (rule.ruleType === 'hard') return rule.violationBehavior === 'warn' ? 'warn' : 'block';
  return rule.violationBehavior || 'block';
}

function evaluateBinding(
  binding: DependencyBindingSnapshot,
  rule: DependencyRuleSnapshot,
  predecessor: DependencyEntitySnapshot | undefined,
  asOf: Date,
  addLagDays: DependencyGraphInput['addLagDays']
): { blocker?: DependencyBlocker; notConfigured?: string } {
  const effectiveType = resolveEffectiveRuleType(rule);
  const severity = normalizeSeverity(resolveViolationBehavior(rule));

  if ((NOT_CONFIGURED_RULE_TYPES as readonly string[]).includes(effectiveType)) {
    return { notConfigured: effectiveType };
  }

  if (effectiveType !== 'finish_to_start' && effectiveType !== 'lag') {
    return { notConfigured: effectiveType };
  }

  const base = {
    type: binding.predecessorType,
    id: binding.predecessorId,
    ruleCode: rule.code,
    ruleType: rule.ruleType,
    bindingId: binding.id,
    severity,
  };

  if (!predecessor) {
    return {
      blocker: {
        ...base,
        reason: 'Predecessor entity not found',
      },
    };
  }

  const lagDays = binding.overrideLagDays ?? rule.lagDays ?? 0;
  const lagType = (rule.lagType === 'working' ? 'working' : 'calendar') as 'calendar' | 'working';

  if (effectiveType === 'lag' && lagDays <= 0) {
    return {
      blocker: {
        ...base,
        reason: 'Lag rule requires lagDays > 0',
      },
    };
  }

  if (!isEntityFinished(predecessor)) {
    return {
      blocker: {
        ...base,
        reason: `Predecessor not finished (status: ${predecessor.lifecycleStatus})`,
      },
    };
  }

  if (lagDays > 0) {
    const finish = predecessorFinishDate(predecessor);
    if (!finish) {
      return {
        blocker: {
          ...base,
          reason: 'Predecessor finish date required to evaluate lag',
        },
      };
    }
    const lagEnd = addLagDays(finish, lagDays, lagType);
    if (asOf < lagEnd) {
      return {
        blocker: {
          ...base,
          reason: `Lag of ${lagDays} ${lagType} day(s) not elapsed (available after ${lagEnd.toISOString().slice(0, 10)})`,
        },
      };
    }
  }

  return {};
}

/**
 * Detect directed cycles in the binding graph.
 * Returns list of cycles as arrays of entity keys.
 */
export function detectCycles(bindings: DependencyBindingSnapshot[]): string[][] {
  const adj = new Map<string, string[]>();
  for (const b of bindings) {
    if (!b.isActive) continue;
    const from = entityKey(b.predecessorType, b.predecessorId);
    const to = entityKey(b.successorType, b.successorId);
    const list = adj.get(from) ?? [];
    list.push(to);
    adj.set(from, list);
  }

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const parent = new Map<string, string | null>();
  const cycles: string[][] = [];

  const nodes = new Set<string>();
  for (const b of bindings) {
    if (!b.isActive) continue;
    nodes.add(entityKey(b.predecessorType, b.predecessorId));
    nodes.add(entityKey(b.successorType, b.successorId));
  }

  function extractCycle(u: string, v: string): string[] {
    const cycle = [v, u];
    let cur: string | null | undefined = u;
    while (cur && cur !== v) {
      cur = parent.get(cur) ?? null;
      if (cur) cycle.push(cur);
      if (cycle.length > nodes.size + 1) break;
    }
    return cycle.reverse();
  }

  function dfs(u: string) {
    color.set(u, GRAY);
    for (const v of adj.get(u) ?? []) {
      const c = color.get(v) ?? WHITE;
      if (c === WHITE) {
        parent.set(v, u);
        dfs(v);
      } else if (c === GRAY) {
        cycles.push(extractCycle(u, v));
      }
    }
    color.set(u, BLACK);
  }

  for (const n of nodes) {
    if ((color.get(n) ?? WHITE) === WHITE) {
      parent.set(n, null);
      dfs(n);
    }
  }

  return cycles;
}

/**
 * Returns true if adding edge predecessor → successor would create a cycle.
 */
export function wouldCreateCycle(
  bindings: DependencyBindingSnapshot[],
  predecessorType: string,
  predecessorId: string,
  successorType: string,
  successorId: string
): boolean {
  const proposed: DependencyBindingSnapshot = {
    id: '__proposed__',
    ruleDefinitionId: '__',
    predecessorType,
    predecessorId,
    successorType,
    successorId,
    isActive: true,
  };
  return detectCycles([...bindings, proposed]).length > 0;
}

/**
 * Longest path of hard-blocking edges upstream into the target entity.
 */
export function findCriticalChain(
  targetKey: string,
  hardBlockEdges: Array<{ from: string; to: string }>
): string[] {
  const preds = new Map<string, string[]>();
  for (const e of hardBlockEdges) {
    const list = preds.get(e.to) ?? [];
    list.push(e.from);
    preds.set(e.to, list);
  }

  let best: string[] = [targetKey];

  function dfs(node: string, path: string[], visiting: Set<string>) {
    const upstream = preds.get(node) ?? [];
    if (upstream.length === 0) {
      if (path.length > best.length) best = [...path];
      return;
    }
    for (const p of upstream) {
      if (visiting.has(p)) continue;
      visiting.add(p);
      path.push(p);
      dfs(p, path, visiting);
      path.pop();
      visiting.delete(p);
    }
  }

  dfs(targetKey, [targetKey], new Set([targetKey]));
  return best.reverse();
}

/**
 * Pure, sync graph evaluation — unit-testable without Prisma.
 */
export function evaluateDependencyGraph(input: DependencyGraphInput): DependencyEvaluationResult {
  const targetKey = entityKey(input.entityType, input.entityId);
  const active = input.bindings.filter((b) => b.isActive);
  const cyclesDetected = detectCycles(active);

  const blockedBy: DependencyBlocker[] = [];
  const warnings: DependencyBlocker[] = [];
  const notConfigured = new Set<string>(['approval_gate', 'constraint_gate']);
  const hardBlockEdges: Array<{ from: string; to: string }> = [];

  const incoming = active.filter(
    (b) => b.successorType === input.entityType && b.successorId === input.entityId
  );

  for (const binding of incoming) {
    const rule = input.rules.get(binding.ruleDefinitionId);
    if (!rule) {
      blockedBy.push({
        type: binding.predecessorType,
        id: binding.predecessorId,
        bindingId: binding.id,
        reason: 'Rule definition missing',
        severity: 'block',
      });
      hardBlockEdges.push({
        from: entityKey(binding.predecessorType, binding.predecessorId),
        to: targetKey,
      });
      continue;
    }

    const predKey = entityKey(binding.predecessorType, binding.predecessorId);
    const predecessor = input.entities.get(predKey);
    const result = evaluateBinding(binding, rule, predecessor, input.asOf, input.addLagDays);

    if (result.notConfigured) {
      notConfigured.add(result.notConfigured);
      continue;
    }

    if (result.blocker) {
      if (isHardBlock(result.blocker.severity)) {
        blockedBy.push(result.blocker);
        hardBlockEdges.push({ from: predKey, to: targetKey });
      } else {
        warnings.push(result.blocker);
      }
    }
  }

  // Extend critical chain through transitive hard blockers on predecessors
  const allHardEdges = [...hardBlockEdges];
  for (const binding of active) {
    const rule = input.rules.get(binding.ruleDefinitionId);
    if (!rule) continue;
    const effectiveType = resolveEffectiveRuleType(rule);
    if ((NOT_CONFIGURED_RULE_TYPES as readonly string[]).includes(effectiveType)) continue;
    if (effectiveType !== 'finish_to_start' && effectiveType !== 'lag') continue;

    const severity = normalizeSeverity(resolveViolationBehavior(rule));
    if (!isHardBlock(severity)) continue;

    const pred = input.entities.get(entityKey(binding.predecessorType, binding.predecessorId));
    const evalResult = evaluateBinding(
      binding,
      rule,
      pred,
      input.asOf,
      input.addLagDays
    );
    if (evalResult.blocker && isHardBlock(evalResult.blocker.severity)) {
      allHardEdges.push({
        from: entityKey(binding.predecessorType, binding.predecessorId),
        to: entityKey(binding.successorType, binding.successorId),
      });
    }
  }

  const criticalChain =
    blockedBy.length > 0 ? findCriticalChain(targetKey, allHardEdges) : [];

  return {
    blockedBy,
    warnings,
    criticalChain,
    ruleTypesNotConfigured: Array.from(notConfigured).sort(),
    cyclesDetected,
  };
}

export function createCalendarLagAdder(
  settings?: OrganizationWorkingDaysSettings
): DependencyGraphInput['addLagDays'] {
  const workingSettings = settings ?? { workingDays: [1, 2, 3, 4, 5], holidays: [] };
  return (from, days, lagType) => {
    if (days <= 0) return from;
    if (lagType === 'calendar') {
      return addDays(from, days);
    }
    let current = from;
    let advanced = 0;
    while (advanced < days) {
      current = addDays(current, 1);
      if (isWorkingDay(current, workingSettings)) {
        advanced++;
      }
    }
    return current;
  };
}

/**
 * Load project graph and evaluate dependencies for one entity.
 */
export async function evaluateDependencies(
  input: DependencyEvaluationInput
): Promise<DependencyEvaluationResult> {
  const asOf = input.asOf ?? new Date();

  const bindings = await prisma.pcsDependencyBinding.findMany({
    where: {
      projectId: input.projectId,
      organizationId: input.organizationId,
      isActive: true,
    },
    include: { ruleDefinition: true },
  });

  const ruleMap = new Map<string, DependencyRuleSnapshot>();
  const bindingSnapshots: DependencyBindingSnapshot[] = [];

  for (const b of bindings) {
    bindingSnapshots.push({
      id: b.id,
      ruleDefinitionId: b.ruleDefinitionId,
      predecessorType: b.predecessorType,
      predecessorId: b.predecessorId,
      successorType: b.successorType,
      successorId: b.successorId,
      overrideLagDays: b.overrideLagDays,
      isActive: b.isActive,
    });
    if (b.ruleDefinition && !ruleMap.has(b.ruleDefinitionId)) {
      ruleMap.set(b.ruleDefinitionId, {
        id: b.ruleDefinition.id,
        code: b.ruleDefinition.code,
        ruleType: b.ruleDefinition.ruleType,
        lagDays: b.ruleDefinition.lagDays,
        lagType: b.ruleDefinition.lagType,
        violationBehavior: b.ruleDefinition.violationBehavior,
      });
    }
  }

  const entityIds = {
    work_package_instance: new Set<string>(),
    work_item: new Set<string>(),
  };

  const track = (type: string, id: string) => {
    if (type === 'work_package_instance') entityIds.work_package_instance.add(id);
    if (type === 'work_item') entityIds.work_item.add(id);
  };

  track(input.entityType, input.entityId);
  for (const b of bindingSnapshots) {
    track(b.predecessorType, b.predecessorId);
    track(b.successorType, b.successorId);
  }

  const entities = new Map<string, DependencyEntitySnapshot>();

  if (entityIds.work_package_instance.size > 0) {
    const rows = await prisma.pcsWorkPackageInstance.findMany({
      where: {
        organizationId: input.organizationId,
        projectId: input.projectId,
        id: { in: Array.from(entityIds.work_package_instance) },
      },
    });
    for (const r of rows) {
      entities.set(entityKey('work_package_instance', r.id), {
        type: 'work_package_instance',
        id: r.id,
        lifecycleStatus: r.lifecycleStatus,
        actualStart: r.actualStart,
        actualFinish: r.actualFinish,
        plannedStart: r.plannedStart,
        plannedFinish: r.plannedFinish,
      });
    }
  }

  if (entityIds.work_item.size > 0) {
    const rows = await prisma.pcsWorkItem.findMany({
      where: {
        organizationId: input.organizationId,
        projectId: input.projectId,
        id: { in: Array.from(entityIds.work_item) },
      },
    });
    for (const r of rows) {
      entities.set(entityKey('work_item', r.id), {
        type: 'work_item',
        id: r.id,
        lifecycleStatus: r.lifecycleStatus,
        percentComplete: r.percentComplete,
        actualStart: r.actualStart,
        actualFinish: r.actualFinish,
        plannedStart: r.plannedStart,
        plannedFinish: r.plannedFinish,
      });
    }
  }

  const settings = await getOrganizationSettings(input.organizationId);

  return evaluateDependencyGraph({
    entityType: input.entityType,
    entityId: input.entityId,
    entities,
    bindings: bindingSnapshots,
    rules: ruleMap,
    asOf,
    addLagDays: createCalendarLagAdder(settings),
  });
}
