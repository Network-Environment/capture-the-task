/**
 * Clarification shaping. A question is asked once per request: if the user
 * already answered one, the original request continues and the agent states
 * its assumptions instead of asking again. The intent interpreter decides
 * what the request is; nothing here classifies it.
 */

/** Keep the first question. A second question mark is another turn, not this one. */
export function oneQuestion(text: string): string {
  const trimmed = text.trim();
  const first = trimmed.match(/^[\s\S]*?\?/);
  if (!first) return trimmed;
  return trimmed.slice(first[0].length).trim() ? first[0].trim() : trimmed;
}

/**
 * The continuation runs as a read. A read can use tools to answer, but it
 * cannot write; the one-question rule already forbids asking again.
 */
export function continueWithoutAnotherQuestion(
  original: string,
  question: string | undefined,
  answer: string
): { kind: "read"; standalone: string } {
  const standalone = [
    original.trim(),
    question?.trim() ? `You already asked: ${question.trim()}` : "",
    `The user replied: ${answer.trim()}`,
    "Do not ask another question. State the assumptions you are making and answer or start the work.",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { kind: "read", standalone };
}
