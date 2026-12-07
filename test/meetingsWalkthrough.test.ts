import "./setup";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Container } from "@azure/cosmos";
import {
  canViewMeetings,
  ensureMeetingViewerAccess,
  setViewerDirectoryLoaderForTests,
  syncMeetingViewersFromDirectory,
} from "../src/meetings/access";
import { pickMeetingForActions, pickTranscriptForActions } from "../src/meetings/actions";
import { listFollowThrough, parseMeetingDateRange, recallMeetings } from "../src/meetings/recall";
import { buildMeetingSearchQuery } from "../src/meetings/store";
import type { CommitmentDoc, MeetingDoc, TranscriptAvailabilityDoc } from "../src/meetings/types";
import { useCosmosContainerForTests } from "../src/services/cosmos";
import type { OrgDoc, OrgPerson, OrgRole } from "../src/org/types";

const VIEWER = "entra-teddy";
const STAFF = "entra-steven";
const STAMP = "2026-12-01T00:00:00Z";

function person(id: string, displayName: string, entraId: string, title?: string): OrgPerson {
  return { id, kind: "person", displayName, entraId, title, aliases: [], mandate: "", status: "active", createdAt: STAMP, updatedAt: STAMP };
}

const viewerRole: OrgRole = {
  id: "rol-teddy-viewer",
  kind: "role",
  personId: "per-teddy-kang",
  title: "Meeting viewer",
  mandate: "",
  status: "active",
  createdAt: STAMP,
  updatedAt: STAMP,
};
const orgDocs: OrgDoc[] = [
  person("per-teddy-kang", "Teddy Kang", VIEWER, "SVP Operations"),
  person("per-steven-miller", "Steven Miller", STAFF),
  viewerRole,
];

function commitment(over: Partial<CommitmentDoc> & Pick<CommitmentDoc, "id" | "ownerKey" | "ownerName" | "text">): CommitmentDoc {
  return { status: "open", sourceMeetingId: "m1", sourceTitle: "Ops sync", createdAt: STAMP, updatedAt: STAMP, ...over };
}

const commitments: CommitmentDoc[] = [
  commitment({ id: "c-steven-person", ownerKey: "person:per-steven-miller", ownerName: "Steven Miller", personId: "per-steven-miller", text: "Restock the parts depot" }),
  commitment({ id: "c-steven-entra", ownerKey: STAFF, ownerName: "Steve M", ownerId: STAFF, text: "Send the SLA report" }),
  commitment({ id: "c-teddy", ownerKey: "person:per-teddy-kang", ownerName: "Teddy Kang", personId: "per-teddy-kang", text: "Approve the hiring plan" }),
];

function fakeCosmos(counts: { orgReads: number }): (name: string) => Container {
  return ((name: string) => ({
    items: {
      query(spec: { query: string; parameters?: { name: string; value: unknown }[] }) {
        return {
          async fetchAll() {
            if (name === "org") {
              counts.orgReads++;
              const kind = spec.parameters?.find((p) => p.name === "@k")?.value;
              return { resources: orgDocs.filter((d) => d.kind === kind) };
            }
            if (name === "commitments") return { resources: commitments.filter((c) => c.status === "open") };
            return { resources: [] };
          },
        };
      },
    },
  })) as unknown as (name: string) => Container;
}

function resetViewers(): void {
  syncMeetingViewersFromDirectory({ people: [], roles: [] });
  setViewerDirectoryLoaderForTests(undefined);
}

describe("meeting viewer access on a cold worker", () => {
  beforeEach(resetViewers);
  afterEach(() => {
    resetViewers();
    useCosmosContainerForTests(undefined);
  });

  it("reads the org directory once before deciding, then answers from the cache", async () => {
    let loads = 0;
    setViewerDirectoryLoaderForTests(async () => {
      loads++;
      syncMeetingViewersFromDirectory({ people: orgDocs.filter((d): d is OrgPerson => d.kind === "person"), roles: [viewerRole] });
    });
    assert.equal(canViewMeetings(VIEWER), false);
    assert.equal(await ensureMeetingViewerAccess(VIEWER), true);
    assert.equal(await ensureMeetingViewerAccess(STAFF), false);
    assert.equal(await ensureMeetingViewerAccess(STAFF), false);
    assert.equal(loads, 1);
  });

  it("shares one load across concurrent checks and does not cache a failed read", async () => {
    let loads = 0;
    setViewerDirectoryLoaderForTests(async () => {
      loads++;
      throw new Error("cosmos down");
    });
    const results = await Promise.all([ensureMeetingViewerAccess(VIEWER), ensureMeetingViewerAccess(VIEWER)]);
    assert.deepEqual(results, [false, false]);
    assert.equal(loads, 1);
    assert.equal(await ensureMeetingViewerAccess(VIEWER), false);
    assert.equal(loads, 2);
  });

  it("grants an org Meeting viewer through the real org store loader", async () => {
    const counts = { orgReads: 0 };
    useCosmosContainerForTests(fakeCosmos(counts));
    const out = await listFollowThrough(VIEWER);
    assert.match(out, /Restock the parts depot/);
    assert.match(out, /Approve the hiring plan/);
    assert.ok(counts.orgReads > 0);
  });
});

