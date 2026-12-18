import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import prisma from '../database';

export const SNAG_ENTITY_TYPES = [
  'unit',
  'lobby',
  'refuge',
  'staircase',
  'lift',
  'corridor',
  'terrace',
  'parking',
  'utility',
  'amenity',
  'area',
] as const;
export type SnagEntityType = (typeof SNAG_ENTITY_TYPES)[number];

export const SNAG_STRUCTURE_TYPES = ['building', 'floor'] as const;
export const SNAG_LOCATION_TYPES: string[] = [...SNAG_STRUCTURE_TYPES, ...SNAG_ENTITY_TYPES];

/** Built-in location types that predate project workfronts. */
export const ENTITY_TYPE_LABELS: Record<string, string> = {
  unit: 'Unit',
  lobby: 'Lobby',
  refuge: 'Refuge area',
  staircase: 'Staircase',
  lift: 'Lift',
  corridor: 'Corridor',
  terrace: 'Terrace',
  parking: 'Parking',
  utility: 'Utility',
  amenity: 'Amenity',
  area: 'Other area',
};

const TYPE_ALIASES: [RegExp, SnagEntityType][] = [
  [/refug/, 'refuge'],
  [/lobb|foyer|entrance/, 'lobby'],
  [/lift|elevator/, 'lift'],
  [/stair/, 'staircase'],
  [/corridor|passage|walkway/, 'corridor'],
  [/terrace|roof/, 'terrace'],
  [/park|podium/, 'parking'],
  [/utilit|duct|shaft|meter|electrical room|pump|\bstp\b|\bdg\b|service/, 'utility'],
  [/amenit|club|gym|pool|garden|play|community|hall/, 'amenity'],
  [/unit|flat|apartment|shop|office|villa|bhk|residence|showroom/, 'unit'],
  [/area|common/, 'area'],
];

export function normalizeEntityType(raw: unknown): SnagEntityType | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return null;
  if ((SNAG_ENTITY_TYPES as readonly string[]).includes(value)) return value as SnagEntityType;
  for (const [pattern, type] of TYPE_ALIASES) {
    if (pattern.test(value)) return type;
  }
  return null;
}

type Role = 'tower' | 'floor' | 'type' | 'name' | 'sort';

function headerRole(header: string): Role | null {
  const h = header.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!h) return null;
  if (/tower|building|block|wing|phase/.test(h)) return 'tower';
  if (/^(floor|floorno|floorname|level|flr|storey)/.test(h) || h === 'floors') return 'floor';
  if (['type', 'entitytype', 'locationtype', 'category', 'entity', 'kind', 'spacetype'].includes(h)) return 'type';
  if (/sort|order|seq/.test(h)) return 'sort';
  if (h.includes('type') || /sqft|sqm|carpet|size|builtup|saleable|rate|price/.test(h)) return null;
  if (/unit|flat|shop|apartment|lobby|refuge|area|location|room|office|name|space|^no$|number/.test(h)) return 'name';
  return null;
}

function cellText(cell: ExcelJS.Cell): string {
  const v: any = cell.value;
  if (v == null) return '';
  if (typeof v === 'object') {
    if ('result' in v) return String(v.result ?? '').trim();
    if ('richText' in v) return v.richText.map((t: any) => t.text).join('').trim();
    if ('text' in v) return String(v.text ?? '').trim();
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v).trim();
}

/** Unit numbers like 1203 / A-1203 → floor 12. */
export function inferFloorFromName(name: string): string | null {
  const digits = name.match(/(\d{3,4})\s*$/)?.[1];
  if (!digits) return null;
  const floor = Math.floor(Number(digits) / 100);
  return floor === 0 ? 'Ground' : String(floor);
}

export type ParsedLocationRow = {
  sheet: string;
  row: number;
  tower: string;
  floor: string | null;
  floorInferred: boolean;
  type: SnagEntityType;
  name: string;
  sortOrder: number;
};

export type SheetSummary = {
  sheet: string;
  headerRow: number | null;
  columns: Partial<Record<Role, string>>;
  rows: number;
  byType: Record<string, number>;
  skippedReason?: string;
};

