import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Abschlussreview W2: Routen unter /api/v1/geld/** lassen API-Schlüssel nur
 * mit Scope „geld“ zu (sonst 403 deutsch), Nur-Lese-Schlüssel mit Scope nur
 * lesend. Cookie-Sitzungen und andere Pfade bleiben, wie sie sind.
 */
const mocks = vi.hoisted(() => ({
  selects: [] as unknown[][],
  getSession: vi.fn(),
  getSingletonWorkspaceId: vi.fn(),
  ensureUserWorkspaceAccess: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(mocks.selects.shift() ?? []),
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: () => ({ execute: () => Promise.resolve() }) }) }),
  },
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("@/services/workspace", () => ({
  getSingletonWorkspaceId: mocks.getSingletonWorkspaceId,
  ensureUserWorkspaceAccess: mocks.ensureUserWorkspaceAccess,
}));

import { getAuthContext, unauthorized } from "@/lib/api-utils";

function primeKey(scopes: unknown) {
  mocks.selects = [
    [{ id: "key1", userId: "user1", workspaceId: "ws1", scopes, expiresAt: null, lastUsedAt: new Date() }],
    [{ approvalStatus: "approved", role: "member" }],
    [{ role: "admin", permissions: {} }],
  ];
}

function anfrage(pfad: string, method: string, bearer?: string) {
  const headers = new Headers();
  if (bearer) headers.set("authorization", `Bearer ${bearer}`);
  return new NextRequest(`http://localhost${pfad}`, { method, headers });
}

/** Was eine Route zurückgäbe: Kontext oder die Antwort von `unauthorized(req)`. */
async function ergebnis(pfad: string, method: string, scopes?: unknown) {
  if (scopes !== undefined) primeKey(scopes);
  const req = anfrage(pfad, method, scopes === undefined ? undefined : "oc_sk_test");
  const ctx = await getAuthContext(req);
  if (ctx) return { ctx, status: 200, body: null as Record<string, any> | null };
  const res = unauthorized(req);
  return { ctx: null, status: res.status, body: (await res.json()) as Record<string, any> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selects = [];
  mocks.getSession.mockResolvedValue(null);
  mocks.getSingletonWorkspaceId.mockResolvedValue("ws1");
});

describe("API-Schlüssel auf /api/v1/geld/** (W2)", () => {
  it("voller Schlüssel ohne Scope: 403 mit deutschem Text, lesend wie schreibend", async () => {
    for (const [pfad, method] of [
      ["/api/v1/geld/uebersicht", "GET"],
      ["/api/v1/geld/bewegungen/export", "GET"],
      ["/api/v1/geld/ausgabe", "GET"],
      ["/api/v1/geld/orte", "POST"],
      ["/api/v1/geld/einstellungen", "PATCH"],
    ] as const) {
      const r = await ergebnis(pfad, method, ["*"]);
      expect(r.status, pfad).toBe(403);
      expect(r.body?.error.message, pfad).toBe(
        "Dieser API-Schlüssel darf Lohn und Geld nicht sehen. Dafür braucht es einen eigenen Schlüssel mit „Lohn und Geld“ (Einstellungen › API-Schlüssel)."
      );
    }
  });

  it("Nur-Lese-Schlüssel ohne Scope: auch Lesen 403", async () => {
    const r = await ergebnis("/api/v1/geld/bewegungen", "GET", ["read"]);
    expect(r.status).toBe(403);
    expect(r.body?.error.message).toContain("Lohn und Geld nicht sehen");
  });

  it("Nur-Lese-Schlüssel mit Scope: lesen ja, schreiben 403 deutsch", async () => {
    const lesen = await ergebnis("/api/v1/geld/uebersicht", "GET", ["read", "geld"]);
    expect(lesen.ctx).toMatchObject({ authMethod: "api_key", apiKeyAccess: "read", apiKeyGeld: true });
    const schreiben = await ergebnis("/api/v1/geld/orte", "POST", ["read", "geld"]);
    expect(schreiben.status).toBe(403);
    expect(schreiben.body?.error.message).toBe("Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.");
  });

  it("voller Schlüssel mit Scope: kommt an die Route (die „nur Menschen“-Sperre der Route bleibt dort)", async () => {
    const r = await ergebnis("/api/v1/geld/orte", "POST", ["*", "geld"]);
    expect(r.ctx).toMatchObject({ authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true });
  });

  it("andere Pfade und Cookie-Sitzungen unverändert", async () => {
    expect((await ergebnis("/api/v1/calendar/events", "GET", ["*"])).ctx).toMatchObject({ apiKeyGeld: false });
    expect((await ergebnis("/api/v1/geldboerse", "GET", ["*"])).ctx).toMatchObject({ apiKeyGeld: false });
    expect((await ergebnis("/api/v1/financial/bookings", "POST", ["*"])).ctx).toMatchObject({ apiKeyAccess: "full" });
    // Nur-Lese-Schlüssel außerhalb von /geld schreibend: wie bisher die englische Meldung.
    const alt = await ergebnis("/api/v1/notifications/mark-all-read", "POST", ["read"]);
    expect(alt.status).toBe(403);
    expect(alt.body?.error.message).toContain("read-only");

    mocks.getSession.mockResolvedValue({ user: { id: "user1" } });
    mocks.selects = [[{ approvalStatus: "approved", isAppAdmin: false, role: "member" }]];
    mocks.ensureUserWorkspaceAccess.mockResolvedValue({ workspaceId: "ws1", role: "admin", permissions: {} });
    expect((await ergebnis("/api/v1/geld/orte", "POST")).ctx).toMatchObject({ authMethod: "cookie" });
  });

  it("jede Route unter /api/v1/geld gibt die Ablehnung weiter (unauthorized(req), nie ohne req)", () => {
    const wurzel = path.join(__dirname, "..", "app", "api", "v1", "geld");
    const dateien: string[] = [];
    const lauf = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) lauf(p);
        else if (n === "route.ts") dateien.push(p);
      }
    };
    lauf(wurzel);
    expect(dateien.length).toBeGreaterThan(10);
    for (const f of dateien) {
      const text = readFileSync(f, "utf8");
      expect(text, f).toContain("getAuthContext(req)");
      expect(text, f).toContain("unauthorized(req)");
      expect(text, f).not.toMatch(/unauthorized\(\s*\)/);
    }
  });
});
