/**
 * Phase 2.2: Meeting Intelligence — service entry point.
 * Selects a provider and produces a MeetingIntelligenceResult for a given document.
 *
 * Provider selection (today): always rule-based.
 * Future: env-flag swap to an LLM-backed provider implementing the same contract.
 */
import prisma from '../../database';
import { RuleBasedMeetingIntelligenceProvider } from './ruleBasedProvider';
import {
  MeetingIntelligenceProvider,
  MeetingIntelligenceResult,
  IntelligenceAgendaItem,
  IntelligenceDocument,
} from './types';

const ruleProvider = new RuleBasedMeetingIntelligenceProvider();

const selectProvider = (): MeetingIntelligenceProvider => {
  // Future: if (process.env.MEETING_AI_PROVIDER === 'openai') return new OpenAIProvider();
  return ruleProvider;
};

export const generateMeetingIntelligence = async (
  documentId: string
): Promise<MeetingIntelligenceResult | null> => {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: {
      chair: { select: { id: true, name: true, email: true } },
      agendaItems: {
        include: {
          assignedTo: { select: { id: true, name: true, email: true } },
          reportTo: { select: { id: true, name: true, email: true } },
          decisionMaker: { select: { id: true, name: true, email: true } },
        },
        orderBy: { itemNumber: 'asc' },
      },
    },
  });

  if (!document) return null;

  const docInput: IntelligenceDocument = {
    id: document.id,
    title: document.title,
    status: document.status,
    meetingDate: document.meetingDate,
    summary: document.summary,
    conclusion: document.conclusion,
    meetingType: document.meetingType,
    meetingPriority: document.meetingPriority,
    chair: document.chair,
  };

  const agendaItems: IntelligenceAgendaItem[] = (document.agendaItems || []).map((a: any) => ({
    id: a.id,
    documentId: a.documentId,
    parentAgendaItemId: a.parentAgendaItemId,
    displayNumber: a.displayNumber,
    title: a.title,
    description: a.description,
    category: a.category,
    decision: a.decision,
    status: a.status,
    priority: a.priority,
    dueDate: a.dueDate,
    assignedToId: a.assignedToId,
    reportToId: a.reportToId,
    taskId: a.taskId,
    assignedTo: a.assignedTo,
    reportTo: a.reportTo,
    decisionMaker: a.decisionMaker,
    isCarriedForward: Boolean(a.isCarriedForward),
  }));

  const linkedTaskIds = agendaItems
    .map((a) => a.taskId)
    .filter((x): x is string => Boolean(x));

  const linkedTasks = linkedTaskIds.length
    ? await prisma.task.findMany({
        where: { id: { in: linkedTaskIds } },
        select: { id: true, status: true, dueDate: true },
      })
    : [];

  const provider = selectProvider();
  const partial = await provider.generate({
    document: docInput,
    agendaItems,
    linkedTasks,
  });

  return {
    documentId: document.id,
    generatedAt: new Date().toISOString(),
    provider: provider.name,
    ...partial,
  };
};

export * from './types';
