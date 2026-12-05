import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  markPendingAnswer,
  planNeedsClarification,
  validateIntentPlan,
} from "../src/services/intent";
import { validateToolArgs } from "../src/tools/validateArgs";

function plan(intent: Record<string, unknown>, disposition = "proceed") {
  const built = validateIntentPlan({
    disposition,
    reason: disposition === "clarify" ? "insufficient_context" : "understood",
    confidence: 0.92,
    assumptions: [],
    intents: [{ standalone: "x", confidence: 0.92, explicit: true, ...intent }],
  });
  assert.ok(built, "fixture plan should validate");
  return built;
}

describe("intent gate", () => {
  it("does not block a clear act just because a detail is missing or ambiguous", () => {
    const p = plan({
      kind: "act",
      domain: "assistant",
      standalone: "Put a 30 minute block on Thursday morning",
      ambiguity: "which Thursday",
      missing: ["exact start time"],
    });
    assert.equal(planNeedsClarification(p!), false);
  });

  it("does not block a capture with ambiguity", () => {
    const p = plan({ kind: "capture", captureKind: "task", title: "Check forklift", ambiguity: "scope" });
    assert.equal(planNeedsClarification(p!), false);
  });

  it("still blocks an act the user did not explicitly request", () => {
    const p = plan({ kind: "act", domain: "assistant", explicit: false, standalone: "send the summary" });
    assert.equal(planNeedsClarification(p!), true);
  });

  it("still blocks a low-confidence act", () => {
    const p = plan({ kind: "act", domain: "assistant", confidence: 0.5, standalone: "move it" });
    assert.equal(planNeedsClarification(p!), true);
  });

  it("blocks an explicit clarify intent", () => {
    const p = plan({ kind: "clarify", explicit: true, standalone: "Which one?", question: "Which one?" }, "clarify");
    assert.equal(planNeedsClarification(p!), true);
  });

  it("does not block a read with missing detail", () => {
    const p = plan({ kind: "read", domain: "assistant", standalone: "budget contingency", missing: ["file name"] });
    assert.equal(planNeedsClarification(p!), false);
  });
});

describe("pending answers", () => {
  const base = plan({ kind: "act", domain: "assistant", standalone: "Move the vendor review to Tuesday at 10" });

  it("treats a short proceed reply as the answer to an open question", () => {
    const marked = markPendingAnswer(base!, "Tuesday at 10", true);
    assert.equal(marked.continuesPending, true);
  });

  it("leaves the plan alone without an open question", () => {
    assert.equal(markPendingAnswer(base!, "Tuesday at 10", false), base);
  });

  it("does not treat a long message as a short answer", () => {
    const long = "Actually I want you to move the vendor review to a different week entirely and tell Pat";
    assert.equal(markPendingAnswer(base!, long, true).continuesPending, base!.continuesPending);
  });

  it("does not change a clarify disposition", () => {
    const clarify = plan({ kind: "clarify", explicit: true, standalone: "Which?" }, "clarify");
    assert.equal(markPendingAnswer(clarify!, "Tuesday", true).continuesPending, clarify!.continuesPending);
  });
});

describe("tool-layer slot contract", () => {
  const schema = {
    type: "object",
    properties: { subject: { type: "string" }, start: { type: "string" } },
    required: ["subject", "start"],
  };

  it("names the missing required argument so the agent can ask for exactly it", () => {
    assert.match(validateToolArgs(schema, { subject: "Review" }) ?? "", /start/);
  });

  it("accepts a call with every required argument", () => {
    assert.equal(validateToolArgs(schema, { subject: "Review", start: "2026-12-10T09:00" }), undefined);
  });
});
