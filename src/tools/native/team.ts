/** Tier 2. Org directory, work assignment, commitments, check-ins, follow-through. */
import type { NativeTool } from "../types";
import { listFollowThrough, markCommitmentDone } from "../../meetings/recall";
import { assessAssignment, findAtRiskWork, listOrgDirectory, listOrgWorkload, listWorkload, lookupOrg, rememberOrgPreference, rememberOrgResponsibility, suggestAssignee } from "../../org/store";
import { denyMeetings, ensureMeetingViewerAccess } from "../../meetings/access";
import { assignWorkForUser, completeWork, nudgeWork } from "../../work/assign";
import { applyCheckInUpdates, proposeCheckInUpdates, sendFollowthroughBriefings, type CheckInUpdate } from "../../org/checkins";
import { resolvePerson } from "../../org/resolve";
import { parseEffort } from "./shared";

export const teamTools: NativeTool[] = [
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "list_commitments",
        description:
          "List open org commitments extracted from meetings. Overdue items first. Optional owner filter.",
        parameters: {
          type: "object",
          properties: { owner: { type: "string", description: "Name or id fragment" } },
        },
      },
    },
    handler: async (ctx, args) => {
      return await listFollowThrough(ctx.userId, args.owner ? String(args.owner) : undefined);
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "complete_commitment",
        description: "Mark an open meeting commitment done after the user confirms follow-through.",
        parameters: {
          type: "object",
          properties: { idOrText: { type: "string" } },
          required: ["idOrText"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await markCommitmentDone(ctx.userId, String(args.idOrText));
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "assign_work",
        description:
          "Create a durable work assignment for a named org person and fan it out to their stored " +
          "queues (Teams card, To Do, Planner, Smartsheet). Call assess_assignment first (or lookup_org plus " +
          "list_workload) and include its fit and capacity summary in your reply. If fit or capacity is poor, " +
          "say so and assign only if the speaker still wants that owner. This parks a preview for the speaker " +
          "to approve; nothing is assigned or sent until they approve. " +
          "Do not pick destinations — the org record does.",
        parameters: {
          type: "object",
          properties: {
            owner: { type: "string", description: "Name, alias, or Entra id from the org directory" },
            title: { type: "string" },
            detail: { type: "string" },
            due: { type: "string", description: "ISO date" },
            effort: { type: "number", enum: [1, 2, 3, 5, 8] },
          },
          required: ["owner", "title"],
        },
      },
    },
    prepareApproval: async (_ctx, args) => {
      const owner = String(args.owner ?? "");
      let assignee = owner;
      try {
        const dir = await listOrgDirectory();
        assignee = resolvePerson(dir.people, { ownerId: owner, ownerName: owner })?.displayName ?? owner;
      } catch {
        /* preview falls back to the name as typed */
      }
      return {
        args,
        preview: {
          "assign to": assignee,
          work: args.title,
          due: args.due ? String(args.due).slice(0, 10) : "none",
          ...(args.effort ? { effort: args.effort } : {}),
          ...(args.detail ? { detail: args.detail } : {}),
        },
      };
    },
    handler: async (ctx, args) => {
      return await assignWorkForUser(ctx.userId, {
        owner: String(args.owner ?? ""),
        title: String(args.title ?? ""),
        detail: args.detail ? String(args.detail) : undefined,
        due: args.due ? String(args.due) : undefined,
        effort: parseEffort(args.effort),
        source: "chat",
        requesterUserId: ctx.userId,
      });
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "nudge_work",
        description: "Re-send the Teams card (and Planner comment) for an open work assignment.",
        parameters: {
          type: "object",
          properties: { idOrTitle: { type: "string" } },
          required: ["idOrTitle"],
        },
      },
    },
    handler: async (ctx, args) => {
      if (!(await ensureMeetingViewerAccess(ctx.userId))) return denyMeetings();
      return await nudgeWork(String(args.idOrTitle ?? ""));
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "complete_work",
        description: "Mark a work assignment and its To Do / Planner copies done. Prefer the owner's card action.",
        parameters: {
          type: "object",
          properties: { idOrTitle: { type: "string" } },
          required: ["idOrTitle"],
        },
      },
    },
    handler: async (ctx, args) => {
      if (!(await ensureMeetingViewerAccess(ctx.userId))) return denyMeetings();
      return await completeWork(String(args.idOrTitle ?? ""), ctx.userId);
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "remember_org_preference",
        description:
          "Store how a named org person executes work (To Do vs Planner vs Teams, nudge channel, one-line notes) " +
          "on the org directory — not in personal lessons. Use when someone says how a colleague works.",
        parameters: {
          type: "object",
          properties: {
            person: { type: "string" },
            executionQueues: {
              type: "array",
              items: { type: "string", enum: ["teams", "todo", "planner", "smartsheet"] },
            },
            nudgeChannel: {
              type: "string",
              enum: ["teams_card", "teams_chat", "imessage", "email", "silent"],
            },
            workingNotes: { type: "string" },
            dropQueue: { type: "string", description: "Queue to remove after delivery feedback (todo, planner, …)" },
          },
          required: ["person"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await rememberOrgPreference(ctx.userId, {
        person: String(args.person ?? ""),
        executionQueues: args.executionQueues,
        nudgeChannel: args.nudgeChannel ? String(args.nudgeChannel) : undefined,
        workingNotes: args.workingNotes ? String(args.workingNotes) : undefined,
        dropQueue: args.dropQueue ? String(args.dropQueue) : undefined,
        source: "explicit",
      });
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "remember_org_responsibility",
        description:
          "Store what a named org person should be doing (mandate), a named hat/role, or their capacity " +
          "(available / stretched / overloaded / unavailable) on the org directory. Use when someone states " +
          "responsibilities or load. Do not invent reporting lines. Admin-curated fields win.",
        parameters: {
          type: "object",
          properties: {
            person: { type: "string" },
            mandate: { type: "string" },
            roleTitle: { type: "string" },
            roleMandate: { type: "string" },
            roleUnit: { type: "string", description: "Team name for the hat" },
            capacityStatus: {
              type: "string",
              enum: ["available", "stretched", "overloaded", "unavailable"],
            },
            capacityNote: { type: "string" },
          },
          required: ["person"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await rememberOrgResponsibility(ctx.userId, {
        person: String(args.person ?? ""),
        mandate: args.mandate ? String(args.mandate) : undefined,
        roleTitle: args.roleTitle ? String(args.roleTitle) : undefined,
        roleMandate: args.roleMandate ? String(args.roleMandate) : undefined,
        roleUnit: args.roleUnit ? String(args.roleUnit) : undefined,
        capacityStatus: args.capacityStatus ? String(args.capacityStatus) : undefined,
        capacityNote: args.capacityNote ? String(args.capacityNote) : undefined,
        source: "explicit",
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
        name: "lookup_org",
        description:
          "Look up people, teams, and named roles in the org directory: reporting, mandates " +
          "(what they should be doing), capacity, how they execute work, and TaskBrain plate counts. " +
          "Use list_workload for the item list and assess_assignment before assign_work.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Name, team, role, or alias" } },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await lookupOrg(ctx.userId, String(args.query ?? ""));
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "list_workload",
        description:
          "List what a named org person currently has on their TaskBrain plate: open work assignments, " +
          "meeting commitments, execution-graph tasks, and non-done PMO items. Does not read Microsoft To Do or calendar.",
        parameters: {
          type: "object",
          properties: { person: { type: "string" } },
          required: ["person"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await listWorkload(ctx.userId, String(args.person ?? ""));
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "list_org_workload",
        description:
          "Summarize current TaskBrain workload for all active people, one team, or a manager and direct reports.",
        parameters: {
          type: "object",
          properties: {
            team: { type: "string" },
            manager: { type: "string" },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      return await listOrgWorkload(ctx.userId, {
        team: args.team ? String(args.team) : undefined,
        manager: args.manager ? String(args.manager) : undefined,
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
        name: "find_at_risk_work",
        description:
          "Find overdue, due-soon, blocked, or inactive TaskBrain work across the org, one team, or a manager and direct reports.",
        parameters: {
          type: "object",
          properties: {
            team: { type: "string" },
            manager: { type: "string" },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      return await findAtRiskWork(ctx.userId, {
        team: args.team ? String(args.team) : undefined,
        manager: args.manager ? String(args.manager) : undefined,
      });
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "send_followthrough_briefings",
        description:
          "Send risk-based daily asks to scoped org people and manager rollups. Use only from an explicitly approved scheduled job.",
        parameters: {
          type: "object",
          properties: {
            team: { type: "string" },
            manager: { type: "string" },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      if (!(await ensureMeetingViewerAccess(ctx.userId))) return denyMeetings();
      return await sendFollowthroughBriefings(ctx.userId, {
        team: args.team ? String(args.team) : undefined,
        manager: args.manager ? String(args.manager) : undefined,
      });
    },
  },
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "propose_checkin_updates",
        description:
          "For the current user's pending daily check-in, prepare exact status, due-date, blocker, completion, or progress-note changes and return one approval command. Does not apply changes.",
        parameters: {
          type: "object",
          properties: {
            checkInId: { type: "string" },
            response: { type: "string" },
            updates: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  source: { type: "string", enum: ["work", "commitment", "graph", "pmo"] },
                  id: { type: "string" },
                  status: {
                    type: "string",
                    enum: ["open", "accepted", "blocked", "done"],
                  },
                  due: { type: "string", description: "ISO date; empty string clears it" },
                  progressNote: { type: "string" },
                },
                required: ["source", "id"],
              },
            },
          },
          required: ["updates"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await proposeCheckInUpdates(ctx.userId, {
        checkInId: args.checkInId ? String(args.checkInId) : undefined,
        response: args.response ? String(args.response) : undefined,
        updates: parseCheckInUpdates(args.updates),
      }, ctx.authorization, ctx);
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "apply_checkin_updates",
        description:
          "Apply a previously proposed daily check-in update. This tool is invoked only through approve pa-x.",
        parameters: {
          type: "object",
          properties: {
            personId: { type: "string" },
            checkInId: { type: "string" },
            response: { type: "string" },
            updates: { type: "array", items: { type: "object" } },
          },
          required: ["personId", "checkInId", "updates"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await applyCheckInUpdates(ctx.userId, {
        personId: String(args.personId ?? ""),
        checkInId: String(args.checkInId ?? ""),
        response: args.response ? String(args.response) : undefined,
        updates: parseCheckInUpdates(args.updates),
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
        name: "assess_assignment",
        description:
          "Before assign_work, check whether a named org person is a mandate fit and whether their plate/capacity " +
          "can take the work. Advisory only — still assign if the speaker insists.",
        parameters: {
          type: "object",
          properties: {
            owner: { type: "string" },
            title: { type: "string" },
            detail: { type: "string" },
          },
          required: ["owner", "title"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await assessAssignment(ctx.userId, {
        owner: String(args.owner ?? ""),
        title: String(args.title ?? ""),
        detail: args.detail ? String(args.detail) : undefined,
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
        name: "suggest_assignee",
        description:
          "For work without a named owner, rank up to three active org people by mandate fit, capacity, risk-weighted load, effort, and recent assignment share. Advisory only.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            detail: { type: "string" },
            effort: { type: "number", enum: [1, 2, 3, 5, 8] },
          },
          required: ["title"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await suggestAssignee(ctx.userId, {
        title: String(args.title ?? ""),
        detail: args.detail ? String(args.detail) : undefined,
        effort: parseEffort(args.effort),
      });
    },
  },
];

function parseCheckInUpdates(value: unknown): CheckInUpdate[] {
  if (!Array.isArray(value)) return [];
  const allowedSources = new Set(["work", "commitment", "graph", "pmo"]);
  const allowedStatuses = new Set(["open", "accepted", "blocked", "done"]);
  return value.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const row = raw as Record<string, unknown>;
    const source = String(row.source ?? "");
    const id = String(row.id ?? "").trim();
    if (!allowedSources.has(source) || !id) return [];
    const status = row.status ? String(row.status) : undefined;
    return [{
      source: source as CheckInUpdate["source"],
      id,
      status: status && allowedStatuses.has(status)
        ? status as CheckInUpdate["status"]
        : undefined,
      due: "due" in row ? String(row.due ?? "").trim() || null : undefined,
      progressNote: row.progressNote ? String(row.progressNote) : undefined,
    }];
  });
}
