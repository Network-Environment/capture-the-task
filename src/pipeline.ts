/**
 * The channel-agnostic capture pipeline.
 *
 * Every channel adapter (Teams, iMessage via Photon, future ones) normalizes
 * its inbound message into a CaptureInput, calls processCapture, and renders
 * the returned Outbound in whatever the channel supports (Adaptive Card,
 * plain text, markdown). Nothing in here knows about Bot Framework or Photon.
 *
 * Order of operations is fixed and every path ends in either a saved artifact
 * or an explicit message to the user (invariant #9):
 *
 *   1. resolve text (voice → transcript)
 *   2. deterministic commands: approval, undo, cancel, quality gate
 *   3. one structured intent interpretation
 *   4. execute each intent: capture, reply, or agent run
 */
import { randomUUID } from "node:crypto";
import { transcribeBuffer } from "./services/transcription";
import {
  respondConversationally,
  runAgent,
  interpretIntent,
  EMPTY_REPLY_FALLBACK,
} from "./services/agent";
import { saveNote, deleteNote, appendToNote } from "./services/brain";
import { retainFromCapture } from "./memory/retain";
import { getOpenQuestion, setPendingClarification, openQuestionExpired, isUndoCommand, getLastCapture, setLastCapture, getOpenIdea, setOpenIdea, getConversationContext, sessionScopeId, hadEarlierThread, messageDependsOnEarlierChat, withExpiredChatNote, type PromptHistory, type SessionTurn } from "./services/session";
import {
  continueWithoutAnotherQuestion,
  ideaTitleFrom,
  isIdeaSeed,
  oneQuestion,
  shouldAppendToOpenIdea,
  wantsResearch,
} from "./services/ideaCapture";
import { recordConversationTurn } from "./services/sessionFold";
import { logActivity } from "./services/activityLog";
import { handleApprovalCommand } from "./services/approvals";
import { profileForIntent } from "./services/profiles";
import { Channel } from "./channels/types";
import {
  evaluateOperation,
  interpretationInput,
  planNeedsClarification,
  type ChannelPolicy,
  type InterpretedIntent,
  type IntentPlan,
} from "./services/intent";
import { channelPolicy } from "./channels/types";
import { executeApprovedAction, interactiveReadToolEnvelope, type ToolContext } from "./tools/registry";
import {
  GROUP_CHAT_GAP,
  UNMET_TITLE,
  capabilityGapOutbound,
} from "./services/capabilityGap";
import { claimInboundEvent, finishInboundEvent } from "./services/inboundReceipts";
import { assessInboundQuality, restrainShortReply } from "./services/inboundQuality";
import { userHasPendingCheckIn } from "./org/checkins";
import { abortError } from "./runtime/errors";
import {
  findMutation,
  guardedMutation,
  intentId,
  isUnknownMutation,
  mutationKey,
  rememberIntent,
  type MutationLedger,
} from "./services/runFence";

export interface CaptureInput {
  userId: string; // canonical user id (Entra object id) — channels must resolve to this
  channel: Channel;
  text?: string;
  audio?: Buffer; // raw bytes of a voice memo, if any
  /** Stable source event id used for durable idempotency by channel adapters. */
  eventId?: string;
  /** Channel conversation/thread scope for follow-up state. */
  conversationId?: string;
  /** Explicit adapter capabilities. Legacy allowActions is accepted during migration. */
  policy?: ChannelPolicy;
  allowActions?: boolean;
  /**
   * Files a task in the requester's Microsoft To Do. Present on every channel
   * once that person has signed in. Absent until then; the task still lands
   * in the brain.
   */
  createTask?: (title: string, detail?: string, due?: string) => Promise<void>;
  /** Delegated requester token for read-only Microsoft Graph tools. */
  getGraphToken?: () => Promise<string>;
  /** Opaque per-channel reference stored on scheduled jobs for delivery. */
  conversationRef?: unknown;
  /** Correlates interpretation, model, policy, and tool events for one request. */
  traceId?: string;
  /** Worker run generation. Distinct from eventId so retries are not treated as duplicates. */
  runId?: string;
  signal?: AbortSignal;
  /** Present for queued requests and outcome steps. Direct calls leave it unset. */
  ledger?: MutationLedger;
  /** Optional one-line progress note while tools are running. */
  onProgress?: (text: string) => Promise<void> | void;
  /** Set once this conversation has already asked the user something. */
  questionAlreadyAsked?: boolean;
}

