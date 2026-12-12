import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { crewFehler } from "@/lib/crew/antwort";

const m = vi.hoisted(() => ({ anmeldung: null as unknown, summe: vi.fn(), buchungen: vi.fn(), kasse: vi.fn() }));
vi.mock("@/services/crew/auth", () => ({ requireCrew: async () => (typeof m.anmeldung === "function" ? m.anmeldung() : m.anmeldung) }));
vi.mock("@/services/crew/abrechnung", () => ({ crewAbrechnung: m.summe, crewBuchungen: m.buchungen, crewFirmengeld: m.kasse }));

const { GET: summeGET } = await import("./route");
const { GET: buchungenGET } = await import("./buchungen/route");
const { GET: kasseGET } = await import("./firmengeld/route");

const k = { workspaceId: "w1", linkId: "l1", employee: { id: "e-ich" } };
const req = (pfad: string) => new NextRequest(`http://x/api/crew/v1/abrechnung${pfad}`);
const job = { date: "2026-12-14", town: "Stuttgart", district: "70173", type: "move" };

/** Was der Dienst aus Versehen mitschicken könnte: darf nie ankommen. */
const LECK = { marge: 41, margeCents: 1, kundenpreisCents: 120000, geldortName: "Bankkonto FINOM", dealName: "Umzug Meier", saldoAndere: 5, employeeId: "e-ali", notiz: "intern" };

const eintrag = {
  id: "l1",
  date: "2026-12-14",
  company: "kottke",
  kind: "payout",
  amountCents: -30000,
  legacy: false,
  corrected: false,
  replaces: false,
  correctsKind: null,
  job: { ...job, ...LECK },
  basis: null,
  openCents: null,
  expenseCategory: null,
  until: null,
  payout: { method: "paypal", via: "Ali", advanceCents: 0, covers: [{ kind: "wage", date: "2026-12-14", job, amountCents: 30000, ...LECK }], ...LECK },
  ...LECK,
};

/** Alle Schlüssel einer Antwort, rekursiv. */
function schluessel(x: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(x)) x.forEach((v) => schluessel(v, out));
  else if (x && typeof x === "object") {
    for (const [key, v] of Object.entries(x)) {
      out.add(key);
      schluessel(v, out);
    }
  }
  return out;
}

const ERLAUBT = new Set([
  "summary", "started", "balances", "company", "balanceCents", "openCents", "totalCents", "cash", "amountCents", "cashTotalCents",
  "entries", "next", "id", "date", "kind", "legacy", "corrected", "replaces", "correctsKind", "job", "town", "district", "type",
  "basis", "expenseCategory", "until", "payout", "method", "via", "covers", "advanceCents",
  "movements",
]);

describe("Crew-API /abrechnung", () => {
  beforeEach(() => {
    m.anmeldung = { ok: true, k };
    m.summe.mockReset().mockResolvedValue({
      started: true,
      balances: [{ company: "kottke", balanceCents: 3500, openCents: 3500, ...LECK }],
      totalCents: 3500,
      openCents: 3500,
      cash: [{ company: "kottke", amountCents: 13000, ...LECK }],
      cashTotalCents: 13000,
      ...LECK,
    });
    m.buchungen.mockReset().mockResolvedValue({ entries: [eintrag], next: "50", ...LECK });
    m.kasse.mockReset().mockResolvedValue({
      cash: [{ company: "kottke", amountCents: 13000 }],
      cashTotalCents: 13000,
      movements: [{ id: "z1", date: "2026-12-14", company: "kottke", kind: "collected", amountCents: 80000, job, ...LECK }],
      next: null,
      ...LECK,
    });
  });

  it("ohne Anmeldung: Antwort von requireCrew unverändert, kein Dienst", async () => {
    m.anmeldung = () => ({ ok: false, antwort: crewFehler("UNAUTHORIZED") });
    for (const r of [await summeGET(req("")), await buchungenGET(req("/buchungen")), await kasseGET(req("/firmengeld"))]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "UNAUTHORIZED" });
    }
    m.anmeldung = () => ({ ok: false, antwort: crewFehler("LINK_UNGUELTIG") });
    expect((await buchungenGET(req("/buchungen"))).status).toBe(404);
    expect(m.summe).not.toHaveBeenCalled();
    expect(m.buchungen).not.toHaveBeenCalled();
    expect(m.kasse).not.toHaveBeenCalled();
  });

  it("fremde Mitarbeiter-ID oder fremder Workspace in der Adresse ändern nichts: es gilt nur der Link", async () => {
    await summeGET(req("?employeeId=e-ali&workspaceId=w2"));
    await buchungenGET(req("/buchungen?employeeId=e-ali&workspaceId=w2"));
    await kasseGET(req("/firmengeld?employee=e-ali"));
    expect(m.summe).toHaveBeenCalledWith(k);
    expect(m.buchungen).toHaveBeenCalledWith(k, { von: null, bis: null, ab: 0, limit: 50 });
    expect(m.kasse).toHaveBeenCalledWith(k, { von: null, bis: null, ab: 0, limit: 50 });
  });

  it("Zeitraum und Seite gehen an den Dienst; Ungültiges 400 UNGUELTIG", async () => {
    await buchungenGET(req("/buchungen?from=2026-12-01&to=2026-12-31&cursor=50&limit=20"));
    expect(m.buchungen).toHaveBeenLastCalledWith(k, { von: "2026-12-01", bis: "2026-12-31", ab: 50, limit: 20 });
    for (const q of ["?from=gestern", "?to=2026-02-30", "?limit=500", "?cursor=abc", "?from=2026-12-31&to=2026-12-01"]) {
      for (const r of [await buchungenGET(req(`/buchungen${q}`)), await kasseGET(req(`/firmengeld${q}`))]) {
        expect(r.status).toBe(400);
        expect((await r.json()).error).toBe("UNGUELTIG");
      }
    }
    expect(m.buchungen).toHaveBeenCalledTimes(1);
    expect(m.kasse).not.toHaveBeenCalled();
  });

  it("Antworten enthalten nur Schlüssel des Vertrags: keine Marge, Preise, Geldort-Namen, Aufträge mit Namen, fremden Personen", async () => {
    const antworten = [await summeGET(req("")), await buchungenGET(req("/buchungen")), await kasseGET(req("/firmengeld"))];
    for (const r of antworten) {
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      const body = await r.json();
      const keys = schluessel(body);
      for (const key of keys) expect(ERLAUBT, `Schlüssel ${key}`).toContain(key);
      const text = JSON.stringify(body);
      for (const v of ["FINOM", "Meier", "intern", "e-ali", "120000"]) expect(text).not.toContain(v);
    }
  });

  it("Formen der Antworten", async () => {
    expect(await (await summeGET(req(""))).json()).toEqual({
      summary: {
        started: true,
        balances: [{ company: "kottke", balanceCents: 3500, openCents: 3500 }],
        totalCents: 3500,
        openCents: 3500,
        cash: [{ company: "kottke", amountCents: 13000 }],
        cashTotalCents: 13000,
      },
    });
    const b = await (await buchungenGET(req("/buchungen"))).json();
    expect(b.next).toBe("50");
    expect(b.entries[0].payout).toEqual({ method: "paypal", via: "Ali", advanceCents: 0, covers: [{ kind: "wage", date: "2026-12-14", job, amountCents: 30000 }] });
    const c = await (await kasseGET(req("/firmengeld"))).json();
    expect(c.movements[0]).toEqual({ id: "z1", date: "2026-12-14", company: "kottke", kind: "collected", amountCents: 80000, job });
  });
});
