import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

/** Project-defined workfront kinds (Common lobby, Offices, Refuge floor, Podium …). `key` is stored as SnagLocation.type. */
export type SnagWorkfront = {
  id: string;
  key: string;
  name: string;
  aliases: string[];
  sortOrder: number;
  createdAt: string;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'snag-workfronts.json');
const RESERVED_KEYS = new Set(['building', 'floor']);

function readStore(): Record<string, SnagWorkfront[]> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, SnagWorkfront[]>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const singular = (s: string) => s.replace(/(ies)$/, 'y').replace(/(es|s)$/, '');

export function listWorkfronts(projectId: string): SnagWorkfront[] {
  return [...(readStore()[projectId] || [])].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

function cleanAliases(aliases: unknown, name: string): string[] {
  const list = Array.isArray(aliases) ? aliases : String(aliases || '').split(',');
  return [...new Set(list.map((a) => String(a).trim()).filter((a) => a && norm(a) !== norm(name)))].slice(0, 20);
}

function assertUniqueNames(list: SnagWorkfront[], name: string, aliases: string[], exceptId?: string) {
  const taken = new Map<string, string>();
  for (const w of list) {
    if (w.id === exceptId) continue;
    for (const n of [w.name, ...w.aliases]) taken.set(norm(n), w.name);
  }
  for (const n of [name, ...aliases]) {
    const owner = taken.get(norm(n));
    if (owner) throw new Error(`"${n}" is already used by workfront "${owner}"`);
  }
}

export function addWorkfront(projectId: string, input: { name: unknown; aliases?: unknown }): SnagWorkfront {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Workfront name is required');
  const store = readStore();
  const list = store[projectId] || [];
  const aliases = cleanAliases(input.aliases, name);
  assertUniqueNames(list, name, aliases);
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'workfront';
  let key = RESERVED_KEYS.has(base) ? `${base}_wf` : base;
  for (let i = 2; list.some((w) => w.key === key); i++) key = `${base}_${i}`;
  const wf: SnagWorkfront = {
    id: randomUUID(),
    key,
    name,
    aliases,
    sortOrder: list.length ? Math.max(...list.map((w) => w.sortOrder)) + 1 : 0,
    createdAt: new Date().toISOString(),
  };
  store[projectId] = [...list, wf];
  writeStore(store);
  return wf;
}

export function updateWorkfront(projectId: string, id: string, input: { name?: unknown; aliases?: unknown; sortOrder?: unknown }): SnagWorkfront {
  const store = readStore();
  const list = store[projectId] || [];
  const current = list.find((w) => w.id === id);
  if (!current) throw new Error('Workfront not found');
  const name = input.name !== undefined ? String(input.name).trim() : current.name;
  if (!name) throw new Error('Workfront name is required');
  const aliases = input.aliases !== undefined ? cleanAliases(input.aliases, name) : current.aliases;
  assertUniqueNames(list, name, aliases, id);
  const next = { ...current, name, aliases, ...(typeof input.sortOrder === 'number' ? { sortOrder: input.sortOrder } : {}) };
  store[projectId] = list.map((w) => (w.id === id ? next : w));
  writeStore(store);
  return next;
}

export function removeWorkfront(projectId: string, id: string): SnagWorkfront | null {
  const store = readStore();
  const list = store[projectId] || [];
  const found = list.find((w) => w.id === id) || null;
  if (!found) return null;
  store[projectId] = list.filter((w) => w.id !== id);
  writeStore(store);
  return found;
}

/** Match sheet text to a workfront by name / alias, ignoring case, spaces and plurals. */
export function matchWorkfront(list: SnagWorkfront[], text: string): SnagWorkfront | null {
  const t = norm(text);
  if (!t) return null;
  const exact = list.find((w) => [w.name, ...w.aliases].some((n) => norm(n) === t));
  if (exact) return exact;
  const s = singular(t);
  return list.find((w) => [w.name, ...w.aliases].some((n) => singular(norm(n)) === s)) || null;
}
