import "./setup";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Container } from "@azure/cosmos";
import { channelPolicy } from "../src/channels/types";
import { useCosmosContainerForTests } from "../src/services/cosmos";
import {
  handleApprovalCommand,
  parkAction,
  toolFailureReason,
  type PendingAction,
} from "../src/services/approvals";
import { resetCapabilityGapNotes } from "../src/services/capabilityGap";
import { GRAPH_NOT_SIGNED_IN } from "../src/services/graphTasks";
import type { AuthorizationContext } from "../src/services/intent";
import {
  dispatch,
  executeApprovedAction,
  nativeToolCatalog,
  operationMetadata,
  type ToolContext,
} from "../src/tools/registry";

const OPERATOR = "4f323599-0df8-47f7-aa01-46dbb211894c";
const KEVIN = "11111111-1111-4111-8111-111111111111";

const docs = new Map<string, Record<string, unknown>>();
const written: string[] = [];
let etag = 0;

const person = (over: Record<string, unknown>) => ({
  kind: "person",
  aliases: [],
  mandate: "",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

function fakeCosmos(): (name: string) => Container {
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
        written.push(name);
        const pk = String(doc.userId ?? doc.personId ?? "");
        const stored = { ...doc, _etag: String(++etag) };
        docs.set(`${name}::${pk}::${String(doc.id)}`, stored);
        return { resource: stored };
      },
      async upsert(doc: Record<string, unknown>) {
        written.push(name);
        const pk = String(doc.userId ?? doc.personId ?? doc.ownerPersonId ?? doc.bucket ?? "");
        const stored = { ...doc, _etag: String(++etag) };
        docs.set(`${name}::${pk}::${String(doc.id)}`, stored);
        return { resource: stored };
      },
      query(spec?: { parameters?: { name: string; value: unknown }[] }) {
        const kind = spec?.parameters?.find((p) => p.name === "@k")?.value;
        const resources = [...docs.entries()]
          .filter(([key, doc]) => key.startsWith(`${name}::`) && (!kind || doc.kind === kind))
          .map(([, doc]) => doc);
        return { fetchAll: async () => ({ resources }) };
      },
    },
  })) as unknown as (name: string) => Container;
}

function auth(): AuthorizationContext {
  return {
    explicit: true,
    confidence: 1,
    channel: channelPolicy("teams", { scope: "private", identity: "canonical", allowActions: true }),
  };
}

function ctx(userId = OPERATOR): ToolContext {
  return { userId, channel: "teams", authorization: auth() };
}

before(() => {
  useCosmosContainerForTests(fakeCosmos());
  docs.set("org::person::p-kevin", person({ id: "p-kevin", displayName: "Kevin Moore", entraId: KEVIN }));
  docs.set("org::person::p-op", person({ id: "p-op", displayName: "Olive Operator", entraId: OPERATOR }));
});
after(() => useCosmosContainerForTests(undefined));

describe("assigning work waits for approval", () => {
  it("classifies assignment and nudges as shared writes and tells the model to assess first", () => {
    assert.equal(operationMetadata("assign_work").effect, "shared_write");
    assert.equal(operationMetadata("nudge_work").effect, "shared_write");
    assert.equal(operationMetadata("complete_work").effect, "shared_write");
    const description = nativeToolCatalog().find((t) => t.name === "assign_work")?.description ?? "";
    assert.match(description, /assess_assignment first/);
    assert.match(description, /fit and capacity summary in your reply/);
  });

  it("parks assign_work with a preview naming the assignee, work, and due date", async () => {
    const turn = ctx();
    const before = written.filter((name) => name === "work").length;
    const preview = await dispatch(turn, "assign_work", {
      owner: KEVIN,
      title: "Ship the Q3 plan",
      due: "2026-12-18T00:00:00Z",
    });
    assert.match(preview, /approve pa-[a-f0-9]{32}/);
    assert.match(preview, /Kevin Moore/);
    assert.match(preview, /Ship the Q3 plan/);
    assert.match(preview, /2026-12-18/);
    assert.equal(turn.pendingApprovals?.length, 1);
    assert.ok(preview.includes(turn.pendingApprovals![0]));
    assert.equal(turn.pendingApprovalMessages?.[0], preview);
    assert.equal(written.filter((name) => name === "work").length, before, "no work written before approval");
  });
});

describe("propose_checkin_updates records its approval on the turn", () => {
  it("pushes the parked id and message onto the context", async () => {
    docs.set("check-ins::p-op::ci-1", {
      id: "ci-1",
      personId: "p-op",
      userId: OPERATOR,
      runId: "r1",
      kind: "individual",
      status: "sent",
      items: [{ source: "work", id: "w-1", title: "Ship the Q3 plan" }],
      askedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      snapshotHash: "h",
      ttl: 100,
    });
    const turn = ctx();
    const reply = await dispatch(turn, "propose_checkin_updates", {
      checkInId: "ci-1",
      updates: [{ source: "work", id: "w-1", status: "done" }],
    });
    const id = reply.match(/approve (pa-[a-f0-9]{32})/)?.[1];
    assert.ok(id, reply);
    assert.deepEqual(turn.pendingApprovals, [id]);
    assert.deepEqual(turn.pendingApprovalMessages, [reply]);
  });
});

