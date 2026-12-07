import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nativeTools, nativeToolsByName } from "../src/tools/native";
import { boardsTools } from "../src/tools/native/boards";
import { graphTools } from "../src/tools/native/graph";
import { teamTools } from "../src/tools/native/team";
import agents from "../config/agents.json";

const EFFECTS = new Set([
  "read",
  "personal_write",
  "reversible_shared_write",
  "shared_write",
  "destructive",
  "scheduled",
  "external_cost",
]);

describe("native tool modules", () => {
  it("every tool is one object: definition, effect, handler", () => {
    for (const tool of nativeTools) {
      const name = tool.definition.function.name;
      assert.match(name, /^[a-z][a-z0-9_]*$/, `${name} is not snake_case`);
      assert.ok(EFFECTS.has(tool.effect), `${name}: unknown effect ${tool.effect}`);
      assert.equal(typeof tool.handler, "function", `${name}: no handler`);
      assert.ok(tool.definition.function.description, `${name}: no description`);
      if (tool.scheduledRead) assert.equal(tool.effect, "read", `${name}: scheduled reads must be reads`);
    }
    assert.equal(nativeToolsByName.size, nativeTools.length, "duplicate tool names");
  });

  it("tier-2 modules never leak writes into the capture profile", () => {
    const capture = new Set(agents.profiles.capture.tools as string[]);
    const readExceptions = new Set(["lookup_org", "list_commitments"]);
    for (const tool of [...teamTools, ...boardsTools, ...graphTools]) {
      const name = tool.definition.function.name;
      if (!capture.has(name)) continue;
      assert.ok(readExceptions.has(name) && tool.effect === "read", `capture offers tier-2 tool ${name}`);
    }
  });
});
