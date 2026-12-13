/**
 * Abo-Vorlagen (P4, stand.md Punkt 11): wiederkehrende Ausgaben als Vorlage.
 * Keine automatische Buchung. Das Büro sieht die fälligen Abos, bucht eines
 * über die vorhandene Ausgabe (`ausgabeBuchen` mit `vorlage`, Betrag
 * änderbar) oder überspringt den Zeitraum. Vorlagen werden nie gelöscht, nur
 * ausgeschaltet; „überspringen“ zurücknehmen setzt einen Zeitpunkt.
 *
 * Jede Abfrage ist auf den Workspace beschränkt. Schreibende Funktionen nehmen
 * optional die Transaktion des Aufrufers (`ex`), damit die Vorschau der
 * Claude-Werkzeuge nichts schreibt.
 */
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { ausgabeVorlagen, ausgabeVorlagenUebersprungen, expenses, geldorte } from "@/db/schema";
import {
  aboZeitraum,
  faelligeAus,
  faelligAm,
  offeneZeitraeume,
  pruefeAboVorlage,
  rhythmusText,
  zeitraumGueltig,
  zeitraumText,
  type AboVorlageEingabe,
  type AboVorlageKern,
  type FaelligesAbo,
} from "@/lib/abo-vorlagen";
import { berlinDateString } from "@/lib/berlin-date";
import { EXPENSE_CATEGORIES, type ExpenseTaxTreatment } from "@/lib/expense-categories";
import { ausgabeBuchen, type AusgabeGebucht } from "./ausgabe";
import type { DbExecutor } from "./einsatz-personen";
import { featureStart, ladeFirmen } from "./geldorte";

export type AboFehlerCode =
  | "EINGABE"
  | "NICHT_GEFUNDEN"
  | "GELDORT_UNBEKANNT"
  | "GELDORT_INAKTIV"
  | "FIRMA_UNBEKANNT"
  | "ZEITRAUM_UNGUELTIG"
  | "SCHON_UEBERSPRUNGEN"
  | "NICHT_UEBERSPRUNGEN";

export const ABO_FEHLER_TEXT: Record<Exclude<AboFehlerCode, "EINGABE">, string> = {
  NICHT_GEFUNDEN: "Dieses Abo gibt es nicht.",
  GELDORT_UNBEKANNT: "Diesen Geldort gibt es nicht.",
  GELDORT_INAKTIV: "Dieser Geldort ist stillgelegt. Wähl einen anderen.",
  FIRMA_UNBEKANNT: "Diese Firma gibt es nicht.",
  ZEITRAUM_UNGUELTIG: "Der Zeitraum passt nicht zum Abo (monatlich JJJJ-MM, jährlich JJJJ).",
  SCHON_UEBERSPRUNGEN: "Dieser Zeitraum ist schon übersprungen.",
  NICHT_UEBERSPRUNGEN: "Dieser Zeitraum ist nicht übersprungen.",
};

export class AboFehler extends Error {
  readonly code: AboFehlerCode;
  readonly status: 400 | 404 | 409;
  constructor(code: AboFehlerCode, text?: string) {
    super(text ?? (code === "EINGABE" ? "Ungültige Eingabe." : ABO_FEHLER_TEXT[code]));
    this.name = "AboFehler";
    this.code = code;
    this.status = code === "NICHT_GEFUNDEN" ? 404 : code === "SCHON_UEBERSPRUNGEN" || code === "NICHT_UEBERSPRUNGEN" ? 409 : 400;
  }
}

const KATEGORIE_TEXT = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k.label]));

export interface AboVorlageAnsicht extends AboVorlageKern {
  geldortName: string;
  geldortAktiv: boolean;
  firmaName: string;
  rhythmusText: string;
  kategorieText: string;
}

export type FaelligesAboAnsicht = FaelligesAbo & { geldortName: string; geldortAktiv: boolean; firmaName: string; kategorieText: string };

