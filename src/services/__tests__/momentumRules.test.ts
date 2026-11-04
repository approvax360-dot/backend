import {
  buildClearCreationAwards,
  buildCommentAwards,
  buildCompletionAwards,
  buildFastAckAwards,
  buildOverdueAwards,
  buildApprovalSlaAwards,
  classifyTimeliness,
  deriveApprovalActivationAt,
  evaluateOverdueAttribution,
  getOrgLocalDeadlineEnd,
  isClearCreation,
  isMeaningfulComment,
} from '../momentumRules';
import { DEFAULT_MOMENTUM_CONFIG } from '../momentumConfigTypes';

describe('momentumRules', () => {
  describe('timeliness / timezone', () => {
    test('org-local deadline is end of due calendar day in Asia/Kolkata', () => {
      // Due date stored as UTC midnight for 2026-10-30
      const due = new Date(Date.UTC(2026, 9, 30, 0, 0, 0, 0));
      const deadline = getOrgLocalDeadlineEnd(due, 'Asia/Kolkata');
      // 23:59:59.999 IST = 18:29:59.999 UTC
      expect(deadline.toISOString()).toBe('2026-10-30T18:29:59.999Z');
    });

    test('classifies early / on_time / late using 24h early threshold', () => {
      const due = new Date(Date.UTC(2026, 9, 30, 0, 0, 0, 0));
      const timezone = 'Asia/Kolkata';
      const deadline = getOrgLocalDeadlineEnd(due, timezone);

      const early = classifyTimeliness({
        submittedAt: new Date(deadline.getTime() - 25 * 60 * 60 * 1000),
        dueDate: due,
        timezone,
        earlyThresholdHours: 24,
      });
      expect(early).toBe('early');

      const onTime = classifyTimeliness({
        submittedAt: new Date(deadline.getTime() - 2 * 60 * 60 * 1000),
        dueDate: due,
        timezone,
        earlyThresholdHours: 24,
      });
      expect(onTime).toBe('on_time');

      const late = classifyTimeliness({
        submittedAt: new Date(deadline.getTime() + 1000),
        dueDate: due,
        timezone,
        earlyThresholdHours: 24,
      });
      expect(late).toBe('late');
    });

    test('exactly 24h before deadline is early', () => {
      const due = new Date(Date.UTC(2026, 9, 30, 0, 0, 0, 0));
      const timezone = 'Asia/Kolkata';
      const deadline = getOrgLocalDeadlineEnd(due, timezone);
      const result = classifyTimeliness({
        submittedAt: new Date(deadline.getTime() - 24 * 60 * 60 * 1000),
        dueDate: due,
        timezone,
        earlyThresholdHours: 24,
      });
      expect(result).toBe('early');
    });

    test('missing due date yields no timeliness class', () => {
      expect(
        classifyTimeliness({
          submittedAt: new Date(),
          dueDate: null,
          timezone: 'Asia/Kolkata',
          earlyThresholdHours: 24,
        })
      ).toBeNull();
    });
  });

  describe('clear creation / comments / fast ack', () => {
    test('clear creation requires description, assignee, and due date', () => {
      expect(
        isClearCreation({
          description: 'x'.repeat(40),
          assigneeId: 'u1',
          dueDate: new Date(),
        })
      ).toBe(true);
      expect(
        isClearCreation({
          description: 'short',
          assigneeId: 'u1',
          dueDate: new Date(),
        })
      ).toBe(false);
      expect(
        buildClearCreationAwards({
          userId: 'creator',
          taskId: 't1',
          description: 'x'.repeat(40),
          assigneeId: 'u1',
          dueDate: new Date(),
        })
      ).toHaveLength(1);
    });

    test('meaningful comment requires length and participant', () => {
      expect(isMeaningfulComment({ content: 'too short' })).toBe(false);
      expect(isMeaningfulComment({ content: 'x'.repeat(20) })).toBe(true);
      expect(
        buildCommentAwards({
          userId: 'u1',
          taskId: 't1',
          commentId: 'c1',
          content: 'x'.repeat(20),
          isParticipant: false,
          dayKey: '2026-10-30',
        })
      ).toHaveLength(0);
      expect(
        buildCommentAwards({
          userId: 'u1',
          taskId: 't1',
          commentId: 'c1',
          content: 'x'.repeat(20),
          isParticipant: true,
          dayKey: '2026-10-30',
        })[0].dedupeKey
      ).toBe('meaningful_comment:t1:u1:2026-10-30');
    });

    test('fast ack once per assignee', () => {
      const awards = buildFastAckAwards({
        userId: 'a1',
        taskId: 't1',
        assigneeId: 'a1',
        hoursSinceAssignment: 12,
      });
      expect(awards).toHaveLength(1);
      expect(awards[0].dedupeKey).toBe('fast_ack:t1:a1');
      expect(
        buildFastAckAwards({
          userId: 'other',
          taskId: 't1',
          assigneeId: 'a1',
          hoursSinceAssignment: 1,
        })
      ).toHaveLength(0);
    });
  });

  describe('completion / first-pass / reject→resubmit', () => {
    test('completion awards stack independently with late timeliness', () => {
      const awards = buildCompletionAwards({
        assigneeId: 'a1',
        taskId: 't1',
        submissionIndex: 2,
        timeliness: 'late',
        isFirstPass: false,
      });
      const types = awards.map((a) => a.signalType);
      expect(types).toEqual(['task_completed', 'completed_late']);
      expect(awards.every((a) => a.dedupeKey.includes(':2'))).toBe(true);
    });

    test('early rejected then late approved: late + no first-pass', () => {
      // Rules receive the winning submission's classification from the dispatcher.
      const awards = buildCompletionAwards({
        assigneeId: 'a1',
        taskId: 't1',
        submissionIndex: 2,
        timeliness: 'late',
        isFirstPass: false,
      });
      expect(awards.some((a) => a.signalType === 'completed_early')).toBe(false);
      expect(awards.some((a) => a.signalType === 'first_pass')).toBe(false);
      expect(awards.some((a) => a.signalType === 'completed_late')).toBe(true);
    });

    test('first-pass quality is a separate signal', () => {
      const awards = buildCompletionAwards({
        assigneeId: 'a1',
        taskId: 't1',
        submissionIndex: 1,
        timeliness: 'early',
        isFirstPass: true,
      });
      expect(awards.map((a) => a.signalType).sort()).toEqual(
        ['completed_early', 'first_pass', 'task_completed'].sort()
      );
    });
  });

  describe('overdue attribution', () => {
    test('skips when blocked subtasks or missing assignee', () => {
      expect(
        evaluateOverdueAttribution({
          assigneeId: 'a1',
          statusBeforeOverdue: 'in_progress',
          hasBlockedSubtasks: true,
          hasPendingDueDateRequest: false,
        }).attributable
      ).toBe(false);

      expect(
        evaluateOverdueAttribution({
          assigneeId: null,
          statusBeforeOverdue: 'open',
          hasBlockedSubtasks: false,
          hasPendingDueDateRequest: false,
        }).attributable
      ).toBe(false);
    });

    test('attributes to user assignee when controlled', () => {
      const result = evaluateOverdueAttribution({
        assigneeId: 'a1',
        assigneeType: 'user',
        statusBeforeOverdue: 'in_progress',
        hasBlockedSubtasks: false,
        hasPendingDueDateRequest: false,
      });
      expect(result).toEqual({ attributable: true, userId: 'a1' });
      expect(
        buildOverdueAwards({ taskId: 't1', attribution: result })[0].dedupeKey
      ).toBe('overdue:t1');
    });
  });

  describe('approval SLA activation', () => {
    test('level 1 uses submission anchor', () => {
      const submitted = new Date('2026-10-01T10:00:00.000Z');
      const result = deriveApprovalActivationAt({
        levelOrder: 1,
        approvers: [
          { id: 'ap1', levelOrder: 1, status: 'pending', actionAt: null },
        ],
        submissionAt: submitted,
      });
      expect(result.confidence).toBe('high');
      if (result.confidence === 'high') {
        expect(result.activatedAt).toEqual(submitted);
      }
    });

    test('level 2 uses previous actionAt when approved', () => {
      const prevAt = new Date('2026-10-01T12:00:00.000Z');
      const result = deriveApprovalActivationAt({
        levelOrder: 2,
        approvers: [
          { id: 'ap1', levelOrder: 1, status: 'approved', actionAt: prevAt },
          { id: 'ap2', levelOrder: 2, status: 'pending', actionAt: null },
        ],
        submissionAt: new Date('2026-10-01T10:00:00.000Z'),
      });
      expect(result.confidence).toBe('high');
      if (result.confidence === 'high') {
        expect(result.activatedAt).toEqual(prevAt);
      }
    });

    test('skips SLA when activation is ambiguous', () => {
      const activation = deriveApprovalActivationAt({
        levelOrder: 1,
        approvers: [
          { id: 'ap1', levelOrder: 1, status: 'pending', actionAt: null },
          { id: 'ap2', levelOrder: 1, status: 'pending', actionAt: null },
        ],
        submissionAt: new Date(),
      });
      expect(activation.confidence).toBe('low');

      const awards = buildApprovalSlaAwards({
        config: { ...DEFAULT_MOMENTUM_CONFIG, slaAwardsEnabled: true },
        approverUserId: 'u1',
        taskApproverId: 'ap1',
        decisionAttempt: 1,
        decisionAt: new Date(),
        decisionKind: 'approved',
        hasReason: true,
        activation,
      });
      expect(awards).toHaveLength(0);
    });

    test('slaAwardsEnabled false yields no awards even with high confidence', () => {
      const submitted = new Date('2026-10-01T10:00:00.000Z');
      const activation = deriveApprovalActivationAt({
        levelOrder: 1,
        approvers: [{ id: 'ap1', levelOrder: 1, status: 'pending', actionAt: null }],
        submissionAt: submitted,
      });
      const awards = buildApprovalSlaAwards({
        config: { ...DEFAULT_MOMENTUM_CONFIG, slaAwardsEnabled: false, approvalSlaHours: 48 },
        approverUserId: 'u1',
        taskApproverId: 'ap1',
        decisionAttempt: 1,
        decisionAt: new Date(submitted.getTime() + 2 * 60 * 60 * 1000),
        decisionKind: 'approved',
        hasReason: true,
        activation,
      });
      expect(awards).toHaveLength(0);
    });

    test('reject without reason does not earn SLA', () => {
      const submitted = new Date('2026-10-01T10:00:00.000Z');
      const activation = deriveApprovalActivationAt({
        levelOrder: 1,
        approvers: [{ id: 'ap1', levelOrder: 1, status: 'pending', actionAt: null }],
        submissionAt: submitted,
      });
      const awards = buildApprovalSlaAwards({
        config: { ...DEFAULT_MOMENTUM_CONFIG, slaAwardsEnabled: true, approvalSlaHours: 48 },
        approverUserId: 'u1',
        taskApproverId: 'ap1',
        decisionAttempt: 1,
        decisionAt: new Date(submitted.getTime() + 2 * 60 * 60 * 1000),
        decisionKind: 'rejected',
        hasReason: false,
        activation,
      });
      expect(awards).toHaveLength(0);
    });
  });
});
