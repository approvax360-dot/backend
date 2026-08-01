import {
  computeReadinessState,
  evaluateTransition,
  getAllowedTransitions,
  isValidLifecycleStatus,
} from '../services/lifecycleEngine';
import { PcsLifecycleStatus } from '../types';

describe('lifecycleEngine', () => {
  const plannedDates = {
    plannedStart: new Date('2026-01-01'),
    plannedFinish: new Date('2026-01-31'),
  };

  describe('isValidLifecycleStatus', () => {
    it('accepts all §3.1 statuses', () => {
      const statuses: PcsLifecycleStatus[] = [
        'draft',
        'planned',
        'ready',
        'in_progress',
        'blocked',
        'completed',
        'verified',
      ];
      statuses.forEach((s) => expect(isValidLifecycleStatus(s)).toBe(true));
    });

    it('rejects unknown status', () => {
      expect(isValidLifecycleStatus('archived')).toBe(false);
    });
  });

  describe('getAllowedTransitions', () => {
    it('matches §3.1 adjacency', () => {
      expect(getAllowedTransitions('draft')).toEqual(['planned']);
      expect(getAllowedTransitions('planned')).toEqual(['ready']);
      expect(getAllowedTransitions('ready')).toEqual(['in_progress', 'blocked']);
      expect(getAllowedTransitions('verified')).toEqual([]);
    });
  });

  describe('draft → planned (invariant P2)', () => {
    it('allows when ≥1 work item and dates set', () => {
      const result = evaluateTransition('draft', 'planned', {
        workItemCount: 1,
        ...plannedDates,
      });
      expect(result.allowed).toBe(true);
    });

    it('rejects with zero work items', () => {
      const result = evaluateTransition('draft', 'planned', {
        workItemCount: 0,
        ...plannedDates,
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/Work Item/i);
    });

    it('rejects without planned dates', () => {
      const result = evaluateTransition('draft', 'planned', {
        workItemCount: 2,
        plannedStart: null,
        plannedFinish: null,
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/dates/i);
    });
  });

  describe('planned → ready', () => {
    it('allows when no blocking constraints (1A default)', () => {
      const result = evaluateTransition('planned', 'ready', { workItemCount: 1 });
      expect(result.allowed).toBe(true);
    });

    it('rejects when blocking constraints present', () => {
      const result = evaluateTransition('planned', 'ready', {
        workItemCount: 1,
        hasBlockingConstraints: true,
      });
      expect(result.allowed).toBe(false);
    });
  });

  describe('ready → in_progress', () => {
    it('requires explicit start signal', () => {
      const denied = evaluateTransition('ready', 'in_progress', { workItemCount: 1 });
      expect(denied.allowed).toBe(false);

      const allowed = evaluateTransition('ready', 'in_progress', {
        workItemCount: 1,
        hasStartSignal: true,
      });
      expect(allowed.allowed).toBe(true);
    });
  });

  describe('blocked ↔ in_progress', () => {
    it('allows manual block from ready', () => {
      expect(evaluateTransition('ready', 'blocked', { workItemCount: 1 }).allowed).toBe(true);
    });

    it('blocks resume while constraints active', () => {
      const result = evaluateTransition('blocked', 'in_progress', {
        workItemCount: 1,
        hasBlockingConstraints: true,
      });
      expect(result.allowed).toBe(false);
    });

    it('allows resume when constraints cleared', () => {
      const result = evaluateTransition('blocked', 'in_progress', {
        workItemCount: 1,
        hasBlockingConstraints: false,
      });
      expect(result.allowed).toBe(true);
    });
  });

  describe('in_progress → completed → verified', () => {
    it('requires all items complete and progress threshold', () => {
      const incomplete = evaluateTransition('in_progress', 'completed', {
        workItemCount: 3,
        allWorkItemsComplete: false,
        progressPercent: 100,
      });
      expect(incomplete.allowed).toBe(false);

      const lowProgress = evaluateTransition('in_progress', 'completed', {
        workItemCount: 3,
        allWorkItemsComplete: true,
        progressPercent: 80,
      });
      expect(lowProgress.allowed).toBe(false);

      const ok = evaluateTransition('in_progress', 'completed', {
        workItemCount: 3,
        allWorkItemsComplete: true,
        progressPercent: 100,
      });
      expect(ok.allowed).toBe(true);
    });

    it('verified requires reviewer sign-off', () => {
      const denied = evaluateTransition('completed', 'verified', { workItemCount: 1 });
      expect(denied.allowed).toBe(false);

      const allowed = evaluateTransition('completed', 'verified', {
        workItemCount: 1,
        hasReviewerSignOff: true,
      });
      expect(allowed.allowed).toBe(true);
    });
  });

  describe('admin rollback', () => {
    it('allows any status → draft with admin flag and reason', () => {
      const result = evaluateTransition('in_progress', 'draft', {
        workItemCount: 1,
        isAdminRollback: true,
        rollbackReason: 'Data correction',
      });
      expect(result.allowed).toBe(true);
    });

    it('rejects rollback without reason', () => {
      const result = evaluateTransition('planned', 'draft', {
        workItemCount: 1,
        isAdminRollback: true,
      });
      expect(result.allowed).toBe(false);
    });
  });

  describe('invalid transitions', () => {
    it('rejects draft → verified', () => {
      const result = evaluateTransition('draft', 'verified', {
        workItemCount: 5,
        ...plannedDates,
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/Invalid transition/);
    });

    it('rejects verified → in_progress', () => {
      const result = evaluateTransition('verified', 'in_progress', { workItemCount: 1 });
      expect(result.allowed).toBe(false);
    });
  });

  describe('computeReadinessState (1A stub)', () => {
    it('returns not_evaluated for draft', () => {
      expect(computeReadinessState('draft', {})).toBe('not_evaluated');
    });

    it('returns not_ready when blocked', () => {
      expect(
        computeReadinessState('blocked', { hasBlockingConstraints: true })
      ).toBe('not_ready');
    });

    it('returns ready for in_progress without blockers', () => {
      expect(computeReadinessState('in_progress', {})).toBe('ready');
    });
  });
});
