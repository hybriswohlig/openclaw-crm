/**
 * Aufrufe der Seite Mitarbeiter (Plan 12a Task E) gegen `/api/v1/einsatz/*`.
 * PLZ und Ort kommen nur hier vor, nie über `/api/v1/employees`. Saldo und
 * Konto (Lohn P1a) sind Bürodaten und kommen ebenso nur über `/api/v1/einsatz/*`,
 * nie über Crew-Portal oder Mitarbeiter-App.
 */
import { apiAufruf, jsonAufruf, type ApiAntwort } from "@/components/neu/akte/api";
import type { Abwesenheit, AbwesenheitArt, EinsatzPerson, KapazitaetTag, StammdatenEingabe } from "@/lib/einsatz";
import type { MitarbeiterKonto } from "@/lib/mitarbeiter-konto";
import type { PlanAntwort } from "@/lib/plan-heute";
import type { LohnPruefung } from "@/services/lohn";

export function personenLaden(): Promise<ApiAntwort<EinsatzPerson[]>> {
  return apiAufruf<EinsatzPerson[]>("/api/v1/einsatz/mitarbeiter");
}

export function personAnlegen(e: StammdatenEingabe): Promise<ApiAntwort<EinsatzPerson>> {
  return apiAufruf<EinsatzPerson>("/api/v1/einsatz/mitarbeiter", jsonAufruf("POST", e));
}

export function personAendern(id: string, e: StammdatenEingabe): Promise<ApiAntwort<EinsatzPerson>> {
  return apiAufruf<EinsatzPerson>(`/api/v1/einsatz/mitarbeiter/${encodeURIComponent(id)}`, jsonAufruf("PATCH", e));
}

/** Saldo je Firma und gesamt plus alle Zeilen einer Person (Beträge in Cent). */
export function kontoLaden(id: string): Promise<ApiAntwort<MitarbeiterKonto>> {
  return apiAufruf<MitarbeiterKonto>(`/api/v1/einsatz/mitarbeiter/${encodeURIComponent(id)}/konto`);
}

/** Liste „Zu prüfen“ (dieselbe wie auf der Seite Geld). */
export function prueflisteLaden(): Promise<ApiAntwort<LohnPruefung[]>> {
  return apiAufruf<LohnPruefung[]>("/api/v1/geld/pruefen");
}

export function abwesenheitenLaden(id: string): Promise<ApiAntwort<Abwesenheit[]>> {
  return apiAufruf<Abwesenheit[]>(`/api/v1/einsatz/mitarbeiter/${encodeURIComponent(id)}/abwesenheiten`);
}

export function abwesenheitAnlegen(
  id: string,
  e: { von: string; bis: string; art: AbwesenheitArt; notiz: string | null },
): Promise<ApiAntwort<Abwesenheit>> {
  return apiAufruf<Abwesenheit>(`/api/v1/einsatz/mitarbeiter/${encodeURIComponent(id)}/abwesenheiten`, jsonAufruf("POST", e));
}

export function abwesenheitLoeschen(id: string): Promise<ApiAntwort<{ id: string }>> {
  return apiAufruf<{ id: string }>(`/api/v1/einsatz/abwesenheiten/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Kapazität der nächsten Tage aus dem Plan (eine Quelle mit Plan und Termin-Dialog). */
export async function kapazitaetLaden(von: string, bis: string): Promise<ApiAntwort<KapazitaetTag[]>> {
  const r = await apiAufruf<PlanAntwort>(`/api/v1/plan?von=${von}&bis=${bis}`);
  return r.ok ? { ok: true, data: r.data.kapazitaet ?? [] } : r;
}

/** Crew-Link einer Person (Crew-Portal). */
export interface CrewLinkAnsicht {
  url: string;
  createdAt: string;
  revokedAt: string | null;
  lastSeenAt: string | null;
  viewCount: number;
  aktiv: boolean;
}

const crewLinkPfad = (id: string) => `/api/v1/employees/${encodeURIComponent(id)}/crew-link`;

export function crewLinkLaden(id: string): Promise<ApiAntwort<CrewLinkAnsicht | null>> {
  return apiAufruf<CrewLinkAnsicht | null>(crewLinkPfad(id));
}

export function crewLinkAnlegen(id: string): Promise<ApiAntwort<CrewLinkAnsicht>> {
  return apiAufruf<CrewLinkAnsicht>(crewLinkPfad(id), { method: "POST" });
}

export function crewLinkErneuern(id: string): Promise<ApiAntwort<CrewLinkAnsicht>> {
  return apiAufruf<CrewLinkAnsicht>(crewLinkPfad(id), jsonAufruf("PATCH", { neu: true }));
}

export function crewLinkSperren(id: string): Promise<ApiAntwort<CrewLinkAnsicht | null>> {
  return apiAufruf<CrewLinkAnsicht | null>(crewLinkPfad(id), { method: "DELETE" });
}

/** Link per WhatsApp schicken (Absender Rümpeltürken); legt ihn bei Bedarf an. */
export function crewLinkSenden(id: string): Promise<ApiAntwort<{ an: string; link: CrewLinkAnsicht }>> {
  return apiAufruf<{ an: string; link: CrewLinkAnsicht }>(`${crewLinkPfad(id)}/senden`, { method: "POST" });
}