export interface Outbound {
  title: string;
  body: string; // markdown-ish; channels may strip formatting
  tags: string[];
  /** Short line kept in the follow-up session window. */
  summaryLine: string;
  /** Note ids filed by this turn, kept on the session for follow-ups. */
  references?: string[];
}

/** A blank body must not be delivered. SMS would show the title alone. */
export function ensureDeliverable(out: Outbound): Outbound {
  if (out.body?.trim()) return out;
  return {
    ...out,
    title: out.title?.trim() || "TaskBrain",
    body: EMPTY_REPLY_FALLBACK,
    summaryLine: EMPTY_REPLY_FALLBACK.slice(0, 200),
  };
}

export async function processCapture(input: CaptureInput): Promise<Outbound> {
  if (!input.eventId) return ensureDeliverable(await processCaptureCore(input));
  if (!(await claimInboundEvent(input.channel, input.eventId, input.userId))) {
    return {
      title: "Already received",
      body: "I already processed that message, so I didn't do it twice.",
      tags: [],
      summaryLine: "Duplicate message ignored",
    };
  }
  try {
    const out = ensureDeliverable(await processCaptureCore(input));
    await finishInboundEvent(input.channel, input.eventId, "completed");
    return out;
  } catch (err) {
    await finishInboundEvent(input.channel, input.eventId, "failed");
    throw err;
  }
}

