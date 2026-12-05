/**
 * Which agent profile runs an intent.
 *
 * The intent interpreter names a domain on every read and act. assistant is
 * the default capture profile (tier 1). smartsheet and team select the
 * specialist profiles for the team follow-through product (tier 2). The
 * profile, not the prompt, decides which tools are even offered.
 *
 * There is no keyword fallback. When the interpreter omits a domain the intent
 * runs on the assistant profile and the omission is logged as domain_missing.
 * Those log lines are how the interpreter's domain reliability is measured.
 */
import type { IntentDomain, InterpretedIntent } from "./intent";
import { logActivity, type ActivityAttribution } from "./activityLog";

export const DEFAULT_PROFILE = "capture";

const PROFILE_BY_DOMAIN: Record<IntentDomain, string> = {
  assistant: DEFAULT_PROFILE,
  smartsheet: "pmo",
  team: "team",
};

export function profileForDomain(domain: IntentDomain | undefined): string {
  return domain ? PROFILE_BY_DOMAIN[domain] : DEFAULT_PROFILE;
}

export function profileForIntent(
  intent: Pick<InterpretedIntent, "kind" | "standalone" | "domain">,
  attribution?: Partial<ActivityAttribution> & { userId?: string }
): string {
  if (intent.kind !== "read" && intent.kind !== "act") return DEFAULT_PROFILE;
  if (intent.domain) return profileForDomain(intent.domain);
  if (attribution) {
    const { userId, ...rest } = attribution;
    void logActivity({
      type: "intent",
      userId,
      origin: rest.origin,
      channel: rest.channel,
      inputMode: rest.inputMode,
      traceId: rest.traceId,
      trigger: "domain_missing",
      detail: { kind: intent.kind },
    });
  }
  return DEFAULT_PROFILE;
}
