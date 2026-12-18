import fs from 'fs';
import path from 'path';

export type OfferFile = { url: string; name: string };

export type OfferExtras = {
  letterUrl?: string;
  letterName?: string;
  attachments: OfferFile[];
  emailSubject?: string;
  emailBody?: string;
};

const STORE_PATH = path.join(process.cwd(), 'data', 'recruitment-offer-extras.json');

function readStore(): Record<string, OfferExtras> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, OfferExtras>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

function cleanFile(row?: Partial<OfferFile> | null): OfferFile | null {
  const url = String(row?.url || '').replace(/\\/g, '/').trim();
  const name = String(row?.name || '').replace(/\s+/g, ' ').trim();
  if (!url || !url.startsWith('uploads/')) return null;
  return { url, name: name || path.basename(url) };
}

export function emptyOfferExtras(): OfferExtras {
  return { attachments: [] };
}

export function getOfferExtras(applicationId: string): OfferExtras {
  const row = readStore()[applicationId];
  if (!row) return emptyOfferExtras();
  return {
    letterUrl: row.letterUrl,
    letterName: row.letterName,
    attachments: Array.isArray(row.attachments) ? row.attachments.filter((file) => cleanFile(file)) as OfferFile[] : [],
    emailSubject: row.emailSubject,
    emailBody: row.emailBody,
  };
}

export function saveOfferExtras(applicationId: string, patch: Partial<OfferExtras>): OfferExtras {
  const store = readStore();
  const current = getOfferExtras(applicationId);
  const next: OfferExtras = {
    letterUrl: patch.letterUrl === undefined ? current.letterUrl : (cleanFile({ url: patch.letterUrl, name: patch.letterName })?.url || ''),
    letterName: patch.letterName === undefined ? current.letterName : String(patch.letterName || '').trim(),
    attachments: patch.attachments === undefined
      ? current.attachments
      : (patch.attachments || []).map((file) => cleanFile(file)).filter(Boolean) as OfferFile[],
    emailSubject: patch.emailSubject === undefined ? current.emailSubject : String(patch.emailSubject || ''),
    emailBody: patch.emailBody === undefined ? current.emailBody : String(patch.emailBody || ''),
  };
  if (!next.letterUrl) {
    next.letterName = '';
  }
  store[applicationId] = next;
  writeStore(store);
  return next;
}