type Zeile = typeof ausgabeVorlagen.$inferSelect;

function kern(z: Zeile): AboVorlageKern {
  return {
    id: z.id,
    name: z.name,
    betragCents: z.betragCents,
    kategorie: z.kategorie,
    geldortId: z.geldortId,
    firmaId: z.operatingCompanyId,
    rhythmus: z.rhythmus,
    tag: z.tag,
    monat: z.monat,
    notiz: z.notiz,
    aktiv: z.aktiv,
    giltAb: z.giltAb,
  };
}

async function zeilenLesen(ws: string, ex: DbExecutor): Promise<Zeile[]> {
  return ex
    .select()
    .from(ausgabeVorlagen)
    .where(eq(ausgabeVorlagen.workspaceId, ws))
    .orderBy(asc(ausgabeVorlagen.name), asc(ausgabeVorlagen.id));
}

async function namen(ws: string, ex: DbExecutor) {
  const [orte, firmen] = await Promise.all([
    ex.select({ id: geldorte.id, name: geldorte.name, aktiv: geldorte.aktiv }).from(geldorte).where(eq(geldorte.workspaceId, ws)),
    ladeFirmen(ws),
  ]);
  const ort = new Map(orte.map((o) => [o.id, o]));
  const firma = new Map(firmen.map((f) => [f.id, f.name]));
  return {
    geldortName: (id: string) => ort.get(id)?.name ?? "Unbekannter Geldort",
    geldortAktiv: (id: string) => ort.get(id)?.aktiv ?? false,
    firmaName: (id: string) => firma.get(id) ?? "Unbekannte Firma",
  };
}

/** Alle Vorlagen des Workspace (auch ausgeschaltete), nach Namen. */
export async function vorlagenLesen(ws: string, ex: DbExecutor = db): Promise<AboVorlageAnsicht[]> {
  const [zeilen, n] = await Promise.all([zeilenLesen(ws, ex), namen(ws, ex)]);
  return zeilen.map((z) => {
    const k = kern(z);
    return {
      ...k,
      geldortName: n.geldortName(k.geldortId),
      geldortAktiv: n.geldortAktiv(k.geldortId),
      firmaName: n.firmaName(k.firmaId),
      rhythmusText: rhythmusText(k),
      kategorieText: KATEGORIE_TEXT.get(k.kategorie) ?? k.kategorie,
    };
  });
}

/** Eine Vorlage dieses Workspace, sonst null. */
export async function vorlageLesen(ws: string, id: string, ex: DbExecutor = db): Promise<AboVorlageKern | null> {
  const [z] = await ex
    .select()
    .from(ausgabeVorlagen)
    .where(and(eq(ausgabeVorlagen.id, id), eq(ausgabeVorlagen.workspaceId, ws)))
    .limit(1);
  return z ? kern(z) : null;
}

/** Geldort aktiv im Workspace und Firma im Workspace, sonst `AboFehler`. */
async function bezugPruefen(ws: string, e: Pick<AboVorlageEingabe, "geldortId" | "firmaId">, ex: DbExecutor, geldortDarfAltSein: string | null): Promise<void> {
  const [ort] = await ex
    .select({ aktiv: geldorte.aktiv })
    .from(geldorte)
    .where(and(eq(geldorte.id, e.geldortId), eq(geldorte.workspaceId, ws)))
    .limit(1);
  if (!ort) throw new AboFehler("GELDORT_UNBEKANNT");
  // Ein stillgelegter Geldort, der schon an der Vorlage hängt, blockiert andere Änderungen nicht.
  if (!ort.aktiv && e.geldortId !== geldortDarfAltSein) throw new AboFehler("GELDORT_INAKTIV");
  const firmen = await ladeFirmen(ws);
  if (!firmen.some((f) => f.id === e.firmaId)) throw new AboFehler("FIRMA_UNBEKANNT");
}

