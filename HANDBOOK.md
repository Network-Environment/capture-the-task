# TaskBrain Handbook

The authoritative reference for building, deploying, operating, and extending
TaskBrain. Written for humans and coding agents alike: if you are an agent
working on this repo, read this file fully before changing anything, and keep
the **Invariants** section true in every change you make.

---

## 1. What this system is

TaskBrain is a personal/team capture assistant for a Microsoft 365
organization (Net Env). A user sends a text message or **voice memo to
a Teams bot** (desktop or mobile). The system transcribes, classifies, and
acts: personal tasks go to Microsoft To Do, ideas and references become markdown notes
in an Obsidian-compatible "second brain," questions are answered by vector
recall over that brain, and action requests (Smartsheet/PMO operations,
scheduled jobs) run through an agentic tool loop. Confirmation comes back as
an Adaptive Card. Shared projects and tasks live in TaskBrain's execution
graph, where the agent and team use the same ownership, dependency, status,
meeting, and evidence relationships. Scheduled jobs deliver results proactively.

Primary external integration: **Smartsheet** (the org's PMO tool) via its
hosted MCP server. The integration layer is generic MCP — more services are
config entries, not code.

### Product tiers

TaskBrain is two products in one codebase, deliberately unequal:

- **Tier 1 — personal capture + Microsoft 365 assistant.** The default
  `capture` profile: notes, memory, meetings, the requester's own calendar,
  mail, files, reminders, web research, and help. This is the path held to an
  excellent standard. Its tool allowlist is small (≤30, pinned by
  `test/profiles.test.ts`), it loads no org or check-in context, and the
  tier-1 evals (`config/evals/*.tier1.json`) gate the nightly eval workflow.
- **Tier 2 — team follow-through.** The `team` profile (org directory, work
  assignment, check-ins, boards, commitments, execution graph) and the `pmo`
  profile (live Smartsheet). Reached only when the intent interpreter names
  the `team` or `smartsheet` domain on a read/act intent
  (`src/services/profiles.ts`); never on the default path. Tier-2 evals run
  nightly but do not block.

When a change helps tier 2 at tier 1's expense (prompt length, extra
per-message lookups, more tools on the default profile), tier 1 wins.

## 2. Architecture

```mermaid
flowchart TD
  subgraph Channels
    T[Teams · Bot Framework] --> BOT[src/bot.ts]
    IM[iMessage · Photon spectrum-ts stream] --> PH[src/channels/photon.ts]
  end
  BOT --> Q[(Cosmos agent-requests)]
  PH --> Q
  Q --> W[worker · requestWorker]
  W --> P[src/pipeline.ts · processCapture]
  P --> DEDUP[(inbound receipts)]
  P -->|approve/deny/undo| APR[approvals + last capture]
  P -->|audio| SP[Azure AI Speech]
  P --> QG[inbound quality gate]
  QG -->|help/clarify/refuse| OUT[Outbound · no writes]
  QG --> INT[intent interpreter · CHEAP tier]
  INT -->|ambiguous| CLAR[focused clarification]
  INT -->|help/refuse| OUT
  INT --> POL[deterministic risk policy]
  POL -->|personal capture| TODO[Microsoft To Do via Graph]
  POL -->|personal note| BR[(Second brain · Blob md + Cosmos vectors)]
  POL -->|read/action| AG[agent loop · profile + tools]
  POL -->|high impact| APR
  AG --> REG[tool registry]
  REG --> NAT[native: brain · scheduler · memory]
  REG --> WEB[Tavily · web_search · read_public_page]
  REG --> MCP[MCP servers · Smartsheet]
  REG -->|shared/destructive/scheduled| APR
  AG --> MEM[(agent-memory)]
  P --> RES[(stored result)]
  RES --> PUMP[gateway delivery pump]
  PUMP --> T
  PUMP --> IM
  SCH[orchestrator · 60s poll] --> AG
  SCH --> DLV[channels/deliver.ts]
  DLV --> T
  DLV --> IM
  R[router · budget · token log] -.every LLM call.-> AG
  R -.-> INT
  ACT[(activity log)] --> ADM[/admin dashboard]
  FN[Timer Function · meeting ingest] --> G[Graph transcripts]
  G --> SUM[Foundry structured summary]
  SUM --> MTG[(meetings + commitments)]
  MTG --> ADM
  MTG --> AG
  MTG --> KG[(execution graph · nodes + edges)]
  REG --> KG
  KG --> ADM
  KG --> AG
```

### How everything is linked on deploy (the wiring map)

```
scripts/bootstrap.sh (once, out of band)
  ├─ creates bot app reg + secret, CI app + OIDC federation, resource group
  ├─ patches teams-app/manifest.json + .env
  └─ emits / sets GitHub secrets ──────────────────────────────┐
                                                                ▼
.github/workflows/deploy.yml (on push to main)
  ├─ build → test
  ├─ az login via OIDC (AZURE_CLIENT_ID / TENANT / SUBSCRIPTION)
  ├─ Bicep deploy ← secrets: BOT_APP_ID, BOT_APP_PASSWORD, ADMIN_APP_ID,
  │                 ADMIN_APP_SECRET, ADMIN_AAD_OBJECT_ID, [SMARTSHEET_API_TOKEN,
  │                 SPECTRUM_PROJECT_ID, SPECTRUM_PROJECT_SECRET, WEB_SEARCH_API_KEY]
  │     infra/main.bicep
  │       ├─ creates every resource + 3 Foundry models + Basic ACR
  │       ├─ Easy Auth + Admin/Reader app roles on the web app
  │       │  (TaskBrain Admin Entra app; /healthz and /readyz excluded)
  │       ├─ gives the App Service system identity AcrPull on ACR
  │       └─ WRITES ALL APP SETTINGS: keys via listKeys() (Cosmos, Storage,
  │          Speech, Foundry), endpoints, deployment names, and the secrets
  │          above → the code's process.env is fully populated
  ├─ az acr build → taskbrain:<git-sha> BEFORE the Bicep deploy
  │  (App Service refuses image tags missing from the registry)
  ├─ Bicep only retags App Service after that image exists (or keeps the current tag)
  ├─ az acr build → taskbrain:<git-sha> again in the deploy job (idempotent) then linuxFxVersion + restart
  ├─ zip-deploy Flex Consumption Function (meeting ingest timer)
  └─ smoke test /healthz and /readyz (retries)
                                                                ▼
runtime: src/config.ts loads /config/*.json from the container image;
         every process.env read in src/ has a Bicep-written setting.

Manual after first deploy: Teams app package upload and Photon project setup.
The Bot Service Graph OAuth connection is deployed by Bicep.
```

```
ISOLATED RUNTIMES (same image, separate App Service plans)
  Admin   ─ Easy Auth ─► admin role: dashboard + control-plane APIs only
  Teams   ─ Bot Framework ─► gateway role ┐
  iMessage ─ Photon gRPC ─► gateway role  ├─► Cosmos agent-requests
                                          │
  worker role ◄─ ETag claim + lease ──────┘
        │
        ├─► processCapture() → result stored in Cosmos
        └─► gateway delivery pump → exact Teams/iMessage conversation
        ▼
PIPELINE — processCapture()  (channel-agnostic)
        │
        ├── approval command? ("approve pa-x" / "deny pa-x")
        │        └─► approvals.ts executes/discards the parked write. STOP.
        ├── undo command? ("undo" / "undo that" / "delete that")
        │        └─► deletes the last brain note if it is still inside the 15-minute undo window. STOP.
        ├── audio bytes ──► Azure AI Speech fast transcription
        ▼
QUALITY GATE  (no model)  — inboundQuality.ts
        probes / greetings / fragments / gibberish / credential-bypass → help | clarify | refuse
        "what can you do" / help using TaskBrain → proceed (explain_taskbrain)
        never saveNote. Reason codes only in the activity log.
        ▼
INTENT  (cheap model tier)  — agent.ts::interpretIntent
        one message → IntentPlan {disposition, intents[]}
        help / refuse / clarify STOP. Else risk policy, then execute.
        An explicit evaluation (what do you think / is this sound / pressure-test)
        is a read on the capture agent. Filing an idea with no evaluation ask
        stays a quiet capture. There is no other classifier: the intent plan
        is the single decision point.
        │
        ├── respond    → natural response; nothing persisted or executed
        ├── capture/task → Graph → Microsoft To Do (fallback: brain) + note
        ├── capture/idea|reference → brain.ts: quiet file (title and path)
        │                embed → Blob markdown → Cosmos index
        │                (Cosmos failure deletes the blob)
        ├── read       → AGENT LOOP, read-only envelope
        └── act        → AGENT LOOP; writes park for approve pa-x
             domain → profile (profiles.ts): assistant→capture (default),
             smartsheet→pmo, team→team. Pronouns resolve against the private
             thread (24 turns / 24h, plus one summary).
        ▼
Outbound {title, body, tags} → adapter renders (Adaptive Card / plain text)

AGENT LOOP — agent.ts::runAgent
   profile (config/agents.json): persona + tool allowlist + model route
   + context blocks the profile lists (org, checkins, smartsheet-catalog)
   + up to 8 lessons chosen by overlap with this request (store cap is 40)
   tools = native (src/tools/native/*: notes, jobs, m365, research,
           smartsheet, team, boards, graph) + MCP tools (config-driven)
   ≤8 tool rounds. Read-only tools returned together run in parallel.
   Writes, ask_user, and note_unmet_request stay sequential.
   Native arguments are validated against the tool schema before dispatch.
   The transcript is checkpointed on the request after each round so a retry
   of the same intent resumes. A deadline aborts the in-flight model call.
   The first tool call sends "Looking that up." back to the asking channel.
   promptBudget.ts fits the prompt to the route context window: older tool
   evidence is shortened (record ids kept), then older turns are dropped.
   The folded session summary is a system message inside an untrusted block.
   Write-listed MCP tools PARK for human approval instead of executing.

SCHEDULER — jobs-as-data
   schedule_job tool → Cosmos `jobs` doc (cron or one-off, prompt,
   conversationRef) → orchestrator.ts polls every 60s → etag-claims up to 3
   due jobs for different people → runs each prompt through the agent
   (digest profile) → proactive message → advances cron / disables one-off.
   Failures: 2 retries @5min → alert owner + admin → recurring skips to next slot.
```

