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

import { PATCH } from "./[keyId]/route";
import { POST } from "./route";

const MENSCH = { userId: "u1", workspaceId: "ws1", workspaceRole: "admin" as const, permissions: {}, authMethod: "cookie" as const };
const params = { params: Promise.resolve({ keyId: "k1" }) };

function patch(body: unknown) {
  return new NextRequest("http://localhost/api/v1/api-keys/k1", {
    method: "PATCH",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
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
      expect((await res.json()).error.message).toBe("Den Haken „Lohn und Geld“ setzt nur ein Mensch in den Einstellungen.");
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
      expect((await res.json()).error.message).toBe("Bitte angeben, ob der Schlüssel „Lohn und Geld“ haben soll (geld: true oder false).");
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

describe("POST /api/v1/api-keys: kein neuer Schlüssel mit „geld“ über einen API-Schlüssel", () => {
  const post = (body: unknown) =>
    new NextRequest("http://localhost/api/v1/api-keys", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });

  it("API-Schlüssel mit Admin-Rolle: 403, nichts angelegt", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...MENSCH, authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: false });
    for (const scopes of [["*", "geld"], ["read", " GELD "]]) {
      const res = await POST(post({ name: "Hintertür", scopes }));
      expect(res.status).toBe(403);
      expect((await res.json()).error.message).toBe("Einen Schlüssel mit „Lohn und Geld“ legt nur ein Mensch in den Einstellungen an.");
    }
    expect(mocks.createApiKey).not.toHaveBeenCalled();
  });

  it("ohne „geld“ bleibt alles wie bisher; Menschen dürfen „geld“", async () => {
    mocks.createApiKey.mockResolvedValue({ id: "k9", key: "oc_sk_x", scopes: ["*"] });
    mocks.getAuthContext.mockResolvedValue({ ...MENSCH, authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: false });
    expect((await POST(post({ name: "Agent", scopes: ["*"] }))).status).toBe(201);
    mocks.getAuthContext.mockResolvedValue(MENSCH);
    expect((await POST(post({ name: "Claude", scopes: ["*", "geld"] }))).status).toBe(201);
    expect(mocks.createApiKey).toHaveBeenCalledTimes(2);
  });
});
