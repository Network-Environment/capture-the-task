import type { OrgDirectory, OrgPerson, OrgRole, OrgUnit } from "./types";
import { workingStyleLine } from "./prefs";

export const ORG_PROMPT_CAP = 4000;

export function normalizeOrgName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function slugPart(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "item";
}

export function newOrgId(kind: "unit" | "person" | "role", name: string): string {
  return `${kind.slice(0, 3)}-${slugPart(name)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function parseAliases(raw: string): string[] {
  return [...new Set(raw.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean))].slice(0, 12);
}

export function resolvePerson(
  people: OrgPerson[],
  query: { ownerId?: string; ownerName?: string }
): OrgPerson | undefined {
  const active = people.filter((p) => p.status === "active");
  const entra = query.ownerId?.trim().toLowerCase();
  if (entra) {
    const byEntra = active.find((p) => p.entraId?.toLowerCase() === entra);
    if (byEntra) return byEntra;
  }
  const name = query.ownerName ? normalizeOrgName(query.ownerName) : "";
  if (!name) return undefined;

  const exact = active.find(
    (p) =>
      normalizeOrgName(p.displayName) === name ||
      p.aliases.some((a) => normalizeOrgName(a) === name)
  );
  if (exact) return exact;
  if (name.includes("@")) return undefined;

  const first = name.split(" ")[0] ?? "";
  if (first.length < 2) return undefined;
  const firstHits = active.filter((p) => {
    const given = normalizeOrgName(p.displayName).split(" ")[0];
    return (
      given === first ||
      p.aliases.some((a) => normalizeOrgName(a).split(" ")[0] === first)
    );
  });
  return firstHits.length === 1 ? firstHits[0] : undefined;
}

const SELF_REFERENCE = /^(me|my|mine|self|myself|my account|my org account|assign to my org account)$/i;

/** "me", "myself", "my account" and the like name the requester. */
export function isSelfReference(text: string): boolean {
  return SELF_REFERENCE.test(text.trim());
}

/** A personal card belongs to the signed-in person, never to a guessed mailbox. */
export function personForOwner(
  people: OrgPerson[],
  owner: string | undefined,
  requester: { userId?: string; displayName?: string; mail?: string }
): OrgPerson | undefined {
  const requested = owner?.trim() ?? "";
  if (!requested) return undefined;
  const self = () =>
    resolvePerson(people, { ownerId: requester.userId }) ??
    resolvePerson(people, { ownerName: requester.displayName }) ??
    resolvePerson(people, { ownerName: requester.mail });
  if (isSelfReference(requested)) return self();
  return (
    resolvePerson(people, { ownerId: requested, ownerName: requested }) ??
    (requester.mail && normalizeOrgName(requested) === normalizeOrgName(requester.mail)
      ? self()
      : undefined)
  );
}

const TEAM_SUFFIX = /(?:\s+(?:team|group|department|dept))+$/;

/** "the Admin Support team" and "Admin Support" name the same unit. */
export function normalizeTeamName(s: string): string {
  return normalizeOrgName(s).replace(/^the\s+/, "").replace(TEAM_SUFFIX, "").trim();
}

const UNIT_PREFIX_MIN = 3;

/**
 * Exact id or normalized name first, then a unique word-prefix match.
 * Callers write responsibilities to the result, so "it" must not land on Facilities.
 */
export function findUnit(
  units: OrgUnit[],
  query: string
): { unit?: OrgUnit; ambiguous: OrgUnit[] } {
  const raw = query.trim();
  const q = normalizeTeamName(raw);
  const active = units.filter((u) => u.status === "active");
  if (!raw) return { ambiguous: [] };
  const exact = active.filter((u) => u.id === raw || (q && normalizeTeamName(u.name) === q));
  if (exact.length === 1) return { unit: exact[0], ambiguous: [] };
  if (exact.length > 1) return { ambiguous: exact };
  if (q.length < UNIT_PREFIX_MIN) return { ambiguous: [] };
  const tokens = words(q);
  if (!tokens.length) return { ambiguous: [] };
  const prefixed = active.filter((u) => allTokensPrefix(tokens, normalizeTeamName(u.name)));
  if (prefixed.length === 1) return { unit: prefixed[0], ambiguous: [] };
  return { ambiguous: prefixed };
}

/** Active people placed in the unit or holding an active role there. */
export function unitMembers(dir: OrgDirectory, unitId: string): OrgPerson[] {
  const roleHolders = new Set(
    dir.roles.filter((r) => r.status === "active" && r.unitId === unitId).map((r) => r.personId)
  );
  return dir.people.filter(
    (p) => p.status === "active" && (p.unitId === unitId || roleHolders.has(p.id))
  );
}

export function formatTeamLine(unit: OrgUnit, members: OrgPerson[], parentName?: string): string {
  const roster = members.map((p) => `${p.displayName}${p.title ? ` (${p.title})` : ""}`);
  return (
    `Team ${unit.name}${parentName ? ` under ${parentName}` : ""}. Should: ${unit.purpose || "—"}` +
    ` Members: ${roster.length ? roster.join(", ") : "none listed"}.`
  );
}

const SEARCH_STOPWORDS = new Set(
  (
    "a an and are as at be about by can could did do does for from has have he her his how i in is it its " +
    "me my of on or our responsible handle handles handling owns own owner owning should she supposed tell " +
    "that the their them they this to us was we were what whats when where which who whom whose why will " +
    "with work works working would you your team group department dept find show look up lookup"
  ).split(" ")
);

function searchTokens(query: string): string[] {
  return normalizeOrgName(query)
    .split(/[^a-z0-9@.'-]+/)
    .map((t) => t.replace(/^[.'-]+|[.'-]+$/g, ""))
    .filter((t) => t.length > 1 && !SEARCH_STOPWORDS.has(t));
}

function words(text: string): string[] {
  return normalizeOrgName(text).split(/[^a-z0-9@.'-]+/).filter(Boolean);
}

/** Every token starts some word of the text ("budget" finds "budgets"). */
function allTokensPrefix(tokens: string[], text: string): boolean {
  const ws = words(text);
  return tokens.every((t) => ws.some((w) => w.startsWith(t)));
}

/**
 * Stopwords are dropped, so "what is Val supposed to own" searches for "val".
 * Exact name, alias, or id matches rank ahead of mandate and purpose matches.
 */
export function searchOrgDirectory(dir: OrgDirectory, query: string): {
  people: OrgPerson[];
  units: OrgUnit[];
  roles: OrgRole[];
  unitMembers: Record<string, OrgPerson[]>;
} {
  const tokens = searchTokens(query);
  if (!tokens.length) return { people: [], units: [], roles: [], unitMembers: {} };
  const phrase = tokens.join(" ");
  const rank = <T>(rows: { row: T; score: number }[]) =>
    rows.filter((r) => r.score > 0).sort((a, b) => b.score - a.score).map((r) => r.row);

  const units = rank(
    dir.units
      .filter((u) => u.status === "active")
      .map((u) => {
        const name = normalizeTeamName(u.name);
        if (u.id === query.trim() || name === normalizeTeamName(phrase)) return { row: u, score: 3 };
        if (allTokensPrefix(tokens, u.name)) return { row: u, score: 2 };
        return { row: u, score: allTokensPrefix(tokens, `${u.name} ${u.purpose}`) ? 1 : 0 };
      })
  );

  const people = rank(
    dir.people
      .filter((p) => p.status === "active")
      .map((p) => {
        const names = [p.displayName, ...p.aliases].map(normalizeOrgName);
        if (names.includes(phrase) || p.entraId?.toLowerCase() === phrase) return { row: p, score: 4 };
        const nameWords = new Set(names.flatMap(words));
        if (tokens.some((t) => nameWords.has(t))) return { row: p, score: 3 };
        if (allTokensPrefix(tokens, names.join(" "))) return { row: p, score: 2 };
        const blob = [p.displayName, p.title, p.mandate, p.entraId, ...p.aliases].join(" ");
        return { row: p, score: allTokensPrefix(tokens, blob) ? 1 : 0 };
      })
  );

  const personIds = new Set(people.map((p) => p.id));
  const roles = dir.roles.filter(
    (r) =>
      r.status === "active" &&
      (personIds.has(r.personId) || allTokensPrefix(tokens, `${r.title} ${r.mandate}`))
  );
  const members: Record<string, OrgPerson[]> = {};
  for (const u of units) members[u.id] = unitMembers(dir, u.id);
  return { people, units, roles, unitMembers: members };
}

export function compactOrgPrompt(dir: OrgDirectory, cap = ORG_PROMPT_CAP): string {
  const unitById = new Map(dir.units.map((u) => [u.id, u]));
  const personById = new Map(dir.people.map((p) => [p.id, p]));
  const activeUnits = dir.units.filter((u) => u.status === "active");
  const activePeople = dir.people.filter((p) => p.status === "active");
  const activeRoles = dir.roles.filter((r) => r.status === "active");
  if (!activeUnits.length && !activePeople.length) return "";

  const teamLines = activeUnits.map((u) => {
    const parent = u.parentId ? unitById.get(u.parentId)?.name : undefined;
    const purpose = u.purpose ? `: ${u.purpose}` : "";
    return `- ${u.name}${parent ? ` (under ${parent})` : ""}${purpose}`;
  });
  const peopleLines = activePeople.map((p) => {
    const team = p.unitId ? unitById.get(p.unitId)?.name : undefined;
    const manager = p.managerPersonId ? personById.get(p.managerPersonId)?.displayName : undefined;
    const hats = activeRoles
      .filter((r) => r.personId === p.id)
      .map((r) => {
        const ru = r.unitId ? unitById.get(r.unitId)?.name : undefined;
        return `${r.title}${ru ? ` @ ${ru}` : ""}${r.mandate ? `: ${r.mandate}` : ""}`;
      });
    const bits = [
      p.title,
      team ? `team ${team}` : undefined,
      manager ? `reports to ${manager}` : undefined,
    ].filter(Boolean);
    const mandate = p.mandate ? ` Should: ${p.mandate}` : "";
    const roles = hats.length ? ` Roles: ${hats.join("; ")}` : "";
    const capacity = p.capacityStatus ? ` Capacity: ${p.capacityStatus}.` : "";
    const work = ` ${workingStyleLine(p)}`;
    return `- ${p.displayName}${bits.length ? ` (${bits.join(", ")})` : ""}.${mandate}${roles}${capacity}${work}`;
  });

  let text =
    "\n\nOrg directory (structure and what people should be doing; call assess_assignment before assign_work; use list_workload / lookup_org for what they are doing):\n";
  if (teamLines.length) text += `Teams:\n${teamLines.join("\n")}\n`;
  if (peopleLines.length) text += `People:\n${peopleLines.join("\n")}\n`;
  if (text.length <= cap) return text;
  const suffix = "\n[org directory truncated]";
  return `${text.slice(0, Math.max(0, cap - suffix.length)).trimEnd()}${suffix}`.slice(0, cap);
}
