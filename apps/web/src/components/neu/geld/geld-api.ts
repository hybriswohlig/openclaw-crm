/**
 * Aufrufe der Seite Geld (P1a, Task 10) gegen `/api/v1/geld/*`, die
 * Ausgaben-Routen und die Personenliste. Beträge gehen als ganze Cent an die
 * Geld-Routen, an die Ausgaben-Routen als Euro-Text mit Punkt („12.50“).
 */
import { useEffect, useState } from "react";
import { apiAufruf, jsonAufruf, type ApiAntwort } from "@/components/neu/akte/api";
import type { EinsatzPerson } from "@/lib/einsatz";
import type { Bewegung, GeldortArt, GeldortAnsicht, GeldUebersicht, UmbuchungArt } from "@/lib/geldorte";
import type { Verteilung } from "@/lib/zuordnung";
import type { OffeneForderungZeile } from "@/services/auszahlung";
import type { AuszahlungGruppe as GruppeDienst, AuszahlungTeil as TeilDienst } from "@/services/auszahlung-gruppe";
import type { Anteil } from "@/lib/ausgabe-anteile";
import type { AuftragImZeitraum, AuftragsAusgabeZeile, AusgabeAnsicht } from "@/services/ausgabe";
import type { FirmenverrechnungAnsicht } from "@/services/firmenverrechnung";
import type { AboVorlageAnsicht, FaelligesAboAnsicht } from "@/services/abo-vorlagen";
import { bewegungenSuche, type BewegungFilter } from "./geld-logik";

/** Teil einer Auszahlung; `storniert` (dann Vorschuss 0) kommt mit dem Storno dazu, fehlt es, gilt false. */
export type AuszahlungTeil = TeilDienst & { storniert?: boolean };

/** Antwort von `GET /api/v1/geld/auszahlung/[id]/zuordnungen` mit dem Feld `storniert` je Teil. */
export type AuszahlungGruppe = Omit<GruppeDienst, "teile"> & { teile: AuszahlungTeil[] };

// ─── Lesen ────────────────────────────────────────────────────────────────────

export function uebersichtLaden(): Promise<ApiAntwort<GeldUebersicht>> {
  return apiAufruf<GeldUebersicht>("/api/v1/geld/uebersicht");
}

export function bewegungenLaden(f: BewegungFilter): Promise<ApiAntwort<Bewegung[]>> {
  const q = bewegungenSuche(f);
  return apiAufruf<Bewegung[]>(`/api/v1/geld/bewegungen${q ? `?${q}` : ""}`);
}

/** Verrechnung zwischen den Firmen (P4): Stand, Posten im Zeitraum, Umbuchungen über Kreuz. */
export function verrechnungLaden(von: string, bis: string, signal?: AbortSignal): Promise<ApiAntwort<FirmenverrechnungAnsicht>> {
  const q = new URLSearchParams();
  if (von) q.set("von", von);
  if (bis) q.set("bis", bis);
  const s = q.toString();
  return apiAufruf<FirmenverrechnungAnsicht>(`/api/v1/geld/verrechnung${s ? `?${s}` : ""}`, { signal });
}

/** Ausschnitt einer Zeile aus `GET /api/v1/geld/orte` (alle Orte, auch stillgelegte). */
export interface GeldortRoh {
  id: string;
  operatingCompanyId: string;
  art: GeldortArt;
  name: string;
  aktiv: boolean;
}

export function alleOrteLaden(): Promise<ApiAntwort<GeldortRoh[]>> {
  return apiAufruf<GeldortRoh[]>("/api/v1/geld/orte");
}

export function gruppeLaden(ledgerId: string): Promise<ApiAntwort<AuszahlungGruppe>> {
  return apiAufruf<AuszahlungGruppe>(`/api/v1/geld/auszahlung/${encodeURIComponent(ledgerId)}/zuordnungen`);
}

export interface Vorschlag {
  forderungen: OffeneForderungZeile[];
  verteilung: Verteilung | null;
}

/** Offene Forderungen der Person bei der Firma, mit `betragCents` auch die Verteilung. */
export function vorschlagLaden(person: string, firma: string, betragCents: number | null, signal?: AbortSignal): Promise<ApiAntwort<Vorschlag>> {
  const q = new URLSearchParams({ person, firma });
  if (betragCents !== null) q.set("betrag", String(betragCents));
  return apiAufruf<Vorschlag>(`/api/v1/geld/auszahlung/vorschlag?${q.toString()}`, { signal });
}

// ─── Schreiben ────────────────────────────────────────────────────────────────

