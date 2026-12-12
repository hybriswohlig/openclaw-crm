import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ ctx: null as unknown, zugewiesen: true, buchen: vi.fn() }));
vi.mock("@/lib/employee-portal-auth", () => ({ getEmployeePortalContextFromHeaders: async () => m.ctx }));
vi.mock("@/db", () => {
  const kette = {
    select: () => kette,
    from: () => kette,
    where: () => kette,
    limit: async () => (m.zugewiesen ? [{ id: "de1" }] : []),
  };
  return { db: kette };
});
vi.mock("@/services/auslage", async (orig) => ({ ...(await orig<typeof import("@/services/auslage")>()), auslageAusPortal: m.buchen }));
vi.mock("@/lib/berlin-date", () => ({ berlinDateString: () => "2026-12-14" }));

const { POST } = await import("./route");
const { AuslageFehler } = await import("@/services/auslage");
const req = (body: unknown) => new NextRequest("http://x/api/v1/portal/deals/d1/expense", { method: "POST", body: JSON.stringify(body) });
const params = { params: Promise.resolve({ dealId: "d1" }) };

describe("POST /api/v1/portal/deals/:dealId/expense (Auslage mit Gutschrift)", () => {
  beforeEach(() => {
    m.ctx = { workspaceId: "w1", employeeId: "e1", employeeName: "Bea" };
    m.zugewiesen = true;
    m.buchen.mockReset().mockResolvedValue({ expense: { id: "x1", amount: "23.50" }, ledgerId: "l1" });
  });

  it("ohne Anmeldung 401, nicht zugewiesen 400, ohne Betrag 400; nichts gebucht", async () => {
    m.ctx = null;
    expect((await POST(req({ amount: "23,50" }), params)).status).toBe(401);
    m.ctx = { workspaceId: "w1", employeeId: "e1", employeeName: "Bea" };
    m.zugewiesen = false;
    expect((await POST(req({ amount: "23,50" }), params)).status).toBe(400);
    m.zugewiesen = true;
    expect((await POST(req({ amount: "" }), params)).status).toBe(400);
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("bucht über den Dienst: Cent, Kategorie, Beleg, Person aus der Anmeldung (nie aus dem Körper)", async () => {
    const r = await POST(req({ amount: "23,50", category: "fuel", description: "Tanken", jobMediaId: "jm1", employeeId: "fremd" }), params);
    expect(r.status).toBe(201);
    expect(m.buchen).toHaveBeenCalledWith("w1", {
      employeeId: "e1",
      dealId: "d1",
      betragCents: 2350,
      kategorie: "fuel",
      beschreibung: "Tanken",
      jobMediaId: "jm1",
      datum: "2026-12-14",
    });
    // Antwort wie bisher: die Ausgabe.
    expect(await r.json()).toMatchObject({ data: { id: "x1" } });
  });

  it("unbekannte Kategorie wird Sonstiges; Fehler des Dienstes deutsch als 400", async () => {
    await POST(req({ amount: 10.1, category: "kaviar" }), params);
    expect(m.buchen.mock.calls[0][1]).toMatchObject({ betragCents: 1010, kategorie: "other", beschreibung: null, jobMediaId: null });
    m.buchen.mockRejectedValueOnce(new AuslageFehler("PERSON_UNBEKANNT"));
    const r = await POST(req({ amount: 5 }), params);
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toContain("Diese Person gibt es nicht.");
  });
});
