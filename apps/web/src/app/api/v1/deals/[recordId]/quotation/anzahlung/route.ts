/**
 * Partial-update endpoint for the Anzahlung block of a deal's quotation.
 *
 *   PATCH /api/v1/deals/[recordId]/quotation/anzahlung
 *   body: {
 *     depositRequiredCents: number | null,
 *     paymentMethodPreference: "bank_transfer" | "paypal" | "cash" | "card" | null,
 *     restzahlung?: Restzahlung | null   // in document_details, null = Standard
 *   }
 *
 * Exists because the main quotation PUT endpoint expects the full
 * isVariable + fixedPrice + lineItems set, which the AB-generation dialog
 * doesn't have at hand. We can't do a partial PUT without dropping work,
 * so this route writes just the two Anzahlung-relevant columns through a
 * lightweight UPDATE that also creates a thin quotation row on first save.
 */
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import {
  getAuthContext,
  unauthorized,
  success,
  badRequest,
} from "@/lib/api-utils";
import { dealImWorkspace, dealNichtGefunden } from "@/lib/kalkulation-versionen-antwort";
import { db } from "@/db";
import { quotations } from "@/db/schema/quotations";
import { angebotSperren } from "@/services/quotations";
import { annahmeSperrAntwort, pruefeNichtAngenommen } from "@/services/kva-annahme";
import { restzahlungPruefen, RestzahlungFehler, type Restzahlung } from "@/lib/restzahlung";

export const dynamic = "force-dynamic";

const VALID_METHODS = new Set([
  "bank_transfer",
  "paypal",
  "cash",
  "card",
]);

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const { recordId } = await params;
  if (!(await dealImWorkspace(ctx.workspaceId, recordId))) return dealNichtGefunden();

  let body: {
    depositRequiredCents?: number | null;
    paymentMethodPreference?: string | null;
    restzahlung?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return badRequest("Invalid JSON body");
  }

  // Validate. Both fields are optional but at least one should be present.
  const deposit =
    body.depositRequiredCents === null
      ? null
      : body.depositRequiredCents === undefined
        ? undefined
        : Number(body.depositRequiredCents);
  if (deposit !== undefined && deposit !== null) {
    if (!Number.isFinite(deposit) || deposit < 0) {
      return badRequest("depositRequiredCents must be a non-negative number or null");
    }
  }

  const method =
    body.paymentMethodPreference === null
      ? null
      : body.paymentMethodPreference === undefined
        ? undefined
        : String(body.paymentMethodPreference);
  if (method !== undefined && method !== null && !VALID_METHODS.has(method)) {
    return badRequest(
      `paymentMethodPreference must be one of bank_transfer | paypal | cash | card`
    );
  }

  // Restzahlung (KV/AB): nur wenn der Schlüssel mitkommt; null setzt auf Standard zurück.
  let restzahlung: Restzahlung | null | undefined;
  if (body.restzahlung !== undefined) {
    try {
      restzahlung = restzahlungPruefen(body.restzahlung);
    } catch (err) {
      if (err instanceof RestzahlungFehler) return badRequest(err.message);
      throw err;
    }
  }

  // Sperre zuerst, dann Annahme, dann Schreiben (K5). Nach der Annahme 409.
  try {
    await db.transaction(async (tx) => {
      await angebotSperren(tx, recordId);
      // Über tx: unter der Sperre keine zweite Verbindung aus dem Pool.
      await pruefeNichtAngenommen(recordId, tx);

      const [existing] = await tx
        .select({ id: quotations.id, documentDetails: quotations.documentDetails })
        .from(quotations)
        .where(eq(quotations.dealRecordId, recordId))
        .limit(1);

      if (existing) {
        const patch: Partial<typeof quotations.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (deposit !== undefined) {
          patch.depositRequiredCents = deposit === null ? null : Math.round(deposit);
        }
        if (method !== undefined) {
          patch.paymentMethodPreference = method;
        }
        if (restzahlung !== undefined) {
          patch.documentDetails = { ...(existing.documentDetails ?? {}), restzahlung };
        }
        await tx
          .update(quotations)
          .set(patch)
          .where(eq(quotations.id, existing.id));
      } else {
        // Noch keine Quotation: dünne Zeile nur mit der Anzahlung.
        await tx.insert(quotations).values({
          dealRecordId: recordId,
          isVariable: false,
          depositRequiredCents:
            deposit === undefined || deposit === null
              ? null
              : Math.round(deposit),
          paymentMethodPreference: method === undefined ? null : method,
          ...(restzahlung ? { documentDetails: { restzahlung } } : {}),
          showStandardInclusions: true,
        });
      }
    });
  } catch (err) {
    const gesperrt = annahmeSperrAntwort(err);
    if (gesperrt) return gesperrt;
    throw err;
  }

  return success({
    depositRequiredCents:
      deposit === undefined ? null : deposit === null ? null : Math.round(deposit),
    paymentMethodPreference: method === undefined ? null : method,
    ...(restzahlung !== undefined ? { restzahlung } : {}),
  });
}
