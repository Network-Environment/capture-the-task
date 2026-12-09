import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { plainBody, voicemailAudio, voicemailMatcher } from "../src/voicemail/ingest";
import { channelPolicy } from "../src/channels/types";
import { voicemailUserIdsFromEnv } from "../src/voicemail/poller";

describe("voicemail members", () => {
  it("reads a comma-separated list and drops blanks and duplicates", () => {
    assert.deepEqual(
      voicemailUserIdsFromEnv({ VOICEMAIL_USER_IDS: " a1 , b2,,a1 " } as NodeJS.ProcessEnv),
      ["a1", "b2"]
    );
  });

  it("falls back to the single-member setting", () => {
    assert.deepEqual(voicemailUserIdsFromEnv({ VOICEMAIL_USER_ID: "c3" } as NodeJS.ProcessEnv), ["c3"]);
    assert.deepEqual(voicemailUserIdsFromEnv({} as NodeJS.ProcessEnv), []);
  });
});

describe("voicemail matching", () => {
  it("matches voicemail subjects by default and ignores ordinary mail", () => {
    const isVoicemail = voicemailMatcher();
    assert.equal(isVoicemail({ id: "1", subject: "New voicemail from +15551234567" }), true);
    assert.equal(isVoicemail({ id: "2", subject: "Voice mail from Pat" }), true);
    assert.equal(isVoicemail({ id: "3", subject: "Q3 budget review" }), false);
    assert.equal(isVoicemail({ id: "4" }), false);
  });

  it("honors a configured subject pattern", () => {
    const isVoicemail = voicemailMatcher({ subjectPattern: "^Missed call from" });
    assert.equal(isVoicemail({ id: "1", subject: "Missed call from Morgan" }), true);
    assert.equal(isVoicemail({ id: "2", subject: "New voicemail" }), false);
  });

  it("can require a sender address as well", () => {
    const isVoicemail = voicemailMatcher({ sender: "teams.voicemail@" });
    const subject = "New voicemail";
    assert.equal(
      isVoicemail({
        id: "1",
        subject,
        from: { emailAddress: { address: "Teams.Voicemail@contoso.com" } },
      }),
      true
    );
    assert.equal(
      isVoicemail({ id: "2", subject, from: { emailAddress: { address: "pat@contoso.com" } } }),
      false
    );
  });
});

describe("voicemail body text", () => {
  it("strips HTML tags, scripts, and common entities", () => {
    const text = plainBody({
      id: "1",
      body: {
        contentType: "html",
        content:
          "<html><style>p{}</style><body><p>Call from Pat &amp; team</p><script>x()</script><br>Next&nbsp;line</body></html>",
      },
    });
    assert.equal(text, "Call from Pat & team\nNext line");
  });

  it("keeps plain text as it is", () => {
    assert.equal(plainBody({ id: "1", body: { contentType: "text", content: "  Follow up with Morgan.  " } }), "Follow up with Morgan.");
  });

  it("caps the length", () => {
    const long = "a".repeat(10_000);
    assert.equal(plainBody({ id: "1", body: { contentType: "text", content: long } }).length, 4000);
  });
});

describe("voicemail audio", () => {
  it("picks the audio attachment by content type or file name", () => {
    assert.deepEqual(
      voicemailAudio([
        { id: "a", name: "logo.png", contentType: "image/png" },
        { id: "b", name: "voicemail.mp3", contentType: "application/octet-stream" },
      ]),
      { id: "b", name: "voicemail.mp3", contentType: "application/octet-stream" }
    );
    assert.equal(voicemailAudio([{ id: "c", contentType: "audio/wav" }])?.id, "c");
    assert.equal(voicemailAudio([{ id: "d", name: "notes.pdf" }]), undefined);
  });
});

describe("voicemail channel policy", () => {
  it("allows personal notes and tasks but not shared writes", () => {
    const policy = channelPolicy("voicemail", {
      identity: "canonical",
      allowActions: true,
      allowSharedWrites: false,
    });
    assert.equal(policy.channel, "voicemail");
    assert.equal(policy.allowPersonalWrites, true);
    assert.equal(policy.allowSharedWrites, false);
    assert.equal(policy.allowReads, true);
  });

  it("keeps the teams policy unchanged", () => {
    const policy = channelPolicy("teams");
    assert.equal(policy.allowSharedWrites, true);
    assert.equal(policy.allowPersonalWrites, true);
  });
});
