/**
 * Umsatz & Quellen laden (Teil A). Liest nur, schreibt nichts.
 *
 * Deals kommen aus `ladeLeadsRoh` (derselbe Umfang wie Board, Kasse und
 * Übersicht), damit Stufe, Firma, Quelle und `auftragCent` genau wie in der
 * Übersicht gelesen werden. Dazu kommen feste Sammelabfragen nur für die
 * Kohorte (Zeitraum und Vorzeitraum), nie eine Abfrage je Deal:
 *   - Signale: moving_lead_payload.source, Stufenverlauf, Kalkulationsversion
 *     (vorhanden / gesendet), erste eingehende Mail, Kanal der ersten
 *     Unterhaltung (Unterhaltungen mit Status spam zählen nicht)
 *   - Ausgaben je durchgeführtem Auftrag OHNE Kategorie advertising (Werbung
 *     steht nur in der Zeile Werbekosten; bewusst anders als `getProfitSummary`),
 *     Personalkosten je Auftrag (`personalkostenJeAuftrag`, dieselbe Regel wie
 *     `getProfitSummary`)
 *   - Werbekosten (Kategorie `advertising`) beider Zeiträume
 *   - Website-Zuordnung (`attributeDeals`, PostHog) nur für Aufträge, deren
 *     Herkunft sonst website/direkt/unbekannt wäre; mit Zeitlimit, Fehler
 *     ergeben `webDatenStand: "nicht_verfuegbar"`.
 *
 * Umsatzsteuer: wie heute. `auftragCent` ist brutto (Rechnung brutto,
 * angenommener Betrag, Festpreis); Ausgaben und Personalkosten sind die
 * gebuchten Beträge wie in `getProfitSummary`. Nichts wird herausgerechnet.
 *
 * 60 Sekunden je Workspace, Zeitraum und Firma; gleichzeitige Aufrufe teilen
 * sich ein Promise, Fehler werden nicht gemerkt (wie die Übersicht). Darunter
 * ein kurzer Zwischenspeicher je Workspace für die Grunddaten (`ladeLeadsRoh`
 * und Nicht-Leads), damit die zwölf Schlüssel (4 Zeiträume × 3 Firmen) das
 * Board nicht je einzeln laden.
 */
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { berlinDateString } from "@/lib/berlin-date";
import { alsJson, zeilen } from "@/lib/db-werte";
import { offenAus } from "@/lib/geld";
import type { LeadRoh, StufeZeile } from "@/lib/leads-board-bauen";
import {
  KATEGORIEN_ANGEBOT,
  brauchtWebHerkunft,
  herkunftAbleiten,
  imZeitraum,
  kanalAbleiten,
  stufenAbleiten,
  webHerkunftAusLabel,
  zeitraumGrenzen,
  type HerkunftEingabe,
  type HerkunftSchluessel,
  type KanalTyp,
  type UmsatzQuellenAntwort,
  type UqAuftrag,
  type UqAuftragBasis,
  type WebDatenStand,
  type Zeitraum,
  type ZeitraumGrenzen,
} from "@/lib/umsatz-quellen";
import { personalkostenJeAuftrag } from "@/services/auftragskosten";
import { loadNonLeadDealIds } from "@/services/kontaktart";
import { ladeLeadsRoh } from "@/services/leads-board";
import { isPosthogConfigured } from "@/services/website-analytics";
import { attributeDeals } from "@/services/website-insights";

/** So lange gilt eine Antwort je Workspace, Zeitraum und Firma. */
export const UMSATZ_QUELLEN_CACHE_MS = 60_000;
/** So lange gelten die Grunddaten (Board und Nicht-Leads) je Workspace. */
export const GRUNDDATEN_CACHE_MS = 30_000;
/** Höchstens so lange wartet die Seite auf die Website-Zuordnung. */
export const WEB_ZEITLIMIT_MS = 8_000;

const cache = new Map<string, { bis: number; wert: Promise<UmsatzQuellenAntwort> }>();

interface Grunddaten {
  geladen: Awaited<ReturnType<typeof ladeLeadsRoh>>;
  nonLead: Set<string>;
}
/** Schlüssel ist allein die Workspace-ID; jeder Eintrag trägt sie zusätzlich und wird beim Lesen geprüft. */
const grundCache = new Map<string, { ws: string; bis: number; wert: Promise<Grunddaten> }>();

/** Nur für Tests. */
export function umsatzQuellenCacheLeeren(): void {
  cache.clear();
  grundCache.clear();
}