async function processCaptureCore(input: CaptureInput): Promise<Outbound> {
  const { userId, channel } = input;
  input.traceId ??= input.runId ?? randomUUID();
  if (input.signal?.aborted) throw new Error("request aborted before processing");

  // 1. Resolve input text (voice → transcript) before interpreting approvals.
  let text = (input.text ?? "").trim();
  let source: "text" | "voice" = "text";
  if (input.audio) {
    text = await transcribeBuffer(input.audio);
    source = "voice";
    if (!text) {
      return {
        title: "Couldn't hear that",
        body: "Couldn't make out that recording — mind trying again?",
        tags: [],
        summaryLine: "transcription empty",
      };
    }
  }
  if (!text) {
    return {
      title: "Hi",
      body: "Send me a thought — text or a voice clip — and I'll file it.",
      tags: [],
      summaryLine: "empty input",
    };
  }

  const currentPolicy =
    input.policy ??
    channelPolicy(input.channel, { allowActions: input.allowActions ?? false });
  const captureScopeId = sessionScopeId(input.conversationId, currentPolicy.scope);
  const approval = await handleApprovalCommand(
    userId,
    text,
    currentPolicy,
    (action, auth) =>
      executeApprovedAction(action, auth, {
        getGraphToken: input.getGraphToken,
        conversationRef: input.conversationRef,
        conversationId: input.conversationId,
        channel: input.channel,
        ledger: input.ledger,
      })
  );
  if (approval) {
    return { title: "Approval", body: approval, tags: [], summaryLine: approval.slice(0, 120) };
  }

  if (isUndoCommand(text)) {
    const capture = await getLastCapture(userId, captureScopeId);
    if (!capture) {
      return {
        title: "Nothing to undo",
        body: "I don’t have a recent capture in this chat to undo. Say it again if you want it filed.",
        tags: [],
        summaryLine: "Undo with no last capture",
      };
    }
    const removed = await deleteNote(userId, capture.id, capture.path);
    await setLastCapture(userId, captureScopeId, undefined);
    const open = await getOpenIdea(userId, captureScopeId);
    if (open?.id === capture.id) await setOpenIdea(userId, captureScopeId, undefined);
    const body = removed
      ? `Removed **${capture.title}** from your brain. Microsoft To Do items are not reversed from chat.`
      : `I couldn’t find **${capture.title}** in the brain anymore, so there was nothing left to delete.`;
    void logActivity({
      type: "capture",
      userId,
      origin: "user_message",
      channel,
      inputMode: source,
      trigger: "undo_capture",
      detail: { noteId: capture.id, removed },
    });
    return { title: "Undone", body, tags: [], summaryLine: `Undid capture: ${capture.title}` };
  }

  const attribution = {
    origin: "user_message" as const,
    channel,
    inputMode: source,
    traceId: input.traceId,
  };
  // 2. Private thread, or this group chat only. Never the full channel history.
  const scope = currentPolicy.scope === "group" ? "group" : "private";
  const context = await getConversationContext(userId, input.conversationId, scope);
  const recent = context.turns;
  const history: PromptHistory = {
    summary: context.summary,
    channel,
    references: context.references,
  };
  const contextEmpty = recent.length === 0 && !context.summary?.trim();
  const dependsOnEarlier = messageDependsOnEarlierChat(text);
  const earlierChat = {
    contextEmpty,
    dependsOnEarlier,
    hadEarlierThread: contextEmpty && dependsOnEarlier ? await hadEarlierThread(userId) : false,
  };
  let ideaLine = "";
  let ideaRef: string | undefined;
  const withIdea = (out: Outbound): Outbound => {
    const body = out.body?.trim() ? out.body : EMPTY_REPLY_FALLBACK;
    if (!ideaLine) {
      return body === out.body
        ? out
        : { ...out, body, summaryLine: body.slice(0, 200) };
    }
    const references = [...new Set([...(out.references ?? []), ...(ideaRef ? [ideaRef] : [])])];
    const combined = `${ideaLine}\n\n${body}`.trim();
    return {
      ...out,
      body: combined,
      summaryLine: out.summaryLine?.trim() ? out.summaryLine : combined.slice(0, 200),
      references: references.length ? references : undefined,
    };
  };
  const remember = (
    role: "user" | "assistant",
    line: string,
    detail: {
      intent?: string;
      outcome?: string;
      references?: string[];
      body?: string;
    } = {}
  ) =>
    recordConversationTurn({
      userId,
      role,
      text: line,
      conversationId: input.conversationId,
      scope,
      channel,
      ...detail,
    });
  let pending = await getOpenQuestion(userId, input.conversationId);
  if (pending && /^(never mind|nevermind|cancel|forget (it|that))[\s.!]*$/i.test(text)) {
    await setPendingClarification(userId, input.conversationId, undefined);
    return {
      title: "Cancelled",
      body: "Got it — I dropped that unresolved request.",
      tags: [],
      summaryLine: "Cancelled pending clarification",
    };
  }
  if (pending && openQuestionExpired(pending)) {
    await setPendingClarification(userId, input.conversationId, undefined);
    pending = undefined;
  }

  // A pending team check-in only changes the gate's view of a short reply
  // ("done", "blocked"), so only look it up when that could matter.
  const checkInOpen =
    !pending && text.length <= 60
      ? await userHasPendingCheckIn(userId).catch(() => false)
      : false;
  const quality = assessInboundQuality(
    text,
    recent,
    Boolean(pending) || checkInOpen,
    Boolean(context.summary?.trim())
  );
  if (quality.disposition !== "proceed") {
    const response = withExpiredChatNote(
      quality.response ??
        "I’m not sure what outcome you want. What would you like me to do with that?",
      { ...earlierChat, contextEmpty: earlierChat.contextEmpty && quality.disposition === "clarify" }
    );
    await remember("user", text, { intent: `quality_${quality.disposition}` });
    await remember("assistant", response, {
      intent: `quality_${quality.disposition}`,
      outcome:
        quality.disposition === "clarify"
          ? "waiting_for_clarification"
          : quality.disposition,
      body: response,
    });
    if (quality.disposition === "clarify") {
      const reason =
        quality.reason === "low_signal"
          ? "nonsense"
          : quality.reason === "repeated_unresolved"
            ? "repeated"
            : "insufficient_context";
      const clarificationPlan: IntentPlan = {
        disposition: "clarify",
        reason,
        confidence: 1,
        assumptions: [],
        clarification: response,
        intents: [
          {
            kind: "clarify",
            standalone: text,
            confidence: 1,
            explicit: false,
            question: response,
          },
        ],
      };
      await setPendingClarification(userId, input.conversationId, {
        plan: clarificationPlan,
        originalText: text,
        question: response,
        createdAt: new Date().toISOString(),
      });
    }
    void logActivity({
      type: "inbound_quality",
      userId,
      ...attribution,
      trigger: "inbound_quality_gate",
      detail: {
        disposition: quality.disposition,
        reason: quality.reason,
      },
    });
    const title =
      quality.disposition === "help"
        ? "TaskBrain"
        : quality.disposition === "refuse"
          ? "I can’t do that"
          : "Need one detail";
    return { title, body: response, tags: [], summaryLine: response.slice(0, 200) };
  }

  void logActivity({
    type: "capture",
    userId,
    ...attribution,
    detail: { source, channel, chars: text.length },
  });

  // 3. Interpret. One structured decision before anything is saved or changed.
  let plan = restrainShortReply(
    text,
    await interpretIntent(interpretationInput(text, pending), recent, attribution, history),
    Boolean(pending)
  );
  void logActivity({
    type: "intent",
    userId,
    ...attribution,
    trigger: "intent_interpretation",
    detail: {
      disposition: plan.disposition,
      reason: plan.reason,
      confidenceBand: plan.confidence >= 0.9 ? "high" : plan.confidence >= 0.72 ? "medium" : "low",
      kinds: plan.intents.map((i) => i.kind),
      explicit: plan.intents.map((i) => i.explicit),
      ambiguous: planNeedsClarification(plan),
      assumptions: plan.assumptions.length,
    },
  });
  if (plan.disposition === "help" || plan.disposition === "refuse") {
    void logActivity({
      type: "inbound_quality",
      userId,
      ...attribution,
      trigger: "quality_intent_disagreement",
      detail: {
        quality: "proceed",
        intent: plan.disposition,
        reason: plan.reason,
      },
    });
  }

  const askedAlready =
    Boolean(pending) ||
    recent.some(
      (turn) =>
        turn.role === "assistant" &&
        (turn.outcome === "waiting_for_clarification" || turn.intent === "clarify")
    );
  if (askedAlready && plan.disposition === "clarify") {
    const continued = continueWithoutAnotherQuestion(
      pending?.originalText ?? text,
      pending?.question,
      text
    );
    plan = {
      disposition: "proceed",
      reason: "understood",
      confidence: 0.9,
      assumptions: ["A question was already asked, so this turn continues without another one."],
      continuesPending: true,
      intents: [
        {
          kind: continued.kind,
          standalone: continued.standalone,
          confidence: 0.9,
          explicit: true,
        },
      ],
    };
  }
  if (plan.disposition === "proceed") {
    plan = {
      ...plan,
      intents: plan.intents.map((intent) =>
        intent.kind === "respond" && wantsResearch(`${text}\n${intent.standalone}`)
          ? { ...intent, kind: "read" as const }
          : intent
      ),
    };
  }
  input.questionAlreadyAsked = askedAlready;
  await remember("user", text, {
    intent: plan.intents.map((i) => i.kind).join(","),
  });
  if (plan.disposition === "help" || plan.disposition === "refuse") {
    if (pending && !plan.continuesPending) {
      await setPendingClarification(userId, input.conversationId, undefined);
    }
    const response = withExpiredChatNote(
      plan.response ??
        (plan.disposition === "refuse"
          ? "I can’t help with that request, but I can help with a safe alternative."
          : "I can help capture tasks and ideas, recall notes, or work with enabled systems."),
      earlierChat
    );
    await remember("assistant", response, {
      intent: plan.disposition,
      outcome: plan.disposition,
      body: response,
    });
    void logActivity({
      type: "inbound_quality",
      userId,
      ...attribution,
      trigger: "intent_disposition",
      detail: { disposition: plan.disposition, reason: plan.reason },
    });
    return {
      title: plan.disposition === "refuse" ? "I can’t do that" : "TaskBrain",
      body: response,
      tags: [],
      summaryLine: response.slice(0, 200),
    };
  }
  if (plan.disposition === "proceed" || plan.disposition === "clarify") {
    try {
      const kept = await retainConversationIdea(
        input,
        text,
        source,
        plan,
        askedAlready
      );
      if (kept) {
        ideaLine = kept.line;
        ideaRef = kept.id;
      }
    } catch (err) {
      console.error("[idea] capture failed:", err);
    }
  }
  if (planNeedsClarification(plan)) {
    const question = withExpiredChatNote(
      oneQuestion(
        plan.clarification ??
          plan.intents.find((i) => i.question)?.question ??
          plan.intents.find((i) => i.ambiguity)?.ambiguity ??
          "What would you like me to do with that?"
      ),
      earlierChat
    );
    await setPendingClarification(userId, input.conversationId, {
      plan,
      originalText:
        pending && plan.continuesPending ? pending.originalText : text,
      question,
      createdAt: new Date().toISOString(),
    });
    const out = withIdea({
      title: "Need one detail",
      body: question,
      tags: [],
      summaryLine: question.slice(0, 200),
    });
    await remember("assistant", out.summaryLine, {
      intent: "clarify",
      outcome: "waiting_for_clarification",
      body: out.body,
    });
    void logActivity({
      type: "clarification",
      userId,
      ...attribution,
      trigger: "intent_ambiguity",
      detail: {
        reason: plan.intents.find((i) => i.ambiguity)?.ambiguity ?? "low_confidence",
      },
    });
    return out;
  }
  if (pending) await setPendingClarification(userId, input.conversationId, undefined);
  // 4. Execute.
  const out = withIdea(await executePlan(input, plan, recent, source, history));
  await remember("assistant", out.summaryLine, {
    intent: plan.intents.map((i) => i.kind).join(","),
    outcome: out.summaryLine,
    body: out.body,
    references: out.references,
  });
  return out;
}