### Component map

| Path | Responsibility |
|---|---|
| `src/index.ts` | role switch only: `TASKBRAIN_ROLE` loads `runtime/admin`, `runtime/gateway`, or `runtime/worker` |
| `src/runtime/gateway.ts` | gateway restify: `/api/messages`, Photon start, request delivery pump, `/internal/deliver`, `/api/hooks/:source`, `/healthz` |
| `src/runtime/correlation.ts` | per-request trace, run id, abort signal, and mutable cost counter |
| `src/runtime/tracing.ts` | OpenTelemetry spans for model and tool calls when App Insights is configured |
| `src/runtime/worker.ts` | worker restify `/healthz`; starts the request worker and the job orchestrator |
| `src/runtime/admin.ts` | admin restify: `/admin`, meeting/org/board writes, graph and memory APIs, `/healthz` |
| `src/services/requestQueue.ts` | Cosmos `agent-requests`: enqueue, claim, complete, delivery cursor |
| `src/services/requestWorker.ts` | worker poller, concurrency 3, deadline abort; the only runtime caller of `processCapture` |
| `src/services/requestDeliveryWorker.ts` | gateway pump, concurrency 3: stored result → Adaptive Card or iMessage text |
| `src/pipeline.ts` | **channel-agnostic intent gateway**, worker-only: dedup, transcription, context, interpretation, policy, execute → Outbound |
| `src/bot.ts` | Teams adapter: 1:1 and @mentions; transcribes voice; enqueues; work-card actions stay inline |
| `src/channels/teamsText.ts` | strip bot @mention markup; personal vs channel conversation |
| `src/channels/photon.ts` | iMessage adapter via Photon spectrum-ts: stream consumer, allowlist, voice memo fetch, proactive send |
| `src/channels/deliver.ts` | proactive delivery router (Teams or iMessage by last-used channel) |
| `src/channels/types.ts` | channel policy, identity resolution, plain-text rendering |
| `src/services/agent.ts` | structured intent interpretation (cheap tier + escalation), agent loop (profiles) |
| `src/services/intent.ts` | intent contracts (incl. `domain`), validation, ambiguity threshold, and deterministic operation policy |
| `src/services/profiles.ts` | intent domain → agent profile; the only place tier-2 profiles are chosen |
| `src/evals/fixtures.ts` | tier-1/tier-2 eval fixture schema and loaders for `config/evals/` |
| `src/services/router.ts` | task-class → deployment mapping, escalation, **daily token budget guard**, per-run cost ceiling, abort signal, per-call usage logging |
| `src/services/promptBudget.ts` | shorten older tool evidence and drop older turns so one run fits the route context window |
| `src/services/modelCost.ts` | list-price USD for the `cheap`, `standard`, and `embed` deployments |
| `src/services/behaviorVersion.ts` | hash of agents, routes, skills, flags, and the inline intent prompt |
| `src/services/brain.ts` | user's second brain: embed, markdown → Blob, metadata+embedding → Cosmos (compensating delete), vector recall, undo delete |
| `src/services/cosmos.ts` | lazy shared Cosmos client; containers constructed on first use |
| `src/services/agentMemory.ts` | agent's own lessons: store cap 40, at most 8 ranked into the prompt, use counts |
| `src/services/scheduler.ts` | job CRUD, cron next-run (cron-parser, `JOBS_TIMEZONE`), due-job query |
| `src/jobs/orchestrator.ts` | 60s poller, up to 3 jobs per tick, etag claiming, retries, proactive delivery |
| `src/services/transcription.ts` | Azure AI Speech fast transcription REST |
| `src/services/graphTasks.ts` | Microsoft To Do via Graph (Bot Service OAuth connection) |
| `src/services/session.ts` | private-thread turns, overflow summary, pending clarification, last capture for undo |
| `src/services/inboundQuality.ts` | deterministic proceed/help/clarify/refuse before any model or persistence |
| `src/services/inboundReceipts.ts` | durable Teams/iMessage event idempotency |
| `src/services/approvals.ts` | immutable high-impact action previews, audited states, `approve/deny <id>` |
| `src/services/conversations.ts` | per-user, per-channel references (`{user}:teams`, `{user}:imessage`, `{user}:latest`) |
| `src/services/alerts.ts` | proactive alerts to users and admin |
| `src/services/activityLog.ts` | event spine: captures, intent plans, tool/model calls (tokens, USD, trace id), webhooks, job runs, errors |
| `src/admin/dashboard.ts` | sectioned `/admin` portal + authenticated execution graph JSON API |
| `src/admin/access.ts` | the one admin access gate: Easy Auth principal, Admin/Reader roles, `authEnforced()` (on when `WEBSITE_INSTANCE_ID` is set) |
| `src/services/question.ts` | one-question rule and the clarification continuation (a reply to a clarifying question runs as a read) |
| `src/admin/markup.ts` | admin HTML shell, sidebar, shared CSS |
| `src/admin/client/graph.ts` | bundled Cytoscape execution map, filters, editor, and proposal review |
| `src/graph/` | graph types, validation, Cosmos repository/traversal, source projection |
| `src/org/types.ts` | org directory documents: unit, person, role |
| `src/org/resolve.ts` | name/alias resolution, search, capped prompt snapshot |
| `src/org/store.ts` | Cosmos org CRUD + `lookup_org` |
| `src/tools/registry.ts` | aggregator: operation metadata, tool envelopes, MCP merge, `dispatch` (policy gate + routing) |
| `src/tools/native/*.ts` | native tools by domain (notes, jobs, m365, research, smartsheet, team, boards, graph); each tool = definition + effect + handler |
| `src/tools/types.ts` | `ToolContext`, `NativeTool`, `ToolRun` |
| `src/tools/validateArgs.ts` | native tool arguments checked against the declared JSON schema |
| `src/channels/webhook.ts` | HMAC verification and Graph clientState check for `/api/hooks/:source` |
| `src/services/connectorHealth.ts` | App Service probes for Graph application access and Plaud account config |
| `src/services/smartsheet.ts` | PMO catalog prompt, PMO routing, inferred sheet match, write-approval copy |
| `src/meetings/` | Teams meeting ingest worker: Graph delta, VTT parse, Foundry summary, Cosmos/Blob, Adam/Val recall |
| `config/channels.json` | iMessage policy: enabled, allowActions, phone→userId identity map (= allowlist) |
| `config/mcp.servers.json` | external integrations: url, token env, allowTools, confirmTools |
| `config/agents.json` | agent profiles (persona, tool allowlist, context blocks, skills, route) |
| `config/evals/` | intent and agent eval fixtures by tier; `*.local.json` exports are gitignored |
| `config/model.routes.json` | task classes → deployment env vars, escalation rule |
| `infra/main.bicep` | all Azure resources |
| `Dockerfile` | multi-stage production image (Node 22, non-root runtime) |
| `scripts/bootstrap.sh` | one-time Entra/M365 setup (idempotent) |
| `scripts/backfill-graph.ts` | dry-run-by-default shared-source graph migration |
| `.github/workflows/deploy.yml` | CI/CD via OIDC; builds images before Bicep retags App Service |
| `.github/workflows/pr.yml` | pull-request build and `npm test`; does not deploy |
| `.github/workflows/intent-eval.yml` | nightly live intent fixtures against production Foundry settings |
| `teams-app/manifest.json` | Teams app package (needs color.png 192², outline.png 32²) |

### Data model (Cosmos DB `taskbrain`, serverless)

