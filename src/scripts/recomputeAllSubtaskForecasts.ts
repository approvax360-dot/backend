/**
 * Recompute every subtask's forecast across the entire database.
 *
 * Walks each parent task in topological dependency order so that a successor's
 * forecast is computed AFTER its predecessors are up to date. This is the
 * one-shot fix that brings stale `forecastStartDate` / `forecastDueDate` columns
 * back in sync with reality after a deploy of the new planning logic.
 *
 * Run with: npm run recompute:subtask-forecasts
 *
 * Safe to re-run. Idempotent. Skips subtasks with scheduleMode === 'manual'.
 */
import { PrismaClient } from '@prisma/client';
import { calculateDueDateWithWorkingDays } from '../utils/workingDaysCalculator';

const prisma = new PrismaClient();

type ActivityRow = { action?: string | null; createdAt?: Date | string | null; details?: any };

const tryParseDetails = (raw: any): Record<string, any> | null => {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  let parsed: any = raw;
  for (let i = 0; i < 2; i++) {
    if (typeof parsed !== 'string') break;
    try { parsed = JSON.parse(parsed); } catch { break; }
  }
  return parsed && typeof parsed === 'object' ? parsed : null;
};

const detectActualStart = (activities: ActivityRow[] = [], status?: string | null): Date | null => {
  const isStart = (a: ActivityRow): boolean => {
    const action = String(a?.action || '').toLowerCase();
    if (action !== 'status_changed' && action !== 'started' && action !== 'start') return false;
    const details = tryParseDetails(a?.details);
    const to = typeof details?.to === 'string' ? details.to.toLowerCase() : '';
    const statusKey = typeof details?.status === 'string' ? details.status.toLowerCase() : '';
    const description = typeof details?.description === 'string' ? details.description.toLowerCase() : '';
    return to === 'in_progress' || statusKey === 'in_progress' || description.includes('in progress') ||
           action === 'started' || action === 'start';
  };
  const explicit = activities.find(isStart);
  const explicitDate = explicit?.createdAt ? new Date(explicit.createdAt as any) : null;
  if (explicitDate && !isNaN(explicitDate.getTime())) return explicitDate;
  if (status === 'in_progress' || status === 'completed') {
    const fallback = activities.find((a) => String(a?.action || '').toLowerCase() === 'status_changed');
    if (fallback?.createdAt) {
      const dt = new Date(fallback.createdAt as any);
      if (!isNaN(dt.getTime())) return dt;
    }
  }
  return null;
};

const sameUtcDate = (a?: Date | null, b?: Date | null): boolean => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.toISOString().split('T')[0] === b.toISOString().split('T')[0];
};

const toUtcMidnight = (d: Date): Date =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));

