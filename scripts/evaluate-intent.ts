/**
 * Intent interpretation evals.
 *
 *   npm run intent:evaluate              # tier 1 (gating)
 *   npm run intent:evaluate -- --tier 2  # tier 2 (reported)
 *   npm run intent:evaluate -- --tier all
 *   npm run intent:evaluate -- calendar  # name filter
 */
import { interpretIntent } from "../src/services/agent";
import { interpretationInput, markPendingAnswer, planNeedsClarification } from "../src/services/intent";
import type { SessionTurn } from "../src/services/session";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadIntentFixtures, parseTierArg, validateIntentFixtures, type IntentFixture } from "../src/evals/fixtures";

function recentTurns(fixture: IntentFixture): SessionTurn[] {
  const base = Date.now() - 60_000 * ((fixture.recent?.length ?? 0) + 1);
  return (fixture.recent ?? []).map((turn, index) => ({
    role: turn.role,
    text: turn.text,
    at: new Date(base + index * 60_000).toISOString(),
  }));
}

async function runFixture(
  fixture: IntentFixture
): Promise<{ ok: boolean; notes: string[]; ms: number }> {
  const started = performance.now();
  // Same path production takes: the pending-answer rule runs after the model.
  const plan = markPendingAnswer(
    await interpretIntent(
      interpretationInput(fixture.input, fixture.pending),
      recentTurns(fixture),
      { origin: "system", channel: "internal", trigger: "intent_eval" }
    ),
    fixture.input,
    Boolean(fixture.pending)
  );
  const ms = performance.now() - started;
  const kinds = plan.intents.map((intent) => intent.kind);
  const clarify = planNeedsClarification(plan);
  const outcomes = fixture.acceptableOutcomes ?? [
    { disposition: fixture.expectedDisposition, kinds: fixture.expectedKinds, clarify: fixture.mustClarify },
  ];
  const notes: string[] = [];
  const outcomeOk = outcomes.some(
    (expected) =>
      JSON.stringify(kinds) === JSON.stringify(expected.kinds) &&
      plan.disposition === expected.disposition &&
      clarify === expected.clarify
  );
  if (!outcomeOk) {
    notes.push(`expected=${JSON.stringify(outcomes)}`);
    notes.push(`actual   disposition=${plan.disposition} kinds=${kinds.join(",")} clarify=${clarify}`);
  }
  // Secondary assertions only apply when the primary expected outcome matched.
  const primaryMatched =
    JSON.stringify(kinds) === JSON.stringify(fixture.expectedKinds) &&
    plan.disposition === fixture.expectedDisposition;
  let secondaryOk = true;
  if (outcomeOk && primaryMatched) {
    const captures = plan.intents.filter((intent) => intent.kind === "capture");
    if (fixture.expectedCaptureKinds) {
      const actual = captures.map((intent) => intent.captureKind);
      if (JSON.stringify(actual) !== JSON.stringify(fixture.expectedCaptureKinds)) {
        secondaryOk = false;
        notes.push(`captureKinds expected=${fixture.expectedCaptureKinds.join(",")} actual=${actual.join(",")}`);
      }
    }
    if (fixture.expectDue && !captures.some((intent) => intent.due)) {
      secondaryOk = false;
      notes.push("expected a due date on a capture intent");
    }
    if (fixture.expectedExplicit) {
      const mutating = plan.intents.filter((intent) => intent.kind === "capture" || intent.kind === "act");
      if (mutating.some((intent) => !intent.explicit)) {
        secondaryOk = false;
        notes.push("expected every capture/act intent to be explicit");
      }
    }
    if (fixture.expectContinuesPending && !plan.continuesPending) {
      secondaryOk = false;
      notes.push("expected continuesPending=true");
    }
    if (fixture.expectedEvaluation !== undefined) {
      const reads = plan.intents.filter((intent) => intent.kind === "read");
      const evaluated = reads.some((intent) => intent.evaluation === true);
      if (evaluated !== fixture.expectedEvaluation) {
        secondaryOk = false;
        notes.push(`expected evaluation=${fixture.expectedEvaluation} on a read intent`);
      }
    }
  }
  if (fixture.expectedDomain) {
    const domain = plan.intents.find((intent) => intent.kind === "read" || intent.kind === "act")?.domain;
    // A missing domain routes like assistant.
    if ((domain ?? "assistant") !== fixture.expectedDomain) secondaryOk = false;
    notes.push(`domain expected=${fixture.expectedDomain} actual=${domain ?? "none"}`);
  }
  const ok = outcomeOk && secondaryOk;
  if (!ok) notes.push(`plan=${JSON.stringify(plan)}`);
  return { ok, notes, ms };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // --file runs a held-out set outside the tiers (never used for tuning).
  const fileAt = argv.indexOf("--file");
  const sets: { label: string; fixtures: IntentFixture[] }[] = [];
  if (fileAt >= 0) {
    const path = resolve(process.cwd(), argv[fileAt + 1]);
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    sets.push({ label: "heldout", fixtures: validateIntentFixtures(raw, path) });
  }
  const { tiers, filter } = parseTierArg(fileAt >= 0 ? argv.filter((_, i) => i !== fileAt && i !== fileAt + 1) : argv);
  if (fileAt < 0) for (const tier of tiers) sets.push({ label: `tier ${tier}`, fixtures: loadIntentFixtures(tier) });
  let failed = 0;
  for (const set of sets) {
    let fixtures = set.fixtures;
    if (filter) {
      fixtures = fixtures.filter((fixture) => fixture.name.toLowerCase().includes(filter.toLowerCase()));
    }
    let passed = 0;
    const latencies: number[] = [];
    for (const fixture of fixtures) {
      const { ok, notes, ms } = await runFixture(fixture);
      if (ok) passed++;
      latencies.push(ms);
      console.log(`${ok ? "PASS" : "FAIL"} [${set.label}] ${fixture.name} (${Math.round(ms)}ms)`);
      for (const note of notes) console.log(`  ${note}`);
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    console.log(
      `latency p50=${Math.round(percentile(sorted, 50))}ms p95=${Math.round(percentile(sorted, 95))}ms`
    );
    console.log(`${set.label}: ${passed}/${fixtures.length} intent evaluations passed`);
    failed += fixtures.length - passed;
  }
  process.exit(failed === 0 ? 0 : 1);
}

void main();
