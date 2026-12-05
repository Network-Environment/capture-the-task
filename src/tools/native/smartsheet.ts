/** Native Smartsheet helpers. Raw smartsheet__* tools come from the MCP client. */
import type { NativeTool } from "../types";
import { parkSheetUpdate, resolveSheetUpdate } from "../../services/smartsheet";

export const smartsheetTools: NativeTool[] = [
  {
    effect: "personal_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "propose_smartsheet_update",
        description:
          "Look up live Smartsheet sheets and park an update for the closest sheet, row, and column. " +
          "Use the user's words for the project and the change. Do not ask for the official project name, " +
          "sheet id, or column title. Do not call smartsheet__update_rows yourself. " +
          "Nothing is written until the user approves.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Loose project or row words from the user" },
            sheet: { type: "string", description: "Loose sheet name, only if the user named one" },
            status: { type: "string", description: "New status in their words, such as done or open" },
            due: { type: "string", description: "New date, ISO when they named one" },
            note: { type: "string", description: "Note text to write" },
            column: { type: "string", description: "Loose column name when they named a field" },
            value: { type: "string", description: "Value for that column" },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args, run) => {
      const choice = await resolveSheetUpdate({
        query: String(args.query ?? ""),
        sheet: args.sheet ? String(args.sheet) : undefined,
        status: args.status ? String(args.status) : undefined,
        due: args.due ? String(args.due) : undefined,
        note: args.note ? String(args.note) : undefined,
        column: args.column ? String(args.column) : undefined,
        value: args.value ? String(args.value) : undefined,
      });
      if (!choice.ok) return choice.reason;
      const parked = await parkSheetUpdate(ctx.userId, choice, run.authorization);
      ctx.pendingApprovals = [...(ctx.pendingApprovals ?? []), parked.id];
      ctx.pendingApprovalMessages = [...(ctx.pendingApprovalMessages ?? []), parked.message];
      return parked.message;
    },
  },
];
