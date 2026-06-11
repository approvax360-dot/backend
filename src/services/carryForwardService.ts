import prisma from '../database';

export type CarryForwardCandidateType = 'action' | 'topic';

export type CarryForwardCandidate = {
  id: string;
  candidateType: CarryForwardCandidateType;
  title: string;
  description?: string | null;
  displayNumber?: string | null;
  category?: string;
  documentId: string;
  assignedToId?: string | null;
  reportToId?: string | null;
  dueDate?: Date | null;
  priority?: string | null;
  taskId?: string | null;
  isCarriedForward?: boolean;
  carriedFromDocumentId?: string | null;
  carriedFromAgendaItemId?: string | null;
  linkedTaskStatus?: string | null;
  isCompleted?: boolean;
  assignedTo?: { id: string; name: string; email: string } | null;
  reportTo?: { id: string; name: string; email: string } | null;
  sourceDocument?: {
    id: string;
    title: string;
    sequenceNumber: number;
    meetingDate?: Date | null;
  };
  dedupeKey?: string;
};

const CARRY_CONTAINER_TITLES = new Set(['Carried Forward Items', 'Carried Forward Topics']);

export async function resolveInheritedTaskId(
  agendaItemId: string,
  initialTaskId?: string | null
): Promise<string | null> {
  if (initialTaskId) return initialTaskId;

  let currentId: string | null = agendaItemId;
  let depth = 0;
  while (currentId && depth < 25) {
    const row: { taskId: string | null; carriedFromAgendaItemId: string | null } | null =
      await prisma.agendaItem.findUnique({
        where: { id: currentId },
        select: { taskId: true, carriedFromAgendaItemId: true },
      });
    if (!row) break;
    if (row.taskId) return row.taskId;
    currentId = row.carriedFromAgendaItemId;
    depth += 1;
  }
  return null;
}

export async function collectSeriesDocumentIds(
  anchorDocumentId: string,
  excludeDocumentId?: string
): Promise<string[]> {
  const anchor = await prisma.document.findUnique({
    where: { id: anchorDocumentId },
    select: { id: true, meetingSeriesId: true, parentMeetingId: true },
  });
  if (!anchor) return [anchorDocumentId];

  const ids = new Set<string>();

  if (anchor.meetingSeriesId) {
    const seriesDocs = await prisma.document.findMany({
      where: { meetingSeriesId: anchor.meetingSeriesId },
      select: { id: true },
    });
    seriesDocs.forEach((d) => ids.add(d.id));
  } else {
    let currentId: string | null = anchor.id;
    let depth = 0;
    while (currentId && depth < 25) {
      ids.add(currentId);
      const doc: { parentMeetingId: string | null } | null = await prisma.document.findUnique({
        where: { id: currentId },
        select: { parentMeetingId: true },
      });
      currentId = doc?.parentMeetingId || null;
      depth += 1;
    }
  }

  if (excludeDocumentId) ids.delete(excludeDocumentId);
  return Array.from(ids);
}

export async function filterEligibleSourceDocumentIds(
  documentIds: string[]
): Promise<string[]> {
  if (documentIds.length === 0) return [];
  const docs = await prisma.document.findMany({
    where: { id: { in: documentIds } },
    select: { id: true, meetingPhase: true, status: true },
  });
  return docs
    .filter(
      (d) =>
        d.meetingPhase === 'finalized' ||
        ['submitted', 'approved', 'changes_requested'].includes(d.status)
    )
    .map((d) => d.id);
}

export async function fetchOpenActionCandidates(
  sourceDocumentIds: string[]
): Promise<CarryForwardCandidate[]> {
  if (sourceDocumentIds.length === 0) return [];

  const items = await prisma.agendaItem.findMany({
    where: {
      documentId: { in: sourceDocumentIds },
      category: 'action_item',
      status: { in: ['open', 'in_progress'] },
    },
    include: {
      assignedTo: { select: { id: true, name: true, email: true } },
      reportTo: { select: { id: true, name: true, email: true } },
      document: {
        select: { id: true, title: true, sequenceNumber: true, meetingDate: true },
      },
    },
    orderBy: [{ documentId: 'asc' }, { itemNumber: 'asc' }],
  });

  const taskIds = items.map((i) => i.taskId).filter((x): x is string => Boolean(x));
  const tasks =
    taskIds.length > 0
      ? await prisma.task.findMany({
          where: { id: { in: taskIds } },
          select: { id: true, status: true },
        })
      : [];
  const taskMap = new Map(tasks.map((t) => [t.id, t]));

  return items
    .map((it) => {
      const linked = it.taskId ? taskMap.get(it.taskId) : null;
      const isCompleted = linked?.status === 'completed';
      return {
        id: it.id,
        candidateType: 'action' as const,
        title: it.title,
        description: it.description,
        displayNumber: it.displayNumber,
        category: it.category,
        documentId: it.documentId,
        assignedToId: it.assignedToId,
        reportToId: it.reportToId,
        dueDate: it.dueDate,
        priority: it.priority,
        taskId: it.taskId,
        isCarriedForward: it.isCarriedForward,
        carriedFromDocumentId: it.carriedFromDocumentId,
        carriedFromAgendaItemId: it.carriedFromAgendaItemId,
        linkedTaskStatus: linked?.status || null,
        isCompleted,
        assignedTo: it.assignedTo,
        reportTo: it.reportTo,
        sourceDocument: it.document
          ? {
              id: it.document.id,
              title: it.document.title,
              sequenceNumber: it.document.sequenceNumber,
              meetingDate: it.document.meetingDate,
            }
          : undefined,
        dedupeKey: it.taskId || it.id,
      };
    })
    .filter((it) => !it.isCompleted);
}

