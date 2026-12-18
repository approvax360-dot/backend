import ExcelJS from 'exceljs';
import { randomUUID } from 'crypto';
import prisma from '../database';
import { LocationIndex, ENTITY_TYPE_LABELS, inferFloorFromName } from './snagLocationImport';
import { readSnagItemMeta, writeSnagItemMeta, SnagItemMeta } from './snagItemMeta';
import { listWorkfronts, matchWorkfront } from './snagWorkfronts';

/** Standard snag sheet — same columns for upload and export. */
export const SNAG_LIST_COLUMNS = [
  { key: 'title', header: 'Snag point description', width: 40 },
  { key: 'description', header: 'Description', width: 48 },
  { key: 'workfront', header: 'Workfront', width: 14 },
  { key: 'floor', header: 'Floor', width: 8 },
  { key: 'unit', header: 'Unit', width: 14 },
  { key: 'subUnit', header: 'Sub-unit', width: 20 },
  { key: 'category', header: 'Category', width: 16 },
  { key: 'subCategory', header: 'Sub-category', width: 18 },
  { key: 'assignee', header: 'Assignee', width: 18 },
  { key: 'vendor', header: 'Vendor', width: 22 },
  { key: 'dueDate', header: 'Due date', width: 12 },
  { key: 'attachments', header: 'Attachment', width: 18 },
  { key: 'remark', header: 'Remark', width: 36 },
  { key: 'status', header: 'Stage', width: 16 },
  { key: 'tower', header: 'Tower', width: 12 },
  { key: 'snagId', header: 'Snag ID', width: 38 },
] as const;
export type SnagListKey = (typeof SNAG_LIST_COLUMNS)[number]['key'];

function headerKey(raw: string): SnagListKey | null {
  const h = raw.toLowerCase().replace(/[^a-z]/g, '');
  if (!h) return null;
  if (h.startsWith('snagid') || h === 'id') return 'snagId';
  if (h.startsWith('snag') || h === 'point' || h === 'title' || h === 'snagpoint') return 'title';
  if (h.startsWith('desc')) return 'description';
  if (h.includes('workfront') || h === 'type' || h === 'entitytype') return 'workfront';
  if (h.startsWith('subcat')) return 'subCategory';
  if (/^sub(unit|loc|area|space|part)|^room|^space$/.test(h)) return 'subUnit';
  if (/^unit|^location|^office|^flat|^shop|^entity/.test(h)) return 'unit';
  if (h.startsWith('floor') || h === 'level') return 'floor';
  if (h.startsWith('categ') || h === 'trade') return 'category';
  if (/tower|building|wing|block/.test(h)) return 'tower';
  if (/assign|denager|responsible/.test(h)) return 'assignee';
  if (/vendor|contractor|agency/.test(h)) return 'vendor';
  if (h.startsWith('due') || h.includes('targetdate')) return 'dueDate';
  if (h.startsWith('attach') || h.includes('photo') || h.includes('link')) return 'attachments';
  if (h.startsWith('remark') || h.startsWith('note') || h.startsWith('comment')) return 'remark';
  if (h.startsWith('status') || h.startsWith('stage')) return 'status';
  return null;
}

function cellText(cell: ExcelJS.Cell): string {
  const v: any = cell.value;
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v) return v.result instanceof Date ? v.result.toISOString().slice(0, 10) : String(v.result ?? '').trim();
    if ('richText' in v) return v.richText.map((t: any) => t.text).join('').trim();
    if ('hyperlink' in v) return String(v.hyperlink || v.text || '').trim();
    if ('text' in v) return String(v.text ?? '').trim();
  }
  return String(v).trim();
}

function parseDate(cell: ExcelJS.Cell): string | null {
  const v: any = cell.value && typeof cell.value === 'object' && 'result' in (cell.value as any) ? (cell.value as any).result : cell.value;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 30000 && v < 80000) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
  const text = cellText(cell);
  const dmy = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmy) {
    const year = dmy[3].length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return new Date(Date.UTC(year, Number(dmy[2]) - 1, Number(dmy[1]))).toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return null;
}

