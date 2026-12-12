/**
 * Ansichtsmodell der Kalkulationsseite (Plan 4, Task 3). Der Server baut es
 * aus der gespeicherten Version (`ansichtAus`), die Seite zeigt es nur an.
 * Reine Typen und reine Funktionen, ohne Server-Importe: die Oberfläche
 * importiert diese Datei.
 */
import { preisHashMitStunden } from "@/lib/stunden-preis-hash";
import {
  anzahlungPasst,
  kernBefund,
  PLAN5_FEHLER_TEXT,
  preisHash,
  verwaisteZeilenUebersteuerungen,
  wahlPreis,
  type KernBefund,
  type KvErzeugung,
  type NeueUebersteuerungsArt,
  type Plan5Schalter,
  type TagesSlot,
  type VerwaisteUebersteuerung,
  type VersionsPreise,
} from "@/lib/angebot-wahl";
import type { VersionsZeile } from "@/services/kalkulation-versionen";
import type { RechnerErgebnis } from "@/services/rechner/client";
import type { RechnerAnfrage } from "@/services/rechner/eingabe";
import { kvBausteine, strasseAus, aufzaehlen, type HebelArt } from "@/services/rechner/kv-posten";
import { MARGE_HART_MIN_PROZENT, MARGE_MAX_PROZENT, MARGE_MIN_PROZENT, margeAusPreisUndKosten, margeWarnung, preisBeiMarge } from "@/services/rechner/marge";
import { angebotsUebernahme } from "@/services/rechner/uebernahme";
import {
  ENTRUEMPELUNG_PREISE,
  istZuschlagKey,
  istZuschlagSchalter,
  rohVorGutschrift,
  ZUSCHLAG_LABEL,
  ZUSCHLAG_REQUEST,
  type ZuschlagKey,
} from "@/lib/entruempelung-zuschlaege";
import { postenJeWahl } from "@/services/rechner/wahl-posten";
import {
  arbeitsstundenSchaetzung,
  einsatzAus,
  ergebnisMitEinsatz,
  fahrzeugWahl,
  type EinsatzFest,
} from "./einsatz-fest";
import { datumKurz, euroText, tagKurz, uhrzeitKurz, volumenText } from "./anzeige";
import { umzugsgutZustaendigkeit } from "./umzugsgut-zustaendigkeit";
import {
  hauptPostenAus,
  kundenPreiseAus,
  kundenPreiseOhnePosten,
  einrechnenAus,
  festpreisAus,
  kvDarstellungAus,
  PAKETE_TEXT,
  PLAN5_ARTEN,
  sperrBefund,
  tagespreisAnpassung,
  STUNDEN_TEXT,
  versionsPreiseAusZeile,
  wirksameUebersteuerungen,
  type SperrRegel,
  eingabeSchluessel,
  type GrundlageKey,
  type PositionWert,
  type MontageWert,
  type Herkunft,
  type Uebersteuerung,
  type UebersteuerungsArt,
} from "./kalkulation-versionen";
import type { ZeitpostenVorlage } from "./zeitposten";
import {
  annahmenKasten,
  schaetzungWarnung,
  teamAbweichungText,
  fahrtAnsicht,
  fahrtUnterzeilen,
  adressenZumSperren,
  fehlendeAdressen,
  positionenOhneKatalog,
  teamGrund,
  type AdressInfo,
  type FahrtAnsicht,
} from "./kalkulation-annahmen";
import { ORT_STRECKE_TEXT, UNTER_SELBSTKOSTEN_TEXT, type AnnahmenKasten, type PositionOhneKatalog } from "./kalkulation-p15";
import { ortsPaar } from "./ortsstrecke";
import { inventarListe, type InventarListe } from "./kalkulation-inventar";

export type GrundlageFeldTyp = "zahl" | "ganzzahl" | "aufzug" | "ja_nein" | "datum" | "leistung";

export interface GrundlageFeld {
  key: GrundlageKey;
  label: string;
  typ: GrundlageFeldTyp;
  wert: unknown;
  /** Plan 15: was der Rechner ohne Eingabe nimmt („30 min, geschätzt“) */
  platzhalter?: string;
}

export interface GrundlageAnsichtZeile {
  /** "volumen" | "beladen" | "entladen" | "halteverbot" | "kartons" | "montage" | "team" | "termin" */
  key: string;
  label: string;
  wert: string;
  herkunft: { art: Herkunft | "BOT"; text: string }[];
  warum: string | null;
  bearbeitet: { von: string; am: string; grund: string } | null;
  /** Leer = nicht direkt bearbeitbar (Montage: über Zeitposten). */
  felder: GrundlageFeld[];
  /** Plan 15: Beladen und Entladen tragen die Adresse mit Herkunft (Lead, Chat, fehlt). */
  adresse?: AdressInfo & { amText: string | null };
}

export interface GrundlageAnsicht {
  fotos: { id: string; url: string; treffer: { name: string; volumenCbm: number | null }[] }[];
  fotosGesamt: number;
  zeilen: GrundlageAnsichtZeile[];
  adressen: { beladen: string | null; entladen: string | null };
  /** Plan 15 (Bauteile 3, 14): Positionen ohne Katalogtreffer mit Korrektur dieser Version */
  positionenOhneKatalog: PositionOhneKatalog[];
  /** Plan 15 (Bauteil 14): Inventarliste mit dem, was der Rechner je Teil angenommen hat */
  inventar: InventarListe;
}

export interface SelbstkostenUnterzeile {
  key: string;
  label: string;
  formel: string | null;
  /** Fertiger Anzeigewert, z. B. "15,8 h" oder "120 €" */
  wert: string;
  uebersteuert: boolean;
}

export interface SelbstkostenGruppe {
  key: string;
  /** Schlüssel der Rechner-Kostenzeile der Hauptzeile (`art: "zeile"`); null bei Summengruppen (Material, Weitere), dort nur die Unterzeilen. */
  postenKey: string | null;
  /** Betrag und Bezeichnung der Hauptzeile selbst (nicht die Gruppensumme): das zeigt der Anpassungs-Dialog; null bei Summengruppen. */
  postenBetragCent: number | null;
  postenLabel: string | null;
  label: string;
  formel: string | null;
  betragCent: number;
  uebersteuert: boolean;
  unterzeilen: SelbstkostenUnterzeile[];
}

/** Formular „Einsatz fest vorgeben“ unter den Arbeitsstunden. */
export interface EinsatzFormular {
  aktiv: boolean;
  personen: number;
  stunden: number;
  tage: number;
  puffer: boolean;
  /** Gewählte Gruppenschlüssel. */
  fahrzeuge: string[];
  wahl: { key: string; name: string }[];
  /** Arbeitsstunden des Rechners sind nur eine Schätzung. */
  schaetzung: string | null;
  /** Der Rechner will mehr Leute. Nur ein Hinweis. */
  hinweis: string | null;
  satzArbeit: number | null;
}

export interface SelbstkostenAnsicht {
  gruppen: SelbstkostenGruppe[];
  /** Plan 15 (Bauteile 9, 12): Fahrt je Strecke für Unterzeilen und Routen-Popup; null ohne neuen Rechner. */
  fahrt: FahrtAnsicht | null;
  zwischensummeCent: number;
  gemeinkosten: { prozent: number; betragCent: number } | null;
  versicherungCent: number | null;
  selbstkostenCent: number;
  tarifText: string | null;
  einsatz: EinsatzFormular | null;
}

export interface MargeAnsicht {
  vorschlagProzent: number | null;
  gewaehltProzent: number | null;
  gewaehltVon: string | null;
  gruende: { text: string; punkte: number }[];
  min: 30;
  max: 60;
  rundungEur: number;
  selbstkostenEur: number;
  /** Warnung, wenn die gewählte Marge außerhalb 30 bis 60 % liegt (erlaubt seit 18.11.). */
  warnung?: string | null;
  /** Gesetzter Festpreis in Euro. Die angezeigte Marge ist daraus abgeleitet. */
  festpreisEur?: number;
  /** Mindestpreis des Rechners, für die Warnung unter der direkten Preiseingabe. */
  mindestpreisEur?: number | null;
}

export interface PreisAnsicht {
  /** "Preis = 1.533 € ÷ (1 − 0,38)" */
  formel: string;
  /** Selbstkosten ÷ (1 − Marge/100) als Text, nur Anzeige */
  preisRohText: string | null;
  gerundetCent: number | null;
  gewinnCent: number | null;
  listenpreisCent: number | null;
  spanne: { vonCent: number; bisCent: number } | null;
  /** Der angezeigte Preis ist ein Festpreis und bleibt bei Team- und Kostenänderungen stehen. */
  festpreis: boolean;
  /** Unter dem Mindestpreis des Rechners. */
  mindestpreisWarnung: string | null;
  /** Obergrenze einer Schätzung, mit den Annahmen, die gerade zutreffen. */
  schaetzungHinweis: string | null;
}

export interface KvAnsicht {
  /** `hebel`: Plan 15 (Bauteil 6), Hebel des Postens für „×“; null beim Kern und bei weiteren Leistungen. */
  posten: { text: string; betragCent: number; herkunft: string; hebel?: HebelArt | null }[];
  summeCent: number;
  /** true = Entwurf (aus angebotsUebernahme), false = gesperrte kvItems */
  vorschau: boolean;
  /** true bei Spanne: Summe ist die Obergrenze */
  obergrenze: boolean;
}

export interface AnpassungAnsicht {
  id: string;
  /** Paket- und Tagespreis, Darstellung und Preismodus zeigt die Seite an Paket, Tag und KV (Plan 5b), nicht hier. */
  art: Exclude<UebersteuerungsArt, NeueUebersteuerungsArt>;
  key: string;
  /** "{Bezeichnung}: {Wert}" */
  text: string;
  /** Der Wert der Übersteuerung (Zahl, Text, ja/nein oder Posten), zum Vorbelegen beim Ändern. */
  wert: number | string | boolean | { bezeichnung: string; minuten?: number; betrag?: number } | null;
  von: string;
  am: string;
  grund: string;
}

export interface KalkulationsAnsicht {
  kopf: {
    name: string;
    strecke: string;
    termin: string | null;
    aktenLink: string;
    schritt: string;
    /** zweite Kopfzeile: "{Name}, {Art} {Strecke}, {Termin}" */
    unterzeile: string;
  };
  versionen: { version: number; status: "entwurf" | "gesperrt"; preisCent: number | null; aktiv: boolean; gesendet: string | null }[];
  version: {
    nummer: number;
    status: "entwurf" | "gesperrt";
    bearbeitbar: boolean;
    /** "v2 gesperrt · gesendet Di 04.11. 11:40" bzw. null beim Entwurf */
    gesperrtText: string | null;
    veraltet: boolean;
    /** Warum der Entwurf veraltet ist: "eingabe" (Lead oder Datum geändert, Neu rechnen hilft), "rechner" (Ergebnis ohne Montage-Echo, der Rechner ist noch nicht auf dem neuen Stand), null sonst. */
    veraltetGrund: "eingabe" | "rechner" | null;
    fehler: string | null;
    tarif: string | null;
    kvDokument: { id: string; fileName: string } | null;
    /** Gesperrt, ohne KV-Dokument und die neueste gesperrte Version: nur dann kann `POST …/kv` noch ein Dokument erzeugen. */
    kvErstellbar: boolean;
    /** Plan 5a: Zustand des VPS-KV einer gesperrten Version (Kottke); bei CRM-Renderer immer „keins“. */
    kvErzeugung: KvErzeugung;
    sperrbar: boolean;
    sperrGrund: string | null;
    /** "fest" | "stunden" */
    preisModus: "fest" | "stunden";
    /** Plan 5b: Sperren macht aus dem Stunden-KV der Quotation einen Festpreis; die Seite fragt nach (`modusWechselBestaetigt`). */
    modusWechsel?: boolean;
    renderer: "crm" | "vps";
    /** Plan 15 (Bauteil 5, Review I1): fehlende oder nur aus dem Chat stammende Adressen; `ausChat` = nur unbestätigt, nichts fehlt. */
    adresseFehlt: { beladen: boolean; entladen: boolean; ausChat?: boolean };
    /** Ort oder PLZ bekannt, Straße nicht. Ein Klick, die Strecke gilt von Ortsmitte zu Ortsmitte. */
    nurOrt?: boolean;
  };
  grundlage: GrundlageAnsicht;
  /** Plan 15 (Bauteil 15): „Pakete anbieten“ je Deal; null, wenn der Server ihn nicht geladen hat. */
  paketSchalter: PaketSchalterAnsicht | null;
  /** Plan 15 (Bauteil 1): Kasten „Damit hat der Rechner gerechnet“; null ohne Annahmen. */
  annahmen: AnnahmenKasten | null;
  selbstkosten: SelbstkostenAnsicht;
  marge: MargeAnsicht;
  preis: PreisAnsicht;
  kv: KvAnsicht | null;
  kvFehler: string | null;
  pakete: PaketAnsicht[];
  /** Plan 5b: Tagespreise der Version (leer ohne Termin-Dialog). */
  tage: TagAnsicht[];
  /** Plan 5b: Stunden-KV aus der Version (nur `preisModus` „stunden“ mit Rechner-Stunden). */
  stunden: StundenAnsicht | null;
  /** Plan 5b: Kern-Regel über die Posten der Standardwahl (Warnung bei „klein“, Sperre bei „negativ“). */
  kern: KernBefund | null;
  /** Plan 5b: `preisHash` der Version; die Seite schickt ihn beim Sperren als `erwartetPreisHash`. */
  preisHash: string | null;
  /** Plan 5b: Firmen-Schalter des Deals (ohne Schalter alles wie vor 5b). */
  schalter: Plan5Schalter;
  /** Plan 5b: Anpassung `kv_darstellung`: „ein_posten“ zeigt den KV als einen Posten. Gilt auch ohne Firmen-Schalter. */
  kvDarstellung: "posten" | "ein_posten";
  /** Vorgabe und gerechnete Teamgröße weichen ab. Intern, steht nicht im KV. */
  teamHinweis: string | null;
  /** Der Deal hat keine Betriebsfirma. Tagespreise und Pakete bleiben aus. */
  firmaFehlt: boolean;
  /** Link aufs alte Angebotsformular (Pakete, Stunden) */
  angebotsformularLink: string;
  anpassungen: AnpassungAnsicht[];
  /** Plan 5a: Zeilen-Anpassungen, deren Kostenzeile nach dem Neurechnen fehlt (blockieren das Sperren). */
  verwaist: VerwaistAnsicht[];
  zeitpostenVorlagen: { id: string; bezeichnung: string; minuten: number }[];
  /** KV-Editor: offene Konflikte im Stand des aktuellen KV; null, wenn das aktuelle KV keinen Stand hat. */
  kvEditor: { offeneKonflikte: number } | null;
}

