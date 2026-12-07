import "./setup";
import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import type { CloudAdapter } from "botbuilder";
import type { Container } from "@azure/cosmos";
import { deliver, setSendIMessageForTests } from "../src/channels/deliver";
import { initDeliveryContext } from "../src/channels/deliveryContext";
import type { StoredRef } from "../src/services/conversations";
import { useCosmosContainerForTests } from "../src/services/cosmos";

const teamsRef = (conversationId: string): StoredRef => ({
  channel: "teams",
  teamsRef: { conversation: { id: conversationId } as never, serviceUrl: "https://smba.test/" },
});

let refs: Record<string, StoredRef> = {};
let failing = new Set<string>();
let teamsSends: string[] = [];
let imessageSends: string[] = [];

const adapter = {
  async continueConversationAsync(
    _appId: string,
    ref: { conversation?: { id?: string } },
    logic: (ctx: { sendActivity: (text: string) => Promise<void> }) => Promise<void>
  ) {
    const id = ref.conversation?.id ?? "";
    teamsSends.push(id);
    if (failing.has(id)) throw new Error("403 bot not in conversation");
    await logic({ async sendActivity() {} });
  },
} as unknown as CloudAdapter;

describe("deliver to a preferred Teams reference", () => {
  delete process.env.DELIVERY_GATEWAY_URL;
  initDeliveryContext(adapter, "bot-app");
  useCosmosContainerForTests(
    () =>
      ({
        item: (id: string) => ({
          read: async () => {
            const key = id.split(":").pop() ?? "";
            if (!refs[key]) throw Object.assign(new Error("not found"), { code: 404 });
            return { resource: refs[key] };
          },
        }),
      }) as unknown as Container
  );
  setSendIMessageForTests(async (userId) => {
    imessageSends.push(userId);
    return true;
  });
  after(() => {
    useCosmosContainerForTests(undefined);
    setSendIMessageForTests(undefined);
  });
  beforeEach(() => {
    refs = {};
    failing = new Set();
    teamsSends = [];
    imessageSends = [];
  });

  it("sends once when the saved reference still works", async () => {
    refs = { teams: teamsRef("current"), latest: teamsRef("current") };
    assert.equal(await deliver("u1", "Job done", teamsRef("saved")), true);
    assert.deepEqual(teamsSends, ["saved"]);
  });

  it("retries once with the user's current Teams reference when the saved one is stale", async () => {
    refs = { teams: teamsRef("current"), latest: teamsRef("current") };
    failing.add("saved");
    assert.equal(await deliver("u1", "Job done", teamsRef("saved")), true);
    assert.deepEqual(teamsSends, ["saved", "current"]);
    assert.deepEqual(imessageSends, []);
  });

  it("does not resend to the same conversation, then falls back to iMessage", async () => {
    refs = {
      teams: teamsRef("saved"),
      latest: { channel: "imessage", phone: "+15555550100" },
    };
    failing.add("saved");
    assert.equal(await deliver("u1", "Job **done**", teamsRef("saved")), true);
    assert.deepEqual(teamsSends, ["saved"]);
    assert.deepEqual(imessageSends, ["u1"]);
  });

  it("falls back to iMessage when the current Teams reference also fails", async () => {
    refs = {
      teams: teamsRef("current"),
      latest: { channel: "imessage", phone: "+15555550100" },
    };
    failing = new Set(["saved", "current"]);
    assert.equal(await deliver("u1", "Job done", teamsRef("saved")), true);
    assert.deepEqual(teamsSends, ["saved", "current"]);
    assert.deepEqual(imessageSends, ["u1"]);
  });

  it("reports undelivered when no other route exists", async () => {
    refs = { teams: teamsRef("current"), latest: teamsRef("current") };
    failing = new Set(["saved", "current"]);
    assert.equal(await deliver("u1", "Job done", teamsRef("saved")), false);
    assert.deepEqual(teamsSends, ["saved", "current"]);
  });
});
