/**
 * Admin portal access. One place decides who a request is: Easy Auth supplies
 * the principal headers on App Service, and the app roles decide what it may
 * read or change. Local development (no WEBSITE_INSTANCE_ID) is open.
 */
import type { Request, Response } from "restify";

export type DashboardRole = "Admin" | "Reader";

export interface DashboardPrincipal {
  id: string;
  name: string;
  roles: DashboardRole[];
}

/** "local" when enforcement is off and no principal arrived. */
export type Actor = DashboardPrincipal | "local";

export type AccessNeed = "read" | "admin";

function isDashboardRole(value: string): value is DashboardRole {
  return value === "Admin" || value === "Reader";
}

export function dashboardPrincipal(req: Pick<Request, "header">): DashboardPrincipal | undefined {
  const id = req.header("x-ms-client-principal-id");
  if (!id) return undefined;
  const name =
    req.header("x-ms-client-principal-name") ??
    claim(req, "preferred_username") ??
    claim(req, "name") ??
    id;
  const roles = [
    ...new Set([...claims(req, "roles"), ...claims(req, "role")].filter(isDashboardRole)),
  ];
  return { id, name, roles };
}

export function canReadDashboard(principal: DashboardPrincipal): boolean {
  return principal.roles.includes("Admin") || principal.roles.includes("Reader");
}

export function canAdminDashboard(principal: DashboardPrincipal): boolean {
  return principal.roles.includes("Admin");
}

/** Enforcement is on only where App Service sets WEBSITE_INSTANCE_ID. */
export function authEnforced(): boolean {
  return Boolean(process.env.WEBSITE_INSTANCE_ID);
}

export interface AccessOptions {
  need: AccessNeed;
  /** JSON APIs send { error }; pages send plain text. */
  json: boolean;
  /** The 403 message for this surface. */
  denied: string;
}

/**
 * Admit or refuse one request. On refusal the response is already sent and
 * undefined comes back; callers return immediately.
 */
export function checkDashboardAccess(
  req: Request,
  res: Response,
  options: AccessOptions
): Actor | undefined {
  const principal = dashboardPrincipal(req);
  if (authEnforced()) {
    const send = (status: number, message: string) =>
      options.json ? res.send(status, { error: message }) : res.send(status, message);
    if (!principal) {
      send(401, "sign in required");
      return undefined;
    }
    const allowed = options.need === "admin" ? canAdminDashboard(principal) : canReadDashboard(principal);
    if (!allowed) {
      send(403, options.denied);
      return undefined;
    }
  }
  return principal ?? "local";
}

function claims(req: Pick<Request, "header">, typ: string): string[] {
  const raw = req.header("x-ms-client-principal");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as {
      claims?: { typ: string; val: string }[];
    };
    return (parsed.claims ?? [])
      .filter((c) => c.typ === typ || c.typ.endsWith(`/${typ}`))
      .map((c) => c.val);
  } catch {
    return [];
  }
}

function claim(req: Pick<Request, "header">, typ: string): string | undefined {
  return claims(req, typ)[0];
}
