/**
 * Auszahlung mit ihrer Zuordnung für die Seite Geld (P1a, Task 10):
 * `GET /api/v1/geld/auszahlung/[id]/zuordnungen`. Eine Auszahlung mit
 * `sammelId` liefert die ganze Sammelauszahlung (alle Zeilen derselben
 * Gruppe), sonst nur sich selbst. Liest nur, jede Abfrage im Workspace.
 *
 * Vorschuss gibt es nur bei Auszahlungen, die an der automatischen
 * Verrechnung teilnehmen (`quelle` auszahlung/vorschuss/uebertrag, siehe
 * `services/auszahlung.ts`). Ältere Zahlungen ohne diese Herkunft haben keine
 * Zuordnung und werden nie verrechnet: `altbuchung`, Vorschuss 0.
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
  /** Nicht zugeordneter Rest (Vorschuss), nie negativ; bei Altbuchung, Gegenzeile und Storno 0. */
  vorschussCents: number;
  /** Diese Auszahlung ist storniert (hat eine Gegenzeile, `storniertVonId`). */
  storniert: boolean;
  /** Ältere Zahlung ohne Herkunft aus diesem Ablauf: keine Zuordnung, wird nie verrechnet. */
  altbuchung: boolean;
  zuordnungen: AuszahlungZuordnung[];
}

/** Herkünfte, die an Zuordnung und automatischer Verrechnung teilnehmen. */
const VERRECHNET = new Set(["auszahlung", "vorschuss", "uebertrag"]);

/** Antwort der Route. */
export interface AuszahlungGruppe {
  sammelId: string | null;
  /** Wer das Geld einer Sammelauszahlung entgegengenommen hat; sonst null. */
  empfaenger: { employeeId: string; name: string | null } | null;
  teile: AuszahlungTeil[];
}

/** null: keine Auszahlung (`kind = payment`) dieses Workspace oder eine Gegenzeile (negativer Betrag, `korrektur`). */
export async function ladeAuszahlungGruppe(ws: string, ledgerId: string): Promise<AuszahlungGruppe | null> {
  const spalten = {
    id: employeeLedger.id,
    kind: employeeLedger.kind,
    amount: employeeLedger.amount,
    quelle: employeeLedger.quelle,
    employeeId: employeeLedger.employeeId,
    employeeName: employees.name,
    sammelId: employeeLedger.sammelId,
    erhaltenUeberEmployeeId: employeeLedger.erhaltenUeberEmployeeId,
    storniertVonId: employeeLedger.storniertVonId,
  };
  const name = and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws));
  const [zeile] = await db
    .select(spalten)
    .from(employeeLedger)
    .leftJoin(employees, name)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  if (!zeile || zeile.kind !== "payment") return null;
  if (betragCentAus(zeile.amount) < 0 || zeile.quelle === "korrektur") return null;

  // Gegenzeilen eines Stornos tragen dieselbe `sammelId`; sie erscheinen nicht als eigener
  // Teil, die stornierte Zeile trägt dafür `storniert`.
  const zeilen = zeile.sammelId
    ? (
        await db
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
      ).filter((z) => z.quelle !== "korrektur")
    : [zeile];

  const teile: AuszahlungTeil[] = [];
  for (const z of zeilen) {
    const betragCents = betragCentAus(z.amount);
    const gegenzeile = betragCents < 0 || z.quelle === "korrektur";
    const altbuchung = !gegenzeile && !VERRECHNET.has(z.quelle ?? "");
    const storniert = z.storniertVonId !== null;
    const zuordnungen = await zuordnungenDerAuszahlung(ws, z.id);
    const zugeordnet = zuordnungen.reduce((s, x) => s + x.betragCents, 0);
    teile.push({
      ledgerId: z.id,
      employeeId: z.employeeId,
      employeeName: z.employeeName ?? null,
      betragCents,
      vorschussCents: gegenzeile || altbuchung || storniert ? 0 : Math.max(0, betragCents - zugeordnet),
      storniert,
      altbuchung,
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
