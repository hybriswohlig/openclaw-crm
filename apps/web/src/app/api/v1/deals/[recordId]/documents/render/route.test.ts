import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  storeCommercialDocument: vi.fn(),
  dealBlocksInRepoCrmRenderer: vi.fn(async () => false),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/lib/kottke-crm-renderer-deal", () => ({
  dealBlocksInRepoCrmRenderer: mocks.dealBlocksInRepoCrmRenderer,
}));

vi.mock("@/services/commercial-documents", () => ({
  storeCommercialDocument: mocks.storeCommercialDocument,
  CommercialDocumentError: class CommercialDocumentError extends Error {
    status: number;
    code: string;
    constructor(message: string, status: number, code = "BAD_REQUEST") {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));

import { KOTTKE_CRM_RENDERER_MESSAGE } from "@/lib/kottke-crm-renderer";
import { POST } from "./route";

const DEAL_ID = "6e9256ac-a253-4b4e-b49d-0a7845e9f940";

function call(body: Record<string, unknown>) {
  return POST(
    new NextRequest(`https://crm.test/api/v1/deals/${DEAL_ID}/documents/render`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer oc_sk_test" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ recordId: DEAL_ID }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dealBlocksInRepoCrmRenderer.mockResolvedValue(false);
  mocks.getAuthContext.mockResolvedValue({
    userId: "usr_1",
    workspaceId: "ws_kottke_prod",
    workspaceRole: "admin",
    permissions: {},
    authMethod: "cookie",
  });
  mocks.storeCommercialDocument.mockResolvedValue({
    templateVersion: "kv-ab-re/2",
    fileName: "KV-kottke-2026-10-16-abcd1234.pdf",
    document: { id: "doc_1", documentType: "quotation" },
  });
});

describe("POST documents/render", () => {
  it("does not render when renderer is omitted", async () => {
    const res = await call({ documentType: "KV", copy: { intro: "Hallo" } });
    expect(res.status).toBe(409);
    expect(mocks.storeCommercialDocument).not.toHaveBeenCalled();
  });

  it("stores with the CRM renderer and does not notify unless asked", async () => {
    const res = await call({
      renderer: "crm",
      documentType: "AB",
      document_copy: { closing: "Viele Grüße" },
      notes: "INTERN-NOTIZ-GEHEIM-4711",
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.renderer).toBe("crm");
    expect(body.data.templateVersion).toBe("kv-ab-re/2");
    expect(mocks.storeCommercialDocument).toHaveBeenCalledWith({
      workspaceId: "ws_kottke_prod",
      dealRecordId: DEAL_ID,
      kind: "AB",
      copy: { closing: "Viele Grüße" },
      notifyCustomer: false,
      updatedBy: "usr_1",
      rechnung: null,
      durchAgent: expect.any(Boolean),
    });
  });

  it("reicht den Rechnungsschritt durch und antwortet bei Geld-Fehlern mit Code (Plan 9)", async () => {
    const res = await call({ renderer: "crm", documentType: "RE", rechnung: { bruttoCent: 90000, abweichungGrund: "Mehr Möbel" } });
    expect(res.status).toBe(200);
    expect(mocks.storeCommercialDocument).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "RE", rechnung: { bruttoCent: 90000, abweichungGrund: "Mehr Möbel" } })
    );
    const { GeldFehler } = await import("@/lib/geld");
    mocks.storeCommercialDocument.mockRejectedValueOnce(new GeldFehler("NUR_MENSCH"));
    const abgelehnt = await call({ renderer: "crm", documentType: "RE" });
    expect(abgelehnt.status).toBe(403);
    expect((await abgelehnt.json()).error.code).toBe("NUR_MENSCH");
    const falsch = await call({ renderer: "crm", documentType: "RE", rechnung: { bruttoCent: 1.5 } });
    expect(falsch.status).toBe(400);
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: Rechnung läuft als Agent (durchAgent)", async () => {
    mocks.getAuthContext.mockResolvedValue({ userId: "usr_1", workspaceId: "ws_kottke_prod", workspaceRole: "admin", permissions: {}, authMethod: "cookie", ueberMcp: true });
    expect((await call({ renderer: "crm", documentType: "RE" })).status).toBe(200);
    expect(mocks.storeCommercialDocument).toHaveBeenCalledWith(expect.objectContaining({ durchAgent: true }));
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch: Rechnung als Mensch", async () => {
    mocks.getAuthContext.mockResolvedValue({ userId: "usr_1", workspaceId: "ws_kottke_prod", workspaceRole: "admin", permissions: {}, authMethod: "cookie" });
    expect((await call({ renderer: "crm", documentType: "RE" })).status).toBe(200);
    expect(mocks.storeCommercialDocument).toHaveBeenCalledWith(expect.objectContaining({ durchAgent: false }));
  });

  it("rejects every document type when the deal is Kottke", async () => {
    mocks.dealBlocksInRepoCrmRenderer.mockResolvedValue(true);
    for (const documentType of ["KV", "AB", "RE", "nota"]) {
      const res = await call({ renderer: "crm", documentType });
      const body = await res.json();
      expect(res.status).toBe(400);
      expect(body.error.message).toBe(KOTTKE_CRM_RENDERER_MESSAGE);
    }
    expect(mocks.storeCommercialDocument).not.toHaveBeenCalled();
  });

  it("passes an explicit invoice due date through to the store", async () => {
    const res = await call({
      renderer: "crm",
      documentType: "RE",
      dueDate: "2026-12-01",
    });
    expect(res.status).toBe(200);
    expect(mocks.storeCommercialDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "RE",
        dueDate: "2026-12-01",
        updatedBy: "usr_1",
      })
    );
  });
});