/** Abgelaufene Einträge entfernen, damit beide Zwischenspeicher nicht wachsen. */
function aufraeumen(t: number): void {
  for (const [k, e] of cache) if (e.bis <= t) cache.delete(k);
  for (const [k, e] of grundCache) if (e.bis <= t) grundCache.delete(k);
}

/**
 * Board-Rohdaten und Nicht-Lead-IDs eines Workspace, kurz zwischengespeichert.
 * Unabhängig von Zeitraum und Firma (beides filtert erst `umsatzQuellenLesen`).
 */
function grunddatenLaden(ws: string, jetzt: Date): Promise<Grunddaten> {
  const t = jetzt.getTime();
  const treffer = grundCache.get(ws);
  if (treffer && treffer.ws === ws && treffer.bis > t) return treffer.wert;
  const wert = Promise.all([ladeLeadsRoh(ws, jetzt), loadNonLeadDealIds(ws)]).then(([geladen, nonLead]) => ({ geladen, nonLead }));
  grundCache.set(ws, { ws, bis: t + GRUNDDATEN_CACHE_MS, wert });
  wert.catch(() => {
    if (grundCache.get(ws)?.wert === wert) grundCache.delete(ws);
  });
  return wert;
}

function idListe(ids: readonly string[]) {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
}

const wahr = (v: unknown): boolean => v === true || v === "t" || v === "true";
const KANAL_TYPEN = new Set<KanalTyp>(["email", "whatsapp", "sms"]);

interface Signale {
  payloadSource: string | null;
  verlaufStufen: string[];
  /** Irgendeine Kalkulationsversion (jeder Status). */
  versionVorhanden: boolean;
  versionGesendet: boolean;
  ersteMailAbsender: string | null;
  ersteKanal: KanalTyp | null;
}

/**
 * Eine Abfrage für alle Kohorten-Deals. Workspace-Grenze über das Deals-Objekt;
 * Nebentabellen mit eigener `workspace_id` zusätzlich darauf begrenzt.
 */
async function signaleLesen(ws: string, ids: readonly string[]): Promise<Map<string, Signale>> {
  const aus = new Map<string, Signale>();
  if (ids.length === 0) return aus;
  const res = await db.execute(sql`
    SELECT r.id AS deal_id,
           pl.source AS payload_source,
           ver.stufen AS verlauf_stufen,
           EXISTS (
             SELECT 1 FROM deal_calculation_versions cv
             WHERE cv.workspace_id = ${ws} AND cv.deal_record_id = r.id
           ) AS version_vorhanden,
           EXISTS (
             SELECT 1 FROM deal_calculation_versions cv
             WHERE cv.workspace_id = ${ws} AND cv.deal_record_id = r.id AND cv.sent_at IS NOT NULL
           ) AS version_gesendet,
           mail.from_address AS erste_mail,
           conv.kanal AS erste_kanal
    FROM records r
    INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
    LEFT JOIN LATERAL (
      SELECT rv.json_value ->> 'source' AS source
      FROM record_values rv
      INNER JOIN attributes a ON a.id = rv.attribute_id AND a.object_id = o.id AND a.slug = 'moving_lead_payload'
      WHERE rv.record_id = r.id AND rv.json_value IS NOT NULL
      ORDER BY rv.sort_order, rv.id
      LIMIT 1
    ) pl ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(DISTINCT ev.payload ->> 'toStatusId') AS stufen
      FROM activity_events ev
      WHERE ev.workspace_id = ${ws} AND ev.record_id = r.id AND ev.event_type = 'deal.stage_changed'
        AND ev.payload ->> 'toStatusId' IS NOT NULL
    ) ver ON true
    LEFT JOIN LATERAL (
      SELECT m.from_address
      FROM inbox_messages m
      INNER JOIN inbox_conversations ic ON ic.id = m.conversation_id AND ic.workspace_id = ${ws}
      INNER JOIN channel_accounts ca ON ca.id = ic.channel_account_id AND ca.workspace_id = ${ws}
      WHERE ic.deal_record_id = r.id AND m.workspace_id = ${ws} AND ic.status <> 'spam'
        AND m.direction = 'inbound' AND ca.channel_type = 'email'
      ORDER BY coalesce(m.sent_at, m.created_at), m.id
      LIMIT 1
    ) mail ON true
    LEFT JOIN LATERAL (
      SELECT ca.channel_type::text AS kanal
      FROM inbox_conversations ic
      INNER JOIN channel_accounts ca ON ca.id = ic.channel_account_id AND ca.workspace_id = ${ws}
      WHERE ic.workspace_id = ${ws} AND ic.deal_record_id = r.id AND ic.status <> 'spam'
      ORDER BY ic.created_at, ic.id
      LIMIT 1
    ) conv ON true
    WHERE r.id IN (${idListe(ids)})
  `);
  for (const z of zeilen<{
    deal_id: string;
    payload_source: string | null;
    verlauf_stufen: unknown;
    version_vorhanden: unknown;
    version_gesendet: unknown;
    erste_mail: string | null;
    erste_kanal: string | null;
  }>(res)) {
    const stufen = alsJson(z.verlauf_stufen);
    aus.set(z.deal_id, {
      payloadSource: z.payload_source ?? null,
      verlaufStufen: Array.isArray(stufen) ? stufen.filter((s): s is string => typeof s === "string") : [],
      versionVorhanden: wahr(z.version_vorhanden),
      versionGesendet: wahr(z.version_gesendet),
      ersteMailAbsender: z.erste_mail ?? null,
      ersteKanal: z.erste_kanal && KANAL_TYPEN.has(z.erste_kanal as KanalTyp) ? (z.erste_kanal as KanalTyp) : null,
    });
  }
  return aus;
}

