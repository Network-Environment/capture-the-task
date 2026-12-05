/** Public web research with a per-request budget. */
import type { NativeTool } from "../types";
import { consumePageReadBudget, consumeSearchBudget, readPublicPage, webSearch } from "../webResearch";

export const researchTools: NativeTool[] = [
  {
    effect: "read",
    reversible: true,
    definition: {
      type: "function",
      function: {
        name: "web_search",
        description:
          "Search the public web through Tavily. Returns titles, URLs, and short snippets only. " +
          "Use this first for 'what's the latest on X'. Up to 3 searches per message; the cap resets on the next message. " +
          "If a later search says the cap is used, answer from the hits you have. " +
          "Do not use for Smartsheet, org directory, or meetings — those have their own tools. " +
          "To read a named public URL, call read_public_page. Do not claim a browser.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            count: { type: "number", description: "How many hits to return (5–8, default 8)" },
          },
          required: ["query"],
        },
      },
    },
    handler: async (ctx, args) => {
      const capped = consumeSearchBudget(ctx);
      if (capped) return capped;
      return await webSearch(String(args.query ?? ""), args.count as number | undefined);
    },
  },
  {
    effect: "read",
    reversible: true,
    scheduledRead: true,
    definition: {
      type: "function",
      function: {
        name: "read_public_page",
        description:
          "Read a public http(s) page through Tavily extract. Use only for a URL the user named or a web_search hit. " +
          "JavaScript-only pages can come back thin. Cannot sign in or read private sites.",
        parameters: {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
        },
      },
    },
    handler: async (ctx, args) => {
      const capped = consumePageReadBudget(ctx);
      if (capped) return capped;
      return await readPublicPage(String(args.url ?? ""));
    },
  },
];