async function executePlan(
  input: CaptureInput,
  plan: IntentPlan,
  recent: SessionTurn[],
  source: "text" | "voice",
  history: PromptHistory
): Promise<Outbound> {
  const outputs: Outbound[] = [];
  for (let index = 0; index < plan.intents.length; index++) {
    const intent = plan.intents[index];
    const id = intentId(index, intent);
    const stored = input.ledger?.checkpoint.intentResults?.[id];
    if (input.ledger?.checkpoint.completedIntents.includes(id) && stored) {
      outputs.push({
        title: stored.title,
        body: stored.body,
        tags: stored.tags,
        summaryLine: stored.summaryLine,
        references: stored.references,
      });
      continue;
    }
    if (input.signal?.aborted) throw abortError();
    const out = await executeIntent(input, intent, recent, source, history, id);
    if (input.ledger) {
      const next = rememberIntent(input.ledger.checkpoint, id, {
        title: out.title,
        body: out.body.slice(0, 2000),
        summaryLine: out.summaryLine,
        tags: out.tags,
        references: out.references,
      });
      input.ledger.checkpoint = next;
      await input.ledger.persist(next);
    }
    outputs.push(out);
  }
  if (outputs.length === 1) return outputs[0];
  return {
    title: "Done",
    body: outputs.map((o) => `**${o.title}**\n${o.body}`).join("\n\n"),
    tags: [...new Set(outputs.flatMap((o) => o.tags))],
    summaryLine: outputs.map((o) => o.summaryLine).join("; ").slice(0, 500),
    references: [...new Set(outputs.flatMap((o) => o.references ?? []))],
  };
}

