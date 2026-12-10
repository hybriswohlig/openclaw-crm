import { NextRequest } from "next/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { activityEvents, records, statuses } from "@/db/schema";
import { getAuthContext, notFound, success, unauthorized } from "@/lib/api-utils";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { verlaufAus } from "@/lib/updates";
import { getNotesForRecord } from "@/services/notes";

type Params = { params: Promise<{ recordId: string }> };

/**
 * GET → `VerlaufEintrag[]`: das Protokoll eines Deals für das Updates-Panel,
 * neueste zuerst. Liest nur; stille und technische Ereignisse fallen weg,
 * Notizen stehen als Zeile ohne Inhalt drin (der Inhalt steht unter „Updates“).
 */
export async function GET(req: NextRequest, { params }: Params) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const { recordId } = await params;
  if (!(await dealImWorkspace(ctx.workspaceId, recordId))) return notFound("Deal nicht gefunden.");

  const [ereignisse, notizen, [deal]] = await Promise.all([
    db
      .select({ id: activityEvents.id, eventType: activityEvents.eventType, payload: activityEvents.payload, createdAt: activityEvents.createdAt })
      .from(activityEvents)
      .where(and(eq(activityEvents.workspaceId, ctx.workspaceId), eq(activityEvents.recordId, recordId)))
      .orderBy(desc(activityEvents.createdAt))
      .limit(300),
    getNotesForRecord(recordId),
    db.select({ createdAt: records.createdAt }).from(records).where(eq(records.id, recordId)).limit(1),
  ]);

  // Stufenwechsel tragen nur die Kennung der Stufe; der Titel kommt aus `statuses`.
  const stufenIds = [
    ...new Set(
      ereignisse.flatMap((e) => {
        const id = (e.payload as Record<string, unknown> | null)?.toStatusId;
        return e.eventType === "deal.stage_changed" && typeof id === "string" ? [id] : [];
      })
    ),
  ];
  const titel = new Map<string, string>();
  if (stufenIds.length > 0) {
    const zeilen = await db.select({ id: statuses.id, title: statuses.title }).from(statuses).where(inArray(statuses.id, stufenIds));
    for (const z of zeilen) titel.set(z.id, z.title);
  }

  return success(
    verlaufAus(
      ereignisse.map((e) => {
        const p = (e.payload ?? {}) as Record<string, unknown>;
        const nach = typeof p.toStatusId === "string" ? titel.get(p.toStatusId) : undefined;
        return nach ? { ...e, payload: { ...p, toLabel: nach } } : e;
      }),
      notizen.map((n) => ({ id: n.id, source: n.source, authorName: n.authorName, createdAt: n.createdAt.toISOString() })),
      deal?.createdAt ? deal.createdAt.toISOString() : null
    )
  );
}
