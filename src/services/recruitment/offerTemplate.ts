import fs from 'fs';
import path from 'path';

export type OfferTemplate = {
  subject: string;
  body: string;
};

export const DEFAULT_OFFER_TEMPLATE: OfferTemplate = {
  subject: 'Offer letter — {{designation}}',
  body: [
    'Dear {{candidateName}},',
    '',
    'We are pleased to offer you the position of {{designation}} in {{department}}.',
    '',
    'Offered CTC: {{offeredCtc}}',
    'Joining date: {{joiningDate}}',
    'Reporting manager: {{reportingManager}}',
    'Work location: {{workLocation}}',
    'Employment type: {{employmentType}}',
    '',
    '{{notes}}',
    '',
    'The signed offer letter is attached. Please reply to confirm acceptance or decline the offer.',
    '',
    'Regards,',
    'HR Team',
  ].join('\n'),
};

const STORE_PATH = path.join(process.cwd(), 'data', 'recruitment-offer-template.json');

function readStore(): Record<string, OfferTemplate> {
  try {
    if (!fs.existsSync(STORE_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, OfferTemplate>) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function getOfferTemplate(organizationId: string): OfferTemplate {
  const row = readStore()[organizationId];
  return {
    subject: String(row?.subject || DEFAULT_OFFER_TEMPLATE.subject).trim() || DEFAULT_OFFER_TEMPLATE.subject,
    body: String(row?.body || DEFAULT_OFFER_TEMPLATE.body).trim() || DEFAULT_OFFER_TEMPLATE.body,
  };
}

export function saveOfferTemplate(organizationId: string, patch: Partial<OfferTemplate>): OfferTemplate {
  const current = getOfferTemplate(organizationId);
  const next: OfferTemplate = {
    subject: patch.subject === undefined ? current.subject : String(patch.subject || '').trim() || DEFAULT_OFFER_TEMPLATE.subject,
    body: patch.body === undefined ? current.body : String(patch.body || '').trim() || DEFAULT_OFFER_TEMPLATE.body,
  };
  const store = readStore();
  store[organizationId] = next;
  writeStore(store);
  return next;
}

export function renderOfferTemplate(template: string, values: Record<string, string | number | null | undefined>) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    const value = values[key];
    if (value === 0) return '0';
    return value == null || String(value).trim() === '' ? '—' : String(value);
  });
}
