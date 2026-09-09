import { randomUUID } from 'crypto';
import prisma from '../database';

export type SessionEventType =
  | 'meeting_started'
  | 'topic_discussed'
  | 'topic_undiscussed'
  | 'decision_recorded'
  | 'action_created'
  | 'action_updated'
  | 'action_deleted'
  | 'topic_added'
  | 'parking_added'
  | 'parking_removed';

export type SessionEventPayload = {
  title?: string;
  topicTitle?: string;
  decision?: string;
  actionTitle?: string;
  notes?: string;
};

export type SessionEvent = {
  id: string;
  type: SessionEventType;
  at: string;
  userId?: string | null;
  agendaItemId?: string | null;
  payload?: SessionEventPayload;
};

export type ParkingLotItem = {
  id: string;
  title: string;
  notes?: string | null;
  createdAt: string;
  sourceAgendaItemId?: string | null;
  createdById?: string | null;
  promotedAt?: string | null;
};

const DECISION_START = '[DECISION]';
const DECISION_END = '[/DECISION]';

export function parseSessionEvents(raw: unknown): SessionEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is SessionEvent =>
      e != null &&
      typeof e === 'object' &&
      typeof (e as SessionEvent).id === 'string' &&
      typeof (e as SessionEvent).type === 'string' &&
      typeof (e as SessionEvent).at === 'string',
  );
}

export function parseParkingLotItems(raw: unknown): ParkingLotItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is ParkingLotItem =>
      e != null &&
      typeof e === 'object' &&
      typeof (e as ParkingLotItem).id === 'string' &&
      typeof (e as ParkingLotItem).title === 'string' &&
      typeof (e as ParkingLotItem).createdAt === 'string',
  );
}

export function extractDecisionText(raw?: string | null): string {
  if (!raw) return '';
  const startIdx = raw.indexOf(DECISION_START);
  const endIdx = raw.indexOf(DECISION_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return '';
  return raw.slice(startIdx + DECISION_START.length, endIdx).trim();
}

export async function appendSessionEvent(
  documentId: string,
  partial: Omit<SessionEvent, 'id' | 'at'> & { at?: string },
): Promise<SessionEvent[]> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { sessionEvents: true },
  });
  const events = parseSessionEvents(doc?.sessionEvents);
  const event: SessionEvent = {
    id: randomUUID(),
    at: partial.at ?? new Date().toISOString(),
    type: partial.type,
    userId: partial.userId ?? null,
    agendaItemId: partial.agendaItemId ?? null,
    payload: partial.payload,
  };
  const next = [...events, event];
  await prisma.document.update({
    where: { id: documentId },
    data: { sessionEvents: next as any },
  });
  return next;
}

export async function addParkingLotItem(
  documentId: string,
  input: { title: string; notes?: string | null; sourceAgendaItemId?: string | null },
  userId?: string,
): Promise<ParkingLotItem[]> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { parkingLotItems: true },
  });
  const items = parseParkingLotItems(doc?.parkingLotItems);
  const item: ParkingLotItem = {
    id: randomUUID(),
    title: input.title.trim(),
    notes: input.notes?.trim() || null,
    createdAt: new Date().toISOString(),
    sourceAgendaItemId: input.sourceAgendaItemId ?? null,
    createdById: userId ?? null,
    promotedAt: null,
  };
  const next = [...items, item];
  await prisma.document.update({
    where: { id: documentId },
    data: { parkingLotItems: next as any },
  });
  return next;
}

export async function removeParkingLotItem(documentId: string, itemId: string): Promise<ParkingLotItem[]> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { parkingLotItems: true },
  });
  const items = parseParkingLotItems(doc?.parkingLotItems);
  const next = items.filter((i) => i.id !== itemId);
  await prisma.document.update({
    where: { id: documentId },
    data: { parkingLotItems: next as any },
  });
  return next;
}

export async function promoteParkingLotItem(
  documentId: string,
  itemId: string,
  userId?: string,
): Promise<{ parkingLotItems: ParkingLotItem[]; topic: { id: string; title: string } }> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { parkingLotItems: true },
  });
  const items = parseParkingLotItems(doc?.parkingLotItems);
  const item = items.find((i) => i.id === itemId);
  if (!item) {
    throw new Error('Parking lot item not found');
  }
  if (item.promotedAt) {
    throw new Error('Item already promoted');
  }

  const topLevel = await prisma.agendaItem.findMany({
    where: { documentId, parentAgendaItemId: null },
    select: { itemNumber: true },
  });
  const nextNumber = topLevel.length > 0 ? Math.max(...topLevel.map((i) => i.itemNumber)) + 1 : 1;

  const topic = await prisma.agendaItem.create({
    data: {
      documentId,
      itemNumber: nextNumber,
      displayNumber: String(nextNumber),
      title: item.title,
      description: item.notes || null,
      category: 'discussion',
      parentAgendaItemId: null,
      status: 'open',
      autoCreateTask: false,
      followUpRequired: false,
    },
    select: { id: true, title: true },
  });

  const nextItems = items.map((i) =>
    i.id === itemId ? { ...i, promotedAt: new Date().toISOString() } : i,
  );
  await prisma.document.update({
    where: { id: documentId },
    data: { parkingLotItems: nextItems as any },
  });

  await appendSessionEvent(documentId, {
    type: 'topic_added',
    userId: userId ?? null,
    agendaItemId: topic.id,
    payload: { topicTitle: topic.title, title: item.title, notes: 'Promoted from parking lot' },
  });

  return { parkingLotItems: nextItems, topic };
}