function agentOutbound(ctx: ToolContext, result: string, doneTitle: string): Outbound {
  const parked = ctx.pendingApprovalMessages?.at(-1);
  const body = parked && !ctx.mutationReceipts?.length ? parked : result;
  const approvalIds = body.match(/\bpa-[a-z0-9]+\b/gi) ?? [];
  const invalidApproval = approvalIds.find(
    (id) => !(ctx.pendingApprovals ?? []).some((valid) => valid.toLowerCase() === id.toLowerCase())
  );
  if (invalidApproval) {
    const message =
      "I couldn't prepare a valid approval for that change, so nothing was changed. Please ask me to prepare it again.";
    return { title: "Not changed", body: message, tags: [], summaryLine: message };
  }
  const references = [...new Set(body.match(/\b(?:brd|itm|pa)-[a-z0-9-]+\b/gi) ?? [])];
  if (ctx.unmetReply) {
    return {
      title: UNMET_TITLE,
      body: ctx.unmetReply,
      tags: [],
      summaryLine: ctx.unmetReply.slice(0, 200),
      references,
    };
  }
  if (ctx.askedQuestion) {
    return {
      title: "Need one detail",
      body: ctx.askedQuestion,
      tags: [],
      summaryLine: ctx.askedQuestion.slice(0, 200),
      references,
    };
  }
  const title =
    ctx.mutationReceipts?.length
      ? doneTitle
      : ctx.pendingApprovals?.length
        ? "Approval needed"
        : doneTitle === "Done"
          ? "TaskBrain"
          : doneTitle;
  return {
    title,
    body,
    tags: [],
    summaryLine: body.slice(0, 500),
    references,
  };
}