async function recomputeForParentTask(parentTaskId: string, organizationId: string | null): Promise<number> {
  const subtasks = await prisma.subtask.findMany({
    where: { parentTaskId },
    select: {
      id: true,
      status: true,
      startDate: true,
      dueDate: true,
      baselineStartDate: true,
      baselineDueDate: true,
      forecastStartDate: true,
      forecastDueDate: true,
      estimatedHours: true,
      completedAt: true,
      activities: {
        where: { action: 'status_changed' },
        select: { id: true, action: true, createdAt: true, details: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      },
      blockedBy: {
        select: {
          type: true,
          dependsOnId: true,
        },
      },
    },
  });

  // Read scheduleMode for all in one raw query.
  let scheduleModeMap = new Map<string, string>();
  try {
    const raw: any = await prisma.$runCommandRaw({
      find: 'subtasks',
      filter: { parentTaskId },
      projection: { _id: 1, scheduleMode: 1 },
    });
    for (const r of raw?.cursor?.firstBatch || []) {
      scheduleModeMap.set(r._id, r.scheduleMode || 'auto');
    }
  } catch { /* default to auto */ }

  // Topo sort.
  const idSet = new Set(subtasks.map((s) => s.id));
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  subtasks.forEach((s) => { inDegree.set(s.id, 0); adj.set(s.id, []); });
  subtasks.forEach((s) => {
    (s.blockedBy || []).forEach((d) => {
      if (!d.dependsOnId || !idSet.has(d.dependsOnId)) return;
      inDegree.set(s.id, (inDegree.get(s.id) || 0) + 1);
      adj.get(d.dependsOnId)?.push(s.id);
    });
  });
  const queue: string[] = [];
  inDegree.forEach((deg, id) => { if (deg === 0) queue.push(id); });
  const ordered: string[] = [];
  while (queue.length) {
    const id = queue.shift() as string;
    ordered.push(id);
    (adj.get(id) || []).forEach((nxt) => {
      const d = (inDegree.get(nxt) || 1) - 1;
      inDegree.set(nxt, d);
      if (d === 0) queue.push(nxt);
    });
  }
  subtasks.forEach((s) => { if (!ordered.includes(s.id)) ordered.push(s.id); });

  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const computedForecast = new Map<string, { start: Date | null; due: Date | null }>();

  let updated = 0;

  for (const id of ordered) {
    const s = byId.get(id);
    if (!s) continue;

    if (scheduleModeMap.get(id) === 'manual') {
      computedForecast.set(id, {
        start: s.forecastStartDate ? new Date(s.forecastStartDate) : null,
        due: s.forecastDueDate ? new Date(s.forecastDueDate) : null,
      });
      continue;
    }

    const baselineStart = s.baselineStartDate ? new Date(s.baselineStartDate)
      : (s.startDate ? new Date(s.startDate) : null);
    const baselineDue = s.baselineDueDate ? new Date(s.baselineDueDate)
      : (s.dueDate ? new Date(s.dueDate) : null);
    const requiredDays = Math.max(1, Math.round(((s.estimatedHours ?? 8) as number) / 8));
    const actualStart = detectActualStart(s.activities, s.status);
    const actualEnd = s.completedAt ? new Date(s.completedAt) : null;

    let forecastStart: Date | null = null;
    let forecastDue: Date | null = null;

    if (actualEnd) {
      forecastStart = actualStart ?? baselineStart;
      forecastDue = actualEnd;
    } else if (actualStart) {
      forecastStart = actualStart;
    } else {
      const anchors: Date[] = [];
      for (const link of s.blockedBy || []) {
        if (!link.dependsOnId) continue;
        const predComputed = computedForecast.get(link.dependsOnId);
        const pred = byId.get(link.dependsOnId);
        if (!pred) continue;
        const pBaselineStart = pred.baselineStartDate ? new Date(pred.baselineStartDate)
          : (pred.startDate ? new Date(pred.startDate) : null);
        const pBaselineDue = pred.baselineDueDate ? new Date(pred.baselineDueDate)
          : (pred.dueDate ? new Date(pred.dueDate) : null);
        const pForecastStart = predComputed?.start ?? pBaselineStart;
        const pForecastDue = predComputed?.due ?? pBaselineDue;
        const pActualEnd = pred.completedAt ? new Date(pred.completedAt) : null;
        const pActualStart = detectActualStart(pred.activities, pred.status);
        const pRequiredDays = Math.max(1, Math.round(((pred.estimatedHours ?? 8) as number) / 8));

        let anchor: Date | null = null;
        if (link.type === 'start_to_start') {
          anchor = pActualStart ?? pForecastStart ?? pBaselineStart ?? null;
        } else {
          // FS (also catches FF/SF as best-effort FS anchor)
          if (pActualEnd) {
            anchor = pActualEnd;
          } else if (pActualStart) {
            try {
              anchor = organizationId
                ? await calculateDueDateWithWorkingDays(pActualStart, pRequiredDays, organizationId)
                : null;
            } catch { anchor = pForecastDue ?? pBaselineDue ?? null; }
          } else {
            anchor = pForecastDue ?? pBaselineDue ?? null;
          }
        }
        if (anchor && !isNaN(anchor.getTime())) anchors.push(anchor);
      }
      if (anchors.length > 0) {
        forecastStart = anchors.reduce((latest, current) => (current > latest ? current : latest), anchors[0]);
      } else {
        forecastStart = baselineStart;
      }
    }

    if (!forecastDue && forecastStart) {
      try {
        forecastDue = organizationId
          ? await calculateDueDateWithWorkingDays(forecastStart, requiredDays, organizationId)
          : baselineDue;
      } catch { forecastDue = baselineDue; }
    }
    if (!forecastDue) forecastDue = baselineDue;

    forecastStart = forecastStart ? toUtcMidnight(forecastStart) : null;
    forecastDue = forecastDue ? toUtcMidnight(forecastDue) : null;

    const prevStart = s.forecastStartDate ? new Date(s.forecastStartDate) : null;
    const prevDue = s.forecastDueDate ? new Date(s.forecastDueDate) : null;
    if (!sameUtcDate(prevStart, forecastStart) || !sameUtcDate(prevDue, forecastDue)) {
      await prisma.subtask.update({
        where: { id },
        data: { forecastStartDate: forecastStart, forecastDueDate: forecastDue },
      });
      updated++;
    }
    computedForecast.set(id, { start: forecastStart, due: forecastDue });
  }

  return updated;
}

async function main() {
  console.log('Recomputing forecasts for all subtasks...');

  const tasks = await prisma.task.findMany({
    select: { id: true, projectId: true },
    take: 100000,
  });
  console.log(`Scanning ${tasks.length} parent tasks.`);

  // Lookup organization per task via project.
  const projectOrgMap = new Map<string, string | null>();
  const projectIds = Array.from(new Set(tasks.map((t) => t.projectId).filter((p): p is string => !!p)));
  if (projectIds.length > 0) {
    const projects = await prisma.project.findMany({
      where: { id: { in: projectIds } },
      select: { id: true, organizationId: true },
    });
    for (const p of projects) projectOrgMap.set(p.id, p.organizationId || null);
  }

  let totalUpdated = 0;
  let processed = 0;
  for (const task of tasks) {
    const orgId = task.projectId ? projectOrgMap.get(task.projectId) || null : null;
    const updated = await recomputeForParentTask(task.id, orgId);
    totalUpdated += updated;
    processed++;
    if (processed % 50 === 0) {
      console.log(`Processed ${processed}/${tasks.length} parent tasks. Updated ${totalUpdated} subtasks so far.`);
    }
  }
  console.log(`Done. Updated ${totalUpdated} subtask forecasts across ${tasks.length} parent tasks.`);
}

main()
  .catch((err) => { console.error('Recompute failed:', err); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); });
