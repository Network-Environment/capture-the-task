import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Container } from "@azure/cosmos";
import { channelPolicy } from "../src/channels/types";
import { validateIntentFixtures } from "../src/evals/fixtures";
import { processCapture } from "../src/pipeline";
import { setInterpretIntentForTests, todayPromptLine } from "../src/services/agent";
import { setSaveNoteForTests } from "../src/services/brain";
import { resetCapabilityGapNotes } from "../src/services/capabilityGap";
import { useCosmosContainerForTests } from "../src/services/cosmos";
import type { IntentPlan } from "../src/services/intent";
import { getOpenQuestion, setPendingClarification } from "../src/services/session";

process.env.MEMORY_FACTS_ENABLED = "false";

function memoryCosmos(): (name: string) => Container {
  const docs = new Map<string, Record<string, unknown>>();
  let etag = 0;
  const keyOf = (name: string, doc: Record<string, unknown>) =>
    `${name}::${String(doc.userId ?? doc.day ?? doc.bucket ?? "")}::${String(doc.id ?? "")}`;
  return ((name: string) => ({
    item(id: string, pk: string) {
      const key = `${name}::${pk}::${id}`;
      return {
        async read() {
          const resource = docs.get(key);
          if (!resource) throw Object.assign(new Error("not found"), { code: 404 });
          return { resource };
        },
        async replace(doc: Record<string, unknown>) {
          const stored = { ...doc, _etag: String(++etag) };
          docs.set(key, stored);
          return { resource: stored };
        },
      };
    },
    items: {
      async create(doc: Record<string, unknown>) {
        const key = keyOf(name, doc);
        if (docs.has(key)) throw Object.assign(new Error("conflict"), { code: 409 });
        const stored = { ...doc, _etag: String(++etag) };
        docs.set(key, stored);
        return { resource: stored };
      },
      async upsert(doc: Record<string, unknown>) {
        const stored = { ...doc, _etag: String(++etag) };
        docs.set(keyOf(name, doc), stored);
        return { resource: stored };
      },
      query() {
        return { fetchAll: async () => ({ resources: [] }) };
      },
    },
  })) as (name: string) => Container;
}

function capturePlan(text: string): IntentPlan {
  return {
    disposition: "proceed",
    reason: "understood",
    confidence: 0.95,
    assumptions: [],
    intents: [
      {
        kind: "capture",
        standalone: text,
        confidence: 0.95,
        explicit: true,
        captureKind: "task",
        title: "Call Pat",
        detail: text,
        tags: [],
        links: [],
      },
    ],
  };
}

const question = (text: string) => ({
  originalText: text,
  question: "Which day?",
  createdAt: new Date().toISOString(),
});

describe("routing walkthrough", () => {
  let saved = 0;
  before(() => {
    useCosmosContainerForTests(memoryCosmos());
    setSaveNoteForTests(async () => {
      saved++;
      return { id: "note-1", path: "user/note-1.md" };
    });
  });

  after(() => {
    useCosmosContainerForTests(undefined);
    setSaveNoteForTests(undefined);
    setInterpretIntentForTests(undefined);
  });

  it("refuses a personal capture in a group chat with the group-chat capability gap", async () => {
    resetCapabilityGapNotes();
    setInterpretIntentForTests(async (text) => capturePlan(text));
    const out = await processCapture({
      userId: "user-group-capture",
      channel: "teams",
      conversationId: "conv-group-capture",
      policy: channelPolicy("teams", { scope: "group", allowActions: true }),
      text: "Add a task to call Pat tomorrow.",
    });
    assert.equal(out.title, "Not something I can do");
    assert.match(out.body, /group chat/);
    assert.match(out.body, /1:1 chat/);
    assert.equal(saved, 0);
  });

  it("shares an open question across private chats but never with a group chat", async () => {
    const userId = "user-open-question";
    await setPendingClarification(userId, "conv-private-a", question("Call Pat"));
    assert.equal((await getOpenQuestion(userId, "conv-private-b"))?.originalText, "Call Pat");
    assert.equal(await getOpenQuestion(userId, "conv-group", "group"), undefined);

    await setPendingClarification(userId, "conv-group", question("Group plan"), "group");
    assert.equal((await getOpenQuestion(userId, "conv-group", "group"))?.originalText, "Group plan");
    assert.equal((await getOpenQuestion(userId, "conv-private-b"))?.originalText, "Call Pat");
  });

  it("states today's Central date and weekday for the agent", () => {
    // 2026-12-12T03:00Z is still Friday evening in Chicago.
    assert.equal(
      todayPromptLine(new Date("2026-12-12T03:00:00Z")),
      "Today is Friday, 2026-12-11 (America/Chicago)."
    );
  });

  it("validates the walkthrough eval set offline", () => {
    const path = resolve(process.cwd(), "config", "evals", "intent.walkthrough.json");
    const fixtures = validateIntentFixtures(JSON.parse(readFileSync(path, "utf8")), "intent.walkthrough");
    assert.ok(fixtures.length >= 24);
    const quoted = fixtures.find((f) => f.input.startsWith("Pat wrote"));
    assert.ok(quoted);
    for (const outcome of quoted.acceptableOutcomes ?? []) assert.ok(!outcome.kinds.includes("act"));
    assert.ok(!quoted.expectedKinds.includes("act"));
    assert.equal(fixtures.find((f) => f.input === "List my open commitments.")?.expectedDomain, "team");
    assert.throws(
      () =>
        validateIntentFixtures(
          [{ ...fixtures[0], expectedKinds: ["capture"], expectedCaptureKinds: ["task"], expectedDomain: "team" }],
          "bad"
        ),
      /expectedDomain needs a read or act/
    );
    assert.throws(
      () => validateIntentFixtures([{ ...fixtures[2], expectedDomain: "calendar" }], "bad"),
      /bad expectedDomain/
    );
  });
});