async function executeIntent(
  input: CaptureInput,
  intent: InterpretedIntent,
  recent: SessionTurn[],
  source: "text" | "voice",
  history: PromptHistory,
  intentKey?: string
): Promise<Outbound> {
  const policy =
    input.policy ??
    channelPolicy(input.channel, { allowActions: input.allowActions ?? false });
  const auth = { explicit: intent.explicit, confidence: intent.confidence, channel: policy };
  if (intent.kind === "respond") {
    return execute(input, intent.standalone, source, { kind: "conversation" }, recent, history);
  }
  const profile = profileForIntent(intent, {
    userId: input.userId,
    origin: "user_message",
    channel: input.channel,
    inputMode: source,
    traceId: input.traceId,
  });
  if (intent.kind === "read") {
    const ctx: ToolContext = {
        userId: input.userId,
        conversationId: input.conversationId,
        requestText: intent.standalone,
        conversationRef: input.conversationRef,
        origin: "user_message",
        channel: input.channel,
        inputMode: source,
        authorization: auth,
        allowedTools: await interactiveReadToolEnvelope(),
        getGraphToken: input.getGraphToken,
        traceId: input.traceId,
        ledger: input.ledger,
        intentId: intentKey,
        signal: input.signal,
        onProgress: input.onProgress,
        questionAlreadyAsked: input.questionAlreadyAsked,
    };
    const result = await runAgent(ctx, intent.standalone, profile, recent, history);
    return agentOutbound(ctx, result, "TaskBrain");
  }
  if (intent.kind === "capture") {
    const decision = evaluateOperation(
      { name: `capture_${intent.captureKind}`, effect: "personal_write", reversible: true, description: "Save personal capture" },
      auth
    );
    void logActivity({
      type: "policy",
      userId: input.userId,
      origin: "user_message",
      channel: input.channel,
      inputMode: source,
      trigger: "capture_policy",
      detail: {
        effect: "personal_write",
        decision: decision.decision,
        confidenceBand: intent.confidence >= 0.9 ? "high" : intent.confidence >= 0.72 ? "medium" : "low",
      },
    });
    if (decision.decision !== "execute") {
      return {
        title: "Need clarification",
        body: decision.reason,
        tags: [],
        summaryLine: decision.reason,
      };
    }
    const common = {
      title: intent.title || intent.standalone.slice(0, 80),
      detail: intent.detail ?? intent.standalone,
      tags: intent.tags ?? [],
    };
    if (intent.captureKind === "task") {
      return execute(
        input,
        intent.standalone,
        source,
        { kind: "task", ...common, due: intent.due },
        recent,
        history
      );
    }
    return execute(input, intent.standalone, source, {
      kind: intent.captureKind ?? "reference",
      ...common,
      links: intent.links ?? [],
    }, recent, history);
  }
  if (intent.kind === "act") {
    if (!policy.allowPersonalWrites && !policy.allowSharedWrites) {
      const unmet = await capabilityGapOutbound(
        {
          userId: input.userId,
          channel: input.channel,
          origin: "user_message",
          inputMode: source,
          traceId: input.traceId,
          requestText: intent.standalone,
        },
        GROUP_CHAT_GAP
      );
      return { title: unmet.title, body: unmet.body, tags: [], summaryLine: unmet.summaryLine };
    }
    const ctx: ToolContext = {
        userId: input.userId,
        conversationId: input.conversationId,
        requestText: intent.standalone,
        conversationRef: input.conversationRef,
        origin: "user_message",
        channel: input.channel,
        inputMode: source,
        authorization: auth,
        getGraphToken: input.getGraphToken,
        traceId: input.traceId,
        ledger: input.ledger,
        intentId: intentKey,
        signal: input.signal,
        onProgress: input.onProgress,
        questionAlreadyAsked: input.questionAlreadyAsked,
    };
    const result = await runAgent(ctx, intent.standalone, profile, recent, history);
    return agentOutbound(ctx, result, "Done");
  }
  return {
    title: "Need one detail",
    body: intent.question ?? intent.ambiguity ?? "What would you like me to do?",
    tags: [],
    summaryLine: "Waiting for clarification",
  };
}

