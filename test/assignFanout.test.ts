import "./setup";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { DefaultAzureCredential } from "@azure/identity";
import type { CloudAdapter } from "botbuilder";
import type { Container } from "@azure/cosmos";
import { initDeliveryContext } from "../src/channels/deliveryContext";
import type { OrgPerson } from "../src/org/types";
import { useCosmosContainerForTests } from "../src/services/cosmos";
import { notifyOwnerCard } from "../src/work/fanout";
import type { WorkAssignment } from "../src/work/types";

const person = {
  id: "per-val",
  kind: "person",
  displayName: "Valerie Moraru",
  entraId: "owner-id",
  aliases: [],
  status: "active",
} as unknown as OrgPerson;

const work = {
  id: "wrk-1",
  title: "Review the generator warranty",
  requesterUserId: "req-id",
  destinations: [],
} as unknown as WorkAssignment;

describe("assignee card without a stored Teams reference", () => {
  let urls: string[] = [];
  let botSends = 0;
  const realFetch = globalThis.fetch;
  const env = ["FOLLOWTHROUGH_TEAM_ID", "FOLLOWTHROUGH_CHANNEL_ID", "FOLLOWTHROUGH_MAIL_FROM"] as const;

  before(() => {
    mock.method(DefaultAzureCredential.prototype, "getToken", async () => ({
      token: "app-token",
      expiresOnTimestamp: Date.now() + 3_600_000,
    }));
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      const body = url.includes("/users/owner-id?") ? { mail: "val@example.test" } : { id: "msg-1" };
      return new Response(url.endsWith("/sendMail") ? "" : JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    initDeliveryContext(
      {
        async continueConversationAsync() {
          botSends++;
        },
      } as unknown as CloudAdapter,
      "bot-app"
    );
    useCosmosContainerForTests(
      () =>
        ({
          item: () => ({
            read: async () => {
              throw Object.assign(new Error("not found"), { code: 404 });
            },
          }),
        }) as unknown as Container
    );
  });
  after(() => {
    globalThis.fetch = realFetch;
    mock.restoreAll();
    useCosmosContainerForTests(undefined);
    for (const key of env) delete process.env[key];
  });
  beforeEach(() => {
    urls = [];
    botSends = 0;
    for (const key of env) delete process.env[key];
  });

  it("falls through to the channel card without creating a Graph chat", async () => {
    process.env.FOLLOWTHROUGH_TEAM_ID = "team-1";
    process.env.FOLLOWTHROUGH_CHANNEL_ID = "chan-1";
    const dest = await notifyOwnerCard(person, work);
    assert.deepEqual(dest, { kind: "teams", extra: "channel", id: "msg-1" });
    assert.equal(botSends, 0);
    assert.deepEqual(urls, ["https://graph.microsoft.com/v1.0/teams/team-1/channels/chan-1/messages"]);
  });

  it("falls through to mail when no channel is configured", async () => {
    process.env.FOLLOWTHROUGH_MAIL_FROM = "taskbrain@example.test";
    const dest = await notifyOwnerCard(person, work);
    assert.deepEqual(dest, { kind: "email" });
    assert.ok(urls.length > 0);
    assert.ok(urls.every((url) => !url.includes("/chats")), urls.join("\n"));
  });

  it("reports undelivered without any Graph call when nothing else is configured", async () => {
    const dest = await notifyOwnerCard(person, work);
    assert.deepEqual(dest, { kind: "teams", error: "undelivered" });
    assert.deepEqual(urls, []);
  });
});
