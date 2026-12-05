import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeNoteBody } from "../src/services/brain";
import { EMPTY_REPLY_FALLBACK, visibleReply } from "../src/services/agent";
import { ensureDeliverable } from "../src/pipeline";

describe("reply shaping", () => {
  it("keeps the latest addition when a note gets long", () => {
    const merged = mergeNoteBody("start", "x".repeat(20_000));
    assert.ok(merged.startsWith("start"));
    assert.ok(merged.endsWith("x"));
    assert.ok(merged.length < 20_000);
  });

  it("replaces a blank model reply before it can be delivered", () => {
    assert.equal(visibleReply("", "length"), EMPTY_REPLY_FALLBACK);
    assert.match(visibleReply("Partial.", "length"), /cut that short/);
    const delivered = ensureDeliverable({
      title: "TaskBrain",
      body: "",
      tags: [],
      summaryLine: "",
    });
    assert.match(delivered.body, /didn.t get that answer out/);
    assert.notEqual(delivered.body.trim(), "");
  });
});