async function retainConversationIdea(
  input: CaptureInput,
  text: string,
  source: "text" | "voice",
  plan: IntentPlan,
  answeringQuestion: boolean
): Promise<{ line: string; id?: string } | undefined> {
  const policy =
    input.policy ?? channelPolicy(input.channel, { allowActions: input.allowActions ?? false });
  if (policy.scope === "group") return undefined;
  if (plan.intents.some((intent) => intent.kind === "capture")) return undefined;
  const scopeId = sessionScopeId(input.conversationId, policy.scope);
  const open = await getOpenIdea(input.userId, scopeId);
  const attribution = {
    origin: "user_message" as const,
    channel: input.channel,
    inputMode: source,
    traceId: input.traceId,
  };
  if (open && shouldAppendToOpenIdea(text, open, answeringQuestion)) {
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const ok = await appendToNote(
      input.userId,
      open.id,
      open.path,
      `Update ${stamp}: ${text.trim()}`,
      attribution
    );
    if (ok) {
      await setOpenIdea(input.userId, scopeId, { ...open, updatedAt: new Date().toISOString() });
      return { line: `I added that to **${open.title}**.`, id: open.id };
    }
  }
  if (!isIdeaSeed(text)) return undefined;
  const title = ideaTitleFrom(text);
  const saved = await fileCapturedNote(
    input,
    input.userId,
    { kind: "idea", title, body: text.trim(), tags: ["idea"], source },
    attribution
  );
  return { line: `I filed this as an idea: **${title}**.`, id: saved.id };
}

