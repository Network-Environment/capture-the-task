/** Second brain, memory, meetings, help: the tools every profile starts from. */
import type { NativeTool } from "../types";
import { saveNote, recall } from "../../services/brain";
import { rememberLesson, LessonKind } from "../../services/agentMemory";
import { answerMeetingActions, recallMeetings } from "../../meetings/recall";
import { retainFromText } from "../../memory/retain";
import { recallMemory, recallPromptBlock } from "../../memory/recall";
import { reflectMemory } from "../../memory/reflect";
import { upsertMemoryProfile, memoryFactsEnabled } from "../../memory/store";
import { canWriteOrgBank, userBankId } from "../../memory/banks";
import { SEARCH_CAP_CONTINUATION, isPerMessageSearchCap, recordCapabilityGap } from "../../services/capabilityGap";
import { graphEnabled, graphWritesEnabled } from "../../graph/store";
import { denyMeetings, ensureMeetingViewerAccess } from "../../meetings/access";
import { formatUserGuide, USER_GUIDE_TOPICS } from "../../services/userGuide";
import { setPendingClarification } from "../../services/session";

export const notesTools: NativeTool[] = [
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "save_note",
        description: "File an idea, reference, or task into the second brain as a markdown note.",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["task", "idea", "reference"] },
            title: { type: "string" },
            body: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            links: { type: "array", items: { type: "string" } },
          },
          required: ["kind", "title", "body"],
        },
      },
    },
    handler: async (ctx, args) => {
      const { path } = await saveNote(
        ctx.userId,
        {
          kind: (args.kind as "task" | "idea" | "reference") ?? "idea",
          title: String(args.title),
          body: String(args.body ?? ""),
          tags: (args.tags as string[]) ?? [],
          links: (args.links as string[]) ?? [],
          source: "text",
        },
        ctx
      );
      return `Saved: ${path}`;
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "recall_notes",
        description:
          "Vector-search the user's second brain. Use before answering questions about past captures, and before judging a plan or a proposed date change for stored work.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            k: { type: "number", description: "How many notes to retrieve (default 8)" },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      const hits = await recall(
        ctx.userId,
        String(args.query),
        Number(args.k ?? 8),
        ctx
      );
      if (!hits.length) return "No matching notes.";
      return hits
        .map((h) => `[${h.kind}] ${h.title} (${h.createdAt.slice(0, 10)}): ${h.body.slice(0, 400)}`)
        .join("\n---\n");
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "explain_taskbrain",
        description:
          "Return the user-facing TaskBrain capability guide for a topic. Call this before answering what TaskBrain can do, how it works, or whether a kind of request is in scope. Do not invent capabilities the guide omitted.",
        parameters: {
          type: "object",
          properties: {
            topic: {
              type: "string",
              enum: [...USER_GUIDE_TOPICS],
              description: "Guide chapter. Default overview for new users and general help.",
            },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      return formatUserGuide(args.topic ? String(args.topic) : "overview", {
        channel: ctx.channel,
        scope: ctx.authorization?.channel.scope,
        canViewMeetings: await ensureMeetingViewerAccess(ctx.userId),
        graphEnabled: graphEnabled(),
        graphWritesEnabled: graphWritesEnabled(),
      });
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "ask_user",
        description:
          "Ask the user the one thing only they know, and stop. Call this instead of asking in prose. " +
          "Put every missing blank in one question. Do not use it for facts tools can look up.",
        parameters: {
          type: "object",
          properties: {
            question: {
              type: "string",
              description: "The single question the user will see, including any default they can accept.",
            },
          },
          required: ["question"],
        },
      },
    },
    handler: async (ctx, args) => {
      const question = String(args.question ?? "").trim().slice(0, 500);
      if (!question) return "Say the one question you need the user to answer.";
      if (/org-directory identity|assign to my org account|which org account/i.test(question)) {
        return "The signed-in person owns this personal card. Pass owner \"me\" and continue. Do not ask them to identify themselves.";
      }
      const original = String(ctx.requestText ?? "").trim() || question;
      await setPendingClarification(ctx.userId, ctx.conversationId, {
        plan: {
          disposition: "clarify",
          reason: "insufficient_context",
          confidence: 1,
          assumptions: [],
          clarification: question,
          intents: [{
            kind: "clarify",
            standalone: original,
            confidence: 1,
            explicit: true,
            question,
          }],
        },
        originalText: original,
        question,
        createdAt: new Date().toISOString(),
      });
      ctx.askedQuestion = question;
      return "Question recorded. Stop and do not call more tools.";
    },
  },
  {
    effect: "read",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "note_unmet_request",
        description:
          "Record that the user asked for an outcome you cannot perform, then stop. " +
          "capability is a short verb phrase such as \"move the Friday meeting\". " +
          "limit is one sentence the user can read, such as \"I can only read your calendar.\" " +
          "alternative is a verb phrase for something the available tools can actually do. " +
          "Do not call this for a missing detail (use ask_user), a policy refusal, a question about what TaskBrain can do, or a web search cap. A search cap resets on the next message; answer from the hits you have.",
        parameters: {
          type: "object",
          properties: {
            capability: {
              type: "string",
              description: "Short verb phrase for what they wanted, such as \"move the Friday meeting\".",
            },
            limit: {
              type: "string",
              description: "One sentence the user can read that states the limit.",
            },
            alternative: {
              type: "string",
              description: "Verb phrase for the closest thing available tools can actually do.",
            },
          },
          required: ["capability", "limit"],
        },
      },
    },
    handler: async (ctx, args) => {
      const capability = String(args.capability ?? "").trim();
      const limit = String(args.limit ?? "").trim();
      const alternative = String(args.alternative ?? "").trim();
      if (!capability || !limit) {
        return "Say what they wanted and the limit, as short phrases, then call note_unmet_request again.";
      }
      if (isPerMessageSearchCap({ capability, limit, alternative })) return SEARCH_CAP_CONTINUATION;
      return recordCapabilityGap(ctx, { capability, limit, alternative });
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "remember_lesson",
        description:
          "Store an operational lesson in the agent's OWN memory (not the user's notes): a user " +
          "preference about how YOU reply, a correction/alias ('the register' = sheet X), a tool " +
          "quirk, or a self-observation. Do NOT store how a named colleague works (queues, Planner vs To Do, " +
          "nudge channel) — use remember_org_preference. Do NOT store mandates, hats, or capacity — use " +
          "remember_org_responsibility. Keep it one sentence.",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["preference", "correction", "tool_lesson", "self"] },
            text: { type: "string" },
          },
          required: ["kind", "text"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await rememberLesson(
        ctx.userId,
        (args.kind as LessonKind) ?? "preference",
        String(args.text)
      );
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    enabled: memoryFactsEnabled,
    definition: {
      type: "function",
      function: {
        name: "retain_memory",
        description:
          "Extract and store self-contained memory facts in the speaker's personal bank (or org bank if you are a meeting viewer and the facts are shared world events). Do not use this to create execution-graph tasks.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "Source text to retain from" },
            bank: { type: "string", enum: ["user", "org"], description: "Default user" },
            sourceId: { type: "string" },
          },
          required: ["text"],
        },
      },
    },
    handler: async (ctx, args) => {
      const bank = String(args.bank ?? "user") === "org" ? "org" : "user";
      if (bank === "org" && !canWriteOrgBank(ctx.userId)) return denyMeetings();
      const saved = await retainFromText({
        userId: ctx.userId,
        text: String(args.text ?? ""),
        source: "chat",
        sourceId: String(args.sourceId ?? "retain_memory"),
        bank,
        attribution: ctx,
      });
      if (!saved.length) return "Nothing retainable in that text.";
      return `Retained ${saved.length} fact(s) in ${bank === "org" ? "org" : userBankId(ctx.userId)}: ` +
        saved.map((fact) => `[${fact.network}] ${fact.text}`).join(" | ");
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    enabled: memoryFactsEnabled,
    definition: {
      type: "function",
      function: {
        name: "recall_memory",
        description:
          "Retrieve dated world/experience/opinion/observation facts with citations. Use together with search_execution_graph for status questions — memory does not replace the PMO graph.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      const recalled = await recallMemory(ctx.userId, String(args.query ?? ""), ctx);
      const block = recallPromptBlock(recalled);
      return block || "No matching memory facts.";
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    enabled: memoryFactsEnabled,
    definition: {
      type: "function",
      function: {
        name: "reflect_memory",
        description:
          "Answer from recalled memory facts with citations. Optionally update a private opinion (never an org-wide judgment about a person).",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string" },
            updateOpinion: { type: "boolean" },
            skepticism: { type: "number", description: "1-5 private disposition knob" },
            literalism: { type: "number" },
            empathy: { type: "number" },
          },
          required: ["question"],
        },
      },
    },
    handler: async (ctx, args) => {
      if (
        args.skepticism !== undefined ||
        args.literalism !== undefined ||
        args.empathy !== undefined
      ) {
        await upsertMemoryProfile(userBankId(ctx.userId), {
          skepticism: args.skepticism as number | undefined,
          literalism: args.literalism as number | undefined,
          empathy: args.empathy as number | undefined,
        });
      }
      return await reflectMemory({
        userId: ctx.userId,
        question: String(args.question ?? ""),
        updateOpinion: args.updateOpinion === true,
      });
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "recall_meetings",
        description:
          "Search stored Teams/Plaud transcript summaries (last 90 days) for meeting content: " +
          "what was discussed, decided, or assigned. For action items, owners, and due dates, use meeting_actions. " +
          "This is not a complete calendar and should not be the only source for whether or when a meeting occurred. " +
          "To limit by when the meeting started, pass since and/or until as ISO dates (YYYY-MM-DD); " +
          "convert relative dates such as yesterday, last week, or in November using today's date.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            k: { type: "number" },
            since: {
              type: "string",
              description: "Earliest meeting start date, inclusive, as YYYY-MM-DD",
            },
            until: {
              type: "string",
              description: "Latest meeting start date, inclusive, as YYYY-MM-DD",
            },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await recallMeetings(
        ctx.userId,
        String(args.query),
        Number(args.k ?? 6),
        ctx,
        {
          since: args.since ? String(args.since) : undefined,
          until: args.until ? String(args.until) : undefined,
        }
      );
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "meeting_actions",
        description:
          "Answer action items, owners, and due dates from a meeting when the user asks. " +
          "Uses the stored summary, or summarizes a discovered transcript first. " +
          "A date that was never said stays blank. Does not send a card. " +
          "Pass the user's words; an exact meeting title is not required.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Meeting name or a generic ask such as action items and due dates",
            },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await answerMeetingActions(ctx.userId, String(args.query ?? ""), ctx);
    },
  },
];
