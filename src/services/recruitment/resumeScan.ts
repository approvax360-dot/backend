import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import mammoth from 'mammoth';
import { createWorker } from 'tesseract.js';
import { DEFAULT_MODEL, isAIAvailable, openai } from '../../utils/openai';

export type ResumeFields = {
  name: string;
  email: string;
  phone: string;
  totalExperience: string;
  currentCompany: string;
  location: string;
  currentCtc: string;
  expectedCtc: string;
  noticePeriod: string;
};

const EMPTY_FIELDS: ResumeFields = {
  name: '',
  email: '',
  phone: '',
  totalExperience: '',
  currentCompany: '',
  location: '',
  currentCtc: '',
  expectedCtc: '',
  noticePeriod: '',
};

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeCtc(raw: string): string {
  const text = clean(raw);
  if (!text) return '';
  const lpa = text.match(/([\d.]+)\s*(?:lpa|lakhs?|lacs?)/i);
  if (lpa) return String(Math.round(Number(lpa[1]) * 100000));
  const digits = text.replace(/[^\d.]/g, '');
  return digits || text;
}

function extractJson(text: string): Partial<ResumeFields> {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return {};
  try {
    return JSON.parse(match[0]);
  } catch {
    return {};
  }
}

function regexFields(text: string): ResumeFields {
  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] || '';
  const phone = text.match(/(?:\+91[-\s]?)?[6-9]\d{9}/)?.[0] || text.match(/\+?\d[\d\s-]{8,}\d/)?.[0] || '';
  const experience = text.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)/i)?.[1] || '';
  const notice = text.match(/notice(?:\s*period)?[:\s-]*([^\n,]{1,40})/i)?.[1] || '';
  const currentCtc = text.match(/(?:current\s*(?:ctc|salary)|ctc)[:\s-]*([^\n]{1,30})/i)?.[1] || '';
  const expectedCtc = text.match(/expected\s*(?:ctc|salary)[:\s-]*([^\n]{1,30})/i)?.[1] || '';
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const name = lines.find((line) => !/@/.test(line) && !/\d{6,}/.test(line) && line.length <= 60) || '';
  return {
    name: clean(name),
    email: clean(email).toLowerCase(),
    phone: clean(phone),
    totalExperience: clean(experience),
    currentCompany: '',
    location: '',
    currentCtc: normalizeCtc(currentCtc),
    expectedCtc: normalizeCtc(expectedCtc),
    noticePeriod: clean(notice),
  };
}

async function ocrBuffer(buffer: Buffer): Promise<string> {
  const worker = await createWorker('eng');
  try {
    const result = await worker.recognize(buffer);
    return result.data.text || '';
  } finally {
    await worker.terminate();
  }
}

async function extractPdfText(buffer: Buffer): Promise<{ text: string; ocrUsed: boolean }> {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: buffer });
  try {
    const parsed = await parser.getText();
    const text = String(parsed?.text || '').trim();
    if (text.replace(/\s+/g, '').length >= 80) return { text, ocrUsed: false };
    const shots = await parser.getScreenshot({ first: 3, scale: 2, imageBuffer: true });
    const pages: string[] = [];
    for (const page of shots.pages || []) {
      if (!page?.data) continue;
      pages.push(await ocrBuffer(Buffer.from(page.data)));
    }
    return { text: pages.join('\n\n').trim() || text, ocrUsed: true };
  } finally {
    await parser.destroy();
  }
}

async function extractDocumentText(filePath: string, mimeType: string): Promise<{ text: string; ocrUsed: boolean }> {
  const buffer = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (mimeType.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
    return { text: await ocrBuffer(buffer), ocrUsed: true };
  }
  if (mimeType === 'application/pdf' || ext === '.pdf') {
    return extractPdfText(buffer);
  }
  if (
    mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === '.docx'
  ) {
    const result = await mammoth.extractRawText({ buffer });
    return { text: String(result.value || '').trim(), ocrUsed: false };
  }
  if (mimeType === 'application/msword' || ext === '.doc') {
    return { text: buffer.toString('utf8').replace(/[^\x09\x0A\x0D\x20-\x7E]/g, ' ').trim(), ocrUsed: false };
  }
  return { text: buffer.toString('utf8').trim(), ocrUsed: false };
}

async function fieldsFromText(text: string): Promise<ResumeFields> {
  const fallback = regexFields(text);
  if (!isAIAvailable() || !text.trim()) return fallback;
  try {
    const response = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || DEFAULT_MODEL,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content:
            'Extract candidate details from resume text. Return only JSON with keys name, email, phone, totalExperience, currentCompany, location, currentCtc, expectedCtc, noticePeriod. Use empty string when unknown. totalExperience is years as a number string. CTC should be annual INR number when possible.',
        },
        { role: 'user', content: text.slice(0, 12000) },
      ],
    });
    const parsed = extractJson(response.choices[0]?.message?.content || '');
    return {
      name: clean(parsed.name) || fallback.name,
      email: clean(parsed.email).toLowerCase() || fallback.email,
      phone: clean(parsed.phone) || fallback.phone,
      totalExperience: clean(parsed.totalExperience) || fallback.totalExperience,
      currentCompany: clean(parsed.currentCompany) || fallback.currentCompany,
      location: clean(parsed.location) || fallback.location,
      currentCtc: normalizeCtc(clean(parsed.currentCtc) || fallback.currentCtc),
      expectedCtc: normalizeCtc(clean(parsed.expectedCtc) || fallback.expectedCtc),
      noticePeriod: clean(parsed.noticePeriod) || fallback.noticePeriod,
    };
  } catch (error) {
    console.error('[resumeScan] AI extract failed', error);
    return fallback;
  }
}

export async function scanResumeFile(filePath: string, mimeType: string): Promise<{
  fields: ResumeFields;
  textPreview: string;
  ocrUsed: boolean;
}> {
  const extracted = await extractDocumentText(filePath, mimeType);
  const fields = extracted.text ? await fieldsFromText(extracted.text) : EMPTY_FIELDS;
  return {
    fields,
    textPreview: extracted.text.slice(0, 400),
    ocrUsed: extracted.ocrUsed,
  };
}

const RESUME_FILE = /^uploads\/general\/file-\d+-\d+\.[A-Za-z0-9]+$/;

export function resolveResumeDiskPath(resumeUrl?: string | null): string | null {
  const normalized = String(resumeUrl || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!RESUME_FILE.test(normalized)) return null;
  const disk = path.join(process.cwd(), 'uploads', 'general', path.basename(normalized));
  return fsSync.existsSync(disk) ? disk : null;
}

export function resumeContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.doc') return 'application/msword';
  return 'application/octet-stream';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function previewResumeHtml(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.docx') {
    try {
      const result = await mammoth.convertToHtml({ path: filePath });
      if (result.value) return result.value;
    } catch (error) {
      console.error('[resumeScan] docx preview failed', error);
    }
  }
  try {
    const extracted = await extractDocumentText(filePath, resumeContentType(filePath));
    const text = extracted.text.trim();
    if (text) {
      return `<pre style="white-space:pre-wrap;font-family:inherit;font-size:14px;line-height:1.5">${escapeHtml(text)}</pre>`;
    }
  } catch (error) {
    console.error('[resumeScan] text preview failed', error);
  }
  return '<p>This resume could not be displayed in the window. Open the original file to verify it.</p>';
}
