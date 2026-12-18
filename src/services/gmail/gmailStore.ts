import fs from 'fs';
import path from 'path';

export type GmailConnection = {
  email: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: number | null;
  scopes: string[];
  status: 'active' | 'needs_reauth';
  connectedAt: string;
};

export type GmailSendLog = {
  to: string;
  subject: string;
  trigger: string;
  ok: boolean;
  error?: string;
  sentAt: string;
};

type GmailStore = {
  permissions: Record<string, string[]>;
  connections: Record<string, GmailConnection>;
  logs: Record<string, GmailSendLog[]>;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'gmail-integration.json');
const MAX_LOGS = 50;

function readStore(): GmailStore {
  try {
    if (!fs.existsSync(STORE_PATH)) return { permissions: {}, connections: {}, logs: {} };
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return {
      permissions: parsed?.permissions || {},
      connections: parsed?.connections || {},
      logs: parsed?.logs || {},
    };
  } catch {
    return { permissions: {}, connections: {}, logs: {} };
  }
}

function writeStore(store: GmailStore) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function listGmailPermittedUserIds(organizationId: string): string[] {
  return readStore().permissions[organizationId] || [];
}

export function hasGmailPermission(organizationId: string | null | undefined, userId: string): boolean {
  if (!organizationId) return false;
  return listGmailPermittedUserIds(organizationId).includes(userId);
}

export function setGmailPermittedUserIds(organizationId: string, userIds: string[]) {
  const store = readStore();
  store.permissions[organizationId] = [...new Set(userIds.filter(Boolean))];
  writeStore(store);
  return store.permissions[organizationId];
}

export function getGmailConnection(userId: string): GmailConnection | null {
  return readStore().connections[userId] || null;
}

export function saveGmailConnection(userId: string, connection: GmailConnection) {
  const store = readStore();
  store.connections[userId] = connection;
  writeStore(store);
}

export function updateGmailConnection(userId: string, patch: Partial<GmailConnection>) {
  const store = readStore();
  const current = store.connections[userId];
  if (!current) return;
  store.connections[userId] = { ...current, ...patch };
  writeStore(store);
}

export function removeGmailConnection(userId: string) {
  const store = readStore();
  delete store.connections[userId];
  writeStore(store);
}

export function appendGmailLog(userId: string, log: GmailSendLog) {
  const store = readStore();
  store.logs[userId] = [log, ...(store.logs[userId] || [])].slice(0, MAX_LOGS);
  writeStore(store);
}

export function listGmailLogs(userId: string): GmailSendLog[] {
  return readStore().logs[userId] || [];
}
