/**
 * Website-Sichtbarkeit und Lead-Herkunft aus PostHog.
 *
 * Alle Firmen-Websites senden an ein PostHog-Projekt ("Websites") und tragen
 * die Eigenschaft `site` (siehe tracking.js in den Website-Repos). Das CRM
 * fragt PostHog serverseitig per HogQL ab:
 *
 *   - getVisibilityOverview: Kennzahlen für die Seite /sichtbarkeit
 *   - getLeadWebHistory:     Website-Besuch zu einem Lead finden (Anfrage-Nr.
 *                            aus der WhatsApp-Nachricht, sonst Zeitfenster um
 *                            den ersten Kontakt) und den Verlauf anzeigen
 *
 * Eine bestätigte Zuordnung wird als activity_event gespeichert
 * ("website.visit_linked"), damit kein Schema-Eingriff nötig ist.
 */

import { db } from "@/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { records, recordValues } from "@/db/schema/records";
import { attributes, objects } from "@/db/schema/objects";
import { channelAccounts, inboxConversations, inboxMessages } from "@/db/schema/inbox";
import { activityEvents } from "@/db/schema/activity";
import { resolveDealOperatingCompany } from "@/services/financial";

const POSTHOG_HOST = process.env.POSTHOG_HOST || "https://eu.posthog.com";
const POSTHOG_PROJECT_ID = process.env.POSTHOG_PROJECT_ID || "283184";

/** Website-Kennungen (`site` in PostHog). */
export const WEBSITES = [
  { site: "kottke", domain: "kottke-umzuege.de" },
  { site: "ruempeltuerken", domain: "ruempeltuerken.de" },
  { site: "ceylan", domain: "ceylan-umzuege.de" },
] as const;

export type SiteKey = (typeof WEBSITES)[number]["site"];

/**
 * Betrieb im CRM → Websites, auf denen seine Leads gesucht werden. Rümpel Türken
 * teilt sich die WhatsApp-Nummer mit Ceylan, daher landen Rümpel-Anfragen oft
 * als Ceylan-Leads: Ceylan sucht deshalb auf beiden Websites. Erster Treffer gilt.
 */
const COMPANY_SITES: { match: RegExp; sites: SiteKey[] }[] = [
  { match: /r(ü|ue)mpel/i, sites: ["ruempeltuerken"] },
  { match: /kottke/i, sites: ["kottke"] },
  { match: /ceylan/i, sites: ["ceylan", "ruempeltuerken"] },
];

/** Kontakt-Events aus tracking.js. */
export const CONTACT_EVENTS = ["kontakt_whatsapp", "kontakt_anruf", "kontakt_mail", "anfrage_gesendet"];
/** Testbesuche (utm_source=claude_test / test) nie mitzählen. */
export const NOT_TEST = "coalesce(properties.quelle, '') NOT IN ('claude_test', 'test')";

export class PosthogNotConfiguredError extends Error {
  constructor() {
    super("POSTHOG_PERSONAL_API_KEY ist nicht gesetzt.");
  }
}

export function isPosthogConfigured(): boolean {
  return Boolean(process.env.POSTHOG_PERSONAL_API_KEY);
}

export function recordingUrl(sessionId: string): string {
  return `${POSTHOG_HOST}/project/${POSTHOG_PROJECT_ID}/replay/${encodeURIComponent(sessionId)}`;
}

export function dashboardUrl(): string {
  return `${POSTHOG_HOST}/project/${POSTHOG_PROJECT_ID}/dashboard/972373`;
}

export type Row = unknown[];

/**
 * HogQL-Abfrage. Werte aus Nutzereingaben immer über `values` übergeben
 * ({name} im Query), nie in den Query-Text einsetzen. Mit `signal` lässt sich
 * die Anfrage abbrechen (z. B. nach einem Zeitlimit des Aufrufers).
 */