/** Neue Vorlage. Wirft `AboFehler` (EINGABE mit deutschem Text, Geldort, Firma). */
export async function vorlageAnlegen(ws: string, e: unknown, userId: string | null, ex: DbExecutor = db): Promise<AboVorlageKern> {
  const g = pruefeAboVorlage(e);
  if (!g.ok) throw new AboFehler("EINGABE", g.fehler);
  await bezugPruefen(ws, g.wert, ex, null);
  const [z] = await ex
    .insert(ausgabeVorlagen)
    .values({
      workspaceId: ws,
      name: g.wert.name,
      betragCents: g.wert.betragCents,
      kategorie: g.wert.kategorie,
      geldortId: g.wert.geldortId,
      operatingCompanyId: g.wert.firmaId,
      rhythmus: g.wert.rhythmus,
      tag: g.wert.tag,
      monat: g.wert.monat,
      notiz: g.wert.notiz,
      aktiv: g.wert.aktiv,
      giltAb: g.wert.giltAb ?? berlinDateString(),
      createdBy: userId,
    })
    .returning();
  return kern(z);
}

/**
 * Vorlage ändern (auch ein- und ausschalten). Die geänderte Vorlage wird als
 * Ganzes neu geprüft. Gebuchte Ausgaben bleiben, wie sie sind. Ändert sich
 * der Rhythmus und kommt kein „Fällig ab“ mit, gilt sie ab heute.
 */
export async function vorlageAendern(ws: string, id: string, patch: unknown, ex: DbExecutor = db): Promise<AboVorlageKern> {
  const teil = pruefeAboVorlage(patch, { teilweise: true });
  if (!teil.ok) throw new AboFehler("EINGABE", teil.fehler);
  const alt = await vorlageLesen(ws, id, ex);
  if (!alt) throw new AboFehler("NICHT_GEFUNDEN");
  const { id: _id, ...altWerte } = alt;
  const ganz = pruefeAboVorlage({ ...altWerte, ...teil.wert });
  if (!ganz.ok) throw new AboFehler("EINGABE", ganz.fehler);
  await bezugPruefen(ws, ganz.wert, ex, alt.geldortId);
  // Rhythmuswechsel (Abschlussreview K1): ohne eigene Angabe gilt die Vorlage ab heute neu,
  // sonst würden alte Zeiträume des anderen Rhythmus wieder fällig.
  const rhythmusNeu = ganz.wert.rhythmus !== alt.rhythmus;
  const angegeben = (teil.wert as { giltAb?: string | null }).giltAb;
  const giltAb = angegeben ?? (rhythmusNeu ? berlinDateString() : alt.giltAb);
  const [z] = await ex
    .update(ausgabeVorlagen)
    .set({
      name: ganz.wert.name,
      betragCents: ganz.wert.betragCents,
      kategorie: ganz.wert.kategorie,
      geldortId: ganz.wert.geldortId,
      operatingCompanyId: ganz.wert.firmaId,
      rhythmus: ganz.wert.rhythmus,
      tag: ganz.wert.tag,
      monat: ganz.wert.monat,
      notiz: ganz.wert.notiz,
      aktiv: ganz.wert.aktiv,
      giltAb,
      updatedAt: new Date(),
    })
    .where(and(eq(ausgabeVorlagen.id, id), eq(ausgabeVorlagen.workspaceId, ws)))
    .returning();
  return kern(z);
}

