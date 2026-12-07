import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config";
import { validateIntentPlan } from "../src/services/intent";
import { DEFAULT_PROFILE, profileForDomain, profileForIntent } from "../src/services/profiles";
import { nativeToolCatalog } from "../src/tools/registry";

interface Profile {
  tools: "*" | string[];
  skills?: string[];
  context?: string[];
}

const agents = loadConfig<{ default: string; profiles: Record<string, Profile> }>("agents");

/** Tools that would make the personal assistant a team product. */
const TEAM_ONLY = [
  "assign_work", "nudge_work", "complete_work", "assess_assignment", "suggest_assignee",
  "list_workload", "list_org_workload", "find_at_risk_work", "send_followthrough_briefings",
  "propose_checkin_updates", "apply_checkin_updates", "remember_org_preference",
  "remember_org_responsibility", "open_pmo_board", "add_pmo_item", "update_pmo_item",
  "add_pmo_column", "close_pmo_board", "list_pmo_boards", "list_pmo_board",
  "create_graph_project", "create_graph_task", "update_graph_item", "propose_graph_relationship",
  "propose_timeline", "explain_timeline", "search_execution_graph", "start_outcome",
  "continue_outcome", "list_outcomes", "save_skill", "complete_commitment",
  "propose_smartsheet_update",
];

/** The personal assistant must keep these or it stops being the product. */
const TIER1_REQUIRED = [
  "save_note", "recall_notes", "recall_memory", "remember_lesson", "explain_taskbrain",
  "ask_user", "note_unmet_request", "schedule_job", "list_jobs", "cancel_job",
  "search_my_calendar", "create_calendar_event", "update_calendar_event", "decline_calendar_event",
  "search_my_mail", "search_shared_mail", "create_mail_draft", "send_mail",
  "search_my_files", "read_my_file", "update_my_file", "web_search", "read_public_page",
  "recall_meetings", "meeting_actions", "list_commitments",
];

describe("agent profiles", () => {
  it("default profile is capture and no profile is offered every tool", () => {
    assert.equal(agents.default, DEFAULT_PROFILE);
    for (const [name, profile] of Object.entries(agents.profiles)) {
      assert.notEqual(profile.tools, "*", `${name} must list its tools`);
    }
  });

  it("capture stays a personal assistant: tier 1 tools in, team tools out", () => {
    const tools = agents.profiles.capture.tools as string[];
    for (const name of TIER1_REQUIRED) assert.ok(tools.includes(name), `capture lacks ${name}`);
    for (const name of TEAM_ONLY) assert.ok(!tools.includes(name), `capture must not offer ${name}`);
    assert.ok(!tools.some((name) => name.startsWith("smartsheet")), "capture must not offer Smartsheet");
    assert.ok(tools.length <= 30, `capture offers ${tools.length} tools; keep it small`);
    assert.deepEqual(agents.profiles.capture.context ?? [], [], "capture must not load team context blocks");
  });

  it("team context blocks are declared, not implied", () => {
    assert.deepEqual(agents.profiles.team.context, ["org", "checkins"]);
    assert.ok(agents.profiles.pmo.context?.includes("smartsheet-catalog"));
    for (const [name, profile] of Object.entries(agents.profiles)) {
      for (const block of profile.context ?? []) {
        assert.ok(["org", "checkins", "smartsheet-catalog"].includes(block), `${name}: unknown context ${block}`);
      }
    }
  });

  it("team and pmo exist and own their domains", () => {
    const team = agents.profiles.team.tools as string[];
    for (const name of ["assign_work", "assess_assignment", "open_pmo_board", "search_execution_graph", "list_commitments"]) {
      assert.ok(team.includes(name), `team lacks ${name}`);
    }
    assert.ok(!team.some((name) => name.startsWith("smartsheet")), "team must not offer Smartsheet");
    const pmo = agents.profiles.pmo.tools as string[];
    assert.ok(pmo.includes("smartsheet__*"));
    assert.ok(pmo.includes("propose_smartsheet_update"));
  });

  it("every profile that can be routed to can schedule, list, and cancel jobs", () => {
    for (const name of ["capture", "team", "pmo"]) {
      const tools = agents.profiles[name].tools as string[];
      for (const tool of ["schedule_job", "list_jobs", "cancel_job"]) {
        assert.ok(tools.includes(tool), `${name} lacks ${tool}`);
      }
    }
  });

  it("every listed native tool exists", () => {
    const native = new Set(nativeToolCatalog().map((tool) => tool.name));
    // graph writes and memory tools are env-gated; accept them when the gate is off
    const gated = new Set([
      "create_graph_project", "create_graph_task", "update_graph_item", "propose_graph_relationship",
      "propose_timeline", "search_execution_graph", "explain_timeline",
      "retain_memory", "recall_memory", "reflect_memory",
    ]);
    for (const [profileName, profile] of Object.entries(agents.profiles)) {
      for (const name of profile.tools as string[]) {
        if (name.includes("__")) continue;
        assert.ok(native.has(name) || gated.has(name), `${profileName}: unknown tool ${name}`);
      }
    }
  });

  it("domain selects the profile; a missing domain runs on capture, with no keyword routing", () => {
    assert.equal(profileForDomain("assistant"), "capture");
    assert.equal(profileForDomain("smartsheet"), "pmo");
    assert.equal(profileForDomain("team"), "team");
    assert.equal(profileForDomain(undefined), "capture");
    assert.equal(profileForIntent({ kind: "act", standalone: "x", domain: "team" }), "team");
    assert.equal(profileForIntent({ kind: "capture", standalone: "x", domain: "team" }), "capture");
    // The interpreter omitted the domain: a Smartsheet-looking request still runs on capture.
    assert.equal(
      profileForIntent({ kind: "act", standalone: "update the risk register row" }),
      "capture"
    );
  });

  it("validateIntentPlan keeps evaluation on reads only", () => {
    const plan = validateIntentPlan({
      disposition: "proceed",
      reason: "understood",
      confidence: 0.9,
      assumptions: [],
      intents: [
        { kind: "read", standalone: "judge the move", confidence: 0.9, explicit: true, domain: "assistant", evaluation: true },
        { kind: "read", standalone: "look up notes", confidence: 0.9, explicit: true, evaluation: "yes" },
        { kind: "act", standalone: "move it", confidence: 0.9, explicit: true, domain: "team", evaluation: true },
      ],
    });
    assert.equal(plan.intents[0].evaluation, true);
    assert.equal(plan.intents[1].evaluation, undefined);
    assert.equal(plan.intents[2].evaluation, undefined);
  });

  it("validateIntentPlan keeps domain on reads and acts only", () => {
    const plan = validateIntentPlan({
      disposition: "proceed",
      reason: "understood",
      confidence: 0.9,
      assumptions: [],
      intents: [
        { kind: "act", standalone: "move it", confidence: 0.9, explicit: true, domain: "team" },
        { kind: "capture", standalone: "note", confidence: 0.9, explicit: true, captureKind: "idea", domain: "team" },
        { kind: "read", standalone: "look", confidence: 0.9, explicit: true, domain: "bogus" },
      ],
    });
    assert.ok(plan);
    assert.equal(plan.intents[0].domain, "team");
    assert.equal(plan.intents[1].domain, undefined);
    assert.equal(plan.intents[2].domain, undefined);
  });
});
