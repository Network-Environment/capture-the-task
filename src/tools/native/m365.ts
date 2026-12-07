/** The requester's own Microsoft 365 data via a delegated Graph token: calendar, mail, files. */
import type { NativeTool } from "../types";
import { recall } from "../../services/brain";
import { CALENDAR_UNAVAILABLE, FILES_UNAVAILABLE, MAIL_UNAVAILABLE } from "../../services/capabilityGap";
import { searchMyMail, searchSharedMail, createMailDraft, sendMail } from "../../services/graphMailbox";
import { searchMyFiles, readMyFile, updateMyFile } from "../../services/graphFiles";
import { createCalendarEvent, declineCalendarEvent, searchMyCalendar, updateCalendarEvent } from "../../services/graphCalendar";
import { withGraph, graphToolFailure, presentToolResult } from "./shared";

const SEARCH_QUERY_HELP =
  'Words that must all appear, or KQL such as from:Morgan, subject:invoice, or from:Morgan commissioning';
const SELF_RECIPIENT_HELP =
  'Email address, or "me" for the requester themselves (resolved to their own address when it runs)';
const SEND_MAIL_ARGS = "send_mail needs either draftId, or to, subject, and body.";

export const m365Tools: NativeTool[] = [
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "search_my_calendar",
        description:
          "Search the requesting user's own live Outlook calendar for events in a date range. " +
          "Use this source for whether or when the requester met someone, event subjects, and attendees. " +
          "It does not judge a plan, recall stored work, or decide whether named work should move to a day. " +
          "It does not read another person's mailbox or meeting transcript content. " +
          "Without end it returns only past events. For upcoming events (to find a meeting to move or decline, or for 'this week' or 'tomorrow'), " +
          "pass a future end (and start if the window begins later); upcoming results list the soonest first. " +
          "Output times are US Central, with attendee and organizer email addresses.",
        parameters: {
          type: "object",
          properties: {
            attendee: {
              type: "string",
              description: "Tenant colleague name, alias, or email address when the request names one",
            },
            keywords: {
              type: "string",
              description: "Optional words that must appear in the calendar event subject",
            },
            start: {
              type: "string",
              description: "Optional range start. A date-only value means 00:00 US Central; a time without offset is Central",
            },
            end: {
              type: "string",
              description:
                "Range end. A date-only value runs through the end of that Central day (start=end=2026-12-08 is all of Dec 8). " +
                "Omit for past events only; set in the future to include upcoming events",
            },
            limit: { type: "number", description: "Number of matching events, 1-10" },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      if (!ctx.getGraphToken) {
        return presentToolResult(ctx, CALENDAR_UNAVAILABLE);
      }
      try {
        return await searchMyCalendar(await ctx.getGraphToken(), {
          attendee: args.attendee ? String(args.attendee) : undefined,
          keywords: args.keywords ? String(args.keywords) : undefined,
          start: args.start ? String(args.start) : undefined,
          end: args.end ? String(args.end) : undefined,
          limit: args.limit == null ? undefined : Number(args.limit),
        });
      } catch (err) {
        return graphToolFailure(ctx, err, "Outlook calendar lookup failed");
      }
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "create_calendar_event",
        description: "Create an event on the requester's own calendar. Waits for approval. Times are US Central.",
        parameters: {
          type: "object",
          properties: {
            subject: { type: "string" },
            start: { type: "string", description: "Local date-time, US Central" },
            end: { type: "string" },
            attendees: { type: "string", description: "Comma-separated email addresses" },
          },
          required: ["subject", "start", "end"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, CALENDAR_UNAVAILABLE, (token) =>
        createCalendarEvent(token, {
          subject: String(args.subject ?? ""),
          start: String(args.start ?? ""),
          end: String(args.end ?? ""),
          attendees: args.attendees ? String(args.attendees) : undefined,
        })
      );
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "update_calendar_event",
        description: "Change the requester's own calendar event by id from search_my_calendar. Waits for approval.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string" },
            subject: { type: "string" },
            start: { type: "string" },
            end: { type: "string" },
            attendees: { type: "string" },
          },
          required: ["id"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, CALENDAR_UNAVAILABLE, (token) =>
        updateCalendarEvent(token, String(args.id ?? ""), {
          subject: args.subject ? String(args.subject) : undefined,
          start: args.start ? String(args.start) : undefined,
          end: args.end ? String(args.end) : undefined,
          attendees: args.attendees ? String(args.attendees) : undefined,
        })
      );
    },
  },
  {
    effect: "shared_write",
    reversible: false,
    definition: {
      type: "function",
      function: {
        name: "decline_calendar_event",
        description: "Decline the requester's own calendar event by id. Waits for approval. Does not open another person's calendar.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string" },
            comment: { type: "string" },
          },
          required: ["id"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, CALENDAR_UNAVAILABLE, (token) =>
        declineCalendarEvent(token, String(args.id ?? ""), args.comment ? String(args.comment) : undefined)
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
        name: "search_my_mail",
        description:
          "Search the requester's own Outlook mailbox. Works on every channel after their one-time Microsoft sign-in. " +
          "Returns the best matches, newest first, with subjects, ids, sender addresses, and previews. Does not open anyone else's mail.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: SEARCH_QUERY_HELP },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, MAIL_UNAVAILABLE, (token) =>
        searchMyMail(token, String(args.query ?? ""), args.limit == null ? undefined : Number(args.limit))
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
        name: "search_shared_mail",
        description:
          "Search the configured shared mailbox using the requester's Microsoft sign-in. Works on every channel. " +
          "Returns the best matches, newest first, with subjects, ids, sender addresses, and previews. Does not open any other mailbox, and does not send.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: SEARCH_QUERY_HELP },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, MAIL_UNAVAILABLE, (token) =>
        searchSharedMail(token, String(args.query ?? ""), args.limit == null ? undefined : Number(args.limit))
      );
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "create_mail_draft",
        description:
          'Create an unsent draft in the requester\'s mailbox. Waits for approval. Does not send. Use to: "me" to address the requester themselves.',
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: SELF_RECIPIENT_HELP },
            subject: { type: "string" },
            body: { type: "string" },
          },
          required: ["to", "subject", "body"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, MAIL_UNAVAILABLE, (token) =>
        createMailDraft(token, {
          to: String(args.to ?? ""),
          subject: String(args.subject ?? ""),
          body: String(args.body ?? ""),
        })
      );
    },
  },
  {
    effect: "shared_write",
    reversible: false,
    definition: {
      type: "function",
      function: {
        name: "send_mail",
        description:
          "Send from the requester's mailbox. Waits for approval. " +
          "Pass either draftId alone (an existing draft from create_mail_draft), or to, subject, and body for a new message. " +
          'Use to: "me" to send to the requester themselves ("email me this"); never ask for their own address.',
        parameters: {
          type: "object",
          properties: {
            draftId: { type: "string", description: "Existing draft id; when set, to, subject, and body are ignored" },
            to: { type: "string", description: `${SELF_RECIPIENT_HELP}. Required without draftId` },
            subject: { type: "string", description: "Required without draftId" },
            body: { type: "string", description: "Required without draftId" },
          },
        },
      },
    },
    handler: async (ctx, args) => {
      if (!args.draftId && !(args.to && args.subject && args.body)) {
        return SEND_MAIL_ARGS;
      }
      return await withGraph(ctx, MAIL_UNAVAILABLE, (token) =>
        sendMail(token, {
          draftId: args.draftId ? String(args.draftId) : undefined,
          to: args.to ? String(args.to) : undefined,
          subject: args.subject ? String(args.subject) : undefined,
          body: args.body ? String(args.body) : undefined,
        })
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
        name: "search_my_files",
        description: "Search OneDrive and SharePoint files the requester can already open. Returns name, item id, and drive id.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, FILES_UNAVAILABLE, (token) =>
        searchMyFiles(token, String(args.query ?? ""), args.limit == null ? undefined : Number(args.limit))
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
        name: "read_my_file",
        description: "Read text from a file the requester can access, using the drive id and item id from search_my_files.",
        parameters: {
          type: "object",
          properties: {
            driveId: { type: "string" },
            itemId: { type: "string" },
          },
          required: ["driveId", "itemId"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, FILES_UNAVAILABLE, (token) =>
        readMyFile(token, String(args.driveId ?? ""), String(args.itemId ?? ""))
      );
    },
  },
  {
    effect: "shared_write",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "update_my_file",
        description: "Replace the text content of a file the requester can access. Waits for approval. Not for binary files.",
        parameters: {
          type: "object",
          properties: {
            driveId: { type: "string" },
            itemId: { type: "string" },
            content: { type: "string" },
          },
          required: ["driveId", "itemId", "content"],
        },
      },
    },
    handler: async (ctx, args) => {
      return await withGraph(ctx, FILES_UNAVAILABLE, (token) =>
        updateMyFile(token, String(args.driveId ?? ""), String(args.itemId ?? ""), String(args.content ?? ""))
      );
    },
  },
];