| Container | PK | TTL | Contents |
|---|---|---|---|
| `notes` | `/userId` | — | note metadata + 1536-dim embedding (diskANN, cosine). Canonical note body also lives as markdown in Blob `notes/{userId}/{yyyy-mm}/{id}.md` |
| `sessions` | `/userId` | 24h item / 4h container default | private thread: 24 turns plus one rewritten overflow summary. The app sets item ttl to 86400s. The container default of 14400s only applies to a document that omits `ttl`. Undo and open questions expire after 15 minutes by timestamp. Group chats stay on their own doc. |
| `inbound-receipts` | `/channel` | 2d | hashed source event receipts preventing duplicate execution |
| `agent-requests` | `/bucket` | 2d delivered / 7d pending or failed | durable FIFO for interactive Teams/iMessage requests; ETag claims, leases, retries, result delivery state |
| `jobs` | `/userId` | — | scheduled jobs plus immutable read-only tool envelope and narrowly approved action tools |
| `activity` | `/day` | 30d | event stream. Model calls include token counts, `costUsd` when the deployment has a list price, and the request trace id |
| `agent-memory` | `/userId` | — | agent lessons (≤40 stored; ≤8 ranked into a prompt). Matched lessons record a use |
| `conversations` | `/userId` | — | per-channel references: Teams conversationRef or iMessage phone/space; `:latest` pointer |
| `pending` | `/userId` | 1h pending / 7d terminal | parked high-impact action plans and audit state |
| `meetings` | `/organizerId` | 90d | one compact summary + one 1536-dim embedding per meeting. No raw VTT. |
| `commitments` | `/ownerKey` | 180d (14d after done) | tiny follow-through records (no embeddings) |
| `check-ins` | `/personId` | 30d | daily ask delivery, exact source item references, reply/proposal status, and delivery failures |
| `meeting-checkpoints` | `/organizerId` | — | Graph deltaLink per organizer + ingest health (`latest` / `_system`) |
| `org` | `/kind` | — | org directory: teams (`unit`), people, named roles. Mandates only; no transcript or Smartsheet copies. |
| `work` | `/ownerPersonId` | — | person-centric work fanout (Teams / To Do / Planner / Smartsheet copies) |
| `pmo-boards` | `/boardId` | 90d after close | ephemeral PMO boards and items; schema is per board. Do not create Cosmos containers at runtime. |
| `graph-nodes` | `/workspaceId` | source-derived only | shared projects/tasks plus projected people, meetings, and evidence; 1536-dim embedding for hybrid recall |
| `graph-edges` | `/workspaceId` | source-derived only | typed relationships and review state (`accepted`, `proposed`, `rejected`) |
| `memory-facts` | `/bankId` | — | Hindsight-style facts (`world`, `experience`, `opinion`, `observation`) plus TEMPR entity edges; 1536-dim embedding. Banks: `user:{entraId}` and `org`. |

Blob `meetings/{yyyy-mm}/{id}.md` holds the same structured summary (Cool tier after 1 day, delete after 90). Teams/Graph remains the system of record for transcripts; the agent does not keep VTT. Open commitments can outlive the meeting TTL because they are small JSON, not vectors.

Org-level lessons are written into `agent-memory` with `userId: "org"`, still capped and consolidated. They are injected into agent prompts only for designated meeting viewers (`MEETING_VIEWERS` plus anyone with an org role titled `Meeting viewer`).

### Meeting intelligence (org awareness, not a transcript archive)

The five-minute Flex Consumption Function (`src/meetings/timer.ts`) enumerates
tenant members and polls each organizer's `getAllTranscripts` delta feed. That
automatic phase stores **metadata only** in `transcript-availability`; it does
not download VTT or spend model tokens. The first run after this design ships
does a one-time, metadata-only 30-day backfill per organizer, independent of
the existing delta checkpoint.

An admin selects one or more `available` (or retryable `failed`) transcripts
on `/admin/meetings`. The App Service queues them with a CSRF-protected POST;
the Function claims at most `MEETING_SUMMARIES_PER_RUN` (default 2) with
etag concurrency, downloads `text/vtt` in memory, skips near-silent meetings,
and asks the existing synthesis deployment for structured JSON. That JSON
becomes one Cosmos meeting document, one embedding, markdown in Blob, and
new/updated commitment rows. Raw VTT is never stored. Queue states are
`available → queued → processing → summarized | skipped_short | failed`;
stale processing claims recover after 15 minutes. Later meetings that restate
the same owner + work mark the prior commitment done.

Chat tools `recall_meetings`, `list_commitments`, `complete_commitment`, and `lookup_org` are org-wide but **viewer-gated**. Access is the union of the Bicep `MEETING_VIEWERS` bootstrap list (Adam and Valerie) and active org people who hold a role titled `Meeting viewer` (or whose person title is that string) and have an Entra object id. Other TaskBrain users get a deny string. Personal notes stay user-scoped.

Tenant setup that Bicep cannot do: `./scripts/setup-meeting-ingest.sh` assigns Graph application roles on the Function managed identity. `./scripts/setup-followthrough.sh` assigns Tasks.ReadWrite.All, Chat.Create, Chat.ReadWrite.All, and Mail.Send on **every** TaskBrain App Service identity (gateway, worker, admin) plus the Function. The worker must have those roles or `assign_work` To Do / Planner / mail fanout fails even when org people have Entra ids. Assignee chat cards go through the bot's stored Teams reference only; Graph rejects app-only chat posts, so Chat.Create and Chat.ReadWrite.All are no longer used by fanout. A Teams admin must then grant a tenant-wide application access policy and set `EnableGraphTranscriptAccess` / `EnableAttributedTranscripts` (MicrosoftTeams PowerShell **7.9.0+**, or Teams admin center → Meetings → Meeting settings → Transcript API access). Existing meeting transcription does **not** enable Graph export.

Discovery repeats are deduped by transcript ID. Existing meeting summaries
are recognized and marked summarized without another model call.

### Plaud recordings

Plaud is an optional second discovery source for the same org meeting queue.
It is disabled by default (`PLAUD_INGEST_ENABLED=false`) and does not use
Zapier. The five-minute Function uses Plaud's official third-party OAuth
endpoints (the same endpoints used by `@plaud-ai/cli`) to list recordings.
Only metadata is written to `transcript-availability`. When an admin queues a
Plaud row, the Function fetches its transcript in memory and runs the normal
meeting summary, commitment, and graph pipeline. Audio and raw transcripts
are never stored by TaskBrain; Plaud remains their system of record.

Shipping this code is safe while waiting on the owner’s OAuth token. Deploy
creates the Key Vault and leaves ingest **off**. Nothing talks to Plaud until
you import the refresh token, add the account in `config/plaud-accounts.json`,
and set repository variable `PLAUD_INGEST_ENABLED=true`.

One-time setup per Plaud account:

1. Add an account id and its Entra organizer mapping to
   `config/plaud-accounts.json`.
2. On a trusted machine, install the official CLI and have the account owner
   authorize it: `npm i -g @plaud-ai/cli && plaud login`.
3. Sign in to Azure (`az login`), get the vault URL with
   `az keyvault list -g rg-taskbrain --query "[0].properties.vaultUri" -o tsv`,
   then run
   `npm run plaud:import-token -- <account-id> <vault-url>`.
   This imports `~/.plaud/tokens.json`; it never reads or stores the owner's
   password.
4. Set repository variable `PLAUD_INGEST_ENABLED=true` and deploy.

The Function identity can read and update vault secrets through Azure RBAC,
allowing it to persist a rotated Plaud refresh token. A persistent
authentication failure appears in the admin meeting health panel as
`Plaud re-login required`; repeat steps 2–3. Never commit a token or place one
in `config/plaud-accounts.json`.

### Smartsheet (live PMO, not a second archive)

Smartsheet is the PMO system of record. TaskBrain does **not** copy sheet rows
into Cosmos or Blob. Awareness is on-demand MCP (`smartsheet__search`,
`smartsheet__get_sheet_summary`) plus optional aliases in
`config/smartsheet.json` (names/ids in the prompt, never cell data).

PMO / risk-register / sheet requests are read or act intents whose domain is
`smartsheet`; `profiles.ts` sends those to the **pmo** profile. "What did I
capture about X" is an `assistant` read (personal notes) on `capture`.
Explicit "update/add this row" parks `update_rows` / `add_rows` until
`approve pa-x`. After a captured **task**, a high-confidence match to an
existing row may park `update_rows` only (never inferred `add_rows`). Ambiguous
matches are mentioned, not written. Token: GitHub repo secret
`SMARTSHEET_API_TOKEN` → App Service; if tools are missing, check the app
setting, do not mint a new token or re-run bootstrap.

### The stores (do not merge them)

The **second brain** (`notes` + Blob) is the user's knowledge — retrieved on
demand, never injected wholesale. **Agent self-memory** (`agent-memory`) is
the agent's operational knowledge (preferences, aliases, tool quirks,
self-observations). The store holds 40. A turn receives at most 8, ranked by
overlap with the request, inside an untrusted block. A match records a use.
Consolidation proposes a review candidate and does not delete an approved lesson. The **org directory** (`org`)
is the company structure: teams, people, reporting, and mandates (what
someone *should* be doing), plus an operator-set **capacity** flag
(`available` / `stretched` / `overloaded` / `unavailable`). Admins maintain
it on `/admin/org`; meeting viewers can also store stated mandates, hats, and
capacity with `remember_org_responsibility` (admin-curated fields win).
`list_workload` is the TaskBrain plate (open work, meeting commitments, open
graph tasks/projects, non-done PMO items) — not Microsoft To Do, Planner, or
calendar. Call `assess_assignment` before `assign_work`; if fit or capacity is
poor, tell the speaker and assign only if they insist. A compact snapshot is
injected only for meeting viewers; everyone else uses `lookup_org` (same viewer
gate). New features that "remember" something must pick the store: user
knowledge, agent operating knowledge, org structure, shared execution,
ephemeral PMO boards, or dated memory facts?

