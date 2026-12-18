import fs from 'fs';
import path from 'path';

export type SnagItemMeta = {
  dueDate?: string | null;
  source?: 'sheet';
  sheet?: string;
  row?: number;
  note?: string;
  subUnit?: string;
  subCategory?: string;
  categoryLabel?: string;
  remark?: string;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'snag-item-meta.json');
let cache: { mtimeMs: number; data: Record<string, SnagItemMeta> } | null = null;

export function readSnagItemMeta(): Record<string, SnagItemMeta> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const { mtimeMs } = fs.statSync(STORE_PATH);
    if (cache && cache.mtimeMs === mtimeMs) return cache.data;
    const data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) || {};
    cache = { mtimeMs, data };
    return data;
  } catch {
    return {};
  }
}

export function writeSnagItemMeta(patch: Record<string, SnagItemMeta | null>) {
  const store = { ...readSnagItemMeta() };
  for (const [id, meta] of Object.entries(patch)) {
    if (meta === null) delete store[id];
    else store[id] = { ...store[id], ...meta };
  }
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store));
  cache = null;
}
