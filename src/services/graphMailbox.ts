/**
 * Mail for the signed-in requester, using their delegated Graph token.
 * Own-mailbox search, drafts, and sends use /me.
 * Shared-mailbox search uses only SHARED_MAILBOX, still with that same token.
 * Drafts and sends stay on the requester's mailbox.
 */
const GRAPH = "https://graph.microsoft.com/v1.0";

export interface MailDraft {
  to: string;
  subject: string;
  body: string;
}

function bounded(limit: number | undefined): number {
  return Math.max(1, Math.min(10, Math.floor(Number(limit) || 8)));
}

export function validEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

const SELF_RECIPIENT = /^(me|self|myself)$/i;

export function isSelfRecipient(value: string): boolean {
  return SELF_RECIPIENT.test(value.trim());
}

/** A recipient the model may pass before resolution: an address, or the requester themselves. */
export function validRecipient(value: string): boolean {
  return validEmail(value) || isSelfRecipient(value);
}

/** `Name <address>` when both exist, so replies can be addressed. */
export function formatMailbox(entry: { name?: string; address?: string } | undefined): string {
  const name = entry?.name?.trim() ?? "";
  const address = entry?.address?.trim() ?? "";
  if (name && address && name.toLowerCase() !== address.toLowerCase()) return `${name} <${address}>`;
  return name || address;
}

async function graphJson(
  token: string,
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch
): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Graph mail ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  if (response.status === 202 || response.status === 204) return {};
  const text = await response.text();
  return text ? JSON.parse(text) : {};
}

export function sharedMailbox(): string {
  return (process.env.SHARED_MAILBOX ?? "").trim().toLowerCase();
}

type MailHit = {
  id?: string;
  subject?: string;
  receivedDateTime?: string;
  bodyPreview?: string;
  from?: { emailAddress?: { name?: string; address?: string } };
};

function formatMailHits(rows: MailHit[], empty: string): string {
  if (!rows.length) return empty;
  return rows
    .map((message) => {
      const from = message.from?.emailAddress;
      return [
        `Message: ${message.subject || "(no subject)"}`,
        `Id: ${message.id ?? "unknown"}`,
        `From: ${formatMailbox(from) || "unknown"}`,
        `Received: ${message.receivedDateTime ?? "unknown"}`,
        `Preview: ${(message.bodyPreview ?? "").replace(/\s+/g, " ").slice(0, 280)}`,
      ].join("\n");
    })
    .join("\n---\n");
}

// Graph $search returns relevance order and rejects $orderby, so over-fetch and sort here.
const SEARCH_FETCH_SIZE = 25;

function receivedMs(message: MailHit): number {
  return Date.parse(message.receivedDateTime ?? "") || 0;
}

/** Terms stay unquoted so Graph ANDs them and KQL like from:Morgan works; an unbalanced quote would break the query. */
function searchTerms(query: string): string {
  const q = query.trim();
  const quotes = q.split('"').length - 1;
  return (quotes % 2 ? q.replace(/"/g, "") : q).trim();
}

async function searchMailbox(
  token: string,
  userPath: string,
  query: string,
  limit: number | undefined,
  fetchImpl: typeof fetch,
  empty: string
): Promise<string> {
  const q = searchTerms(query);
  if (!q) return "Mail search query was empty.";
  const url =
    `${GRAPH}/${userPath}/messages?$search=${encodeURIComponent(q)}` +
    `&$top=${SEARCH_FETCH_SIZE}&$select=id,subject,from,receivedDateTime,bodyPreview`;
  const page = (await graphJson(
    token,
    url,
    { headers: { ConsistencyLevel: "eventual" } },
    fetchImpl
  )) as { value?: MailHit[] };
  const newestFirst = [...(page.value ?? [])].sort((a, b) => receivedMs(b) - receivedMs(a));
  return formatMailHits(newestFirst.slice(0, bounded(limit)), empty);
}

export async function searchMyMail(
  token: string,
  query: string,
  limit?: number,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  return searchMailbox(
    token,
    "me",
    query,
    limit,
    fetchImpl,
    "No matching messages in the requester's mailbox."
  );
}

export async function searchSharedMail(
  token: string,
  query: string,
  limit?: number,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const mailbox = sharedMailbox();
  if (!mailbox || !validEmail(mailbox)) return "No shared mailbox is configured.";
  return searchMailbox(
    token,
    `users/${encodeURIComponent(mailbox)}`,
    query,
    limit,
    fetchImpl,
    `No matching messages in ${mailbox}.`
  );
}

/** `me`, `self`, and `myself` mean the requester; resolved with the same token that sends. */
async function resolveRecipient(
  token: string,
  to: string,
  fetchImpl: typeof fetch
): Promise<string | undefined> {
  if (!isSelfRecipient(to)) return to;
  const profile = (await graphJson(
    token,
    `${GRAPH}/me?$select=mail,userPrincipalName`,
    {},
    fetchImpl
  )) as { mail?: string | null; userPrincipalName?: string | null };
  const address = (profile.mail || profile.userPrincipalName || "").trim();
  return validEmail(address) ? address : undefined;
}

const SELF_UNRESOLVED = "Could not find the requester's own email address.";

export async function createMailDraft(
  token: string,
  draft: MailDraft,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const requested = draft.to.trim();
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (!validRecipient(requested)) return "A draft needs one recipient email address.";
  if (!subject || !body) return "A draft needs a subject and a body.";
  const to = await resolveRecipient(token, requested, fetchImpl);
  if (!to) return SELF_UNRESOLVED;
  const created = (await graphJson(
    token,
    `${GRAPH}/me/messages`,
    {
      method: "POST",
      body: JSON.stringify({
        subject,
        body: { contentType: "Text", content: body },
        toRecipients: [{ emailAddress: { address: to } }],
      }),
    },
    fetchImpl
  )) as { id?: string };
  return `Draft saved in the requester's mailbox. Id: ${created.id ?? "unknown"}. It has not been sent.`;
}

export async function sendMail(
  token: string,
  args: { draftId?: string; to?: string; subject?: string; body?: string },
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const draftId = args.draftId?.trim();
  if (draftId) {
    await graphJson(token, `${GRAPH}/me/messages/${encodeURIComponent(draftId)}/send`, { method: "POST" }, fetchImpl);
    return `Sent draft ${draftId} from the requester's mailbox.`;
  }
  const requested = args.to?.trim() ?? "";
  const subject = args.subject?.trim() ?? "";
  const body = args.body?.trim() ?? "";
  if (!validRecipient(requested) || !subject || !body) {
    return "Sending needs a draft id, or a recipient, subject, and body.";
  }
  const to = await resolveRecipient(token, requested, fetchImpl);
  if (!to) return SELF_UNRESOLVED;
  await graphJson(
    token,
    `${GRAPH}/me/sendMail`,
    {
      method: "POST",
      body: JSON.stringify({
        message: {
          subject,
          body: { contentType: "Text", content: body },
          toRecipients: [{ emailAddress: { address: to } }],
        },
        saveToSentItems: true,
      }),
    },
    fetchImpl
  );
  return `Sent "${subject}" to ${to} from the requester's mailbox.`;
}