/**
 * Verwaiste Anpassung mit Anzeigenamen (Plan 5a, Task E). Fahrzeug- und
 * Stations-IDs im Schlüssel sind UUIDs: Namen kommen nur aus dem aktuellen
 * Rechnerergebnis, die alte Station heißt „einer früheren Station“.
 */
export interface VerwaistAnsicht extends VerwaisteUebersteuerung {
  /** „Sprinter L, Miete an einer früheren Station: 120 €“ */
  text: string;
  /** Wert der Anpassung (Euro), null wenn keine Zahl */
  wert: number | null;
  /** je Kandidat „Sprinter L, Miete an Sixt Feuerbach“, Reihenfolge wie `kandidaten` */
  kandidatenText: string[];
  /** je Kandidat „Sixt Feuerbach“ bzw. „der aktuellen Station“ (für Rückfrage und Grund) */
  kandidatenStation: string[];
}

/** Plan 5b: ein Paket der Version, wie es die Kalkulationsseite zeigt. */
export interface PaketAnsicht {
  slug: string;
  name: string;
  /** wirksamer Preis (nach Paketpreis-Anpassung) */
  preisCent: number | null;
  hinweis: string | null;
  /** Rechnerpreis vor einer Anpassung; gleich `preisCent` ohne Anpassung. */
  rechnerPreisCent?: number | null;
  uebersteuert?: { betragCent: number; grund: string } | null;
  /** Harte Untergrenze für eine Anpassung: die Selbstkosten (0 % Marge, seit 18.11.). */
  untergrenzeCent?: number | null;
  /** Preis bei 30 % Marge: darunter ist eine Anpassung erlaubt, aber mit Warnung. */
  normalUntergrenzeCent?: number | null;
  hebel?: HebelArt[];
  kern?: KernBefund | null;
  /** Plan 5b: das empfohlene Paket des Deals (Standardwahl; Termin-Dialog zeigt dessen Preis je Tag). */
  empfohlen?: boolean;
}

/** Plan 5b: ein angebotener Tag der Version. */
export interface TagAnsicht {
  datum: string;
  /** „Sa 21.11.“ */
  text: string;
  feiertag: boolean;
  empfohlen: boolean;
  preisCent: number | null;
  rechnerPreisCent: number | null;
  uebersteuert: { betragCent: number; grund: string } | null;
  /** intern: Gründe der Marge an diesem Tag */
  gruende: { text: string; punkte: number }[];
  /** Preis je Paket-Slug an diesem Tag */
  paketPreiseCent: Record<string, number | null> | null;
  /** Eigens gesetzte Anpassung je Paket an diesem Tag (`<datum>:<slug>`), ohne den Paketpreis am Basistag. */
  paketUebersteuert?: Record<string, { betragCent: number; grund: string }>;
  slots: TagesSlot[];
  note: string | null;
}

/** Plan 5b: Stunden-KV der Version. */
export interface StundenAnsicht {
  helfer: number;
  transporter: number;
  stundenGeschaetzt: number;
  mindestStunden: number;
  satzHelferEur: number;
  satzTransporterEur: number;
  summeGeschaetztCent: number;
  mindestbetragCent: number;
  zusatzposten: { bezeichnung: string; betragCent: number }[];
}

// ─── Eingaben von `ansichtAus` ────────────────────────────────────────────────

/** Die Felder einer Zeile aus `deal_inventory_items`, die die Ansicht liest. */
/** Plan 15 (Bauteil 15): Schalter „Pakete anbieten“ (wie `PaketSchalter` im Dienst). */
export interface PaketSchalterAnsicht {
  firma: boolean;
  deal: "an" | "aus" | null;
  wirksam: boolean;
  pakete: { aktiv: number; basis: boolean };
}

export interface InventarZeile {
  /** Plan 15: Zeilen-ID und Größenklasse für die Inventarliste */
  id?: string;
  sizeClass?: string | null;
  name: string;
  quantity: number;
  moveFlag: boolean;
  source: "chat" | "foto" | "operator";
  photoAttachmentId: string | null;
  /** numeric aus der Datenbank (Text) */
  volumeCbmEstimate: string | number | null;
  dismantlingOwner: "company" | "customer" | "none";
  assemblyOwner: "company" | "customer" | "none";
}

/** Die Felder eines Anhangs aus `getAttachmentsForDeal`, die die Ansicht liest. */
export interface InboxAnhangZeile {
  id: string;
  mimeType: string;
  createdAt: Date | string;
  fileName?: string;
}

export interface AnsichtRest {
  alle: { version: number; status: "entwurf" | "gesperrt"; priceCents: number | null; sentAt?: Date | string | null }[];
  /** userId → Name */
  namen: Record<string, string>;
  /** `termin` als JJJJ-MM-TT (Lead), `art` als Wort („Umzug“) */
  deal: { name: string; art: string; strecke: string; termin: string | null; aktenLink: string };
  inventar: InventarZeile[];
  fotos: InboxAnhangZeile[];
  vorlagen: ZeitpostenVorlage[];
  angebot: { notes: string | null; isVariable: boolean; validUntil: string | null; depositRequiredCents?: number | null } | null;
  /** aus `entwurfVeraltet` (Server); bei gesperrten Versionen ignoriert */
  veraltet: boolean;
  kvDokument: { id: string; fileName: string } | null;
  jetzt: Date;
  hatPakete?: boolean;
  /** Paket-Slug → Anzeigename */
  paketNamen?: Record<string, string>;
  renderer?: "crm" | "vps";
  /** Plan 5a: aus `letzterKvJob` (Server); fehlt → „keins“. */
  kvErzeugung?: KvErzeugung;
  /** Plan 5b: Firmen-Schalter des Deals; fehlt → beide aus. */
  schalter?: Plan5Schalter;
  /** Plan 5b: Paketoptionen des Deals (Slug, Empfehlung), Reihenfolge wie im Portal. */
  paketOptionen?: { catalogueSlug: string | null; isRecommended: boolean }[];
  /** Plan 5b: Hebel je Paket-Slug aus dem Katalog der Firma. */
  paketHebel?: Record<string, HebelArt[]>;
  /** Plan 15 (Bauteil 15): Zustand „Pakete anbieten“ */
  paketSchalter?: PaketSchalterAnsicht;
  /** Plan 15: letzte Korrektur je Inventarzeile (Name, Zeit). */
  inventarKorrekturen?: Record<string, { von: string; am: string }>;
  /** KV-Editor (Aufgabe 3): offene Konflikte im Stand des aktuellen KV; null ohne Stand. */
  kvEditor?: { offeneKonflikte: number } | null;
  /** Plan 15: Herkunft der Adressen je Seite (Server). */
  adressen?: { beladen: AdressInfo; entladen: AdressInfo };
  /** true, wenn der Deal keine Betriebsfirma hat. */
  firmaFehlt?: boolean;
}

// ─── Anzeige ──────────────────────────────────────────────────────────────────

const KOMMA1 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const KOMMA2 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });
const KOMMA3 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 3 });
const GANZ = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 });

const cent = (eur: number) => Math.round(eur * 100);

/** „1.533 €“ (auf ganze Euro gerundet, nur Anzeige). */
export function euroGanzText(eur: number): string {
  return `${GANZ.format(Math.round(eur))} €`;
}

/** „19,5 h“ */
export function stundenText(h: number): string {
  return `${KOMMA1.format(h)} h`;
}

/** „20 min“, ab einer Stunde „1,5 h“. */
export function dauerText(minuten: number): string {
  return minuten < 60 ? `${GANZ.format(minuten)} min` : stundenText(minuten / 60);
}

/** 0 → „EG“, 0,5 → „Hochparterre“, 2 → „2. OG“, -1 → „1. UG“. */
export function etageText(etage: number): string {
  if (etage === 0) return "EG";
  if (etage === 0.5) return "Hochparterre";
  return etage < 0 ? `${KOMMA1.format(-etage)}. UG` : `${KOMMA1.format(etage)}. OG`;
}

export const AUFZUG_TEXT: Record<string, string> = { keiner: "kein Aufzug", klein: "kleiner Aufzug", gross: "großer Aufzug" };

/** „04.11. 10:48“ in Berlin. */
export function zeitpunktText(wert: Date | string): string {
  const iso = typeof wert === "string" ? wert : wert.toISOString();
  return `${datumKurz(iso)} ${uhrzeitKurz(iso)}`;
}

function personenText(n: number): string {
  return n === 1 ? "1 Person" : `${GANZ.format(n)} Personen`;
}

/** Vorgabe gegen die gerechnete Teamgröße. null, wenn beides gleich ist oder keine Vorgabe wirkt. */
function teamHinweisAusVersion(v: VersionsZeile): string | null {
  const u = wirksameUebersteuerungen(v.overrides ?? []).find((x) => x.art === "eingabe" && x.key === "team");
  return teamAbweichungText(typeof u?.wert === "number" ? u.wert : null, v.rechnerResult?.team?.groesse ?? null, v.rechnerResult?.team?.quelle);
}

function zahl(w: unknown): number | null {
  if (typeof w === "number") return Number.isFinite(w) ? w : null;
  if (typeof w === "string" && w.trim() !== "") {
    const n = Number(w.trim().replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function text(w: unknown): string | null {
  return typeof w === "string" && w.trim() !== "" ? w : null;
}

function vorname(name: string | undefined): string | null {
  const erster = (name ?? "").trim().split(/\s+/)[0];
  return erster ? erster : null;
}

/** Name für „von“: Agent „Bot“, Mensch Vorname. */
function autorName(autor: Uebersteuerung["autor"], namen: Record<string, string>): string {
  if (autor.quelle === "agent") return "Bot";
  return (autor.userId ? vorname(namen[autor.userId]) : null) ?? "Unbekannt";
}

type HerkunftEintrag = GrundlageAnsichtZeile["herkunft"][number];

function herkunftEintrag(art: Herkunft, u: Uebersteuerung | undefined, namen: Record<string, string>): HerkunftEintrag {
  if (art !== "MANUELL" || !u) return { art, text: art };
  if (u.autor.quelle === "agent") return { art: "BOT", text: "BOT" };
  const name = u.autor.userId ? vorname(namen[u.autor.userId]) : null;
  return { art: "MANUELL", text: name ? name.toLocaleUpperCase("de-DE") : "MANUELL" };
}

/** „Kunde“, „Standard“, „Dario“, „Bot“ (für Sätze wie „Tragweg 25 m (Kunde)“). */
function herkunftWort(h: HerkunftEintrag): string {
  const t = h.text.toLocaleLowerCase("de-DE");
  return t.charAt(0).toLocaleUpperCase("de-DE") + t.slice(1);
}

function eindeutig(xs: HerkunftEintrag[]): HerkunftEintrag[] {
  const gesehen = new Set<string>();
  return xs.filter((h) => {
    const k = `${h.art}\u0000${h.text}`;
    if (gesehen.has(k)) return false;
    gesehen.add(k);
    return true;
  });
}

const normName = (s: string) => s.trim().toLocaleLowerCase("de-DE");

// ─── Grundlage ────────────────────────────────────────────────────────────────

const FOTOS_MAX = 14;

const GRUNDLAGE_LABEL: Record<GrundlageKey, string> = {
  volumen: "Volumen",
  "beladen.etage": "Etage beim Beladen",
  "beladen.aufzug": "Aufzug beim Beladen",
  "beladen.tragweg": "Tragweg beim Beladen",
  "entladen.etage": "Etage beim Entladen",
  "entladen.aufzug": "Aufzug beim Entladen",
  "entladen.tragweg": "Tragweg beim Entladen",
  "halteverbot.beladen": "Halteverbot beim Beladen",
  "halteverbot.entladen": "Halteverbot beim Entladen",
  umzugskartons: "Umzugskartons (packt der Kunde)",
  einpacken: "Einpackservice (wir packen)",
  zimmer: "Zimmer",
  wohnflaeche: "Wohnfläche",
  "fahrt.anfahrt_min": "Anfahrt Station → Beladen in min",
  "fahrt.anfahrt_km": "Anfahrt in km",
  "fahrt.strecke_min": "Weg Beladen → Entladen in min",
  "fahrt.strecke_km": "Weg Beladen → Entladen in km",
  "fahrt.rueckfahrt_min": "Rückfahrt zur Station in min",
  "fahrt.rueckfahrt_km": "Rückfahrt in km",
  "hebel.montage": "Montage",
  "hebel.kueche": "Küche",
  team: "Team",
  termin: "Termin",
  anfahrt_team: "Anfahrt Team",
  station: "Station",
  fahrzeugklasse: "Fahrzeugklasse",
  leistung: "Leistung",
  "kueche.meter": "Küchenzeile (Unterschränke) in m",
  "kueche.meter_oben": "Oberschränke in m",
  "kueche.abbau": "Alte Küche abbauen",
  "kueche.aufbau": "Küche aufbauen",
  "kueche.hochtragen": "Zum Einbauort hochtragen",
  "kueche.mitnehmen": "Küche mitnehmen",
  ...ZUSCHLAG_LABEL,
};

export const LEISTUNG_TEXT: Record<string, string> = {
  umzug: "Umzug",
  kuechenmontage: "Küchenmontage",
  entruempelung: "Entrümpelung",
  transport: "Transport",
};

/** Anzeigewert eines Grundlage-Feldes („2. OG“, „kein Aufzug“, „25 m“, „ja“). */
function grundlageWertText(key: GrundlageKey, wert: unknown): string {
  if (wert === null || wert === undefined) return "offen";
  switch (key) {
    case "volumen": {
      const n = zahl(wert);
      return n === null ? String(wert) : volumenText(n);
    }
    case "beladen.etage":
    case "entladen.etage": {
      const n = zahl(wert);
      return n === null ? String(wert) : etageText(n);
    }
    case "beladen.aufzug":
    case "entladen.aufzug":
      return AUFZUG_TEXT[String(wert)] ?? String(wert);
    case "beladen.tragweg":
    case "entladen.tragweg": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${KOMMA1.format(n)} m`;
    }
    case "halteverbot.beladen":
    case "halteverbot.entladen":
      return wert === true ? "ja" : "nein";
    case "umzugskartons":
    case "einpacken": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${GANZ.format(n)} Stück`;
    }
    case "zimmer": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${KOMMA1.format(n)} Zimmer`;
    }
    case "wohnflaeche": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${GANZ.format(n)} m²`;
    }
    case "fahrt.anfahrt_min":
    case "fahrt.strecke_min":
    case "fahrt.rueckfahrt_min": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${GANZ.format(n)} min`;
    }
    case "fahrt.anfahrt_km":
    case "fahrt.strecke_km":
    case "fahrt.rueckfahrt_km": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${KOMMA1.format(n)} km`;
    }
    case "hebel.montage":
    case "hebel.kueche":
      return wert === false ? "aus" : "an";
    case "team": {
      const n = zahl(wert);
      return n === null ? String(wert) : personenText(n);
    }
    case "termin":
      return typeof wert === "string" && /^\d{4}-\d{2}-\d{2}$/.test(wert) ? tagKurz(wert) : String(wert);
    case "anfahrt_team": {
      const n = zahl(wert);
      return n === null ? String(wert) : euroText(cent(n));
    }
    case "station":
    case "fahrzeugklasse":
      return String(wert);
    case "leistung":
      return LEISTUNG_TEXT[String(wert)] ?? String(wert);
    case "kueche.meter":
    case "kueche.meter_oben": {
      const n = zahl(wert);
      return n === null ? String(wert) : `${KOMMA1.format(n)} m`;
    }
    case "kueche.abbau":
    case "kueche.aufbau":
    case "kueche.hochtragen":
    case "kueche.mitnehmen":
      return wert === true ? "ja" : "nein";
    default:
      return istZuschlagKey(key) ? zuschlagWertText(key, wert) : String(wert);
  }
}

