/**
 * Pure helpers for voicemail emails that Teams Phone delivers to a distribution
 * list. The format is not verified yet, so matching is configurable with
 * VOICEMAIL_SUBJECT_PATTERN and VOICEMAIL_SENDER. Tighten the defaults after a
 * real test call.
 */

export interface VoicemailMessage {
  id: string;
  subject?: string;
  receivedDateTime?: string;
  hasAttachments?: boolean;
  from?: { emailAddress?: { address?: string; name?: string } };
  body?: { contentType?: string; content?: string };
}

export interface VoicemailAttachment {
  id: string;
  name?: string;
  contentType?: string;
}

const DEFAULT_SUBJECT = /voice\s?mail|voice message|new voicemail/i;
const AUDIO_NAME = /\.(mp3|wav|m4a|ogg|aac|amr)$/i;
const BODY_LIMIT = 4000;

export interface VoicemailMatchConfig {
  subjectPattern?: string;
  sender?: string;
}

/** Builds the test that decides whether an inbox message is a voicemail. */
export function voicemailMatcher(config: VoicemailMatchConfig = {}): (message: VoicemailMessage) => boolean {
  const pattern = config.subjectPattern ? new RegExp(config.subjectPattern, "i") : DEFAULT_SUBJECT;
  const sender = config.sender?.trim().toLowerCase() || undefined;
  return (message) => {
    if (!pattern.test(message.subject ?? "")) return false;
    if (!sender) return true;
    return (message.from?.emailAddress?.address ?? "").toLowerCase().includes(sender);
  };
}

/** Reads VOICEMAIL_* settings from the environment. */
export function voicemailMatchConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VoicemailMatchConfig {
  return {
    subjectPattern: env.VOICEMAIL_SUBJECT_PATTERN?.trim() || undefined,
    sender: env.VOICEMAIL_SENDER?.trim() || undefined,
  };
}

/** Plain text of the message body, with HTML tags and common entities removed. */
export function plainBody(message: VoicemailMessage): string {
  const raw = message.body?.content ?? "";
  const text =
    message.body?.contentType?.toLowerCase() === "html"
      ? raw
          .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, " ")
          .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n")
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
      : raw;
  return text.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, BODY_LIMIT);
}

/** The audio file of a voicemail, if the message carries one. */
export function voicemailAudio(attachments: VoicemailAttachment[]): VoicemailAttachment | undefined {
  return attachments.find(
    (attachment) =>
      /^audio\//i.test(attachment.contentType ?? "") || AUDIO_NAME.test(attachment.name ?? "")
  );
}