export async function hogql(
  query: string,
  values: Record<string, string | number> = {},
  opts: { signal?: AbortSignal } = {},
): Promise<Row[]> {
  const key = process.env.POSTHOG_PERSONAL_API_KEY;
  if (!key) throw new PosthogNotConfiguredError();
  const res = await fetch(`${POSTHOG_HOST}/api/projects/${POSTHOG_PROJECT_ID}/query/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: { kind: "HogQLQuery", query, values } }),
    cache: "no-store",
    signal: opts.signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`PostHog-Abfrage fehlgeschlagen (${res.status}): ${text.slice(0, 200)}`);
  }
  const json = (await res.json()) as { results?: Row[] };
  return json.results ?? [];
}

export function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function str(v: unknown): string {
  return v == null ? "" : String(v);
}

/** "YYYY-MM-DD HH:MM:SS" in UTC, passend zu toDateTime(x, 'UTC'). */
export function utcString(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** Filter auf eine oder mehrere Websites. Nur bekannte Kennungen, daher als Literale sicher. */
export function siteFilter(sites: readonly string[] | null): { clause: string; values: Record<string, string> } {
  const known = (sites ?? []).filter((s) => WEBSITES.some((w) => w.site === s));
  if (known.length === 0) return { clause: "", values: {} };
  return { clause: `AND properties.site IN (${known.map((s) => `'${s}'`).join(", ")})`, values: {} };
}

// ─── Übersicht /sichtbarkeit ────────────────────────────────────────────────

export interface VisibilityOverview {
  configured: boolean;
  days: number;
  site: string | null;
  dashboardUrl: string;
  totals: { besuche: number; besucher: number; mitKontakt: number; kontaktquote: number | null };
  perSite: { site: string; besuche: number; mitKontakt: number; kontaktquote: number | null }[];
  daily: { tag: string; besuche: number; mitKontakt: number }[];
  sources: { quelle: string; besuche: number; mitKontakt: number; kontaktquote: number | null }[];
  contactWays: { weg: string; klicks: number }[];
  devices: { geraet: string; besuche: number; mitKontakt: number }[];
  hours: { stunde: number; besuche: number; mitKontakt: number }[];
  exits: { seite: string; abschnitt: string; besuche: number; medianSekunden: number }[];
  pages: { seite: string; besuche: number }[];
  /** Ziele (wie in Plausible): Besuche, in denen das Ziel erreicht wurde. Klickbar als Filter. */
  goals: { ziel: ZielKey; label: string; besuche: number }[];
  filters: VisibilityFilters;
  /** Plausible-Daten vor dem PostHog-Start, nur Kottke und nur ohne Filter auswertbar. */
  plausible: PlausibleHistory | null;
}

export interface PlausibleHistory {
  bis: string;
  daily: { tag: string; besuche: number }[];
  totals: { besuche: number; besucher: number; seitenaufrufe: number };
  sources: { quelle: string; besuche: number }[];
  entryPages: { seite: string; besuche: number }[];
  devices: { geraet: string; besuche: number }[];
  goals: { ziel: string; anzahl: number; besucher: number }[];
}

/** Ab diesem Tag misst PostHog; davor gibt es für Kottke nur Plausible. */
export const POSTHOG_START = "2026-09-24";

export const ZIELE = {
  whatsapp: { event: "kontakt_whatsapp", label: "WhatsApp geklickt" },
  anruf: { event: "kontakt_anruf", label: "Anrufen geklickt" },
  mail: { event: "kontakt_mail", label: "E-Mail geklickt" },
  formular: { event: "anfrage_gesendet", label: "Formular gesendet" },
  paketfinder: { event: "paketfinder_submit", label: "Paket-Finder genutzt" },
  paket: { event: "package_click", label: "Paket angeklickt" },
} as const;
export type ZielKey = keyof typeof ZIELE;

export interface VisibilityFilters {
  ziel?: ZielKey;
  quelle?: string;
  geraet?: string;
  seite?: string;
}

/** Filter aus der URL lesen; nur bekannte Ziele, Textwerte gekürzt. */
export function parseFilters(params: URLSearchParams): VisibilityFilters {
  const f: VisibilityFilters = {};
  const ziel = params.get("ziel");
  if (ziel && ziel in ZIELE) f.ziel = ziel as ZielKey;
  for (const key of ["quelle", "geraet", "seite"] as const) {
    const v = params.get(key);
    if (v) f[key] = v.slice(0, 200);
  }
  return f;
}

/**
 * Filter als HogQL-Bedingung. Textwerte gehen über `values` ({f_quelle} …),
 * Ziel-Events kommen aus der festen Liste oben.
 */
export function filterClause(filters: VisibilityFilters): { clause: string; values: Record<string, string> } {
  const parts: string[] = [];
  const values: Record<string, string> = {};
  if (filters.quelle) {
    parts.push("coalesce(properties.quelle, 'unbekannt') = {f_quelle}");
    values.f_quelle = filters.quelle;
  }
  if (filters.geraet) {
    parts.push("coalesce(properties.geraet, properties.$device_type, 'unbekannt') = {f_geraet}");
    values.f_geraet = filters.geraet;
  }
  const sessionConds: string[] = [];
  if (filters.ziel) sessionConds.push(`event = '${ZIELE[filters.ziel].event}'`);
  if (filters.seite) {
    sessionConds.push("event = '$pageview' AND properties.$pathname = {f_seite}");
    values.f_seite = filters.seite;
  }
  for (const cond of sessionConds) {
    parts.push(
      `properties.$session_id IN (SELECT properties.$session_id FROM events WHERE timestamp >= now() - toIntervalDay({days}) AND ${cond})`
    );
  }
  return { clause: parts.map((p) => `AND ${p}`).join(" "), values };
}

function hasFilters(f: VisibilityFilters) {
  return Boolean(f.ziel || f.quelle || f.geraet || f.seite);
}

function quote(part: number, total: number): number | null {
  // Kontakt- und Seitenaufruf-Sitzungen werden getrennt gezählt; an Zeitraumgrenzen kann part > total sein.
  return total > 0 ? Math.min(100, Math.round((part / total) * 1000) / 10) : null;
}

export async function getVisibilityOverview(
  days: number,
  site: string | null,
  filters: VisibilityFilters = {}
): Promise<VisibilityOverview> {
  const base: VisibilityOverview = {
    configured: isPosthogConfigured(),
    days,
    site,
    dashboardUrl: dashboardUrl(),
    totals: { besuche: 0, besucher: 0, mitKontakt: 0, kontaktquote: null },
    perSite: [],
    daily: [],
    sources: [],
    contactWays: [],
    devices: [],
    hours: [],
    exits: [],
    pages: [],
    goals: [],
    filters,
    plausible: null,
  };
  if (!base.configured) return base;

  const f = siteFilter(site ? [site] : null);
  const ff = filterClause(filters);
  const values = { ...f.values, ...ff.values, days, ph_start: `${POSTHOG_START} 00:00:00` };
  // Vor dem PostHog-Start zählt Plausible; so kann sich nichts überschneiden.
  const window = `timestamp >= now() - toIntervalDay({days}) AND timestamp >= toDateTime({ph_start}, 'Europe/Berlin') AND ${NOT_TEST} ${f.clause} ${ff.clause}`;
  // Ziele mit allen Filtern zählen: bei "Ziel: WhatsApp" zeigen die anderen Kacheln,
  // wie viele dieser Besuche zusätzlich das andere Ziel erreicht haben.
  const goalWindow = window;
  const contactIn = `event IN (${CONTACT_EVENTS.map((e) => `'${e}'`).join(", ")})`;
  const sessionsWith = (cond: string) => `uniqIf(properties.$session_id, ${cond})`;

  const wantPlausible = (!site || site === "kottke") && !hasFilters(filters) && Date.now() - days * 86400000 < Date.parse(POSTHOG_START);
  const [totals, perSite, daily, sources, ways, devices, hours, exits, pages, goals, plausible] = await Promise.all([
    hogql(
      `SELECT ${sessionsWith("event = '$pageview'")}, uniqIf(person_id, event = '$pageview'), ${sessionsWith(contactIn)}
       FROM events WHERE ${window}`,
      values
    ),
    hogql(
      `SELECT coalesce(properties.site, 'ruempeltuerken') AS s, ${sessionsWith("event = '$pageview'")} AS b, ${sessionsWith(contactIn)} AS k
       FROM events WHERE ${window} GROUP BY s ORDER BY b DESC`,
      values
    ),
    hogql(
      `SELECT toString(toDate(toTimeZone(timestamp, 'Europe/Berlin'))) AS tag, ${sessionsWith("event = '$pageview'")}, ${sessionsWith(contactIn)}
       FROM events WHERE ${window} GROUP BY tag ORDER BY tag`,
      values
    ),
    hogql(
      `SELECT coalesce(properties.quelle, 'unbekannt') AS q, ${sessionsWith("event = '$pageview'")} AS b, ${sessionsWith(contactIn)} AS k
       FROM events WHERE ${window} GROUP BY q ORDER BY b DESC LIMIT 20`,
      values
    ),
    hogql(
      `SELECT multiIf(event = 'kontakt_whatsapp', 'WhatsApp', event = 'kontakt_anruf', 'Anruf', event = 'kontakt_mail', 'E-Mail', 'Formular') AS w, count()
       FROM events WHERE ${window} AND ${contactIn} GROUP BY w ORDER BY count() DESC`,
      values
    ),
    hogql(
      `SELECT coalesce(properties.geraet, properties.$device_type, 'unbekannt') AS g, ${sessionsWith("event = '$pageview'")} AS b, ${sessionsWith(contactIn)}
       FROM events WHERE ${window} GROUP BY g ORDER BY b DESC`,
      values
    ),
    hogql(
      `SELECT toHour(toTimeZone(timestamp, 'Europe/Berlin')) AS h, ${sessionsWith("event = '$pageview'")}, ${sessionsWith(contactIn)}
       FROM events WHERE ${window} GROUP BY h ORDER BY h`,
      values
    ),
    // Pro Sitzung und Seite nur das letzte seite_verlassen; nur Besuche ohne Kontakt.
    hogql(
      `SELECT seite, abschnitt, count() AS n, round(median(sek)) FROM (
         SELECT properties.$session_id AS sid, properties.$pathname AS seite,
           argMax(coalesce(properties.letzter_abschnitt, '(oben)'), coalesce(toFloat(properties.durchgang), 1)) AS abschnitt,
           argMax(toFloat(properties.aktive_sekunden), coalesce(toFloat(properties.durchgang), 1)) AS sek
         FROM events
         WHERE ${window} AND event = 'seite_verlassen'
           AND properties.$session_id NOT IN (SELECT properties.$session_id FROM events WHERE ${window} AND ${contactIn})
         GROUP BY sid, seite)
       GROUP BY seite, abschnitt ORDER BY n DESC LIMIT 15`,
      values
    ),
    hogql(
      `SELECT properties.$pathname AS p, uniq(properties.$session_id) AS b
       FROM events WHERE ${window} AND event = '$pageview' GROUP BY p ORDER BY b DESC LIMIT 15`,
      values
    ),
    hogql(
      `SELECT ${Object.entries(ZIELE)
        .map(([k, z]) => `uniqIf(properties.$session_id, event = '${z.event}') AS ${k}`)
        .join(", ")}
       FROM events WHERE ${goalWindow}`,
      values
    ),
    wantPlausible ? getPlausibleHistory(days) : Promise.resolve(null),
  ]);

  const [t] = totals;
  base.totals = {
    besuche: num(t?.[0]),
    besucher: num(t?.[1]),
    mitKontakt: num(t?.[2]),
    kontaktquote: quote(num(t?.[2]), num(t?.[0])),
  };
  base.perSite = perSite.map((r) => ({ site: str(r[0]), besuche: num(r[1]), mitKontakt: num(r[2]), kontaktquote: quote(num(r[2]), num(r[1])) }));
  base.daily = daily.map((r) => ({ tag: str(r[0]), besuche: num(r[1]), mitKontakt: num(r[2]) }));
  base.sources = sources.map((r) => ({ quelle: str(r[0]), besuche: num(r[1]), mitKontakt: num(r[2]), kontaktquote: quote(num(r[2]), num(r[1])) }));
  base.contactWays = ways.map((r) => ({ weg: str(r[0]), klicks: num(r[1]) }));
  base.devices = devices.map((r) => ({ geraet: str(r[0]), besuche: num(r[1]), mitKontakt: num(r[2]) }));
  base.hours = hours.map((r) => ({ stunde: num(r[0]), besuche: num(r[1]), mitKontakt: num(r[2]) }));
  base.exits = exits.map((r) => ({ seite: str(r[0]), abschnitt: str(r[1]), besuche: num(r[2]), medianSekunden: num(r[3]) }));
  base.pages = pages.map((r) => ({ seite: str(r[0]), besuche: num(r[1]) }));
  const g = goals[0] ?? [];
  base.goals = (Object.keys(ZIELE) as ZielKey[])
    .map((k, i) => ({ ziel: k, label: ZIELE[k].label, besuche: num(g[i]) }))
    .filter((x) => x.besuche > 0 || x.ziel === filters.ziel);
  base.plausible = plausible;
  return base;
}

// ─── Plausible-Historie (Kottke, vor dem PostHog-Start) ──────────────────────

const PLAUSIBLE_SOURCE: Record<string, string> = {
  Google: "google_organisch",
  "Direct / None": "direkt",
  ChatGPT: "ki_assistent",
  DuckDuckGo: "andere_suche",
  Bing: "bing",
  Ecosia: "andere_suche",
  Facebook: "facebook_instagram",
  Instagram: "facebook_instagram",
};

export async function getPlausibleHistory(days: number): Promise<PlausibleHistory | null> {
  const values = { days, start: POSTHOG_START };
  // Nur Tage vor dem PostHog-Start, damit nichts doppelt zählt.
  const win = "toDate(date) >= today() - {days} AND toDate(date) < toDate({start})";
  const [daily, totals, sources, entries, devices, goals] = await Promise.all([
    hogql(`SELECT date, sum(visits) FROM plausible.timeseries WHERE ${win} GROUP BY date ORDER BY date`, values),
    hogql(`SELECT sum(visits), sum(visitors), sum(pageviews) FROM plausible.timeseries WHERE ${win}`, values),
    hogql(`SELECT source, sum(visits) AS v FROM plausible.sources WHERE ${win} GROUP BY source ORDER BY v DESC LIMIT 12`, values),
    hogql(`SELECT entry_page, sum(visits) AS v FROM plausible.entry_pages WHERE ${win} GROUP BY entry_page ORDER BY v DESC LIMIT 12`, values),
    hogql(`SELECT device, sum(visits) AS v FROM plausible.devices WHERE ${win} GROUP BY device ORDER BY v DESC`, values),
    hogql(`SELECT goal, sum(events), sum(visitors) FROM plausible.goals WHERE ${win} GROUP BY goal ORDER BY sum(events) DESC`, values),
  ]);
  if (daily.length === 0) return null;
  const t = totals[0] ?? [];
  return {
    bis: POSTHOG_START,
    daily: daily.map((r) => ({ tag: str(r[0]), besuche: num(r[1]) })),
    totals: { besuche: num(t[0]), besucher: num(t[1]), seitenaufrufe: num(t[2]) },
    sources: sources.map((r) => ({ quelle: PLAUSIBLE_SOURCE[str(r[0])] ?? str(r[0]), besuche: num(r[1]) })),
    entryPages: entries.map((r) => ({ seite: str(r[0]), besuche: num(r[1]) })),
    devices: devices.map((r) => ({ geraet: str(r[0]), besuche: num(r[1]) })),
    goals: goals.map((r) => ({ ziel: str(r[0]), anzahl: num(r[1]), besucher: num(r[2]) })),
  };
}

// ─── Lead ↔ Website-Besuch ───────────────────────────────────────────────────

/** "Anfrage-Nr. 4FKV6E" aus tracking.js (5 oder 6 Zeichen, ohne 0/O/1/I/L). */
export const REF_PATTERN = /Anfrage-Nr\.?\s*([A-HJ-KM-NP-Z2-9]{5,6})\b/i;

export function extractVisitorRef(text: string): string | null {
  const m = REF_PATTERN.exec(text || "");
  return m ? m[1].toUpperCase() : null;
}

export interface WebCandidate {
  sessionId: string;
  distinctId: string;
  site: string;
  channel: string;
  clickedAt: string;
  minutesBeforeContact: number;
  quelle: string;
  geraet: string;
  ref: string | null;
}

export interface WebTimelineItem {
  at: string;
  event: string;
  label: string;
  detail: string | null;
  sessionId: string | null;
}

export interface LeadWebHistory {
  configured: boolean;
  /** Websites des Betriebs; null = Betrieb unbekannt, dann wird überall gesucht. */
  sites: string[] | null;
  anchorAt: string | null;
  anchorSource: "whatsapp" | "email" | "sms" | "nachricht" | "lead_angelegt" | "manuell" | null;
  ref: string | null;
  match:
    | {
        by: "anfrage_nr" | "bestaetigt";
        sessionId: string;
        distinctId: string;
        firstSeen: string | null;
        visits: number;
        erstquelle: string | null;
        quelle: string | null;
        geraet: string | null;
        stadt: string | null;
        contactAt: string | null;
        minutesOnSite: number | null;
        recordingUrl: string;
        timeline: WebTimelineItem[];
        /** Abschnitte mit Anzahl Besuche, in denen sie gesehen wurden. */
        gesehen: { abschnitt: string; mal: number }[];
        paket: string | null;
        empfehlung: string | null;
        gespraech: { beobachtung: string; frage: string };
      }
    | null;
  candidates: WebCandidate[];
}

async function dealOperatingCompanyName(workspaceId: string, dealId: string): Promise<string | null> {
  const ocId = await resolveDealOperatingCompany(workspaceId, dealId);
  if (!ocId) return null;
  const [nameAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .innerJoin(objects, eq(objects.id, attributes.objectId))
    .where(and(eq(objects.workspaceId, workspaceId), eq(objects.slug, "operating_companies"), eq(attributes.slug, "name")))
    .limit(1);
  if (!nameAttr) return null;
  const [row] = await db
    .select({ text: recordValues.textValue })
    .from(recordValues)
    .where(and(eq(recordValues.recordId, ocId), eq(recordValues.attributeId, nameAttr.id)))
    .limit(1);
  return row?.text ?? null;
}

export function sitesForCompanyName(name: string | null): SiteKey[] | null {
  if (!name) return null;
  return COMPANY_SITES.find((c) => c.match.test(name))?.sites ?? null;
}

/** Erster eingehender Kontakt zum Lead: Zeitpunkt, Kanal und Text (für die Anfrage-Nr.). */
async function firstInboundContact(dealId: string) {
  const convs = await db
    .select({ id: inboxConversations.id, channelType: channelAccounts.channelType })
    .from(inboxConversations)
    .innerJoin(channelAccounts, eq(channelAccounts.id, inboxConversations.channelAccountId))
    .where(eq(inboxConversations.dealRecordId, dealId));
  if (convs.length === 0) return null;
  const msgs = await db
    .select({
      conversationId: inboxMessages.conversationId,
      body: inboxMessages.body,
      sentAt: inboxMessages.sentAt,
      createdAt: inboxMessages.createdAt,
    })
    .from(inboxMessages)
    .where(and(inArray(inboxMessages.conversationId, convs.map((c) => c.id)), eq(inboxMessages.direction, "inbound")))
    .orderBy(asc(sql`coalesce(${inboxMessages.sentAt}, ${inboxMessages.createdAt})`))
    .limit(20);
  if (msgs.length === 0) return null;
  const first = msgs[0];
  const channel = convs.find((c) => c.id === first.conversationId)?.channelType ?? null;
  const ref = msgs.map((m) => extractVisitorRef(m.body)).find(Boolean) ?? null;
  return { at: first.sentAt ?? first.createdAt, channel: String(channel ?? ""), ref };
}

async function latestLink(workspaceId: string, dealId: string) {
  const [ev] = await db
    .select({ type: activityEvents.eventType, payload: activityEvents.payload })
    .from(activityEvents)
    .where(
      and(
        eq(activityEvents.workspaceId, workspaceId),
        eq(activityEvents.recordId, dealId),
        inArray(activityEvents.eventType, ["website.visit_linked", "website.visit_unlinked"])
      )
    )
    .orderBy(desc(activityEvents.createdAt))
    .limit(1);
  if (!ev) return null;
  if (ev.type !== "website.visit_linked") return { unlinked: true as const };
  const p = ev.payload as { sessionId?: string; distinctId?: string };
  return p.sessionId && p.distinctId ? { unlinked: false as const, sessionId: p.sessionId, distinctId: p.distinctId } : null;
}

const EVENT_LABELS: Record<string, string> = {
  $pageview: "Seite geöffnet",
  abschnitt_gesehen: "Abschnitt gesehen",
  kontakt_whatsapp: "WhatsApp geklickt",
  kontakt_anruf: "Anrufen geklickt",
  kontakt_mail: "E-Mail geklickt",
  anfrage_gesendet: "Formular gesendet",
  formular_gestartet: "Formular angefangen",
  paketfinder_submit: "Paket-Finder genutzt",
  package_click: "Paket gewählt",
  seite_verlassen: "Seite verlassen",
};

async function buildMatch(
  by: "anfrage_nr" | "bestaetigt",
  distinctId: string,
  sessionId: string
): Promise<NonNullable<LeadWebHistory["match"]>> {
  const values = { did: distinctId, sid: sessionId };
  const [summary, timeline] = await Promise.all([
    hogql(
      `SELECT min(timestamp), uniq(properties.$session_id),
         argMin(properties.erstquelle, timestamp), argMax(properties.quelle, timestamp),
         argMax(properties.geraet, timestamp), argMax(properties.$geoip_city_name, timestamp),
         countIf(event IN (${CONTACT_EVENTS.map((e) => `'${e}'`).join(", ")}) AND properties.$session_id = {sid}),
         maxIf(timestamp, event IN (${CONTACT_EVENTS.map((e) => `'${e}'`).join(", ")}) AND properties.$session_id = {sid})
       FROM events WHERE distinct_id = {did} AND timestamp >= now() - INTERVAL 180 DAY`,
      values
    ),
    hogql(
      `SELECT timestamp, event, properties.$pathname, properties.abschnitt, properties.wo, properties.$session_id,
         properties.recommendation, properties.package_tier, properties.aktive_sekunden
       FROM events
       WHERE distinct_id = {did} AND timestamp >= now() - INTERVAL 180 DAY
         AND event IN ('$pageview', 'abschnitt_gesehen', 'formular_gestartet', 'paketfinder_submit', 'package_click', 'seite_verlassen', ${CONTACT_EVENTS.map((e) => `'${e}'`).join(", ")})
       ORDER BY timestamp DESC LIMIT 200`,
      values
    ),
  ]);
  const s = summary[0] ?? [];
  // Neueste 200 Events laden (damit der Kontakt sicher dabei ist), dann chronologisch anzeigen.
  const items: WebTimelineItem[] = [...timeline]
    .reverse()
    .map((r) => {
      const event = str(r[1]);
      const detail =
        event === "$pageview"
          ? str(r[2])
          : event === "abschnitt_gesehen"
            ? str(r[3])
            : event.startsWith("kontakt_")
              ? str(r[4]) || null
              : event === "paketfinder_submit"
                ? str(r[6]) || null
                : event === "package_click"
                  ? str(r[7]) || null
                  : event === "seite_verlassen"
                    ? `${num(r[8])} s aktiv`
                    : null;
      return { at: str(r[0]), event, label: EVENT_LABELS[event] ?? event, detail, sessionId: str(r[5]) || null };
    });
  // Was hat die Person sich angesehen? Grundlage für den Gesprächseinstieg.
  const seenBySection = new Map<string, Set<string>>();
  let paket: string | null = null;
  let empfehlung: string | null = null;
  for (const t of items) {
    if (t.event === "abschnitt_gesehen" && t.detail) {
      const set = seenBySection.get(t.detail) ?? new Set<string>();
      set.add(t.sessionId ?? "");
      seenBySection.set(t.detail, set);
    }
    if (t.event === "package_click" && t.detail) paket = t.detail;
    if (t.event === "paketfinder_submit" && t.detail) empfehlung = t.detail;
  }
  const gesehen = [...seenBySection.entries()]
    .map(([abschnitt, set]) => ({ abschnitt, mal: set.size }))
    .sort((a, b) => b.mal - a.mal);
  const gespraech = conversationStarter(gesehen, paket, empfehlung);

  const firstSeen = s[0] ? str(s[0]) : null;
  // maxIf liefert ohne Treffer 1970-01-01, deshalb über den Zähler absichern.
  const contactAt = num(s[6]) > 0 && s[7] ? str(s[7]) : null;
  const minutesOnSite =
    firstSeen && contactAt ? Math.max(0, Math.round((Date.parse(contactAt) - Date.parse(firstSeen)) / 60000)) : null;
  return {
    by,
    sessionId,
    distinctId,
    firstSeen,
    visits: num(s[1]),
    erstquelle: s[2] ? str(s[2]) : null,
    quelle: s[3] ? str(s[3]) : null,
    geraet: s[4] ? str(s[4]) : null,
    stadt: s[5] ? str(s[5]) : null,
    contactAt,
    minutesOnSite,
    recordingUrl: recordingUrl(sessionId),
    timeline: items,
    gesehen,
    paket,
    empfehlung,
    gespraech,
  };
}

/** Regelbasiert, ohne KI: Beobachtung und eine mögliche erste Frage. */
export function conversationStarter(
  gesehen: { abschnitt: string; mal: number }[],
  paket: string | null,
  empfehlung: string | null
): { beobachtung: string; frage: string } {
  const find = (re: RegExp) => gesehen.find((g) => re.test(g.abschnitt));
  const preise = find(/preis|paket|kosten|rechner/i);
  const bewertungen = find(/bewertung/i);
  const teile: string[] = [];
  if (preise) teile.push(preise.mal > 1 ? `Kennt die Preise schon (in ${preise.mal} Besuchen angesehen).` : "Kennt die Preise schon.");
  if (empfehlung) teile.push(`Der Paket-Finder hat „${empfehlung}“ empfohlen.`);
  if (paket) teile.push(`Hat „${paket}“ angeklickt.`);
  teile.push(bewertungen ? "Hat die Bewertungen gelesen." : "Bewertungen nicht angesehen.");
  const wunsch = paket ?? empfehlung;
  const frage = wunsch
    ? `„Sie hatten sich ${wunsch} angesehen. Passt das so, oder sollen wir etwas weglassen oder dazunehmen?“`
    : preise
      ? "„Sie kennen unsere Preise schon. Was ist Ihnen beim Umzug am wichtigsten?“"
      : "„Was ist Ihnen bei Ihrem Umzug am wichtigsten, und bis wann soll es erledigt sein?“";
  return { beobachtung: teile.join(" "), frage };
}

/**
 * Website-Verlauf eines Leads. `atOverride` setzt den Kontaktzeitpunkt von Hand,
 * z. B. die Uhrzeit eines Anrufs, wenn der Lead erst später angelegt wurde.
 */
export async function getLeadWebHistory(
  workspaceId: string,
  dealId: string,
  atOverride: Date | null
): Promise<LeadWebHistory> {
  const companyName = await dealOperatingCompanyName(workspaceId, dealId);
  const sites = sitesForCompanyName(companyName);
  const result: LeadWebHistory = {
    configured: isPosthogConfigured(),
    sites,
    anchorAt: null,
    anchorSource: null,
    ref: null,
    match: null,
    candidates: [],
  };

  const inbound = await firstInboundContact(dealId);
  result.ref = inbound?.ref ?? null;
  if (atOverride) {
    result.anchorAt = atOverride.toISOString();
    result.anchorSource = "manuell";
  } else if (inbound?.at) {
    result.anchorAt = inbound.at.toISOString();
    const c = inbound.channel.toLowerCase();
    result.anchorSource = c.includes("whatsapp") ? "whatsapp" : c.includes("email") ? "email" : c.includes("sms") ? "sms" : "nachricht";
  } else {
    const [rec] = await db.select({ createdAt: records.createdAt }).from(records).where(eq(records.id, dealId)).limit(1);
    if (rec) {
      result.anchorAt = rec.createdAt.toISOString();
      result.anchorSource = "lead_angelegt";
    }
  }

  if (!result.configured) return result;

  // 1) Von Hand bestätigte Zuordnung. Wurde sie gelöst, keine automatische Zuordnung mehr.
  const linked = await latestLink(workspaceId, dealId);
  if (linked && !linked.unlinked) {
    result.match = await buildMatch("bestaetigt", linked.distinctId, linked.sessionId);
    return result;
  }

  // 2) Anfrage-Nr. aus der WhatsApp-Nachricht, nur auf der Website des Betriebs
  //    und bis zu 30 Tage vor dem Kontakt; die Sitzung am nächsten am Kontakt gewinnt.
  if (result.ref && !linked?.unlinked && result.anchorAt) {
    const anchor = new Date(result.anchorAt);
    const f = siteFilter(sites);
    const rows = await hogql(
      `SELECT distinct_id, properties.$session_id AS sid, max(timestamp) AS t
       FROM events
       WHERE properties.besucher_ref = {ref} ${f.clause}
         AND timestamp >= toDateTime({from}, 'UTC') AND timestamp <= toDateTime({to}, 'UTC')
       GROUP BY distinct_id, sid ORDER BY abs(dateDiff('second', t, toDateTime({anchor}, 'UTC'))) ASC LIMIT 1`,
      {
        ref: result.ref,
        ...f.values,
        from: utcString(new Date(anchor.getTime() - 30 * 24 * 60 * 60 * 1000)),
        to: utcString(new Date(anchor.getTime() + 24 * 60 * 60 * 1000)),
        anchor: utcString(anchor),
      }
    );
    if (rows[0]) {
      result.match = await buildMatch("anfrage_nr", str(rows[0][0]), str(rows[0][1]));
      return result;
    }
  }

  // 3) Kandidaten: Kontakt-Klicks auf der Firmen-Website kurz vor dem ersten Kontakt
  if (result.anchorAt) {
    const anchor = new Date(result.anchorAt);
    const from = new Date(anchor.getTime() - 60 * 60 * 1000);
    const to = new Date(anchor.getTime() + 10 * 60 * 1000);
    const f = siteFilter(sites);
    // Zeiten als UTC übergeben; ohne Zeitzone liest HogQL sie in der Projektzeit (Berlin).
    const rows = await hogql(
      `SELECT properties.$session_id, distinct_id, coalesce(properties.site, ''), event, max(timestamp) AS t,
         any(properties.quelle), any(properties.geraet), any(properties.besucher_ref)
       FROM events
       WHERE timestamp >= toDateTime({from}, 'UTC') AND timestamp <= toDateTime({to}, 'UTC')
         AND event IN (${CONTACT_EVENTS.map((e) => `'${e}'`).join(", ")})
         AND ${NOT_TEST} ${f.clause}
       GROUP BY properties.$session_id, distinct_id, properties.site, event
       ORDER BY t DESC LIMIT 20`,
      { ...f.values, from: utcString(from), to: utcString(to) }
    );
    const channelLabel: Record<string, string> = {
      kontakt_whatsapp: "WhatsApp",
      kontakt_anruf: "Anruf",
      kontakt_mail: "E-Mail",
      anfrage_gesendet: "Formular",
    };
    result.candidates = rows
      .map((r) => {
        const clickedAt = str(r[4]);
        return {
          sessionId: str(r[0]),
          distinctId: str(r[1]),
          site: str(r[2]),
          channel: channelLabel[str(r[3])] ?? str(r[3]),
          clickedAt,
          minutesBeforeContact: Math.round((anchor.getTime() - Date.parse(clickedAt)) / 60000),
          quelle: str(r[5]),
          geraet: str(r[6]),
          ref: r[7] ? str(r[7]) : null,
        };
      })
      .sort((a, b) => Math.abs(a.minutesBeforeContact) - Math.abs(b.minutesBeforeContact));
  }
  return result;
}

/**
 * Prüft, dass die Sitzung wirklich einen Kontakt-Klick auf der Website des
 * Betriebs hatte, damit niemand beliebige Besucher an einen Lead hängt.
 */
export async function isLinkableVisit(
  workspaceId: string,
  dealId: string,
  sessionId: string,
  distinctId: string
): Promise<boolean> {
  const f = siteFilter(sitesForCompanyName(await dealOperatingCompanyName(workspaceId, dealId)));
  const rows = await hogql(
    `SELECT count() FROM events
     WHERE distinct_id = {did} AND properties.$session_id = {sid} ${f.clause}
       AND event IN (${CONTACT_EVENTS.map((e) => `'${e}'`).join(", ")})
       AND timestamp >= now() - INTERVAL 180 DAY`,
    { ...f.values, did: distinctId, sid: sessionId }
  );
  return num(rows[0]?.[0]) > 0;
}

async function writeLinkEvent(input: {
  workspaceId: string;
  dealId: string;
  type: "website.visit_linked" | "website.visit_unlinked";
  payload: Record<string, unknown>;
  actorId: string | null;
}): Promise<void> {
  // Direkt schreiben statt emitEvent: hier ist das Event der gespeicherte Zustand,
  // ein Fehler darf nicht verschluckt werden.
  await db.insert(activityEvents).values({
    workspaceId: input.workspaceId,
    recordId: input.dealId,
    objectSlug: "deals",
    eventType: input.type,
    payload: input.payload,
    actorId: input.actorId,
  });
}

export async function linkLeadWebVisit(input: {
  workspaceId: string;
  dealId: string;
  sessionId: string;
  distinctId: string;
  actorId: string | null;
}): Promise<void> {
  await writeLinkEvent({
    workspaceId: input.workspaceId,
    dealId: input.dealId,
    type: "website.visit_linked",
    payload: { sessionId: input.sessionId, distinctId: input.distinctId },
    actorId: input.actorId,
  });
}

export async function unlinkLeadWebVisit(input: { workspaceId: string; dealId: string; actorId: string | null }): Promise<void> {
  await writeLinkEvent({ workspaceId: input.workspaceId, dealId: input.dealId, type: "website.visit_unlinked", payload: {}, actorId: input.actorId });
}