/** numeric-Text → Cent (exakt bei zwei Nachkommastellen). */
const zuCent = (v: unknown): number => {
  const n = Math.round(Number(v) * 100);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Ausgaben je Auftrag in Cent, nur dieser Workspace, OHNE Kategorie
 * `advertising`. Bewusste Abweichung von `getProfitSummary` (alle Kategorien):
 * Werbung steht hier nur in der Zeile Werbekosten und nie in Gewinn oder Marge.
 */
async function ausgabenJeAuftrag(ws: string, ids: readonly string[]): Promise<Map<string, number>> {
  const aus = new Map<string, number>();
  if (ids.length === 0) return aus;
  const res = await db.execute(sql`
    SELECT e.deal_record_id AS deal_id, sum(e.amount)::text AS summe
    FROM expenses e
    WHERE e.workspace_id = ${ws} AND e.deal_record_id IN (${idListe(ids)})
      AND e.category IS DISTINCT FROM 'advertising'
    GROUP BY e.deal_record_id
  `);
  for (const z of zeilen<{ deal_id: string; summe: unknown }>(res)) aus.set(z.deal_id, zuCent(z.summe));
  return aus;
}

/**
 * Werbekosten (`advertising`) für Zeitraum und Vorzeitraum. Firma: Schnappschuss
 * `operating_company_id`, sonst die Firma am Deal (wie die Zahlungen der Übersicht).
 */
async function werbekostenLesen(
  ws: string,
  g: ZeitraumGrenzen,
  firma: string | null,
): Promise<{ jetzt: number; vorher: number }> {
  const res = await db.execute(sql`
    SELECT e.date::text AS tag,
           e.amount::text AS betrag,
           COALESCE(e.operating_company_id, firma.referenced_record_id) AS firma_id
    FROM expenses e
    LEFT JOIN LATERAL (
      SELECT rv.referenced_record_id
      FROM record_values rv
      INNER JOIN attributes a ON a.id = rv.attribute_id AND a.slug = 'operating_company'
      INNER JOIN objects o ON o.id = a.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
      WHERE e.operating_company_id IS NULL
        AND rv.record_id = e.deal_record_id
        AND rv.referenced_record_id IS NOT NULL
      ORDER BY rv.sort_order, rv.id
      LIMIT 1
    ) firma ON true
    WHERE e.workspace_id = ${ws}
      AND e.category = 'advertising'
      AND e.date >= ${g.vorVon}::date
      AND e.date <= ${g.bis}::date
  `);
  let jetzt = 0;
  let vorher = 0;
  for (const z of zeilen<{ tag: unknown; betrag: unknown; firma_id: string | null }>(res)) {
    if (firma !== null && z.firma_id !== firma) continue;
    const tag = typeof z.tag === "string" ? z.tag.slice(0, 10) : null;
    if (!tag) continue;
    if (imZeitraum(tag, g.von, g.bis)) jetzt += zuCent(z.betrag);
    else if (imZeitraum(tag, g.vorVon, g.vorBis)) vorher += zuCent(z.betrag);
  }
  return { jetzt, vorher };
}

/**
 * Startet `start(signal)` und wartet höchstens `ms`; danach Fehler und
 * `abort()` auf das Signal, damit laufende Abfragen (PostHog-fetch) abbrechen.
 * Ein später Fehler des Originals wird geschluckt.
 */
function mitZeitlimit<T>(start: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctrl = new AbortController();
  const p = start(ctrl.signal);
  p.catch(() => {});
  let t: ReturnType<typeof setTimeout> | undefined;
  const zeit = new Promise<never>((_, reject) => {
    t = setTimeout(() => {
      reject(new Error(`Zeitlimit ${ms} ms`));
      ctrl.abort(new Error(`Zeitlimit ${ms} ms`));
    }, ms);
  });
  return Promise.race([p, zeit]).finally(() => clearTimeout(t));
}

/**
 * Website-Herkunft für die übergebenen Deals über `attributeDeals`
 * (von Hand verknüpfter Besuch, sonst Anfrage-Nr. in eingehenden Nachrichten).
 * Ohne PostHog-Schlüssel, bei Fehler oder nach `zeitlimitMs`: leere Map und
 * `nicht_verfuegbar`; nach dem Zeitlimit wird die Anfrage abgebrochen. Wirft nie.
 */
export async function webHerkunftLaden(
  ws: string,
  dealIds: readonly string[],
  zeitlimitMs: number = WEB_ZEITLIMIT_MS,
): Promise<{ stand: WebDatenStand; herkunft: Map<string, HerkunftSchluessel> }> {
  const herkunft = new Map<string, HerkunftSchluessel>();
  if (!isPosthogConfigured()) return { stand: "nicht_verfuegbar", herkunft };
  if (dealIds.length === 0) return { stand: "ok", herkunft };
  try {
    const treffer = await mitZeitlimit((signal) => attributeDeals(ws, [...dealIds], { signal }), zeitlimitMs);
    for (const [dealId, a] of treffer) herkunft.set(dealId, webHerkunftAusLabel(a.quelle));
    return { stand: "ok", herkunft };
  } catch (err) {
    console.error("[umsatz-quellen] Website-Zuordnung nicht verfügbar:", err instanceof Error ? err.message : err);
    return { stand: "nicht_verfuegbar", herkunft: new Map() };
  }
}

/** Ein Deal der Kohorte mit allem, was vor der Website-Zuordnung feststeht. */
interface Vorstufe {
  roh: LeadRoh;
  angelegtTag: string;
  stufe: StufeZeile | null;
  eingabe: HerkunftEingabe;
  signale: Signale | null;
}

async function umsatzQuellenLesen(
  ws: string,
  zeitraum: Zeitraum,
  firma: string | null,
  jetzt: Date,
): Promise<UmsatzQuellenAntwort> {
  const grenzen = zeitraumGrenzen(zeitraum, berlinDateString(jetzt));
  const [{ geladen, nonLead }, werbung] = await Promise.all([grunddatenLaden(ws, jetzt), werbekostenLesen(ws, grenzen, firma)]);
  const stufen = new Map(geladen.stufen.map((s) => [s.id, s]));
  const quellenTitel = new Map(geladen.stamm.quellen.map((q) => [q.id, q.label]));

  // Kohorte: angelegt in Zeitraum oder Vorzeitraum, Firma passt, kein Nicht-Lead.
  const kohorte = geladen.roh.flatMap((r) => {
    const angelegtTag = berlinDateString(new Date(r.erstelltAm));
    if (!imZeitraum(angelegtTag, grenzen.vorVon, grenzen.bis)) return [];
    if (firma !== null && r.firmaId !== firma) return [];
    const stufe = (r.stufeId ? stufen.get(r.stufeId) : null) ?? null;
    if (nonLead.has(r.id) || stufe?.kategorie === "kein_lead") return [];
    return [{ roh: r, angelegtTag, stufe }];
  });
  const ids = kohorte.map((k) => k.roh.id);
  const signale = await signaleLesen(ws, ids);

  const vorstufen: Vorstufe[] = kohorte.map((k) => {
    const s = signale.get(k.roh.id) ?? null;
    return {
      ...k,
      signale: s,
      eingabe: {
        quelleTitel: k.roh.quelleId ? (quellenTitel.get(k.roh.quelleId) ?? null) : null,
        payloadSource: s?.payloadSource ?? null,
        ersteMailAbsender: s?.ersteMailAbsender ?? null,
        ersteUnterhaltungKanal: s?.ersteKanal ?? null,
      },
    };
  });

  const durchIds = vorstufen.filter((v) => v.stufe?.kategorie === "done_unpaid" || v.stufe?.kategorie === "paid").map((v) => v.roh.id);
  const webIds = vorstufen.filter((v) => brauchtWebHerkunft(v.eingabe)).map((v) => v.roh.id);
  const [ausgaben, personal, web] = await Promise.all([
    ausgabenJeAuftrag(ws, durchIds),
    personalkostenJeAuftrag(ws, durchIds),
    webHerkunftLaden(ws, webIds),
  ]);

  const auftraege: UqAuftrag[] = [];
  const vorher: UqAuftragBasis[] = [];
  for (const v of vorstufen) {
    const r = v.roh;
    const eingabe: HerkunftEingabe = { ...v.eingabe, webHerkunft: web.herkunft.get(r.id) ?? null };
    const { herkunft, sicherheit } = herkunftAbleiten(eingabe);
    const verlaufAngebot = (v.signale?.verlaufStufen ?? []).some((id) => {
      const k = stufen.get(id)?.kategorie;
      return k != null && KATEGORIEN_ANGEBOT.includes(k);
    });
    const st = stufenAbleiten({
      kategorie: v.stufe?.kategorie ?? null,
      // Nur eine Kalkulationsversion zählt (eine Person hat die Kalkulation geöffnet
      // oder ein Angebot gemacht), nicht der Maschinen-Zwischenspeicher deal_calculations.
      hatKalkulation: v.signale?.versionVorhanden ?? false,
      hatBesichtigung: r.besichtigungAm != null,
      hatAngebot: r.angebot != null || (v.signale?.versionGesendet ?? false) || r.dokumente.kvErstesAm != null,
      verlaufAngebot,
    });
    const auftragCent = offenAus({
      rechnung: r.rechnung ? { status: r.rechnung.status, bruttoCent: r.rechnung.bruttoCent } : null,
      annahmeCent: r.annahme?.cent ?? null,
      festpreis: r.angebot?.festpreisEuro ?? null,
      istStunden: r.angebot?.istStunden ?? false,
      zahlungen: [],
    }).gesamtCent;
    const personalCent = personal.get(r.id) ?? 0;
    const basis: UqAuftragBasis = {
      id: r.id,
      angelegtTag: v.angelegtTag,
      firmaId: r.firmaId,
      herkunft,
      sicherheit,
      kanal: kanalAbleiten(eingabe),
      ...st,
      auftragCent,
      kostenCent: st.durchgefuehrt ? (ausgaben.get(r.id) ?? 0) + personalCent : null,
      kostenUnvollstaendig: st.durchgefuehrt && personalCent <= 0,
    };
    if (imZeitraum(v.angelegtTag, grenzen.von, grenzen.bis)) {
      auftraege.push({ ...basis, name: r.name, stufe: v.stufe?.label ?? null });
    } else {
      vorher.push(basis);
    }
  }
  const neuesteZuerst = (a: UqAuftragBasis, b: UqAuftragBasis) => b.angelegtTag.localeCompare(a.angelegtTag) || a.id.localeCompare(b.id);
  auftraege.sort(neuesteZuerst);
  vorher.sort(neuesteZuerst);

  return {
    zeitraum,
    firma,
    firmen: geladen.stamm.firmen.map((f) => ({ id: f.id, name: f.name })),
    grenzen,
    auftraege,
    vorher,
    werbekostenCent: werbung.jetzt,
    vorherWerbekostenCent: werbung.vorher,
    webDatenStand: web.stand,
    stand: jetzt.toISOString(),
  };
}

/** `GET /api/v1/umsatz-quellen`. `firma` null = alle Betriebsfirmen. */
export function ladeUmsatzQuellen(
  ws: string,
  zeitraum: Zeitraum,
  firma: string | null,
  jetzt: Date = new Date(),
): Promise<UmsatzQuellenAntwort> {
  const schluessel = `${ws}|${zeitraum}|${firma ?? "*"}`;
  const t = jetzt.getTime();
  const treffer = cache.get(schluessel);
  if (treffer && treffer.bis > t) return treffer.wert;
  aufraeumen(t);
  const wert = umsatzQuellenLesen(ws, zeitraum, firma, jetzt);
  cache.set(schluessel, { bis: t + UMSATZ_QUELLEN_CACHE_MS, wert });
  wert.catch(() => {
    if (cache.get(schluessel)?.wert === wert) cache.delete(schluessel);
  });
  return wert;
}
