import "./setup";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { CloudAdapter } from "botbuilder";
import type { Container } from "@azure/cosmos";
import { isGraphSignInFailure } from "../src/services/capabilityGap";
import { useCosmosContainerForTests } from "../src/services/cosmos";
import { GraphSignInRequired, graphAccessForUser } from "../src/services/graphTasks";

describe("Graph sign-in failure detection", () => {
  it("treats an expired or rejected delegated token as sign-in required", () => {
    for (const message of [
      'Graph mail 401: {"error":{"code":"InvalidAuthenticationToken","message":"Access token has expired or is not yet valid."}}',
      "Microsoft 365 lookup failed: Graph calendar 401: Unauthorized",
      "Outlook calendar lookup failed: Graph calendar 401: ",
      "Graph files 401: Unauthorized",
      "graph lists: 401",
      "graph create task: 401",
      "InvalidAuthenticationToken",
      "Access token has expired",
    ]) {
      assert.equal(isGraphSignInFailure(message), true, message);
    }
  });

  it("leaves other Graph failures alone", () => {
    for (const message of [
      "Graph mail 403: ErrorAccessDenied",
      "Graph calendar 404: not found",
      "Graph files 500: 401 retries exhausted",
      "graph lists: 429",
      "Invalid calendar date: 401",
    ]) {
      assert.equal(isGraphSignInFailure(message), false, message);
    }
  });
});

type Seen = { continued: number; cards: number; signInResource: number };

function harness(token: string | undefined) {
  const seen: Seen = { continued: 0, cards: 0, signInResource: 0 };
  const client = {
    async getUserToken() {
      return token ? { token } : undefined;
    },
    async getSignInResource() {
      seen.signInResource++;
      return { signInLink: "https://example.test/signin" };
    },
  };
  const adapter = {
    UserTokenClientKey: "tokenClient",
    async continueConversationAsync(_appId: string, _ref: unknown, logic: (ctx: unknown) => Promise<void>) {
      seen.continued++;
      await logic({
        adapter,
        turnState: new Map([["tokenClient", client]]),
        activity: { from: { id: "teams-user" }, channelId: "msteams", conversation: { conversationType: "personal" } },
        async sendActivity() {
          seen.cards++;
        },
      });
    },
  };
  return { adapter: adapter as unknown as CloudAdapter, seen };
}

describe("graphAccessForUser", () => {
  useCosmosContainerForTests(
    () =>
      ({
        item: () => ({
          read: async () => ({ resource: { channel: "teams", teamsRef: { user: { id: "teams-user" } } } }),
        }),
      }) as unknown as Container
  );
  after(() => useCosmosContainerForTests(undefined));

  it("does not touch the token store until a token is needed", async () => {
    const { adapter, seen } = harness("tok");
    const access = await graphAccessForUser(adapter, "bot", "u1");
    assert.ok(access);
    assert.equal(seen.continued, 0);
    assert.equal(await access.getGraphToken(), "tok");
    assert.equal(await access.getGraphToken(), "tok");
    assert.equal(seen.continued, 1);
  });

  it("throws GraphSignInRequired without sending a Teams card when no token exists", async () => {
    const { adapter, seen } = harness(undefined);
    const access = await graphAccessForUser(adapter, "bot", "u1");
    assert.ok(access);
    await assert.rejects(access.getGraphToken(), GraphSignInRequired);
    await assert.rejects(access.createTask("Title"), GraphSignInRequired);
    assert.equal(seen.cards, 0);
    assert.equal(seen.signInResource, 0);
  });

  it("returns undefined without a Teams reference or bot id", async () => {
    const { adapter } = harness("tok");
    assert.equal(await graphAccessForUser(adapter, "", "u1"), undefined);
  });
});