export function parseLocationWorkbook(
  workbook: ExcelJS.Workbook,
  opts: { defaultTower?: string } = {},
): { rows: ParsedLocationRow[]; sheets: SheetSummary[]; errors: string[] } {
  const rows: ParsedLocationRow[] = [];
  const sheets: SheetSummary[] = [];
  const errors: string[] = [];
  const hasSnagList = workbook.worksheets.some(isStandardSnagSheet);

  for (const sheet of workbook.worksheets) {
    const name = sheet.name.trim();
    if (/instruction|readme|help/i.test(name)) continue;
    if (hasSnagList && /^workfronts?$/i.test(name)) continue;
    if (detectGrid(sheet) || isStandardSnagSheet(sheet)) continue;
    const sheetType = normalizeEntityType(name);
    const summary: SheetSummary = { sheet: name, headerRow: null, columns: {}, rows: 0, byType: {} };

    let columns: Partial<Record<Role, number>> = {};
    let bestScore = 0;
    const scanTo = Math.min(sheet.rowCount, 15);
    for (let r = 1; r <= scanTo; r++) {
      const found: Partial<Record<Role, number>> = {};
      sheet.getRow(r).eachCell((cell, col) => {
        const text = cellText(cell);
        if (text.length > 40) return;
        const role = headerRole(text);
        if (role && found[role] == null) found[role] = col;
      });
      const score = Object.keys(found).length;
      if (found.name != null && score > bestScore) {
        columns = found;
        bestScore = score;
        summary.headerRow = r;
        if (score >= 2) break;
      }
    }
    if (summary.headerRow == null) {
      summary.skippedReason = 'No header row with a unit / name column in the first 15 rows';
      sheets.push(summary);
      continue;
    }
    for (const [role, col] of Object.entries(columns)) {
      summary.columns[role as Role] = cellText(sheet.getRow(summary.headerRow).getCell(col as number));
    }

    const sheetTower = !sheetType && columns.tower == null ? name : '';
    let lastTower = '';
    let lastFloor = '';
    for (let r = summary.headerRow + 1; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const get = (role: Role) => (columns[role] != null ? cellText(row.getCell(columns[role]!)) : '');
      const entityName = get('name');
      if (!entityName) continue;

      const towerCell = get('tower');
      const floorCell = get('floor');
      if (towerCell) lastTower = towerCell;
      if (floorCell) lastFloor = floorCell;
      const tower = towerCell || (columns.tower != null ? lastTower : '') || sheetTower || opts.defaultTower || '';
      if (!tower) {
        errors.push(`${name} row ${r}: tower / building is missing`);
        continue;
      }

      const type =
        normalizeEntityType(get('type')) || sheetType || normalizeEntityType(entityName) || 'unit';
      let floor = floorCell || (columns.floor != null ? lastFloor : '') || null;
      let floorInferred = false;
      if (!floor && type === 'unit') {
        floor = inferFloorFromName(entityName);
        floorInferred = !!floor;
      }
      const sortRaw = get('sort');
      rows.push({
        sheet: name,
        row: r,
        tower,
        floor,
        floorInferred,
        type,
        name: entityName,
        sortOrder: sortRaw && !Number.isNaN(Number(sortRaw)) ? Number(sortRaw) : r,
      });
      summary.rows += 1;
      summary.byType[type] = (summary.byType[type] || 0) + 1;
    }
    sheets.push(summary);
  }
  return { rows, sheets, errors };
}

export function googleSheetExportUrl(link: string): string | null {
  const id = String(link || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)?.[1];
  return id ? `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx` : null;
}

export async function loadGoogleSheetWorkbook(link: string): Promise<ExcelJS.Workbook> {
  const url = googleSheetExportUrl(link);
  if (!url) throw new Error('Paste a Google Sheets link (docs.google.com/spreadsheets/d/...)');
  const res = await fetch(url, { redirect: 'follow' });
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.includes('spreadsheet')) {
    throw new Error('Could not read the Google Sheet. Set sharing to "Anyone with the link can view" and try again.');
  }
  return loadXlsxWorkbook(Buffer.from(await res.arrayBuffer()));
}

