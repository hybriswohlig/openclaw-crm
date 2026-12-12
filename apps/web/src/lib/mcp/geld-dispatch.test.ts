import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CrmClient } from "./client";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

const m = vi.hoisted(() => ({ geldWerkzeug: vi.fn() }));
vi.mock("./geld-werkzeuge", async (orig) => ({ ...(await orig<typeof import("./geld-werkzeuge")>()), geldWerkzeug: m.geldWerkzeug }));

const { handleTool } = await import("./dispatch");

function client(readOnly: boolean, workspaceRole: "admin" | "member" = "member", geld = true) {
  const request = vi.fn(async () => ({ ok: true }));
  const crm = { request, context: { baseUrl: "https://crm.example.test", userId: "u1", workspaceId: "w1", workspaceRole, readOnly, geld, bearerToken: "oc_sk_x" } };
  return { crm: crm as unknown as CrmClient, request };
}

beforeEach(() => {
  m.geldWerkzeug.mockReset().mockResolvedValue({ vorschau: true });
});

describe("Geld-Werkzeuge im MCP-Dispatch", () => {
  it("ruft die Dienste direkt, nie die HTTP-Route, mit Workspace, Nutzer und Rolle der Anmeldung", async () => {
    const { crm, request } = client(false, "admin");
    const r = await handleTool(crm, "crm_auszahlung_buchen", { person: "Imad" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({ vorschau: true });
    expect(m.geldWerkzeug).toHaveBeenCalledWith({ workspaceId: "w1", userId: "u1", workspaceRole: "admin" }, "crm_auszahlung_buchen", { person: "Imad" });
    expect(request).not.toHaveBeenCalled();
  });

  it("Nur-Lese-Schlüssel mit Scope: lesen ja, buchen nein (auch keine Vorschau), deutsch", async () => {
    const { crm } = client(true);
    expect((await handleTool(crm, "crm_geld_uebersicht", {})).isError).toBeUndefined();
    const r = await handleTool(crm, "crm_umbuchung_buchen", { dryRun: true });
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toMatchObject({ code: "NUR_LESEN" });
    expect(m.geldWerkzeug).toHaveBeenCalledTimes(1);
  });

  it("ohne Scope „geld“: weder lesen noch buchen, auch nicht mit vollem Schlüssel", async () => {
    const { crm } = client(false, "admin", false);
    for (const name of ["crm_geld_uebersicht", "crm_auszahlung_buchen"]) {
      const r = await handleTool(crm, name, {});
      expect(r.isError).toBe(true);
      expect(JSON.parse((r.content[0] as { text: string }).text)).toMatchObject({ code: "KEIN_GELD_ZUGRIFF" });
    }
    expect(m.geldWerkzeug).not.toHaveBeenCalled();
  });

  it("Fehler des Werkzeugs kommen als fertige Antwort mit isError", async () => {
    m.geldWerkzeug.mockRejectedValue(new ToolAntwortFehler({ error: true, code: "MEHRDEUTIG", message: "„Mehmet“ passt zu mehreren Einträgen (Person).", treffer: [] }));
    const r = await handleTool(client(false).crm, "crm_mitarbeiter_konto", { person: "Mehmet" });
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content[0] as { text: string }).text)).toMatchObject({ code: "MEHRDEUTIG" });
  });
});
