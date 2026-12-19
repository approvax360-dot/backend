import fs from 'fs';
import path from 'path';

/** Users who may set up a snag project (upload, units, workfronts, level people) without being org admins. */
const STORE_PATH = path.join(process.cwd(), 'data', 'snag-project-managers.json');

function readStore(): Record<string, string[]> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}

export function listProjectManagers(projectId: string): string[] {
  return readStore()[projectId] || [];
}

export function setProjectManagers(projectId: string, userIds: string[]): string[] {
  const store = readStore();
  const unique = [...new Set(userIds.filter((id) => typeof id === 'string' && id))];
  if (unique.length) store[projectId] = unique;
  else delete store[projectId];
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
  return unique;
}

export function isProjectManager(projectId: string, userId: string | undefined): boolean {
  return !!userId && listProjectManagers(projectId).includes(userId);
}

export function projectsManagedBy(userId: string): string[] {
  return Object.entries(readStore())
    .filter(([, ids]) => ids.includes(userId))
    .map(([projectId]) => projectId);
}
