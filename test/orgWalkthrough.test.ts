import "./setup";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Container } from "@azure/cosmos";
import { setViewerDirectoryLoaderForTests, syncMeetingViewersFromDirectory } from "../src/meetings/access";
import { peopleInScope } from "../src/org/followthrough";
import { parseOrgSeed, planOrgImport } from "../src/org/import";
import { findUnit, isSelfReference, normalizeTeamName, searchOrgDirectory, unitMembers } from "../src/org/resolve";
import { listOrgWorkload, lookupOrg } from "../src/org/store";
import type { OrgDirectory, OrgPerson, OrgRole, OrgUnit } from "../src/org/types";
import { useCosmosContainerForTests } from "../src/services/cosmos";

const VIEWER = "entra-teddy";

function sampleDirectory(): OrgDirectory {
  const seed = parseOrgSeed(
    JSON.parse(readFileSync(resolve(process.cwd(), "data/org/ryalto-org-lite.json"), "utf8"))
  );
  const plan = planOrgImport(
    seed,
    { units: [], people: [], roles: [] },
    [
      { id: VIEWER, displayName: "Teddy Kang" },
      { id: "entra-val", displayName: "Valerie Moraru" },
    ],
    "2026-12-01T00:00:00Z"
  );
  assert.deepEqual(plan.conflicts, []);
  const viewerRole: OrgRole = {
    id: "rol-teddy-viewer",
    kind: "role",
    personId: "per-teddy-kang",
    title: "Meeting viewer",
    mandate: "",
    status: "active",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
  };
  return {
    units: plan.writes.filter((row): row is OrgUnit => row.kind === "unit"),
    people: plan.writes.filter((row): row is OrgPerson => row.kind === "person"),
    roles: [...plan.writes.filter((row): row is OrgRole => row.kind === "role"), viewerRole],
  };
}

const dir = sampleDirectory();
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

