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
    .filter((t) => t && !FILLER.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t));
}

/** Weekday word for a cron's day-of-week field, so "the Friday digest" can match "0 16 * * 5". */
function cronDays(cron?: string): string[] {
  const dow = cron?.trim().split(/\s+/)[4];
  if (!dow || dow === "*") return [];
  const names = new Set<string>();
  for (const part of dow.split(",")) {
    const [from, to = from] = part.split("-");
    const a = Number(from);
    const b = Number(to);
    if (Number.isInteger(a) && Number.isInteger(b)) {
      for (let d = a; d <= Math.max(a, b); d++) names.add(DAYS[d % 7]);
    } else {
      const idx = DAYS.findIndex((day) => day.startsWith(part.toLowerCase()));
      if (idx >= 0) names.add(DAYS[idx]);
    }
  }
  return [...names];
}

/** Weighted token overlap; zero unless more than half the query words hit, since a cancel is destructive. */
function matchScore(job: Job, query: string[]): number {
  const name = new Set(tokens(job.name));
  const days = new Set(cronDays(job.cron));
  const prompt = new Set(tokens(job.prompt ?? ""));
  const words = new Set(query);
  let score = 0;
  let hits = 0;
  for (const t of words) {
    const weight = name.has(t) ? 3 : days.has(t) ? 2 : prompt.has(t) ? 1 : 0;
    if (weight) hits++;
    score += weight;
  }
  return hits * 2 > words.size ? score : 0;
}

export function resolveJob(
  all: Job[],
  idOrName: string
): { job: Job } | { candidates: Job[] } | { none: true } {
  const q = idOrName.trim().toLowerCase();
  const exact = all.filter((j) => j.id.toLowerCase() === q || j.name.trim().toLowerCase() === q);
  if (exact.length === 1) return { job: exact[0] };
  if (exact.length > 1) return { candidates: exact };
  const query = tokens(idOrName);
  const scored = all
    .map((job) => ({ job, score: query.length ? matchScore(job, query) : 0 }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { none: true };
  if (scored.length === 1 || scored[0].score > scored[1].score) return { job: scored[0].job };
  return { candidates: scored.filter((row) => row.score === scored[0].score).map((row) => row.job) };
}

export async function cancelJob(userId: string, idOrName: string): Promise<string> {
  const match = resolveJob(await listJobs(userId), idOrName);
  if ("none" in match) return `No job matching "${idOrName}".`;
  if ("candidates" in match) {
    const lines = match.candidates.map((j) => `- ${j.name} (${j.id})`).join("\n");
    return `More than one job matches "${idOrName}", so I cancelled nothing. Which one?\n${lines}`;
  }
  await jobs().item(match.job.id, userId).delete();
  return `Cancelled "${match.job.name}".`;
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
