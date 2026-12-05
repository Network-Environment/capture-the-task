/**
 * Which agent profile runs an intent.
 *
 * The intent interpreter names a domain on every read and act. assistant is
 * the default capture profile (tier 1). smartsheet and team select the
 * specialist profiles for the team follow-through product (tier 2). The
 * profile, not the prompt, decides which tools are even offered.
 *
 * If the interpreter omitted the domain, a keyword fallback keeps Smartsheet
 * and board requests on their specialist until the interpreter is shown to
 * emit it reliably. Every fallback is logged so it can be measured and the
 * fallback removed.
 */
import type { IntentDomain, InterpretedIntent } from "./intent";
import { isPmoRequest } from "./smartsheet";
import { logActivity, type ActivityAttribution } from "./activityLog";

export const DEFAULT_PROFILE = "capture";

const PROFILE_BY_DOMAIN: Record<IntentDomain, string> = {
  assistant: DEFAULT_PROFILE,
  smartsheet: "pmo",
  team: "team",
};

/** Only the native board vocabulary; everything else defaults to the assistant. */
const TEAM_FALLBACK = /\b(?:taskbrain|ephemeral|pmo)\s+(?:board|card)\b|\bon (?:that|the) card\b/i;

export function profileForDomain(domain: IntentDomain | undefined): string {
  return domain ? PROFILE_BY_DOMAIN[domain] : DEFAULT_PROFILE;
}

/** Keyword fallback for an intent the interpreter left without a domain. */
export function inferDomain(text: string): IntentDomain {
  if (isPmoRequest(text)) return "smartsheet";
  if (TEAM_FALLBACK.test(text)) return "team";
  return "assistant";
}

export function profileForIntent(
  intent: Pick<InterpretedIntent, "kind" | "standalone" | "domain">,
  attribution?: Partial<ActivityAttribution> & { userId?: string }
): string {
  if (intent.kind !== "read" && intent.kind !== "act") return DEFAULT_PROFILE;
  if (intent.domain) return profileForDomain(intent.domain);
  const inferred = inferDomain(intent.standalone);
  if (attribution) {
    const { userId, ...rest } = attribution;
    void logActivity({
      type: "intent",
      userId,
      origin: rest.origin,
      channel: rest.channel,
      inputMode: rest.inputMode,
      traceId: rest.traceId,
      trigger: "domain_fallback",
      detail: { kind: intent.kind, inferred },
    });
  }
  return profileForDomain(inferred);
}