**PMO boards** (`pmo-boards`) are short-lived working lists. One Cosmos
container holds many boards as documents; the app never provisions a container
per board. Schema (columns and optional extra text fields) is defined when the
board is created. If a user asks to create a board without naming columns, the
agent asks **one** question instead of inventing schema. A normal kanban
(To do / Doing / Blocked / Done) is used only when they ask for that. Items
may assign org people; `assign_work` fans out to stored queues, but TaskBrain
is the system of record. Close archives the board for 90 days (TTL). Admins
inspect active and archived boards on `/admin/boards`. Use a board for a named
effort; use `assign_work` alone for a single obligation; use the execution
graph for durable org-wide project state; use meeting commitments for what
was promised in a transcript.

The reviewed baseline org chart is versioned at
`data/org/ryalto-org-lite.json`; it is an operator input and is excluded from
runtime images. Preview it against the configured Cosmos account with
`npm run org:import -- --resolve-entra`. Review every create, update, conflict,
and unresolved identity, then apply the same input with
`npm run org:import -- --resolve-entra --apply`. Omit `--resolve-entra` when
Microsoft 365 directory access is unavailable. The importer matches stable
IDs first, then unique exact names/Entra IDs, never fuzzy-matches people, and
aborts all writes on seed/reference conflicts. Duplicate Microsoft 365 display
names (for example two Elisa Amador accounts) and incomplete identities
(Shelly) are skipped as unresolved and do not block unique fills. It only fills
empty fields on existing records: admin-curated names, mandates, aliases,
preferences, queues, capacity, status, and timestamps remain authoritative. Re-running
an applied seed must report only unchanged records. Edit and review the source
JSON for future baseline changes; use `/admin/org` for later operational
curation. Do not add reporting lines or titles that the source did not state.

### Lean-team follow-through

TaskBrain builds a normalized plate from assignments, commitments, task graph
work, and PMO boards. It classifies overdue, due-soon, blocked, and inactive
items. Manager views include the manager and people whose org records
explicitly name that manager; reporting lines are never inferred from titles.
Thresholds use `FOLLOWTHROUGH_DUE_SOON_DAYS` (default `2`) and
`FOLLOWTHROUGH_INACTIVE_DAYS` (default `5`).

Daily follow-through is a user-created scheduled job. The job may preapprove
only `send_followthrough_briefings`; the scheduler keeps the rest of the action
catalog blocked. Each run sends risk-first individual asks through saved
delivery routes, sends manager rollups, stores exact source-item references,
and records missing routes or delivery failures in `check-ins`. A reply creates
a readable proposal scoped to that person's referenced items. Shared records
change only after `approve pa-…`; updates are written to their authoritative
work, commitment, graph, or PMO source.

For new work without an owner, `suggest_assignee` ranks active people using
mandate fit, stated capacity, current effort/risk load, and recent assignment
share. These are recommendations, not autonomous assignments. TaskBrain has no
colleague-calendar access; availability comes from the org capacity fields.

`explain_timeline` computes a prerequisite-first, business-day schedule from
graph dependencies, effort, ownership, capacity, and committed due dates. It
reports cycles, unavailable owners, missing-effort assumptions, and target-date
conflicts. `propose_timeline` remains approval-gated before it creates project
tasks and dependency edges.

Outbound work fanout (`assign_work`) needs an org `entraId` plus, for Teams
cards, a stored 1:1 conversation reference (the person opened TaskBrain once).
Graph 1:1 / To Do / Planner / Mail.Send run on the **worker** managed identity.
Grant those application roles with `./scripts/setup-followthrough.sh` after a
runtime split so worker, gateway, and admin are all covered. Follow-through
team/channel, Planner plan, and `FOLLOWTHROUGH_MAIL_FROM` remain optional
Bicep parameters and stay unset until those resource IDs exist.

The **execution graph** (`graph-nodes` + `graph-edges`) is shared operational
state: projects, tasks, owners, dependencies, source meetings, and evidence.
Graph projects/tasks are authoritative once graph writes are enabled. Org
people, meetings, and commitments remain authoritative in their existing
stores and are projected with deterministic IDs (`org-person:*`, `meeting:*`,
`commitment:*`). A normal personal task capture remains a private note/To Do
item; it is never silently published into the shared graph. Create a shared
graph task explicitly through the agent or Execution graph admin page.

**Memory facts** (`memory-facts`) sit beside those stores, not inside them.
Retain extracts 2–5 narrative facts after capture (user bank) and meeting
ingest (org bank, from the summary — never raw VTT). Recall fuses vector,
keyword, entity-hop, and temporal overlap with a token budget. Reflect
answers with citations and may update a **private** opinion; there is no
org-wide opinion network about people. World facts may propose
`supports` / `related_to` execution-graph edges for review. Tools:
`retain_memory`, `recall_memory`, `reflect_memory`. Admins inspect networks
and banks on `/admin/memory` and `/admin/graph`.

Edges are typed: `part_of`, `assigned_to`, `depends_on`, `originated_from`,
`supports`, and `related_to`. Explicit structural links and source projections
are accepted. Model-inferred links always enter as `proposed` and need review.
Dependency cycles, invalid endpoint type pairs, and self-links are rejected.
Agent traversal is capped at two hops / 100 nodes and combines vector seeds
with explicit neighbors; private nodes cannot be used as hidden traversal
bridges.

### Channels (Teams + iMessage)

Teams is the system of record and the only channel with Graph auth (To Do)
and full actions. The app is a **personal bot and a team/group-chat bot**:
1:1 chat still works; in a channel or group, @mention TaskBrain. Captures
file under the mentioner's Entra id. Channel messages that do not mention
the bot are ignored. Scheduled jobs and alerts still deliver to the **1:1**
conversation (open TaskBrain once so a conversation reference exists) — they
do not post into the team channel.

iMessage runs through **Photon** (`spectrum-ts`): a single
persistent gRPC stream in the App Service process handles inbound messages,
replies, and voice-memo bytes. Photon has no HTTP send endpoint, so the SDK
stream is the only viable two-way mode; no webhook or public URL is involved.

Identity: iMessage senders are E.164 phone numbers; the brain is keyed by
Entra object id. `config/channels.json` `identities` maps phone → userId and
doubles as the allowlist — unknown numbers are ignored silently (no reply, no
brain). DMs only; group chats are ignored. Inbound is deduped on `message.id`.

Recognized iMessage identities currently have `allowActions=true`, so Teams
and iMessage call the same agent and tools. Existing approval gates still
park write operations until an explicit `approve pa-x`; channel parity does
not bypass write approval. Unknown numbers remain silently rejected.

Both interactive adapters compose a short acknowledgement on the cheap model
tier before they persist the normalized text in `agent-requests`. The line
uses the sender's first name, reflects what they just sent, and never mentions
the queue. The name comes from the org directory record for that Entra id,
then the Teams display name, then the Microsoft 365 profile (`givenName`) via
app Graph. The phone → Entra id allowlist in `config/channels.json` is still
the only thing that decides who is texting; Graph only supplies the name. It is
composed before the durable write so it cannot arrive after the real answer.
Duplicate channel deliveries send nothing. A follow-up folded into an in-flight
request gets "Adding that to what I’m already doing." Greetings (`hi` / `hello`,
including a trailing comma) and probes (`test` / `ping`) are answered once on
the gateway and are not queued. That reply is stored first; if it never goes
out, the gateway sweeper sends a miss notice and then the original line. Voice
bytes are transcribed before this step and are never stored in Cosmos. The
isolated worker App Service claims one request at a time with an ETag and
10-minute lease, retries failures with backoff, and writes the result to
Cosmos. The gateway delivery pump sends it to the exact Teams conversation or
iMessage sender. Completed-but-undelivered results remain durable and delivery
is retried.

Admin, gateway, and worker use the same immutable image with
`TASKBRAIN_ROLE`, but each has its own App Service plan. A CPU-bound agent turn
therefore cannot starve dashboard requests, Bot Framework acknowledgements, or
Photon delivery. Never consolidate these roles onto one plan: separate apps on
one plan still share CPU and do not form a failure boundary.

The worker then runs the deterministic quality gate for probes (`test`, `ping`),
greetings (`hi` / `hello`, including a trailing comma) that were still queued,
repeated noise, punctuation/gibberish, and
context-free single words without a model call or durable note. Capability
questions (`help`, `what can you do`, `how does this work`) proceed to the
capture agent, which must call `explain_taskbrain` via the `user-orientation`
skill. It asks one focused question, or refuses credential/identity/policy
bypass attempts. The gate judges the requested operation rather than
threat-related vocabulary, so quoted security analysis and explicit incident
notes remain valid inputs.

