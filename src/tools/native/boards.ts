/** Tier 2. Native TaskBrain boards and cards (never Smartsheet). */
import type { NativeTool } from "../types";
import { addPmoColumn, addPmoItem, closePmoBoard, listPmoBoardForUser, listPmoBoardsForUser, openPmoBoard, updatePmoItem } from "../../pmo/boards";

export const boardsTools: NativeTool[] = [
  {
    effect: "reversible_shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "open_pmo_board",
        description:
          "Create a short-lived shared PMO board. Columns are required. If the user asked to create a board " +
          "without naming columns, ask one question for the board name, columns, and any extra fields instead of calling this. " +
          "Pass kanban=true only when they asked for a normal kanban (To do / Doing / Blocked / Done). " +
          "Returns an existing open board with the same title. Do not invent schema.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            purpose: { type: "string" },
            columns: { type: "array", items: { type: "string" }, description: "Ordered column labels" },
            fields: { type: "array", items: { type: "string" }, description: "Optional extra text fields" },
            kanban: { type: "boolean", description: "Use the default kanban columns" },
          },
          required: ["title"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await openPmoBoard(ctx.userId, {
        title: args.title ? String(args.title) : undefined,
        purpose: args.purpose ? String(args.purpose) : undefined,
        columns: args.columns,
        fields: args.fields,
        kanban: args.kanban,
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
        name: "list_pmo_boards",
        description: "List TaskBrain PMO boards. Default is active/open boards; pass status=closed for archived.",
        parameters: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["open", "closed", "all"] },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      return await listPmoBoardsForUser(
        ctx.userId,
        args.status === "closed" || args.status === "all" || args.status === "open"
          ? args.status
          : "open"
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
        name: "list_pmo_board",
        description: "Show one PMO board grouped by its own columns, with owners, dues, and extra fields.",
        parameters: {
          type: "object",
          properties: { board: { type: "string", description: "Board id or title" } },
          required: ["board"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await listPmoBoardForUser(ctx.userId, String(args.board ?? ""));
    },
  },
  {
    effect: "reversible_shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "add_pmo_item",
        description:
          "Add an item to an open PMO board. Column must match that board. " +
          "Pass owner as me when the signed-in person owns it, including a personal card. " +
          "Never ask the requester to identify their own org account.",
        parameters: {
          type: "object",
          properties: {
            board: { type: "string" },
            title: { type: "string" },
            detail: { type: "string" },
            column: { type: "string" },
            owner: { type: "string" },
            due: { type: "string" },
            fields: { type: "object", additionalProperties: { type: "string" } },
          },
          required: ["board", "title"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await addPmoItem(ctx.userId, {
        board: args.board ? String(args.board) : undefined,
        title: args.title ? String(args.title) : undefined,
        detail: args.detail ? String(args.detail) : undefined,
        column: args.column ? String(args.column) : undefined,
        owner: args.owner ? String(args.owner) : undefined,
        due: args.due ? String(args.due) : undefined,
        fields: args.fields,
      });
    },
  },
  {
    effect: "reversible_shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "update_pmo_item",
        description: "Move, retitle, reassign, or update fields on a PMO board item. Column must exist on that board.",
        parameters: {
          type: "object",
          properties: {
            board: { type: "string" },
            item: { type: "string", description: "Item id or title" },
            title: { type: "string" },
            detail: { type: "string" },
            column: { type: "string" },
            owner: { type: "string" },
            due: { type: "string" },
            fields: { type: "object", additionalProperties: { type: "string" } },
          },
          required: ["board", "item"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await updatePmoItem(ctx.userId, {
        board: args.board ? String(args.board) : undefined,
        item: args.item ? String(args.item) : undefined,
        title: args.title ? String(args.title) : undefined,
        detail: args.detail ? String(args.detail) : undefined,
        column: args.column ? String(args.column) : undefined,
        owner: args.owner ? String(args.owner) : undefined,
        due: args.due ? String(args.due) : undefined,
        fields: args.fields,
      });
    },
  },
  {
    effect: "reversible_shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "add_pmo_column",
        description: "Append a column or extra text field to an open PMO board. Does not remove existing columns.",
        parameters: {
          type: "object",
          properties: {
            board: { type: "string" },
            label: { type: "string" },
            kind: { type: "string", enum: ["column", "field"] },
          },
          required: ["board", "label"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await addPmoColumn(ctx.userId, {
        board: args.board ? String(args.board) : undefined,
        label: args.label ? String(args.label) : undefined,
        kind: args.kind ? String(args.kind) : undefined,
      });
    },
  },
  {
    effect: "reversible_shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "close_pmo_board",
        description:
          "Archive a PMO board. It stays listed for 90 days. Does not complete To Do / Planner copies unless items were already moved to Done.",
        parameters: {
          type: "object",
          properties: { board: { type: "string" } },
          required: ["board"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await closePmoBoard(ctx.userId, String(args.board ?? ""));
    },
  },
];
