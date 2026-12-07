/**
 * Unified tool registry.
 * The agent sees one flat tool list: native tools from ./native (one module per
 * domain, each tool = definition + effect + handler) and every allowed tool from
 * every configured MCP server, identically shaped. dispatch() applies the
 * operation policy once and routes the call to the right implementation.
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { mcpToolDefinitions, isMcpTool, callMcpTool } from "./mcpClient";
import { validateToolArgs } from "./validateArgs";
import { requiresApproval, parkAction, type PendingAction } from "../services/approvals";
import { approvalMessage } from "../services/smartsheet";
import { logActivity } from "../services/activityLog";
import {
  evaluateOperation,
  type AuthorizationContext,
  type OperationMetadata,
} from "../services/intent";
import { channelPolicy } from "../channels/types";
import { listOrgDirectory } from "../org/store";
import { resolvePerson } from "../org/resolve";
import { setPendingClarification } from "../services/session";
import { guardedMutation, isUnknownMutation } from "../services/runFence";
import { latestToolTrace, recordToolTrace } from "../services/savedSkills";
import { activeCorrelation } from "../runtime/correlation";
import { abortError } from "../runtime/errors";
import { nativeTools, nativeToolsByName } from "./native";
import { graphToolFailure, presentToolResult } from "./native/shared";
import type { ToolContext, ToolRun } from "./types";

export type { ToolContext, NativeTool, ToolRun } from "./types";

export function operationMetadata(name: string): OperationMetadata {
  const native = nativeToolsByName.get(name);
  if (native) {
    return { name, description: name.replaceAll("_", " "), effect: native.effect, reversible: native.reversible };
  }
  const readLike = /__(get|list|search|read|lookup|query|snapshot|navigate)(_|$)/i.test(name);
  return {
    name,
    description: name.replaceAll("__", " "),
    effect: !requiresApproval(name) && readLike ? "read" : "shared_write",
    reversible: !requiresApproval(name) && readLike,
  };
}

export async function scheduledReadToolEnvelope(): Promise<string[]> {
  return (await allToolDefinitions())
    .map((tool) => tool.function.name)
    .filter(
      (tool) =>
        operationMetadata(tool).effect === "read" &&
        (nativeToolsByName.get(tool)?.scheduledRead || tool.startsWith("smartsheet__"))
    );
}

/** Read tools for a live user turn. Scheduled jobs stay on the envelope above. */
export async function interactiveReadToolEnvelope(): Promise<string[]> {
  const reads = await scheduledReadToolEnvelope();
  const extras = ["note_unmet_request", "web_search"].filter((tool) => !reads.includes(tool));
  return [...reads, ...extras];
}

const scheduledActionTools = new Set(["send_followthrough_briefings"]);

export function scheduledActionToolEnvelope(requested: unknown): string[] {
  if (!Array.isArray(requested)) return [];
  return [...new Set(requested.map(String).filter((tool) => scheduledActionTools.has(tool)))];
}

export function nativeToolCatalog(): { name: string; description: string }[] {
  return enabledNativeDefs().map((d) => ({
    name: d.function.name,
    description: d.function.description ?? "",
  }));
}

export async function allToolDefinitions(): Promise<ChatCompletionTool[]> {
  return [...enabledNativeDefs(), ...(await mcpToolDefinitions())];
}

function enabledNativeDefs(): ChatCompletionTool[] {
  return nativeTools.filter((tool) => !tool.enabled || tool.enabled()).map((tool) => tool.definition);
}