describe("listing my own commitments", () => {
  beforeEach(() => {
    resetViewers();
    useCosmosContainerForTests(fakeCosmos({ orgReads: 0 }));
  });
  afterEach(() => {
    resetViewers();
    useCosmosContainerForTests(undefined);
  });

  for (const owner of ["me", "my", "mine", "self", "Myself"]) {
    it(`"${owner}" lists the requester's commitments without viewer access`, async () => {
      const out = await listFollowThrough(STAFF, owner);
      assert.match(out, /Restock the parts depot/);
      assert.match(out, /Send the SLA report/);
      assert.doesNotMatch(out, /Approve the hiring plan/);
    });
  }

  it("still requires viewer access for another owner or everyone", async () => {
    assert.match(await listFollowThrough(STAFF), /limited to designated org operators/);
    assert.match(await listFollowThrough(STAFF, "Teddy"), /limited to designated org operators/);
  });

  it("says so when the requester has nothing open", async () => {
    assert.equal(await listFollowThrough("entra-nobody", "me"), "You have no open commitments.");
  });
});

describe("meeting_actions picks by meeting words, not filler", () => {
  const ask = "What are the action items and due dates from the commissioning meeting?";

  it("matches a stored meeting summary", () => {
    const meetings = [
      { id: "budget", title: "Budget Review", summary: "Forecast review", actions: [], startAt: "2026-12-04T15:00:00Z" },
      { id: "commissioning", title: "Q4 Generator Commissioning Sync", summary: "Startup checklist", actions: [], startAt: "2026-12-01T15:00:00Z" },
    ] as unknown as MeetingDoc[];
    assert.equal(pickMeetingForActions(ask, meetings)?.id, "commissioning");
  });

  it("matches a discovered transcript title", () => {
    const docs = [
      { id: "a", status: "available", titleHint: "Weekly Staff Meeting", createdDateTime: "2026-12-05T15:00:00Z" },
      { id: "b", status: "available", titleHint: "Q4 Generator Commissioning Sync", createdDateTime: "2026-12-01T15:00:00Z" },
    ] as unknown as TranscriptAvailabilityDoc[];
    assert.equal(pickTranscriptForActions(ask, docs)?.id, "b");
  });
});

describe("recall_meetings date filters", () => {
  it("adds startAt bounds to the vector query only when given", () => {
    const plain = buildMeetingSearchQuery([0.1], 6);
    assert.doesNotMatch(plain.query, /WHERE/);
    assert.deepEqual(plain.parameters.map((p) => p.name), ["@k", "@qv"]);

    const both = buildMeetingSearchQuery([0.1], 6, { since: "2026-11-01", until: "2026-11-30" });
    assert.match(both.query, /WHERE c\.startAt >= @since AND c\.startAt <= @until\s+ORDER BY VectorDistance/);
    assert.deepEqual(
      both.parameters.filter((p) => p.name === "@since" || p.name === "@until"),
      [
        // Nov 1 starts on CDT (UTC-5); Nov 30 ends on CST (UTC-6).
        { name: "@since", value: "2026-11-01T05:00:00.000Z" },
        { name: "@until", value: "2026-12-01T05:59:59.999Z" },
      ]
    );

    const sinceOnly = buildMeetingSearchQuery([0.1], 6, { since: "2026-12-01T00:00:00Z" });
    assert.match(sinceOnly.query, /WHERE c\.startAt >= @since\s+ORDER BY/);
    assert.doesNotMatch(sinceOnly.query, /@until/);

    const exactUntil = buildMeetingSearchQuery([0.1], 6, { until: "2026-12-01T12:00:00Z" });
    assert.equal(exactUntil.parameters.find((p) => p.name === "@until")?.value, "2026-12-01T12:00:00.000Z");
  });

  it("reads date-only and offset-less bounds as Central and normalizes datetimes to UTC", () => {
    assert.deepEqual(parseMeetingDateRange("2026-12-08", "2026-12-08"), {
      since: "2026-12-08T06:00:00.000Z",
      until: "2026-12-09T05:59:59.999Z",
    });
    assert.deepEqual(parseMeetingDateRange("2026-12-08T09:00", "2026-12-08T17:30:00-05:00"), {
      since: "2026-12-08T15:00:00.000Z",
      until: "2026-12-08T22:30:00.000Z",
    });
  });

  it("includes a 7 PM Central meeting on the until date and excludes the next evening", () => {
    const { until } = parseMeetingDateRange(undefined, "2026-12-08") as { until: string };
    const sevenPmCentral = "2026-12-09T01:00:00Z";
    const nextDay = "2026-12-10T01:00:00Z";
    assert.ok(Date.parse(sevenPmCentral) <= Date.parse(until));
    assert.ok(Date.parse(nextDay) > Date.parse(until));
    assert.ok(sevenPmCentral.replace("Z", ".000Z") <= until);
  });

  it("validates dates before searching", async () => {
    assert.deepEqual(parseMeetingDateRange(" 2026-11-01 ", ""), { since: "2026-11-01T05:00:00.000Z" });
    assert.deepEqual(parseMeetingDateRange(undefined, "2026-11-30"), { until: "2026-12-01T05:59:59.999Z" });
    assert.deepEqual(parseMeetingDateRange("last week"), { error: "since must be an ISO date such as 2026-12-01." });
    assert.deepEqual(parseMeetingDateRange("2026-13-45"), { error: "since must be an ISO date such as 2026-12-01." });
    assert.deepEqual(parseMeetingDateRange("2026-12-05", "2026-12-01"), { error: "since must be on or before until." });
    const viewer = "bceb24c5-ef85-4301-9ab2-073805d535aa";
    assert.equal(
      await recallMeetings(viewer, "generator", 6, {}, { until: "yesterday" }),
      "until must be an ISO date such as 2026-12-01."
    );
  });
});