function zuschlagWertText(key: ZuschlagKey, wert: unknown): string {
  if (istZuschlagSchalter(key)) return wert === true ? "an" : "aus";
  const n = zahl(wert);
  if (n === null) return String(wert);
  if (key.startsWith("preis.") || key === "wertanrechnung.betrag") return euroText(cent(n));
  if (key.endsWith(".qm")) return `${KOMMA1.format(n)} m²`;
  if (key === "trageweg.stockwerke") return `${GANZ.format(n)} ${n === 1 ? "Stockwerk" : "Stockwerke"}`;
  return `${GANZ.format(n)} Stück`;
}

interface GrundlageKontext {
  wert: (key: GrundlageKey) => string | number | boolean | null;
  herkunft: (key: GrundlageKey) => HerkunftEintrag;
  bearbeitet: (keys: GrundlageKey[]) => GrundlageAnsichtZeile["bearbeitet"];
}

function grundlageKontext(v: VersionsZeile, namen: Record<string, string>): GrundlageKontext {
  // Gespeicherte Grundlage vor Plan 15: `kartons` war der Einpackservice (aus dem Lead).
  const inputs = new Map((v.inputs ?? []).map((z) => [(z.key as string) === "kartons" ? "einpacken" : z.key, z]));
  const eingaben = new Map<string, Uebersteuerung>();
  for (const u of wirksameUebersteuerungen(v.overrides ?? [])) {
    // Altschlüssel `kartons` (bis Plan 15 Einpackservice) gilt als Umzugskartons.
    // Review M4: in gesperrten Versionen war `kartons` der Einpackservice (so wurde gerechnet).
    const key = v.status === "gesperrt" && u.key === "kartons" ? "einpacken" : eingabeSchluessel(u.key);
    if (u.art === "eingabe" && typeof u.wert !== "object") eingaben.set(key, u);
  }
  return {
    // Eine wirksame Übersteuerung gewinnt, auch wenn die letzte Rechnung sie noch nicht kennt.
    wert: (key) => {
      const u = eingaben.get(key);
      if (u) return u.wert as string | number | boolean;
      return inputs.get(key)?.wert ?? null;
    },
    herkunft: (key) => {
      const u = eingaben.get(key);
      if (u) return herkunftEintrag("MANUELL", u, namen);
      return herkunftEintrag(inputs.get(key)?.herkunft ?? "STANDARD", undefined, namen);
    },
    bearbeitet: (keys) => {
      const letzte = keys
        .map((k) => eingaben.get(k))
        .filter((u): u is Uebersteuerung => !!u)
        .sort((a, b) => b.zeit.localeCompare(a.zeit))[0];
      return letzte ? { von: autorName(letzte.autor, namen), am: zeitpunktText(letzte.zeit), grund: letzte.grund } : null;
    },
  };
}

function feld(key: GrundlageKey, label: string, typ: GrundlageFeldTyp, k: GrundlageKontext): GrundlageFeld {
  return { key, label, typ, wert: k.wert(key) };
}

function seitenZeile(
  seite: "beladen" | "entladen",
  adresse: string | null,
  k: GrundlageKontext,
  info?: AdressInfo
): GrundlageAnsichtZeile {
  const etageKey = `${seite}.etage` as GrundlageKey;
  const aufzugKey = `${seite}.aufzug` as GrundlageKey;
  const tragwegKey = `${seite}.tragweg` as GrundlageKey;
  const etage = zahl(k.wert(etageKey));
  const aufzug = text(k.wert(aufzugKey));
  const teile = [etage !== null ? etageText(etage) : null, aufzug ? AUFZUG_TEXT[aufzug] ?? aufzug : null].filter(
    (t): t is string => t !== null
  );
  const tragweg = zahl(k.wert(tragwegKey));
  const tragwegHerkunft = k.herkunft(tragwegKey);
  const herkunft = [k.herkunft(etageKey), k.herkunft(aufzugKey)];
  if (tragwegHerkunft.art === "MANUELL" || tragwegHerkunft.art === "BOT") herkunft.push(tragwegHerkunft);
  const strasse = strasseAus(adresse);
  const adressMarke: HerkunftEintrag[] = !info
    ? []
    : info.quelle === "chat"
      ? [{ art: "CHAT", text: "CHAT, unbestätigt" }]
      : info.quelle === "fehlt"
        ? [{ art: "STANDARD", text: "ADRESSE FEHLT" }]
        : info.gesetzt
          ? [{ art: "MANUELL", text: info.gesetzt.von.toLocaleUpperCase("de-DE") }]
          : [];
  return {
    key: seite,
    label: `${seite === "beladen" ? "Beladen" : "Entladen"}${strasse ? ` · ${strasse}` : info?.text ? ` · ${info.text}` : ""}`,
    wert: teile.length > 0 ? teile.join(", ") : "keine Angaben",
    herkunft: eindeutig([...adressMarke, ...herkunft]),
    ...(info ? { adresse: { ...info, amText: info.gesetzt ? zeitpunktText(info.gesetzt.am) : null } } : {}),
    warum: tragweg === null ? "Tragweg Standard des Rechners" : `Tragweg ${KOMMA1.format(tragweg)} m (${herkunftWort(tragwegHerkunft)})`,
    bearbeitet: k.bearbeitet([etageKey, aufzugKey, tragwegKey]),
    felder: [
      feld(etageKey, "Etage", "zahl", k),
      feld(aufzugKey, "Aufzug", "aufzug", k),
      feld(tragwegKey, "Tragweg in m", "zahl", k),
    ],
  };
}

/**
 * Küche (Inhaber 19.11.): Zeile „Leistung“ ganz oben (Umzug, Küchenmontage, Entrümpelung umstellbar)
 * und eine Zeile „Küche“ mit Metern Unter- und Oberschränke. Bei Küchenmontage gibt es nur den
 * Einbauort: keine Entladen-, Volumen-, Karton- oder Einpackzeile, Halteverbot nur am Einbauort.
 */
function leistungUndKueche(zeilen: GrundlageAnsichtZeile[], k: GrundlageKontext): void {
  const leistung = text(k.wert("leistung")) ?? "umzug";
  const istKueche = leistung === "kuechenmontage";
  zeilen.unshift({
    key: "leistung",
    label: "Leistung",
    wert: LEISTUNG_TEXT[leistung] ?? leistung,
    herkunft: [k.herkunft("leistung")],
    warum: istKueche ? "Preis nach Küchenmetern, ein Ort (Einbauort)" : null,
    bearbeitet: k.bearbeitet(["leistung"]),
    felder: [feld("leistung", "Leistung", "leistung", k)],
  });
  if (leistung === "entruempelung") {
    zeilen.push(zuschlagZeile(k));
    return;
  }

  const meter = zahl(k.wert("kueche.meter"));
  const oben = zahl(k.wert("kueche.meter_oben"));
  const ja = (key: GrundlageKey) => k.wert(key) === true;
  const mitnehmen = ja("kueche.mitnehmen");
  const metertext = [
    meter !== null && meter > 0 ? `${KOMMA1.format(meter)} m Zeile` : null,
    oben !== null && oben > 0 ? `${KOMMA1.format(oben)} m Oberschränke` : null,
  ].filter(Boolean);
  const arbeiten = [
    ja("kueche.abbau") ? "Abbau" : null,
    mitnehmen && !istKueche ? "Transport" : null,
    ja("kueche.aufbau") ? "Aufbau" : null,
    istKueche && ja("kueche.hochtragen") ? "Hochtragen" : null,
  ].filter(Boolean);
  const schluessel: GrundlageKey[] = istKueche
    ? ["kueche.meter", "kueche.meter_oben", "kueche.abbau", "kueche.aufbau", "kueche.hochtragen"]
    : ["kueche.mitnehmen", "kueche.meter", "kueche.meter_oben", "kueche.abbau", "kueche.aufbau"];
  const gebucht = istKueche || mitnehmen || ja("kueche.abbau") || ja("kueche.aufbau");
  const kuecheZeile: GrundlageAnsichtZeile = {
    key: "kueche",
    label: "Küche",
    wert: !gebucht ? "keine" : metertext.length > 0 ? metertext.join(" + ") : "Meter fehlen",
    herkunft: eindeutig(schluessel.map((key) => k.herkunft(key))),
    warum: gebucht ? (metertext.length === 0 ? "Ohne Meter rechnet der Rechner keine Küche." : arbeiten.join(", ") || null) : null,
    bearbeitet: k.bearbeitet(schluessel),
    felder: schluessel.map((key) =>
      feld(key, GRUNDLAGE_LABEL[key], key === "kueche.meter" || key === "kueche.meter_oben" ? "zahl" : "ja_nein", k)
    ),
  };
  if (!istKueche) {
    // Umzug: Küche nach der Montage (gehört zu Abbau und Aufbau).
    const nachMontage = zeilen.findIndex((z) => z.key === "montage");
    zeilen.splice(nachMontage >= 0 ? nachMontage + 1 : zeilen.length, 0, kuecheZeile);
    return;
  }
  // Küchenmontage: Einbauort statt Beladen, alles zum Ziel und zum Umzugsgut weg.
  const weg = new Set(["volumen", "wohnung", "entladen", "umzugskartons", "einpacken", "montage"]);
  for (let i = zeilen.length - 1; i >= 0; i--) if (weg.has(zeilen[i].key)) zeilen.splice(i, 1);
  const ort = zeilen.find((z) => z.key === "beladen");
  if (ort) ort.label = ort.label.replace(/^Beladen/, "Einbauort");
  const hv = zeilen.find((z) => z.key === "halteverbot");
  if (hv) {
    hv.wert = k.wert("halteverbot.beladen") === true ? "am Einbauort" : "keins";
    hv.felder = hv.felder.filter((f) => f.key === "halteverbot.beladen").map((f) => ({ ...f, label: "am Einbauort" }));
  }
  zeilen.splice(1, 0, kuecheZeile);
}

