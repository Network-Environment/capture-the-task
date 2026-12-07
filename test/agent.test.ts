import "./setup";
import assert from "node:assert/strict";
import { test } from "node:test";
import { channelStyleBlock } from "../src/services/agent";
import { WORKING_RESPONSE } from "../src/channels/types";
import { loadConfig } from "../src/config";

test("reply style is channel-specific and offers the email follow-up", () => {
  const sms = channelStyleBlock("imessage");
  const teams = channelStyleBlock("teams");
  assert.match(sms, /plain-text/);
  assert.match(sms, /no markdown/);
  assert.match(teams, /Teams chat/);
  assert.match(teams, /•/);
  for (const block of [sms, teams]) {
    assert.match(block, /email me this/);
    assert.match(block, /to: "me"/);
    assert.match(block, /Never invent an address/);
  }
  assert.equal(channelStyleBlock(undefined), "");
});

test("both adapters hide queue internals behind a natural acknowledgement", () => {
  assert.equal(WORKING_RESPONSE, "Received — I’ll follow up with the result.");
  assert.doesNotMatch(WORKING_RESPONSE, /queue|request id/i);
  const routes = loadConfig<{
    routes: Record<string, { deployment: string; maxTokens: number }>;
  }>("model.routes");
  assert.equal(routes.routes.ack?.deployment, "CHEAP_DEPLOYMENT");
  assert.ok((routes.routes.ack?.maxTokens ?? 0) >= 200);
});
