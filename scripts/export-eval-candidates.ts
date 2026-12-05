/**
 * Pull recent real requests out of Cosmos so they can be labelled into eval
 * fixtures. Reads `agent-requests` (7-day TTL, keeps the message text) and
 * joins the `intent` activity event for the same request so the observed
 * disposition and intent kinds are prefilled.
 *
 *   npm run evals:export                      # last 7 days → config/evals/candidates.local.json
 *   npm run evals:export -- --days 3 --out /tmp/c.json
 *
 * Output is a list of candidate intent fixtures. Each has `observed` (what
 * the system did) and a prefilled label equal to the observation. Review each
 * one: fix the label where the system was wrong, delete the ones that are not
 * worth keeping, then move the survivors into intent.tier1.json or
 * intent.tier2.json. Nothing here is committed automatically; the output file
 * is git-ignored.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cosmosContainer, cosmosConfigured } from "../src/services/cosmos";

interface RequestRow {
  id: string;
  userId: string;
  channel: string;
  text: string;
  createdAt: string;
  status: string;
  resultPreview?: string;
  result?: { title?: string; body?: string };
}

interface IntentRow {
  requestId?: string;
  traceId?: string;
  at: string;
  detail: {
    disposition?: string;
    reason?: string;
    kinds?: string[];
    explicit?: boolean[];
    ambiguous?: boolean;
    trigger?: string;
  };
}

interface Candidate {
  name: string;
  input: string;
  expectedDisposition: string;
  expectedKinds: string[];
  mustClarify: boolean;
  review: "unlabeled";
  observed: {
    requestId: string;
    at: string;
    channel: string;
    status: string;
    disposition?: string;
    reason?: string;
    kinds?: string[];
    explicit?: boolean[];
    replyTitle?: string;
    replyPreview?: string;
  };
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

async function main(): Promise<void> {
  if (!cosmosConfigured()) {
    console.error("COSMOS_ENDPOINT and COSMOS_KEY are required (load them from the App Service settings).");
    process.exit(2);
  }
  const days = Math.max(1, Number(arg("--days", "7")) || 7);
  const out = resolve(process.cwd(), arg("--out", "config/evals/candidates.local.json"));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const sinceDay = since.slice(0, 10);

  const { resources: requests } = await cosmosContainer("agent-requests")
    .items.query<RequestRow>({
      query:
        "SELECT c.id, c.userId, c.channel, c.text, c.createdAt, c.status, c.resultPreview, c.result " +
        "FROM c WHERE c.createdAt >= @since ORDER BY c.createdAt DESC",
      parameters: [{ name: "@since", value: since }],
    })
    .fetchAll();

  const { resources: intents } = await cosmosContainer("activity")
    .items.query<IntentRow>({
      query:
        "SELECT c.requestId, c.traceId, c.at, c.detail FROM c " +
        "WHERE c.type = 'intent' AND c.day >= @day AND c.detail.trigger = 'intent_interpretation'",
      parameters: [{ name: "@day", value: sinceDay }],
    })
    .fetchAll();
  const intentByRequest = new Map<string, IntentRow>();
  for (const row of intents) {
    const key = row.requestId ?? row.traceId;
    if (key && !intentByRequest.has(key)) intentByRequest.set(key, row);
  }

  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const request of requests) {
    const text = (request.text ?? "").trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const intent = intentByRequest.get(request.id);
    const disposition = intent?.detail.disposition ?? "proceed";
    const kinds = intent?.detail.kinds ?? [];
    candidates.push({
      name: `candidate: ${text.slice(0, 60).replace(/\s+/g, " ")}`,
      input: text,
      expectedDisposition: disposition,
      expectedKinds: kinds,
      mustClarify: disposition === "clarify" || intent?.detail.ambiguous === true,
      review: "unlabeled",
      observed: {
        requestId: request.id,
        at: request.createdAt,
        channel: request.channel,
        status: request.status,
        disposition: intent?.detail.disposition,
        reason: intent?.detail.reason,
        kinds,
        explicit: intent?.detail.explicit,
        replyTitle: request.result?.title,
        replyPreview: (request.resultPreview ?? request.result?.body ?? "").slice(0, 200),
      },
    });
  }

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(candidates, null, 2));
  console.log(`${candidates.length} candidates from ${requests.length} requests (${days} days) → ${out}`);
  console.log("Review each label, delete the noise, then move survivors into config/evals/intent.tier{1,2}.json.");
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
