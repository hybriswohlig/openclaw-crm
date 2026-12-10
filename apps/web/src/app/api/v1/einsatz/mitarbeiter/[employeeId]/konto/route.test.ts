import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { MitarbeiterKonto } from "@/lib/mitarbeiter-konto";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  ladeKonto: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/mitarbeiter-konto", () => ({ ladeKonto: mocks.ladeKonto }));

import { GET } from "./route";

const CTX = { userId: "usr_1", workspaceId: "ws_1", workspaceRole: "admin" as const, authMethod: "cookie" as const };
const KONTO: MitarbeiterKonto = {
  salden: [{ firmaId: "kottke", firmaName: "Kottke", saldoCents: 3950 }],
  gesamtCents: 3950,
  zeilen: [
    {
      id: "l1",
      datum: "2026-12-01",
      quelle: "lohn",
      kind: "earning",
      betragCents: 12000,
      text: "Lohn",
      hinweis: null,
      dealId: "d1",
      dealName: "Umzug Meier",
      firmaId: "kottke",
      firmaName: "Kottke",
      zahlweg: null,
      geldortName: null,
      ueberName: null,
      offenCents: 0,
      storniert: false,
      gegenzeile: false,
    },
  ],
};

const anfrage = () => new NextRequest("http://localhost/api/v1/einsatz/mitarbeiter/e1/konto");
const p = (employeeId = "e1") => ({ params: Promise.resolve({ employeeId }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue(CTX);
  mocks.ladeKonto.mockResolvedValue(KONTO);
});

describe("GET /api/v1/einsatz/mitarbeiter/[employeeId]/konto", () => {
  it("liefert Salden und Zeilen aus dem eigenen Workspace", async () => {
    const res = await GET(anfrage(), p());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: KONTO });
    expect(mocks.ladeKonto).toHaveBeenCalledWith("ws_1", "e1");
  });

  it("Person aus einem anderen Workspace → 404", async () => {
    mocks.ladeKonto.mockResolvedValue(null);
    const res = await GET(anfrage(), p("fremd"));
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
    expect(mocks.ladeKonto).toHaveBeenCalledWith("ws_1", "fremd");
  });

  it("ohne Anmeldung → 401, nichts gelesen", async () => {
    mocks.getAuthContext.mockResolvedValue(null);
    const res = await GET(anfrage(), p());
    expect(res.status).toBe(401);
    expect(mocks.ladeKonto).not.toHaveBeenCalled();
  });

  it.each(["full", "read"] as const)("API-Schlüssel %s → 403 NUR_MENSCH, nichts gelesen", async (access) => {
    mocks.getAuthContext.mockResolvedValue({ ...CTX, authMethod: "api_key", apiKeyAccess: access });
    const res = await GET(anfrage(), p());
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("NUR_MENSCH");
    expect(mocks.ladeKonto).not.toHaveBeenCalled();
  });
});
