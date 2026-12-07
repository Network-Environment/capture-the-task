import "./setup";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { Container } from "@azure/cosmos";
import { useCosmosContainerForTests } from "../src/services/cosmos";
import { cancelJob, resolveJob, type Job } from "../src/services/scheduler";
import { deliveryPrefer, jobAllowedTools } from "../src/jobs/orchestrator";
import { jobsTools } from "../src/tools/native/jobs";

function job(id: string, name: string, cron: string, prompt = ""): Job {
  return { id, userId: "user-jobs", name, cron, prompt, nextRun: "2026-12-11T22:00:00.000Z", enabled: true };
}

const friday = job("job-1", "Risk digest", "0 16 * * 5", "Send me a digest of open risks");
const monday = job("job-2", "Risk digest", "0 8 * * 1", "Send me a digest of open risks");
const standup = job("job-3", "Daily standup reminder", "0 9 * * 1-5", "Remind me about standup");

function jobsCosmos(stored: Job[], deleted: string[]): (name: string) => Container {
  return (() => ({
    item: (id: string) => ({
      async delete() {
        deleted.push(id);
        return {};
      },
    }),
    items: {
      query: () => ({ fetchAll: async () => ({ resources: stored }) }),
    },
  })) as unknown as (name: string) => Container;
}

describe("cancel a job by description", () => {
  after(() => useCosmosContainerForTests(undefined));

  it("prefers an exact id or name", () => {
    assert.deepEqual(resolveJob([friday, standup], "job-3"), { job: standup });
    assert.deepEqual(resolveJob([friday, standup], "daily standup reminder"), { job: standup });
  });

  it("matches a weekday word against the cron day", () => {
    assert.deepEqual(resolveJob([friday, monday, standup], "the Friday risk digest"), { job: friday });
    assert.deepEqual(resolveJob([friday, monday, standup], "Monday's risk digest"), { job: monday });
  });

  it("lists every candidate when the description is ambiguous", () => {
    const match = resolveJob([friday, monday, standup], "risk digest");
    assert.ok("candidates" in match);
    assert.deepEqual(match.candidates.map((j) => j.id), ["job-1", "job-2"]);
    assert.deepEqual(resolveJob([friday, standup], "the weekly budget"), { none: true });
  });

  it("cancels the unique match and nothing when ambiguous", async () => {
    const deleted: string[] = [];
    useCosmosContainerForTests(jobsCosmos([friday, monday, standup], deleted));
    const ambiguous = await cancelJob("user-jobs", "the risk digests");
    assert.match(ambiguous, /cancelled nothing/);
    assert.match(ambiguous, /job-1/);
    assert.match(ambiguous, /job-2/);
    assert.deepEqual(deleted, []);
    assert.equal(await cancelJob("user-jobs", "Cancel the Friday risk digest"), 'Cancelled "Risk digest".');
    assert.deepEqual(deleted, ["job-1"]);
  });

  it("tells the agent a description works and to pass the exact id when several exist", () => {
    const tool = jobsTools.find((t) => t.definition.function.name === "cancel_job");
    assert.ok(tool);
    const description = tool.definition.function.description ?? "";
    assert.match(description, /description/);
    assert.match(description, /list_jobs/);
    assert.match(description, /exact id/);
  });
});

describe("scheduled job delivery and tools", () => {
  it("delivers a Teams-created job back to Teams", () => {
    const teamsRef = { conversation: { id: "19:abc" }, serviceUrl: "https://smba.example/" };
    assert.deepEqual(deliveryPrefer({ channel: "teams", teamsRef }), { channel: "teams", teamsRef });
    assert.deepEqual(deliveryPrefer(teamsRef), { channel: "teams", teamsRef });
    assert.deepEqual(deliveryPrefer({ channel: "imessage", phone: "+15555550100" }), {
      channel: "imessage",
      phone: "+15555550100",
      spaceId: undefined,
    });
    assert.equal(deliveryPrefer(undefined), undefined);
    assert.equal(deliveryPrefer({ conversation: { id: "x" } }), undefined);
  });

  it("tops up a stale snapshot with live Smartsheet reads, never writes", async () => {
    const envelope = async () => ["recall_notes", "smartsheet__get_sheet", "smartsheet__list_sheets"];
    const tools = await jobAllowedTools({ allowedTools: ["recall_notes", "list_jobs"] }, envelope);
    assert.deepEqual(tools, ["recall_notes", "list_jobs", "smartsheet__get_sheet", "smartsheet__list_sheets"]);
    assert.ok(!tools.includes("smartsheet__update_rows"));
    assert.deepEqual(await jobAllowedTools({}, envelope), await envelope());
  });
});
