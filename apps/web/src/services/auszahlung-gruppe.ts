/**
 * Auszahlung mit ihrer Zuordnung für die Seite Geld (P1a, Task 10):
 * `GET /api/v1/geld/auszahlung/[id]/zuordnungen`. Eine Auszahlung mit
 * `sammelId` liefert die ganze Sammelauszahlung (alle Zeilen derselben
 * Gruppe), sonst nur sich selbst. Liest nur, jede Abfrage im Workspace.
 */
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, employees } from "@/db/schema";
import { betragCentAus } from "./geld-bewegungen";
import { zuordnungenDerAuszahlung } from "./auszahlung";

export interface AuszahlungZuordnung {
  forderungId: string;
  betragCents: number;
  /** „Lohn“, „Auslage“, Beschreibung der Forderung oder „Altsaldo“. */
  text: string;
  dealId: string | null;
}

export interface AuszahlungTeil {
  ledgerId: string;
  employeeId: string;
  employeeName: string | null;
  /** Mit Vorzeichen: Gegenzeilen negativ. */
  betragCents: number;
  /** Nicht zugeordneter Rest (Vorschuss), nie negativ. */
  vorschussCents: number;
  zuordnungen: AuszahlungZuordnung[];
}

/** Antwort der Route. */
export interface AuszahlungGruppe {
  sammelId: string | null;
  /** Wer das Geld einer Sammelauszahlung entgegengenommen hat; sonst null. */
  empfaenger: { employeeId: string; name: string | null } | null;
  teile: AuszahlungTeil[];
}

/** null: keine Auszahlung (`kind = payment`) dieses Workspace. */
export async function ladeAuszahlungGruppe(ws: string, ledgerId: string): Promise<AuszahlungGruppe | null> {
  const spalten = {
    id: employeeLedger.id,
    kind: employeeLedger.kind,
    amount: employeeLedger.amount,
    employeeId: employeeLedger.employeeId,
    employeeName: employees.name,
    sammelId: employeeLedger.sammelId,
    erhaltenUeberEmployeeId: employeeLedger.erhaltenUeberEmployeeId,
  };
  const name = and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws));
  const [zeile] = await db
    .select(spalten)
    .from(employeeLedger)
    .leftJoin(employees, name)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  if (!zeile || zeile.kind !== "payment") return null;

  const zeilen = zeile.sammelId
    ? await db
        .select(spalten)
        .from(employeeLedger)
        .leftJoin(employees, name)
        .where(
          and(
            eq(employeeLedger.workspaceId, ws),
            eq(employeeLedger.sammelId, zeile.sammelId),
            eq(employeeLedger.kind, "payment"),
          ),
        )
        .orderBy(asc(employeeLedger.createdAt), asc(employeeLedger.id))
    : [zeile];

  const teile: AuszahlungTeil[] = [];
  for (const z of zeilen) {
    const betragCents = betragCentAus(z.amount);
    const zuordnungen = await zuordnungenDerAuszahlung(ws, z.id);
    const zugeordnet = zuordnungen.reduce((s, x) => s + x.betragCents, 0);
    teile.push({
      ledgerId: z.id,
      employeeId: z.employeeId,
      employeeName: z.employeeName ?? null,
      betragCents,
      vorschussCents: Math.max(0, betragCents - zugeordnet),
      zuordnungen,
    });
  }

  const empfaengerId = zeilen.find((z) => z.erhaltenUeberEmployeeId)?.erhaltenUeberEmployeeId ?? null;
  let empfaenger: AuszahlungGruppe["empfaenger"] = null;
  if (empfaengerId) {
    const [p] = await db
      .select({ name: employees.name })
      .from(employees)
      .where(and(eq(employees.id, empfaengerId), eq(employees.workspaceId, ws)))
      .limit(1);
    empfaenger = { employeeId: empfaengerId, name: p?.name ?? null };
  }
  return { sammelId: zeile.sammelId, empfaenger, teile };
}
