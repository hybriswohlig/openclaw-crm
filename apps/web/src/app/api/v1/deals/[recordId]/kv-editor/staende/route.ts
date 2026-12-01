import { NextRequest } from "next/server";
import { success } from "@/lib/api-utils";
import { kvRoute, standAnlegenSchema, type KvParams } from "@/lib/kv-editor-route";
import { KvEditorFehlerKlasse } from "@/services/kv-editor-fehler";
import { standAnlegen } from "@/services/kv-editor";

export const dynamic = "force-dynamic";

/** POST `{ vorgaengerId, setzen, zuruecksetzen, kiNachrichtId? }` → 201 `KvStandKopf` (neuer Entwurf, Spec 7.2). */
export async function POST(req: NextRequest, { params }: KvParams) {
  return kvRoute(req, params, async (ctx, deal, wer) => {
    const roh: unknown = await req.json().catch(() => undefined);
    const geprueft = standAnlegenSchema.safeParse(roh);
    if (!geprueft.success) throw new KvEditorFehlerKlasse("UNGUELTIG", "Eingabe ungültig.");
    const extra = roh && typeof roh === "object" ? (roh as { allowMissingAddress?: unknown; reason?: unknown }) : {};
    const grund = extra.allowMissingAddress === true && typeof extra.reason === "string" ? extra.reason.trim() : "";
    return success(
      await standAnlegen(
        ctx.workspaceId,
        deal,
        geprueft.data,
        wer.userId,
        ...(grund.length >= 3 ? [{ adresseRisiko: { grund, userId: wer.userId } }] : [])
      ),
      201
    );
  });
}
