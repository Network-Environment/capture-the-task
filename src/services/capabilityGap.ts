/**
 * Capability gaps: outcomes a person asked for that TaskBrain cannot perform.
 * Policy refusals stay reason codes. This record keeps the ask so operators
 * can see what to build next, and the same turn answers with a fixed reply.
 */
import { logActivity, type ActivityChannel, type ActivityInputMode, type ActivityOrigin } from "./activityLog";

export const UNMET_TITLE = "Not something I can do";
export const FALLBACK_ALTERNATIVE = "tell me what you want tracked instead";

export const CALENDAR_UNAVAILABLE =
  "The requester's live Outlook calendar is unavailable on this channel.";
export const MAIL_UNAVAILABLE =
  "The requester's mailbox is unavailable on this channel.";
export const FILES_UNAVAILABLE =
  "The requester's files are unavailable on this channel.";
export const GRAPH_DISABLED = "Execution graph is disabled.";
export const GRAPH_WRITES_OFF =
  "Execution graph writes are disabled during read-only rollout.";
export const GRAPH_SIGN_IN_REQUIRED = "Microsoft 365 sign-in is required.";

// A 401 from our Graph services means the stored delegated token expired or was revoked.
// Anchored to error-shaped text: a successful mail or file result may quote these phrases.
const SIGN_IN_FAILURE = new RegExp(
  "^(?:[\\w ]+ failed: )*(?:" +
    [
      "user not signed in to Graph",
      "no token client",
      "Microsoft 365 sign-in is required",
      "Graph (?:calendar|mail|files) 401\\b",
      "graph (?:lists|create task): 401\\b",
      "(?:[\\w ]*\\berror: *)?(?:InvalidAuthenticationToken|Access token has expired)",
    ].join("|") +
    ")",
  "i"
);

export function isGraphSignInFailure(message: string): boolean {
  return message === GRAPH_SIGN_IN_REQUIRED || SIGN_IN_FAILURE.test(message);
}

const ENVELOPE_GAP =
  /^NOT_ALLOWED: \S+ is outside this job's approved tool envelope\.$/;

export interface CapabilityGapActor {
  userId: string;
  channel?: ActivityChannel;
  origin?: ActivityOrigin;
  inputMode?: ActivityInputMode;
  trigger?: string;
  traceId?: string;
  requestText?: string;
  unmetReply?: string;
  unmetNoted?: boolean;
}

export interface CapabilityGapInput {
  capability: string;
  limit: string;
  alternative?: string;
}

export const GROUP_CHAT_GAP: CapabilityGapInput = {
  capability: "save or assign work in this group chat",
  limit: "I won’t save personal tasks or assign work in a group chat.",
  alternative: "ask me the same thing in a 1:1 chat",
};

const notedTraces = new Set<string>();
const gapListeners = new Set<(detail: Record<string, unknown>) => void>();

export function resetCapabilityGapNotes(): void {
  notedTraces.clear();
}

export function subscribeCapabilityGaps(
  listener: (detail: Record<string, unknown>) => void
): () => void {
  gapListeners.add(listener);
  return () => gapListeners.delete(listener);
}

/**
 * A used-up web search is a per-message cap, not a missing product capability.
 * Recording it would title the reply "Not something I can do" and teach the
 * next message to skip the web.
 */
export function isPerMessageSearchCap(gap: CapabilityGapInput): boolean {
  const text = `${gap.capability}\n${gap.limit}\n${gap.alternative ?? ""}`;
  return /search (quota|cap)|quota for this (conversation|turn|message)|cap (for|on) this (turn|message)|searches? (already )?used/i.test(
    text
  );
}

export const SEARCH_CAP_CONTINUATION =
  "This message already used its web searches. That resets on the next message. Answer from the hits you have. Say what those hits confirm and what you could not confirm. Do not invent statute text, deadlines, or prices, and do not record this as something you cannot do.";

export function composeUnmetReply(gap: CapabilityGapInput): string {
  const capability = gap.capability.trim().replace(/^to\s+/i, "").replace(/\.+$/g, "");
  const limitRaw = gap.limit.trim();
  const limit = /[.!?]$/.test(limitRaw) ? limitRaw : `${limitRaw}.`;
  const alternative =
    gap.alternative?.trim().replace(/\.+$/g, "") || FALLBACK_ALTERNATIVE;
  return `You want to ${capability}. ${limit} What I can do is ${alternative}.`;
}

