export function zonedParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  };
}

export function ymdInZone(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Instant of local midnight for YYYY-MM-DD in `timeZone`, as UTC Date. */
export function zonedStartOfDay(ymd: string, timeZone: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
  // Shift guess until zoned Y-M-D matches and hour is 0.
  for (let i = 0; i < 48; i++) {
    const p = zonedParts(guess, timeZone);
    const got = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    if (got === ymd && p.hour === 0 && p.minute === 0) return guess;
    const deltaMin =
      (Date.UTC(y, m - 1, d) - Date.UTC(p.year, p.month - 1, p.day)) / 60000 +
      (0 - p.hour) * 60 +
      (0 - p.minute);
    guess.setTime(guess.getTime() + deltaMin * 60_000);
  }
  return guess;
}

export function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function dayWindow(ymd: string, timeZone: string): { start: Date; end: Date } {
  const start = zonedStartOfDay(ymd, timeZone);
  const end = zonedStartOfDay(addDaysYmd(ymd, 1), timeZone);
  return { start, end };
}
