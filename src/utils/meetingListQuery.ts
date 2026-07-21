/**
 * Meetings & Decisions — shared where-clause builders.
 *
 * Contract rule (same as workspaceScopeQuery for tasks): Home bucket counts and the
 * meeting-list drill-downs MUST use the exact same where clause, built here and only here.
 */

export type MeetingBucket = 'yourApproval' | 'invites' | 'changesRequested' | 'unfinished';

export interface MeetingListFilters {
  bucket?: MeetingBucket;
  q?: string;
  status?: string;
  phase?: string;
  projectId?: string;
  departmentId?: string;
}

/** Meetings "mine": I created it, chair it, or am a participant. */
export const meetingScopeWhere = (userId: string): Record<string, unknown> => ({
  OR: [
    { createdById: userId },
    { chairUserId: userId },
    { participants: { some: { userId } } },
  ],
});

export const buildMeetingBucketWhere = (
  bucket: MeetingBucket,
  userId: string,
): Record<string, unknown> => {
  switch (bucket) {
    case 'yourApproval':
      return {
        status: 'submitted',
        approvers: { some: { approverUserId: userId, status: 'pending' } },
      };
    case 'invites':
      // Matches getMyInvitations pendingCount (one participant row per user per document).
      return { participants: { some: { userId, invitationStatus: 'pending' } } };
    case 'changesRequested':
      return { createdById: userId, status: 'changes_requested' };
    case 'unfinished':
      return {
        AND: [
          { OR: [{ createdById: userId }, { chairUserId: userId }] },
          {
            OR: [
              { meetingPhase: 'live' },
              { AND: [{ meetingPhase: 'finalized' }, { status: 'draft' }] },
            ],
          },
        ],
      };
  }
};

export const buildMeetingListWhere = (
  userId: string,
  filters: MeetingListFilters = {},
): Record<string, unknown> => {
  const and: Record<string, unknown>[] = [meetingScopeWhere(userId)];

  if (filters.bucket) {
    and.push(buildMeetingBucketWhere(filters.bucket, userId));
  }
  if (filters.status) {
    and.push({ status: filters.status });
  }
  if (filters.phase) {
    and.push({ meetingPhase: filters.phase });
  }
  if (filters.projectId) {
    and.push({ projectId: filters.projectId });
  }
  if (filters.departmentId) {
    and.push({ departmentId: filters.departmentId });
  }
  if (filters.q && filters.q.trim()) {
    const q = filters.q.trim();
    const or: Record<string, unknown>[] = [{ title: { contains: q, mode: 'insensitive' } }];
    const asNumber = Number(q.replace(/^#/, ''));
    if (Number.isInteger(asNumber) && asNumber > 0) {
      or.push({ sequenceNumber: asNumber });
    }
    and.push({ OR: or });
  }

  return { AND: and };
};
