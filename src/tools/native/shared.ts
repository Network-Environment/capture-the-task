/** Helpers shared by native tool modules. */
import type { ToolContext } from "../types";
import {
  GRAPH_SIGN_IN_REQUIRED,
  classifyCapabilityBoundary,
  isGraphSignInFailure,
  recordCapabilityGap,
} from "../../services/capabilityGap";

export async function presentToolResult(ctx: ToolContext, result: string): Promise<string> {
  const gap = classifyCapabilityBoundary(result);
  if (!gap) return result;
  ctx.toolFailure = ctx.toolFailure ?? result;
  return recordCapabilityGap(ctx, gap);
}

export async function withGraph(
  ctx: ToolContext,
  unavailable: string,
  run: (token: string) => Promise<string>
): Promise<string> {
  if (!ctx.getGraphToken) return presentToolResult(ctx, unavailable);
  try {
    return await run(await ctx.getGraphToken());
  } catch (err) {
    return graphToolFailure(ctx, err, "Microsoft 365 lookup failed");
  }
}

export function graphToolFailure(ctx: ToolContext, err: unknown, prefix: string): Promise<string> {
  const message = err instanceof Error ? err.message : String(err);
  const failure = `${prefix}: ${message}`;
  ctx.toolFailure = failure;
  if (isGraphSignInFailure(message)) return presentToolResult(ctx, GRAPH_SIGN_IN_REQUIRED);
  return Promise.resolve(failure);
}

export function parseEffort(value: unknown): 1 | 2 | 3 | 5 | 8 | undefined {
  const effort = Number(value);
  return [1, 2, 3, 5, 8].includes(effort)
    ? effort as 1 | 2 | 3 | 5 | 8
    : undefined;
}
