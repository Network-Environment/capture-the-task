import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { continueWithoutAnotherQuestion, oneQuestion } from "../src/services/question";

describe("clarification shaping", () => {
  it("keeps one question", () => {
    assert.equal(
      oneQuestion("Should I look statewide? Also, what is the deadline?"),
      "Should I look statewide?"
    );
    assert.equal(oneQuestion("Which board? "), "Which board?");
  });

  it("continues the original request as a read without asking again", () => {
    const next = continueWithoutAnotherQuestion(
      "Grow APEX in Texas",
      "Statewide?",
      "Focus on the business plan"
    );
    assert.equal(next.kind, "read");
    assert.match(next.standalone, /Grow APEX in Texas/);
    assert.match(next.standalone, /You already asked: Statewide\?/);
    assert.match(next.standalone, /Do not ask another question/);
  });
});
