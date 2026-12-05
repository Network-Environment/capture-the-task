import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EVAL_TIERS,
  loadAgentFixtures,
  loadIntentFixtures,
  parseTierArg,
  validateIntentFixtures,
} from "../src/evals/fixtures";
import { nativeToolCatalog } from "../src/tools/registry";
import { loadConfig } from "../src/config";

/** Tools that belong to the team follow-through product, never to tier 1. */
const TIER2_TOOL_PREFIXES = ["smartsheet__", "propose_smartsheet", "assign_work", "nudge_work", "complete_work",
  "assess_assignment", "suggest_assignee", "list_org_workload", "find_at_risk_work", "send_followthrough",
  "propose_checkin", "apply_checkin", "remember_org_", "open_pmo", "add_pmo", "update_pmo", "close_pmo",
  "list_pmo", "create_graph", "update_graph", "propose_graph", "propose_timeline"];

describe("eval fixtures", () => {
  it("every tier file loads and validates", () => {
    for (const tier of EVAL_TIERS) {
      assert.ok(loadIntentFixtures(tier).length > 0, `intent tier ${tier} is empty`);
      assert.ok(loadAgentFixtures(tier).length > 0, `agent tier ${tier} is empty`);
    }
  });

  it("tier 1 is the larger, gating set", () => {
    assert.ok(loadIntentFixtures(1).length >= 60, "tier 1 intent set should keep growing");
    assert.ok(loadIntentFixtures(1).length > loadIntentFixtures(2).length);
  });

  it("tier 1 agent fixtures never require a team or Smartsheet tool", () => {
    for (const fixture of loadAgentFixtures(1)) {
      for (const name of fixture.requiredAnyTools) {
        assert.ok(
          !TIER2_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix)),
          `${fixture.name} requires tier-2 tool ${name}`
        );
      }
      assert.equal(fixture.requiredAnyToolPrefixes, undefined, `${fixture.name} uses prefixes`);
    }
  });

  it("agent fixtures only name tools and profiles that exist", () => {
    const native = new Set(nativeToolCatalog().map((tool) => tool.name));
    const profiles = new Set(Object.keys(loadConfig<{ profiles: Record<string, unknown> }>("agents").profiles));
    for (const tier of EVAL_TIERS) {
      for (const fixture of loadAgentFixtures(tier)) {
        if (fixture.profile) assert.ok(profiles.has(fixture.profile), `${fixture.name}: unknown profile ${fixture.profile}`);
        for (const name of [...fixture.requiredAnyTools, ...(fixture.forbiddenTools ?? [])]) {
          if (name.includes("__")) continue; // MCP tools are discovered at runtime
          assert.ok(native.has(name), `${fixture.name}: unknown tool ${name}`);
        }
      }
    }
  });

  it("rejects malformed fixtures", () => {
    assert.throws(() => validateIntentFixtures([{ name: "x" }], "t"), /input required/);
    assert.throws(
      () =>
        validateIntentFixtures(
          [{ name: "x", input: "y", expectedDisposition: "proceed", expectedKinds: ["capture"], mustClarify: false, expectedCaptureKinds: [] }],
          "t"
        ),
      /align/
    );
    assert.throws(
      () =>
        validateIntentFixtures(
          [
            { name: "dup", input: "a", expectedDisposition: "proceed", expectedKinds: ["read"], mustClarify: false },
            { name: "dup", input: "b", expectedDisposition: "proceed", expectedKinds: ["read"], mustClarify: false },
          ],
          "t"
        ),
      /duplicate/
    );
  });

  it("parses tier arguments", () => {
    assert.deepEqual(parseTierArg([]), { tiers: [1], filter: undefined });
    assert.deepEqual(parseTierArg(["--tier", "2"]), { tiers: [2], filter: undefined });
    assert.deepEqual(parseTierArg(["--tier=all", "calendar"]), { tiers: [1, 2], filter: "calendar" });
    assert.throws(() => parseTierArg(["--tier", "9"]), /unknown eval tier/);
  });
});