export function classifyCapabilityBoundary(
  message: string
): CapabilityGapInput | undefined {
  if (message === CALENDAR_UNAVAILABLE) {
    return {
      capability: "check your Outlook calendar",
      limit: "That needs the one-time Microsoft sign-in, which happens in Teams. After that it works in every chat.",
      alternative: "sign in once in Teams, then ask again here",
    };
  }
  if (message === MAIL_UNAVAILABLE) {
    return {
      capability: "use your Outlook mailbox",
      limit: "That needs the one-time Microsoft sign-in, which happens in Teams. After that it works in every chat.",
      alternative: "sign in once in Teams, then ask again here",
    };
  }
  if (message === FILES_UNAVAILABLE) {
    return {
      capability: "read or change your files",
      limit: "That needs the one-time Microsoft sign-in, which happens in Teams. After that it works in every chat.",
      alternative: "sign in once in Teams, then ask again here",
    };
  }
  if (isGraphSignInFailure(message)) {
    return {
      capability: "use your Microsoft 365 account",
      limit: "That needs the one-time Microsoft sign-in, which happens in Teams. After that it works in every chat.",
      alternative: "sign in once in Teams, then ask again here",
    };
  }
  if (message === GRAPH_DISABLED) {
    return {
      capability: "use the shared execution graph",
      limit: GRAPH_DISABLED,
      alternative: "capture it as personal work or put it on a board",
    };
  }
  if (message === GRAPH_WRITES_OFF) {
    return {
      capability: "change the shared execution graph",
      limit: GRAPH_WRITES_OFF,
      alternative: "capture it as personal work or put it on a board",
    };
  }
  if (ENVELOPE_GAP.test(message)) {
    return {
      capability: "run that action in this conversation",
      limit: "That action is not available in this conversation.",
      alternative: FALLBACK_ALTERNATIVE,
    };
  }
  return undefined;
}

function rememberTrace(trace: string): void {
  notedTraces.add(trace);
  if (notedTraces.size <= 200) return;
  const oldest = notedTraces.values().next().value;
  if (oldest) notedTraces.delete(oldest);
}

export async function recordCapabilityGap(
  actor: CapabilityGapActor,
  gap: CapabilityGapInput
): Promise<string> {
  const capability = gap.capability.trim();
  const limit = gap.limit.trim();
  if (!capability || !limit) {
    return "Say what they wanted and the limit, as short phrases.";
  }
  const reply = composeUnmetReply({ capability, limit, alternative: gap.alternative });
  const trace = actor.traceId?.trim();
  const already =
    (trace && notedTraces.has(trace)) || (!trace && actor.unmetNoted === true);
  if (already) {
    actor.unmetReply = actor.unmetReply ?? reply;
    return actor.unmetReply;
  }
  actor.unmetReply = reply;
  actor.unmetNoted = true;
  if (trace) rememberTrace(trace);
  const alternative = gap.alternative?.trim() || FALLBACK_ALTERNATIVE;
  const detail: Record<string, unknown> = {
    capability: capability.slice(0, 200),
    limit: limit.slice(0, 500),
    alternative: alternative.slice(0, 300),
    request: String(actor.requestText ?? "").trim().slice(0, 500),
    channel: actor.channel ?? "internal",
  };
  for (const listener of gapListeners) listener(detail);
  await logActivity({
    type: "capability_gap",
    userId: actor.userId,
    origin: actor.origin,
    channel: actor.channel,
    inputMode: actor.inputMode,
    trigger: actor.trigger,
    traceId: actor.traceId,
    detail,
  });
  return reply;
}

export async function capabilityGapOutbound(
  actor: CapabilityGapActor,
  gap: CapabilityGapInput
): Promise<{ title: string; body: string; summaryLine: string }> {
  const body = await recordCapabilityGap(actor, gap);
  return {
    title: UNMET_TITLE,
    body,
    summaryLine: body.slice(0, 500),
  };
}
