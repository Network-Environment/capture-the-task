/**
 * Intent interpretation evals.
 *
 *   npm run intent:evaluate              # tier 1 (gating)
 *   npm run intent:evaluate -- --tier 2  # tier 2 (reported)
 *   npm run intent:evaluate -- --tier all
 *   npm run intent:evaluate -- calendar  # name filter
 */
import { interpretIntent } from "../src/services/agent";
import { interpretationInput, planNeedsClarification } from "../src/services/intent";
import type { SessionTurn } from "../src/services/session";
import { loadIntentFixtures, parseTierArg, type IntentFixture } from "../src/evals/fixtures";

function recentTurns(fixture: IntentFixture): SessionTurn[] {
  const base = Date.now() - 60_000 * ((fixture.recent?.length ?? 0) + 1);
  return (fixture.recent ?? []).map((turn, index) => ({
    role: turn.role,
    text: turn.text,
    at: new Date(base + index * 60_000).toISOString(),
  }));
}

async function runFixture(fixture: IntentFixture): Promise<{ ok: boolean; notes: string[] }> {
  const plan = await interpretIntent(
    interpretationInput(fixture.input, fixture.pending),
    recentTurns(fixture),
    { origin: "system", channel: "internal", trigger: "intent_eval" }
  );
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
  const ok = outcomeOk && secondaryOk;
  if (!ok) notes.push(`plan=${JSON.stringify(plan)}`);
  return { ok, notes };
}

async function main(): Promise<void> {
  const { tiers, filter } = parseTierArg(process.argv.slice(2));
  let failed = 0;
  for (const tier of tiers) {
    let fixtures = loadIntentFixtures(tier);
    if (filter) {
      fixtures = fixtures.filter((fixture) => fixture.name.toLowerCase().includes(filter.toLowerCase()));
    }
    let passed = 0;
    for (const fixture of fixtures) {
      const { ok, notes } = await runFixture(fixture);
      if (ok) passed++;
      console.log(`${ok ? "PASS" : "FAIL"} [tier ${tier}] ${fixture.name}`);
      for (const note of notes) console.log(`  ${note}`);
    }
    console.log(`tier ${tier}: ${passed}/${fixtures.length} intent evaluations passed`);
    failed += fixtures.length - passed;
  }
  process.exit(failed === 0 ? 0 : 1);
}

void main();
