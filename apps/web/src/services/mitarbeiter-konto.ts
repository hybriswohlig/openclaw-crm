/**
 * Konto einer Person für die Seite Mitarbeiter (Lohn P1a, Task 11). Bürodaten:
 * über `/api/v1/einsatz/*` (nur Menschen) und seit P3 über das MCP-Werkzeug
 * `crm_mitarbeiter_konto` (Entwurf 7, Büro-Rechte), nie über Crew-Portal oder Mitarbeiter-App.
 * Firma und Auftrag kommen aus `getEmployeeDetailExtras` (Live-Firma des
 * Auftrags), dazu Herkunft, Storno, Geldort, „über …“ und der offene Rest
 * jeder Forderung. Jede Abfrage ist auf den Workspace beschränkt.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { employeeLedger, employees, geldorte, ledgerZuordnungen } from "@/db/schema";
import { ledgerDelta, type EmployeeLedgerKind } from "@/lib/employee-ledger";
import type { LohnBasis } from "@/lib/lohn";
import { kontoSalden, kontoZeileAus, type MitarbeiterKonto } from "@/lib/mitarbeiter-konto";
import { forderungText, offeneForderungen } from "./auszahlung";
import type { DbExecutor } from "./einsatz-personen";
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

/**
 * Saldo der Person je gespeicherter Firma in Cent (plus: die Firma schuldet
 * ihr), Schlüssel "" für Zeilen ohne Firma. Mit `ex` in der Transaktion des
 * Aufrufers, etwa für „Saldo danach“ in einer Vorschau.
 */
export async function saldoJeFirma(ws: string, employeeId: string, ex: DbExecutor = db): Promise<Map<string, number>> {
  const rows = await ex
    .select({ firmaId: employeeLedger.operatingCompanyId, kind: employeeLedger.kind, summe: sql<string>`sum(${employeeLedger.amount})` })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.employeeId, employeeId)))
    .groupBy(employeeLedger.operatingCompanyId, employeeLedger.kind);
  const out = new Map<string, number>();
  for (const r of rows) {
    const key = r.firmaId ?? "";
    const cents = Math.round(Number(r.summe) * 100);
    out.set(key, (out.get(key) ?? 0) + ledgerDelta(r.kind as EmployeeLedgerKind, cents));
  }
  return out;
}

/** Zuordnung einer Auszahlung auf eine Forderung, für die Kontoansicht. */
export interface KontoZuordnung {
  forderungId: string;
  betragCents: number;
  text: string;
  dealId: string | null;
}

/** Die Forderung einer Zuordnung (zweiter Blick auf `employee_ledger`). */
const forderung = alias(employeeLedger, "forderung");

/**
 * Was `ladeKonto` nicht zeigt: Rechenbasis je Zeile und die Zuordnungen je
 * Auszahlung (älteste Forderung zuerst), alle Zeilen dieser Person.
 */
export async function ladeKontoDetails(
  ws: string,
  employeeId: string
): Promise<{ basis: Map<string, LohnBasis>; zuordnungen: Map<string, KontoZuordnung[]> }> {
  const [mitBasis, zuo] = await Promise.all([
    db
      .select({ id: employeeLedger.id, basis: employeeLedger.basis })
      .from(employeeLedger)
      .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.employeeId, employeeId), sql`${employeeLedger.basis} IS NOT NULL`)),
    db
      .select({
        auszahlungId: ledgerZuordnungen.auszahlungId,
        forderungId: ledgerZuordnungen.forderungId,
        betragCents: ledgerZuordnungen.betragCents,
        kind: forderung.kind,
        quelle: forderung.quelle,
        description: forderung.description,
        dealId: forderung.dealRecordId,
      })
      .from(ledgerZuordnungen)
      .innerJoin(employeeLedger, and(eq(employeeLedger.id, ledgerZuordnungen.auszahlungId), eq(employeeLedger.workspaceId, ws)))
      .innerJoin(forderung, and(eq(forderung.id, ledgerZuordnungen.forderungId), eq(forderung.workspaceId, ws)))
      .where(and(eq(ledgerZuordnungen.workspaceId, ws), eq(employeeLedger.employeeId, employeeId)))
      .orderBy(asc(forderung.date), asc(ledgerZuordnungen.createdAt), asc(ledgerZuordnungen.id)),
  ]);
  const basis = new Map(mitBasis.map((r) => [r.id, r.basis as LohnBasis]));
  const zuordnungen = new Map<string, KontoZuordnung[]>();
  for (const z of zuo) {
    const liste = zuordnungen.get(z.auszahlungId) ?? [];
    liste.push({ forderungId: z.forderungId, betragCents: z.betragCents, text: forderungText(z), dealId: z.dealId });
    zuordnungen.set(z.auszahlungId, liste);
  }
  return { basis, zuordnungen };
}
