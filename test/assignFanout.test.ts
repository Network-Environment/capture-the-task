import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { oneOnOneChatBody } from "../src/work/fanout";

describe("Graph oneOnOne chat body", () => {
  it("binds both the requester and the assignee as owners", () => {
    const body = oneOnOneChatBody("req-id", "owner-id");
    assert.equal(body.chatType, "oneOnOne");
    assert.deepEqual(
      body.members.map((m) => m["user@odata.bind"]),
      [
        "https://graph.microsoft.com/v1.0/users('req-id')",
        "https://graph.microsoft.com/v1.0/users('owner-id')",
      ]
    );
    for (const member of body.members) {
      assert.equal(member["@odata.type"], "#microsoft.graph.aadUserConversationMember");
      assert.deepEqual(member.roles, ["owner"]);
    }
    assert.ok(!JSON.stringify(body).includes("example.com"));
  });
});
