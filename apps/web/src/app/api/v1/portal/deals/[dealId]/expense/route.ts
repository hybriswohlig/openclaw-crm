import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { dealEmployees } from "@/db/schema";
import { AuslageFehler, auslageAusPortal } from "@/services/auslage";
import { getEmployeePortalContextFromHeaders } from "@/lib/employee-portal-auth";
import { unauthorized, badRequest, success } from "@/lib/api-utils";
import { berlinDateString } from "@/lib/berlin-date";
import { parsePortalAmountEur } from "@/lib/portal-amount";

const VALID_CATEGORIES = ["fuel", "truck_rental", "equipment", "subcontractor", "toll", "other"] as const;
type Category = (typeof VALID_CATEGORIES)[number];

/**
 * Employee logs an expense for a job, with the receipt photo (already uploaded
 * to Blob + registered as job_media). Lohn P2 (Auslage mit Gutschrift): after
 * the start of the new pay accounting the expense is "privat ausgelegt" (no
 * Geldort, `bezahlt_von_employee_id`) and the employee's account gets the
 * matching credit (`auslage`), both in one transaction (`auslageAusPortal`).
 * Before the start: only the expense, as before. The amount counts once as a
 * cost of the job (through the expense).
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ dealId: string }> }
) {
  const ctx = await getEmployeePortalContextFromHeaders(req.headers);
  if (!ctx) return unauthorized(req);
  const { dealId } = await params;

  const [assigned] = await db
    .select({ id: dealEmployees.id })
    .from(dealEmployees)
    .where(
      and(
        eq(dealEmployees.dealRecordId, dealId),
        eq(dealEmployees.employeeId, ctx.employeeId)
      )
    )
    .limit(1);
  if (!assigned) return badRequest("Nicht diesem Auftrag zugewiesen.");

  const body = await req.json();
  const { category, description, jobMediaId } = body;
  const amount = parsePortalAmountEur(body.amount);
  if (amount == null) return badRequest("Betrag erforderlich.");
  const cat: Category = VALID_CATEGORIES.includes(category) ? category : "other";

  try {
    const r = await auslageAusPortal(ctx.workspaceId, {
      employeeId: ctx.employeeId,
      dealId,
      betragCents: Math.round(amount * 100),
      kategorie: cat,
      beschreibung: typeof description === "string" && description.trim() ? description.trim() : null,
      jobMediaId: typeof jobMediaId === "string" && jobMediaId ? jobMediaId : null,
      datum: berlinDateString(),
    });
    return success(r.expense, 201);
  } catch (err) {
    if (err instanceof AuslageFehler) return badRequest(err.message);
    throw err;
  }
}
