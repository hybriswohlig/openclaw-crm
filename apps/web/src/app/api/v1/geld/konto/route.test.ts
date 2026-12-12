import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ ctx: null as null | Record<string, unknown>, buchen: vi.fn() }));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/konto-buchung", async (orig) => ({ ...(await orig<typeof import("@/services/konto-buchung")>()), kontoBuchen: m.buchen }));

const { POST } = await import("./route");
const { KontoBuchungFehler } = await import("@/services/konto-buchung");
const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
const req = (body: unknown) => new NextRequest("http://x/api/v1/geld/konto", { method: "POST", body: JSON.stringify(body) });
const lohn = { art: "lohn", employeeId: "p1", firmaId: "k", datum: "2026-12-10", arbeitMin: 450, notiz: "  Bürotag " };

describe("POST /api/v1/geld/konto", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.buchen.mockReset().mockResolvedValue({ ledgerId: "l1", betragCents: 15000, zugeordnetCents: 0 });
  });

  it("nur Menschen: 401 ohne Anmeldung, 403 für jeden API-Schlüssel", async () => {
    m.ctx = null;
    expect((await POST(req(lohn))).status).toBe(401);
    for (const access of ["read", "full"]) {
      m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: access };
      expect((await POST(req(lohn))).status).toBe(403);
    }
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("bucht im Workspace mit getrimmter Notiz", async () => {
    const r = await POST(req(lohn));
    expect(r.status).toBe(201);
    expect(m.buchen).toHaveBeenCalledWith(
      "w1",
      { art: "lohn", employeeId: "p1", firmaId: "k", datum: "2026-12-10", betragCents: null, arbeitMin: 450, dealId: null, notiz: "Bürotag" },
      "u1",
    );
  });

  it("Formfehler 400 ohne Dienstaufruf, Fehler des Dienstes 400 und 409", async () => {
    for (const body of [[], { ...lohn, art: "geschenk" }, { ...lohn, employeeId: "" }, { ...lohn, firmaId: 3 }, { ...lohn, arbeitMin: "7" }, { ...lohn, notiz: "x".repeat(501) }]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    expect(m.buchen).not.toHaveBeenCalled();
    m.buchen.mockRejectedValueOnce(new KontoBuchungFehler("KEIN_SATZ"));
    const r = await POST(req(lohn));
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Für diese Person ist kein Stundensatz hinterlegt.");
    m.buchen.mockRejectedValueOnce(new LohnNichtEingerichtet());
    expect((await POST(req(lohn))).status).toBe(409);
  });
});