The shared intent interpreter then resolves recent references, splits
genuinely separate requests, records explicitness and confidence, and assigns
`proceed`, `clarify`, `help`, or `refuse` before execution. Invalid output fails
closed to clarification. Clarification comes from an explicit clarify intent, low
confidence, or missing consent. Ambiguous or missing details alone do not stop a
request: the agent finds them with tools, the tool layer refuses a write whose
required argument is absent, and the risk policy clarifies an uncertain mutation
at call time. A short reply while a question is open is its answer. Clear reversible personal captures proceed; shared,
destructive, scheduled, costly, or broad operations are parked with a preview
for approval. An explicit evaluation — what do you think, is this sound, pressure-test, poke holes — is a read on the capture profile and uses the thoughtful-judgment skill. A bare “we should” is not that read. Filing an idea with no evaluation ask stays a quiet capture. A reply that answers an earlier clarifying question runs as a read (it can use read tools, never writes) and never asks a second question. A request with no domain runs on the capture profile and is logged as `domain_missing` in the activity log. Read requests go to the tool-capable agent with a read-only
envelope; the model chooses among the user guide, live calendar, meeting summaries, memory,
execution graph, org, and PMO tools from their capability descriptions rather
than from phrase-specific routing. Clarification before an uncertain mutation
and the unified risk policy on every tool call are always enforced; they are
not flags. The pre-intent triage classifier and its shadow/rollback flags were
retired; the intent interpreter is always the classifier. Set
`INBOUND_QUALITY_GATE_ENABLED=false` only as a narrow rollback. Activity stores the disposition and reason code for policy refusals, never the rejected text. Capability gaps are the exception: operators read unmet asks on `/admin/unmet`, which keeps the ask, the limit, and the alternative for about 30 days. Policy refusals stay reason codes and are not listed there.

### Context-rot policy (why the bot stays fast forever)