export interface EinzelAuszahlung {
  employeeId: string;
  firmaId: string;
  betragCents: number;
  datum: string;
  geldortId: string;
  notiz: string | null;
  /** Weglassen: der Server verteilt (älteste zuerst). Leer: alles Vorschuss. */
  zuordnungen?: { forderungId: string; betragCents: number }[];
}

export function einzelnBezahlen(e: EinzelAuszahlung): Promise<ApiAntwort<{ ledgerId: string; vorschussCents: number }>> {
  return apiAufruf("/api/v1/geld/auszahlung", jsonAufruf("POST", { art: "einzeln", ...e }));
}

export interface SammelAuszahlung {
  empfaengerEmployeeId: string;
  firmaId: string;
  datum: string;
  geldortId: string;
  notiz: string | null;
  teile: { employeeId: string; betragCents: number }[];
}

export function sammelBezahlen(e: SammelAuszahlung): Promise<ApiAntwort<{ sammelId: string; ledgerIds: string[] }>> {
  return apiAufruf("/api/v1/geld/auszahlung", jsonAufruf("POST", { art: "sammel", ...e }));
}

/**
 * Auszahlung stornieren (`POST /api/v1/geld/auszahlung`, Art „stornieren“):
 * Gegenzeile, die Zuordnungen fallen weg, die Löhne sind wieder offen. Mit
 * `gruppe` die ganze Sammelauszahlung. 404 unbekannt, 409 schon storniert oder
 * nicht stornierbar (deutscher Text).
 */
export function auszahlungStornieren(ledgerId: string, gruppe: boolean): Promise<ApiAntwort<{ storniert: number }>> {
  return apiAufruf("/api/v1/geld/auszahlung", jsonAufruf("POST", { art: "stornieren", ledgerId, ...(gruppe ? { gruppe: true } : {}) }));
}

export function umbuchungBuchen(e: {
  art: Exclude<UmbuchungArt, "storno">;
  datum: string;
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
  notiz: string | null;
}): Promise<ApiAntwort<{ id: string }>> {
  return apiAufruf("/api/v1/geld/umbuchung", jsonAufruf("POST", { aktion: "buchen", ...e }));
}

export function umbuchungStornieren(id: string): Promise<ApiAntwort<{ id: string }>> {
  return apiAufruf("/api/v1/geld/umbuchung", jsonAufruf("POST", { aktion: "stornieren", id }));
}

export interface AusgabeEingabe {
  betragCents: number;
  kategorie: string;
  datum: string;
  geldortId: string | null;
  /** Firma, zu der die Kosten gehören (bei Aufteilung die Firma der Ausgabe); bei einem Auftrag nur, wenn der keine Firma hat. */
  firmaId: string | null;
  dealId: string | null;
  /** Aufteilung auf mehrere Aufträge (Summe = Betrag). */
  anteile: Anteil[] | null;
  beschreibung: string | null;
  beleg: { datei: string; name: string } | null;
  /** Steuerliche Behandlung; null = Standard der Kategorie. */
  steuer?: "voll" | "teilweise" | "nicht" | null;
  /** Gebucht aus einem Abo (P4): Vorlage und Zeitraum gehen zusammen. */
  vorlageId?: string;
  vorlageZeitraum?: string;
  /** Abo: gleiche Ausgabe in der Nähe trotzdem buchen (nach der Warnung MOEGLICHE_DUBLETTE). */
  trotzDublette?: boolean;
}

/**
 * Ausgabe buchen über `POST /api/v1/geld/ausgabe` (Lohn P1b): an einem
 * Auftrag, ohne Auftrag oder aufgeteilt. Der Server prüft Aufträge, Firma,
 * Geldort und dass die Anteile genau aufgehen.
 */
export function ausgabeBuchen(e: AusgabeEingabe): Promise<ApiAntwort<{ id: string; belegnummer: string | null }>> {
  const { beleg, ...rest } = e;
  return apiAufruf("/api/v1/geld/ausgabe", jsonAufruf("POST", { aktion: "buchen", ...rest, beleg: beleg?.datei ?? null }));
}

/** Ausgabe stornieren (Gegenbuchung, Anteile gehen mit). 409 schon storniert oder privat ausgelegt. */
export function ausgabeStornieren(id: string, grund: string | null): Promise<ApiAntwort<{ id: string }>> {
  return apiAufruf("/api/v1/geld/ausgabe", jsonAufruf("POST", { aktion: "stornieren", id, grund }));
}

export function ausgabeLaden(id: string): Promise<ApiAntwort<AusgabeAnsicht>> {
  return apiAufruf<AusgabeAnsicht>(`/api/v1/geld/ausgabe?id=${encodeURIComponent(id)}`);
}