/** Gebuchte (nicht stornierte) und übersprungene Zeiträume je Vorlage. */
async function erledigteZeitraeume(ws: string, ids: readonly string[], ex: DbExecutor): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const [gebucht, uebersprungen] = await Promise.all([
    ex
      .select({ id: expenses.vorlageId, zeitraum: expenses.vorlageZeitraum })
      .from(expenses)
      .where(
        and(
          eq(expenses.workspaceId, ws),
          inArray(expenses.vorlageId, [...ids]),
          isNotNull(expenses.vorlageZeitraum),
          sql`not exists (select 1 from expenses s where s.storno_von_expense_id = "expenses"."id" and s.workspace_id = ${ws})`,
        ),
      ),
    ex
      .select({ id: ausgabeVorlagenUebersprungen.vorlageId, zeitraum: ausgabeVorlagenUebersprungen.zeitraum })
      .from(ausgabeVorlagenUebersprungen)
      .where(
        and(
          eq(ausgabeVorlagenUebersprungen.workspaceId, ws),
          inArray(ausgabeVorlagenUebersprungen.vorlageId, [...ids]),
          isNull(ausgabeVorlagenUebersprungen.zurueckgenommenAm),
        ),
      ),
  ]);
  for (const r of [...gebucht, ...uebersprungen]) {
    if (!r.id || !r.zeitraum) continue;
    out.set(r.id, [...(out.get(r.id) ?? []), r.zeitraum]);
  }
  return out;
}

async function startTagVon(ws: string, ex: DbExecutor): Promise<string | null> {
  const start = await featureStart(ws, ex);
  return start ? berlinDateString(start) : null;
}

/**
 * Fällige Abos am Tag `heute` (Standard: heute in Berlin): je eingeschalteter
 * Vorlage jeder offene Zeitraum ab „gilt ab“ und dem Start der Lohnabrechnung
 * bis heute plus Vorlauf (`faelligeAus`).
 */
export async function faelligeAbos(ws: string, opt: { heute?: string } = {}, ex: DbExecutor = db): Promise<FaelligesAboAnsicht[]> {
  const heute = opt.heute ?? berlinDateString();
  const zeilen = (await zeilenLesen(ws, ex)).filter((z) => z.aktiv);
  if (zeilen.length === 0) return [];
  const [erledigt, startTag, n] = await Promise.all([erledigteZeitraeume(ws, zeilen.map((z) => z.id), ex), startTagVon(ws, ex), namen(ws, ex)]);
  return faelligeAus(zeilen.map(kern), erledigt, heute, startTag).map((f) => ({
    ...f,
    geldortName: n.geldortName(f.geldortId),
    geldortAktiv: n.geldortAktiv(f.geldortId),
    firmaName: n.firmaName(f.firmaId),
    kategorieText: KATEGORIE_TEXT.get(f.kategorie) ?? f.kategorie,
  }));
}

/**
 * Zeitraum zur Vorlage: angegeben und passend; sonst der älteste offene
 * (verpasste Zeiträume zuerst), sonst der laufende.
 */
async function zeitraumFuer(ws: string, v: AboVorlageKern, zeitraum: string | null | undefined, heute: string, ex: DbExecutor): Promise<string> {
  if (zeitraum) {
    if (!zeitraumGueltig(v.rhythmus, zeitraum)) throw new AboFehler("ZEITRAUM_UNGUELTIG");
    return zeitraum;
  }
  const startTag = await startTagVon(ws, ex);
  const ab = startTag && startTag > v.giltAb ? startTag : v.giltAb;
  const erledigt = (await erledigteZeitraeume(ws, [v.id], ex)).get(v.id) ?? [];
  return offeneZeitraeume(v, ab, heute, erledigt)[0] ?? aboZeitraum(v.rhythmus, heute);
}

/** „Diesmal überspringen“: Zeitraum (Standard der laufende) bleibt aus der Liste „fällig“. */
export async function aboUeberspringen(
  ws: string,
  vorlageId: string,
  zeitraum: string | null,
  userId: string | null,
  ex: DbExecutor = db,
): Promise<{ id: string; zeitraum: string }> {
  const v = await vorlageLesen(ws, vorlageId, ex);
  if (!v) throw new AboFehler("NICHT_GEFUNDEN");
  const z = await zeitraumFuer(ws, v, zeitraum, berlinDateString(), ex);
  const [neu] = await ex
    .insert(ausgabeVorlagenUebersprungen)
    .values({ workspaceId: ws, vorlageId, zeitraum: z, createdBy: userId })
    .onConflictDoNothing()
    .returning({ id: ausgabeVorlagenUebersprungen.id });
  if (!neu) throw new AboFehler("SCHON_UEBERSPRUNGEN");
  return { id: neu.id, zeitraum: z };
}

