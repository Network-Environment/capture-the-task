/**
 * Voicemail capture. Teams Phone delivers a voicemail to a distribution list,
 * which copies it into the mailbox of each member. This poller reads the new
 * voicemail messages in that mailbox, captures each one through the normal
 * pipeline, and sends the reply to the member's Teams chat.
 *
 * It runs only when VOICEMAIL_INGEST_ENABLED=true and VOICEMAIL_USER_ID is set.
 * It reads the member's delegated Graph token, which exists only after that
 * member has signed in to TaskBrain in Teams at least once.
 */
import type { CloudAdapter } from "botbuilder";
import { graphAccessForUser } from "../services/graphTasks";
import { DUPLICATE_CAPTURE_SUMMARY, processCapture } from "../pipeline";
import { channelPolicy, toTeamsText } from "../channels/types";
import { deliver } from "../channels/deliver";
import { transcribeBuffer } from "../services/transcription";
import {
  plainBody,
  voicemailAudio,
  voicemailMatcher,
  voicemailMatchConfigFromEnv,
  type VoicemailAttachment,
  type VoicemailMessage,
} from "./ingest";

const GRAPH = "https://graph.microsoft.com/v1.0";
/** Messages older than this are ignored. Receipts also expire, so this bounds retries. */
export const VOICEMAIL_LOOKBACK_MS = 24 * 60 * 60_000;
const PAGE_SIZE = 25;
const DEFAULT_POLL_MS = 120_000;

export interface VoicemailPollResult {
  checked: number;
  matched: number;
  captured: number;
  skipped: number;
}

function graphUrl(path: string, params: Record<string, string> = {}): string {
  const query = Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
  return `${GRAPH}${path}${query ? `?${query}` : ""}`;
}

async function graphJson<T>(token: string, url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.body-content-type="text"' },
  });
  if (!res.ok) throw new Error(`graph ${res.status} reading mail`);
  return (await res.json()) as T;
}

/**
 * The spoken words of a voicemail. Audio is transcribed here when present, so
 * the result doesn't depend on the format of Teams' own transcript. The email
 * body is used only when there is no audio.
 */
export async function voicemailText(message: VoicemailMessage, token: string): Promise<string> {
  if (message.hasAttachments) {
    const id = encodeURIComponent(message.id);
    const list = await graphJson<{ value?: VoicemailAttachment[] }>(
      token,
      graphUrl(`/me/messages/${id}/attachments`, { $select: "id,name,contentType" })
    );
    const audio = voicemailAudio(list.value ?? []);
    if (audio) {
      const res = await fetch(
        `${GRAPH}/me/messages/${id}/attachments/${encodeURIComponent(audio.id)}/$value`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!res.ok) throw new Error(`voicemail audio download failed (${res.status})`);
      return (await transcribeBuffer(Buffer.from(await res.arrayBuffer()))).trim();
    }
  }
  return plainBody(message);
}

/** One pass over the member's recent inbox. Each voicemail is captured at most once. */
export async function pollVoicemailOnce(
  adapter: CloudAdapter,
  botAppId: string,
  userId: string,
  now = Date.now()
): Promise<VoicemailPollResult> {
  const result: VoicemailPollResult = { checked: 0, matched: 0, captured: 0, skipped: 0 };
  const access = await graphAccessForUser(adapter, botAppId, userId);
  if (!access) return result;
  const token = await access.getGraphToken();

  const since = new Date(now - VOICEMAIL_LOOKBACK_MS).toISOString();
  const list = await graphJson<{ value?: VoicemailMessage[] }>(
    token,
    graphUrl("/me/mailFolders/inbox/messages", {
      $filter: `receivedDateTime ge ${since}`,
      $select: "id,subject,receivedDateTime,hasAttachments,from,body",
      $orderby: "receivedDateTime asc",
      $top: String(PAGE_SIZE),
    })
  );
  const messages = list.value ?? [];
  result.checked = messages.length;

  const isVoicemail = voicemailMatcher(voicemailMatchConfigFromEnv());
  for (const message of messages) {
    if (!isVoicemail(message)) {
      result.skipped += 1;
      continue;
    }
    result.matched += 1;
    try {
      const text = (await voicemailText(message, token)).trim();
      if (!text) {
        result.skipped += 1;
        continue;
      }
      const out = await processCapture({
        userId,
        channel: "voicemail",
        text,
        eventId: `voicemail:${message.id}`,
        conversationId: `voicemail:${userId}`,
        policy: channelPolicy("voicemail", {
          identity: "canonical",
          allowActions: true,
          // A caller can leave any voicemail. Shared writes need Teams approval,
          // so they stay out of this channel. Personal notes and tasks are allowed.
          allowSharedWrites: false,
        }),
        getGraphToken: access.getGraphToken,
        createTask: access.createTask,
      });
      if (out.summaryLine === DUPLICATE_CAPTURE_SUMMARY) {
        result.skipped += 1;
        continue;
      }
      await deliver(userId, toTeamsText(out.title, out.body, out.tags));
      result.captured += 1;
    } catch (err) {
      // Log the error class only. Transcript text never goes to logs.
      console.error("[voicemail] capture failed:", (err as Error).name, (err as Error).message);
    }
  }
  return result;
}

/**
 * Members whose inboxes are polled. VOICEMAIL_USER_IDS is a comma-separated list
 * of Entra object ids. VOICEMAIL_USER_ID is still read for a single member.
 */
export function voicemailUserIdsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.VOICEMAIL_USER_IDS ?? env.VOICEMAIL_USER_ID ?? "";
  return [...new Set(raw.split(",").map((id) => id.trim()).filter(Boolean))];
}

let timer: NodeJS.Timeout | undefined;

/** Starts the poller when configured. Returns a stop function, or undefined when disabled. */
export function startVoicemailWorker(
  adapter: CloudAdapter,
  botAppId: string,
  env: NodeJS.ProcessEnv = process.env
): (() => void) | undefined {
  if (env.VOICEMAIL_INGEST_ENABLED !== "true") return undefined;
  const userIds = voicemailUserIdsFromEnv(env);
  if (userIds.length === 0) {
    console.error("[voicemail] VOICEMAIL_INGEST_ENABLED=true but VOICEMAIL_USER_IDS is empty; not starting");
    return undefined;
  }
  const intervalMs = Number(env.VOICEMAIL_POLL_MS) || DEFAULT_POLL_MS;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const userId of userIds) {
        try {
          const r = await pollVoicemailOnce(adapter, botAppId, userId);
          if (r.matched) {
            console.log(`[voicemail] matched=${r.matched} captured=${r.captured} skipped=${r.skipped}`);
          }
        } catch (err) {
          console.error("[voicemail] poll failed:", (err as Error).name, (err as Error).message);
        }
      }
    } finally {
      running = false;
    }
  };
  timer = setInterval(() => void tick(), intervalMs);
  void tick();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