/** Drops cell comments / notes, which ExcelJS cannot read when a sheet's comment relationship is unusual. */
async function stripXlsxComments(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const isCommentPart = (name: string) =>
    /^xl\/comments[^/]*\.xml$/i.test(name) || /^xl\/threadedComments\//i.test(name) || /^xl\/persons\//i.test(name) || /^xl\/drawings\/vmlDrawing[^/]*\.vml$/i.test(name);
  for (const name of Object.keys(zip.files)) {
    if (isCommentPart(name)) {
      zip.remove(name);
      continue;
    }
    if (/\.rels$/i.test(name) || name === '[Content_Types].xml') {
      const xml = await zip.file(name)!.async('string');
      const cleaned = xml
        .replace(/<Relationship\b[^>]*Type="[^"]*\/(comments|vmlDrawing|threadedComment|person)"[^>]*\/>/gi, '')
        .replace(/<Override\b[^>]*PartName="\/xl\/(comments|threadedComments|persons)[^"]*"[^>]*\/>/gi, '');
      if (cleaned !== xml) zip.file(name, cleaned);
      continue;
    }
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(name)) {
      const xml = await zip.file(name)!.async('string');
      const cleaned = xml.replace(/<legacyDrawing\b[^>]*\/>/gi, '');
      if (cleaned !== xml) zip.file(name, cleaned);
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

export async function loadXlsxWorkbook(buffer: Buffer): Promise<ExcelJS.Workbook> {
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as any);
    return workbook;
  } catch (first) {
    let cleaned: Buffer;
    try {
      cleaned = await stripXlsxComments(buffer);
    } catch {
      throw new Error('This file is not a valid .xlsx workbook. Save it as Excel Workbook (.xlsx) and upload again.');
    }
    try {
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(cleaned as any);
      return workbook;
    } catch {
      console.error('loadXlsxWorkbook', first);
      throw new Error('Could not read this Excel file. Open it in Excel, use Save As → Excel Workbook (.xlsx), and upload again.');
    }
  }
}

/** Finds or creates tower → floor → entity locations; in dry-run nothing is written. */
export class LocationIndex {
  created = 0;
  skipped = 0;
  createdByType: Record<string, number> = {};
  private index = new Map<string, string>();
  private fakeId = 0;

  private constructor(
    private projectId: string,
    private organizationId: string | undefined,
    private dryRun: boolean,
  ) {}

  static async load(projectId: string, organizationId: string | undefined, dryRun: boolean) {
    const idx = new LocationIndex(projectId, organizationId, dryRun);
    const existing = await prisma.snagLocation.findMany({
      where: { projectId },
      select: { id: true, name: true, type: true, parentId: true },
    });
    for (const loc of existing) idx.index.set(LocationIndex.key(loc.parentId, loc.type, loc.name), loc.id);
    return idx;
  }

  private static key(parentId: string | null, type: string, name: string) {
    return `${parentId || ''}::${type}::${name.toLowerCase()}`;
  }

  isPlaceholder(id: string) {
    return id.startsWith('dry-');
  }

  async ensure(parentId: string | null, type: string, name: string, sortOrder: number): Promise<{ id: string; isNew: boolean }> {
    const k = LocationIndex.key(parentId, type, name);
    const found = this.index.get(k);
    if (found) return { id: found, isNew: false };
    let id: string;
    if (this.dryRun) {
      id = `dry-${++this.fakeId}`;
    } else {
      const loc = await prisma.snagLocation.create({
        data: { projectId: this.projectId, organizationId: this.organizationId, parentId, type, name, sortOrder },
      });
      id = loc.id;
    }
    this.index.set(k, id);
    this.created += 1;
    this.createdByType[type] = (this.createdByType[type] || 0) + 1;
    return { id, isNew: true };
  }

