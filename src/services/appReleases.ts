import fs from 'fs';
import path from 'path';

export type AppPlatform = 'android' | 'ios';

export type AppRelease = {
  platform: AppPlatform;
  version: string;
  notes: string;
  fileName: string;
  originalName: string;
  size: number;
  mimeType: string;
  storeUrl?: string;
  uploadedAt: string;
  uploadedBy?: string;
};

export type AppReleaseStore = {
  android: AppRelease | null;
  ios: AppRelease | null;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'app-releases.json');
export const APP_RELEASE_DIR = path.join(process.cwd(), 'uploads', 'apps');

const EMPTY: AppReleaseStore = { android: null, ios: null };

export function isAppPlatform(value: string): value is AppPlatform {
  return value === 'android' || value === 'ios';
}

function readStore(): AppReleaseStore {
  try {
    if (!fs.existsSync(STORE_PATH)) return { ...EMPTY };
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return {
      android: parsed?.android || null,
      ios: parsed?.ios || null,
    };
  } catch {
    return { ...EMPTY };
  }
}

function writeStore(store: AppReleaseStore) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function publicRelease(row: AppRelease | null) {
  if (!row) return null;
  return {
    platform: row.platform,
    version: row.version,
    notes: row.notes,
    originalName: row.originalName,
    size: row.size,
    storeUrl: row.storeUrl || '',
    uploadedAt: row.uploadedAt,
    downloadPath: `/api/app-releases/${row.platform}/download`,
  };
}

export function getAppReleases() {
  const store = readStore();
  return {
    android: publicRelease(store.android),
    ios: publicRelease(store.ios),
  };
}

export function getStoredRelease(platform: AppPlatform): AppRelease | null {
  return readStore()[platform];
}

export function releaseFilePath(row: AppRelease) {
  return path.join(APP_RELEASE_DIR, row.fileName);
}

export function saveAppRelease(platform: AppPlatform, next: AppRelease) {
  fs.mkdirSync(APP_RELEASE_DIR, { recursive: true });
  const store = readStore();
  const previous = store[platform];
  store[platform] = next;
  writeStore(store);
  if (previous?.fileName && previous.fileName !== next.fileName) {
    const oldPath = path.join(APP_RELEASE_DIR, previous.fileName);
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  return publicRelease(next);
}