The model never sees the whole Teams or iMessage thread. Per call it sees: system prompt
(+ up to 8 ranked lessons for agent calls) + at most 24 structured turns on the private thread
(or that group chat's own doc) + one rewritten summary of turns that fell off
the cap + the new message + explicitly retrieved notes. The summary is placed
in a system message inside an untrusted block, expires with the session (24-hour
item TTL), and is not a memory fact. Inside one tool run, `promptBudget.ts`
shortens older tool evidence (keeping record ids) and then drops older turns
if the prompt still exceeds the route's context budget. Undo and unanswered
questions still expire after 15 minutes. Stored outcomes and references make
follow-ups useful without unbounded history. Memory lives in stores, not chat.

## 3. Configuration surfaces

These config files change behavior without code:

- **`config/mcp.servers.json`** — integrations. Per server: `url` or `urlEnv`
  (live URL from an app setting), `authEnv`
  (env var holding the bearer token), `allowTools` (allowlist; omit = all),
  `confirmTools` (writes that park for human approval), `enabled`.
  Vendor systems of record go here (Smartsheet). Repeated unmet requests on
  `/admin/unmet` are disabled connector candidates; add one only when that
  system has an API. Public web search and page reads use Tavily, not a browser.
- **`config/agents.json`** — profiles. Per profile: `persona` (system
  prompt), `tools` (exact names or `server__*` globs; no profile uses `"*"`),
  `context` (prompt blocks it pays for: `org`, `checkins`,
  `smartsheet-catalog`; `capture` lists none), `route` (task class), and
  `skills` (runtime workflow names). `default` names the fallback profile.
  Profiles: `capture` (tier 1, default), `team` and `pmo` (tier 2, chosen by
  intent domain), `digest` (scheduled synthesis).
- **`config/evals/`** — `intent.tier{1,2}.json` and `agent.tier{1,2}.json`.
  Tier 1 gates `intent-eval.yml`; tier 2 is informational. Run locally with
  `npm run intent:evaluate -- --tier 1` / `npm run agent:evaluate -- --tier 1`
  (needs Foundry credentials). `intent.holdout.json` is a held-out set, run with
  `npm run intent:evaluate -- --file config/evals/intent.holdout.json`; never tune
  prompts against it. Both evals report per-case latency p50/p95. The agent eval
  grades the live interactive read envelope, the same tools a user's turn gets. `npm run evals:export` pulls recent real
  requests and their intent plans into `candidates.local.json` for labeling.
- **`config/skills.json`** — repeatable TaskBrain workflows injected into
  profiles. A skill defines when it applies, required tools, and ordered
  instructions. Skills orchestrate tools; they are not callable tools
  themselves. Do not hide shared behavior in personal lessons.
- **`config/channels.json`** — iMessage `enabled`, `allowActions`, and the
  `identities` phone→userId map (which is also the allowlist).
- **`config/smartsheet.json`** — PMO catalog: alias → optional `sheetId` /
  `workspaceId` + one-line purpose. Injected into agent prompts as names/ids
  only. Empty `sheets` is valid (search by name). Never put the API token here.
- **`config/model.routes.json`** — task class → deployment env var
  (`CHEAP_DEPLOYMENT`, `STANDARD_DEPLOYMENT`, `PREMIUM_DEPLOYMENT`), max
  tokens, temperature, and the `triage`→`agent` escalation rule (`triage` is
  the task class the intent interpreter runs on). Context-window
  fitting reads `maxTokens` and optional `contextTokens` from the same file.

### Environment variables

Bicep writes the settings it owns on every deploy. A row whose source is a
code default is optional: set it as an app setting to override, and a portal
edit of that name survives the next deploy. For local runs, `.env`
(gitignored, patched by bootstrap.sh) supplies the same names.

| Var | Purpose | Source |
|---|---|---|
| `MicrosoftAppId` / `MicrosoftAppPassword` / `MicrosoftAppTenantId` / `MicrosoftAppType` | bot identity | GitHub secrets `BOT_APP_ID`, `BOT_APP_PASSWORD` (bootstrap) + tenant() |
| `FOUNDRY_ENDPOINT` / `FOUNDRY_API_KEY` | Azure AI Foundry (OpenAI-compatible) | Bicep resource + `listKeys()` |
| `CHEAP_DEPLOYMENT` / `STANDARD_DEPLOYMENT` / `PREMIUM_DEPLOYMENT` / `EMBED_DEPLOYMENT` | model tiers | Bicep deployments `cheap`/`standard`/`embed` (PREMIUM = standard until you add a larger deployment) |
| `SPEECH_REGION` / `SPEECH_KEY` | Azure AI Speech | Bicep + `listKeys()` |
| `STORAGE_CONNECTION_STRING` / `NOTES_CONTAINER` / `MEETINGS_CONTAINER` | Blob notes + meeting summaries | Bicep + `listKeys()` |
| `COSMOS_ENDPOINT` / `COSMOS_KEY` / `COSMOS_DB` | Cosmos DB | Bicep + `listKeys()` |
| `MEETING_VIEWERS` | bootstrap Entra ids allowed to query meetings/commitments | Bicep default Adam+Val; also anyone with org role `Meeting viewer` |
| `EXECUTION_GRAPH_ENABLED` | expose graph projection, recall, API, and admin view | Bicep `true` |
| `EXECUTION_GRAPH_WRITES_ENABLED` | expose human/agent project-task mutations | GitHub repository variable, default `false` |
| `GRAPH_WORKSPACE_ID` | shared Cosmos partition / workspace identity | Bicep `org` |
| `INTENT_CONFIDENCE_THRESHOLD` | minimum confidence before mutation | Bicep `0.72` |
| `INBOUND_QUALITY_GATE_ENABLED` | no-write handling for probes, fragments, noise, and safeguard bypass attempts | repo variable; default `true` |
| `MEETING_TTL_DAYS` / `COMMITMENT_TTL_DAYS` | Cosmos TTL for meeting docs / commitments | Bicep 90 / 180 |
| `MEETING_ORGANIZERS_PER_RUN` | Function round-robin batch size | Function app setting (25) |
| `PLAUD_INGEST_ENABLED` | poll mapped Plaud accounts for meeting metadata | GitHub repository variable, default `false` |
| `PLAUD_KEY_VAULT_URL` / `PLAUD_TOKEN_SECRET_NAME` | OAuth token map read and rotated by the Function | Bicep Key Vault; secret populated by `plaud:import-token` |
| `GRAPH_CONNECTION_NAME` | Bot Service OAuth connection name | Bicep constant `graph-connection` |
| `CALENDAR_LOOKBACK_DAYS` | bounded range for requester-only `/me/calendarView` searches | optional; code default 730 |
| `SMARTSHEET_API_TOKEN` | bearer for mcp.smartsheet.com | GitHub **repo** secret (already set); Bicep copies it to App Service. Do not re-run bootstrap. |
| `WEB_SEARCH_API_KEY` | Tavily key for `web_search` and `read_public_page` | GitHub secret (optional); Bicep copies it |
| `SPECTRUM_PROJECT_ID` / `SPECTRUM_PROJECT_SECRET` | Photon iMessage; blank disables channel | GitHub secrets (optional) |
| `ADMIN_APP_ID` / `ADMIN_APP_SECRET` | App Service Easy Auth (TaskBrain Admin Entra app) | GitHub secrets (bootstrap / `scripts/setup-admin-sso.sh`) |
| `ADMIN_AAD_OBJECT_ID` | admin alert recipient | GitHub secret (bootstrap = signed-in user) |
| `DAILY_TOKEN_BUDGET` / `JOBS_TIMEZONE` | ops knobs | Bicep params (defaults 5,000,000 / America/Chicago) |
| `RUN_COST_CEILING_USD` | stop one run after this much estimated model spend | code default `2`; optional app setting, not written by Bicep |
| `REQUEST_CONCURRENCY` / `DELIVERY_CONCURRENCY` / `ORCHESTRATOR_JOBS_PER_TICK` | how many requests, deliveries, or due jobs run at once. Two items for the same person still run one after the other | code default `3` each; optional app settings, not written by Bicep |
| `REQUEST_DEADLINE_MS` | abort one queued request or scheduled job | code default `240000` |
| `WEBHOOK_SECRET` | HMAC secret for `POST /api/hooks/:source` other than Graph | optional app setting. Unset returns 404 |
| `GRAPH_WEBHOOK_CLIENT_STATE` | expected `clientState` on Graph notifications to `/api/hooks/graph` | optional app setting. The endpoint does not create the subscription |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | telemetry | Bicep |
| `CONFIG_DIR` | override config folder (tests/local only) | unset in prod |

Model catalog note: Bicep params default to `gpt-4.1-mini` on the `cheap`
deployment, `gpt-5-mini` on `standard`, and `text-embedding-3-small` on
`embed`. `PREMIUM_DEPLOYMENT` points at `standard` until a larger deployment
exists. List prices for those deployment names live in `src/services/modelCost.ts`;
update them when a deployment is pointed at a different model. Verify
availability in your region's Foundry catalog.

Model candidates are deployed through IaC, not the portal. `infra/eval-models.bicep`
defines eval-only deployments (`eval-intent-gpt54mini`, `eval-agent-gpt55`,
`eval-agent-gpt62sol`) on the existing Foundry account. The manual
`model-candidates` workflow deploys them with the same `production` OIDC
environment as `deploy.yml`; `infra/main.bicep` and production app settings do
not change. To compare a candidate, run `intent-eval` manually with
`cheap_deployment` / `standard_deployment` set to the candidate name. Promoting
one to production means changing the `cheap`/`standard` params in `main.bicep`
and `deploy.yml`, then merging to `main`. Claude-family models also need an
Anthropic client in the router before they can serve traffic. `config/model.routes.json`
`fallbacks` switch task class only after the single Foundry circuit is
already open. They are not a second region or a second provider.

## 4. Deploy runbook (exact order)

**Prereqs:** az CLI 2.60+, Node 22, `gh` CLI (optional but recommended), an
account with Application Administrator + Owner on the subscription, a GitHub
repo, org permission to upload Teams apps.

1. **Bootstrap (one-time, out of band):**
   `./scripts/bootstrap.sh <org>/<repo> rg-taskbrain eastus`
   Creates the bot app registration (+2-year secret, delegated Graph Tasks.ReadWrite, Calendars.ReadWrite, Mail.ReadWrite, Mail.Send, Mail.Read.Shared, and Files.ReadWrite.All,
   admin consent, OAuth redirect), the CI app with GitHub OIDC federation and
   Contributor + RBAC Administrator on the RG, required resource providers,
   the resource group, and the TaskBrain Admin Entra app (assignment-required
   Easy Auth for `/admin`; Adam = Admin, Valerie/Joseph Ryan = Reader). Patches
   `teams-app/manifest.json` and `.env`. If `gh` is authenticated it sets all
   required GitHub secrets and creates the `production` environment; otherwise
   it prints them for you to paste. Idempotent; re-runs mint a new bot secret
   (update `BOT_APP_PASSWORD` if so). Already-deployed environments: run
   `./scripts/setup-admin-sso.sh <org>/<repo> rg-taskbrain` instead — that
   creates only the Admin app and does not rotate the bot secret.
2. **Local sanity:** `npm ci && npx tsc --noEmit && npm test`. (Also
   review Bicep model params against your region's Foundry catalog.)
3. **Push to `main`.** Pipeline: build → tests → OIDC login → build
   `taskbrain` in ACR → Bicep (all resources including Flex
   Consumption Function + meeting Cosmos containers, ACR, three model
   deployments, every app setting, Bot OAuth) → isolated admin/gateway/worker
   App Service restarts and health checks → zip-deploy
   the meeting ingest Function. The app image is built before Bicep so App
   Service is not pointed at a missing tag. Optional: set `WEB_SEARCH_API_KEY` in GitHub secrets so
   `web_search` works. The deployment creates graph containers and enables
   read-only graph projection. Agent/admin graph writes remain hidden unless
   the GitHub repository variable `EXECUTION_GRAPH_WRITES_ENABLED` is exactly
   `true`.
4. **Meeting ingest tenant grant (once, after the Function exists):**
   `./scripts/setup-meeting-ingest.sh rg-taskbrain` then the printed Teams
   PowerShell (application access policy + Graph transcript access). Wait
   ~30 minutes, then confirm `/admin` ingest health after a poll.
5. **Teams package:** add `color.png` (192×192) and `outline.png` (32×32)
   beside the patched manifest; zip the three at the root; Teams admin center →
   Manage apps → Upload new app (bump manifest version on each upload). To
   @mention in a channel: add TaskBrain to that team (Apps → TaskBrain → Add
   to a team). Scope org-wide via app permission policy if desired.
6. **iMessage via Photon (optional):** create a project at app.photon.codes,
   provision a line, add `SPECTRUM_PROJECT_ID` / `SPECTRUM_PROJECT_SECRET` as
   GitHub secrets (`gh secret set …`), fill `config/channels.json` identities
   (E.164 phone → Entra object id: `az ad user show --id user@domain --query
   id`), push. Logs show `[imessage] Photon stream connected`.
7. **Smartsheet:** repo secret `SMARTSHEET_API_TOKEN` is already set; a
   normal deploy copies it to App Service. Fill `config/smartsheet.json`
   aliases when you know sheet ids. Ask a PMO question in chat; writes require
   `approve pa-x`.
8. **Verify:** "hello" → welcome; a text task → To Do (or brain fallback); a
   voice memo → transcribed capture; "what did I capture today?" → recall;
   "every Friday at 4 summarize open Smartsheet risks" → job scheduled;
   on `/admin/meetings`, select one discovered transcript and queue its
   summary; the next Function run moves it through processing → summarized;
   Adam/Val: "what did we decide last week?" / "what's overdue?" uses meeting
   tools; another user is denied.
9. **Execution graph rollout:** leave writes off for the first deploy. Run
   `npm run graph:backfill` with production environment variables to inspect
   shared-source counts and unresolved owners; it does not write by default.
   Apply with `npm run graph:backfill -- --apply`, inspect `/admin/graph` for
   orphan counts and projected commitments, then set the GitHub repository
   variable `EXECUTION_GRAPH_WRITES_ENABLED=true` and redeploy. Roll back
   writes by setting it to `false`; projections and reads continue. Roll back
   the entire feature with Bicep `executionGraphEnabled=false`. The backfill is
   idempotent and never scans or publishes personal notes.

Ordering constraint: bootstrap must run before the first pipeline
(federated credential, RBAC, RG, providers, secrets). Everything else is
order-independent and re-runnable.

## 5. Operations

- **Dashboard:** `https://<app>.azurewebsites.net/admin` — Entra login; only
  users assigned to the **TaskBrain Admin** enterprise app. Sidebar sections:
  **Overview** (today’s KPIs, budget, discovery snapshot), **Capabilities**
  (agent skills + native/MCP tools), **Integrations** (status vs catalog;
  tokens never displayed), **Usage** (models, channels, tools, people,
  events), **Org** (people, teams, named roles), **Meetings** (availability + selected summary queue), **Jobs**,
  **Memory**. Usage separates origin, channel, input mode, and tokens by
  origin; legacy meeting events normalize to internal discovery instead of
  unknown. Auto-refreshes 60s. Add
  viewers in Entra → Enterprise applications → TaskBrain Admin → Users and
  groups. On the admin app, `/healthz` and `/readyz` stay anonymous so App
  Service probes and the deploy smoke test keep working. The dashboard and
  admin APIs stay behind Entra.
- **Execution graph:** `/admin/graph` is an interactive, non-auto-refreshing
  Cytoscape view. Search or filter by type/status/owner, inspect dependencies
  and source evidence, edit TaskBrain-owned projects/tasks, and accept/reject
  proposed links. People, meetings, and commitment projections are read-only;
  edit their source system. The accessible list beneath the canvas provides
  the same selection path without pointer-only graph navigation. Page state
  and viewport stay local to the browser.
- **Alerts (push):** job failures after final retry → owner + admin; budget
  trip → admin, once per day. Delivery requires the recipient to have
  messaged the bot at least once (conversation reference).
- **Budget guard:** past `DAILY_TOKEN_BUDGET`, all non-triage calls run on
  the cheap tier until midnight UTC. Counter rebuilds from the activity log
  every 5 min (restart/scale-out safe). One run also stops past
  `RUN_COST_CEILING_USD` (default $2). `model_call` events include `costUsd`
  when the deployment has a list price.
- **Integrations page:** on App Service, status includes a cached Graph
  application probe and whether Plaud accounts are configured. Locally those
  live probes stay off. Webhook readiness is whether `WEBHOOK_SECRET` or
  `GRAPH_WEBHOOK_CLIENT_STATE` is set.
- **Approvals:** parked writes expire in 1h. Approve/deny by replying
  `approve pa-xxxx` / `deny pa-xxxx` in the same chat.
- **Job admin from chat:** "list my jobs", "cancel <name>" (agent tools).
- **Logs:** App Insights (infra), `activity` container (app events, 30-day
  TTL), App Service log stream for console output.
- **Cost posture at personal scale:** ~$20–60/mo lean (Cosmos vector search)
  — dominated by model tokens; the cheap-tier triage and budget guard are the
  levers. Public web reads are Tavily API calls, not a resident browser container.

## 6. Iteration recipes

**Add an external integration:** add an entry to `config/mcp.servers.json`
(url or `urlEnv`, `authEnv`, tight `allowTools`, writes in `confirmTools`), set the token
app setting, deploy. Tools appear namespaced `server__tool`. Optionally give
a specialist profile access via a `server__*` glob in `config/agents.json`.

**Give the agent public-web research:** native `web_search` and `read_public_page`
both call Tavily (`WEB_SEARCH_API_KEY`). Search first; read a URL only when the user
named it or a hit must be opened. Caps: 3 searches and 3 page reads per message. The cap resets on the next message. A used-up search is not a capability gap.
SSRF blocks `file:`, localhost, and private IPs before the URL is sent.
Page text is truncated and is never written to Cosmos/Blob unless the user asks to
`save_note`. There is no browser, click, type, or login. JavaScript-only pages
can come back thin. `digest` does not get search.

**Use the execution graph:** ask "what is blocked on Project X?", "who owns
the launch tasks?", or "why does this work exist?" so the agent uses
`search_execution_graph` and follows accepted edges. Explicitly ask "create a
shared task/project" to use `create_graph_task` / `create_graph_project`;
ordinary captured tasks stay private. `update_graph_item` changes TaskBrain-
owned records. `propose_graph_relationship` is the only inference path and
cannot self-approve. Keep queries narrow; the two-hop/100-node cap is a
safety and context-budget boundary, not a paging target.

**Add/adjust an agent profile:** edit `config/agents.json`. Persona = system
prompt; keep tool allowlists minimal; list only the `context` blocks the
profile needs; pick the route by cost (agent for tool work, digest only for
scheduled synthesis). A new profile that should be reachable from chat also
needs a domain in `src/services/intent.ts` (`INTENT_DOMAINS`), a mapping in
`src/services/profiles.ts`, and tier-2 eval cases. Do not widen `capture`.

**Add/adjust a TaskBrain skill:** edit `config/skills.json`, then attach its
name to profile `skills` in `config/agents.json`. The Admin Capabilities page
shows runtime skills separately from agent profiles and callable tools.

**Retier models:** change the `*_DEPLOYMENT` app settings (no deploy), or
edit `config/model.routes.json` to add task classes / change limits (deploy).
Check `/admin` token-by-model afterward to confirm the shift.

**Add a native tool:** one object in the matching `src/tools/native/<domain>.ts`
array: `{ definition, effect, reversible, scheduledRead?, enabled?, handler }`.
Handlers return strings and throw nothing (errors return as text so the model
can recover); registry-level facts arrive via the `run` argument. Then add the
name to the profiles that should see it (tier-1 tools go in `capture` only if
`test/profiles.test.ts` still passes) and an eval case. New domains register in
`src/tools/native/index.ts`.

**Add a scheduled behavior:** don't add timers — tell the bot to schedule it,
or insert a `jobs` doc. The orchestrator is the only clock.

**Change note structure:** `brain.ts::renderMarkdown` controls the markdown;
keep YAML frontmatter + `[[wikilinks]]` (Obsidian compatibility is a feature
contract). If embedding dimensions change, update the Bicep vector policy and
re-embed.

**Change a runtime setting or secret:** app settings are owned by Bicep —
edit `infra/main.bicep` params/defaults or the GitHub secret, then push.
Hand-edits in the portal are overwritten on the next deploy by design.

**Change behavior without a rebuild:** `config/*.json` ships in the deploy
zip and is read at boot via `src/config.ts`; edit, commit, push (the deploy
is the restart). `CONFIG_DIR` can point at an alternate folder locally.

**Add a channel:** write an adapter in `src/channels/` that resolves the
sender to a canonical userId, builds the envelope, and calls
`enqueueAgentRequest` (see `bot.ts` and `channels/photon.ts`). Do not call
`processCapture` from the adapter. Start the adapter from
`src/runtime/gateway.ts`. Register proactive delivery in
`channels/deliver.ts` and a channel value in `channels/types.ts`. Default
`allowActions` to false. The worker (`requestWorker.ts`) is the only runtime
caller of `processCapture`; the gateway delivery pump renders the stored result.

**Go multi-agent (only when needed):** signals — agent runs hitting the
8-round cap regularly, jobs queueing behind slow ones, or profiles needing
separate auth boundaries. Path: lift a profile to its own worker consuming a
Service Bus queue; the profile format, registry, and per-agent activity
logging already support it. Do not pay this tax early.

## 7. Invariants (agents: keep these true)

1. Chat history never enters prompts beyond 24 structured turns on the private
   thread (or the group chat's own document) plus one rewritten summary of
   turns that fell off that cap. The summary expires with the session (24-hour
   item TTL), is wrapped as untrusted, and is not a memory fact. Full channel
   threads are never ingested. One run's prompt is also fit to the route
   context window by `promptBudget.ts`.
2. Every LLM call goes through `router.route()` — no direct client calls —
   so budget, the per-run cost ceiling, the abort signal, routing, and token
   logging stay complete. The inline intent prompt is part of the
   behavior version.
3. Shared, destructive, scheduled, costly, or broad operations—native or
   MCP—require a user-visible preview and explicit approval. This is
   `evaluateOperation` in `dispatch()`, unconditionally; MCP `confirmTools`
   only classify a tool's effect. Clear reversible personal captures may execute.
4. Notes remain plain markdown in Blob with frontmatter + wikilinks.
5. User knowledge → `notes`; agent operational knowledge → `agent-memory`;
   org structure → `org`; shared work → execution graph; dated epistemic
   facts → `memory-facts`. Never cross-filed. Lessons stay capped.
6. The worker App Service orchestrator is the only scheduler for chat jobs; jobs
   are data; claims are etag-conditioned. Meeting ingest is a separate
   Functions timer (Graph polling), not a chat job.
7. Logging and alerting are non-fatal: their failures never break the
   capture pipeline.
8. No secrets in the repo. CI authenticates via OIDC only.
9. A capture is never silently lost: every path ends in a saved artifact or
   an explicit error message to the user.
10. All channels enqueue a stable event id, canonical identity, conversation
    scope, declared capabilities, and exact response destination before
    `processCapture()` runs. Adapters only authenticate, normalize, enqueue,
    and render; no intent logic lives in an adapter.
11. Non-Teams senders must resolve to a canonical userId through
    `config/channels.json` before anything runs. Never auto-provision a brain
    for an unknown identity.
12. Channel capabilities are structured policy, not a permissive boolean.
    Group or weak-identity traffic cannot mutate; future channels must declare
    identity assurance, scope, write capabilities, and approval UX.
13. Config is read only through `src/config.ts::loadConfig` (never imported
    as a module — it lives outside `rootDir`). Every required `process.env`
    read in `src/` has a matching app setting written by `infra/main.bicep`.
    Optional knobs with a code default (`RUN_COST_CEILING_USD`, the
    concurrency caps, `REQUEST_DEADLINE_MS`, webhook secrets) are listed in
    §3 and are not overwritten by Bicep.
14. Public-web research is Tavily only: `web_search` and `read_public_page`.
    There is no browser, login, or Chromium container. Page text is not stored
    in the brain unless the user explicitly `save_note`s a summary.
15. Personal notes and ordinary task captures are never published to the
    shared execution graph implicitly. Promotion must be explicit.
16. Graph source projections are deterministic and read-only. Update people,
    meetings, or commitments in their source store; only TaskBrain-owned
    projects/tasks are directly editable.
17. Agent-inferred graph relationships remain `proposed` until a human
    accepts them. Accepted dependency edges must remain acyclic.
18. With clarification enforcement enabled, ambiguous or inferred mutations
    always clarify before execution. Tool descriptions and prompts are not
    authorization boundaries.
19. New scheduled jobs run only the read-only tool envelope captured when
    approved; legacy jobs receive and persist the safe envelope on first run.

## 8. Known gaps / roadmap

- Key-based Cosmos/Storage auth → migrate to managed identity + RBAC data
  plane once stable.
- Single Smartsheet service token → per-user OAuth before broad rollout.
- Grow tier-1 evals from production: run `npm run evals:export`, label the
  candidates, and move them into `config/evals/*.tier1.json`. Retire the
  `domain_fallback` keyword regex in `profiles.ts` once the activity log shows
  the interpreter names domains reliably.
- Teams package publishing via Graph API in CI (manifest changes are rare;
  manual upload is fine for now).
- iMessage identity map is static config; a Teams-issued link code flow
  would let users self-enroll phone numbers.
- Weekly digest job: create via chat once deployed ("every Friday at 4pm
  summarize this week's captures, overdue meeting commitments, and open
  Smartsheet risks") as Adam or Val so `list_commitments` is allowed.
- Graph change notifications can be received at `POST /api/hooks/graph`
  (validation handshake plus `GRAPH_WEBHOOK_CLIENT_STATE`). Creating and
  renewing the subscription, and turning a notification into agent work, is
  not built. Other sources use `WEBHOOK_SECRET` and are logged only.
- Deployment slots need Standard or higher. The plan SKU is B1, so there is
  no staging slot.
- Worker-to-gateway delivery still uses the static `DELIVERY_GATEWAY_TOKEN`.
  It is not a Key Vault reference and not managed identity.
- The answer verifier still defaults to shadow mode (`MODEL_VERIFIER_SHADOW`).
  Flagged answers are logged and still sent until that flag is turned off.

## 9. Troubleshooting quick hits

- **Pipeline infra job fails "missing required secrets":** run
  `scripts/bootstrap.sh` (with `gh` logged in) or paste the printed secrets.
- **tsc "not under rootDir":** something imported `../../config/*.json` as a
  module. Use `loadConfig()` from `src/config.ts` instead.
- **Model deployment creation fails:** the model name/version isn't in your
  region's catalog — adjust the `*ModelName/Version` Bicep params.
- **Bot silent in Teams:** check App Service log stream; verify
  `MicrosoftApp*` settings and that the bot endpoint is
  `https://<app>.azurewebsites.net/api/messages`; confirm the Teams channel
  is enabled on the bot resource.
- **Voice memos fail:** attachment download needs the connector token
  (Teams-served URLs); confirm `supportsFiles: true` in the manifest and
  Speech key/region.
- **To Do errors → "saved to brain instead":** OAuth connection name must
  equal `GRAPH_CONNECTION_NAME`; test the connection in the bot resource
  blade; confirm consent for Tasks.ReadWrite, Calendars.ReadWrite, Mail.ReadWrite, Mail.Send,
  Mail.Read.Shared, and Files.ReadWrite.All.
- **Send or shared-mailbox search returns Graph 403:** Mail.Send and Mail.Read.Shared were added
  to the bot registration and OAuth connection after first rollout. Grant admin consent on the
  bot app registration. Users who signed in before the change may need a fresh sign-in before
  their stored token carries the new scopes. Shared-mailbox search also needs Exchange read
  permission on `SHARED_MAILBOX` for that user.
- **No MCP tools:** check `SMARTSHEET_API_TOKEN`; console logs
  `[mcp] failed to connect` per server; the bot degrades gracefully, so
  capture still works.
- **Web search always "not configured":** set repo secret `WEB_SEARCH_API_KEY`
  (Tavily `tvly-…` Bearer token from [app.tavily.com](https://app.tavily.com/))
  and redeploy so Bicep copies it. Search and public page reads both use that key.
- **CI fails `AuthorizationFailed` on `Microsoft.X/register/action`:** provider
  registration is subscription scope and the CI identity only has rights on
  `rg-taskbrain`. Register once as an owner:
  `az provider register -n Microsoft.App --wait` (same for
  `Microsoft.OperationalInsights`, `Microsoft.ManagedIdentity`), or re-run
  `scripts/bootstrap.sh`. Do not add provider registration to the pipeline.
- **App Service revision fails because the image tag is missing:** the pipeline
  builds `taskbrain:<git-sha>` in ACR before Bicep points App Service at it.
  Public web does not use a Container App. If an old `ca-browser-*` app is still
  running, the deploy job deletes it.
- **Jobs not firing:** orchestrator logs each run; check `jobs` docs'
  `nextRun`/`enabled`; remember one-offs self-disable and claims push
  `nextRun` forward ~10 min while running.
- **iMessage silent:** check `[imessage]` log lines — disabled if
  `SPECTRUM_PROJECT_ID` is empty or `enabled:false`; "ignoring unknown
  sender" means the number isn't in `identities` (E.164 format, with `+`);
  verify SDK method names against the installed `spectrum-ts` version.
- **Budget seems stuck cheap:** it resets at midnight UTC; check `/admin`
  token totals vs `DAILY_TOKEN_BUDGET`. Usage → Tokens by origin identifies
  chat, scheduled, and admin-triggered meeting-summary consumption.
- **Dashboard login AADSTS50105:** the user is not assigned to **TaskBrain
  Admin**. Entra → Enterprise applications → Users and groups → Add, then
  choose the **Admin** or **Reader** role. Admin can mutate; Reader is read-only.
- **Dashboard returns 403 after sign-in:** the enterprise-app assignment is
  missing an Admin/Reader role (old default-access assignments do not qualify).
  Re-run `scripts/configure-admin-roles.sh`.
- **Dashboard sign-in returns an HTTP error after authenticating:** the
  registration must issue ID tokens — Easy Auth uses
  `response_type=code+id_token`. Entra → App registrations → TaskBrain Admin →
  Authentication → Implicit grant → check **ID tokens**.
- **`/admin` returns 401 from curl:** expected. Easy Auth only redirects
  requests that look like browsers; non-browser clients get a bare 401.
- **Transcript discovery Graph 403:** run `scripts/setup-meeting-ingest.sh` and
  the printed Teams PowerShell. `EnableGraphTranscriptAccess` is independent
  of in-meeting transcription. Policy can take ~30 minutes.
- **400 `max_tokens` / `temperature` unsupported:** gpt-5-class deployments
  need `max_completion_tokens` and the default temperature. Deployment names
  (`cheap`, `standard`) don't reveal the model, so `router.ts` learns this
  from the first rejection, retries, and caches it per deployment for the
  process. A cold start re-learns it (one retried call).
- **Function has no functions after deploy:** Flex Consumption needs the zip
  at the `fn-packages` container; CI `config-zip` step must succeed after
  infra created `functionAppName`.
- **Execution graph is empty:** confirm `EXECUTION_GRAPH_ENABLED=true` on both
  App Service and the meeting Function, then dry-run/apply
  `npm run graph:backfill`. Missing embeddings on older projected records are
  repaired by the same idempotent backfill.
- **Execution graph is read-only:** this is the safe rollout default. Set the
  GitHub repository variable `EXECUTION_GRAPH_WRITES_ENABLED=true` and
  redeploy after reviewing the backfill. Do not hand-edit the App Service
  setting; Bicep overwrites it.
- **Graph editor returns 409:** the item changed after the page loaded or the
  dependency would create a cycle. Reload the graph and reapply a valid edit.
- **Graph canvas is blank but the list works:** verify
  `/admin/assets/graph.js` returns JavaScript. `npm run build` creates the
  local bundle; `npm run dev` builds it once before starting the watcher.
- **A request was acknowledged but never finished:** open `/admin/recovery`.
  Processing and delivery are separate. A quarantined request keeps its id for
  30 days. Replay is allowed only for a production Admin, with a valid CSRF
  token, when `RECOVERY_REPLAY_ENABLED=true` and no tool call has an unknown
  outcome. Delivery retry does not rerun the model.
- **`/healthz` is green but work is stuck:** `/healthz` is process liveness.
  `/readyz` checks Cosmos and role heartbeats. App Service must keep probing
  `/healthz`; do not point it at `/readyz`, or a Cosmos blip restarts every
  instance. Deploy fails if `/readyz` is not 200. Admin Easy Auth excludes
  `/healthz` and `/readyz`; every other admin path requires Entra.
- **Alerts:** set the Bicep `alertEmail` parameter. Azure Monitor emails
  health, Cosmos availability, and Function failures. TaskBrain still sends
  the existing Teams admin alerts for queue and model failures.
- **Model quality changed:** `/admin/models` shows the real cheap, standard,
  premium, and embedding deployments. Premium currently aliases standard
  (`gpt-5-mini`). Recommendations compare quality, tool reliability, latency,
  and cost per successful outcome. A newer or cheaper model is not promoted
  automatically. Approve a separate deployment, canary it, and roll back if
  policy violations, corrections, quarantine, or groundedness regress.
- **Lessons disappeared from prompts:** missing status means a grandfathered
  approved lesson. With `MODEL_LEARNING_CANDIDATES_ENABLED=true`, only
  `approved` lessons are injected. Candidates wait for review.

