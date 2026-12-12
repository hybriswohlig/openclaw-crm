import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ ctx: null as null | Record<string, unknown>, laden: vi.fn() }));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/firmenverrechnung", () => ({ ladeFirmenverrechnung: m.laden }));

const { GET } = await import("./route");
const aufruf = (q: string) => GET(new NextRequest(`http://x/api/v1/geld/verrechnung${q}`));

describe("GET /api/v1/geld/verrechnung", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.laden.mockReset().mockResolvedValue({ stand: [], posten: [] });
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await aufruf("")).status).toBe(401);
  });

  it("ohne Zeitraum: alles ab dem Start", async () => {
    const r = await aufruf("");
    expect(r.status).toBe(200);
    expect(m.laden).toHaveBeenCalledWith("w1", { von: null, bis: null });
  });

  it("reicht den Zeitraum weiter", async () => {
    await aufruf("?von=2026-12-01&bis=2026-12-31");
    expect(m.laden).toHaveBeenCalledWith("w1", { von: "2026-12-01", bis: "2026-12-31" });
  });

  it.each(["?von=12.12.2026", "?bis=2026-13-01", "?von=2026-12-31&bis=2026-12-01"])("ungültiger Zeitraum %s: 400 deutsch", async (q) => {
    const r = await aufruf(q);
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toMatch(/Zeitraum|Datum/);
    expect(m.laden).not.toHaveBeenCalled();
  });
});