const PREIS_STANDARD: Partial<Record<ZuschlagKey, number>> = {
  "preis.sondermuell": ENTRUEMPELUNG_PREISE.sondermuellStueck,
  "preis.sondermuell_pauschale": ENTRUEMPELUNG_PREISE.sondermuellPauschale,
  "preis.elektro": ENTRUEMPELUNG_PREISE.elektroStueck,
  "preis.bereich": ENTRUEMPELUNG_PREISE.bereich,
  "preis.trageweg": ENTRUEMPELUNG_PREISE.trageweg,
  "preis.besenrein": ENTRUEMPELUNG_PREISE.besenreinPauschale,
  "preis.besenrein_qm": ENTRUEMPELUNG_PREISE.besenreinQm,
  "preis.boden": ENTRUEMPELUNG_PREISE.bodenQm,
};

function zuschlagTyp(key: ZuschlagKey): GrundlageFeldTyp {
  if (istZuschlagSchalter(key)) return "ja_nein";
  if (key === "sondermuell.stueck" || key === "elektro.stueck" || key === "trageweg.stockwerke") return "ganzzahl";
  return "zahl";
}

function zuschlagPlatzhalter(key: ZuschlagKey, k: GrundlageKontext): string | undefined {
  const standard = PREIS_STANDARD[key];
  if (standard !== undefined) return euroText(cent(standard));
  if (key === "trageweg.stockwerke") {
    const etage = zahl(k.wert("beladen.etage"));
    const aufzug = k.wert("beladen.aufzug");
    const ohne = typeof aufzug !== "string" || aufzug === "" || aufzug === "keiner";
    if (etage !== null && etage > 0 && ohne) return `aus Etage: ${Math.ceil(etage - 1e-9)}`;
    return "0";
  }
  if (!istZuschlagSchalter(key)) return "0";
  return undefined;
}

function zuschlagZeile(k: GrundlageKontext): GrundlageAnsichtZeile {
  const keys = Object.keys(ZUSCHLAG_REQUEST) as ZuschlagKey[];
  const an = keys.filter((key) => istZuschlagSchalter(key) && k.wert(key) === true);
  return {
    key: "zuschlaege",
    label: "Zuschläge",
    wert: an.length === 0 ? "keine" : an.map((key) => ZUSCHLAG_LABEL[key]).join(", "),
    herkunft: eindeutig(keys.map((key) => k.herkunft(key))),
    warum: "Eigene Positionen im Festpreis. Die Wertanrechnung mindert die Summe, nie unter 0.",
    bearbeitet: k.bearbeitet(keys),
    felder: keys.map((key) => {
      const platz = zuschlagPlatzhalter(key, k);
      return { ...feld(key, ZUSCHLAG_LABEL[key], zuschlagTyp(key), k), ...(platz ? { platzhalter: platz } : {}) };
    }),
  };
}

function grundlageAnsicht(v: VersionsZeile, rest: AnsichtRest): GrundlageAnsicht {
  const k = grundlageKontext(v, rest.namen);
  const e = v.rechnerResult;
  const anfrage = v.rechnerRequest ?? {};
  const mitnehmen = rest.inventar.filter((i) => i.moveFlag && i.quantity > 0);

  // Volumen: Herkunft aus dem Inventar (Foto, Chat), sonst aus der Grundlage.
  const volumenHerkunft = ((): HerkunftEintrag[] => {
    const h = k.herkunft("volumen");
    if (h.art === "MANUELL" || h.art === "BOT") return [h];
    const quellen = new Set(mitnehmen.map((i) => i.source));
    const aus: HerkunftEintrag[] = [];
    if (quellen.has("foto")) aus.push({ art: "FOTO", text: "FOTO" });
    if (quellen.has("chat")) aus.push({ art: "CHAT", text: "CHAT" });
    if (aus.length === 0 && quellen.has("operator")) aus.push({ art: "MANUELL", text: "MANUELL" });
    return aus.length > 0 ? aus : [h];
  })();
  const teile = mitnehmen.reduce((s, i) => s + i.quantity, 0);
  const volumen = zahl(k.wert("volumen"));

  const hvBeladen = k.wert("halteverbot.beladen") === true;
  const hvEntladen = k.wert("halteverbot.entladen") === true;
  const umzugskartons = zahl(k.wert("umzugskartons"));
  const einpackenWert = zahl(k.wert("einpacken"));

  // Montage: zerlegte Positionen des Rechners; Eigentümer im Inventar = von Hand festgelegt.
  const positionen = e?.positionen ?? [];
  const zerlegt = [...new Set(positionen.filter((p) => p.zerlegt).map((p) => p.name.trim()).filter(Boolean))];
  const firmaBaut = new Set(
    mitnehmen.filter((i) => i.dismantlingOwner === "company" || i.assemblyOwner === "company").map((i) => normName(i.name))
  );
  const montageWahl = wirksameUebersteuerungen(v.overrides ?? []).some((u) => u.art === "montage");
  const eigentuemer = montageWahl || mitnehmen.some((i) => i.dismantlingOwner !== "none" || i.assemblyOwner !== "none");
  // Wer baut ab und auf (KV-Meldung 10.11.): wie die Umzugsgutliste, aus Anfrage und Ergebnis.
  const traeger = umzugsgutZustaendigkeit(
    zerlegt.map((name) => ({ name, dismantlingOwner: "none", assemblyOwner: "none" })),
    e ? { anfrage, ergebnis: e } : null
  );
  const wirMontage = zerlegt.filter((_, i) => traeger[i]?.dismantling === "company" || traeger[i]?.assembly === "company");
  const kundeMontage = zerlegt.filter((n, i) => !wirMontage.includes(n) && (traeger[i]?.dismantling === "customer" || traeger[i]?.assembly === "customer"));
  const ohneKatalog = positionen.filter((p) => p.ungeprueft && (p.zerlegt || firmaBaut.has(normName(p.name)))).length;

  const teamHinweis = teamHinweisAusVersion(v);
  const teamVorgabe = zahl(k.wert("team"));
  const team = teamHinweis && e?.team?.groesse != null ? e.team.groesse : teamVorgabe;
  const einsatz = einsatzAus(v.overrides ?? []);
  const einsatzNamen = einsatz
    ? fahrzeugWahl(e).filter((g) => einsatz.fahrzeuge.some((f) => f === g.key || f === g.name)).map((g) => g.name)
    : [];
  const einsatzHinweis =
    einsatz && e?.team && e.team.groesse !== einsatz.personen
      ? `${teamGrund(e) ?? `Rechner rechnet ${GANZ.format(e.team.groesse)} Personen`}. Nicht verwendet.`
      : null;
  const option = e?.fahrzeugoptionen?.find((o) => o.id === e.empfehlungOptionId) ?? null;
  const termin = text(k.wert("termin"));

  const zeilen: GrundlageAnsichtZeile[] = [
    {
      key: "volumen",
      label: "Volumen",
      wert: volumen === null ? "offen" : volumenText(volumen),
      herkunft: volumenHerkunft,
      warum: teile > 0 ? `${GANZ.format(teile)} ${teile === 1 ? "Teil" : "Teile"} erkannt` : null,
      bearbeitet: k.bearbeitet(["volumen"]),
      felder: [feld("volumen", "Volumen in m³", "zahl", k)],
    },
    {
      key: "wohnung",
      label: "Wohnung",
      wert:
        [zahl(k.wert("zimmer")) !== null ? grundlageWertText("zimmer", k.wert("zimmer")) : null, zahl(k.wert("wohnflaeche")) !== null ? grundlageWertText("wohnflaeche", k.wert("wohnflaeche")) : null]
          .filter(Boolean)
          .join(", ") || "offen",
      herkunft: eindeutig([k.herkunft("zimmer"), k.herkunft("wohnflaeche")]),
      warum: e?.kartonSchaetzung ? `${GANZ.format(e.kartonSchaetzung.kartonzahl)} Kartons aus der Wohnfläche geschätzt` : null,
      bearbeitet: k.bearbeitet(["zimmer", "wohnflaeche"]),
      felder: [feld("zimmer", "Zimmer", "zahl", k), feld("wohnflaeche", "Wohnfläche in m²", "zahl", k)],
    },
    seitenZeile("beladen", text(anfrage.von_adresse), k, rest.adressen?.beladen),
    seitenZeile("entladen", text(anfrage.nach_adresse), k, rest.adressen?.entladen),
    {
      key: "halteverbot",
      label: "Halteverbot",
      wert: hvBeladen && hvEntladen ? "beidseitig" : hvBeladen ? "beim Beladen" : hvEntladen ? "beim Entladen" : "keins",
      herkunft: eindeutig(
        hvBeladen || hvEntladen
          ? [hvBeladen ? k.herkunft("halteverbot.beladen") : null, hvEntladen ? k.herkunft("halteverbot.entladen") : null].filter(
              (h): h is HerkunftEintrag => h !== null
            )
          : [k.herkunft("halteverbot.beladen"), k.herkunft("halteverbot.entladen")]
      ),
      warum: null,
      bearbeitet: k.bearbeitet(["halteverbot.beladen", "halteverbot.entladen"]),
      felder: [
        feld("halteverbot.beladen", "beim Beladen", "ja_nein", k),
        feld("halteverbot.entladen", "beim Entladen", "ja_nein", k),
      ],
    },
    {
      key: "umzugskartons",
      label: "Umzugskartons (packt der Kunde)",
      wert: umzugskartons !== null && umzugskartons > 0 ? `${GANZ.format(umzugskartons)} Stück` : "keine",
      herkunft: [k.herkunft("umzugskartons")].map((h) => (h.art === "CHAT" ? { art: "CHAT" as const, text: "CHAT, unbestätigt" } : h)),
      warum: "Volumen und Tragezeit, kein Einpackservice",
      bearbeitet: k.bearbeitet(["umzugskartons"]),
      felder: [feld("umzugskartons", "Umzugskartons", "ganzzahl", k)],
    },
    {
      key: "einpacken",
      label: "Einpackservice (wir packen)",
      wert: einpackenWert !== null && einpackenWert > 0 ? `${GANZ.format(einpackenWert)} Kartons` : "nein",
      herkunft: [k.herkunft("einpacken")],
      warum: einpackenWert !== null && einpackenWert > 0 ? "steht als Einpacken im KV, zählt auch als Transportvolumen" : null,
      bearbeitet: k.bearbeitet(["einpacken"]),
      felder: [feld("einpacken", "Kartons, die wir packen", "ganzzahl", k)],
    },
    {
      key: "montage",
      label: "Montage",
      wert:
        wirMontage.length + kundeMontage.length > 0
          ? [wirMontage.length > 0 ? aufzaehlen(wirMontage) : null, kundeMontage.length > 0 ? `Kunde: ${aufzaehlen(kundeMontage)}` : null]
              .filter(Boolean)
              .join("; ")
          : "keine",
      herkunft: [eigentuemer ? { art: "MANUELL", text: "MANUELL" } : { art: "REGEL", text: "REGEL" }],
      warum:
        ohneKatalog > 0
          ? `${ohneKatalog} ${ohneKatalog === 1 ? "Position" : "Positionen"} ohne Katalogzeit, bitte Zeitposten anlegen`
          : null,
      bearbeitet: null,
      felder: [],
    },
    {
      key: "team",
      label: "Team",
      wert: einsatz ? personenText(einsatz.personen) : team === null ? "offen" : personenText(team),
      herkunft: einsatz ? [{ art: "MANUELL", text: "VON HAND" }] : [k.herkunft("team")],
      warum: einsatz
        ? [
            `von Hand vorgegeben: ${personenText(einsatz.personen)} × ${KOMMA1.format(einsatz.stunden)} h`,
            einsatzNamen.length > 0 ? einsatzNamen.join(" + ") : null,
            einsatz.tage === 1 ? "1 Tag" : `${einsatz.tage} Tage`,
            einsatzHinweis,
          ]
            .filter(Boolean)
            .join(" · ")
        : [teamHinweis, teamGrund(e), option ? `${option.name} · ${option.fahrten} ${option.fahrten === 1 ? "Tour" : "Touren"}` : null].filter(Boolean).join(" · ") || null,
      bearbeitet: einsatz
        ? (() => {
            const u = wirksameUebersteuerungen(v.overrides ?? []).find((x) => x.art === "einsatz" && x.key === "fest");
            return u ? { von: autorName(u.autor, rest.namen), am: zeitpunktText(u.zeit), grund: u.grund } : null;
          })()
        : k.bearbeitet(["team"]),
      felder: [feld("team", "Team", "ganzzahl", k)],
    },
    fahrtZeile(e, anfrage, k),
    {
      key: "termin",
      label: "Termin",
      wert: termin ? grundlageWertText("termin", termin) : "offen",
      herkunft: [k.herkunft("termin")],
      warum: null,
      bearbeitet: k.bearbeitet(["termin"]),
      felder: [feld("termin", "Termin", "datum", k)],
    },
  ];
  leistungUndKueche(zeilen, k);
  // Plan 12a (E7): „Anfahrt Team“ steht nur da, wenn sie aus dem Einsatz übernommen wurde.
  const anfahrtHerkunft = k.herkunft("anfahrt_team").art;
  if (anfahrtHerkunft === "MANUELL" || anfahrtHerkunft === "BOT") {
    const anfahrt = k.wert("anfahrt_team");
    zeilen.push({
      key: "anfahrt_team",
      label: "Anfahrt Team",
      wert: grundlageWertText("anfahrt_team", anfahrt),
      herkunft: [k.herkunft("anfahrt_team")],
      warum: "aus dem Einsatz übernommen, eigene PKW",
      bearbeitet: k.bearbeitet(["anfahrt_team"]),
      felder: [feld("anfahrt_team", "Anfahrt Team in €", "zahl", k)],
    });
  }
  // Plan 12b: Station und Klasse aus dem Einsatz (oder der Buchung) als eigene Zeile, nur wenn gesetzt.
  const buchungImRequest = typeof anfrage.buchung === "string" && anfrage.buchung !== "";
  const stationGesetzt = ["MANUELL", "BOT"].includes(k.herkunft("station").art);
  const klasseGesetzt = ["MANUELL", "BOT"].includes(k.herkunft("fahrzeugklasse").art);
  if (buchungImRequest || stationGesetzt || klasseGesetzt) {
    const station = e?.mietstation?.name ?? null;
    const empfohlen = option?.name ?? null;
    zeilen.push({
      key: "fahrzeugwahl",
      label: "Station und Fahrzeug",
      wert: [station, empfohlen].filter(Boolean).join(" · ") || "fest vorgegeben",
      herkunft: buchungImRequest ? [{ art: "MANUELL", text: "BUCHUNG" }] : eindeutig([k.herkunft("station"), k.herkunft("fahrzeugklasse")]),
      warum: buchungImRequest ? "Station und Fahrzeug kommen aus der Buchung." : "im Einsatz festgelegt",
      bearbeitet: buchungImRequest ? null : k.bearbeitet(["station", "fahrzeugklasse"]),
      felder: [],
    });
  }

  const zeit = (d: Date | string) => (typeof d === "string" ? new Date(d) : d).getTime();
  const bilder = rest.fotos
    .filter((f) => typeof f.mimeType === "string" && f.mimeType.toLowerCase().startsWith("image/"))
    .sort((a, b) => zeit(b.createdAt) - zeit(a.createdAt));
  const fotos = bilder.slice(0, FOTOS_MAX).map((f) => ({
    id: f.id,
    url: `/api/v1/inbox/attachments/${f.id}/content`,
    treffer: rest.inventar
      .filter((i) => i.photoAttachmentId === f.id)
      .map((i) => ({ name: i.name, volumenCbm: zahl(i.volumeCbmEstimate) })),
  }));

  return {
    fotos,
    fotosGesamt: bilder.length,
    zeilen,
    adressen: { beladen: text(anfrage.von_adresse), entladen: text(anfrage.nach_adresse) },
    positionenOhneKatalog: positionenOhneKatalog(e ?? null, v.overrides ?? [], (u) => autorName(u.autor, rest.namen), zeitpunktText),
    inventar: inventarListe(rest.inventar, e ?? null, {
      anfrage,
      montageGewaehlt: new Set(
        wirksameUebersteuerungen(v.overrides ?? []).flatMap((u) =>
          u.art === "montage" && u.wert && typeof u.wert === "object" && "positionen" in u.wert ? Object.keys((u.wert as MontageWert).positionen) : []
        )
      ),
      korrekturen: rest.inventarKorrekturen,
      mehraufwand: Object.fromEntries(
        wirksameUebersteuerungen(v.overrides ?? [])
          .filter((u) => u.art === "zeitposten" && u.key.startsWith("teil.") && u.wert && typeof u.wert === "object")
          .map((u) => [u.key.slice("teil.".length), (u.wert as { minuten?: number }).minuten ?? 0])
      ),
    }),
  };
}