export function findSnagListHeader(sheet: ExcelJS.Worksheet): { row: number; columns: Partial<Record<SnagListKey, number>> } | null {
  if (/instruction|readme|help/i.test(sheet.name)) return null;
  for (let r = 1; r <= Math.min(sheet.rowCount, 5); r++) {
    const columns: Partial<Record<SnagListKey, number>> = {};
    sheet.getRow(r).eachCell((cell, col) => {
      const text = cellText(cell);
      if (text.length > 30) return;
      const key = headerKey(text);
      if (key && columns[key] == null) columns[key] = col;
    });
    if (columns.title != null && columns.workfront != null) return { row: r, columns };
  }
  return null;
}

/** Everything except Remark (and Floor / Tower / Status / Snag ID) must be filled for a new snag. */
export const REQUIRED_SNAG_COLUMNS: SnagListKey[] = [
  'title',
  'description',
  'workfront',
  'unit',
  'subUnit',
  'category',
  'subCategory',
  'assignee',
  'vendor',
  'dueDate',
];
const headerOf = (key: SnagListKey) => SNAG_LIST_COLUMNS.find((c) => c.key === key)!.header;

export function missingSnagListColumns(sheet: ExcelJS.Worksheet): string[] {
  const header = findSnagListHeader(sheet);
  if (!header) return [];
  return REQUIRED_SNAG_COLUMNS.filter((k) => header.columns[k] == null).map(headerOf);
}

export type SnagListRow = {
  sheet: string;
  row: number;
  title: string;
  description: string;
  workfront: string;
  unit: string;
  subUnit: string;
  floor: string;
  tower: string;
  category: string;
  subCategory: string;
  assignee: string;
  vendor: string;
  dueDate: string | null;
  dueDateRaw: string;
  attachments: string[];
  attachmentsRaw: string;
  remark: string;
  status: string;
  snagId: string;
};

