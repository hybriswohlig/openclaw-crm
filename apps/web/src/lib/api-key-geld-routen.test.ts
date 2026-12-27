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

const KEIN_GELD = "Dieser API-Schlüssel darf in Lohn und Geld nicht buchen. Setze am Schlüssel den Haken „Lohn und Geld“ (Einstellungen › API-Schlüssel).";
const KEIN_GELD_LESEN = "Dieser API-Schlüssel darf Lohn und Geld nicht lesen. Setze am Schlüssel den Haken „Lohn und Geld“ (Einstellungen › API-Schlüssel).";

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
      ["/api/v1/geld/kundenzahlung", "POST"],
      ["/api/v1/geld/auszahlung", "POST"],
    ] as const) {
      const r = await ergebnis(pfad, method, ["*"]);
      expect(r.status, pfad).toBe(403);
      expect(r.body?.error.message, pfad).toBe(method === "GET" ? KEIN_GELD_LESEN : KEIN_GELD);
    }
  });

  it("Nur-Lese-Schlüssel ohne Scope: auch Lesen 403", async () => {
    const r = await ergebnis("/api/v1/geld/bewegungen", "GET", ["read"]);
    expect(r.status).toBe(403);
    expect(r.body?.error.message).toBe(KEIN_GELD_LESEN);
  });

  it("Nur-Lese-Schlüssel mit Scope: lesen ja, schreiben 403 deutsch", async () => {
    const lesen = await ergebnis("/api/v1/geld/uebersicht", "GET", ["read", "geld"]);
    expect(lesen.ctx).toMatchObject({ authMethod: "api_key", apiKeyAccess: "read", apiKeyGeld: true });
    const schreiben = await ergebnis("/api/v1/geld/orte", "POST", ["read", "geld"]);
    expect(schreiben.status).toBe(403);
    expect(schreiben.body?.error.message).toBe("Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.");
    const auszahlungLesen = await ergebnis("/api/v1/geld/auszahlung", "POST", ["read", "geld"]);
    expect(auszahlungLesen.status).toBe(403);
    expect(auszahlungLesen.body?.error.message).toBe("Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.");
  });

  it("voller Schlüssel mit Scope: kommt an die Route (die „nur Menschen“-Sperre der Route bleibt dort)", async () => {
    const r = await ergebnis("/api/v1/geld/orte", "POST", ["*", "geld"]);
    expect(r.ctx).toMatchObject({ authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true });
    const auszahlung = await ergebnis("/api/v1/geld/auszahlung", "POST", ["*", "geld"]);
    expect(auszahlung.ctx).toMatchObject({ authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true });
  });

  it("Auszahlung: ohne Scope 403, Nur-Lese mit Scope 403, voller Schlüssel mit Scope kommt an die Route", async () => {
    const ohne = await ergebnis("/api/v1/geld/auszahlung", "POST", ["*"]);
    expect(ohne.status).toBe(403);
    expect(ohne.body?.error.message).toBe(KEIN_GELD);
    const nurLesen = await ergebnis("/api/v1/geld/auszahlung", "POST", ["read", "geld"]);
    expect(nurLesen.status).toBe(403);
    expect(nurLesen.body?.error.message).toBe("Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.");
    const voll = await ergebnis("/api/v1/geld/auszahlung", "POST", ["*", "geld"]);
    expect(voll.ctx).toMatchObject({ authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true });
  });

  it("andere Pfade und Cookie-Sitzungen unverändert", async () => {
    expect((await ergebnis("/api/v1/calendar/events", "GET", ["*"])).ctx).toMatchObject({ apiKeyGeld: false });
    expect((await ergebnis("/api/v1/geldboerse", "GET", ["*"])).ctx).toMatchObject({ apiKeyGeld: false });
    expect((await ergebnis("/api/v1/financial/bookings", "GET", ["*"])).ctx).toMatchObject({ apiKeyAccess: "full" });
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

const NUR_LESEN = "Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.";

describe("API-Schlüssel auf den alten Geld-Routen außerhalb von /geld (Sperre W2)", () => {
  const SCHREIBEN = [
    ["/api/v1/deals/d1/expenses", "POST"],
    ["/api/v1/deals/d1/expenses/e1", "PUT"],
    ["/api/v1/deals/d1/expenses/e1", "DELETE"],
    ["/api/v1/financial/bookings", "POST"],
    ["/api/v1/financial/bookings/b1", "PATCH"],
    ["/api/v1/financial/bookings/b1", "DELETE"],
    ["/api/v1/deals/d1/employee-costs", "POST"],
    ["/api/v1/deals/d1/employee-costs/t1", "PUT"],
    ["/api/v1/employees/m1/ledger", "POST"],
    ["/api/v1/employee-ledger/l1", "PATCH"],
    ["/api/v1/private-transactions", "POST"],
    ["/api/v1/private-transactions/p1", "DELETE"],
  ] as const;
  const LESEN = [
    "/api/v1/deals/d1/lohn",
    "/api/v1/deals/d1/employee-costs",
    "/api/v1/employees/m1",
    "/api/v1/employees/liabilities",
    "/api/v1/employee-ledger/l1/receipt",
    "/api/v1/private-transactions",
  ];

  it("voller Schlüssel ohne Scope: Schreiben 403 mit dem deutschen Text", async () => {
    for (const [pfad, method] of SCHREIBEN) {
      const r = await ergebnis(pfad, method, ["*"]);
      expect(r.status, `${method} ${pfad}`).toBe(403);
      expect(r.body?.error.message, `${method} ${pfad}`).toBe(KEIN_GELD);
    }
    // Auch der doppelt kodierte Produktionswert.
    const alt = await ergebnis("/api/v1/financial/bookings", "POST", '["*"]');
    expect(alt.body?.error.message).toBe(KEIN_GELD);
  });

  it("ohne Scope: Lohn, Konto einzelner Mitarbeiter und Privates auch lesend 403", async () => {
    for (const pfad of LESEN) {
      for (const scopes of [["*"], ["read"]]) {
        const r = await ergebnis(pfad, "GET", scopes);
        expect(r.status, `${pfad} ${scopes}`).toBe(403);
        expect(r.body?.error.message).toBe(KEIN_GELD_LESEN);
      }
    }
  });

  it("ohne Scope: allgemeine Lesewege der MCP-Werkzeuge und die Anzahlung gehen weiter", async () => {
    for (const [pfad, method, scopes] of [
      ["/api/v1/financial/overview", "GET", ["read"]],
      ["/api/v1/financial/bookings", "GET", ["read"]],
      ["/api/v1/deals/d1/payments", "GET", ["read"]],
      ["/api/v1/deals/d1/profit", "GET", ["read"]],
      ["/api/v1/deals/d1/expenses", "GET", ["read"]],
      ["/api/v1/financial/companies/c1/details", "GET", ["*"]],
      ["/api/v1/employees", "GET", ["*"]],
      ["/api/v1/deals/d1/quotation/anzahlung", "PATCH", ["*"]],
      ["/api/v1/employees/m1", "PATCH", ["*"]],
    ] as const) {
      const r = await ergebnis(pfad, method, [...scopes]);
      expect(r.ctx, `${method} ${pfad}`).toMatchObject({ authMethod: "api_key", apiKeyGeld: false });
    }
  });

  it("Nur-Lese-Schlüssel ohne Scope schreibend: der Geld-Text, nicht die englische Meldung", async () => {
    const r = await ergebnis("/api/v1/deals/d1/expenses", "POST", ["read"]);
    expect(r.status).toBe(403);
    expect(r.body?.error.message).toBe(KEIN_GELD);
  });

  it("Nur-Lese-Schlüssel mit Scope: lesen ja, schreiben 403 mit dem vorhandenen Text", async () => {
    for (const pfad of LESEN) {
      expect((await ergebnis(pfad, "GET", ["read", "geld"])).ctx, pfad).toMatchObject({ apiKeyAccess: "read", apiKeyGeld: true });
    }
    for (const [pfad, method] of SCHREIBEN) {
      const r = await ergebnis(pfad, method, ["read", "geld"]);
      expect(r.status, `${method} ${pfad}`).toBe(403);
      expect(r.body?.error.message).toBe(NUR_LESEN);
    }
  });

  it("voller Schlüssel mit Scope: kommt an jede dieser Routen", async () => {
    for (const [pfad, method] of SCHREIBEN) {
      expect((await ergebnis(pfad, method, ["*", "geld"])).ctx, `${method} ${pfad}`).toMatchObject({
        apiKeyAccess: "full",
        apiKeyGeld: true,
      });
    }
    for (const pfad of LESEN) {
      expect((await ergebnis(pfad, "GET", ["*", "geld"])).ctx, pfad).toMatchObject({ apiKeyGeld: true });
    }
  });

  it("Schrägstrich am Ende oder doppelte Schrägstriche umgehen die Sperre nicht", async () => {
    for (const pfad of ["/api/v1/financial/bookings/", "/api/v1//financial/bookings"]) {
      const r = await ergebnis(pfad, "POST", ["*"]);
      expect(r.status, pfad).toBe(403);
    }
  });

  it("Cookie-Sitzungen bleiben unverändert, auch schreibend und bei Privatem", async () => {
    for (const [pfad, method] of [...SCHREIBEN, ...LESEN.map((p) => [p, "GET"] as const)]) {
      mocks.getSession.mockResolvedValue({ user: { id: "user1" } });
      mocks.selects = [[{ approvalStatus: "approved", isAppAdmin: false, role: "member" }]];
      mocks.ensureUserWorkspaceAccess.mockResolvedValue({ workspaceId: "ws1", role: "admin", permissions: {} });
      expect((await ergebnis(pfad, method)).ctx, `${method} ${pfad}`).toMatchObject({ authMethod: "cookie" });
    }
  });
});

describe("Fixwelle W1 und W4 über getAuthContext", () => {
  it("Lohnbeleg per Query: ohne Scope 403, andere Belege frei, mit Scope frei", async () => {
    for (const scopes of [["*"], ["read"]]) {
      const r = await ergebnis("/api/v1/financial/receipt?type=ledger&id=l1", "GET", scopes);
      expect(r.status, String(scopes)).toBe(403);
      expect(r.body?.error.message).toBe(KEIN_GELD_LESEN);
    }
    expect((await ergebnis("/api/v1/financial/receipt?type=expense&id=e1", "GET", ["read"])).ctx).toMatchObject({ apiKeyGeld: false });
    expect((await ergebnis("/api/v1/financial/receipt?type=ledger&id=l1", "GET", ["read", "geld"])).ctx).toMatchObject({ apiKeyGeld: true });
  });

  it("%2F in der Auftrags-ID und kaputte Kodierung umgehen die Sperre nicht", async () => {
    const r = await ergebnis("/api/v1/deals/abc%2Fdef/expenses", "POST", ["*"]);
    expect(r.status).toBe(403);
    expect(r.body?.error.message).toBe(KEIN_GELD);
    expect((await ergebnis("/api/v1/deals/%E0%A4%A/expenses", "GET", ["*"])).status).toBe(403);
  });
});

describe("Nachtrag: Cookie-Sitzung über MCP (Kopf x-crm-mcp-tool) erreicht keine Geld-Pfade", () => {
  const MCP_TEXT = "Lohn und Geld gehen über MCP nur mit einem API-Schlüssel mit dem Haken „Lohn und Geld“.";

  async function sitzung(pfad: string, method: string, kopf?: string) {
    mocks.getSession.mockResolvedValue({ user: { id: "user1" } });
    mocks.selects = [[{ approvalStatus: "approved", isAppAdmin: false, role: "member" }]];
    mocks.ensureUserWorkspaceAccess.mockResolvedValue({ workspaceId: "ws1", role: "admin", permissions: {} });
    const headers = new Headers();
    if (kopf !== undefined) headers.set("x-crm-mcp-tool", kopf);
    const req = new NextRequest(`http://localhost${pfad}`, { method, headers });
    const ctx = await getAuthContext(req);
    if (ctx) return { ctx, status: 200, body: null as Record<string, any> | null };
    const res = unauthorized(req);
    return { ctx: null, status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it("Geld-Pfade lesend und schreibend: 403 mit deutschem Text, für jeden Werkzeugnamen", async () => {
    for (const [pfad, method] of [
      ["/api/v1/financial/bookings", "POST"],
      ["/api/v1/deals/d1/expenses", "POST"],
      ["/api/v1/deals/abc%2Fdef/expenses", "POST"],
      ["/api/v1/private-transactions", "GET"],
      ["/api/v1/deals/d1/lohn", "GET"],
      ["/api/v1/employees/m1", "GET"],
      ["/api/v1/geld/uebersicht", "GET"],
      ["/api/v1/geld/orte", "POST"],
      ["/api/v1/geld/auszahlung", "POST"],
      ["/api/v1/financial/receipt?type=ledger&id=l1", "GET"],
    ] as const) {
      for (const kopf of ["crm_api", "mcp", "crm_update_deal_quotation"]) {
        const r = await sitzung(pfad, method, kopf);
        expect(r.status, `${method} ${pfad} ${kopf}`).toBe(403);
        expect(r.body?.error.message).toBe(MCP_TEXT);
      }
    }
  });

  it("freie Pfade über MCP: Sitzung geht durch und ist als MCP markiert", async () => {
    for (const [pfad, method] of [
      ["/api/v1/financial/overview", "GET"],
      ["/api/v1/financial/bookings", "GET"],
      ["/api/v1/deals/d1/expenses", "GET"],
      ["/api/v1/financial/receipt?type=expense&id=e1", "GET"],
      ["/api/v1/calendar/events", "GET"],
    ] as const) {
      expect((await sitzung(pfad, method, "crm_api")).ctx, pfad).toMatchObject({ authMethod: "cookie", ueberMcp: true });
    }
  });

  it("Oberfläche ohne Kopf bleibt vollständig unverändert", async () => {
    for (const [pfad, method] of [
      ["/api/v1/financial/bookings", "POST"],
      ["/api/v1/private-transactions", "GET"],
      ["/api/v1/geld/orte", "POST"],
      ["/api/v1/financial/receipt?type=ledger&id=l1", "GET"],
    ] as const) {
      const r = await sitzung(pfad, method);
      expect(r.ctx, pfad).toMatchObject({ authMethod: "cookie" });
      expect(r.ctx?.ueberMcp, pfad).toBeFalsy();
    }
  });

  it("API-Schlüssel mit Kopf: es gelten die Regeln des Schlüssels", async () => {
    primeKey(["*", "geld"]);
    const headers = new Headers({ authorization: "Bearer oc_sk_test", "x-crm-mcp-tool": "crm_api" });
    const ctx = await getAuthContext(new NextRequest("http://localhost/api/v1/financial/bookings", { method: "POST", headers }));
    expect(ctx).toMatchObject({ authMethod: "api_key", apiKeyGeld: true });
  });
});
