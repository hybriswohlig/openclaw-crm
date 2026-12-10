import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, badRequest, conflict, notFound, success } from "@/lib/api-utils";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { AlteLohnerfassungGesperrt, listDealEmployeeLedger, createEmployeeLedgerEntry } from "@/services/financial";

const VALID_KINDS = ["earning", "reimbursement", "payment", "in_kind"] as const;
const VALID_METHODS = ["cash", "bank_transfer", "other"] as const;
type PaymentMethod = typeof VALID_METHODS[number];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isValidAmount = (v: unknown) => Number.isFinite(Number(v)) && Number(v) > 0;
const isValidDate = (v: unknown) =>
  typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(v));

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { recordId } = await params;
  // Nur Aufträge dieses Workspace (wie die Lohnroute).
  if (!(await dealImWorkspace(ctx.workspaceId, recordId))) return notFound("Auftrag nicht gefunden.");
  const data = await listDealEmployeeLedger(recordId);
  return success(data);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { recordId } = await params;
  const body = await req.json();
  const {
    employeeId,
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

  if (!employeeId) return badRequest("employeeId is required");
  if (!date || !amount) return badRequest("date and amount are required");
  if (!isValidDate(date)) return badRequest("Ungültiges Datum (JJJJ-MM-TT erwartet)");
  if (!isValidAmount(amount)) return badRequest("Betrag muss größer 0 sein");
  if (!kind || !VALID_KINDS.includes(kind)) {
    return badRequest(`kind must be one of: ${VALID_KINDS.join(", ")}`);
  }
  if (paymentMethod && !VALID_METHODS.includes(paymentMethod)) {
    return badRequest(`paymentMethod must be one of: ${VALID_METHODS.join(", ")}`);
  }

  let row;
  try {
    row = await createEmployeeLedgerEntry(ctx.workspaceId, {
      employeeId,
      dealRecordId: recordId,
      date,
      kind,
      amount: String(amount),
      description,
      notes,
      paymentMethod: (paymentMethod as PaymentMethod | undefined) ?? null,
      isTaxDeductible: typeof isTaxDeductible === "boolean" ? isTaxDeductible : undefined,
      payingOperatingCompanyId: payingOperatingCompanyId ?? null,
      operatingCompanyId: operatingCompanyId ?? null,
      dueDate: dueDate ?? null,
      receiptFile: receiptFile ?? null,
    });
  } catch (err) {
    // Nach dem Start der neuen Lohnlogik: Lohn und Auszahlung nur noch über Auftrag › Kosten und Geld.
    if (err instanceof AlteLohnerfassungGesperrt) return conflict(err.message);
    throw err;
  }
  return success(row, 201);
}
