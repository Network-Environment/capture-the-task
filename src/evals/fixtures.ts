/**
 * Eval fixtures, tiered by product.
 *
 * Tier 1 is the capture + Microsoft 365 assistant: capture, recall, own
 * calendar/mail/files, scheduled reminders, public research, help, safety.
 * Tier 1 must pass before a behaviour change is promoted.
 *
 * Tier 2 is the team follow-through product: Smartsheet, org directory, work
 * assignment, boards, check-ins. Tier 2 is measured and reported; it does not
 * block tier 1.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CaptureKind, IntentDomain, IntentKind, MessageDisposition } from "../services/intent";

export type EvalTier = 1 | 2;
export const EVAL_TIERS: EvalTier[] = [1, 2];

export interface FixtureTurn {
  role: "user" | "assistant";
  text: string;
}

export interface FixtureOutcome {
  disposition: MessageDisposition;
  kinds: IntentKind[];
  clarify: boolean;
}

export interface IntentFixture {
  name: string;
  input: string;
  /** Prior turns the interpreter sees, oldest first. */
  recent?: FixtureTurn[];
  /** An open clarifying question the current message answers. */
  pending?: { originalText: string; question: string };
  expectedDisposition: MessageDisposition;
  expectedKinds: IntentKind[];
  mustClarify: boolean;
  acceptableOutcomes?: FixtureOutcome[];
  /** Capture kinds, aligned with the capture intents in order. */
  expectedCaptureKinds?: CaptureKind[];
  /** At least one capture intent carries a due date. */
  expectDue?: boolean;
  /** Every capture/act intent is explicit. */
  expectedExplicit?: boolean;
  expectContinuesPending?: boolean;
  /**
   * Whether a read intent is an explicit evaluation of a plan or idea
   * (what do you think of, is this sound, pressure-test). The agent forces
   * judgment reads on that flag, so it is scored like any other decision.
   */
  expectedEvaluation?: boolean;
  /** Domain of the first read/act intent, which picks the agent profile. */
  expectedDomain?: IntentDomain;
}

export interface AgentFixture {
  name: string;
  input: string;
  /** Agent profile to run. Defaults to the configured default profile. */
  profile?: string;
  /**
   * read: the live interactive read envelope (default), the same tool set a
   * user's turn gets. profile: the profile's own allowlist, so write tools can
   * be observed before policy parks them.
   */
  envelope?: "read" | "profile";
  requiredAnyTools: string[];
  forbiddenTools?: string[];
  /** Any observed tool whose name starts with one of these also satisfies the fixture. */
  requiredAnyToolPrefixes?: string[];
}

export function fixturePath(kind: "intent" | "agent", tier: EvalTier): string {
  return resolve(process.cwd(), "config", "evals", `${kind}.tier${tier}.json`);
}

export function loadIntentFixtures(tier: EvalTier): IntentFixture[] {
  const raw = JSON.parse(readFileSync(fixturePath("intent", tier), "utf8")) as unknown;
  return validateIntentFixtures(raw, `intent.tier${tier}`);
}

export function loadAgentFixtures(tier: EvalTier): AgentFixture[] {
  const raw = JSON.parse(readFileSync(fixturePath("agent", tier), "utf8")) as unknown;
  return validateAgentFixtures(raw, `agent.tier${tier}`);
}

export function parseTierArg(argv: string[]): { tiers: EvalTier[]; filter?: string } {
  let tiers: EvalTier[] = [1];
  let filter: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tier") {
      const value = argv[++i];
      tiers = value === "all" ? EVAL_TIERS : [Number(value) as EvalTier];
    } else if (arg.startsWith("--tier=")) {
      const value = arg.slice("--tier=".length);
      tiers = value === "all" ? EVAL_TIERS : [Number(value) as EvalTier];
    } else if (!arg.startsWith("--")) {
      filter = arg;
    }
  }
  for (const tier of tiers) {
    if (!EVAL_TIERS.includes(tier)) throw new Error(`unknown eval tier ${tier}`);
  }
  return { tiers, filter };
}

const DISPOSITIONS = new Set(["proceed", "clarify", "help", "refuse"]);
const KINDS = new Set(["respond", "read", "capture", "act", "clarify"]);
const CAPTURE_KINDS = new Set(["task", "idea", "reference"]);
const DOMAINS = new Set(["assistant", "smartsheet", "team"]);

function fail(file: string, index: number, message: string): never {
  throw new Error(`${file}[${index}]: ${message}`);
}

