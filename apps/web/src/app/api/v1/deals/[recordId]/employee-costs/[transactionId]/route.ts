import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, notFound, badRequest, conflict, forbidden, isReadOnlyApiKey, success } from "@/lib/api-utils";
import { LedgerGesperrt, updateEmployeeLedgerEntry, deleteEmployeeLedgerEntry } from "@/services/financial";

const VALID_KINDS = ["earning", "reimbursement", "payment", "in_kind"] as const;
const VALID_METHODS = ["cash", "bank_transfer", "other"] as const;
type PaymentMethod = typeof VALID_METHODS[number];

/** Zeilen der Lohnabrechnung ändert nur Korrektur oder Storno im Auftrag → 409. */
function gesperrt(err: unknown) {
  if (err instanceof LedgerGesperrt) return conflict(err.message);
  throw err;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isValidAmount = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0;
const isValidDate = (v: unknown) =>
  typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string; transactionId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Buchung ändern.");

  const { transactionId } = await params;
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
    return badRequest(`kind must be one of: ${VALID_KINDS.join(", ")}`);
  }
  if (paymentMethod && paymentMethod !== null && !VALID_METHODS.includes(paymentMethod)) {
    return badRequest(`paymentMethod must be one of: ${VALID_METHODS.join(", ")}`);
  }

  let row;
  try {
    row = await updateEmployeeLedgerEntry(transactionId, ctx.workspaceId, {
      ...(date !== undefined && { date }),
      ...(kind !== undefined && { kind }),
      ...(amount !== undefined && { amount: String(amount) }),
      ...(description !== undefined && { description: description || null }),
      ...(notes !== undefined && { notes: notes || null }),
      ...(paymentMethod !== undefined && { paymentMethod: (paymentMethod || null) as PaymentMethod | null }),
      ...(isTaxDeductible !== undefined && { isTaxDeductible }),
      ...(payingOperatingCompanyId !== undefined && { payingOperatingCompanyId: payingOperatingCompanyId || null }),
      ...(operatingCompanyId !== undefined && { operatingCompanyId: operatingCompanyId || null }),
      ...(dueDate !== undefined && { dueDate: dueDate || null }),
      ...(receiptFile !== undefined && { receiptFile: receiptFile || null }),
    });
  } catch (err) {
    return gesperrt(err);
  }
  if (!row) return notFound("Ledger entry not found");
  return success(row);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string; transactionId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Buchung löschen.");

  const { transactionId } = await params;
  let row;
  try {
    row = await deleteEmployeeLedgerEntry(transactionId, ctx.workspaceId);
  } catch (err) {
    return gesperrt(err);
  }
  if (!row) return notFound("Ledger entry not found");
  return success({ deleted: true });
}
