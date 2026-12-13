import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Haken „Lohn und Geld“ an einem bestehenden Schlüssel (Sperre W2): nur
 * Menschen per Cookie-Sitzung, nur Admin, kein API-Schlüssel, auch nicht für
 * sich selbst. Ein API-Schlüssel legt auch keinen neuen Schlüssel mit „geld“ an.
 */
const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  setzeApiKeyGeld: vi.fn(),
  revokeApiKey: vi.fn(),
  createApiKey: vi.fn(),
  listApiKeys: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/api-keys", () => ({
  setzeApiKeyGeld: mocks.setzeApiKeyGeld,
  revokeApiKey: mocks.revokeApiKey,
  createApiKey: mocks.createApiKey,
  listApiKeys: mocks.listApiKeys,
}));

import { DELETE, PATCH } from "./[keyId]/route";
import { GET, POST } from "./route";

const MENSCH = { userId: "u1", workspaceId: "ws1", workspaceRole: "admin" as const, permissions: {}, authMethod: "cookie" as const };
const params = { params: Promise.resolve({ keyId: "k1" }) };

function patch(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/v1/api-keys/k1", {
    method: "PATCH",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue(MENSCH);
  mocks.setzeApiKeyGeld.mockResolvedValue({ id: "k1", name: "Claude", scopes: ["*", "geld"] });
});

describe("PATCH /api/v1/api-keys/[keyId] { geld }", () => {
  it("Admin per Cookie setzt und entfernt den Haken im eigenen Workspace", async () => {
    const an = await PATCH(patch({ geld: true }), params);
    expect(an.status).toBe(200);
    expect((await an.json()).data).toEqual({ id: "k1", name: "Claude", scopes: ["*", "geld"] });
    expect(mocks.setzeApiKeyGeld).toHaveBeenCalledWith("k1", "ws1", true);

    mocks.setzeApiKeyGeld.mockResolvedValue({ id: "k1", name: "Claude", scopes: ["*"] });
    expect((await PATCH(patch({ geld: false }), params)).status).toBe(200);
    expect(mocks.setzeApiKeyGeld).toHaveBeenLastCalledWith("k1", "ws1", false);
  });

  it("kein API-Schlüssel, auch kein voller mit Scope und Admin-Rolle", async () => {
    for (const ctx of [
      { ...MENSCH, authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true, apiKeyId: "k1" },
      { ...MENSCH, authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: false, apiKeyId: "k2" },
    ]) {
      mocks.getAuthContext.mockResolvedValue(ctx);
      const res = await PATCH(patch({ geld: true }), params);
      expect(res.status).toBe(403);
      expect((await res.json()).error.message).toBe("API-Schlüssel verwaltet nur ein Mensch in den Einstellungen.");
    }
    expect(mocks.setzeApiKeyGeld).not.toHaveBeenCalled();
  });

  it("nur Admin", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...MENSCH, workspaceRole: "member" });
    const res = await PATCH(patch({ geld: true }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toBe("Das darf nur ein Admin.");
    expect(mocks.setzeApiKeyGeld).not.toHaveBeenCalled();
  });

  it("nicht angemeldet: 401", async () => {
    mocks.getAuthContext.mockResolvedValue(null);
    expect((await PATCH(patch({ geld: true }), params)).status).toBe(401);
  });

  it("geld muss true oder false sein, sonst 400 ohne Änderung", async () => {
    for (const body of [{}, { geld: "ja" }, { geld: 1 }, "kein json", { scopes: ["*", "geld"] }]) {
      const res = await PATCH(patch(body), params);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.message).toBe("Bitte angeben, ob der Schlüssel „Lohn und Geld“ haben soll.");
    }
    expect(mocks.setzeApiKeyGeld).not.toHaveBeenCalled();
  });

  it("fremder, widerrufener oder unbekannter Schlüssel: 404", async () => {
    mocks.setzeApiKeyGeld.mockResolvedValue(null);
    const res = await PATCH(patch({ geld: true }), params);
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe("Diesen Schlüssel gibt es nicht oder er ist widerrufen.");
  });
});