describe("directory teams", () => {
  it("drops a trailing team, group, or department", () => {
    assert.equal(normalizeTeamName("the Admin Support team"), "admin support");
    assert.equal(normalizeTeamName("Engineering Department"), "engineering");
    assert.equal(normalizeTeamName("Marketing group"), "marketing");
    assert.equal(normalizeTeamName("Service"), "service");
  });

  it("finds a unit by id, normalized name, or a unique word prefix", () => {
    assert.equal(findUnit(dir.units, "Admin Support team").unit?.id, "unt-admin-netenv");
    assert.equal(findUnit(dir.units, "unt-gra").unit?.id, "unt-gra");
    assert.equal(findUnit(dir.units, "operations").unit?.id, "unt-operations");
    assert.equal(findUnit(dir.units, "growth team").unit?.id, "unt-operations-growth");
    const admin = findUnit(dir.units, "admin");
    assert.equal(admin.unit, undefined);
    assert.deepEqual(ids(admin.ambiguous), ["unt-admin-netenv", "unt-admin-ryalto"]);
    assert.deepEqual(findUnit(dir.units, "moon base"), { ambiguous: [] });
  });

  it("does not resolve short or mid-word fragments", () => {
    const at = (id: string, name: string): OrgUnit => ({
      id,
      kind: "unit",
      name,
      purpose: "",
      status: "active",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    const units = [at("unt-fac", "Facilities"), at("unt-adm", "Administration"), at("unt-it", "IT")];
    assert.deepEqual(findUnit(units.slice(0, 2), "it"), { ambiguous: [] });
    assert.deepEqual(findUnit(units.slice(0, 2), "ad"), { ambiguous: [] });
    assert.equal(findUnit(units, "it").unit?.id, "unt-it");
    assert.deepEqual(findUnit(units, "ties"), { ambiguous: [] });
    assert.equal(findUnit(units, "admin").unit?.id, "unt-adm");
    assert.equal(findUnit(units, "facil team").unit?.id, "unt-fac");
  });
});

describe("self references", () => {
  it("names the requester for me, my, mine, self, myself, and my account", () => {
    for (const text of ["me", "My", "mine", "self", " myself ", "my account", "my org account"]) {
      assert.equal(isSelfReference(text), true, text);
    }
    for (const text of ["", "meg", "my team", "Val", "myself and Val"]) {
      assert.equal(isSelfReference(text), false, text);
    }
  });

  it("counts role holders as team members", () => {
    assert.deepEqual(ids(unitMembers(dir, "unt-gra")), [
      "per-cato-johnson",
      "per-saul-hernandez",
      "per-valerie-moraru",
    ]);
    assert.deepEqual(ids(peopleInScope(dir, { kind: "team", unitId: "unt-gra" })), ids(unitMembers(dir, "unt-gra")));
  });
});

describe("token-aware directory search", () => {
  it("finds Valerie by alias with or without question words", () => {
    for (const query of ["Val", "Val supposed to own", "What is Val supposed to own?"]) {
      assert.equal(searchOrgDirectory(dir, query).people[0]?.id, "per-valerie-moraru", query);
    }
  });

  it("ranks exact name matches ahead of mandate matches", () => {
    const hits = searchOrgDirectory(dir, "Who is Kristoffer?");
    assert.equal(hits.people[0]?.id, "per-kristoffer-anderson");
    const budget = searchOrgDirectory(dir, "who owns budgets");
    assert.ok(budget.people.some((p) => p.id === "per-raffy-ohannesian"));
  });

  it("returns nothing for stopwords alone", () => {
    assert.deepEqual(searchOrgDirectory(dir, "who is the"), { people: [], units: [], roles: [], unitMembers: {} });
  });

  it("returns a team with its members", () => {
    const hits = searchOrgDirectory(dir, "Who is on the Engineering team?");
    assert.equal(hits.units[0]?.id, "unt-engineering-netenv");
    assert.deepEqual(ids(hits.unitMembers["unt-engineering-netenv"] ?? []), ["per-audi-rattanawelu"]);
  });
});

describe("org tools on a cold worker", () => {
  before(() => {
    syncMeetingViewersFromDirectory({ people: [], roles: [] });
    setViewerDirectoryLoaderForTests(undefined);
    useCosmosContainerForTests(((name: string) => ({
      items: {
        query(spec: { parameters?: { name: string; value: unknown }[] }) {
          return {
            async fetchAll() {
              if (name !== "org") return { resources: [] };
              const kind = spec.parameters?.find((p) => p.name === "@k")?.value;
              const rows = kind === "unit" ? dir.units : kind === "person" ? dir.people : dir.roles;
              return { resources: [...rows] };
            },
          };
        },
      },
    })) as unknown as (name: string) => Container);
  });
  after(() => {
    useCosmosContainerForTests(undefined);
    syncMeetingViewersFromDirectory({ people: [], roles: [] });
    setViewerDirectoryLoaderForTests(undefined);
  });

  it("lookup_org lists members under the team", async () => {
    const out = await lookupOrg(VIEWER, "Admin Support team");
    assert.match(out, /^Team Admin Support under Network Environments\. .*Members: Sheena Barton\./m);
    const gra = await lookupOrg(VIEWER, "GRA team");
    assert.match(gra, /Team GRA .*Members: .*Cato Johnson \(VP Operations\).*Valerie Moraru/);
  });

  it("lookup_org answers a question about Val", async () => {
    const out = await lookupOrg(VIEWER, "What is Val supposed to own?");
    assert.match(out.split("\n")[0] ?? "", /^Valerie Moraru/);
  });

  it("list_org_workload resolves team names the same way", async () => {
    const team = await listOrgWorkload(VIEWER, { team: "Admin Support team" });
    assert.match(team, /^Sheena Barton: 0 open/);
    const gra = await listOrgWorkload(VIEWER, { team: "gra" });
    assert.match(gra, /Valerie Moraru: 0 open/);
    assert.match(await listOrgWorkload(VIEWER, { team: "admin" }), /Several org teams match "admin": .*Say which one\./);
    assert.equal(await listOrgWorkload(VIEWER, { team: "moon base" }), 'No org team matching "moon base".');
  });

  it("still denies a non-viewer", async () => {
    assert.match(await lookupOrg("entra-val", "Val"), /limited to designated org operators/);
  });
});
