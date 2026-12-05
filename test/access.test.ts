import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "restify";
import { checkDashboardAccess, dashboardPrincipal } from "../src/admin/access";

function encodeClaims(roles: string[]): string {
  const claims = roles.map((val) => ({ typ: "roles", val }));
  return Buffer.from(JSON.stringify({ claims }), "utf8").toString("base64");
}

function fakeRequest(headers: Record<string, string>): Request {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { header: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
}

function fakeResponse() {
  const sent: { status: number; body: unknown }[] = [];
  const res = {
    send: (status: number, body: unknown) => {
      sent.push({ status, body });
    },
  } as unknown as Response;
  return { res, sent };
}

describe("dashboard access", () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.WEBSITE_INSTANCE_ID;
    delete process.env.WEBSITE_INSTANCE_ID;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.WEBSITE_INSTANCE_ID;
    else process.env.WEBSITE_INSTANCE_ID = saved;
  });

  it("parses the Easy Auth principal and keeps only dashboard roles", () => {
    const principal = dashboardPrincipal(
      fakeRequest({
        "x-ms-client-principal-id": "user-1",
        "x-ms-client-principal-name": "Ada",
        "x-ms-client-principal": encodeClaims(["Reader", "Contributor", "Admin"]),
      })
    );
    assert.deepEqual(principal, { id: "user-1", name: "Ada", roles: ["Reader", "Admin"] });
  });

  it("is open locally when enforcement is off", () => {
    const { res, sent } = fakeResponse();
    const actor = checkDashboardAccess(fakeRequest({}), res, { need: "admin", json: false, denied: "no" });
    assert.equal(actor, "local");
    assert.equal(sent.length, 0);
  });

  it("requires a principal when enforced", () => {
    process.env.WEBSITE_INSTANCE_ID = "instance";
    const { res, sent } = fakeResponse();
    const actor = checkDashboardAccess(fakeRequest({}), res, { need: "read", json: true, denied: "no" });
    assert.equal(actor, undefined);
    assert.deepEqual(sent, [{ status: 401, body: { error: "sign in required" } }]);
  });

  it("lets Readers read but not admin", () => {
    process.env.WEBSITE_INSTANCE_ID = "instance";
    const headers = {
      "x-ms-client-principal-id": "reader-1",
      "x-ms-client-principal": encodeClaims(["Reader"]),
    };

    const read = fakeResponse();
    assert.notEqual(checkDashboardAccess(fakeRequest(headers), read.res, { need: "read", json: false, denied: "nope" }), undefined);
    assert.equal(read.sent.length, 0);

    const admin = fakeResponse();
    assert.equal(
      checkDashboardAccess(fakeRequest(headers), admin.res, { need: "admin", json: false, denied: "admin only" }),
      undefined
    );
    assert.deepEqual(admin.sent, [{ status: 403, body: "admin only" }]);
  });

  it("refuses a signed-in user with no dashboard role", () => {
    process.env.WEBSITE_INSTANCE_ID = "instance";
    const { res, sent } = fakeResponse();
    const actor = checkDashboardAccess(
      fakeRequest({
        "x-ms-client-principal-id": "guest",
        "x-ms-client-principal": encodeClaims(["Contributor"]),
      }),
      res,
      { need: "read", json: false, denied: "Admin or Reader app role required" }
    );
    assert.equal(actor, undefined);
    assert.deepEqual(sent, [{ status: 403, body: "Admin or Reader app role required" }]);
  });

  it("admits an Admin for admin surfaces", () => {
    process.env.WEBSITE_INSTANCE_ID = "instance";
    const { res, sent } = fakeResponse();
    const actor = checkDashboardAccess(
      fakeRequest({
        "x-ms-client-principal-id": "admin-1",
        "x-ms-client-principal": encodeClaims(["Admin"]),
      }),
      res,
      { need: "admin", json: true, denied: "no" }
    );
    assert.equal(typeof actor, "object");
    assert.equal(sent.length, 0);
  });
});
