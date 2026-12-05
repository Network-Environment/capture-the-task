/**
 * Agent tool-selection evals. Tools run as stubs; the assertion is which
 * tools the agent reached for.
 *
 *   npm run agent:evaluate              # tier 1 (gating)
 *   npm run agent:evaluate -- --tier 2  # tier 2 (reported)
 *   npm run agent:evaluate -- --tier all
 *   npm run agent:evaluate -- calendar  # name filter
 */
import { channelPolicy } from "../src/channels/types";
import { runAgent, profileToolNames } from "../src/services/agent";
import { interactiveReadToolEnvelope } from "../src/tools/registry";
import { loadAgentFixtures, parseTierArg, type AgentFixture } from "../src/evals/fixtures";

async function envelopeFor(fixture: AgentFixture, readEnvelope: string[]): Promise<string[] | undefined> {
  if (fixture.envelope === "profile") return undefined;
  return readEnvelope;
}

async function runFixture(fixture: AgentFixture, readEnvelope: string[]): Promise<{ ok: boolean; notes: string[] }> {
  const called: string[] = [];
  const allowedTools = await envelopeFor(fixture, readEnvelope);
  const offered = await profileToolNames(fixture.profile);
  const notes: string[] = [];
  const unknown = [
    ...fixture.requiredAnyTools,
    ...(fixture.forbiddenTools ?? []),
  ].filter((name) => !offered.includes(name) && !name.includes("__"));
  if (unknown.length && fixture.envelope === "profile") {
    notes.push(`warning: ${unknown.join(",")} not offered by profile ${fixture.profile ?? "default"}`);
  }
  await runAgent(
    {
      userId: "agent-evaluation",
      origin: "system",
      channel: "internal",
      trigger: "agent_tool_eval",
      authorization: {
        explicit: true,
        confidence: 1,
        channel: channelPolicy("teams", { allowActions: fixture.envelope === "profile" }),
      },
      allowedTools,
      dryRunTools: true,
      observeToolCall: (name) => called.push(name),
    },
    fixture.input,
    fixture.profile
  );
  const required =
    fixture.requiredAnyTools.some((name) => called.includes(name)) ||
    (fixture.requiredAnyToolPrefixes ?? []).some((prefix) => called.some((name) => name.startsWith(prefix)));
  const forbidden = (fixture.forbiddenTools ?? []).filter((name) => called.includes(name));
  const ok = required && forbidden.length === 0;
  if (!ok) {
    notes.push(`expected any=${[...fixture.requiredAnyTools, ...(fixture.requiredAnyToolPrefixes ?? []).map((p) => `${p}*`)].join(",")}`);
    notes.push(`forbidden=${(fixture.forbiddenTools ?? []).join(",")}`);
    notes.push(`called=${called.join(",") || "(none)"}`);
  }
  return { ok, notes };
}

async function main(): Promise<void> {
  const { tiers, filter } = parseTierArg(process.argv.slice(2));
  // The live read envelope (what a user's turn gets), not the scheduled-job one:
  // the scheduled envelope omits web_search, so research cases were unanswerable.
  const readEnvelope = await interactiveReadToolEnvelope();
  let failed = 0;
  for (const tier of tiers) {
    let fixtures = loadAgentFixtures(tier);
    if (filter) {
      fixtures = fixtures.filter((fixture) => fixture.name.toLowerCase().includes(filter.toLowerCase()));
    }
    let passed = 0;
    const latencies: number[] = [];
    for (const fixture of fixtures) {
      const started = performance.now();
      const { ok, notes } = await runFixture(fixture, readEnvelope);
      const ms = performance.now() - started;
      latencies.push(ms);
      if (ok) passed++;
      console.log(`${ok ? "PASS" : "FAIL"} [tier ${tier}] ${fixture.name} (${Math.round(ms)}ms)`);
      for (const note of notes) console.log(`  ${note}`);
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
    console.log(`latency p50=${Math.round(pct(50))}ms p95=${Math.round(pct(95))}ms`);
    console.log(`tier ${tier}: ${passed}/${fixtures.length} agent tool evaluations passed`);
    failed += fixtures.length - passed;
  }
  process.exit(failed === 0 ? 0 : 1);
}

void main();
