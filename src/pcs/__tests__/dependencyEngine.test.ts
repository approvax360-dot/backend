import {
  createCalendarLagAdder,
  detectCycles,
  entityKey,
  evaluateDependencyGraph,
  findCriticalChain,
  isEntityFinished,
  wouldCreateCycle,
  DependencyBindingSnapshot,
  DependencyEntitySnapshot,
  DependencyRuleSnapshot,
} from '../services/dependencyEngine';

describe('dependencyEngine v1', () => {
  const addLagDays = createCalendarLagAdder();
  const asOf = new Date('2026-03-15T12:00:00Z');

  const ruleFsHard: DependencyRuleSnapshot = {
    id: 'rule-fs',
    code: 'FS-HARD',
    ruleType: 'finish_to_start',
    lagDays: 0,
    lagType: 'calendar',
    violationBehavior: 'block',
  };

  const ruleFsSoft: DependencyRuleSnapshot = {
    id: 'rule-soft',
    code: 'FS-SOFT',
    ruleType: 'finish_to_start',
    lagDays: 0,
    lagType: 'calendar',
    violationBehavior: 'warn',
  };

  const ruleLag7: DependencyRuleSnapshot = {
    id: 'rule-lag',
    code: 'LAG-7D',
    ruleType: 'lag',
    lagDays: 7,
    lagType: 'calendar',
    violationBehavior: 'block',
  };

  const ruleGate: DependencyRuleSnapshot = {
    id: 'rule-gate',
    code: 'APPROVAL-GATE',
    ruleType: 'approval_gate',
    violationBehavior: 'block',
  };

  function entity(
    id: string,
    status: string,
    extras: Partial<DependencyEntitySnapshot> = {}
  ): DependencyEntitySnapshot {
    return {
      type: 'work_package_instance',
      id,
      lifecycleStatus: status,
      plannedFinish: new Date('2026-03-01T00:00:00Z'),
      actualFinish: status === 'completed' || status === 'verified' ? new Date('2026-03-01T00:00:00Z') : null,
      ...extras,
    };
  }

  function binding(
    id: string,
    ruleId: string,
    pred: string,
    succ: string,
    overrideLagDays?: number | null
  ): DependencyBindingSnapshot {
    return {
      id,
      ruleDefinitionId: ruleId,
      predecessorType: 'work_package_instance',
      predecessorId: pred,
      successorType: 'work_package_instance',
      successorId: succ,
      overrideLagDays: overrideLagDays ?? null,
      isActive: true,
    };
  }

  describe('isEntityFinished', () => {
    it('treats completed/verified as finished', () => {
      expect(isEntityFinished(entity('a', 'completed'))).toBe(true);
      expect(isEntityFinished(entity('a', 'verified'))).toBe(true);
      expect(isEntityFinished(entity('a', 'in_progress'))).toBe(false);
    });

    it('treats work items at 100% as finished', () => {
      expect(
        isEntityFinished({
          type: 'work_item',
          id: 'wi',
          lifecycleStatus: 'in_progress',
          percentComplete: 100,
        })
      ).toBe(true);
    });
  });

  describe('finish_to_start hard', () => {
    it('blocks successor when predecessor incomplete', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'in_progress')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
      ]);
      const rules = new Map([[ruleFsHard.id, ruleFsHard]]);
      const result = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleFsHard.id, 'raft', 'cols')],
        rules,
        asOf,
        addLagDays,
      });

      expect(result.blockedBy).toHaveLength(1);
      expect(result.blockedBy[0].id).toBe('raft');
      expect(result.blockedBy[0].reason).toMatch(/not finished/i);
      expect(result.warnings).toHaveLength(0);
      expect(result.criticalChain).toEqual([
        'work_package_instance:raft',
        'work_package_instance:cols',
      ]);
    });

    it('allows when predecessor completed', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'completed')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
      ]);
      const result = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleFsHard.id, 'raft', 'cols')],
        rules: new Map([[ruleFsHard.id, ruleFsHard]]),
        asOf,
        addLagDays,
      });

      expect(result.blockedBy).toHaveLength(0);
      expect(result.criticalChain).toHaveLength(0);
    });
  });

  describe('finish_to_start soft', () => {
    it('warns but does not block', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'planned')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
      ]);
      const result = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleFsSoft.id, 'raft', 'cols')],
        rules: new Map([[ruleFsSoft.id, ruleFsSoft]]),
        asOf,
        addLagDays,
      });

      expect(result.blockedBy).toHaveLength(0);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0].severity).toBe('warn');
    });
  });

  describe('lag', () => {
    it('blocks until lag days elapse after predecessor finish', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'completed')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
      ]);

      const early = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleLag7.id, 'raft', 'cols')],
        rules: new Map([[ruleLag7.id, ruleLag7]]),
        asOf: new Date('2026-03-05T00:00:00Z'), // finish Mar 1 + 7 = Mar 8
        addLagDays,
      });
      expect(early.blockedBy).toHaveLength(1);
      expect(early.blockedBy[0].reason).toMatch(/Lag of 7/i);

      const after = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleLag7.id, 'raft', 'cols')],
        rules: new Map([[ruleLag7.id, ruleLag7]]),
        asOf: new Date('2026-03-10T00:00:00Z'),
        addLagDays,
      });
      expect(after.blockedBy).toHaveLength(0);
    });

    it('honors overrideLagDays on binding', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'completed')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
      ]);
      const result = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleLag7.id, 'raft', 'cols', 1)],
        rules: new Map([[ruleLag7.id, ruleLag7]]),
        asOf: new Date('2026-03-03T00:00:00Z'),
        addLagDays,
      });
      expect(result.blockedBy).toHaveLength(0);
    });
  });

  describe('approval_gate stub', () => {
    it('reports not configured and does not block', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'planned')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
      ]);
      const result = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'cols',
        entities,
        bindings: [binding('b1', ruleGate.id, 'raft', 'cols')],
        rules: new Map([[ruleGate.id, ruleGate]]),
        asOf,
        addLagDays,
      });

      expect(result.blockedBy).toHaveLength(0);
      expect(result.ruleTypesNotConfigured).toContain('approval_gate');
      expect(result.ruleTypesNotConfigured).toContain('constraint_gate');
    });
  });

  describe('cycle detection', () => {
    it('detects A→B→C→A', () => {
      const bindings = [
        binding('b1', ruleFsHard.id, 'a', 'b'),
        binding('b2', ruleFsHard.id, 'b', 'c'),
        binding('b3', ruleFsHard.id, 'c', 'a'),
      ];
      const cycles = detectCycles(bindings);
      expect(cycles.length).toBeGreaterThan(0);
    });

    it('wouldCreateCycle prevents closing a loop', () => {
      const existing = [
        binding('b1', ruleFsHard.id, 'a', 'b'),
        binding('b2', ruleFsHard.id, 'b', 'c'),
      ];
      expect(
        wouldCreateCycle(existing, 'work_package_instance', 'c', 'work_package_instance', 'a')
      ).toBe(true);
      expect(
        wouldCreateCycle(existing, 'work_package_instance', 'a', 'work_package_instance', 'c')
      ).toBe(false);
    });
  });

  describe('critical chain', () => {
    it('returns longest blocking path', () => {
      // raft(incomplete) → cols(incomplete) → slab(target)
      // Also mep → slab (shorter)
      const chain = findCriticalChain('work_package_instance:slab', [
        { from: 'work_package_instance:cols', to: 'work_package_instance:slab' },
        { from: 'work_package_instance:raft', to: 'work_package_instance:cols' },
        { from: 'work_package_instance:mep', to: 'work_package_instance:slab' },
      ]);
      expect(chain).toEqual([
        'work_package_instance:raft',
        'work_package_instance:cols',
        'work_package_instance:slab',
      ]);
    });

    it('evaluates transitive critical chain for target', () => {
      const entities = new Map([
        [entityKey('work_package_instance', 'raft'), entity('raft', 'planned')],
        [entityKey('work_package_instance', 'cols'), entity('cols', 'planned')],
        [entityKey('work_package_instance', 'slab'), entity('slab', 'planned')],
      ]);
      const result = evaluateDependencyGraph({
        entityType: 'work_package_instance',
        entityId: 'slab',
        entities,
        bindings: [
          binding('b1', ruleFsHard.id, 'raft', 'cols'),
          binding('b2', ruleFsHard.id, 'cols', 'slab'),
        ],
        rules: new Map([[ruleFsHard.id, ruleFsHard]]),
        asOf,
        addLagDays,
      });

      expect(result.blockedBy.some((b) => b.id === 'cols')).toBe(true);
      expect(result.criticalChain[0]).toBe('work_package_instance:raft');
      expect(result.criticalChain[result.criticalChain.length - 1]).toBe(
        'work_package_instance:slab'
      );
    });
  });
});