export async function fetchUndiscussedTopicCandidates(
  sourceDocumentIds: string[]
): Promise<CarryForwardCandidate[]> {
  if (sourceDocumentIds.length === 0) return [];

  const items = await prisma.agendaItem.findMany({
    where: {
      documentId: { in: sourceDocumentIds },
      category: { in: ['discussion', 'decision', 'information'] },
      parentAgendaItemId: null,
      discussedAt: null,
    },
    include: {
      document: {
        select: { id: true, title: true, sequenceNumber: true, meetingDate: true },
      },
    },
    orderBy: [{ documentId: 'asc' }, { itemNumber: 'asc' }],
  });

  return items
    .filter((it) => !CARRY_CONTAINER_TITLES.has(it.title))
    .map((it) => ({
      id: it.id,
      candidateType: 'topic' as const,
      title: it.title,
      description: it.description,
      displayNumber: it.displayNumber,
      category: it.category,
      documentId: it.documentId,
      isCarriedForward: it.isCarriedForward,
      carriedFromDocumentId: it.carriedFromDocumentId,
      carriedFromAgendaItemId: it.carriedFromAgendaItemId,
      sourceDocument: it.document
        ? {
            id: it.document.id,
            title: it.document.title,
            sequenceNumber: it.document.sequenceNumber,
            meetingDate: it.document.meetingDate,
          }
        : undefined,
      dedupeKey: it.carriedFromAgendaItemId || it.id,
    }));
}

export async function fetchAllCarryForwardCandidates(
  sourceDocumentIds: string[],
  eligibleOnly = true
): Promise<CarryForwardCandidate[]> {
  const ids = eligibleOnly
    ? await filterEligibleSourceDocumentIds(sourceDocumentIds)
    : sourceDocumentIds;
  const actions = dedupeCandidatesByTask(await fetchOpenActionCandidates(ids));
  const topics = dedupeCandidatesByTopic(await fetchUndiscussedTopicCandidates(ids));
  return [...actions, ...topics].sort((a, b) => {
    const seqA = a.sourceDocument?.sequenceNumber ?? 0;
    const seqB = b.sourceDocument?.sequenceNumber ?? 0;
    if (seqB !== seqA) return seqB - seqA;
    return a.candidateType === 'action' ? -1 : 1;
  });
}

export function dedupeCandidatesByTask(
  candidates: CarryForwardCandidate[]
): CarryForwardCandidate[] {
  const actions = candidates.filter((c) => c.candidateType === 'action');
  const byKey = new Map<string, CarryForwardCandidate>();

  for (const c of actions) {
    const key = c.taskId || c.id;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, c);
      continue;
    }
    const existingSeq = existing.sourceDocument?.sequenceNumber ?? 0;
    const nextSeq = c.sourceDocument?.sequenceNumber ?? 0;
    if (nextSeq >= existingSeq) {
      byKey.set(key, c);
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const seqA = a.sourceDocument?.sequenceNumber ?? 0;
    const seqB = b.sourceDocument?.sequenceNumber ?? 0;
    return seqB - seqA;
  });
}

export function dedupeCandidatesByTopic(
  candidates: CarryForwardCandidate[]
): CarryForwardCandidate[] {
  const byKey = new Map<string, CarryForwardCandidate>();

  for (const c of candidates) {
    const key = c.carriedFromAgendaItemId || c.id;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, c);
      continue;
    }
    const existingSeq = existing.sourceDocument?.sequenceNumber ?? 0;
    const nextSeq = c.sourceDocument?.sequenceNumber ?? 0;
    if (nextSeq >= existingSeq) {
      byKey.set(key, c);
    }
  }

  return Array.from(byKey.values());
}

export type SessionTaskReview = {
  taskId: string;
  reviewedAt: string;
  notes?: string | null;
};

export function parseSessionTaskReviews(raw: unknown): SessionTaskReview[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is SessionTaskReview =>
      r != null &&
      typeof r === 'object' &&
      typeof (r as SessionTaskReview).taskId === 'string'
  );
}

export function isCarryContainerTitle(title: string): boolean {
  return CARRY_CONTAINER_TITLES.has(title);
}