const FAHRT_FELDER: [GrundlageKey, string][] = [
  ["fahrt.anfahrt_min", "Anfahrt Station → Beladen in min"],
  ["fahrt.strecke_min", "Weg Beladen → Entladen in min (je Weg)"],
  ["fahrt.rueckfahrt_min", "Rückfahrt zur Station in min"],
  ["fahrt.anfahrt_km", "Anfahrt in km (leer: aus den Minuten)"],
  ["fahrt.strecke_km", "Weg in km (leer: aus den Minuten)"],
  ["fahrt.rueckfahrt_km", "Rückfahrt in km (leer: aus den Minuten)"],
];

/** Plan 15 (Bauteil 11): Fahrzeiten je Strecke, übersteuerbar mit Grund. */
function fahrtZeile(e: RechnerErgebnis | null, anfrage: RechnerAnfrage, k: GrundlageKontext): GrundlageAnsichtZeile {
  const f = fahrtAnsicht(e, anfrage);
  const keys = FAHRT_FELDER.map(([key]) => key);
  const manuell = keys.map((key) => k.herkunft(key)).filter((h) => h.art === "MANUELL" || h.art === "BOT");
  const quelle = (q: string | undefined) => q ?? "";
  const a = f?.strecken.find((s) => s.art === "anfahrt");
  const t = f?.strecken.find((s) => s.art === "tour");
  const r = f?.strecken.find((s) => s.art === "rueckfahrt");
  const quellen = new Set([a?.quelle, t?.quelle, r?.quelle].filter(Boolean));
  const herkunft: HerkunftEintrag[] = manuell.length > 0 ? [manuell[0]] : [];
  if (quellen.has("google")) herkunft.push({ art: "GOOGLE", text: "GOOGLE" });
  if (quellen.has("angenommen") || quellen.has("ortsintern")) herkunft.push({ art: "STANDARD", text: "GESCHÄTZT" });
  return {
    key: "fahrt",
    label: "Fahrzeiten",
    wert: f ? [a, t, r].filter(Boolean).map((x) => GANZ.format(x!.min)).join(" / ") + " min" : "offen",
    herkunft: eindeutig(herkunft.length > 0 ? herkunft : [{ art: "STANDARD", text: "STANDARD" }]),
    warum: f
      ? `Anfahrt / Weg je Tour / Rückfahrt, ${quelle(a?.quelleText)}${t && t.quelleText !== a?.quelleText ? `, Weg ${t.quelleText}` : ""} · ${f.rechnung}`
      : null,
    bearbeitet: k.bearbeitet(keys),
    felder: FAHRT_FELDER.map(([key, label]) => {
      const s = key.startsWith("fahrt.anfahrt") ? a : key.startsWith("fahrt.strecke") ? t : r;
      const platz = s ? (key.endsWith("_min") ? `${GANZ.format(s.min)} min, ${s.quelleText}` : `${KOMMA1.format(s.km)} km, ${s.quelleText}`) : undefined;
      return { ...feld(key, label, key.endsWith("_min") ? "ganzzahl" : "zahl", k), ...(platz ? { platzhalter: platz } : {}) };
    }),
  };
}

// ─── Selbstkosten ─────────────────────────────────────────────────────────────

type Posten = NonNullable<NonNullable<RechnerErgebnis["kosten"]>["posten"]>[number];

function formelVon(p: Posten): string | null {
  if (p.formel) return p.formel;
  if (p.menge === null || p.einheit === null || p.satz === null) return null;
  return `${KOMMA2.format(p.menge)} ${p.einheit} × ${KOMMA2.format(p.satz)} €`;
}

function einsatzFormular(roh: RechnerErgebnis, einsatz: EinsatzFest | null): EinsatzFormular {
  const wahl = fahrzeugWahl(roh);
  const team = roh.team?.groesse ?? null;
  const arbeitH = (roh.kosten?.personalStunden?.arbeitPm ?? 0) / 60;
  const stunden = team && team > 0 && arbeitH > 0 ? Math.round((arbeitH / team) * 10) / 10 : 6;
  const satz = roh.kosten?.posten?.find((p) => p.key === "personal.arbeit")?.satz ?? null;
  const hinweis =
    einsatz && team !== null && team !== einsatz.personen
      ? `Rechner rechnet ${GANZ.format(team)} Personen. Nicht verwendet.`
      : null;
  return {
    aktiv: einsatz !== null,
    personen: einsatz?.personen ?? team ?? 2,
    stunden: einsatz?.stunden ?? stunden,
    tage: einsatz?.tage ?? roh.zeiten?.einsatztage ?? 1,
    puffer: einsatz?.puffer ?? (roh.kosten?.personalStunden?.pufferProzent ?? 0) > 0,
    fahrzeuge: einsatz?.fahrzeuge ?? wahl.map((g) => g.key),
    wahl: wahl.map((g) => ({ key: g.key, name: g.name })),
    schaetzung: arbeitsstundenSchaetzung(roh),
    hinweis,
    satzArbeit: satz != null && satz > 0 ? satz : null,
  };
}

function selbstkostenAnsicht(v: VersionsZeile, namen: Record<string, string>): SelbstkostenAnsicht {
  const roh = v.rechnerResult ?? null;
  const einsatz = einsatzAus(v.overrides ?? []);
  const e = roh && einsatz ? ergebnisMitEinsatz(roh, einsatz) : roh;
  const alle = e?.kosten?.posten ?? [];
  const markiert = new Map((v.costLines ?? []).map((c) => [c.key, c.uebersteuert]));
  const zeilen = alle.map((p, i) => {
    const key = p.key ?? `zeile.${i}`;
    return { p, key, uebersteuert: p.quelle === "uebersteuert" || markiert.get(key) === true };
  });
  type Z = (typeof zeilen)[number];

  const gruppeVon = (key: string): string => {
    if (key === "personal.arbeit") return "arbeit";
    if (key === "personal.fahrt") return "fahrt";
    if (key.startsWith("fahrzeug.")) return `fahrzeug.${key.split(".")[1]}`;
    if (key.startsWith("halteverbot")) return "halteverbot";
    if (key.startsWith("material.") || key.startsWith("material_frei.")) return "material";
    if (key.startsWith("anfahrtsgeld")) return "anfahrt";
    if (key.startsWith("entsorgung")) return "entsorgung";
    if (key.startsWith("gemeinkosten")) return "gemeinkosten";
    if (key.startsWith("versicherung")) return "versicherung";
    return "weitere";
  };
  const buckets = new Map<string, Z[]>();
  for (const z of zeilen) {
    const g = gruppeVon(z.key);
    buckets.set(g, [...(buckets.get(g) ?? []), z]);
  }
  const summeCent = (zs: Z[]) => zs.reduce((s, z) => s + cent(z.p.betrag), 0);
  const unterzeile = (z: Z, label = z.p.bezeichnung): SelbstkostenUnterzeile => ({
    key: z.key,
    label,
    formel: formelVon(z.p),
    wert: euroText(cent(z.p.betrag)),
    uebersteuert: z.uebersteuert,
  });

  const LABEL: Record<string, string> = {
    arbeit: "Arbeit",
    fahrt: "Fahrt",
    halteverbot: "Halteverbot",
    material: "Material",
    anfahrt: "Anfahrt",
    entsorgung: "Entsorgung",
    weitere: "Weitere Kosten",
  };

  /** Hauptzeile = erste Zeile, weitere Zeilen darunter. */
  const einfach = (key: string, zs: Z[], extra: SelbstkostenUnterzeile[] = []): SelbstkostenGruppe => ({
    key,
    postenKey: zs[0].key,
    postenBetragCent: cent(zs[0].p.betrag),
    postenLabel: zs[0].p.bezeichnung,
    label: LABEL[key],
    formel: formelVon(zs[0].p),
    betragCent: summeCent(zs),
    uebersteuert: zs.some((z) => z.uebersteuert),
    unterzeilen: [...zs.slice(1).map((z) => unterzeile(z)), ...extra],
  });
  /** Summe, jede Zeile darunter. */
  const sammel = (key: string, zs: Z[]): SelbstkostenGruppe => ({
    key,
    postenKey: null,
    postenBetragCent: null,
    postenLabel: null,
    label: LABEL[key],
    formel: null,
    betragCent: summeCent(zs),
    uebersteuert: zs.some((z) => z.uebersteuert),
    unterzeilen: zs.map((z) => unterzeile(z)),
  });

  const arbeitUnterzeilen = (): SelbstkostenUnterzeile[] => {
    const aus: SelbstkostenUnterzeile[] = [];
    const u = (key: string, label: string, wert: string, uebersteuert = false) =>
      aus.push({ key, label, formel: null, wert, uebersteuert });
    const ps = e?.kosten?.personalStunden;
    if (ps) {
      u("arbeit.laden", "Laden, Tragen, Montage", stundenText(ps.arbeitPm / 60));
      if (ps.fahrerPm > 0) u("arbeit.uebergabe", "Fahrzeugübergabe", stundenText(ps.fahrerPm / 60));
      u("arbeit.puffer", `Puffer ${KOMMA1.format(ps.pufferProzent)} %`, `+${stundenText(((ps.arbeitPm + ps.fahrerPm) / 60) * (ps.pufferProzent / 100))}`);
      const team = e?.team?.groesse ?? null;
      u(
        "arbeit.personenstunden",
        `= ${KOMMA1.format(ps.personenH)} Personenstunden`,
        team && team > 0 ? `${KOMMA1.format(ps.personenH / team)} h je Person` : stundenText(ps.personenH)
      );
      const hinweis = teamHinweisAusVersion(v);
      if (hinweis && !einsatz) u("arbeit.team", hinweis, team && team > 0 ? `${GANZ.format(team)} Personen` : "");
      if (einsatz) {
        u("arbeit.vorgabe", "von Hand vorgegeben", `${GANZ.format(einsatz.personen)} × ${KOMMA1.format(einsatz.stunden)} h`, true);
        if (roh?.team && roh.team.groesse !== einsatz.personen) {
          u("arbeit.rechner", `Rechner rechnet ${GANZ.format(roh.team.groesse)} Personen. Nicht verwendet.`, "", false);
        }
      }
    }
    for (const z of wirksameUebersteuerungen(v.overrides ?? [])) {
      if (z.art !== "zeitposten" || !z.wert || typeof z.wert !== "object") continue;
      u(`zeitposten.${z.key}`, `${z.wert.bezeichnung} · ${autorName(z.autor, namen)}`, `+${GANZ.format(z.wert.minuten ?? 0)} min`, true);
    }
    return aus;
  };

  const gruppen: SelbstkostenGruppe[] = [];
  const arbeit = buckets.get("arbeit");
  if (arbeit) gruppen.push(einfach("arbeit", arbeit, arbeitUnterzeilen()));
  const fahrt = buckets.get("fahrt");
  const fahrtJeStrecke = fahrtAnsicht(e ?? null, v.rechnerRequest ?? null);
  if (fahrt) {
    const extra = fahrtJeStrecke
      ? fahrtUnterzeilen(fahrtJeStrecke).map((z) => ({ key: z.key, label: z.label, formel: null, wert: z.wert, uebersteuert: false }))
      : [];
    gruppen.push(einfach("fahrt", fahrt, extra));
  }
  for (const [key, zs] of buckets) {
    if (!key.startsWith("fahrzeug.")) continue;
    const haupt = zs.find((z) => /\.(miete|tagespauschale)$/.test(z.key)) ?? zs[0];
    const name = haupt.p.bezeichnung.split(":")[0].trim() || "Fahrzeug";
    const ohneName = (b: string) => (b.startsWith(`${name}:`) ? b.slice(name.length + 1).trim() : b);
    gruppen.push({
      key,
      postenKey: haupt.key,
      postenBetragCent: cent(haupt.p.betrag),
      postenLabel: haupt.p.bezeichnung,
      label: name,
      formel: formelVon(haupt.p),
      betragCent: summeCent(zs),
      uebersteuert: zs.some((z) => z.uebersteuert),
      unterzeilen: zs.filter((z) => z !== haupt).map((z) => unterzeile(z, ohneName(z.p.bezeichnung))),
    });
  }
  for (const key of ["halteverbot", "material", "anfahrt", "entsorgung", "weitere"]) {
    const zs = buckets.get(key);
    if (!zs) continue;
    gruppen.push(key === "material" || key === "weitere" ? sammel(key, zs) : einfach(key, zs));
  }

  const zwischensummeCent = gruppen.reduce((s, g) => s + g.betragCent, 0);
  const gk = buckets.get("gemeinkosten");
  const gkCent = gk ? summeCent(gk) : null;
  const vers = buckets.get("versicherung");
  const tarif = v.tariff ?? e?.tarif ?? null;
  return {
    gruppen,
    fahrt: fahrtJeStrecke,
    zwischensummeCent,
    gemeinkosten:
      gkCent === null ? null : { prozent: zwischensummeCent > 0 ? Math.round((gkCent / zwischensummeCent) * 100) : 0, betragCent: gkCent },
    versicherungCent: vers ? summeCent(vers) : null,
    selbstkostenCent: cent(e?.kosten?.selbstkosten ?? 0),
    tarifText: tarif ? `Tarif v${tarif.version} · Sätze aus Einstellungen` : null,
    einsatz: roh ? einsatzFormular(roh, einsatz) : null,
  };
}

