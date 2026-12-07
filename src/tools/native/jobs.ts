/** Scheduled jobs, long outcomes, and saved skills. */
import type { NativeTool } from "../types";
import {
  cancelJob,
  cancelJobById,
  jobSchedule,
  listJobs,
  resolveJob,
  scheduleJob,
  unresolvedJobMessage,
} from "../../services/scheduler";
import { continueOutcome, listOutcomes, parseOutcomeSteps, knownProfiles, startOutcome } from "../../work/outcomes";
import { latestToolTrace, saveUserSkill } from "../../services/savedSkills";

export const jobsTools: NativeTool[] = [
  {
    effect: "scheduled",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "schedule_job",
        description:
          "Create a recurring or one-off scheduled job from a natural-language request " +
          "('every Friday at 4pm summarize open Smartsheet risks'). The prompt you store " +
          "will be executed by this same agent, with the same tools, at each due time, " +
          "and the result is messaged to the user.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short human-readable job name" },
            cron: {
              type: "string",
              description:
                "Standard 5-field cron in the user's local time, e.g. '0 16 * * 5' for Fridays 4pm. " +
                "For one-off jobs use runOnce instead.",
            },
            runOnce: { type: "string", description: "ISO datetime for a one-time job (omit cron)" },
            prompt: { type: "string", description: "The instruction to execute at each run" },
            actionTools: {
              type: "array",
              items: { type: "string", enum: ["send_followthrough_briefings"] },
              description:
                "Narrow actions to approve with the schedule. Use send_followthrough_briefings only for requested recurring org check-ins.",
            },
          },
          required: ["name", "prompt"],
        },
      },
    },
    // The approver approves the read envelope as it stands now, not whatever exists at execution.
    prepareApproval: async (_ctx, args, run) => ({
      args: Array.isArray(args.allowedTools)
        ? args
        : { ...args, allowedTools: await run.scheduledReadToolEnvelope() },
    }),
    handler: async (ctx, args, run) => {
      const actionTools = run.scheduledActionToolEnvelope(args.actionTools);
      const readTools = Array.isArray(args.allowedTools)
        ? (args.allowedTools as string[]).filter(
            (tool) => run.operationMetadata(tool).effect === "read"
          )
        : await run.scheduledReadToolEnvelope();
      const job = await scheduleJob(ctx.userId, {
        name: String(args.name),
        cron: args.cron ? String(args.cron) : undefined,
        runOnce: args.runOnce ? String(args.runOnce) : undefined,
        prompt: String(args.prompt),
        conversationRef: ctx.conversationRef,
        allowedTools: [...new Set([...readTools, ...actionTools])],
        actionTools,
      });
      return `Scheduled "${job.name}" — next run ${job.nextRun}.`;
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "list_jobs",
        description: "List the user's scheduled jobs with next run times.",
        parameters: { type: "object", properties: {} },
      },
    },
    handler: async (ctx) => {
      const jobs = await listJobs(ctx.userId);
      if (!jobs.length) return "No scheduled jobs.";
      return jobs
        .map((j) => `${j.id} | ${j.name} | ${j.cron ?? "one-off"} | next: ${j.nextRun} | ${j.enabled ? "on" : "paused"}`)
        .join("\n");
    },
  },
  {
    effect: "destructive",
    reversible: false,
    definition: {
      type: "function",
      function: {
        name: "cancel_job",
        description:
          "Cancel a scheduled job by its id, name, or a short description of it ('the Friday risk digest'). " +
          "Call list_jobs first and pass the exact id when more than one job exists; an ambiguous " +
          "description cancels nothing and returns the candidates.",
        parameters: {
          type: "object",
          properties: { idOrName: { type: "string", description: "Job id (preferred), name, or description" } },
          required: ["idOrName"],
        },
      },
    },
    prepareApproval: async (ctx, args) => {
      const idOrName = String(args.idOrName);
      const match = resolveJob(await listJobs(ctx.userId), idOrName);
      if (!("job" in match)) return unresolvedJobMessage(idOrName, match);
      const { job } = match;
      return {
        args: { idOrName: job.id, id: job.id, name: job.name },
        preview: { cancel: job.name, id: job.id, schedule: jobSchedule(job) },
      };
    },
    handler: async (ctx, args) => {
      const outcome = args.id
        ? await cancelJobById(ctx.userId, String(args.id))
        : await cancelJob(ctx.userId, String(args.idOrName));
      if (!outcome.cancelled) ctx.toolFailure = outcome.message;
      return outcome.message;
    },
  },
  {
    effect: "scheduled",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "start_outcome",
        description:
          "Start a checkpointed multi-step outcome that continues after this reply and reports progress in this chat. " +
          "Each step names a profile (capture, pmo, or digest) and a prompt. Shared changes inside a step still wait for approval.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            prompt: { type: "string" },
            steps: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  profile: { type: "string" },
                  prompt: { type: "string" },
                  allowedTools: { type: "array", items: { type: "string" } },
                },
                required: ["profile", "prompt"],
              },
            },
          },
          required: ["name", "prompt"],
        },
      },
    },
    handler: async (ctx, args) => {
      const steps = parseOutcomeSteps(String(args.prompt ?? ""), args.steps, knownProfiles());
      if (typeof steps === "string") return steps;
      const job = await startOutcome(ctx.userId, {
        name: String(args.name ?? "Outcome"),
        prompt: String(args.prompt ?? ""),
        steps,
        conversationRef: ctx.conversationRef,
      });
      return `Started "${job.name}" (${job.id}). The first step runs shortly, and progress comes back to this chat.`;
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "continue_outcome",
        description: "Resume an outcome that is waiting on the user or on an approval they already handled.",
        parameters: {
          type: "object",
          properties: {
            idOrName: { type: "string" },
            note: { type: "string" },
          },
          required: ["idOrName"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await continueOutcome(
        ctx.userId,
        String(args.idOrName ?? ""),
        args.note ? String(args.note) : undefined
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
        name: "list_outcomes",
        description: "List the requester's checkpointed outcomes and their status.",
        parameters: { type: "object", properties: {} },
      },
    },
    handler: async (ctx) => {
      const jobs = await listOutcomes(ctx.userId);
      if (!jobs.length) return "No outcomes.";
      return jobs
        .map((job) => `${job.id} | ${job.name} | ${job.status} | step ${Math.min(job.cursor + 1, job.steps.length)} of ${job.steps.length}`)
        .join("\n");
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "save_skill",
        description:
          "Save the recent approved tool trace as a reusable skill. Running it later still waits for approval on shared changes. " +
          "scope user keeps it private; scope org is a shared write.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            when: { type: "array", items: { type: "string" } },
            tools: { type: "array", items: { type: "string" } },
            instructions: { type: "array", items: { type: "string" } },
            scope: { type: "string", enum: ["user", "org"] },
          },
          required: ["name"],
        },
      },
    },
    handler: async (ctx, args, run) => {
      const traced = (ctx.toolTrace ?? []).filter((tool) => tool !== "save_skill");
      const fromArgs = Array.isArray(args.tools) ? args.tools.map(String).filter(Boolean) : [];
      const tools = fromArgs.length ? fromArgs : traced.length ? traced : await latestToolTrace(ctx.userId);
      if (!tools.length) {
        return "There is no recent tool trace to save. Finish the task, then ask to save it as a skill.";
      }
      const scope = String(args.scope ?? "user") === "org" ? "org" : "user";
      const confirmationPoints = tools.filter((tool) => run.operationMetadata(tool).effect !== "read");
      const when = Array.isArray(args.when) ? args.when.map(String) : [String(args.name ?? "saved skill")];
      const instructions = Array.isArray(args.instructions) ? args.instructions.map(String) : [];
      const saved = await saveUserSkill(ctx.userId, {
        scope,
        name: String(args.name ?? "saved skill"),
        description: String(args.description ?? args.name ?? "Saved from a finished task"),
        when,
        tools,
        confirmationPoints,
        instructions,
      });
      return `Saved skill "${saved.name}" for ${saved.scope === "org" ? "the org" : "you"}. Shared steps still wait for approval when it runs.`;
    },
  },
];
