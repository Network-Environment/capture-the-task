/** The user's timezone and wall-clock helpers. Intl only, so DST is handled by the platform tz database. */
export const USER_TZ = process.env.JOBS_TIMEZONE ?? "America/Chicago";

/** The user's local date and weekday, so "Friday" and "this week" resolve against Central time. */
export function todayPromptLine(now: Date = new Date()): string {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: USER_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: USER_TZ, weekday: "long" }).format(now);
  return `Today is ${weekday}, ${date} (${USER_TZ}).`;
}

const WALL_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?$/;
const EXPLICIT_OFFSET = /[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;

const offsetFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: USER_TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
});

/** Zone offset from UTC in ms at an instant (negative west of Greenwich). */
function zoneOffsetMs(instant: number): number {
  const p: Record<string, number> = {};
  for (const part of offsetFormat.formatToParts(new Date(instant))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * A date-only ("2026-12-08") or offset-less datetime ("2026-12-08T09:00") is wall-clock time in
 * the user zone; anything with Z or an offset is parsed as-is. A wall time skipped by spring-forward
 * resolves to the instant after the gap; a repeated one resolves to the first occurrence.
 */
export function zonedWallTimeToUtc(dateOrDateTime: string): Date {
  const text = dateOrDateTime.trim();
  if (EXPLICIT_OFFSET.test(text)) {
    const parsed = new Date(text);
    if (Number.isFinite(parsed.valueOf())) return parsed;
    throw new Error(`Invalid date: ${dateOrDateTime}`);
  }
  const m = WALL_TIME.exec(text);
  if (!m) throw new Error(`Invalid date: ${dateOrDateTime}`);
  const [year, month, day, hour = 0, minute = 0, second = 0] = m.slice(1, 7).map((v) => Number(v ?? 0));
  const millis = Number((m[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(wall);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new Error(`Invalid date: ${dateOrDateTime}`);
  }
  // The offsets a day either side bracket any transition; keep candidates that round-trip to the wall time.
  const before = wall - zoneOffsetMs(wall - 86_400_000);
  const after = wall - zoneOffsetMs(wall + 86_400_000);
  const valid = [before, after].filter((candidate) => candidate + zoneOffsetMs(candidate) === wall);
  if (valid.length) return new Date(Math.min(...valid));
  return new Date(Math.max(before, after));
}

/** The whole local day: start at 00:00 and end at the last millisecond (inclusive). Days may be 23 or 25 hours. */
export function userDayBounds(date: string): { start: Date; end: Date } {
  const day = /^\d{4}-\d{2}-\d{2}$/.exec(date.trim())?.[0];
  if (!day) throw new Error(`Invalid date: ${date}`);
  const start = zonedWallTimeToUtc(day);
  const next = new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10) + 1));
  const nextDay = next.toISOString().slice(0, 10);
  return { start, end: new Date(zonedWallTimeToUtc(nextDay).valueOf() - 1) };
}

export function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}
