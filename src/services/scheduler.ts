/**
 * Jobs-as-data scheduler.
 * A "cron job" is a Cosmos document; the orchestrator (src/jobs/orchestrator.ts)
 * polls for due jobs. No dynamic Azure resource creation, fully auditable,
 * pausable, and listable from chat via the schedule_job / list_jobs tools.
 */
import { CronExpressionParser } from "cron-parser";
import { cosmosContainer } from "./cosmos";

function jobs() {
  return cosmosContainer("jobs");
}

const TZ = process.env.JOBS_TIMEZONE ?? "America/Chicago";

export interface Job {
  id: string;
  userId: string;
  name: string;
  prompt: string;
  cron?: string; // recurring
  runOnce?: string; // ISO, one-off
  nextRun: string; // ISO — the poller's query key
  enabled: boolean;
  conversationRef?: unknown; // where to deliver results proactively
  /** Snapshot of read-only tools approved when the job was created. */
  allowedTools?: string[];
  /** Narrow write tools approved with the schedule itself. */
  actionTools?: string[];
  lastRun?: string;
  lastStatus?: "ok" | "error";
  lastResultPreview?: string;
}

export function computeNextRun(cron?: string, runOnce?: string, from = new Date()): string {
  if (runOnce) return new Date(runOnce).toISOString();
  if (!cron) throw new Error("job needs cron or runOnce");
  const it = CronExpressionParser.parse(cron, { currentDate: from, tz: TZ });
  const next = it.next().toISOString();
  if (!next) throw new Error(`cron expression has no next occurrence: ${cron}`);
  return next;
}

export async function scheduleJob(
  userId: string,
  j: Omit<Job, "id" | "userId" | "nextRun" | "enabled">
): Promise<Job> {
  const job: Job = {
    id: `job-${Date.now()}`,
    userId,
    enabled: true,
    nextRun: computeNextRun(j.cron, j.runOnce),
    ...j,
  };
  await jobs().items.create(job);
  return job;
}

export async function listJobs(userId: string): Promise<Job[]> {
  const { resources } = await jobs().items
    .query({
      query: "SELECT * FROM c WHERE c.userId = @u ORDER BY c.nextRun",
      parameters: [{ name: "@u", value: userId }],
    })
    .fetchAll();
  return resources as Job[];
}

const FILLER = new Set([
  "the", "a", "an", "my", "our", "that", "this", "job", "jobs", "schedule", "scheduled",
  "recurring", "reminder", "every", "each", "please", "cancel", "delete", "remove", "stop",
  "for", "of", "to", "at", "on", "and", "me",
]);
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !FILLER.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t));
}

function dayIndex(value: string): number | undefined {
  const text = value.trim().toLowerCase();
  const digits = text.match(/^\d+/)?.[0];
  if (digits) return Number(digits) % 7;
  if (text.length < 3) return undefined;
  const idx = DAYS.findIndex((day) => day.startsWith(text.slice(0, 3)));
  return idx >= 0 ? idx : undefined;
}

/** Weekday words for a cron's day-of-week field (5, FRI, 1-5, MON-FRI, 1,3); empty means any day. */
function cronDays(cron?: string): string[] {
  const dow = cron?.trim().split(/\s+/)[4];
  if (!dow || dow === "*" || dow === "?") return [];
  const names = new Set<string>();
  for (const part of dow.split(",")) {
    const [range] = part.split("/");
    if (range === "*") return [];
    const [from, to = from] = range.split("-");
    const a = dayIndex(from);
    const b = dayIndex(to);
    if (a === undefined || b === undefined) return [];
    for (let d = a, steps = 0; steps < 7; d = (d + 1) % 7, steps++) {
      names.add(DAYS[d]);
      if (d === b) break;
    }
  }
  return [...names];
}

interface JobScore {
  job: Job;
  score: number;
  nameHits: number;
  hits: number;
}

function scoreJob(job: Job, words: Set<string>): JobScore {
  const name = new Set(tokens(job.name));
  const days = new Set(cronDays(job.cron));
  const prompt = new Set(tokens(job.prompt ?? ""));
  let score = 0;
  let hits = 0;
  let nameHits = 0;
  for (const t of words) {
    const weight = name.has(t) ? 3 : days.has(t) ? 2 : prompt.has(t) ? 1 : 0;
    if (weight === 3) nameHits++;
    if (weight) hits++;
    score += weight;
  }
  return { job, score, nameHits, hits };
}