export function parseSnagListSheet(sheet: ExcelJS.Worksheet): SnagListRow[] | null {
  const header = findSnagListHeader(sheet);
  if (!header) return null;
  const rows: SnagListRow[] = [];
  for (let r = header.row + 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const get = (key: SnagListKey) => (header.columns[key] != null ? cellText(row.getCell(header.columns[key]!)) : '');
    const title = get('title');
    const workfront = get('workfront');
    if (!title && !workfront) continue;
    rows.push({
      sheet: sheet.name,
      row: r,
      title,
      description: get('description'),
      workfront,
      unit: get('unit'),
      subUnit: get('subUnit'),
      floor: get('floor'),
      tower: get('tower'),
      category: get('category'),
      subCategory: get('subCategory'),
      assignee: get('assignee'),
      vendor: get('vendor'),
      dueDate: header.columns.dueDate != null ? parseDate(row.getCell(header.columns.dueDate)) : null,
      dueDateRaw: get('dueDate'),
      attachments: get('attachments').split(/[\s,;]+/).filter((u) => /^https?:\/\//i.test(u) || u.startsWith('/uploads/')),
      attachmentsRaw: get('attachments'),
      remark: get('remark'),
      status: get('status'),
      snagId: get('snagId'),
    });
  }
  return rows;
}

const MEP_WORDS = /mep|electric|plumb|fire|hvac|mechanical|lift|elevator|sprinkler|light|cable|earth|power/i;
/** Stage labels match the Snagger stage filter; aliases are what people tend to type. */
export const SNAG_STAGES: { status: string; label: string; aliases: string[] }[] = [
  { status: 'awaiting_denage', label: 'Under denage', aliases: ['denage', 'open', 'pending', 'new', 'assigned'] },
  { status: 'awaiting_verify', label: 'Waiting approval', aliases: ['approval', 'pending approval', 'waiting for approval', 'submitted', 'verify'] },
  { status: 'clarification', label: 'Clarify', aliases: ['clarification', 'query'] },
  { status: 'verified', label: 'Verified', aliases: ['approved'] },
  { status: 'awaiting_customer', label: 'Customer', aliases: ['customer visit', 'customer'] },
  { status: 'awaiting_creator_final', label: 'Creator final', aliases: ['final'] },
  { status: 'closed', label: 'Closed', aliases: ['done', 'complete', 'completed', 'resolved', 'ok', 'close'] },
  { status: 'rejected', label: 'Rejected', aliases: ['reject', 'cancelled', 'canceled'] },
];
/** Stages offered in the sheet dropdown — same as the Snagger stage filter. */
export const SHEET_STAGE_LABELS = ['Under denage', 'Waiting approval', 'Clarify', 'Verified', 'Customer', 'Closed'];
const stageKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
export function parseStage(text: string): string | null {
  const t = stageKey(text);
  if (!t) return null;
  return SNAG_STAGES.find((s) => [s.label, ...s.aliases].some((a) => stageKey(a) === t))?.status || null;
}
const stageLabel = (status: string) => SNAG_STAGES.find((s) => s.status === status)?.label || status;

function tradeOf(category: string, title: string): 'civil' | 'mep' {
  if (category) return MEP_WORDS.test(category) ? 'mep' : 'civil';
  return MEP_WORDS.test(title) ? 'mep' : 'civil';
}

const MEP_CATEGORIES = new Set(['mep', 'electrical', 'plumbing', 'mechanical']);
const storedTrade = (category: string | null | undefined): 'civil' | 'mep' =>
  MEP_CATEGORIES.has(String(category || '').toLowerCase()) ? 'mep' : 'civil';
const tradeLabel = (category: string | null | undefined) => (storedTrade(category) === 'mep' ? 'MEP' : 'Civil');

export type SnagListSummary = {
  rows: number;
  created: number;
  updated: number;
  closed: number;
  unchanged: number;
  assigned: number;
  unknownAssignees: string[];
  /** Sheet values that match no project workfront, with the rows that use them. */
  unknownWorkfronts: { name: string; rows: string[] }[];
  missingWorkfrontRows: string[];
  /** New rows rejected because a mandatory field is blank or invalid. */
  incompleteRows: number;
  /** New snags per stage label. */
  byStage: Record<string, number>;
  /** Existing snags whose sheet stage differs from Snagger (not applied, except Closed). */
  stageDiffs: string[];
  createdLocations: string[];
  /** Rows repeating an earlier row of the same upload (same snag, or same unit + sub unit + snag point). */
  duplicates: number;
  duplicateRows: string[];
  /** Rows without Snag ID that matched a snag already in Snagger (updated instead of created again). */
  alreadyInSnagger: number;
  errors: string[];
};

export async function importSnagListRows(opts: {
  rows: SnagListRow[];
  index: LocationIndex;
  projectId: string;
  organizationId: string | undefined;
  createdById: string;
  unitLevel: number;
  createMissingLocations: boolean;
  defaultTower?: string;
  dryRun: boolean;
  createDenageTask: (args: { snagId: string; title: string; vendorName: string | null; denagerId: string }) => Promise<string>;
  completeTasks: (item: { denageTaskId: string | null; verifyTaskId: string | null }) => Promise<void>;
}): Promise<SnagListSummary> {
  const summary: SnagListSummary = {
    rows: opts.rows.length,
    created: 0,
    updated: 0,
    closed: 0,
    unchanged: 0,
    assigned: 0,
    unknownAssignees: [],
    unknownWorkfronts: [],
    missingWorkfrontRows: [],
    incompleteRows: 0,
    byStage: {},
    stageDiffs: [],
    createdLocations: [],
    duplicates: 0,
    duplicateRows: [],
    alreadyInSnagger: 0,
    errors: [],
  };

  const workfrontDefs = listWorkfronts(opts.projectId);
  const locations = await prisma.snagLocation.findMany({
    where: { projectId: opts.projectId },
    select: { id: true, name: true, type: true, parentId: true },
  });
  const byId = new Map(locations.map((l) => [l.id, l]));
  const towers = locations.filter((l) => l.type === 'building');
  const places = locations.filter((l) => l.type !== 'building' && l.type !== 'floor');
  const describe = (l: (typeof locations)[number]) => {
    const parent = l.parentId ? byId.get(l.parentId) : undefined;
    const floor = parent?.type === 'floor' ? parent : undefined;
    const tower = parent?.type === 'building' ? parent : floor?.parentId ? byId.get(floor.parentId) : undefined;
    return { floor: floor?.name || '', tower: tower?.name || '' };
  };
  const eq = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

  const users = opts.organizationId
    ? await prisma.user.findMany({ where: { organizationId: opts.organizationId, active: true }, select: { id: true, name: true, email: true } })
    : [];
  const findUser = (text: string) => {
    const t = text.trim().toLowerCase();
    if (!t) return null;
    return users.find((u) => u.email?.toLowerCase() === t) || users.find((u) => u.name?.trim().toLowerCase() === t) || null;
  };

  const existing = await prisma.snagItem.findMany({
    where: { projectId: opts.projectId },
    select: { id: true, locationId: true, title: true, status: true, description: true, vendorName: true, category: true, denageTaskId: true, verifyTaskId: true },
  });
  const meta = readSnagItemMeta();
  const norm = (text: string | undefined) =>
    (text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const snagKey = (locationId: string, subUnit: string | undefined, title: string) => `${locationId}::${norm(subUnit)}::${norm(title)}`;
  const seenInSheet = new Map<string, string>();
  const existingById = new Map(existing.map((s) => [s.id, s]));
  const existingByKey = new Map(existing.map((s) => [snagKey(s.locationId, meta[s.id]?.subUnit, s.title), s]));
  const metaPatch: Record<string, SnagItemMeta> = {};
  const unknownWorkfronts = new Map<string, string[]>();
  const unknownAssignees = new Set<string>();
  const createdLocations = new Set<string>();

  for (const row of opts.rows) {
    const where = `${row.sheet} row ${row.row}`;
    if (!row.title) {
      summary.errors.push(`${where}: Snag point is empty`);
      continue;
    }

    let current = row.snagId ? existingById.get(row.snagId) : undefined;
    let locationId = current?.locationId || '';
    if (!current) {
      const problems: string[] = [];
      const filled: Record<string, string> = {
        title: row.title,
        description: row.description,
        workfront: row.workfront,
        unit: row.unit,
        subUnit: row.subUnit,
        category: row.category,
        subCategory: row.subCategory,
        assignee: row.assignee,
        vendor: row.vendor,
        dueDate: row.dueDateRaw,
        attachments: row.attachmentsRaw,
      };
      const missing = REQUIRED_SNAG_COLUMNS.filter((k) => !String(filled[k] || '').trim()).map(headerOf);
      if (missing.length) problems.push(`missing ${missing.join(', ')}`);
      if (!row.workfront) summary.missingWorkfrontRows.push(where);
      const wf = row.workfront ? matchWorkfront(workfrontDefs, row.workfront) : null;
      if (row.workfront && !wf) {
        const key = row.workfront.trim();
        unknownWorkfronts.set(key, [...(unknownWorkfronts.get(key) || []), where]);
        problems.push(`workfront "${key}" is not set up for this project`);
      }
      if (row.dueDateRaw && !row.dueDate) problems.push(`due date "${row.dueDateRaw}" is not a date (use dd-mm-yyyy)`);
      if (row.status && !parseStage(row.status)) problems.push(`stage "${row.status}" is not one of ${SNAG_STAGES.map((s) => s.label).join(', ')}`);
      if (row.assignee && !findUser(row.assignee)) {
        unknownAssignees.add(row.assignee);
        problems.push(`assignee "${row.assignee}" is not a user in this organisation`);
      }
      if (problems.length || !wf) {
        summary.incompleteRows += 1;
        summary.errors.push(`${where}: ${problems.join('; ')}`);
        continue;
      }
      const placeName = row.unit;
      const floor = row.floor || inferFloorFromName(placeName) || '';
      let matches = places.filter((p) => p.type === wf.key && eq(p.name, placeName));
      if (matches.length > 1 && floor) matches = matches.filter((p) => eq(describe(p).floor, floor));
      if (matches.length > 1 && row.tower) matches = matches.filter((p) => eq(describe(p).tower, row.tower));
      if (matches.length > 1) {
        summary.errors.push(`${where}: ${wf.name} "${placeName}" exists on ${matches.length} floors / towers — fill Floor or Tower`);
        continue;
      }
      if (matches.length === 1) {
        locationId = matches[0].id;
      } else if (opts.createMissingLocations) {
        const tower = row.tower || opts.defaultTower || (towers.length === 1 ? towers[0].name : 'Main');
        const loc = await opts.index.ensurePath(tower, floor || null, wf.key, placeName, 0);
        locationId = loc.id;
        if (loc.isNew) createdLocations.add(`${tower}${floor ? ` · Floor ${floor}` : ''} · ${wf.name}: ${placeName}`);
      } else {
        summary.errors.push(`${where}: ${wf.name} "${placeName}"${floor ? ` on floor ${floor}` : ''} not found`);
        continue;
      }
      current = opts.index.isPlaceholder(locationId) ? undefined : existingByKey.get(snagKey(locationId, row.subUnit, row.title));
    }

    const dupKey = current ? `id::${current.id}` : snagKey(locationId, row.subUnit, row.title);
    const firstRow = seenInSheet.get(dupKey);
    if (firstRow) {
      summary.duplicates += 1;
      summary.duplicateRows.push(
        `${where}: same as ${firstRow} — ${row.unit || 'unit'}${row.subUnit ? ` · ${row.subUnit}` : ''} · "${row.title}" (skipped)`,
      );
      continue;
    }
    seenInSheet.set(dupKey, where);
    if (current && !row.snagId) summary.alreadyInSnagger += 1;

    const trade = tradeOf(row.category, row.title);
    const sheetStage = parseStage(row.status);
    const wantsClosed = sheetStage === 'closed';
    const rowMeta: SnagItemMeta = {
      source: 'sheet',
      sheet: row.sheet,
      row: row.row,
      dueDate: row.dueDate,
      ...(row.subUnit ? { subUnit: row.subUnit } : {}),
      ...(row.subCategory ? { subCategory: row.subCategory } : {}),
      ...(row.category ? { categoryLabel: row.category } : {}),
      ...(row.remark ? { remark: row.remark } : {}),
    };

    if (current) {
      const isOpen = current.status !== 'closed' && current.status !== 'rejected';
      if (row.status && !sheetStage) {
        summary.errors.push(`${where}: stage "${row.status}" is not a known stage — left as ${stageLabel(current.status)}`);
      } else if (sheetStage && !wantsClosed && sheetStage !== current.status) {
        summary.stageDiffs.push(`${where}: "${row.title}" — sheet says ${stageLabel(sheetStage)}, Snagger has ${stageLabel(current.status)}`);
      } else if (wantsClosed && !isOpen && current.status !== 'closed') {
        summary.stageDiffs.push(`${where}: "${row.title}" — sheet says Closed, Snagger has ${stageLabel(current.status)}`);
      }
      if (wantsClosed && isOpen) {
        summary.closed += 1;
        if (!opts.dryRun) {
          await prisma.snagItem.update({ where: { id: current.id }, data: { status: 'closed', closedAt: new Date() } });
          await opts.completeTasks(current);
        }
      }
      const fieldChanges: Record<string, unknown> = {};
      if (row.description && row.description !== (current.description || '')) fieldChanges.description = row.description;
      if (row.vendor && row.vendor !== (current.vendorName || '')) fieldChanges.vendorName = row.vendor;
      if (row.category && trade !== storedTrade(current.category)) fieldChanges.category = trade;
      const old = meta[current.id] || {};
      const metaChanged =
        (old.dueDate || null) !== (row.dueDate || null) ||
        (row.subUnit && old.subUnit !== row.subUnit) ||
        (row.subCategory && old.subCategory !== row.subCategory) ||
        (row.category && (old.categoryLabel || tradeLabel(current.category)) !== row.category) ||
        (row.remark && old.remark !== row.remark);
      if (Object.keys(fieldChanges).length || metaChanged) {
        summary.updated += 1;
        if (!opts.dryRun && Object.keys(fieldChanges).length) {
          await prisma.snagItem.update({ where: { id: current.id }, data: fieldChanges });
        }
        metaPatch[current.id] = rowMeta;
      } else if (!(wantsClosed && isOpen)) {
        summary.unchanged += 1;
      }
      continue;
    }

    const isCustomerLayer = opts.unitLevel === 4;
    const status = sheetStage || (isCustomerLayer ? 'awaiting_customer' : 'awaiting_denage');
    const assignee = findUser(row.assignee);
    const denagerId = assignee && opts.unitLevel !== 4 ? assignee.id : null;
    const needsDenageTask = !!denagerId && status === 'awaiting_denage';
    summary.created += 1;
    if (needsDenageTask) summary.assigned += 1;
    if (wantsClosed) summary.closed += 1;
    summary.byStage[stageLabel(status)] = (summary.byStage[stageLabel(status)] || 0) + 1;
    const id = randomUUID();
    existingByKey.set(snagKey(locationId, row.subUnit, row.title), {
      id,
      locationId,
      title: row.title,
      status,
      description: row.description || null,
      vendorName: row.vendor || null,
      category: trade,
      denageTaskId: null,
      verifyTaskId: null,
    });
    if (opts.dryRun) continue;

    await prisma.snagItem.create({
      data: {
        id,
        projectId: opts.projectId,
        organizationId: opts.organizationId,
        locationId,
        title: row.title,
        description: row.description || null,
        category: trade,
        vendorName: row.vendor || null,
        unitLevel: opts.unitLevel,
        status,
        currentLevel: isCustomerLayer ? 3 : 1,
        createdById: opts.createdById,
        denagerId,
        approverId: opts.createdById,
        readyForCustomer: isCustomerLayer || status === 'awaiting_customer',
        closedAt: wantsClosed ? new Date() : null,
        ...(row.attachments.length
          ? {
              attachments: {
                create: row.attachments.map((url) => ({ kind: 'defect', url, uploadedById: opts.createdById })),
              },
            }
          : {}),
      },
    });
    if (needsDenageTask && denagerId) {
      const taskId = await opts.createDenageTask({ snagId: id, title: row.title, vendorName: row.vendor || null, denagerId });
      await prisma.snagItem.update({ where: { id }, data: { denageTaskId: taskId } });
    }
    metaPatch[id] = rowMeta;
  }

  if (!opts.dryRun && Object.keys(metaPatch).length) writeSnagItemMeta(metaPatch);
  summary.unknownAssignees = [...unknownAssignees].slice(0, 30);
  summary.unknownWorkfronts = [...unknownWorkfronts].slice(0, 30).map(([name, rows]) => ({ name, rows: rows.slice(0, 10) }));
  summary.missingWorkfrontRows = summary.missingWorkfrontRows.slice(0, 20);
  summary.createdLocations = [...createdLocations].slice(0, 30);
  summary.stageDiffs = summary.stageDiffs.slice(0, 100);
  summary.duplicateRows = summary.duplicateRows.slice(0, 100);
  summary.errors = summary.errors.slice(0, 300);
  return summary;
}

export async function buildSnagListWorkbook(projectId: string, opts: { includeSnags: boolean }): Promise<ExcelJS.Workbook> {
  const [locations, items] = await Promise.all([
    prisma.snagLocation.findMany({ where: { projectId }, select: { id: true, name: true, type: true, parentId: true, sortOrder: true } }),
    opts.includeSnags
      ? prisma.snagItem.findMany({
          where: { projectId },
          select: {
            id: true,
            title: true,
            description: true,
            locationId: true,
            category: true,
            vendorName: true,
            status: true,
            denager: { select: { name: true, email: true } },
            attachments: { select: { url: true } },
          },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
  ]);
  const byId = new Map(locations.map((l) => [l.id, l]));
  const workfronts = listWorkfronts(projectId);
  const wfByKey = new Map(workfronts.map((w) => [w.key, w]));
  const placeOf = (locationId: string) => {
    const loc = byId.get(locationId);
    const parent = loc?.parentId ? byId.get(loc.parentId) : undefined;
    const floor = parent?.type === 'floor' ? parent : undefined;
    const tower = parent?.type === 'building' ? parent : floor?.parentId ? byId.get(floor.parentId) : undefined;
    const workfront = wfByKey.get(loc?.type || '')?.name || ENTITY_TYPE_LABELS[loc?.type || ''] || loc?.type || '';
    return { workfront, unit: loc?.name || '', floor: floor?.name || '', tower: tower?.name || '' };
  };
  const meta = readSnagItemMeta();

  const towerCount = locations.filter((l) => l.type === 'building').length;
  const columns = SNAG_LIST_COLUMNS.filter(
    (c) => (c.key !== 'tower' || towerCount > 1) && (c.key !== 'snagId' || opts.includeSnags),
  );
  const colOf = (key: SnagListKey) => columns.findIndex((c) => c.key === key) + 1;

  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Snag List');
  sheet.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  if (opts.includeSnags) {
    for (const item of items) {
      const place = placeOf(item.locationId);
      const m = meta[item.id] || {};
      sheet.addRow({
        title: item.title,
        description: item.description || '',
        ...place,
        subUnit: m.subUnit || '',
        category: m.categoryLabel || tradeLabel(item.category),
        subCategory: m.subCategory || '',
        assignee: item.denager?.name || item.denager?.email || '',
        vendor: item.vendorName || '',
        dueDate: m.dueDate ? new Date(`${m.dueDate}T00:00:00Z`) : null,
        attachments: item.attachments.map((a) => a.url).join(', '),
        remark: m.remark || '',
        status: stageLabel(item.status),
        snagId: item.id,
      });
    }
  } else {
    const sample = locations.find((l) => wfByKey.has(l.type));
    const place = sample
      ? placeOf(sample.id)
      : { workfront: workfronts[0]?.name || 'Office', unit: 'Office 101', floor: '1', tower: '' };
    sheet.addRow({
      title: 'Paint peeling on wall near reception entrance',
      description: 'Paint peeling on wall near reception entrance. Repaint affected patch and match existing shade.',
      ...place,
      floor: place.floor ? (Number.isNaN(Number(place.floor)) ? place.floor : Number(place.floor)) : '',
      subUnit: 'Reception',
      category: 'Finishes',
      subCategory: 'Painting',
      assignee: 'Assignee name',
      vendor: 'BrightCo Interiors',
      dueDate: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)),
      attachments: '',
      remark: 'Repaint affected patch and match existing shade.',
      status: 'Under denage',
    });
  }

  const lastRow = Math.max(sheet.rowCount + 200, 500);
  const stageList = `"${SHEET_STAGE_LABELS.join(',')}"`;
  const wfList = `"${workfronts.map((w) => w.name.replace(/[",]/g, ' ')).join(',')}"`;
  for (let r = 2; r <= lastRow; r++) {
    sheet.getCell(r, colOf('status')).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [stageList],
      showErrorMessage: true,
      errorTitle: 'Invalid stage',
      error: 'Please select a stage from the dropdown list.',
    };
    if (workfronts.length && wfList.length <= 255) {
      sheet.getCell(r, colOf('workfront')).dataValidation = { type: 'list', allowBlank: true, formulae: [wfList] };
    }
  }
  const headerRow = sheet.getRow(1);
  for (const key of REQUIRED_SNAG_COLUMNS) {
    headerRow.getCell(colOf(key)).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE68A' } };
  }
  sheet.getColumn('dueDate').numFmt = 'dd-mm-yyyy';
  return wb;
}