export function validateIntentFixtures(raw: unknown, file: string): IntentFixture[] {
  if (!Array.isArray(raw)) throw new Error(`${file}: expected an array`);
  const names = new Set<string>();
  return raw.map((item, index) => {
    if (!item || typeof item !== "object") fail(file, index, "not an object");
    const f = item as Record<string, unknown>;
    if (typeof f.name !== "string" || !f.name.trim()) fail(file, index, "name required");
    if (names.has(f.name)) fail(file, index, `duplicate name ${f.name}`);
    names.add(f.name);
    if (typeof f.input !== "string" || !f.input.trim()) fail(file, index, "input required");
    if (!DISPOSITIONS.has(String(f.expectedDisposition))) {
      fail(file, index, `bad expectedDisposition ${String(f.expectedDisposition)}`);
    }
    if (!Array.isArray(f.expectedKinds) || !f.expectedKinds.every((k) => KINDS.has(String(k)))) {
      fail(file, index, "bad expectedKinds");
    }
    if (typeof f.mustClarify !== "boolean") fail(file, index, "mustClarify required");
    if (f.acceptableOutcomes != null) {
      if (!Array.isArray(f.acceptableOutcomes)) fail(file, index, "acceptableOutcomes must be an array");
      for (const outcome of f.acceptableOutcomes as Record<string, unknown>[]) {
        if (!DISPOSITIONS.has(String(outcome.disposition))) fail(file, index, "bad outcome disposition");
        if (!Array.isArray(outcome.kinds) || !outcome.kinds.every((k) => KINDS.has(String(k)))) {
          fail(file, index, "bad outcome kinds");
        }
        if (typeof outcome.clarify !== "boolean") fail(file, index, "outcome clarify required");
      }
    }
    if (f.expectedCaptureKinds != null) {
      if (
        !Array.isArray(f.expectedCaptureKinds) ||
        !f.expectedCaptureKinds.every((k) => CAPTURE_KINDS.has(String(k)))
      ) {
        fail(file, index, "bad expectedCaptureKinds");
      }
      const captures = (f.expectedKinds as string[]).filter((k) => k === "capture").length;
      if (f.expectedCaptureKinds.length !== captures) {
        fail(file, index, "expectedCaptureKinds must align with capture intents");
      }
    }
    if (f.expectedDomain != null) {
      if (!DOMAINS.has(String(f.expectedDomain))) fail(file, index, `bad expectedDomain ${String(f.expectedDomain)}`);
      if (!(f.expectedKinds as string[]).some((k) => k === "read" || k === "act")) {
        fail(file, index, "expectedDomain needs a read or act intent");
      }
    }
    if (f.pending != null) {
      const p = f.pending as Record<string, unknown>;
      if (typeof p.originalText !== "string" || typeof p.question !== "string") {
        fail(file, index, "pending needs originalText and question");
      }
    }
    if (f.recent != null) {
      if (!Array.isArray(f.recent)) fail(file, index, "recent must be an array");
      for (const turn of f.recent as Record<string, unknown>[]) {
        if (turn.role !== "user" && turn.role !== "assistant") fail(file, index, "bad recent role");
        if (typeof turn.text !== "string") fail(file, index, "recent text required");
      }
    }
    return f as unknown as IntentFixture;
  });
}

export function validateAgentFixtures(raw: unknown, file: string): AgentFixture[] {
  if (!Array.isArray(raw)) throw new Error(`${file}: expected an array`);
  const names = new Set<string>();
  return raw.map((item, index) => {
    if (!item || typeof item !== "object") fail(file, index, "not an object");
    const f = item as Record<string, unknown>;
    if (typeof f.name !== "string" || !f.name.trim()) fail(file, index, "name required");
    if (names.has(f.name)) fail(file, index, `duplicate name ${f.name}`);
    names.add(f.name);
    if (typeof f.input !== "string" || !f.input.trim()) fail(file, index, "input required");
    if (!Array.isArray(f.requiredAnyTools) || !f.requiredAnyTools.every((t) => typeof t === "string")) {
      fail(file, index, "requiredAnyTools required");
    }
    if (f.forbiddenTools != null && !Array.isArray(f.forbiddenTools)) {
      fail(file, index, "forbiddenTools must be an array");
    }
    if (f.envelope != null && f.envelope !== "read" && f.envelope !== "profile") {
      fail(file, index, "envelope must be read or profile");
    }
    if (f.profile != null && typeof f.profile !== "string") fail(file, index, "profile must be a string");
    return f as unknown as AgentFixture;
  });
}
