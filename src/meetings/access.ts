/** Meeting and commitment retrieval is org-wide but viewer-gated. */
import type { OrgDirectory } from "../org/types";

export const MEETING_VIEWER_ROLE = "Meeting viewer";

export const MEETING_VIEWERS = new Set(
  (process.env.MEETING_VIEWERS ??
    "bceb24c5-ef85-4301-9ab2-073805d535aa,4f323599-0df8-47f7-aa01-46dbb211894c")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

export const ORG_LESSON_USER = "org";

const orgViewerIds = new Set<string>();

/** How long a loaded directory answers "not a viewer" before the next check re-reads it. */
const VIEWER_DIRECTORY_TTL_MS = 60_000;
let viewersLoadedAt = 0;
let viewersLoading: Promise<void> | undefined;

/** Loading the org directory re-syncs the viewer set as a side effect. */
async function loadDirectoryFromOrgStore(): Promise<void> {
  // Imported lazily: org/store imports this module.
  const { refreshMeetingViewers } = await import("../org/store.js");
  await refreshMeetingViewers();
}

let loadViewerDirectory: () => Promise<unknown> = loadDirectoryFromOrgStore;

/** Test seam. Pass undefined to restore the Cosmos-backed loader. */
export function setViewerDirectoryLoaderForTests(
  loader: (() => Promise<unknown>) | undefined
): void {
  loadViewerDirectory = loader ?? loadDirectoryFromOrgStore;
  viewersLoadedAt = 0;
  viewersLoading = undefined;
}

export function syncMeetingViewersFromDirectory(
  dir: Pick<OrgDirectory, "people" | "roles">
): string[] {
  viewersLoadedAt = Date.now();
  orgViewerIds.clear();
  const holders = new Set(
    dir.roles
      .filter((r) => r.status === "active" && isMeetingViewerRole(r.title))
      .map((r) => r.personId)
  );
  for (const person of dir.people) {
    if (person.status !== "active" || !person.entraId) continue;
    if (holders.has(person.id) || isMeetingViewerRole(person.title ?? "")) {
      orgViewerIds.add(person.entraId.toLowerCase());
    }
  }
  return [...orgViewerIds];
}

export function isMeetingViewerRole(title: string): boolean {
  return title.trim().toLowerCase() === MEETING_VIEWER_ROLE.toLowerCase();
}

export function canViewMeetings(userId: string): boolean {
  const id = userId.toLowerCase();
  return MEETING_VIEWERS.has(id) || orgViewerIds.has(id);
}

/**
 * Same decision as canViewMeetings, but a worker that has not read the org
 * directory yet reads it first, so an org "Meeting viewer" grant holds on a
 * cold worker. A failed read is not cached and falls back to the env list.
 */
export async function ensureMeetingViewerAccess(userId: string): Promise<boolean> {
  if (canViewMeetings(userId)) return true;
  if (Date.now() - viewersLoadedAt < VIEWER_DIRECTORY_TTL_MS) return false;
  viewersLoading ??= loadViewerDirectory()
    .then(() => undefined)
    .catch((err) => console.error("[meetings] viewer directory load failed:", err))
    .finally(() => {
      viewersLoading = undefined;
    });
  await viewersLoading;
  return canViewMeetings(userId);
}

export function denyMeetings(): string {
  return "Meeting intelligence is limited to designated org operators.";
}
