import fs from 'fs';
import path from 'path';

/** Per-user task list preferences (each user sets their own). */
export type TaskListOrder = 'default' | 'oldest';
type UserTaskPrefs = { order?: TaskListOrder };

const STORE_PATH = path.join(process.cwd(), 'data', 'user-task-prefs.json');
let cache: Record<string, UserTaskPrefs> | null = null;

function readStore(): Record<string, UserTaskPrefs> {
  if (cache) return cache;
  try {
    cache = fs.existsSync(STORE_PATH) ? JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) || {} : {};
  } catch {
    cache = {};
  }
  return cache!;
}

export function getUserTaskPrefs(userId: string | undefined): Required<UserTaskPrefs> {
  const prefs = (userId && readStore()[userId]) || {};
  return { order: prefs.order === 'oldest' ? 'oldest' : 'default' };
}

export function getTaskListOrder(userId: string | undefined): TaskListOrder {
  return getUserTaskPrefs(userId).order;
}

/** Query `order` wins when the table asks for a direction; otherwise use the saved preference. */
export function resolveTaskListOrder(userId: string | undefined, queryOrder: unknown): TaskListOrder {
  const raw = Array.isArray(queryOrder) ? queryOrder[0] : queryOrder;
  if (raw === 'oldest') return 'oldest';
  if (raw === 'default' || raw === 'newest') return 'default';
  return getTaskListOrder(userId);
}

export function setUserTaskPrefs(userId: string, patch: UserTaskPrefs): Required<UserTaskPrefs> {
  const store = { ...readStore() };
  const next = { ...store[userId], ...patch };
  if (next.order !== 'oldest') delete next.order;
  if (Object.keys(next).length) store[userId] = next;
  else delete store[userId];
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
  cache = store;
  return getUserTaskPrefs(userId);
}
