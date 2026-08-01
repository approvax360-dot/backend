import prisma from '../../database';
import { PcsTenantError, pcsOrgFilter } from '../utils/pcsTenant';
import {
  NOT_CONFIGURED_RULE_TYPES,
  PHASE_1A_RULE_TYPES,
} from './dependencyEngine';

const ALLOWED_RULE_TYPES = [
  ...PHASE_1A_RULE_TYPES,
  ...NOT_CONFIGURED_RULE_TYPES,
] as const;

const VIOLATION_BEHAVIORS = ['block', 'warn', 'escalate'] as const;
const LAG_TYPES = ['calendar', 'working'] as const;

export interface CreateDependencyRuleInput {
  organizationId: string;
  code: string;
  name: string;
  ruleType: string;
  lagDays?: number | null;
  lagType?: string | null;
  condition?: string | null;
  violationBehavior?: string;
  escalationPolicyId?: string | null;
  metadata?: string | null;
  isActive?: boolean;
}

export interface UpdateDependencyRuleInput {
  name?: string;
  description?: string;
  lagDays?: number | null;
  lagType?: string | null;
  condition?: string | null;
  violationBehavior?: string;
  escalationPolicyId?: string | null;
  metadata?: string | null;
  isActive?: boolean;
  /** Structural fields — only allowed when no bindings exist */
  ruleType?: string;
  code?: string;
}

function validateRuleType(ruleType: string) {
  if (!(ALLOWED_RULE_TYPES as readonly string[]).includes(ruleType)) {
    throw new PcsTenantError(
      `ruleType must be one of: ${ALLOWED_RULE_TYPES.join(', ')}`,
      'FORBIDDEN'
    );
  }
}

function validateViolationBehavior(behavior: string) {
  if (!(VIOLATION_BEHAVIORS as readonly string[]).includes(behavior)) {
    throw new PcsTenantError(
      `violationBehavior must be one of: ${VIOLATION_BEHAVIORS.join(', ')}`,
      'FORBIDDEN'
    );
  }
}

function validateLagType(lagType: string | null | undefined) {
  if (lagType == null) return;
  if (!(LAG_TYPES as readonly string[]).includes(lagType)) {
    throw new PcsTenantError(`lagType must be one of: ${LAG_TYPES.join(', ')}`, 'FORBIDDEN');
  }
}

export async function listDependencyRules(organizationId: string) {
  return prisma.pcsDependencyRuleDefinition.findMany({
    where: pcsOrgFilter(organizationId),
    orderBy: [{ code: 'asc' }],
    include: { _count: { select: { bindings: true } } },
  });
}

export async function getDependencyRule(id: string, organizationId: string) {
  const row = await prisma.pcsDependencyRuleDefinition.findFirst({
    where: { id, ...pcsOrgFilter(organizationId) },
    include: { _count: { select: { bindings: true } } },
  });
  if (!row) {
    throw new PcsTenantError('Dependency Rule not found', 'NOT_FOUND');
  }
  return row;
}

export async function createDependencyRule(input: CreateDependencyRuleInput) {
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) {
    throw new PcsTenantError('Code and name are required', 'FORBIDDEN');
  }

  validateRuleType(input.ruleType);
  const violationBehavior = input.violationBehavior ?? 'block';
  validateViolationBehavior(violationBehavior);
  validateLagType(input.lagType);

  if (input.ruleType === 'lag' && !(input.lagDays && input.lagDays > 0)) {
    throw new PcsTenantError('lag ruleType requires lagDays > 0', 'FORBIDDEN');
  }

  const existing = await prisma.pcsDependencyRuleDefinition.findFirst({
    where: { organizationId: input.organizationId, code },
  });
  if (existing) {
    throw new PcsTenantError(`Dependency Rule code "${code}" already exists`, 'FORBIDDEN');
  }

  return prisma.pcsDependencyRuleDefinition.create({
    data: {
      organizationId: input.organizationId,
      code,
      name,
      ruleType: input.ruleType,
      lagDays: input.lagDays ?? null,
      lagType: input.lagType ?? (input.lagDays ? 'calendar' : null),
      condition: input.condition ?? null,
      violationBehavior,
      escalationPolicyId: input.escalationPolicyId ?? null,
      metadata: input.metadata ?? null,
      isActive: input.isActive ?? true,
    },
  });
}

export async function updateDependencyRule(
  id: string,
  organizationId: string,
  input: UpdateDependencyRuleInput
) {
  const existing = await getDependencyRule(id, organizationId);
  const bindingCount = existing._count.bindings;

  // Immutable structural fields once bound (scope §13.3)
  if (bindingCount > 0) {
    if (input.ruleType !== undefined && input.ruleType !== existing.ruleType) {
      throw new PcsTenantError(
        'Cannot change ruleType once the rule is bound — create a new rule version',
        'FORBIDDEN'
      );
    }
    if (input.code !== undefined && input.code !== existing.code) {
      throw new PcsTenantError(
        'Cannot change code once the rule is bound — create a new rule version',
        'FORBIDDEN'
      );
    }
    if (input.lagDays !== undefined && input.lagDays !== existing.lagDays) {
      throw new PcsTenantError(
        'Cannot change lagDays once the rule is bound — create a new rule version',
        'FORBIDDEN'
      );
    }
    if (input.lagType !== undefined && input.lagType !== existing.lagType) {
      throw new PcsTenantError(
        'Cannot change lagType once the rule is bound — create a new rule version',
        'FORBIDDEN'
      );
    }
    if (
      input.violationBehavior !== undefined &&
      input.violationBehavior !== existing.violationBehavior
    ) {
      throw new PcsTenantError(
        'Cannot change violationBehavior once the rule is bound — create a new rule version',
        'FORBIDDEN'
      );
    }
  }

  if (input.ruleType) validateRuleType(input.ruleType);
  if (input.violationBehavior) validateViolationBehavior(input.violationBehavior);
  validateLagType(input.lagType);

  if (input.code && input.code !== existing.code) {
    const dup = await prisma.pcsDependencyRuleDefinition.findFirst({
      where: { organizationId, code: input.code.trim(), NOT: { id } },
    });
    if (dup) {
      throw new PcsTenantError(`Dependency Rule code "${input.code}" already exists`, 'FORBIDDEN');
    }
  }

  return prisma.pcsDependencyRuleDefinition.update({
    where: { id },
    data: {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.code !== undefined && { code: input.code.trim() }),
      ...(input.ruleType !== undefined && { ruleType: input.ruleType }),
      ...(input.lagDays !== undefined && { lagDays: input.lagDays }),
      ...(input.lagType !== undefined && { lagType: input.lagType }),
      ...(input.condition !== undefined && { condition: input.condition }),
      ...(input.violationBehavior !== undefined && {
        violationBehavior: input.violationBehavior,
      }),
      ...(input.escalationPolicyId !== undefined && {
        escalationPolicyId: input.escalationPolicyId,
      }),
      ...(input.metadata !== undefined && { metadata: input.metadata }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
    },
    include: { _count: { select: { bindings: true } } },
  });
}

export async function deleteDependencyRule(id: string, organizationId: string) {
  const existing = await getDependencyRule(id, organizationId);
  if (existing._count.bindings > 0) {
    throw new PcsTenantError(
      'Cannot delete Dependency Rule that has project bindings — deactivate instead',
      'FORBIDDEN'
    );
  }
  await prisma.pcsDependencyRuleDefinition.delete({ where: { id } });
}