// ─── Marge und Preis ──────────────────────────────────────────────────────────

function margeAnsicht(v: VersionsZeile, namen: Record<string, string>): MargeAnsicht {
  const roh = v.rechnerResult;
  const einsatz = einsatzAus(v.overrides ?? []);
  const e = roh && einsatz ? ergebnisMitEinsatz(roh, einsatz) : roh;
  const p = e?.preis;
  const vorschlag = p?.margeVorschlag ?? e?.margeVorschlag ?? null;
  const ueber = wirksameUebersteuerungen(v.overrides ?? []).filter((u) => u.art === "marge").at(-1);
  const selbstkostenEur = p?.selbstkosten ?? e?.schaetzung?.selbstkostenBis ?? e?.kosten?.selbstkosten ?? 0;
  const fix = festpreisAus(v.overrides ?? []);
  const festAutor = wirksameUebersteuerungen(v.overrides ?? []).find((u) => u.art === "festpreis" && u.key === "preis");
  const abgeleitet = fix !== null ? margeAusPreisUndKosten(fix, selbstkostenEur) : null;
  const gewaehlt =
    abgeleitet ??
    (ueber && typeof ueber.wert === "number"
      ? ueber.wert
      : p?.margeWirksamProzent ?? e?.schaetzung?.margeProzent ?? v.margin?.vorschlagProzent ?? vorschlag?.prozent ?? null);
  return {
    vorschlagProzent: v.margin?.vorschlagProzent ?? vorschlag?.prozent ?? null,
    gewaehltProzent: gewaehlt,
    gewaehltVon: fix !== null && festAutor ? autorName(festAutor.autor, namen) : ueber ? autorName(ueber.autor, namen) : null,
    gruende: v.margin?.gruende?.length ? v.margin.gruende : vorschlag?.gruende ?? [],
    min: MARGE_MIN_PROZENT,
    max: MARGE_MAX_PROZENT,
    rundungEur: p?.rundungEur ?? 10,
    selbstkostenEur,
    warnung: margeWarnung(gewaehlt),
    ...(fix !== null ? { festpreisEur: fix } : {}),
    ...(typeof p?.mindestpreis === "number" ? { mindestpreisEur: p.mindestpreis } : {}),
  };
}

function preisAnsicht(v: VersionsZeile, marge: MargeAnsicht): PreisAnsicht {
  const e = v.rechnerResult;
  const m = marge.gewaehltProzent;
  const selbst = marge.selbstkostenEur;
  const fix = festpreisAus(v.overrides ?? []);
  const festpreis = fix ?? e?.preis?.festpreis;
  const gerundetCent = typeof festpreis === "number" && Number.isFinite(festpreis) ? cent(festpreis) : null;
  const s = e?.schaetzung;
  const mindest = e?.preis?.mindestpreis;
  const preisEur = gerundetCent === null ? null : gerundetCent / 100;
  const mindestpreisWarnung =
    preisEur !== null && typeof mindest === "number" && preisEur < mindest
      ? `Unter dem Mindestpreis des Rechners (${euroText(cent(mindest))}).`
      : null;
  return {
    formel:
      fix !== null
        ? `Festpreis ${euroGanzText(fix)} · Marge ${m === null ? "–" : `${KOMMA1.format(m)} %`}`
        : m === null
          ? `Preis = ${euroGanzText(selbst)} ÷ (1 − Marge)`
          : `Preis = ${euroGanzText(selbst)} ÷ (1 − ${KOMMA3.format(m / 100)})`,
    // Nur Anzeige: der Rechner rundet und prüft, das CRM rechnet keinen Preis. Ein Festpreis bleibt stehen.
    preisRohText:
      fix !== null
        ? euroGanzText(fix)
        : m !== null && m < 100 && selbst > 0
          ? euroGanzText(selbst / (1 - m / 100))
          : null,
    gerundetCent,
    gewinnCent: gerundetCent === null ? null : gerundetCent - cent(selbst),
    listenpreisCent: typeof e?.preis?.listenpreis === "number" ? cent(e.preis.listenpreis) : null,
    spanne: s && s.festpreisVon != null && s.festpreisBis != null ? { vonCent: cent(s.festpreisVon), bisCent: cent(s.festpreisBis) } : null,
    festpreis: fix !== null,
    mindestpreisWarnung,
    schaetzungHinweis: schaetzungWarnung(e),
  };
}

// ─── KV ───────────────────────────────────────────────────────────────────────

const HEBEL_TEXT: Record<HebelArt, string> = { montage: "Montage", halteverbot: "Halteverbot", einpacken: "Einpacken", kueche: "Küche" };

function hebelAusText(beschreibung: string): HebelArt | null {
  if (/^(Demontage|Montage)/.test(beschreibung)) return "montage";
  if (/^Halteverbot/.test(beschreibung)) return "halteverbot";
  if (/^Einpack/.test(beschreibung)) return "einpacken";
  if (/^Küche/.test(beschreibung)) return "kueche";
  return null;
}

/** Herkunft je KV-Posten: der erste ist der Kern, die übrigen sind Hebel (wie `kvBausteine`). */
function postenHerkunft(items: { description: string }[], e: RechnerErgebnis | null, anfrage: RechnerAnfrage | null): string[] {
  return postenHebel(items, e, anfrage).map((h, i) =>
    i === 0 ? (items.length > 1 ? "Rest nach den Hebeln" : "Gesamtpreis") : h ? HEBEL_TEXT[h] : "Weitere Leistung"
  );
}

/** Hebel je KV-Posten (Plan 15, Bauteil 6); null beim Kern und bei weiteren Leistungen. */
function postenHebel(
  items: { description: string }[],
  e: RechnerErgebnis | null,
  anfrage: RechnerAnfrage | null,
  opts?: { einPosten?: boolean; einrechnen?: readonly HebelArt[]; festpreis?: number | null }
): (HebelArt | null)[] {
  const arten = new Map<string, HebelArt>();
  const basis = opts?.festpreis ?? (e?.schaetzung ? e.schaetzung.festpreisBis : e?.preis?.festpreis);
  if (e && anfrage && typeof basis === "number" && basis > 0) {
    const kv = kvBausteine({
      festpreis: basis,
      ergebnis: e,
      anfrage,
      festpreisIstEndpreis: opts?.festpreis != null,
      zusammenklappen: opts?.einPosten ? "immer" : "nie",
      einrechnen: opts?.einrechnen,
    });
    kv.posten.slice(1).forEach((p, i) => {
      const art = kv.hebel[i]?.art;
      if (art) arten.set(p.description, art);
    });
  }
  return items.map((it, i) => (i === 0 ? null : arten.get(it.description) ?? hebelAusText(it.description)));
}

function kvAnsicht(v: VersionsZeile, rest: AnsichtRest): { kv: KvAnsicht | null; kvFehler: string | null } {
  const vorgabe = einsatzAus(v.overrides ?? []);
  const e = v.rechnerResult && vorgabe ? ergebnisMitEinsatz(v.rechnerResult, vorgabe) : v.rechnerResult;
  const kvOpts = {
    einPosten: kvDarstellungAus(v.overrides ?? []) === "ein_posten",
    einrechnen: einrechnenAus(v.overrides ?? []),
    festpreis: festpreisAus(v.overrides ?? []),
  };
  const posten = (items: { description: string; quantity: number; unitRate: number }[], vorschau: boolean): KvAnsicht => {
    const herkunft = postenHerkunft(items, e, v.rechnerRequest);
    const hebel = postenHebel(items, e, v.rechnerRequest, kvOpts);
    const liste = items.map((it, i) => ({
      text: it.description,
      betragCent: Math.round(it.unitRate * 100) * it.quantity,
      herkunft: herkunft[i],
      hebel: hebel[i],
    }));
    return { posten: liste, summeCent: liste.reduce((s, p) => s + p.betragCent, 0), vorschau, obergrenze: !!e?.schaetzung };
  };

  if (v.status === "gesperrt") {
    return { kv: v.kvItems.length > 0 ? posten(v.kvItems, false) : null, kvFehler: null };
  }
  if (!e || !v.rechnerRequest) return { kv: null, kvFehler: "Noch keine Kalkulation vorhanden." };
  const u = angebotsUebernahme({ result: e, request: v.rechnerRequest }, rest.angebot, {
    bestaetigtSpanne: true,
    uebernommenVon: "mensch",
    jetzt: rest.jetzt,
    endpreis: kvOpts.festpreis,
    einPosten: kvOpts.einPosten,
    einrechnen: kvOpts.einrechnen,
  });
  if (!u.ok) return { kv: null, kvFehler: u.fehler };
  return {
    kv: posten(
      u.eingabe.lineItems.map((li) => ({ description: li.description, quantity: li.quantity, unitRate: Number(li.unitRate) })),
      true
    ),
    kvFehler: null,
  };
}

// ─── Anpassungen ──────────────────────────────────────────────────────────────

// ─── Fahrzeug-Schlüssel lesbar (Plan 5a, Task E) ──────────────────────────────

const FAHRZEUG_SCHLUESSEL = /^fahrzeug\.([^@.]+)@([^.]+)\.([a-z_]+)$/;
const TEIL_TEXT: Record<string, string> = {
  miete: "Miete",
  tagespauschale: "Tagespauschale",
  kraftstoff: "Kraftstoff",
  mehrkm: "Mehrkilometer",
  verschleiss: "Verschleiß",
};
/** Sieht nach ID aus (UUID, langer Hex- oder Kürzelwert ohne Leerzeichen mit Ziffern): nie anzeigen. */
const ID_ARTIG = /[0-9a-f]{8}-[0-9a-f]{4}|^[0-9a-f]{12,}$|^[a-z0-9]+_[a-z0-9_]+$/i;

function lesbar(name: string | null | undefined): string | null {
  const t = name?.trim() ?? "";
  return t !== "" && !ID_ARTIG.test(t) ? t : null;
}

/** Klassenname aus einer Ergebniszeile derselben Fahrzeugklasse („Sprinter L: Miete“, „Sprinter L · Sixt …“). */
function klassenName(klasse: string, v: VersionsZeile): string {
  for (const p of v.rechnerResult?.kosten?.posten ?? []) {
    const m = p.key ? FAHRZEUG_SCHLUESSEL.exec(p.key) : null;
    if (m && m[1] === klasse) {
      const n = lesbar(p.bezeichnung.split(":")[0].split(" · ")[0]);
      if (n) return n;
    }
  }
  const option = v.rechnerResult?.fahrzeugoptionen?.find((o) => o.id === klasse);
  return lesbar(option?.name) ?? "Fahrzeug";
}

/** Station eines Schlüssels im aktuellen Ergebnis: der Name der gewählten Mietstation. */
function aktuelleStation(v: VersionsZeile): string {
  return lesbar(v.rechnerResult?.mietstation?.name) ?? "der aktuellen Station";
}

