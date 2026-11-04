/**
 * Momentum OS configuration types and defaults.
 * PR A: foundation only — engine stays disabled (legacy) until PR B.
 */

export const MOMENTUM_POINT_KEYS = [
  'clear_creation',
  'meaningful_comment',
  'fast_ack',
  'task_completed',
  'completed_early',
  'completed_on_time',
  'completed_late',
  'task_overdue',
  'approval_within_sla',
  'first_pass',
  'task_forwarded',
] as const;

export type MomentumPointKey = (typeof MOMENTUM_POINT_KEYS)[number];

export type MomentumEngineVersion = 'legacy' | 'v2';

export type MomentumPoints = Record<MomentumPointKey, number>;

export type MomentumConfig = {
  enabled: boolean;
  engineVersion: MomentumEngineVersion;
  timezone: string;
  approvalSlaHours: number;
  earlyThresholdHours: number;
  dailyFloorEnabled: boolean;
  teamVisibilityEnabled: boolean;
  /** SLA awards stay off until PR B proves activation derivation. */
  slaAwardsEnabled: boolean;
  points: MomentumPoints;
};

export const MOMENTUM_POINT_MIN = -20;
export const MOMENTUM_POINT_MAX = 20;

export const DEFAULT_MOMENTUM_POINTS: MomentumPoints = {
  clear_creation: 2,
  meaningful_comment: 1,
  fast_ack: 2,
  task_completed: 5,
  completed_early: 3,
  completed_on_time: 1,
  completed_late: -2,
  task_overdue: -3,
  approval_within_sla: 2,
  first_pass: 2,
  task_forwarded: 0,
};

/** Deployed disabled; new scoring engine remains off until explicitly activated. */
export const DEFAULT_MOMENTUM_CONFIG: MomentumConfig = {
  enabled: false,
  engineVersion: 'legacy',
  timezone: process.env.DEFAULT_TIMEZONE || 'Asia/Kolkata',
  approvalSlaHours: 48,
  earlyThresholdHours: 24,
  dailyFloorEnabled: false,
  teamVisibilityEnabled: false,
  slaAwardsEnabled: false,
  points: { ...DEFAULT_MOMENTUM_POINTS },
};

export type MomentumConfigPatch = Partial<Omit<MomentumConfig, 'points'>> & {
  points?: Partial<MomentumPoints>;
};
