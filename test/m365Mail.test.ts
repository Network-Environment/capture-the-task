import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMailDraft,
  searchMyMail,
  searchSharedMail,
  sendMail,
  validRecipient,
} from "../src/services/graphMailbox";
import { formatMailbox } from "../src/services/graphFormat";
import { m365Tools } from "../src/tools/native/m365";
import type { ToolContext } from "../src/tools/types";

type Call = { url: string; method: string; body?: string };

function recorder(respond: (url: string) => unknown, calls: Call[] = []) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? String(init.body) : undefined });
    return new Response(JSON.stringify(respond(String(url))), { status: 200 });
  }) as typeof fetch;
}

function searchParam(url: string): string {
  return new URL(url).searchParams.get("$search") ?? "";
}

const messages = [
  { id: "old", subject: "Old", receivedDateTime: "2026-01-01T12:00:00Z", from: { emailAddress: { name: "Morgan", address: "morgan@example.com" } } },
  { id: "new", subject: "New", receivedDateTime: "2026-11-01T12:00:00Z", from: { emailAddress: { address: "bare@example.com" } } },
  { id: "mid", subject: "Mid", receivedDateTime: "2026-06-01T12:00:00Z", from: { emailAddress: { name: "Pat" } } },
];

describe("mail search query and order", () => {
  it("sends the whole query in double quotes, over-fetches, and returns newest first trimmed to limit", async () => {
    const calls: Call[] = [];
    const result = await searchMyMail("t", "from:Morgan commissioning", 2, recorder(() => ({ value: messages }), calls));
    assert.equal(searchParam(calls[0].url), '"from:Morgan commissioning"');
    assert.match(calls[0].url, /\$top=25/);
    assert.doesNotMatch(calls[0].url, /\$orderby/);
    const ids = [...result.matchAll(/Id: (\S+)/g)].map((match) => match[1]);
    assert.deepEqual(ids, ["new", "mid"]);
  });

  it("escapes embedded double quotes and backslashes inside the quoted query", async () => {
    const calls: Call[] = [];
    const fetchImpl = recorder(() => ({ value: [] }), calls);
    await searchMyMail("t", 'subject:"site visit" Morgan', 5, fetchImpl);
    await searchMyMail("t", 'Morgan "commissioning', 5, fetchImpl);
    await searchMyMail("t", "path C:\\temp", 5, fetchImpl);
    assert.equal(searchParam(calls[0].url), '"subject:\\"site visit\\" Morgan"');
    assert.equal(searchParam(calls[1].url), '"Morgan \\"commissioning"');
    assert.equal(searchParam(calls[2].url), '"path C:\\\\temp"');
  });

  it("does not call Graph for a blank query", async () => {
    const calls: Call[] = [];
    const result = await searchMyMail("t", "   ", 5, recorder(() => ({ value: [] }), calls));
    assert.equal(calls.length, 0);
    assert.match(result, /empty/);
  });

  it("applies the same query and order to the shared mailbox", async () => {
    const prior = process.env.SHARED_MAILBOX;
    process.env.SHARED_MAILBOX = "shared@example.com";
    const calls: Call[] = [];
    try {
      const result = await searchSharedMail("t", "from:Morgan", 10, recorder(() => ({ value: messages }), calls));
      assert.match(calls[0].url, /\/users\/shared%40example.com\/messages/);
      assert.equal(searchParam(calls[0].url), '"from:Morgan"');
      assert.match(calls[0].url, /\$top=25/);
      assert.ok(result.indexOf("Id: new") < result.indexOf("Id: mid"));
      assert.ok(result.indexOf("Id: mid") < result.indexOf("Id: old"));
    } finally {
      if (prior === undefined) delete process.env.SHARED_MAILBOX;
      else process.env.SHARED_MAILBOX = prior;
    }
  });

  it("shows From as Name <address> when both exist", async () => {
    const result = await searchMyMail("t", "x", 10, recorder(() => ({ value: messages })));
    assert.match(result, /From: Morgan <morgan@example.com>/);
    assert.match(result, /From: bare@example.com/);
    assert.match(result, /From: Pat\n/);
  });
});

describe("formatMailbox", () => {
  it("combines name and address only when both exist and differ", () => {
    assert.equal(formatMailbox({ name: "Adam", address: "adam@example.com" }), "Adam <adam@example.com>");
    assert.equal(formatMailbox({ name: "adam@example.com", address: "adam@example.com" }), "adam@example.com");
    assert.equal(formatMailbox({ address: "a@example.com" }), "a@example.com");
    assert.equal(formatMailbox(undefined), "");
  });
});

describe("mail to me", () => {
  const profile = (mail: string | null, upn = "upn@example.com") => (url: string) =>
    url.includes("/me?") ? { mail, userPrincipalName: upn } : { id: "draft-1" };

  it("accepts me, self, and myself before resolution", () => {
    for (const value of ["me", "Self", " myself "]) assert.equal(validRecipient(value), true);
    assert.equal(validRecipient("someone"), false);
  });

  it("resolves me on send_mail from /me mail", async () => {
    const calls: Call[] = [];
    const result = await sendMail("t", { to: "me", subject: "Notes", body: "Here." }, recorder(profile("req@example.com"), calls));
    assert.match(calls[0].url, /\/me\?\$select=mail,userPrincipalName$/);
    assert.match(calls[1].url, /\/me\/sendMail$/);
    assert.match(calls[1].body ?? "", /req@example.com/);
    assert.match(result, /to req@example.com/);
  });

  it("falls back to userPrincipalName for a draft to myself", async () => {
    const calls: Call[] = [];
    const result = await createMailDraft(
      "t",
      { to: "myself", subject: "Notes", body: "Here." },
      recorder(profile(null), calls)
    );
    assert.match(calls[1].body ?? "", /upn@example.com/);
    assert.match(result, /draft-1/);
  });

  it("does not send when the requester's address cannot be found", async () => {
    const calls: Call[] = [];
    const result = await sendMail("t", { to: "me", subject: "Notes", body: "Here." }, recorder(profile(null, ""), calls));
    assert.equal(calls.length, 1);
    assert.match(result, /own email address/);
  });

  it("does not look up the profile for a normal address", async () => {
    const calls: Call[] = [];
    await sendMail("t", { to: "pat@example.com", subject: "S", body: "B" }, recorder(() => ({}), calls));
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/me\/sendMail$/);
  });
});

describe("send_mail tool schema", () => {
  const tool = m365Tools.find((item) => item.definition.function.name === "send_mail")!;
  const params = tool.definition.function.parameters as { properties: Record<string, unknown>; required?: string[] };

  it("offers both the draft and new-message paths without requiring either", () => {
    assert.ok(params.properties.draftId);
    assert.ok(params.properties.to);
    assert.equal(params.required, undefined);
  });

  it("rejects missing arguments before asking for a token", async () => {
    let tokenAsked = false;
    const ctx = { userId: "u", getGraphToken: async () => ((tokenAsked = true), "t") } as ToolContext;
    const result = await tool.handler(ctx, { to: "me", subject: "S" });
    assert.match(String(result), /draftId, or to, subject, and body/);
    assert.equal(tokenAsked, false);
  });

  it("mentions me and from: KQL in the mail tool descriptions", () => {
    const text = (name: string) =>
      JSON.stringify(m365Tools.find((item) => item.definition.function.name === name)!.definition).replace(/\\"/g, '"');
    assert.match(text("send_mail"), /"me"/);
    assert.match(text("create_mail_draft"), /"me"/);
    assert.match(text("search_my_mail"), /from:/);
    assert.match(text("search_shared_mail"), /from:/);
  });
});
