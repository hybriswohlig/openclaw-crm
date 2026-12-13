import { istMensch } from "@/lib/ist-mensch";
import { NextRequest } from "next/server";
import { badRequest, forbidden, getAuthContext, notFound, requireAdmin, success, unauthorized } from "@/lib/api-utils";
import { ZEITRAUM_STANDARD, zeitraumPruefen } from "@/lib/umsatz-quellen";
import { operatingCompanyInWorkspace } from "@/services/customer-portal-config";
import { ladeUmsatzQuellen } from "@/services/umsatz-quellen";

export const dynamic = "force-dynamic";

/**
 * GET `?zeitraum=30t|90t|12m|jahr&firma=<ocId>` → `{ data: UmsatzQuellenAntwort }`.
 * Ohne `zeitraum` 90 Tage. Nur Admins in der Sitzung (wie `/api/v1/uebersicht`).
 */
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (!istMensch(ctx)) return forbidden("Nur in der angemeldeten Sitzung.");
  const denied = requireAdmin(ctx);
  if (denied) return denied;
  const rohZeitraum = req.nextUrl.searchParams.get("zeitraum");
  const zeitraum = rohZeitraum ? zeitraumPruefen(rohZeitraum) : ZEITRAUM_STANDARD;
  if (!zeitraum) return badRequest("Unbekannter Zeitraum.");
  const firma = req.nextUrl.searchParams.get("firma") || null;
  if (firma && !(await operatingCompanyInWorkspace(ctx.workspaceId, firma))) {
    return notFound("Firma nicht gefunden.");
  }
  return success(await ladeUmsatzQuellen(ctx.workspaceId, zeitraum, firma));
}