/** Aufträge, deren Termin den Zeitraum schneidet (Vorschlag für „mehrere Aufträge“). */
export function auftraegeImZeitraumLaden(von: string, bis: string, signal?: AbortSignal): Promise<ApiAntwort<AuftragImZeitraum[]>> {
  return apiAufruf<AuftragImZeitraum[]>(`/api/v1/geld/ausgabe?von=${von}&bis=${bis}`, { signal });
}

/** Ausgaben eines Auftrags für die Akte: direkt und Anteile geteilter Ausgaben. */
export function ausgabenDesAuftragsLaden(dealId: string): Promise<ApiAntwort<AuftragsAusgabeZeile[]>> {
  return apiAufruf<AuftragsAusgabeZeile[]>(`/api/v1/geld/ausgabe?dealId=${encodeURIComponent(dealId)}`);
}

// ─── Abos (P4) ────────────────────────────────────────────────────────────────

export interface AbosAntwort {
  vorlagen: AboVorlageAnsicht[];
  faellig: FaelligesAboAnsicht[];
}

export function abosLaden(): Promise<ApiAntwort<AbosAntwort>> {
  return apiAufruf<AbosAntwort>("/api/v1/geld/abos");
}

/** „Diesmal überspringen“ für den Zeitraum. 409, wenn schon übersprungen. */
export function aboUeberspringen(vorlageId: string, zeitraum: string): Promise<ApiAntwort<{ id: string; zeitraum: string }>> {
  return apiAufruf("/api/v1/geld/abos", jsonAufruf("POST", { aktion: "ueberspringen", vorlageId, zeitraum }));
}

/** „Überspringen“ zurücknehmen; das Abo ist danach wieder fällig. */
export function aboZuruecknehmen(vorlageId: string, zeitraum: string): Promise<ApiAntwort<{ ok: true }>> {
  return apiAufruf("/api/v1/geld/abos", jsonAufruf("POST", { aktion: "zuruecknehmen", vorlageId, zeitraum }));
}

// ─── Stammdaten der Dialoge ───────────────────────────────────────────────────

export interface PersonKurz {
  id: string;
  name: string;
  aktiv: boolean;
}

/** Was die Dialoge brauchen: Firmen, aktive Geldorte mit Bestand, Personen. */
export interface GeldStamm {
  firmen: { id: string; name: string }[];
  orte: GeldortAnsicht[];
  personen: PersonKurz[];
  /** Siehe `GeldUebersicht.eingerichtet`: ohne Start bucht der Bezahlen-Dialog nichts. */
  eingerichtet: boolean;
}

export async function personenLaden(): Promise<ApiAntwort<PersonKurz[]>> {
  const r = await apiAufruf<EinsatzPerson[]>("/api/v1/einsatz/mitarbeiter");
  if (!r.ok) return r;
  const liste = r.data.map((p) => ({ id: p.id, name: p.name, aktiv: p.aktiv }));
  // Aktive zuerst, dann nach Namen.
  liste.sort((a, b) => Number(b.aktiv) - Number(a.aktiv) || a.name.localeCompare(b.name, "de"));
  return { ok: true, data: liste };
}

export async function stammLaden(): Promise<ApiAntwort<GeldStamm>> {
  const [u, p] = await Promise.all([uebersichtLaden(), personenLaden()]);
  if (!u.ok) return u;
  if (!p.ok) return p;
  return { ok: true, data: { firmen: u.data.firmen, orte: u.data.orte, personen: p.data, eingerichtet: u.data.eingerichtet } };
}

export type StammZustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; stamm: GeldStamm };

/**
 * Stammdaten für einen Dialog: übergebene nehmen, sonst einmal laden (etwa
 * wenn der Bezahlen-Dialog von der Seite Mitarbeiter kommt).
 */
export function useGeldStamm(vorhanden: GeldStamm | undefined): StammZustand {
  const [zustand, setZustand] = useState<StammZustand>(() => (vorhanden ? { art: "fertig", stamm: vorhanden } : { art: "laden" }));
  useEffect(() => {
    if (vorhanden) {
      setZustand({ art: "fertig", stamm: vorhanden });
      return;
    }
    let aktiv = true;
    void stammLaden().then((r) => {
      if (!aktiv) return;
      setZustand(r.ok ? { art: "fertig", stamm: r.data } : { art: "fehler", meldung: r.message });
    });
    return () => {
      aktiv = false;
    };
  }, [vorhanden]);
  return zustand;
}