/** „Sprinter L, Miete“ ohne Station; null für Schlüssel, die keine Fahrzeugzeile mit Station sind. */
function fahrzeugTeilText(key: string, v: VersionsZeile): string | null {
  const m = FAHRZEUG_SCHLUESSEL.exec(key);
  return m ? `${klassenName(m[1], v)}, ${TEIL_TEXT[m[3]] ?? "Kosten"}` : null;
}

/** Verwaiste Anpassungen mit Namen aus dem aktuellen Ergebnis; nie eine ID im Text. */
export function verwaistMitNamen(liste: readonly VerwaisteUebersteuerung[], v: VersionsZeile): VerwaistAnsicht[] {
  const station = aktuelleStation(v);
  return liste.map((x) => {
    const u = wirksameUebersteuerungen(v.overrides ?? []).find((o) => o.id === x.id) ?? null;
    const wert = zahl(u?.wert);
    const betrag = wert === null ? "" : `: ${euroText(cent(wert))}`;
    const teil = fahrzeugTeilText(x.key, v);
    const text = teil
      ? `${teil} an einer früheren Station${betrag}`
      : `${lesbar((v.costLines ?? []).find((c) => c.key === x.key)?.bezeichnung) ?? "Kostenzeile"}${betrag}`;
    return {
      ...x,
      text,
      wert,
      kandidatenText: x.kandidaten.map((k) => `${fahrzeugTeilText(k, v) ?? "Kostenzeile"} an ${station}`),
      kandidatenStation: x.kandidaten.map(() => station),
    };
  });
}

type AlteUebersteuerung = Uebersteuerung & { art: AnpassungAnsicht["art"] };
function istAlteArt(u: Uebersteuerung): u is AlteUebersteuerung {
  return !PLAN5_ARTEN.has(u.art);
}

function anpassungText(u: AlteUebersteuerung, v: VersionsZeile): string {
  switch (u.art) {
    case "eingabe": {
      const key = eingabeSchluessel(u.key) as GrundlageKey;
      const label = GRUNDLAGE_LABEL[key] ?? u.key;
      return `${label}: ${GRUNDLAGE_LABEL[key] ? grundlageWertText(key, u.wert) : String(u.wert)}`;
    }
    case "zeile": {
      const posten = v.rechnerResult?.kosten?.posten;
      const imErgebnis = posten?.find((x) => x.key === u.key) ?? null;
      const p = imErgebnis ?? v.costLines.find((c) => c.key === u.key) ?? null;
      const wert = zahl(u.wert);
      // Fehlt die Zeile, trägt der Schlüssel nur IDs (UUIDs): dann den lesbaren Fahrzeugnamen.
      const fahrzeug = p ? null : fahrzeugTeilText(u.key, v);
      const name = p?.bezeichnung ?? (fahrzeug ? `${fahrzeug} an einer früheren Station` : u.key);
      const text = `${name}: ${wert === null ? String(u.wert) : euroText(cent(wert))}`;
      // Fahrzeugzeilen tragen die Mietstation im Schlüssel: wählt der Rechner eine andere
      // Station, trifft die Anpassung keine Zeile mehr und wirkt nicht.
      return posten && !imErgebnis ? `${text} (wirkt nicht, die Zeile gibt es nach dem Neurechnen nicht mehr)` : text;
    }
    case "marge":
      return `Marge: ${KOMMA1.format(zahl(u.wert) ?? 0)} %`;
    case "satz":
      return `Stundensatz ${u.key === "fahrt" ? "Fahrt" : "Arbeit"}: ${KOMMA2.format(zahl(u.wert) ?? 0)} €/h`;
    case "zeitposten": {
      const w = u.wert && typeof u.wert === "object" ? u.wert : null;
      return `${w?.bezeichnung ?? u.key}: +${dauerText(w?.minuten ?? 0)} Arbeit`;
    }
    case "material_frei": {
      const w = u.wert && typeof u.wert === "object" ? u.wert : null;
      return `${w?.bezeichnung ?? u.key}: ${euroText(cent(w?.betrag ?? 0))}`;
    }
    case "position": {
      const w = (u.wert && typeof u.wert === "object" ? u.wert : {}) as PositionWert;
      const teile = [
        w.groessenklasse ? (w.groessenklasse === "gross" ? "groß" : w.groessenklasse) : null,
        w.volumenCbm ? `${KOMMA2.format(w.volumenCbm)} m³` : null,
        w.gewichtKg ? `${GANZ.format(w.gewichtKg)} kg` : null,
      ].filter(Boolean);
      return `Position ${u.key}: ${teile.join(", ")}`;
    }
    case "kv_einrechnen":
      return `${HEBEL_TEXT[u.key as HebelArt] ?? u.key}: ${u.wert === true ? "einrechnen, nicht einzeln zeigen" : "wieder einzeln"}`;
    case "festpreis":
      return `Festpreis: ${euroText(cent(zahl(u.wert) ?? 0))}${u.grund.includes(UNTER_SELBSTKOSTEN_TEXT) ? ` · ${UNTER_SELBSTKOSTEN_TEXT}` : ""}`;
    case "einsatz":
      return u.grund;
    case "adresse_risiko":
      return u.grund === ORT_STRECKE_TEXT ? ORT_STRECKE_TEXT : `KV ohne Adresse: ${u.grund}`;
    case "montage": {
      const w = u.wert && typeof u.wert === "object" && "positionen" in u.wert ? (u.wert as MontageWert).positionen : {};
      const seiten = Object.values(w).flatMap((x) => [x.abbau, x.aufbau]);
      const zahl_ = (t: string) => seiten.filter((x) => x === t).length;
      const teile = [
        zahl_("company") ? `${zahl_("company")}× wir` : null,
        zahl_("customer") ? `${zahl_("customer")}× Kunde` : null,
        zahl_("none") ? `${zahl_("none")}× nicht nötig` : null,
      ].filter(Boolean);
      return `Demontage/Montage je Möbel (${Object.keys(w).length} Möbel): ${teile.join(", ")}`;
    }
  }
}

// ─── Plan 5b: Pakete, Tage, Stunden, Kern, Preis-Hash (Task K) ──────────────

function herkunftText(beschreibung: string): string {
  const art = hebelAusText(beschreibung);
  return art ? HEBEL_TEXT[art] : "Weitere Leistung";
}

const centOderNull = (eur: number | null | undefined) => (typeof eur === "number" && Number.isFinite(eur) ? cent(eur) : null);

interface Plan5Teil {
  pakete: PaketAnsicht[];
  tage: TagAnsicht[];
  stunden: StundenAnsicht | null;
  kern: KernBefund | null;
  preisHash: string | null;
  /** undefined = KV-Ansicht von vorher; sonst ersetzt (Standardwahl, Stunden ohne Posten-Tabelle). */
  kv?: KvAnsicht | null;
  regelPreise: SperrRegel["preise"] | null;
  /** Posten ergeben nicht den Preis oder ein Tag hat keinen Preis (wie im Dienst). */
  sperrGrund: string | null;
}

/**
 * Plan-5b-Teile der Ansicht. Rechnet keinen Preis: Paket-, Tages- und Stundenpreise
 * kommen aus der Version, die Posten je Wahl aus derselben Verteilung wie beim
 * Sperren (`postenJeWahl`); fällt sie aus, fehlen nur Kern und Posten-Vorschau.
 */
function plan5Ansicht(
  v: VersionsZeile,
  rest: AnsichtRest,
  schalter: Plan5Schalter,
  kv: KvAnsicht | null
): Plan5Teil {
  const leer: Plan5Teil = { pakete: [], tage: [], stunden: null, kern: null, preisHash: null, regelPreise: null, sperrGrund: null };
  if (!schalter.angebotAusKalkulation && !schalter.tagespreise) return leer;
  const gesperrt = v.status === "gesperrt";
  const e = v.rechnerResult;
  const modus: "fest" | "stunden" = schalter.angebotAusKalkulation && v.pricingMode === "stunden" ? "stunden" : "fest";
  const optionen = rest.paketOptionen ?? [];
  const empf = (optionen.find((o) => o.isRecommended) ?? optionen[0])?.catalogueSlug ?? null;
  const rundung = e?.preis?.rundungEur ?? 1;
  const einPosten = kvDarstellungAus(v.overrides ?? []) === "ein_posten";
  const einrechnen = einrechnenAus(v.overrides ?? []);

  const s = e?.stunden ?? null;
  const stunden: StundenAnsicht | null =
    modus === "stunden" && s
      ? {
          helfer: s.helfer,
          transporter: s.transporter,
          stundenGeschaetzt: s.stundenGeschaetzt,
          mindestStunden: s.mindestStunden,
          satzHelferEur: s.satzHelferEur,
          satzTransporterEur: s.satzTransporterEur,
          summeGeschaetztCent: cent(s.summeGeschaetztEur),
          mindestbetragCent: cent(s.mindestbetragEur),
          zusatzposten: s.zusatzposten.map((z) => ({ bezeichnung: z.bezeichnung, betragCent: cent(z.betrag) })),
        }
      : null;

  const packagePrices = schalter.angebotAusKalkulation && modus === "fest" ? v.packagePrices ?? [] : [];
  const dayPrices = schalter.tagespreise && modus === "fest" ? v.dayPrices ?? [] : [];

  // Kundenpreise: gesperrt wie gespeichert, im Entwurf wie das Sperren sie bilden würde.
  const hauptCent = gesperrt ? v.priceCents : kv?.summeCent ?? null;
  const ohnePosten = gesperrt
    ? versionsPreiseAusZeile(v)
    : kundenPreiseOhnePosten({
        schalter,
        pricingMode: modus,
        hauptCent,
        packagePrices,
        dayPrices,
        stundenCent: s ? cent(s.summeGeschaetztEur) : null,
        empfohlenesPaket: empf,
      });

  // Posten je Wahl: gesperrt aus der Version, im Entwurf aus derselben Verteilung wie beim Sperren.
  let mitPosten: VersionsPreise | null = gesperrt ? versionsPreiseAusZeile(v) : null;
  if (!gesperrt && modus === "fest" && e && v.rechnerRequest && hauptCent !== null) {
    try {
      const rohCent = Math.round(rohVorGutschrift(hauptCent / 100, v.rechnerRequest, e.preis?.festpreis ?? hauptCent / 100) * 100);
      const hauptPosten = schalter.angebotAusKalkulation ? hauptPostenAus(e, v.rechnerRequest, rohCent / 100, einPosten, einrechnen) : kv?.posten.map((p) => ({ description: p.text, quantity: 1, unitRate: p.betragCent / 100 })) ?? [];
      const paketHebel: Record<string, HebelArt[]> = {};
      for (const p of packagePrices) paketHebel[p.slug] = rest.paketHebel?.[p.slug] ?? [];
      const gefuellt =
        packagePrices.length > 0 || dayPrices.length > 0
          ? postenJeWahl({
              ergebnis: e,
              anfrage: v.rechnerRequest,
              version: { pricingMode: "fest", priceCents: rohCent, kvItems: hauptPosten, packagePrices, dayPrices },
              paketHebel,
              einPosten,
              einrechnen,
            })
          : { pricingMode: "fest" as const, priceCents: hauptCent, kvItems: hauptPosten, packagePrices, dayPrices };
      mitPosten = kundenPreiseAus(
        {
          pricingMode: "fest",
          hauptCent: gefuellt.priceCents,
          hauptPosten: gefuellt.kvItems,
          packagePrices: gefuellt.packagePrices,
          dayPrices: gefuellt.dayPrices,
        },
        empf
      );
    } catch (err) {
      console.error("[kalkulations-ansicht] Posten je Wahl", err);
      mitPosten = null;
    }
  }

  const pakete: PaketAnsicht[] = (mitPosten?.packagePrices.length ? mitPosten.packagePrices : packagePrices).map((p) => {
    const rundungP = p.rundungEur ?? rundung;
    return {
      slug: p.slug,
      name: rest.paketNamen?.[p.slug] ?? p.slug,
      preisCent: centOderNull(p.festpreis),
      hinweis: typeof p.festpreis === "number" ? p.hinweis ?? null : p.hinweis ?? "Nicht kalkulierbar.",
      rechnerPreisCent: centOderNull(p.rechnerFestpreis !== undefined ? p.rechnerFestpreis : p.festpreis),
      uebersteuert: p.uebersteuert ? { betragCent: cent(p.uebersteuert.betrag), grund: p.uebersteuert.grund } : null,
      untergrenzeCent: p.selbstkosten > 0 ? cent(preisBeiMarge(p.selbstkosten, MARGE_HART_MIN_PROZENT, rundungP)) : null,
      normalUntergrenzeCent: p.selbstkosten > 0 ? cent(preisBeiMarge(p.selbstkosten, MARGE_MIN_PROZENT, rundungP)) : null,
      hebel: rest.paketHebel?.[p.slug] ?? [],
      kern: p.kvItems && p.kvItems.length > 0 ? kernBefund(p.kvItems) : null,
      empfohlen: p.slug === empf,
    };
  });

  const tage: TagAnsicht[] = (mitPosten?.dayPrices.length ? mitPosten.dayPrices : dayPrices).map((t) => ({
    datum: t.datum,
    text: tagKurz(t.datum),
    feiertag: t.feiertag,
    empfohlen: t.empfohlen,
    preisCent: centOderNull(t.festpreis),
    rechnerPreisCent: centOderNull(t.rechnerFestpreis),
    uebersteuert: t.uebersteuert ? { betragCent: cent(t.uebersteuert.betrag), grund: t.uebersteuert.grund } : null,
    gruende: t.gruende,
    paketPreiseCent: t.paketpreise ? Object.fromEntries(t.paketpreise.map((p) => [p.slug, centOderNull(p.festpreis)])) : null,
    paketUebersteuert: Object.fromEntries(
      (t.paketpreise ?? []).flatMap((p) => {
        const a = tagespreisAnpassung(v.overrides ?? [], t.datum, p.slug);
        return a ? [[p.slug, { betragCent: cent(a.betrag), grund: a.grund }]] : [];
      })
    ),
    slots: t.slots,
    note: t.note,
  }));

  // Kern-Regel über die Wahlen (wie beim Sperren); Anzeige: Kern der Standardwahl.
  const kerne: KernBefund[] = [];
  let sperrGrund: string | null = null;
  if (mitPosten && modus === "fest") {
    const slugs: (string | null)[] = mitPosten.packagePrices.length > 0 ? mitPosten.packagePrices.map((p) => p.slug) : [null];
    const wahlen = mitPosten.dayPrices.length > 0 ? mitPosten.dayPrices.flatMap((t) => slugs.map((paketSlug) => ({ paketSlug, datum: t.datum }))) : slugs.map((paketSlug) => ({ paketSlug, datum: null }));
    for (const w of wahlen) {
      const r = wahlPreis(mitPosten, w);
      if (!r) {
        if (w.datum && w.paketSlug === null && !sperrGrund) sperrGrund = `Für den ${w.datum} liefert der Rechner keinen Preis. Bitte den Tag entfernen oder den Preis mit Grund setzen.`;
        continue;
      }
      kerne.push(kernBefund(r.kvItems));
    }
  }
  const kern = mitPosten && modus === "fest" && mitPosten.kvItems.length > 0 ? kernBefund(mitPosten.kvItems) : null;

  // Vorschau des KV: Posten der Standardwahl (im Entwurf), im Stundenmodus keine Posten-Tabelle.
  let kvNeu: KvAnsicht | null | undefined = undefined;
  if (modus === "stunden") kvNeu = null;
  else if (!gesperrt && mitPosten && mitPosten.kvItems.length > 0 && kv) {
    const liste = mitPosten.kvItems.map((it, i) => ({
      text: it.description,
      betragCent: Math.round(it.unitRate * 100) * it.quantity,
      herkunft: i === 0 ? (mitPosten!.kvItems.length > 1 ? "Rest nach den Hebeln" : "Gesamtpreis") : herkunftText(it.description),
    }));
    kvNeu = { ...kv, posten: liste, summeCent: liste.reduce((x, p) => x + p.betragCent, 0) };
  }

  const regelPreise: SperrRegel["preise"] | null =
    gesperrt || !e
      ? null
      : {
          pakete: schalter.angebotAusKalkulation
            ? optionen.map((o) => {
                const p = o.catalogueSlug ? packagePrices.find((x) => x.slug === o.catalogueSlug) ?? null : null;
                return {
                  slug: o.catalogueSlug,
                  preis: p?.festpreis ?? null,
                  hebel: o.catalogueSlug ? rest.paketHebel?.[o.catalogueSlug] ?? null : null,
                  uebersteuert: !!p?.uebersteuert,
                };
              })
            : [],
          stunden:
            modus === "stunden"
              ? {
                  kalkulierbar: !!s,
                  hinweis: (e as { stundenHinweis?: string | null }).stundenHinweis ?? null,
                  zusatzposten: s?.zusatzposten.length ?? 0,
                  ...(s ? { transporter: s.transporter } : {}),
                }
              : null,
          istKottke: rest.renderer === "vps",
          kerne,
          anzahlungPasst: anzahlungPasst(rest.angebot?.depositRequiredCents ?? null, ohnePosten),
        };

  return {
    pakete,
    tage,
    stunden,
    kern,
    // M4: im Stundenmodus mit Sätzen, Helfern, Transportern und Mindestbetrag (wie beim Sperren).
    preisHash: modus === "stunden" ? preisHashMitStunden(preisHash(ohnePosten), s) : preisHash(ohnePosten),
    ...(kvNeu !== undefined ? { kv: kvNeu } : {}),
    regelPreise,
    sperrGrund: gesperrt ? null : sperrGrund,
  };
}