/** A weekday in the description that the cron never runs on rules the job out. */
function conflictsWithDays(job: Job, askedDays: string[]): boolean {
  if (!askedDays.length) return false;
  const days = cronDays(job.cron);
  return days.length > 0 && !askedDays.some((day) => days.includes(day));
}

/**
 * Cancel is destructive, so a description auto-selects only when it hits the job's
 * name and most of its words match; prompt-only or weak matches come back as candidates.
 */
export function resolveJob(
  all: Job[],
  idOrName: string
): { job: Job } | { candidates: Job[] } | { none: true } {
  const q = idOrName.trim().toLowerCase();
  const exact = all.filter((j) => j.id.toLowerCase() === q || j.name.trim().toLowerCase() === q);
  if (exact.length === 1) return { job: exact[0] };
  if (exact.length > 1) return { candidates: exact };
  const words = new Set(tokens(idOrName));
  if (!words.size) return { none: true };
  const askedDays = [...words].filter((t) => DAYS.includes(t));
  const scored = all
    .filter((job) => !conflictsWithDays(job, askedDays))
    .map((job) => scoreJob(job, words))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { none: true };
  const confident = scored.filter((row) => row.nameHits > 0 && row.hits * 2 > words.size);
  if (!confident.length) return { candidates: scored.map((row) => row.job) };
  if (confident.length === 1 || confident[0].score > confident[1].score) return { job: confident[0].job };
  return { candidates: confident.filter((row) => row.score === confident[0].score).map((row) => row.job) };
}

export function jobSchedule(job: Job): string {
  return job.cron ?? (job.runOnce ? `once at ${job.runOnce}` : "one-off");
}

/** Model-facing reply when a description does not resolve to exactly one job. */
export function unresolvedJobMessage(
  idOrName: string,
  match: { candidates: Job[] } | { none: true }
): string {
  if ("none" in match) return `No job matching "${idOrName}".`;
  const lines = match.candidates.map((j) => `- ${j.name} (${j.id}, ${jobSchedule(j)})`).join("\n");
  if (match.candidates.length === 1) {
    return `No job matching "${idOrName}" clearly, so I cancelled nothing. Is it this one? Pass its exact id.\n${lines}`;
  }
  return `More than one job matches "${idOrName}", so I cancelled nothing. Which one? Pass its exact id.\n${lines}`;
}

export interface CancelOutcome {
  cancelled?: Job;
  message: string;
}

export async function cancelJob(userId: string, idOrName: string): Promise<CancelOutcome> {
  const match = resolveJob(await listJobs(userId), idOrName);
  if (!("job" in match)) return { message: unresolvedJobMessage(idOrName, match) };
  await jobs().item(match.job.id, userId).delete();
  return { cancelled: match.job, message: `Cancelled "${match.job.name}".` };
}

/** Exact-id cancel for an approved action; never falls back to description matching. */
export async function cancelJobById(userId: string, id: string): Promise<CancelOutcome> {
  const job = (await listJobs(userId)).find((j) => j.id === id);
  if (!job) return { message: `No job matching "${id}"; it may already be cancelled.` };
  await jobs().item(job.id, userId).delete();
  return { cancelled: job, message: `Cancelled "${job.name}".` };
}

/** Poller queries: due, enabled jobs across all users. */
export async function dueJobs(now = new Date()): Promise<Job[]> {
  const { resources } = await jobs().items
    .query({
      query: "SELECT * FROM c WHERE c.enabled = true AND c.nextRun <= @now",
      parameters: [{ name: "@now", value: now.toISOString() }],
    })
    .fetchAll();
  return resources as Job[];
}

export async function markRun(
  job: Job,
  status: "ok" | "error",
  resultPreview: string
): Promise<void> {
  const updated: Job = {
    ...job,
    lastRun: new Date().toISOString(),
    lastStatus: status,
    lastResultPreview: resultPreview.slice(0, 300),
    // one-off jobs disable themselves; recurring jobs advance
    enabled: job.runOnce ? false : job.enabled,
    nextRun: job.runOnce ? job.nextRun : computeNextRun(job.cron, undefined),
  };
  await jobs().items.upsert(updated);
}
