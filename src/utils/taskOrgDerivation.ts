/**
 * Track B — single source of truth for deriving a Task's organizationId.
 *
 * Both the backfill (B3) and the validation (B4) import this module so the two
 * phases can never disagree about what a row's organization *should* be. If the
 * rule changes, it changes here once.
 *
 * Derivation precedence (ARCHITECTURE_BLUEPRINT §4.3):
 *   recurring parent → creator → assignee → department → project
 *
 * Why parent first: a recurring child copies creator/project/department from its
 * parent, so the parent's already-resolved org is the most authoritative source
 * and avoids re-deriving (and re-conflicting) per instance. See blueprint §5.4.
 *
 * IMPORTANT: derivation NEVER guesses. If no source yields an org, the row is an
 * ORPHAN and is left null for an explicit human decision — never a blanket value.
 */

/** The relation shape every consumer must select for a task. */
export interface TaskOrgSources {
  id: string;
  parentTaskId?: string | null;
  creator?: { organizationId: string | null } | null;
  assignee?: { organizationId: string | null } | null;
  department?: { organizationId: string | null } | null;
  project?: { organizationId: string | null } | null;
  /** Resolved org of the recurring parent, if this row is a child instance. */
  parentOrganizationId?: string | null;
}

export type OrgSourceName =
  | 'parent'
  | 'creator'
  | 'assignee'
  | 'department'
  | 'project';

/**
 * Migration disposition of a row:
 *  - 'clean'    → exactly one organization across all sources; safe to assign.
 *  - 'conflict' → sources disagree (e.g. creator.org ≠ project.org). The data
 *                 model already disagrees about ownership, so we do NOT pick a
 *                 side. Becomes a manual-review item; left NULL; excluded from B7.
 *  - 'orphan'   → no source yields any org; cannot be derived. Left NULL; never
 *                 guessed; excluded from B7.
 */
export type OrgDerivationStatus = 'clean' | 'conflict' | 'orphan';

export interface DerivationResult {
  /**
   * The org to ASSIGN. Non-null ONLY when status === 'clean'. For 'conflict' and
   * 'orphan' this is null on purpose — enterprise systems must not silently
   * "fix" conflicting or missing ownership.
   */
  organizationId: string | null;
  /** Disposition driving whether the row is written or held for manual review. */
  status: OrgDerivationStatus;
  /** True only for 'clean' rows — the backfill writes iff this is true. */
  assignable: boolean;
  /** Which source produced `organizationId` (null unless clean). */
  chosenSource: OrgSourceName | null;
  /** Every non-null candidate, in precedence order, with its source. */
  candidates: Array<{ source: OrgSourceName; organizationId: string }>;
  /** Distinct org ids seen across all sources. */
  distinctOrgIds: string[];
  /**
   * True when sources point at *different* organizations — the case the legacy
   * OR-filter was silently lenient about (the row showed up in BOTH orgs). We
   * never auto-pick a winner; it must be resolved by a human before B7.
   */
  isConflict: boolean;
  /** True when no source yields any org (cannot be derived; leave null). */
  isOrphan: boolean;
}

const PRECEDENCE: OrgSourceName[] = [
  'parent',
  'creator',
  'assignee',
  'department',
  'project',
];

export function deriveTaskOrganizationId(task: TaskOrgSources): DerivationResult {
  const bySource: Record<OrgSourceName, string | null> = {
    parent: task.parentOrganizationId ?? null,
    creator: task.creator?.organizationId ?? null,
    assignee: task.assignee?.organizationId ?? null,
    department: task.department?.organizationId ?? null,
    project: task.project?.organizationId ?? null,
  };

  const candidates: DerivationResult['candidates'] = [];
  for (const source of PRECEDENCE) {
    const org = bySource[source];
    if (org) candidates.push({ source, organizationId: org });
  }

  const distinctOrgIds = [...new Set(candidates.map((c) => c.organizationId))];
  const isOrphan = candidates.length === 0;
  const isConflict = distinctOrgIds.length > 1;
  const status: OrgDerivationStatus = isOrphan ? 'orphan' : isConflict ? 'conflict' : 'clean';
  const chosen = status === 'clean' ? candidates[0] : null;

  return {
    // Assign ONLY for clean rows. Conflicts/orphans stay null for manual review.
    organizationId: chosen?.organizationId ?? null,
    status,
    assignable: status === 'clean',
    chosenSource: chosen?.source ?? null,
    candidates,
    distinctOrgIds,
    isConflict,
    isOrphan,
  };
}

/**
 * Convenience for conflict reporting: returns the creator vs project mismatch
 * specifically (the case called out in the release notes), since that is the
 * pairing the legacy OR-filter most commonly straddled.
 */
export function creatorProjectMismatch(task: TaskOrgSources): {
  mismatch: boolean;
  creatorOrg: string | null;
  projectOrg: string | null;
} {
  const creatorOrg = task.creator?.organizationId ?? null;
  const projectOrg = task.project?.organizationId ?? null;
  return {
    mismatch: !!creatorOrg && !!projectOrg && creatorOrg !== projectOrg,
    creatorOrg,
    projectOrg,
  };
}
