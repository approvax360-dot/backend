import { randomUUID } from 'crypto';

/** Snag sheet imports run in the background; the browser polls this for progress. */
export type SnagImportJob = {
  id: string;
  projectId: string;
  userId: string;
  dryRun: boolean;
  status: 'running' | 'done' | 'failed';
  phase: string;
  done: number;
  total: number;
  startedAt: number;
  finishedAt?: number;
  result?: unknown;
  error?: string;
};

const jobs = new Map<string, SnagImportJob>();
const KEEP_MS = 60 * 60 * 1000;

function prune() {
  const cutoff = Date.now() - KEEP_MS;
  for (const [id, job] of jobs) {
    if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
  }
}

export function startSnagImportJob(
  meta: { projectId: string; userId: string; dryRun: boolean },
  work: (update: (progress: { phase: string; done?: number; total?: number }) => void) => Promise<unknown>,
): SnagImportJob {
  prune();
  const job: SnagImportJob = {
    id: randomUUID(),
    ...meta,
    status: 'running',
    phase: 'Reading file',
    done: 0,
    total: 0,
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  const update = (progress: { phase: string; done?: number; total?: number }) => {
    job.phase = progress.phase;
    if (progress.done != null) job.done = progress.done;
    if (progress.total != null) job.total = progress.total;
  };
  const started = Date.now();
  console.log(`[snag-import] ${job.id} started (${meta.dryRun ? 'preview' : 'import'}) project ${meta.projectId}`);
  work(update)
    .then((result) => {
      job.status = 'done';
      job.result = result;
      console.log(`[snag-import] ${job.id} done in ${Math.round((Date.now() - started) / 1000)}s (${job.total} rows)`);
    })
    .catch((error: any) => {
      job.status = 'failed';
      job.error = error?.message || 'Import failed';
      console.error(`[snag-import] ${job.id} failed`, error);
    })
    .finally(() => {
      job.finishedAt = Date.now();
    });
  return job;
}

export function getSnagImportJob(id: string): SnagImportJob | undefined {
  return jobs.get(id);
}