describe("Fixwelle C1 und C2: Schlüssel verwaltet nur ein Mensch per Cookie, nie über MCP", () => {
  const TEXT = "API-Schlüssel verwaltet nur ein Mensch in den Einstellungen.";
  const SCHLUESSEL = { ...MENSCH, authMethod: "api_key" as const, apiKeyAccess: "full" as const, apiKeyGeld: true };
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new NextRequest("http://localhost/api/v1/api-keys", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
  const del = (headers: Record<string, string> = {}) =>
    new NextRequest("http://localhost/api/v1/api-keys/k1", { method: "DELETE", headers });

  it("API-Schlüssel mit Admin-Rolle und „Lohn und Geld“: anlegen, widerrufen und Haken 403", async () => {
    mocks.getAuthContext.mockResolvedValue(SCHLUESSEL);
    for (const scopes of [["*"], ["*", "geld"], ["read", " GELD "]]) {
      const res = await POST(post({ name: "Hintertür", scopes }));
      expect(res.status).toBe(403);
      expect((await res.json()).error.message).toBe(TEXT);
    }
    const d = await DELETE(del(), params);
    expect(d.status).toBe(403);
    expect((await d.json()).error.message).toBe(TEXT);
    expect((await PATCH(patch({ geld: false }), params)).status).toBe(403);
    expect(mocks.createApiKey).not.toHaveBeenCalled();
    expect(mocks.revokeApiKey).not.toHaveBeenCalled();
    expect(mocks.setzeApiKeyGeld).not.toHaveBeenCalled();
  });

  it("Cookie über ein MCP-Werkzeug (Kopf x-crm-mcp-tool): anlegen, widerrufen und Haken 403", async () => {
    mocks.getAuthContext.mockResolvedValue(MENSCH);
    const kopf = { "x-crm-mcp-tool": "crm_api" };
    expect((await POST(post({ name: "x", scopes: ["*", "geld"] }, kopf))).status).toBe(403);
    expect((await DELETE(del(kopf), params)).status).toBe(403);
    expect((await PATCH(patch({ geld: true }, kopf), params)).status).toBe(403);
    expect(mocks.createApiKey).not.toHaveBeenCalled();
    expect(mocks.revokeApiKey).not.toHaveBeenCalled();
    expect(mocks.setzeApiKeyGeld).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp im Kontext, istMensch): anlegen, widerrufen und Haken 403 mit demselben Text", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...MENSCH, ueberMcp: true });
    const p = await POST(post({ name: "x", scopes: ["*"] }));
    expect(p.status).toBe(403);
    expect((await p.json()).error.message).toBe(TEXT);
    expect((await DELETE(del(), params)).status).toBe(403);
    expect((await PATCH(patch({ geld: true }), params)).status).toBe(403);
    expect(mocks.createApiKey).not.toHaveBeenCalled();
    expect(mocks.revokeApiKey).not.toHaveBeenCalled();
    expect(mocks.setzeApiKeyGeld).not.toHaveBeenCalled();
  });

  it("Mensch per Cookie: anlegen (auch mit „geld“) und widerrufen wie bisher; Liste bleibt für Admins", async () => {
    mocks.getAuthContext.mockResolvedValue(MENSCH);
    mocks.createApiKey.mockResolvedValue({ id: "k9", key: "oc_sk_x", scopes: ["*", "geld"] });
    mocks.revokeApiKey.mockResolvedValue(true);
    mocks.listApiKeys.mockResolvedValue([]);
    expect((await POST(post({ name: "Claude", scopes: ["*", "geld"] }))).status).toBe(201);
    expect((await DELETE(del(), params)).status).toBe(200);
    mocks.getAuthContext.mockResolvedValue(SCHLUESSEL);
    expect((await GET(new NextRequest("http://localhost/api/v1/api-keys"))).status).toBe(200);
  });
});