async function fileCapturedNote(
  input: CaptureInput,
  userId: string,
  note: {
    kind: "task" | "idea" | "reference";
    title: string;
    body: string;
    tags: string[];
    links?: string[];
    source: "text" | "voice";
  },
  attribution: { origin: "user_message"; channel: Channel; inputMode: "text" | "voice" }
): Promise<{ id: string; path: string }> {
  const args = { kind: note.kind, title: note.title, body: note.body };
  const key = input.ledger ? mutationKey(input.ledger.checkpoint.runId, "save_note", args) : "";
  const prior = key ? findMutation(input.ledger?.checkpoint, key) : undefined;
  const recorded = await guardedMutation(
    input.ledger,
    "save_note",
    args,
    "personal_write",
    async () => {
      const saved = await saveNote(userId, note, attribution);
      return JSON.stringify({ id: saved.id, path: saved.path });
    }
  );
  const saved = JSON.parse(recorded) as { id: string; path: string };
  if (prior?.status !== "completed") {
    void retainFromCapture(userId, `${note.title}\n${note.body}`, saved.id, attribution);
    const scopeId = sessionScopeId(input.conversationId, input.policy?.scope ?? "private");
    await setLastCapture(userId, scopeId, {
      id: saved.id,
      path: saved.path,
      title: note.title,
      createdAt: new Date().toISOString(),
    });
    if (note.kind === "idea") {
      await setOpenIdea(userId, scopeId, {
        id: saved.id,
        path: saved.path,
        title: note.title,
        updatedAt: new Date().toISOString(),
      });
    }
  }
  return saved;
}

/** What a non-agent intent resolves to: a filed capture or a plain reply. */
type DirectAction =
  | { kind: "task"; title: string; detail: string; due?: string; tags: string[] }
  | { kind: "idea" | "reference"; title: string; detail: string; tags: string[]; links: string[] }
  | { kind: "conversation" };

async function execute(
  input: CaptureInput,
  text: string,
  source: "text" | "voice",
  r: DirectAction,
  recent: SessionTurn[],
  history: PromptHistory = {}
): Promise<Outbound> {
  const { userId } = input;
  const attribution = {
    origin: "user_message" as const,
    channel: input.channel,
    inputMode: source,
  };

  switch (r.kind) {
    case "task": {
      let line = `**${r.title}**` + (r.due ? ` — due ${r.due}` : "");
      if (input.createTask) {
        try {
          const todo = await guardedMutation(
            input.ledger,
            "create_todo",
            { title: r.title, detail: r.detail, due: r.due },
            "personal_write",
            async () => {
              await input.createTask!(r.title, r.detail, r.due);
              return "created";
            }
          );
          if (todo === "created") line += "\n✓ Created in Microsoft To Do";
        } catch (err) {
          if (isUnknownMutation(err)) throw err;
          line += "\n⚠ To Do not connected — saved to the brain instead";
        }
      } else {
        line += "\n✓ Saved to the brain. Sign in once in Teams and I can file To Do from any chat.";
      }
      const saved = await fileCapturedNote(
        input,
        userId,
        { kind: "task", title: r.title, body: r.detail || text, tags: r.tags, source },
        attribution
      );
      return {
        title: "Task captured",
        body: line,
        tags: r.tags,
        summaryLine: `Filed task: ${r.title}`,
        references: [saved.id],
      };
    }

    case "idea":
    case "reference": {
      const { path, id } = await fileCapturedNote(
        input,
        userId,
        {
          kind: r.kind,
          title: r.title,
          body: r.detail || text,
          tags: r.tags,
          links: r.links,
          source,
        },
        attribution
      );
      const links = r.links.length ? `\nLinked: ${r.links.map((l) => `[[${l}]]`).join(", ")}` : "";
      return {
        title: r.kind === "idea" ? "Idea filed" : "Reference filed",
        body: `**${r.title}**\n\`${path}\`${links}`,
        tags: r.tags,
        summaryLine: `Filed ${r.kind}: ${r.title}`,
        references: [id],
      };
    }

    case "conversation": {
      const response = await respondConversationally(text, recent, attribution, history);
      return {
        title: "TaskBrain",
        body: response,
        tags: [],
        summaryLine: response.slice(0, 200),
      };
    }
  }
}