/** „Überspringen“ zurücknehmen: setzt `zurueckgenommen_am`, die Zeile bleibt stehen. */
export async function aboUeberspringenZuruecknehmen(ws: string, vorlageId: string, zeitraum: string, ex: DbExecutor = db): Promise<void> {
  const r = await ex
    .update(ausgabeVorlagenUebersprungen)
    .set({ zurueckgenommenAm: new Date() })
    .where(
      and(
        eq(ausgabeVorlagenUebersprungen.workspaceId, ws),
        eq(ausgabeVorlagenUebersprungen.vorlageId, vorlageId),
        eq(ausgabeVorlagenUebersprungen.zeitraum, zeitraum),
        isNull(ausgabeVorlagenUebersprungen.zurueckgenommenAm),
      ),
    )
    .returning({ id: ausgabeVorlagenUebersprungen.id });
  if (r.length === 0) throw new AboFehler("NICHT_UEBERSPRUNGEN");
}

export interface AboBuchenEingabe {
  vorlageId: string;
  /** Standard: der älteste offene Zeitraum, sonst der laufende. */
  zeitraum?: string | null;
  /** Standard: Betrag der Vorlage. */
  betragCents?: number | null;
  /** Standard: Fälligkeitstag, wenn er schon war, sonst heute. */
  datum?: string | null;
  /** Standard: Geldort der Vorlage. */
  geldortId?: string | null;
  /** Standard: „<Name>, <Zeitraum>“. */
  beschreibung?: string | null;
  steuer?: ExpenseTaxTreatment | null;
  /** Gleiche Ausgabe ohne dieses Abo im Fenster ±7 Tage trotzdem buchen (K5). */
  trotzDublette?: boolean;
}

/**
 * Ein Abo als Ausgabe buchen (Gemeinkosten der Firma der Vorlage) über
 * `ausgabeBuchen`; die Ausgabe merkt sich Vorlage und Zeitraum. Alle Regeln
 * der Ausgabe gelten (Start, Geldort aktiv, Belegnummer). Wirft `AboFehler`
 * oder die Fehler von `ausgabeBuchen` (auch `VORLAGE_SCHON_GEBUCHT`).
 */
export async function aboBuchen(
  ws: string,
  e: AboBuchenEingabe,
  userId: string | null,
  ex?: DbExecutor,
): Promise<AusgabeGebucht & { zeitraum: string; datum: string; betragCents: number; geldortId: string; beschreibung: string }> {
  const v = await vorlageLesen(ws, e.vorlageId, ex ?? db);
  if (!v) throw new AboFehler("NICHT_GEFUNDEN");
  const heute = berlinDateString();
  const zeitraum = await zeitraumFuer(ws, v, e.zeitraum, heute, ex ?? db);
  const am = faelligAm(v, zeitraum);
  const datum = e.datum ?? (am <= heute ? am : heute);
  const betragCents = e.betragCents ?? v.betragCents;
  const geldortId = e.geldortId ?? v.geldortId;
  const beschreibung = e.beschreibung?.trim() || `${v.name}, ${zeitraumText(zeitraum)}`;
  const r = await ausgabeBuchen(
    ws,
    {
      betragCents,
      kategorie: v.kategorie,
      datum,
      geldortId,
      firmaId: v.firmaId,
      dealId: null,
      beschreibung,
      steuer: e.steuer ?? null,
      vorlage: { id: v.id, zeitraum },
      trotzDublette: e.trotzDublette === true,
    },
    userId,
    ex,
  );
  return { ...r, zeitraum, datum, betragCents, geldortId, beschreibung };
}