  async ensurePath(tower: string, floor: string | null, type: string, name: string, sortOrder: number) {
    const building = await this.ensure(null, 'building', tower, 0);
    const parent = floor ? await this.ensure(building.id, 'floor', floor, 0) : building;
    return this.ensure(parent.id, type, name, sortOrder);
  }
}

export async function importParsedLocations(
  index: LocationIndex,
  rows: ParsedLocationRow[],
): Promise<void> {
  for (const row of rows) {
    const entity = await index.ensurePath(row.tower, row.floor, row.type, row.name, row.sortOrder);
    if (!entity.isNew) index.skipped += 1;
  }
}

/* ───────────── Grid / checklist sheets ─────────────
 * Row N-1: floor groups spanning columns ("2ND FLOOR", "3RD FLOOR").
 * Row N:   point column ("Office No"), contractor column, then one column per office / entity.
 * Below:   one row per snag point; each cell is a due date (pending), "Done" (completed) or blank (n/a).
 */

export type GridCell =
  | { kind: 'due'; dueDate: string }
  | { kind: 'pending'; note: string }
  | { kind: 'done' };

export type GridEntity = { col: number; floor: string | null; name: string };
export type GridPoint = { row: number; title: string; contractor: string; cells: Map<number, GridCell> };
export type GridSheet = {
  sheet: string;
  tower: string;
  /** Built-in entity type, or a project workfront key. */
  type: string;
  headerRow: number;
  entities: GridEntity[];
  points: GridPoint[];
};

const FLOOR_GROUP = /floor|ground|basement|podium|terrace|stilt|level|refuge|lobby/i;
const IGNORED_COLUMN = /remark|sign|comment|note|total|status|%|percent/i;
const DONE_VALUE = /^(done|ok|okay|complete|completed|closed|yes|y|✓|✔|finished)$/i;
const NA_VALUE = /^(na|n\/a|-|--|nil|not applicable|x)$/i;
const MEP_HINT = /electric|light|cable|earth|power|fire|sprinkler|smoke|detector|plumb|drain|hvac|\bac\b|wiring|socket|switch|mep|db\b|panel|cctv|alarm/i;

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function parseGridCell(cell: ExcelJS.Cell): GridCell | null {
  const raw: any = cell.value && typeof cell.value === 'object' && 'result' in (cell.value as any) ? (cell.value as any).result : cell.value;
  if (raw instanceof Date) return { kind: 'due', dueDate: isoDate(raw) };
  if (typeof raw === 'number' && raw > 30000 && raw < 80000) {
    return { kind: 'due', dueDate: isoDate(new Date(Math.round((raw - 25569) * 86400000))) };
  }
  const text = cellText(cell);
  if (!text || NA_VALUE.test(text)) return null;
  if (DONE_VALUE.test(text)) return { kind: 'done' };
  const m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[1])));
    if (!Number.isNaN(d.getTime())) return { kind: 'due', dueDate: isoDate(d) };
  }
  return { kind: 'pending', note: text.slice(0, 200) };
}

