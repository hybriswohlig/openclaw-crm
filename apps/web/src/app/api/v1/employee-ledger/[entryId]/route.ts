import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, notFound, badRequest, conflict, forbidden, isReadOnlyApiKey, success } from "@/lib/api-utils";
import { LedgerGesperrt, updateEmployeeLedgerEntry, deleteEmployeeLedgerEntry } from "@/services/financial";

const VALID_KINDS = ["earning", "reimbursement", "payment", "in_kind"] as const;
const VALID_METHODS = ["cash", "bank_transfer", "other"] as const;
type PaymentMethod = typeof VALID_METHODS[number];

/** Zeilen der Lohnabrechnung (und Altzeilen im Altsaldo) ändert nur Korrektur oder Storno im Auftrag → 409. */
function gesperrt(err: unknown) {
  if (err instanceof LedgerGesperrt) return conflict(err.message);
  throw err;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isValidAmount = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0;
const isValidDate = (v: unknown) =>
  typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ entryId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Buchung ändern.");

  const { entryId } = await params;
  const body = await req.json();
  const {
    date,
    kind,
    amount,
    description,
    notes,
    paymentMethod,
    isTaxDeductible,
    payingOperatingCompanyId,
    operatingCompanyId,
    dealRecordId,
    dueDate,
    receiptFile,
  } = body;

  if (date !== undefined && !isValidDate(date)) {
    return badRequest("Ungültiges Datum (JJJJ-MM-TT erwartet)");
  }
  if (amount !== undefined && !isValidAmount(amount)) {
    return badRequest("Betrag muss größer 0 sein");
  }
  if (kind && !VALID_KINDS.includes(kind)) {
    return badRequest("Diese Art gibt es nicht.");
  }
  if (paymentMethod && paymentMethod !== null && !VALID_METHODS.includes(paymentMethod)) {
    return badRequest("Diese Zahlungsart gibt es nicht.");
  }

  let row;
  try {
    row = await updateEmployeeLedgerEntry(entryId, ctx.workspaceId, {
      ...(date !== undefined && { date }),
      ...(kind !== undefined && { kind }),
      ...(amount !== undefined && { amount: String(amount) }),
      ...(description !== undefined && { description: description || null }),
      ...(notes !== undefined && { notes: notes || null }),
      ...(paymentMethod !== undefined && { paymentMethod: (paymentMethod || null) as PaymentMethod | null }),
      ...(isTaxDeductible !== undefined && { isTaxDeductible }),
      ...(payingOperatingCompanyId !== undefined && { payingOperatingCompanyId: payingOperatingCompanyId || null }),
      ...(operatingCompanyId !== undefined && { operatingCompanyId: operatingCompanyId || null }),
      ...(dealRecordId !== undefined && { dealRecordId: dealRecordId || null }),
      ...(dueDate !== undefined && { dueDate: dueDate || null }),
      ...(receiptFile !== undefined && { receiptFile: receiptFile || null }),
    });
  } catch (err) {
    return gesperrt(err);
  }
  if (!row) return notFound("Buchung nicht gefunden.");
  return success(row);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ entryId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Buchung löschen.");

  const { entryId } = await params;
  let row;
  try {
    row = await deleteEmployeeLedgerEntry(entryId, ctx.workspaceId);
  } catch (err) {
    return gesperrt(err);
  }
  if (!row) return notFound("Buchung nicht gefunden.");
  return success({ deleted: true });
}