// ─── Ansicht ──────────────────────────────────────────────────────────────────

export const SPERRGRUND = {
  // Pakete und Stunden: dieselben Texte wie der Dienst (`sperrBefund`).
  pakete: PAKETE_TEXT,
  stunden: STUNDEN_TEXT,
  fehler: "Der Rechner hat einen Fehler gemeldet. Bitte neu rechnen.",
  ohneErgebnis: "Noch keine Kalkulation vorhanden. Bitte neu rechnen.",
  veraltet: "Die Kalkulation ist nicht mehr aktuell. Bitte zuerst neu rechnen.",
  rechner: "Der Rechner ist noch nicht auf dem neuen Stand. Sperren geht nach dem Rechner-Update.",
} as const;

/**
 * Ansichtsmodell einer Version aus dem gespeicherten Rechner-Ergebnis. Rechnet
 * keinen Preis: Festpreis, Selbstkosten und KV-Posten kommen aus dem Ergebnis
 * bzw. aus `angebotsUebernahme` (wie beim Sperren); nur der ungerundete Preis
 * der Formel ist eine Anzeige-Rechnung.
 */
export function ansichtAus(v: VersionsZeile, rest: AnsichtRest): KalkulationsAnsicht {
  const gesperrt = v.status === "gesperrt";
  const grundlage = grundlageAnsicht(v, rest);
  const selbstkosten = selbstkostenAnsicht(v, rest.namen);
  const leereAdresse: AdressInfo = { text: null, quelle: "fehlt", genau: false };
  const annahmen = annahmenKasten({
    ergebnis: v.rechnerResult ?? null,
    anfrage: v.rechnerRequest ?? null,
    adressen: rest.adressen ?? {
      beladen: { ...leereAdresse, ...(text(v.rechnerRequest?.von_adresse) ? { text: text(v.rechnerRequest?.von_adresse), quelle: "lead" as const } : {}) },
      entladen: { ...leereAdresse, ...(text(v.rechnerRequest?.nach_adresse) ? { text: text(v.rechnerRequest?.nach_adresse), quelle: "lead" as const } : {}) },
    },
    fahrt: selbstkosten.fahrt,
    positionen: grundlage.positionenOhneKatalog,
    overrides: v.overrides ?? [],
  });
  const marge = margeAnsicht(v, rest.namen);
  const preis = preisAnsicht(v, marge);
  const { kv, kvFehler } = kvAnsicht(v, rest);
  const veraltet = !gesperrt && rest.veraltet;
  // Ohne Montage-Echo im Ergebnis (Entscheidung 10) hilft kein Neu rechnen, solange der alte Rechner läuft.
  const veraltetGrund: "eingabe" | "rechner" | null = !veraltet
    ? null
    : v.rechnerResult && v.rechnerResult.montageJePosition !== true
      ? "rechner"
      : "eingabe";
  const schalter = rest.schalter ?? { angebotAusKalkulation: false, tagespreise: false };
  const modus: "fest" | "stunden" = v.pricingMode === "stunden" ? "stunden" : "fest";
  // Ohne Schalter wie vorher: ein Stunden-KV der Quotation zeigt die Seite als Stunden.
  const stunden = schalter.angebotAusKalkulation ? modus === "stunden" : modus === "stunden" || rest.angebot?.isVariable === true;
  const p5 = plan5Ansicht(v, rest, schalter, kv);
  const verwaist = verwaisteZeilenUebersteuerungen(v.overrides ?? [], v.rechnerResult?.kosten?.posten ?? []);
  const neuesteGesperrt = rest.alle
    .filter((x) => x.status === "gesperrt")
    .reduce<number | null>((m, x) => (m === null || x.version > m ? x.version : m), null);
  const kvErstellbar = gesperrt && rest.kvDokument === null && neuesteGesperrt === v.version;

  // Eine Regel mit dem Dienst (`sperrBefund`). Die Seite ist ein Mensch; den Wechsel vom
  // Stunden-KV zum Festpreis bestätigt sie im Dialog (`modusWechsel`), er sperrt hier nicht.
  const regel: SperrRegel = {
    schalter,
    autor: "mensch",
    hatPakete: schalter.angebotAusKalkulation ? (rest.paketOptionen ?? []).length > 0 : rest.hatPakete === true,
    angebotIstStunden: rest.angebot?.isVariable === true,
    pricingMode: schalter.angebotAusKalkulation ? modus : v.pricingMode === "stunden" ? "stunden" : "fest",
    modusWechselBestaetigt: true,
    tage: schalter.tagespreise ? (v.dayPrices ?? []).length : 0,
  };
  const vorab = sperrBefund(regel);
  const spaet = vorab ? null : sperrBefund({ ...regel, ...(p5.regelPreise ? { preise: p5.regelPreise } : {}) });

  const sperrGrund = gesperrt
    ? `v${v.version} ist gesperrt. Änderungen landen in einem neuen Entwurf.`
    : vorab
      ? vorab.text
      : v.error !== null
        ? SPERRGRUND.fehler
        : !v.rechnerResult
          ? SPERRGRUND.ohneErgebnis
          : veraltet
            ? veraltetGrund === "rechner"
              ? SPERRGRUND.rechner
              : SPERRGRUND.veraltet
            : verwaist.length > 0
              ? PLAN5_FEHLER_TEXT.UEBERSTEUERUNG_VERWAIST
              : spaet
                ? spaet.text
                : p5.sperrGrund ?? kvFehler;

  const zeitpunkt = (d: Date | string) => {
    const iso = typeof d === "string" ? d : d.toISOString();
    return `${tagKurz(iso)} ${uhrzeitKurz(iso)}`;
  };
  const terminIso = text(grundlage.zeilen.find((z) => z.key === "termin")?.felder[0]?.wert) ?? rest.deal.termin;
  const termin = terminIso && /^\d{4}-\d{2}-\d{2}$/.test(terminIso) ? tagKurz(terminIso) : null;
  const tarif = v.tariff ?? v.rechnerResult?.tarif ?? null;

  return {
    kopf: {
      name: rest.deal.name,
      strecke: rest.deal.strecke,
      termin,
      aktenLink: rest.deal.aktenLink,
      schritt: "Schritt 3 von 11",
      unterzeile: [rest.deal.name, [rest.deal.art, rest.deal.strecke].filter(Boolean).join(" "), termin]
        .filter((t): t is string => !!t)
        .join(", "),
    },
    versionen: [...rest.alle]
      .sort((a, b) => a.version - b.version)
      .map((x) => ({
        version: x.version,
        status: x.status,
        preisCent: x.priceCents,
        aktiv: x.version === v.version,
        gesendet: x.sentAt ? zeitpunkt(x.sentAt) : null,
      })),
    version: {
      nummer: v.version,
      status: v.status,
      bearbeitbar: !gesperrt,
      gesperrtText: gesperrt
        ? `v${v.version} gesperrt · ${v.sentAt ? `gesendet ${zeitpunkt(v.sentAt)}` : "noch nicht gesendet"}`
        : null,
      veraltet,
      veraltetGrund,
      fehler: v.error,
      tarif: tarif ? `Tarif v${tarif.version}` : null,
      kvDokument: rest.kvDokument,
      kvErstellbar,
      kvErzeugung: rest.kvErzeugung ?? { art: "keins" },
      sperrbar: sperrGrund === null,
      sperrGrund,
      preisModus: stunden ? "stunden" : "fest",
      modusWechsel: !gesperrt && regel.pricingMode === "fest" && rest.angebot?.isVariable === true,
      renderer: rest.renderer ?? "crm",
      adresseFehlt: rest.adressen
        ? adressenZumSperren(v.rechnerRequest ?? null, {
            von: rest.adressen.beladen.quelle === "lead" ? rest.adressen.beladen.text : null,
            nach: rest.adressen.entladen.quelle === "lead" ? rest.adressen.entladen.text : null,
          })
        : fehlendeAdressen(v.rechnerRequest ?? null),
      nurOrt: ortsPaar(v.rechnerRequest ?? null) !== null,
    },
    grundlage,
    paketSchalter: rest.paketSchalter ?? null,
    annahmen,
    selbstkosten,
    marge,
    preis,
    kv: p5.kv === undefined ? kv : p5.kv,
    kvFehler,
    pakete: schalter.angebotAusKalkulation
      ? p5.pakete
      : (v.packagePrices ?? []).map((p) => ({
          slug: p.slug,
          name: rest.paketNamen?.[p.slug] ?? p.slug,
          preisCent: typeof p.festpreis === "number" ? cent(p.festpreis) : null,
          hinweis: typeof p.festpreis === "number" ? null : "Nicht kalkulierbar.",
        })),
    tage: p5.tage,
    stunden: p5.stunden,
    kern: p5.kern,
    preisHash: p5.preisHash,
    schalter,
    kvDarstellung: kvDarstellungAus(v.overrides ?? []),
    teamHinweis: teamHinweisAusVersion(v),
    firmaFehlt: rest.firmaFehlt === true,
    angebotsformularLink: `/objects/deals/${v.dealRecordId}?tab=quotation`,
    anpassungen: wirksameUebersteuerungen(v.overrides ?? []).flatMap((u) => (istAlteArt(u) ? [u] : [])).map((u) => ({
      id: u.id,
      art: u.art,
      key: u.key,
      text: anpassungText(u, v),
      wert: u.wert as AnpassungAnsicht["wert"],
      von: autorName(u.autor, rest.namen),
      am: zeitpunktText(u.zeit),
      grund: u.grund,
    })),
    verwaist: verwaistMitNamen(verwaist, v),
    zeitpostenVorlagen: rest.vorlagen.map((z) => ({ id: z.id, bezeichnung: z.bezeichnung, minuten: z.minuten })),
    kvEditor: rest.kvEditor ?? null,
  };
}