describe("approval commands", () => {
  it("accepts an upper-case id and finds the stored action", async () => {
    const id = await parkAction(OPERATOR, "search_my_calendar", {}, { authorization: auth(), effect: "shared_write" });
    let ran = false;
    const reply = await handleApprovalCommand(OPERATOR, `Approve ${id.toUpperCase()}`, auth().channel, async () => {
      ran = true;
      return "done";
    });
    assert.equal(ran, true);
    assert.match(reply ?? "", /^Approved and executed/);
  });

  it("recognizes known tool failure text and nothing else", () => {
    for (const text of [
      "NOT_ALLOWED: nope",
      "INVALID_ARGUMENTS: bad",
      "Tool assign_work failed: boom",
      'No job matching "x".',
      "No matching open work item.",
      'No org person matching "Zed". Add them on /admin/org first.',
      "Microsoft 365 sign-in is required.",
    ]) {
      assert.ok(toolFailureReason(text), text);
    }
    for (const text of [
      "Assigned work-1 to Kevin Moore: Ship it. Destinations: teams.",
      'Cancelled "Weekly digest".',
      "Completed work-1: No matching open work item for lunch",
    ]) {
      assert.equal(toolFailureReason(text), undefined, text);
    }
  });

  for (const failure of [
    "NOT_ALLOWED: send_mail is outside this job's approved tool envelope.",
    "Tool assign_work failed: graph 403",
    'No job matching "weekly".',
  ]) {
    it(`reports "${failure.slice(0, 24)}…" honestly and marks the action failed`, async () => {
      const id = await parkAction(OPERATOR, "cancel_job", { id: "x" }, { authorization: auth(), effect: "shared_write" });
      const reply = await handleApprovalCommand(OPERATOR, `approve ${id}`, auth().channel, async () => failure);
      assert.doesNotMatch(reply ?? "", /Approved and executed/);
      assert.match(reply ?? "", /did not complete/);
      assert.ok((reply ?? "").includes(failure));
      assert.equal((docs.get(`pending::${OPERATOR}::${id}`) as PendingAction).status, "failed");
      const again = await handleApprovalCommand(OPERATOR, `approve ${id}`, auth().channel, async () => "ran twice");
      assert.match(again ?? "", /No pending action/);
    });
  }

  it("reports a thrown execution error as not completed", async () => {
    const id = await parkAction(OPERATOR, "cancel_job", {}, { authorization: auth(), effect: "shared_write" });
    const reply = await handleApprovalCommand(OPERATOR, `approve ${id}`, auth().channel, async () => {
      throw new Error("db down");
    });
    assert.match(reply ?? "", /did not complete: db down/);
    assert.equal((docs.get(`pending::${OPERATOR}::${id}`) as PendingAction).status, "failed");
  });

  it("still reports success when only the final audit write fails", async () => {
    const id = await parkAction(OPERATOR, "cancel_job", {}, { authorization: auth(), effect: "shared_write" });
    const base = fakeCosmos();
    useCosmosContainerForTests(((name: string) => {
      const container = base(name);
      return {
        ...container,
        item(itemId: string, pk: string) {
          const item = container.item(itemId, pk);
          return {
            read: item.read,
            async replace(doc: Record<string, unknown>) {
              if (doc.status === "approved") throw new Error("cosmos 503");
              return item.replace(doc as never);
            },
          };
        },
      };
    }) as unknown as (name: string) => Container);
    try {
      const reply = await handleApprovalCommand(OPERATOR, `approve ${id}`, auth().channel, async () => 'Cancelled "x".');
      assert.match(reply ?? "", /^Approved and executed cancel_job/);
      assert.equal((docs.get(`pending::${OPERATOR}::${id}`) as PendingAction).status, "executing");
    } finally {
      useCosmosContainerForTests(base);
    }
  });

  it("treats a Microsoft sign-in gap from an approved tool as a failure", async () => {
    resetCapabilityGapNotes();
    const id = await parkAction(OPERATOR, "search_my_calendar", { attendee: "Joe" }, {
      authorization: auth(),
      effect: "shared_write",
    });
    const reply = await handleApprovalCommand(OPERATOR, `approve ${id}`, auth().channel, (action, current) =>
      executeApprovedAction(action, current, {
        channel: "teams",
        getGraphToken: async () => {
          throw new Error(GRAPH_NOT_SIGNED_IN);
        },
      })
    );
    assert.doesNotMatch(reply ?? "", /Approved and executed/);
    assert.match(reply ?? "", /did not complete/);
    assert.match(reply ?? "", /sign in once in Teams/);
    assert.equal((docs.get(`pending::${OPERATOR}::${id}`) as PendingAction).status, "failed");
  });
});