export async function dispatch(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
  options: { approved?: boolean } = {}
): Promise<string> {
  try {
    if ((ctx.signal ?? activeCorrelation()?.signal)?.aborted) throw abortError();
    if (ctx.allowedTools && !ctx.allowedTools.includes(name)) {
      return presentToolResult(
        ctx,
        `NOT_ALLOWED: ${name} is outside this job's approved tool envelope.`
      );
    }
    if (name.startsWith("browser__")) {
      return "Public pages are read with read_public_page. TaskBrain does not drive a browser.";
    }
    if (name === "schedule_job" && !Array.isArray(args.allowedTools)) {
      args = {
        ...args,
        allowedTools: await scheduledReadToolEnvelope(),
      };
    }
    const native = isMcpTool(name) ? undefined : nativeToolsByName.get(name);
    if (native) {
      const invalid = validateToolArgs(native.definition.function.parameters, args);
      if (invalid) return `INVALID_ARGUMENTS: ${invalid}.`;
    }
    const operation = operationMetadata(name);
    if (name === "retain_memory" && String(args.bank ?? "user") === "org") {
      operation.effect = "shared_write";
    }
    if (name === "save_skill" && String(args.scope ?? "user") === "org") {
      operation.effect = "shared_write";
    }
    const authorization =
      ctx.authorization ??
      ({
        explicit: false,
        confidence: 0,
        channel: channelPolicy(ctx.channel === "imessage" ? "imessage" : "teams", {
          identity: "weak",
          allowActions: false,
        }),
      } satisfies AuthorizationContext);
    if (!options.approved) {
      const policy = evaluateOperation(operation, authorization);
      let approvalId: string | undefined;
      const logPolicy = () => {
        void logActivity({
          type: "policy",
          userId: ctx.userId,
          origin: ctx.origin,
          channel: ctx.channel,
          inputMode: ctx.inputMode,
          trigger: ctx.trigger ?? "operation_policy",
          traceId: ctx.traceId,
          detail: {
            tool: name,
            effect: operation.effect,
            decision: policy.decision,
            explicit: authorization.explicit,
            confidenceBand:
              authorization.confidence >= 0.9 ? "high" : authorization.confidence >= 0.72 ? "medium" : "low",
            ...(approvalId ? { approvalId } : {}),
          },
        });
      };
      if (policy.decision === "approve") {
        approvalId = await parkAction(ctx.userId, name, args, {
          effect: operation.effect,
          reason: policy.reason,
          summary: `${operation.description}: ${JSON.stringify(args).slice(0, 500)}`,
          authorization,
        });
        ctx.pendingApprovals = [...(ctx.pendingApprovals ?? []), approvalId];
      }
      logPolicy();
      if (policy.decision === "clarify") {
        const question = policy.reason;
        await setPendingClarification(ctx.userId, ctx.conversationId, {
          plan: {
            disposition: "clarify",
            reason: "insufficient_context",
            confidence: authorization.confidence,
            assumptions: [],
            clarification: question,
            intents: [{
              kind: "clarify",
              standalone: String(ctx.requestText ?? question),
              confidence: authorization.confidence,
              explicit: false,
              question,
            }],
          },
          originalText: String(ctx.requestText ?? question),
          question,
          createdAt: new Date().toISOString(),
        });
        ctx.askedQuestion = question;
        return `CLARIFY: ${question}`;
      }
      if (policy.decision === "deny") return `NOT_ALLOWED: ${policy.reason}`;
      if (policy.decision === "approve" && approvalId) {
        const message =
          approvalMessage(approvalId, name, await previewArgs(name, args)) + ` Reason: ${policy.reason}`;
        ctx.pendingApprovalMessages = [...(ctx.pendingApprovalMessages ?? []), message];
        return message;
      }
    }
    const run: ToolRun = {
      authorization,
      operationMetadata,
      scheduledReadToolEnvelope,
      scheduledActionToolEnvelope,
    };
    const perform = async (): Promise<string> => {
      ctx.toolTrace = ctx.toolTrace ?? [];
      if (name !== "save_skill") ctx.toolTrace.push(name);
      if (isMcpTool(name)) return await callMcpTool(name, args);
      if (!native) return `Unknown tool: ${name}`;
      return await native.handler(ctx, args, run);
    };
    if (operation.effect === "read") return perform();
    const pendingBefore = ctx.pendingApprovals?.length ?? 0;
    const result = await guardedMutation(ctx.ledger, name, args, operation.effect, perform);
    const parkedWrite = (ctx.pendingApprovals?.length ?? 0) > pendingBefore;
    if (
      !parkedWrite &&
      !result.startsWith("NOT_ALLOWED:") &&
      !result.startsWith("INVALID_ARGUMENTS:") &&
      !result.startsWith(`Tool ${name} failed`) &&
      !/execution failed|may have succeeded/i.test(result)
    ) {
      ctx.mutationReceipts = [...(ctx.mutationReceipts ?? []), result.slice(0, 1000)];
    }
    return result;
  } catch (err) {
    if (isUnknownMutation(err)) throw err;
    // Tool errors go back to the model as text so it can recover or report.
    return graphToolFailure(ctx, err, `Tool ${name} failed`);
  }
}

export async function executeApprovedAction(
  action: PendingAction,
  currentAuthorization: AuthorizationContext,
  extras: Partial<ToolContext> = {}
): Promise<string> {
  if (!action.authorization) {
    throw new Error("This action was created before secure authorization snapshots; prepare it again.");
  }
  const authorization =
    currentAuthorization;
  const currentPolicy = evaluateOperation(operationMetadata(action.tool), authorization);
  if (currentPolicy.decision === "deny" || currentPolicy.decision === "clarify") {
    throw new Error(`Action is no longer authorized: ${currentPolicy.reason}`);
  }
  const prior = await latestToolTrace(action.userId);
  await recordToolTrace(action.userId, [...prior, action.tool]);
  const ctx: ToolContext = {
    userId: action.userId,
    origin: "approval",
    channel: extras.channel ?? "internal",
    trigger: "approved_action",
    authorization,
    getGraphToken: extras.getGraphToken,
    conversationRef: extras.conversationRef,
    conversationId: extras.conversationId,
    ledger: extras.ledger,
  };
  const result = await dispatch(ctx, action.tool, action.args, { approved: true });
  // A Microsoft sign-in gap is rewritten into a friendly reply that no longer
  // looks like a failure; the context flag is the reliable signal.
  if (ctx.unmetReply) throw new Error(ctx.unmetReply);
  return result;
}

/**
 * Preview lines for tools whose raw args are not readable (ids, aliases).
 * Falls back to the generic key/value preview when nothing better is known.
 */
async function previewArgs(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name !== "assign_work") return args;
  const owner = String(args.owner ?? "");
  let assignee = owner;
  try {
    const dir = await listOrgDirectory();
    assignee = resolvePerson(dir.people, { ownerId: owner, ownerName: owner })?.displayName ?? owner;
  } catch {
    /* preview falls back to the name as typed */
  }
  return {
    "assign to": assignee,
    work: args.title,
    due: args.due ? String(args.due).slice(0, 10) : "none",
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.detail ? { detail: args.detail } : {}),
  };
}
