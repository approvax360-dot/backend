import {
  calculateNextRecurrenceDate,
  parseRecurrenceRule,
} from '../services/recurringTaskService';

/** Types accepted for new/updated recurrence (yearly excluded — V1 has no calculator). */
export const SUPPORTED_RECURRENCE_TYPES = ['daily', 'weekly', 'monthly'] as const;
export type SupportedRecurrenceType = (typeof SUPPORTED_RECURRENCE_TYPES)[number];

const WEEKDAY_CODES = new Set(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

export interface RecurrenceRuleInput {
  interval?: number;
  weekdays?: string[];
  monthlyDay?: number;
  ends?: 'never' | 'on_date' | 'after';
  endDate?: string;
  occurrences?: number;
  durationDays?: number;
}

export interface RecurrenceValidationResult {
  ok: boolean;
  error?: string;
  rule?: RecurrenceRuleInput;
  ruleJson?: string;
}

export function parseRuleInput(
  recurrenceRule: string | object | null | undefined
): RecurrenceRuleInput | null {
  if (!recurrenceRule) return null;
  const raw =
    typeof recurrenceRule === 'string' ? recurrenceRule : JSON.stringify(recurrenceRule);
  return parseRecurrenceRule(raw);
}

/** Normalize rule for storage without changing explicit user intent. */
export function normalizeRecurrenceRule(
  rule: RecurrenceRuleInput,
  options?: { startDate?: Date | null; dueDate?: Date | null }
): RecurrenceRuleInput {
  const normalized: RecurrenceRuleInput = { ...rule };

  if (!normalized.ends) {
    normalized.ends = 'never';
  }

  if (!normalized.interval || normalized.interval < 1) {
    normalized.interval = 1;
  }

  if (normalized.durationDays !== undefined && normalized.durationDays < 1) {
    delete normalized.durationDays;
  }

  if (
    !normalized.durationDays &&
    options?.startDate &&
    options?.dueDate
  ) {
    const start = new Date(options.startDate);
    const due = new Date(options.dueDate);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(due.getTime()) && due >= start) {
      const days = Math.ceil((due.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
      if (days > 0) {
        normalized.durationDays = days;
      }
    }
  }

  return normalized;
}

export function validateRecurrenceConfig(
  recurrenceType: string | null | undefined,
  recurrenceRule: string | object | null | undefined,
  options?: {
    startDate?: Date | null;
    dueDate?: Date | null;
    isChild?: boolean;
  }
): RecurrenceValidationResult {
  if (!recurrenceType || recurrenceType === 'none') {
    return { ok: true };
  }

  if (options?.isChild) {
    return {
      ok: false,
      error: 'Recurrence can only be configured on a parent task, not on a child instance.',
    };
  }

  if (recurrenceType === 'yearly') {
    return {
      ok: false,
      error:
        'Yearly recurrence is not supported. Use monthly with an appropriate interval instead.',
    };
  }

  if (!SUPPORTED_RECURRENCE_TYPES.includes(recurrenceType as SupportedRecurrenceType)) {
    return {
      ok: false,
      error: `Invalid recurrenceType "${recurrenceType}". Must be daily, weekly, or monthly.`,
    };
  }

  const parsed = parseRuleInput(recurrenceRule);
  if (!parsed) {
    return { ok: false, error: 'recurrenceRule is required and must be valid JSON.' };
  }

  const rule = normalizeRecurrenceRule(parsed, {
    startDate: options?.startDate,
    dueDate: options?.dueDate,
  });

  if (rule.interval !== undefined && (!Number.isFinite(rule.interval) || rule.interval < 1)) {
    return { ok: false, error: 'Recurrence interval must be at least 1.' };
  }

  if (recurrenceType === 'weekly' && rule.weekdays?.length) {
    for (const day of rule.weekdays) {
      if (!WEEKDAY_CODES.has(day)) {
        return { ok: false, error: `Invalid weekday code "${day}" in recurrence rule.` };
      }
    }
  }

  if (recurrenceType === 'monthly' && rule.monthlyDay !== undefined) {
    if (!Number.isInteger(rule.monthlyDay) || rule.monthlyDay < 1 || rule.monthlyDay > 31) {
      return { ok: false, error: 'monthlyDay must be between 1 and 31.' };
    }
  }

  if (rule.ends === 'after') {
    if (!rule.occurrences || rule.occurrences < 1) {
      return { ok: false, error: 'Recurrence rule with ends=after requires occurrences >= 1.' };
    }
  }

  if (rule.ends === 'on_date') {
    if (!rule.endDate) {
      return { ok: false, error: 'Recurrence rule with ends=on_date requires endDate.' };
    }
    const end = new Date(rule.endDate);
    if (Number.isNaN(end.getTime())) {
      return { ok: false, error: 'Recurrence endDate is not a valid date.' };
    }
  }

  if (
    (recurrenceType === 'weekly' || recurrenceType === 'monthly') &&
    !rule.durationDays
  ) {
    return {
      ok: false,
      error: `Task completion duration (durationDays) is required for ${recurrenceType} recurring tasks.`,
    };
  }

  return { ok: true, rule, ruleJson: JSON.stringify(rule) };
}

export async function computeInitialNextRecurrenceDate(
  recurrenceType: string,
  rule: RecurrenceRuleInput,
  baseDate: Date,
  organizationId: string | null
): Promise<Date | null> {
  return calculateNextRecurrenceDate(baseDate, recurrenceType, rule, organizationId);
}