function normalizeFloorLabel(label: string): string | null {
  const text = label.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const stripped = text.replace(/\bfloor\b/i, '').trim();
  const ordinal = stripped.match(/^(\d+)\s*(st|nd|rd|th)?$/i);
  if (ordinal) return ordinal[1];
  if (/^(g|gf|ground)$/i.test(stripped)) return 'Ground';
  return stripped
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function snagTradeFor(title: string, contractor: string): 'civil' | 'electrical' | 'plumbing' {
  const text = `${title} ${contractor}`;
  if (/plumb|drain|water|sanitary/i.test(text)) return 'plumbing';
  if (MEP_HINT.test(text)) return 'electrical';
  return 'civil';
}

/** Standard snag list sheet (Snag point … Workfront … columns) — handled by snagListImport. */
export function isStandardSnagSheet(sheet: ExcelJS.Worksheet): boolean {
  if (/instruction|readme|help/i.test(sheet.name)) return false;
  for (let r = 1; r <= Math.min(sheet.rowCount, 5); r++) {
    let snag = false;
    let workfront = false;
    sheet.getRow(r).eachCell((cell) => {
      const text = cellText(cell);
      if (text.length > 30) return;
      const h = text.toLowerCase().replace(/[^a-z]/g, '');
      if (h.startsWith('snag') && !h.startsWith('snagid')) snag = true;
      if (h.includes('workfront')) workfront = true;
    });
    if (snag && workfront) return true;
  }
  return false;
}

function detectGrid(sheet: ExcelJS.Worksheet): { headerRow: number; groupRow: number } | null {
  if (isStandardSnagSheet(sheet)) return null;
  const scanTo = Math.min(sheet.rowCount, 10);
  for (let r = 2; r <= scanTo; r++) {
    let labels = 0;
    sheet.getRow(r).eachCell((cell, col) => {
      if (col >= 3 && cellText(cell) && !(cell.value instanceof Date)) labels += 1;
    });
    if (labels < 3) continue;
    let groups = 0;
    sheet.getRow(r - 1).eachCell((cell) => {
      if (FLOOR_GROUP.test(cellText(cell))) groups += 1;
    });
    if (groups > 0) return { headerRow: r, groupRow: r - 1 };
  }
  return null;
}

export function parseGridSheet(sheet: ExcelJS.Worksheet, opts: { defaultTower?: string } = {}): GridSheet | null {
  const found = detectGrid(sheet);
  if (!found) return null;
  const { headerRow, groupRow } = found;
  const header = sheet.getRow(headerRow);
  const columnCount = Math.max(sheet.columnCount, header.cellCount);

  const pointCol = 1;
  let contractorCol: number | null = null;
  for (let c = 1; c <= Math.min(columnCount, 4); c++) {
    const label = cellText(header.getCell(c));
    if (/contractor|vendor|agency|subcon|by$/i.test(label)) contractorCol = c;
  }
  const firstEntityCol = Math.max(pointCol, contractorCol ?? pointCol) + 1;

  const entities: GridEntity[] = [];
  let group = '';
  for (let c = firstEntityCol; c <= columnCount; c++) {
    const groupText = cellText(sheet.getRow(groupRow).getCell(c));
    if (groupText) group = groupText;
    const label = cellText(header.getCell(c));
    if (!label || IGNORED_COLUMN.test(label)) continue;
    entities.push({ col: c, floor: normalizeFloorLabel(group), name: label });
  }

  const points: GridPoint[] = [];
  for (let r = headerRow + 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const title = cellText(row.getCell(pointCol));
    if (!title) continue;
    const cells = new Map<number, GridCell>();
    for (const entity of entities) {
      const parsed = parseGridCell(row.getCell(entity.col));
      if (parsed) cells.set(entity.col, parsed);
    }
    points.push({
      row: r,
      title,
      contractor: contractorCol ? cellText(row.getCell(contractorCol)) : '',
      cells,
    });
  }

  const sheetName = sheet.name.trim();
  const sheetType = normalizeEntityType(sheetName);
  const a1 = cellText(sheet.getRow(1).getCell(1));
  const tower =
    opts.defaultTower ||
    (groupRow === 1 && a1 && !FLOOR_GROUP.test(a1) ? a1 : '') ||
    (!sheetType ? sheetName : '') ||
    'Main';
  return { sheet: sheetName, tower, type: sheetType || 'unit', headerRow, entities, points };
}

export type GridSnagSummary = {
  pendingNew: number;
  doneNew: number;
  closedExisting: number;
  dueUpdated: number;
  unchanged: number;
  reopenedInSheet: number;
};

/**
 * Creates / syncs one snag per (snag point × entity). Matching on location + title keeps
 * re-uploads idempotent: Done closes open snags, new dates update the due date.
 */
export async function importGridSnags(opts: {
  index: LocationIndex;
  sheets: GridSheet[];
  projectId: string;
  organizationId: string | undefined;
  createdById: string;
  unitLevel: number;
  includeDone: boolean;
  dryRun: boolean;
  onCloseExisting: (item: { id: string; denageTaskId: string | null; verifyTaskId: string | null }) => Promise<void>;
}): Promise<GridSnagSummary> {
  const { randomUUID } = await import('crypto');
  const { readSnagItemMeta, writeSnagItemMeta } = await import('./snagItemMeta');
  const summary: GridSnagSummary = { pendingNew: 0, doneNew: 0, closedExisting: 0, dueUpdated: 0, unchanged: 0, reopenedInSheet: 0 };

  const existing = await prisma.snagItem.findMany({
    where: { projectId: opts.projectId },
    select: { id: true, locationId: true, title: true, status: true, denageTaskId: true, verifyTaskId: true },
  });
  const byKey = new Map(existing.map((item) => [`${item.locationId}::${item.title.trim().toLowerCase()}`, item]));
  const meta = readSnagItemMeta();
  const metaPatch: Record<string, { dueDate?: string | null; source: 'sheet'; sheet: string; row: number; note?: string }> = {};
  const toCreate: any[] = [];
  const now = new Date();

  for (const grid of opts.sheets) {
    const locationByCol = new Map<number, string>();
    for (const [i, entity] of grid.entities.entries()) {
      const loc = await opts.index.ensurePath(grid.tower, entity.floor, grid.type, entity.name, i);
      locationByCol.set(entity.col, loc.id);
    }
    for (const point of grid.points) {
      for (const [col, cell] of point.cells) {
        const locationId = locationByCol.get(col);
        if (!locationId) continue;
        const current = opts.index.isPlaceholder(locationId) ? undefined : byKey.get(`${locationId}::${point.title.trim().toLowerCase()}`);
        const isOpen = current && current.status !== 'closed' && current.status !== 'rejected';
        const metaBase = { source: 'sheet' as const, sheet: grid.sheet, row: point.row };

        if (current) {
          if (cell.kind === 'done') {
            if (isOpen) {
              summary.closedExisting += 1;
              if (!opts.dryRun) {
                await prisma.snagItem.update({ where: { id: current.id }, data: { status: 'closed', closedAt: now } });
                await opts.onCloseExisting(current);
              }
            } else summary.unchanged += 1;
          } else if (!isOpen) {
            summary.reopenedInSheet += 1;
          } else {
            const dueDate = cell.kind === 'due' ? cell.dueDate : null;
            if ((meta[current.id]?.dueDate || null) !== dueDate) {
              summary.dueUpdated += 1;
              metaPatch[current.id] = { ...metaBase, dueDate, ...(cell.kind === 'pending' ? { note: cell.note } : {}) };
            } else summary.unchanged += 1;
          }
          continue;
        }

        if (cell.kind === 'done' && !opts.includeDone) continue;
        const id = randomUUID();
        const done = cell.kind === 'done';
        if (done) summary.doneNew += 1;
        else summary.pendingNew += 1;
        toCreate.push({
          id,
          projectId: opts.projectId,
          organizationId: opts.organizationId,
          locationId,
          title: point.title,
          description: [point.contractor && `Contractor: ${point.contractor}`, cell.kind === 'pending' && `Sheet note: ${cell.note}`]
            .filter(Boolean)
            .join('\n') || null,
          category: snagTradeFor(point.title, point.contractor),
          vendorName: point.contractor || null,
          unitLevel: opts.unitLevel,
          status: done ? 'closed' : 'awaiting_denage',
          currentLevel: 1,
          createdById: opts.createdById,
          closedAt: done ? now : null,
        });
        metaPatch[id] = {
          ...metaBase,
          dueDate: cell.kind === 'due' ? cell.dueDate : null,
          ...(cell.kind === 'pending' ? { note: cell.note } : {}),
        };
        byKey.set(`${locationId}::${point.title.trim().toLowerCase()}`, { id, locationId, title: point.title, status: done ? 'closed' : 'awaiting_denage', denageTaskId: null, verifyTaskId: null });
      }
    }
  }

  if (!opts.dryRun) {
    for (let i = 0; i < toCreate.length; i += 500) {
      await prisma.snagItem.createMany({ data: toCreate.slice(i, i + 500) });
    }
    if (Object.keys(metaPatch).length) writeSnagItemMeta(metaPatch);
  }
  return summary;
}
