import { embed } from "../services/router";
import { denyMeetings, ensureMeetingViewerAccess } from "./access";
import { formatMeetingActions, isGenericActionAsk, pickMeetingForActions, pickTranscriptForActions } from "./actions";
import { processAvailableTranscript } from "./ingest";
import { listOpenCommitments, searchMeetings, upsertCommitment, claimTranscript, findMeetingByTranscript, listTranscriptAvailability, recentMeetingsWithActions, setTranscriptAvailabilityStatus, type MeetingDateRange, meetingBoundIso } from "./store";
import { listOrgDirectory } from "../org/store";
import type { CommitmentDoc } from "./types";
import type { ActivityAttribution } from "../services/activityLog";
import { projectCommitment } from "../graph/project";
import { completeWorkByCommitment } from "../work/assign";

function fmtMeeting(m: {
  title: string;
  startAt?: string;
  createdAt?: string;
  organizerName?: string;
  summary?: string;
  decisions?: string[];
  actions?: { ownerName: string; text: string; due?: string }[];
}): string {
  const when = (m.startAt ?? m.createdAt ?? "").slice(0, 10);
  const who = m.organizerName ?? "unknown organizer";
  const decisions = (m.decisions ?? []).slice(0, 4).map((d) => `  decision: ${d}`).join("\n");
  const actions = (m.actions ?? []).slice(0, 6).map((a) => `  action: ${a.ownerName} — ${a.text}${a.due ? ` (${a.due})` : ""}`).join("\n");
  return `[${when}] ${m.title} (${who})\n${m.summary ?? ""}\n${decisions}\n${actions}`.trim();
}

