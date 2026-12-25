/**
 * In-memory ring buffer of everything written through console.* so recent server
 * logs can be read over HTTP (/api/ops/logs) without shell access.
 * Lines are redacted before they are stored; the buffer is lost on restart
 * (use `source=pm2` on the endpoint to read the pm2 log files instead).
 */
import fs from 'fs';
import { format } from 'util';

export type LogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';
export type LogLine = { t: string; level: LogLevel; msg: string };

const MAX_LINES = Number(process.env.LOG_BUFFER_LINES) || 5000;
const MAX_LINE_CHARS = 4000;

const lines: LogLine[] = [];

const REDACTIONS: Array<[RegExp, string]> = [
  [/(mongodb(?:\+srv)?:\/\/)[^@\s/]+@/gi, '$1***@'],
  [/(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, '$1***@'],
  [/(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '***jwt***'],
  [/("?(?:password|passwd|secret|token|apikey|api_key|authorization|x-loadtest-key|x-ops-key)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1***'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

function push(level: LogLevel, args: unknown[]): void {
  try {
    let msg = redact(format(...args));
    if (msg.length > MAX_LINE_CHARS) msg = `${msg.slice(0, MAX_LINE_CHARS)}…(${msg.length} chars)`;
    lines.push({ t: new Date().toISOString(), level, msg });
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  } catch {
    // Logging must never throw.
  }
}

let installed = false;

export function installLogBuffer(): void {
  if (installed) return;
  installed = true;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as LogLevel[]) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      push(level, args);
      original(...args);
    };
  }
  process.on('uncaughtExceptionMonitor', (err) => push('error', ['[uncaughtException]', err]));
}

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, log: 1, info: 1, warn: 2, error: 3 };

export function readBufferedLogs(opts: {
  limit: number;
  minLevel?: LogLevel;
  query?: string;
  since?: Date;
}): LogLine[] {
  const minRank = opts.minLevel ? LEVEL_RANK[opts.minLevel] : 0;
  const q = opts.query?.toLowerCase();
  const sinceIso = opts.since?.toISOString();
  const out: LogLine[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < opts.limit; i--) {
    const line = lines[i];
    if (sinceIso && line.t < sinceIso) break;
    if (LEVEL_RANK[line.level] < minRank) continue;
    if (q && !line.msg.toLowerCase().includes(q)) continue;
    out.push(line);
  }
  return out.reverse();
}

/** Last `limit` lines of a log file, reading at most the final 2 MB. */
export function tailFile(filePath: string | undefined, limit: number, query?: string): string[] {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const size = fs.statSync(filePath).size;
  const bytes = Math.min(size, 2 * 1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    fs.readSync(fd, buf, 0, bytes, size - bytes);
    const q = query?.toLowerCase();
    let rows = buf.toString('utf8').split('\n').filter(Boolean);
    if (bytes < size) rows = rows.slice(1);
    if (q) rows = rows.filter((r) => r.toLowerCase().includes(q));
    return rows.slice(-limit).map(redact);
  } finally {
    fs.closeSync(fd);
  }
}

export function bufferStats(): { buffered: number; capacity: number; oldest?: string } {
  return { buffered: lines.length, capacity: MAX_LINES, oldest: lines[0]?.t };
}

// Installed on import so lines logged while other modules load are captured too.
installLogBuffer();
