/**
 * Shared shapes for native tools. A native tool is one object: the model-facing
 * definition, its policy effect, and the handler. Domain modules under
 * ./native export arrays of these; registry.ts aggregates them.
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { ActivityChannel, ActivityInputMode, ActivityOrigin } from "../services/activityLog";
import type { AuthorizationContext, OperationMetadata } from "../services/intent";
import type { MutationLedger } from "../services/runFence";
import type { ResearchBudget } from "./webResearch";

export interface ToolContext {
  userId: string;
  conversationRef?: unknown; // serialized ConversationReference for proactive delivery
  origin?: ActivityOrigin;
  channel?: ActivityChannel;
  inputMode?: ActivityInputMode;
  trigger?: string;
  traceId?: string;
  research?: ResearchBudget;
  authorization?: AuthorizationContext;
  /** Delegated token for tools that read the requester's own Microsoft 365 data. */
  getGraphToken?: () => Promise<string>;
  /** Evaluation-only hook; production callers leave these unset. */
  observeToolCall?: (name: string) => void;
  dryRunTools?: boolean;
  /** Immutable tool envelope, primarily for approved scheduled jobs. */
  allowedTools?: string[];
  /** Scheduled actions explicitly approved when the job was created. */
  preapprovedTools?: string[];
  /** Conversation whose open question ask_user should continue. */
  conversationId?: string;
  /** The request this turn is trying to finish. */
  requestText?: string;
  /** Set when ask_user records the one thing only the user knows. */
  askedQuestion?: string;
  /** Set when this turn cannot do what was asked. The user sees this reply. */
  unmetReply?: string;
  /** This context already recorded a capability gap. */
  unmetNoted?: boolean;
  /** Tool names called during this turn, used when saving a skill. */
  toolTrace?: string[];
  /** Successful mutation results used to prevent unsupported completion claims. */
  mutationReceipts?: string[];
  /** Real parked ids returned by the approval store during this turn. */
  pendingApprovals?: string[];
  /** Deterministic approval copy; preferred over model narration. */
  pendingApprovalMessages?: string[];
  /** Durable write ledger for this request or outcome. Reads ignore it. */
  ledger?: MutationLedger;
  /** Set from the pipeline so a retry can resume this intent's tool loop. */
  intentId?: string;
  /** Deadline abort for this request. */
  signal?: AbortSignal;
  /** One short progress note back to the channel that asked. */
  onProgress?: (text: string) => Promise<void> | void;
  /** A question was already asked in this conversation. Do not ask another. */
  questionAlreadyAsked?: boolean;
  /** The interpreter marked this read as an explicit evaluation; judgment reads are required first. */
  evaluationRequested?: boolean;
  /**
   * Set when a tool call failed, whatever its text says. Never cleared: parallel calls share a
   * live turn's context, so only single-call contexts (approved actions) can rely on it.
   */
  toolFailure?: string;
}

/** Registry-level facts a handler may need; passed in so domain modules never import the registry. */
export interface ToolRun {
  authorization: AuthorizationContext;
  operationMetadata: (name: string) => OperationMetadata;
  scheduledReadToolEnvelope: () => Promise<string[]>;
  scheduledActionToolEnvelope: (requested: unknown) => string[];
}

export type ToolHandler = (
  ctx: ToolContext,
  args: Record<string, unknown>,
  run: ToolRun
) => Promise<string>;

export interface NativeTool {
  definition: ChatCompletionTool;
  effect: OperationMetadata["effect"];
  reversible: boolean;
  /** Offered to scheduled jobs' read envelope. */
  scheduledRead?: boolean;
  /** Feature gate; absent means always offered. */
  enabled?: () => boolean;
  /**
   * Runs before a call is parked for approval. Returns the args to park (and an optional
   * readable preview), or a message for the model when nothing should be parked.
   */
  prepareApproval?: PrepareApproval;
  handler: ToolHandler;
}

export type PrepareApproval = (
  ctx: ToolContext,
  args: Record<string, unknown>,
  run: ToolRun
) => Promise<{ args: Record<string, unknown>; preview?: Record<string, unknown> } | string>;
