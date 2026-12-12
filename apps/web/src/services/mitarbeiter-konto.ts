/**
 * Konto einer Person für die Seite Mitarbeiter (Lohn P1a, Task 11). Bürodaten:
 * geht nur über `/api/v1/einsatz/*`, nie über Crew-Portal, Mitarbeiter-App oder MCP.
 * Firma und Auftrag kommen aus `getEmployeeDetailExtras` (Live-Firma des
 * Auftrags), dazu Herkunft, Storno, Geldort, „über …“ und der offene Rest
 * jeder Forderung. Jede Abfrage ist auf den Workspace beschränkt.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, employees, geldorte } from "@/db/schema";
import type { LohnBasis } from "@/lib/lohn";
import { kontoSalden, kontoZeileAus, type MitarbeiterKonto } from "@/lib/mitarbeiter-konto";
import { offeneForderungen } from "./auszahlung";
import { getEmployeeDetailExtras } from "./employees";

/** null, wenn die Person nicht in diesem Workspace liegt. */
export async function ladeKonto(ws: string, employeeId: string): Promise<MitarbeiterKonto | null> {
  const extras = await getEmployeeDetailExtras(ws, employeeId);
  if (!extras) return null;
  if (extras.ledger.length === 0) return { salden: [], gesamtCents: 0, zeilen: [] };

  const zusatz = await db
    .select({
      id: employeeLedger.id,
      quelle: employeeLedger.quelle,
      storniertVonId: employeeLedger.storniertVonId,
      geldortId: employeeLedger.geldortId,
      erhaltenUeberEmployeeId: employeeLedger.erhaltenUeberEmployeeId,
      gespeicherteFirmaId: employeeLedger.operatingCompanyId,
      basis: employeeLedger.basis,
      expenseId: employeeLedger.expenseId,
    })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.employeeId, employeeId)));
  const zusatzJe = new Map(zusatz.map((z) => [z.id, z]));

  const geldortIds = [...new Set(zusatz.map((z) => z.geldortId).filter((x): x is string => !!x))];
  const ueberIds = [...new Set(zusatz.map((z) => z.erhaltenUeberEmployeeId).filter((x): x is string => !!x))];
  // Offene Forderungen sind je gespeicherter Firma geführt (wie beim Bezahlen).
  const firmaIds = [...new Set(zusatz.map((z) => z.gespeicherteFirmaId).filter((x): x is string => !!x))];

  const [orte, ueber, offenJeFirma] = await Promise.all([
    geldortIds.length
      ? db
          .select({ id: geldorte.id, name: geldorte.name })
          .from(geldorte)
          .where(and(eq(geldorte.workspaceId, ws), inArray(geldorte.id, geldortIds)))
      : Promise.resolve([]),
    ueberIds.length
      ? db
          .select({ id: employees.id, name: employees.name })
          .from(employees)
          .where(and(eq(employees.workspaceId, ws), inArray(employees.id, ueberIds)))
      : Promise.resolve([]),
    Promise.all(firmaIds.map((f) => offeneForderungen(ws, employeeId, f))),
  ]);
  const ortName = new Map(orte.map((o) => [o.id, o.name]));
  const ueberName = new Map(ueber.map((u) => [u.id, u.name?.trim() || "Ohne Namen"]));
  const offen = new Map<string, number>();
  for (const liste of offenJeFirma) for (const f of liste) offen.set(f.id, f.offenCents);

  const zeilen = extras.ledger.map((r) => {
    const z = zusatzJe.get(r.id);
    return kontoZeileAus({
      id: r.id,
      datum: r.date,
      kind: r.kind,
      betrag: r.amount,
      quelle: z?.quelle ?? null,
      beschreibung: r.description,
      notiz: r.notes,
      dealId: r.dealRecordId,
      dealName: r.dealName,
      firmaId: r.operatingCompanyId,
      firmaName: r.operatingCompanyId ? r.operatingCompanyName : "Nicht zugewiesen",
      zahlungsart: r.paymentMethod,
      geldortName: z?.geldortId ? ortName.get(z.geldortId) ?? null : null,
      ueberName: z?.erhaltenUeberEmployeeId ? ueberName.get(z.erhaltenUeberEmployeeId) ?? null : null,
      storniertVonId: z?.storniertVonId ?? null,
      basis: (z?.basis as LohnBasis | null | undefined) ?? null,
      hatAusgabe: !!z?.expenseId,
      // Ohne gespeicherte Firma wird nicht unter den offenen Forderungen gesucht: Rest unbekannt.
      offenCents: z?.gespeicherteFirmaId ? offen.get(r.id) : null,
    });
  });
  return { ...kontoSalden(zeilen), zeilen };
}
