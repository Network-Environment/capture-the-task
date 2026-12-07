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

  it("never picks a job whose cron day conflicts with the weekday asked for", () => {
    const weekly = job("job-w", "Weekly risk digest", "0 8 * * MON", "Send me open risks");
    const wrapUp = job("job-f", "Friday wrap-up", "0 16 * * 5", "Summarize the week");
    const match = resolveJob([weekly, wrapUp], "the Friday risk digest");
    assert.ok("candidates" in match);
    assert.deepEqual(match.candidates.map((j) => j.id), ["job-f"]);
    const weekdays = job("job-d", "Risk digest", "0 8 * * MON-FRI");
    assert.deepEqual(resolveJob([weekdays], "Saturday risk digest"), { none: true });
    assert.deepEqual(resolveJob([weekdays], "Thursday risk digest"), { job: weekdays });
  });

  it("returns candidates when only the prompt matches", () => {
    const digest = job("job-9", "Daily digest", "0 9 * * *", "Remind me about standup and open risks");
    const match = resolveJob([digest], "cancel the standup reminder");
    assert.ok("candidates" in match);
    assert.deepEqual(match.candidates.map((j) => j.id), ["job-9"]);
  });

  it("cancels the unique match and nothing when ambiguous", async () => {
    const deleted: string[] = [];
    useCosmosContainerForTests(jobsCosmos([friday, monday, standup], deleted));
    const ambiguous = await cancelJob("user-jobs", "the risk digests");
    assert.equal(ambiguous.cancelled, undefined);
    assert.match(ambiguous.message, /cancelled nothing/);
    assert.match(ambiguous.message, /job-1, 0 16 \* \* 5/);
    assert.match(ambiguous.message, /job-2/);
    assert.deepEqual(deleted, []);
    assert.equal((await cancelJob("user-jobs", "Cancel the Friday risk digest")).message, 'Cancelled "Risk digest".');
    assert.deepEqual(deleted, ["job-1"]);
  });

  it("resolves the job before parking so the approver sees which one, then cancels by exact id", async () => {
    const tool = jobsTools.find((t) => t.definition.function.name === "cancel_job");
    assert.ok(tool?.prepareApproval);
    const deleted: string[] = [];
    useCosmosContainerForTests(jobsCosmos([friday, monday, standup], deleted));
    const run = {} as never;
    const prepared = await tool.prepareApproval({ userId: "user-jobs" }, { idOrName: "the Friday risk digest" }, run);
    assert.ok(typeof prepared !== "string");
    assert.deepEqual(prepared.args, { idOrName: "job-1", id: "job-1", name: "Risk digest" });
    assert.equal(prepared.preview?.cancel, "Risk digest");
    assert.equal(prepared.preview?.schedule, "0 16 * * 5");

    const ambiguous = await tool.prepareApproval({ userId: "user-jobs" }, { idOrName: "risk digest" }, run);
    assert.equal(typeof ambiguous, "string");
    assert.match(String(ambiguous), /cancelled nothing/);

    const ctx = { userId: "user-jobs" } as { userId: string; toolFailure?: string };
    assert.equal(await tool.handler(ctx, prepared.args, run), 'Cancelled "Risk digest".');
    assert.deepEqual(deleted, ["job-1"]);
    assert.equal(ctx.toolFailure, undefined);
    const gone = await tool.handler(ctx, { idOrName: "job-404", id: "job-404" }, run);
    assert.match(gone, /^No job matching "job-404"/);
    assert.equal(ctx.toolFailure, gone);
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

  it("leaves a snapshot that already has Smartsheet reads exactly as approved", async () => {
    const envelope = async () => ["recall_notes", "smartsheet__get_sheet", "smartsheet__list_sheets"];
    const approved = ["recall_notes", "smartsheet__get_sheet"];
    assert.deepEqual(await jobAllowedTools({ allowedTools: approved }, envelope), approved);
  });
});
