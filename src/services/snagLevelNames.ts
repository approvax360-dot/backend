import fs from 'fs';
import path from 'path';

export type SnagLevelNames = Record<string, string>;

export const DEFAULT_SNAG_LEVEL_NAMES: SnagLevelNames = {
  '1': 'Level 1',
  '2': 'Level 2',
  '3': 'Level 3',
  '4': 'Customer',
};

const STORE_PATH = path.join(process.cwd(), 'data', 'snag-level-names.json');

function cleanName(value?: string | null) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function readStore(): Record<string, SnagLevelNames> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, SnagLevelNames>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function getSnagLevelNames(projectId: string): SnagLevelNames {
  const row = readStore()[projectId] || {};
  return {
    '1': cleanName(row['1']) || DEFAULT_SNAG_LEVEL_NAMES['1'],
    '2': cleanName(row['2']) || DEFAULT_SNAG_LEVEL_NAMES['2'],
    '3': cleanName(row['3']) || DEFAULT_SNAG_LEVEL_NAMES['3'],
    '4': cleanName(row['4']) || DEFAULT_SNAG_LEVEL_NAMES['4'],
  };
}

export function saveSnagLevelNames(projectId: string, names: Record<string, unknown>): SnagLevelNames {
  const current = getSnagLevelNames(projectId);
  const next: SnagLevelNames = { ...current };
  for (const level of ['1', '2', '3', '4']) {
    if (names[level] !== undefined || names[Number(level)] !== undefined) {
      next[level] = cleanName(String(names[level] ?? names[Number(level)] ?? '')) || DEFAULT_SNAG_LEVEL_NAMES[level];
    }
  }
  const store = readStore();
  store[projectId] = next;
  writeStore(store);
  return next;
}

export function snagTrade(category?: string | null): 'civil' | 'mep' {
  const value = String(category || '').trim().toLowerCase();
  if (['mep', 'electrical', 'plumbing', 'mechanical'].includes(value)) return 'mep';
  return 'civil';
}