function isOverdue(c: CommitmentDoc, now = Date.now()): boolean {
  if (c.status !== "open" || !c.due) return false;
  const t = Date.parse(c.due);
  return Number.isFinite(t) && t < now;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Accepts YYYY-MM-DD (a user-zone day; until covers all of it) or an ISO timestamp.
 * Returns UTC ISO bounds comparable with stored startAt; anything else is an error message.
 */
export function parseMeetingDateRange(
  since?: string,
  until?: string
): MeetingDateRange | { error: string } {
  const range: MeetingDateRange = {};
  for (const [name, raw] of [["since", since], ["until", until]] as const) {
    const value = raw?.trim();
    if (!value) continue;
    try {
      if (!ISO_DATE.test(value)) throw new Error("not ISO");
      range[name] = meetingBoundIso(name, value);
    } catch {
      return { error: `${name} must be an ISO date such as 2026-12-01.` };
    }
  }
  if (range.since && range.until && range.since > range.until) {
    return { error: "since must be on or before until." };
  }
  return range;
}

export async function recallMeetings(
  userId: string,
  query: string,
  k = 6,
  attribution: Partial<ActivityAttribution> = {},
  dates: { since?: string; until?: string } = {}
): Promise<string> {
  if (!(await ensureMeetingViewerAccess(userId))) return denyMeetings();
  const range = parseMeetingDateRange(dates.since, dates.until);
  if ("error" in range) return range.error;
  const hits = await searchMeetings(
    await embed(query, { ...attribution, trigger: "meeting_recall" }),
    k,
    range
  );
  if (!hits.length) {
    const window = range.since || range.until
      ? ` between ${dates.since?.trim() || "the start"} and ${dates.until?.trim() || "now"}`
      : "";
    return `No matching meetings in the 90-day index${window}.`;
  }
  return hits.map(fmtMeeting).join("\n---\n");
}

export async function answerMeetingActions(
  userId: string,
  query: string,
  attribution: Partial<ActivityAttribution> = {}
): Promise<string> {
  if (!(await ensureMeetingViewerAccess(userId))) return denyMeetings();
  const asked = query.trim();
  if (!asked) return "Say which meeting’s action items you want.";

  if (isGenericActionAsk(asked)) {
    const recent = await recentMeetingsWithActions(1);
    const discovered = pickTranscriptForActions(asked, await listTranscriptAvailability(40));
    const meetingAt = recent[0]?.startAt ?? recent[0]?.createdAt ?? "";
    const transcriptAt = discovered?.createdDateTime ?? "";
    const newerTranscript =
      discovered &&
      discovered.status !== "summarized" &&
      transcriptAt > meetingAt;
    if (recent[0] && !newerTranscript) return formatMeetingActions(recent[0]);
  } else {
    const hits = await searchMeetings(
      await embed(asked, { ...attribution, trigger: "meeting_actions" }),
      8
    );
    const picked = pickMeetingForActions(asked, hits);
    if (picked) return formatMeetingActions(picked);
  }

  const transcript = pickTranscriptForActions(asked, await listTranscriptAvailability(100));
  if (!transcript) return "No matching meeting transcript in the 90-day index.";
  const label = transcript.titleHint?.trim() || "that meeting";
  if (transcript.status === "summarized") {
    const meeting = await findMeetingByTranscript(transcript.transcriptId);
    if (meeting) return formatMeetingActions(meeting);
    return `${label} is summarized, but its action items are not available.`;
  }
  if (transcript.status === "processing") {
    return `${label} is being summarized. Ask again in a few minutes for the action items and due dates.`;
  }

  const claimed = await claimTranscript(transcript, userId);
  if (!claimed) {
    return `${label} is being summarized. Ask again in a few minutes for the action items and due dates.`;
  }
  try {
    const processed = await processAvailableTranscript(claimed);
    if (processed.status === "skipped_short") {
      return `${label} did not have enough speech to extract action items.`;
    }
    const meeting = await findMeetingByTranscript(claimed.transcriptId);
    if (meeting) return formatMeetingActions(meeting);
    if (processed.actions) {
      return formatMeetingActions({ title: processed.title || label, actions: processed.actions });
    }
    return `${label} was summarized, but no action items were captured.`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const blocked = /403|401|forbidden|authorization|unauthorized/i.test(message);
    await setTranscriptAvailabilityStatus(claimed, blocked ? "queued" : "failed", {
      requestedBy: userId,
      requestedAt: new Date().toISOString(),
      error: message.slice(0, 500),
      ...(blocked ? { availableAt: new Date().toISOString() } : {}),
    });
    if (blocked) {
      return `I found “${label}” and queued its summary. Ask again in a few minutes for the action items and due dates.`;
    }
    return `I found “${label}” but could not summarize it.`;
  }
}

const SELF_OWNER = /^(me|my|mine|self|myself)$/i;

/** The requester's own commitments: their Entra id, or their org person id. */
async function ownCommitmentFilter(userId: string): Promise<(c: CommitmentDoc) => boolean> {
  const id = userId.toLowerCase();
  const personId = await listOrgDirectory()
    .then((dir) => dir.people.find((p) => p.status === "active" && p.entraId?.toLowerCase() === id)?.id)
    .catch((err) => {
      console.error("[meetings] org directory read failed for own commitments:", err);
      return undefined;
    });
  return (c) =>
    c.ownerId?.toLowerCase() === id ||
    c.ownerKey === id ||
    (!!personId && (c.personId === personId || c.ownerKey === `person:${personId}`));
}

/** Anyone may list their own commitments; another owner or everyone needs viewer access. */
export async function listFollowThrough(userId: string, owner?: string): Promise<string> {
  const self = !!owner && SELF_OWNER.test(owner.trim());
  if (!self && !(await ensureMeetingViewerAccess(userId))) return denyMeetings();
  const key = owner?.toLowerCase();
  const match = self
    ? await ownCommitmentFilter(userId)
    : (c: CommitmentDoc) => !key || c.ownerKey.includes(key) || c.ownerName.toLowerCase().includes(key);
  const open = await listOpenCommitments();
  const rows = open
    .filter(match)
    .sort((a, b) => Number(isOverdue(b)) - Number(isOverdue(a)));
  if (!rows.length) return self ? "You have no open commitments." : "No open commitments.";
  return rows
    .map((c) => {
      const flag = isOverdue(c) ? "OVERDUE" : "open";
      return `${flag} | ${c.ownerName} | ${c.text}${c.due ? ` | due ${c.due}` : ""} | from ${c.sourceTitle}`;
    })
    .join("\n");
}

export async function markCommitmentDone(userId: string, idOrText: string): Promise<string> {
  if (!(await ensureMeetingViewerAccess(userId))) return denyMeetings();
  const open = await listOpenCommitments();
  const q = idOrText.toLowerCase();
  const hit = open.find((c) => c.id === idOrText || c.text.toLowerCase().includes(q));
  if (!hit) return "No matching open commitment.";
  const completed: CommitmentDoc = {
    ...hit,
    status: "done",
    updatedAt: new Date().toISOString(),
    ttl: 14 * 86400,
  };
  await upsertCommitment(completed);
  const projected = await projectCommitment(completed);
  if (projected.errors.length) {
    console.error("[graph] commitment completion projection failed:", projected.errors);
  }
  await completeWorkByCommitment(hit.id, userId).catch((err) =>
    console.error("[work] complete from commitment failed:", err)
  );
  return `Marked done: ${hit.ownerName} — ${hit.text}`;
}
