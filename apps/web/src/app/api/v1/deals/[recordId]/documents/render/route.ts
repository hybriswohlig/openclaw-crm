import { NextRequest, NextResponse } from "next/server";
import { badRequest, getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { parseRenderBody } from "@/lib/commercial-document-request";
import { KOTTKE_CRM_RENDERER_MESSAGE } from "@/lib/kottke-crm-renderer";
import { dealBlocksInRepoCrmRenderer } from "@/lib/kottke-crm-renderer-deal";
import {
  CommercialDocumentError,
  storeCommercialDocument,
} from "@/services/commercial-documents";
import { GeldFehler } from "@/lib/geld";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * CRM-side KV/AB/RE render. Refuses unless renderer is "crm", so the VPS
 * job (POST /api/tools/run) stays the default.
 * notifyCustomer defaults to false: storing from this path sends nothing.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const { recordId } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: "BAD_REQUEST", message: "Invalid JSON body" } },
      { status: 400 }
    );
  }

  if (await dealBlocksInRepoCrmRenderer(ctx.workspaceId, recordId)) {
    return badRequest(KOTTKE_CRM_RENDERER_MESSAGE);
  }

  const parsed = parseRenderBody(body);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: { code: parsed.code, message: parsed.error } },
      { status: parsed.status }
    );
  }

  try {
    const stored = await storeCommercialDocument({
      workspaceId: ctx.workspaceId,
      dealRecordId: recordId,
      kind: parsed.value.kind,
      copy: parsed.value.copy,
      notifyCustomer: parsed.value.notifyCustomer,
      updatedBy: ctx.userId,
      ...(parsed.value.dueDate ? { dueDate: parsed.value.dueDate } : {}),
      rechnung: parsed.value.rechnung ?? null,
      durchAgent: ctx.authMethod === "api_key",
      ...(body && typeof body === "object" && (body as { allowMissingAddress?: unknown }).allowMissingAddress === true
        ? {
            allowMissingAddress: true as const,
            adresseRisikoGrund:
              typeof (body as { reason?: unknown }).reason === "string" ? (body as { reason: string }).reason : null,
          }
        : {}),
    });
    return success({
      renderer: "crm",
      templateVersion: stored.templateVersion,
      fileName: stored.fileName,
      document: stored.document,
      ...(stored.rechnungFaelligAm ? { rechnungFaelligAm: stored.rechnungFaelligAm } : {}),
      ...(stored.dueDateWarning ? { dueDateWarning: stored.dueDateWarning } : {}),
      ...(stored.rechnung ? { rechnung: { id: stored.rechnung.id, nummer: stored.rechnung.nummer, bruttoCent: stored.rechnung.bruttoCent, faelligAm: stored.rechnung.faelligAm } } : {}),
    });
  } catch (err) {
    if (err instanceof GeldFehler) {
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: err.status });
    }
    if (err instanceof CommercialDocumentError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status }
      );
    }
    console.error("[documents/render]", err);
    return NextResponse.json(
      { error: { code: "RENDER_FAILED", message: "Dokument konnte nicht erzeugt werden." } },
      { status: 500 }
    );
  }
}
