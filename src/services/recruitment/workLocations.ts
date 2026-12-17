import fs from 'fs';
import path from 'path';

export const DEFAULT_WORK_LOCATION = 'Thane';

const STORE_PATH = path.join(process.cwd(), 'data', 'recruitment-work-locations.json');

function cleanName(value?: string | null) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function readStore(): Record<string, string[]> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, string[]>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

function uniqueLocations(names: string[]) {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const name of names) {
    const cleaned = cleanName(name);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(cleaned);
  }
  return rows;
}

export function listWorkLocations(organizationId: string): string[] {
  const stored = uniqueLocations(readStore()[organizationId] || []);
  const locations = stored.length ? stored : [DEFAULT_WORK_LOCATION];
  return locations.sort((a, b) => {
    if (a.toLowerCase() === DEFAULT_WORK_LOCATION.toLowerCase()) return -1;
    if (b.toLowerCase() === DEFAULT_WORK_LOCATION.toLowerCase()) return 1;
    return a.localeCompare(b);
  });
}

export function addWorkLocation(organizationId: string, name?: string): string {
  const location = cleanName(name);
  if (!location) throw new Error('Enter a work location');
  const current = listWorkLocations(organizationId);
  const existing = current.find((row) => row.toLowerCase() === location.toLowerCase());
  if (existing) return existing;
  const store = readStore();
  store[organizationId] = uniqueLocations([...current, location]);
  writeStore(store);
  return location;
}

export function updateWorkLocation(organizationId: string, from?: string, to?: string): string {
  const currentName = cleanName(from);
  const nextName = cleanName(to);
  if (!currentName) throw new Error('Select a location to edit');
  if (!nextName) throw new Error('Enter the updated location name');
  const current = listWorkLocations(organizationId);
  if (!current.some((row) => row.toLowerCase() === currentName.toLowerCase())) {
    throw new Error('Location not found');
  }
  const store = readStore();
  store[organizationId] = uniqueLocations(
    current.map((row) => (row.toLowerCase() === currentName.toLowerCase() ? nextName : row)),
  );
  writeStore(store);
  return nextName;
}
