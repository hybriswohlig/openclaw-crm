/**
 * Fotoanalyse als eigene Warteschlange (2026-09-29). Vorher lief sie im
 * Antwort-Lauf des Agenten und dauerte bis zu 270 Sekunden; zusammen mit der
 * Lead-Auswertung sprengte das Vercels 300-Sekunden-Grenze, der Lauf wurde
 * abgebrochen und der Kunde (Lead "Patrick") bekam nie einen Entwurf.
 * Jetzt merkt der Agent neue Fotos nur vor, der Cron /api/cron/fotos-analysieren
 * arbeitet sie ab (höchstens zwei Versuche je Stapel in 24 Stunden).
 *
 * Ein Foto je Stapel, vier gleichzeitig (2026-10-09, Lead „Jonas“: nur 2 von 11
 * Fotos ausgewertet). Stapel mit 2 Fotos brauchten 122 bis 281 s, die Hälfte lief
 * in die 270-s-Grenze, gescheiterte Stapel wurden aufgegeben, und je Lauf alle
 * 10 Minuten ging nur ein Stapel durch. Mit knapper Antwort und Grok-Effort low
 * dauert ein Foto 28 bis 67 s. Gescheiterte Mehrfoto-Stapel werden in
 * Einzelfotos aufgeteilt statt aufgegeben; erst ein Einzelfoto, das zweimal
 * scheitert, wird den internen Nummern gemeldet.
 *
 * Der Cron sammelt außerdem Fotos ein, die der Agent nie vorgemerkt hat
 * (2026-10-12): Der Agent kommt nur bei nicht pausierten Unterhaltungen, in
 * denen der Kunde zuletzt geschrieben hat, bis zum Vormerken. 12 Leads seit
 * 30.09. blieben so ohne Fotoanalyse, 10 davon pausiert; Umzugsgut leer, KV falsch.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, gt, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentEvents } from "@/db/schema/agent";
import { dealNumbers } from "@/db/schema/financial";
import { inboxConversations, inboxMessageAttachments, inboxMessages } from "@/db/schema/inbox";
import { attributes } from "@/db/schema/objects";
import { recordValues } from "@/db/schema/records";
import { getAdvancedStageIds, getDealStageId } from "./agent/agent-shared";
import { fotoItemsUebernehmen, fotosErkennen, loadDealInventoryPhotos } from "./deal-inventory";
import { istFotoQuelle } from "./pdf-seiten";
import { sendeAnInterne } from "./intern/intern-senden";
import { getObjectBySlug } from "./objects";
import { kalkulationAnstossen } from "./rechner/ausloeser";

const FENSTER_MS = 24 * 60 * 60_000;
/** Rückblick für den Hinweis im KV-Fenster: auch ältere gescheiterte Fotos zählen. */
const STAND_FENSTER_MS = 30 * 24 * 60 * 60_000;
/** Ein Versuch ohne Ergebnis gilt so lange als laufend (Lauf höchstens 300 s). */
const LAEUFT_MS = 6 * 60_000;
/**
 * Nach einem Fehlschlag kommt das Foto erst so viel später wieder dran: fällt
 * der VPS kurz aus, sollen nicht alle Fotos in zwei Läufen ihre Versuche
 * verbrauchen und aufgegeben werden.
 */
const WIEDERHOLEN_NACH_MS = 30 * 60_000;
const MAX_VERSUCHE = 2;
/** Fotos je Analyse-Stapel, siehe Kopfkommentar. */
export const FOTOS_JE_LAUF = 1;
/** Stapel je Cron-Lauf, gleichzeitig erkannt. */
export const GLEICHZEITIG = 4;
/** Kleinere Bilder sind fast immer Logos und Symbole aus E-Mail-Signaturen. */
const MIN_FOTO_BYTES = 20_000;
/** Erst ab diesem Alter einsammeln: ein Schub aus mehreren Fotos soll erst ganz ankommen. */
const EINSAMMELN_AB_MS = 3 * 60_000;
/**
 * Kandidaten je Lauf, nur gegen Ausreißer. Fotos fortgeschrittener Leads
 * bekommen nie einen Stapel und bleiben 24 Stunden Kandidaten; unter einer
 * knappen Grenze könnten neuere davon ein älteres Foto verdrängen, bis es aus
 * dem Fenster fällt. Ein Tag Kundenfotos liegt weit darunter.
 */
const EINSAMMELN_HOECHSTENS = 1000;
/** Danach hört das Einsammeln auf, der Rest kommt im nächsten Lauf; die 300 s gehören der Erkennung. */
const EINSAMMELN_BUDGET_MS = 30_000;
/**
 * Rückblick für „schon vorgemerkt“: ein Stapel, der ein Foto nennt, ist jünger
 * als das Foto, und das ist höchstens 24 Stunden alt; eine Stunde Puffer.
 */
const VORGEMERKT_FENSTER_MS = FENSTER_MS + 60 * 60_000;

export function inStapel<T>(ids: readonly T[], groesse: number): T[][] {
  const stapel: T[][] = [];
  for (let i = 0; i < ids.length; i += groesse) stapel.push(ids.slice(i, i + groesse));
  return stapel;
}

interface OffenerStapel {
  id: number;
  workspaceId: string;
  dealRecordId: string | null;
  payload: unknown;
}

interface SpaeteresEreignis {
  eventType: string;
  payload: unknown;
  createdAt?: Date;
}

function fotoIds(o: Pick<OffenerStapel, "payload">): string[] {
  return ((o.payload as { attachmentIds?: unknown[] }).attachmentIds ?? []).filter(
    (x): x is string => typeof x === "string"
  );
}

function bezugVon(e: SpaeteresEreignis): number | null {
  const bezug = (e.payload as { bezug?: unknown }).bezug;
  return typeof bezug === "number" ? bezug : null;
}

/** Je Stapel: Versuche, Fehler, letzter Versuch, erledigt, gemeldet. */
function stapelLage(spaeter: readonly SpaeteresEreignis[]) {
  const lage = new Map<number, { versuche: number; fehler: number; letzterVersuch: number; erledigt: boolean; aufgeteilt: boolean; gemeldet: boolean }>();
  const von = (id: number) => {
    let l = lage.get(id);
    if (!l) lage.set(id, (l = { versuche: 0, fehler: 0, letzterVersuch: 0, erledigt: false, aufgeteilt: false, gemeldet: false }));
    return l;
  };
  for (const e of spaeter) {
    const bezug = bezugVon(e);
    if (bezug === null) continue;
    const l = von(bezug);
    if (e.eventType === "fotos_erledigt") {
      l.erledigt = true;
      if ((e.payload as { aufgeteilt?: unknown }).aufgeteilt != null) l.aufgeteilt = true;
    } else if (e.eventType === "fotos_aufgegeben") l.gemeldet = true;
    else if (e.eventType === "fotos_fehler") l.fehler++;
    else if (e.eventType === "fotos_versuch") {
      l.versuche++;
      l.letzterVersuch = Math.max(l.letzterVersuch, e.createdAt?.getTime() ?? 0);
    }
  }
  return (id: number) => lage.get(id) ?? { versuche: 0, fehler: 0, letzterVersuch: 0, erledigt: false, aufgeteilt: false, gemeldet: false };
}

/** Abwechselnd je Lead, damit 24 Fotos eines Leads die anderen nicht blockieren. */
function abwechselndJeLead<T extends OffenerStapel>(stapel: readonly T[]): T[] {
  const jeLead = new Map<string, T[]>();
  for (const o of stapel) {
    const liste = jeLead.get(o.dealRecordId ?? "") ?? [];
    liste.push(o);
    jeLead.set(o.dealRecordId ?? "", liste);
  }
  const reihen = [...jeLead.values()];
  const ergebnis: T[] = [];
  for (let i = 0; ergebnis.length < stapel.length; i++) {
    for (const reihe of reihen) if (reihe[i]) ergebnis.push(reihe[i]!);
  }
  return ergebnis;
}

/**
 * Was dieser Lauf tut: gescheiterte Einzelfotos melden, Mehrfoto-Stapel (alte
 * oder gescheiterte) in Einzelfotos aufteilen, dann bis zu GLEICHZEITIG
 * Einzelfotos erkennen, ein zweiter Versuch frühestens 30 Minuten nach dem
 * ersten. Stapel mit einem laufenden Versuch bleiben unberührt.
 */
export function planeLauf<T extends OffenerStapel>(input: {
  offen: T[];
  spaeter: SpaeteresEreignis[];
  jetzt: Date;
}): { aufgeben: T[]; aufteilen: T[]; naechste: T[] } {
  const lage = stapelLage(input.spaeter);
  const laeuft = (o: T) => {
    const l = lage(o.id);
    return l.versuche > l.fehler && input.jetzt.getTime() - l.letzterVersuch < LAEUFT_MS;
  };
  const offen = input.offen.filter((o) => !lage(o.id).erledigt && o.dealRecordId && !laeuft(o));
  const einzeln = offen.filter((o) => fotoIds(o).length <= FOTOS_JE_LAUF);
  return {
    aufgeben: einzeln.filter((o) => lage(o.id).versuche >= MAX_VERSUCHE && !lage(o.id).gemeldet),
    aufteilen: offen.filter((o) => fotoIds(o).length > FOTOS_JE_LAUF),
    naechste: abwechselndJeLead(
      einzeln.filter((o) => {
        const l = lage(o.id);
        return l.versuche < MAX_VERSUCHE && (l.versuche === 0 || input.jetzt.getTime() - l.letzterVersuch >= WIEDERHOLEN_NACH_MS);
      })
    ).slice(0, GLEICHZEITIG),
  };
}

/**
 * Fotos eines Leads für den Hinweis im KV-Fenster, je Foto gezählt: ausgewertet
 * (in irgendeinem erledigten Stapel), offen (Stapel im 24-Stunden-Fenster, der
 * noch läuft oder aufgeteilt wird) oder gescheitert (aufgegeben, zweimal
 * gescheitert oder aus dem Fenster gefallen, ohne je ausgewertet zu sein).
 */
export function fotoStandBerechnen(input: {
  stapel: Array<OffenerStapel & { createdAt: Date }>;
  spaeter: SpaeteresEreignis[];
  jetzt: Date;
}): { offen: number; gescheitert: number } {
  const lage = stapelLage(input.spaeter);
  const ausgewertet = new Set<string>();
  const offen = new Set<string>();
  const gescheitert = new Set<string>();
  for (const s of input.stapel) {
    const l = lage(s.id);
    if (l.aufgeteilt) continue;
    const ids = fotoIds(s);
    if (l.erledigt) {
      ids.forEach((id) => ausgewertet.add(id));
      continue;
    }
    const imFenster = input.jetzt.getTime() - s.createdAt.getTime() < FENSTER_MS;
    const aufgegeben = l.gemeldet || l.fehler >= MAX_VERSUCHE;
    const wirdNochBearbeitet = imFenster && (ids.length > FOTOS_JE_LAUF || !aufgegeben);
    ids.forEach((id) => (wirdNochBearbeitet ? offen : gescheitert).add(id));
  }
  const zaehle = (menge: Set<string>, ohne: Set<string>[]) => [...menge].filter((id) => ohne.every((m) => !m.has(id))).length;
  return { offen: zaehle(offen, [ausgewertet]), gescheitert: zaehle(gescheitert, [ausgewertet, offen]) };
}

/** Foto-Stand eines Leads aus der Datenbank (für das KV-Fenster). */
export async function fotoStand(dealRecordId: string, jetzt = new Date()): Promise<{ offen: number; gescheitert: number }> {
  const seit = new Date(jetzt.getTime() - STAND_FENSTER_MS);
  const stapel = await db
    .select({ id: agentEvents.id, workspaceId: agentEvents.workspaceId, dealRecordId: agentEvents.dealRecordId, payload: agentEvents.payload, createdAt: agentEvents.createdAt })
    .from(agentEvents)
    .where(and(eq(agentEvents.dealRecordId, dealRecordId), eq(agentEvents.eventType, "fotos_offen"), gt(agentEvents.createdAt, seit)));
  if (stapel.length === 0) return { offen: 0, gescheitert: 0 };
  const spaeter = await db
    .select({ eventType: agentEvents.eventType, payload: agentEvents.payload })
    .from(agentEvents)
    .where(
      and(
        eq(agentEvents.dealRecordId, dealRecordId),
        inArray(agentEvents.eventType, ["fotos_erledigt", "fotos_fehler", "fotos_aufgegeben"]),
        gt(agentEvents.createdAt, seit)
      )
    );
  return fotoStandBerechnen({ stapel, spaeter, jetzt });
}

/**
 * Führt Schritte je Schlüssel nacheinander aus, verschiedene Schlüssel
 * laufen nebeneinander. Ein Fehler hält den nächsten Schritt nicht auf.
 */
export function nacheinanderJe() {
  const ketten = new Map<string, Promise<unknown>>();
  return <T>(schluessel: string, schritt: () => Promise<T>): Promise<T> => {
    const lauf = (ketten.get(schluessel) ?? Promise.resolve()).then(schritt, schritt);
    ketten.set(schluessel, lauf.catch(() => undefined));
    return lauf;
  };
}

export function alarmText(input: { bezeichnung: string; fotos: number; fehler: string | null }): string {
  const fotos = input.fotos === 1 ? "1 Foto" : `${input.fotos} Fotos`;
  return [
    `${fotos} zu ${input.bezeichnung} ${input.fotos === 1 ? "konnte" : "konnten"} nach ${MAX_VERSUCHE} Versuchen nicht ausgewertet werden${input.fehler ? ` (${input.fehler})` : ""}.`,
    "Bitte das Umzugsgut von Hand prüfen oder ergänzen, bevor ein KV rausgeht.",
  ].join("\n");
}

function offenSchluessel(dealRecordId: string, ids: readonly string[]): string {
  return `fotos-offen:${dealRecordId}:${createHash("sha1").update([...ids].sort().join(",")).digest("hex").slice(0, 16)}`;
}

/**
 * Schlüssel eines Teilstapels: mit dem Elternstapel, sonst schluckte ein alter
 * Stapel mit demselben Foto den neuen still (onConflictDoNothing), während der
 * Elternstapel schon als aufgeteilt gilt.
 */
export function teilSchluessel(dealRecordId: string, ids: readonly string[], elternId: number): string {
  return `${offenSchluessel(dealRecordId, ids)}:aus:${elternId}`;
}

/** Gibt die Zahl neu angelegter Stapel zurück (ein Foto je Stapel); schon vorgemerkte zählen nicht. */
export async function fotosVormerken(
  workspaceId: string,
  dealRecordId: string,
  conversationId: string | null,
  attachmentIds: readonly string[]
): Promise<number> {
  if (attachmentIds.length === 0) return 0;
  const stapel = inStapel([...attachmentIds].sort(), FOTOS_JE_LAUF);
  const neu = await db
    .insert(agentEvents)
    .values(
      stapel.map((ids) => ({
        workspaceId,
        dealRecordId,
        conversationId,
        engine: "inventar",
        eventType: "fotos_offen",
        payload: { attachmentIds: ids },
        idempotencyKey: offenSchluessel(dealRecordId, ids),
      }))
    )
    .onConflictDoNothing()
    .returning({ id: agentEvents.id });
  return neu.length;
}

/**
 * Fotos, die das Büro über „Fotos analysieren“ von Hand ausgewertet hat, als
 * erledigten Stapel vermerken; sonst warnte das KV-Fenster weiter vor ihnen.
 * Offene Stapel des Leads, deren Fotos alle dabei waren, gelten damit auch als
 * erledigt; sonst erkennte der Cron sie noch einmal und legte fast gleiche
 * Zeilen im Umzugsgut an. Ein Versuch, der gerade läuft, kann noch Zeilen
 * übernehmen; das nehmen wir hin.
 */
export async function fotosManuellAusgewertet(
  workspaceId: string,
  dealRecordId: string,
  attachmentIds: readonly string[],
  jetzt = new Date()
): Promise<void> {
  if (attachmentIds.length === 0) return;
  const ausgewertet = new Set(attachmentIds);
  await db.transaction(async (tx) => {
    const offen = await tx
      .select({ id: agentEvents.id, payload: agentEvents.payload })
      .from(agentEvents)
      .where(
        and(
          eq(agentEvents.dealRecordId, dealRecordId),
          eq(agentEvents.eventType, "fotos_offen"),
          gt(agentEvents.createdAt, new Date(jetzt.getTime() - FENSTER_MS))
        )
      );
    const [stapel] = await tx
      .insert(agentEvents)
      .values({
        workspaceId,
        dealRecordId,
        engine: "inventar",
        eventType: "fotos_offen",
        payload: { attachmentIds: [...attachmentIds], manuell: true },
      })
      .returning({ id: agentEvents.id });
    if (!stapel) return;
    // Schon erledigte Stapel tragen denselben Schlüssel und bleiben, wie sie sind.
    const mitErledigt = offen.filter((o) => {
      const ids = fotoIds(o);
      return ids.length > 0 && ids.every((id) => ausgewertet.has(id));
    });
    await tx
      .insert(agentEvents)
      .values([
        {
          workspaceId,
          dealRecordId,
          engine: "inventar",
          eventType: "fotos_erledigt",
          payload: { bezug: stapel.id, manuell: true, analysiert: attachmentIds.length },
          idempotencyKey: `fotos-erledigt:${stapel.id}`,
        },
        ...mitErledigt.map((o) => ({
          workspaceId,
          dealRecordId,
          engine: "inventar",
          eventType: "fotos_erledigt",
          payload: { bezug: o.id, manuell: true },
          idempotencyKey: `fotos-erledigt:${o.id}`,
        })),
      ])
      .onConflictDoNothing();
  });
}

export interface FotoKandidat {
  id: string;
  workspaceId: string;
  dealRecordId: string | null;
  conversationId: string;
  mimeType: string;
  fileSize: number;
  createdAt: Date;
}

/** Fotos eines Leads aus einer Unterhaltung, die zusammen vorgemerkt werden. */
interface EinsammelGruppe {
  workspaceId: string;
  dealRecordId: string;
  conversationId: string;
  attachmentIds: string[];
}

/**
 * Welche Kundenfotos der Cron selbst vormerkt, je Lead und Unterhaltung: Bilder
 * ab MIN_FOTO_BYTES, 3 Minuten bis 24 Stunden alt, an Leads, die nicht
 * fortgeschritten sind (Angebot raus oder später, dieselbe Grenze wie beim
 * Agenten). Die Abfrage filtert schon so vor, hier steht die Regel; was schon
 * vorgemerkt ist, schließt nur die Abfrage aus.
 */
export function einsammelPlan(input: {
  kandidaten: ReadonlyArray<FotoKandidat & { stufe: string | null }>;
  /** Status-IDs fortgeschrittener Stufen (getAdvancedStageIds), IDs sind über alle Workspaces eindeutig. */
  fortgeschritten: ReadonlySet<string>;
  jetzt: Date;
}): EinsammelGruppe[] {
  const gruppen = new Map<string, EinsammelGruppe>();
  for (const k of input.kandidaten) {
    const alter = input.jetzt.getTime() - k.createdAt.getTime();
    if (!k.dealRecordId || !istFotoQuelle(k.mimeType) || k.fileSize < MIN_FOTO_BYTES) continue;
    if (alter < EINSAMMELN_AB_MS || alter >= FENSTER_MS) continue;
    if (k.stufe && input.fortgeschritten.has(k.stufe)) continue;
    const schluessel = `${k.workspaceId}:${k.dealRecordId}:${k.conversationId}`;
    const gruppe = gruppen.get(schluessel) ?? { workspaceId: k.workspaceId, dealRecordId: k.dealRecordId, conversationId: k.conversationId, attachmentIds: [] };
    gruppe.attachmentIds.push(k.id);
    gruppen.set(schluessel, gruppe);
  }
  return [...gruppen.values()];
}

/**
 * Kundenfotos, die noch in keinem Stapel stehen: eingehend, an einem Lead
 * (Spur „lead“), Bild ab MIN_FOTO_BYTES, 3 Minuten bis 24 Stunden alt. Ob die
 * Unterhaltung pausiert ist oder das Büro schon geantwortet hat, spielt keine
 * Rolle. Vorgemerkt heißt: in einem fotos_offen desselben Leads, auch von Hand
 * ausgewertet (manuell: true); ein Foto, das an einen anderen Lead gehängt
 * wurde, wird für den neuen eingesammelt. Neueste zuerst, zur Grenze siehe
 * EINSAMMELN_HOECHSTENS.
 */
export function einsammelAbfrage(jetzt: Date) {
  const a = inboxMessageAttachments;
  const vorgemerkt = sql`select 1 from ${agentEvents} where ${and(
    eq(agentEvents.workspaceId, a.workspaceId),
    eq(agentEvents.dealRecordId, a.dealRecordId),
    eq(agentEvents.eventType, "fotos_offen"),
    gt(agentEvents.createdAt, new Date(jetzt.getTime() - VORGEMERKT_FENSTER_MS)),
    sql`${agentEvents.payload} -> 'attachmentIds' @> jsonb_build_array(${a.id})`
  )}`;
  return db
    .select({
      id: a.id,
      workspaceId: a.workspaceId,
      dealRecordId: a.dealRecordId,
      conversationId: a.conversationId,
      mimeType: a.mimeType,
      fileSize: a.fileSize,
      createdAt: a.createdAt,
    })
    .from(a)
    .innerJoin(inboxMessages, eq(inboxMessages.id, a.messageId))
    .innerJoin(inboxConversations, eq(inboxConversations.id, a.conversationId))
    .where(
      and(
        eq(inboxMessages.direction, "inbound"),
        eq(inboxConversations.lane, "lead"),
        isNotNull(a.dealRecordId),
        sql`(lower(split_part(${a.mimeType}, ';', 1)) like 'image/%' or lower(split_part(${a.mimeType}, ';', 1)) in ('application/pdf', 'application/x-pdf'))`,
        gte(a.fileSize, MIN_FOTO_BYTES),
        gt(a.createdAt, new Date(jetzt.getTime() - FENSTER_MS)),
        lte(a.createdAt, new Date(jetzt.getTime() - EINSAMMELN_AB_MS)),
        sql`not exists (${vorgemerkt})`
      )
    )
    .orderBy(desc(a.createdAt))
    .limit(EINSAMMELN_HOECHSTENS);
}

/**
 * Merkt Kundenfotos vor, die der Agent nie vorgemerkt hat (siehe Kopfkommentar),
 * und gibt die Zahl der neu vorgemerkten zurück. Die Stufe wird gelesen wie beim
 * Agenten (runForWorkspace, processConversation). Stapel und Schlüssel wie beim
 * Agenten: merken beide dasselbe Foto vor, bleibt es ein Stapel. Lead für Lead,
 * bis EINSAMMELN_BUDGET_MS verbraucht ist; `uhr` nur für Tests.
 */
export async function fotosEinsammeln(jetzt = new Date(), uhr: () => number = Date.now): Promise<number> {
  const schluss = uhr() + EINSAMMELN_BUDGET_MS;
  const kandidaten = await einsammelAbfrage(jetzt);
  if (kandidaten.length === 0) return 0;
  const dealsObjekt = new Map<string, string | null>();
  const fortgeschritten = new Set<string>();
  for (const workspaceId of new Set(kandidaten.map((k) => k.workspaceId))) {
    const deals = await getObjectBySlug(workspaceId, "deals");
    dealsObjekt.set(workspaceId, deals?.id ?? null);
    if (deals) for (const id of await getAdvancedStageIds(deals.id)) fortgeschritten.add(id);
  }
  const jeLead = new Map<string, FotoKandidat[]>();
  for (const k of kandidaten) if (k.dealRecordId) jeLead.set(k.dealRecordId, [...(jeLead.get(k.dealRecordId) ?? []), k]);
  const leads = [...jeLead];
  let vorgemerkt = 0;
  for (let i = 0; i < leads.length; i++) {
    if (uhr() > schluss) {
      console.warn(`[inventar-fotos] Einsammeln nach ${EINSAMMELN_BUDGET_MS / 1000} s angehalten, ${leads.length - i} Lead(s) im nächsten Lauf`);
      break;
    }
    const [dealRecordId, fotos] = leads[i]!;
    const objekt = dealsObjekt.get(fotos[0]!.workspaceId);
    const stufe = fortgeschritten.size > 0 && objekt ? await getDealStageId(objekt, dealRecordId) : null;
    for (const g of einsammelPlan({ kandidaten: fotos.map((k) => ({ ...k, stufe })), fortgeschritten, jetzt })) {
      vorgemerkt += await fotosVormerken(g.workspaceId, g.dealRecordId, g.conversationId, g.attachmentIds);
    }
  }
  return vorgemerkt;
}

/** „Auftrag 2026-074, Beatrice Fallscheer“ für die interne Meldung. */
async function dealBezeichnung(dealRecordId: string): Promise<string> {
  const [nr] = await db
    .select({ dealNumber: dealNumbers.dealNumber })
    .from(dealNumbers)
    .where(eq(dealNumbers.dealRecordId, dealRecordId))
    .limit(1);
  const [name] = await db
    .select({ text: recordValues.textValue })
    .from(recordValues)
    .innerJoin(attributes, eq(recordValues.attributeId, attributes.id))
    .where(and(eq(recordValues.recordId, dealRecordId), eq(attributes.slug, "name")))
    .limit(1);
  const teile = [nr?.dealNumber ? `Auftrag ${nr.dealNumber}` : "Lead", name?.text ?? null].filter(Boolean);
  return teile.length > 1 ? teile.join(", ") : `Lead ${dealRecordId.slice(0, 8)}`;
}

/** Gescheiterte Stapel eines Leads einmalig melden, eine Nachricht für alle. */
async function aufgebenUndMelden(stapelListe: readonly OffenerStapel[], fehler: string | null): Promise<void> {
  let fotos = 0;
  for (const stapel of stapelListe) {
    const gebucht = await db
      .insert(agentEvents)
      .values({
        workspaceId: stapel.workspaceId,
        dealRecordId: stapel.dealRecordId,
        engine: "inventar",
        eventType: "fotos_aufgegeben",
        payload: { bezug: stapel.id },
        idempotencyKey: `fotos-aufgegeben:${stapel.id}`,
      })
      .onConflictDoNothing()
      .returning({ id: agentEvents.id });
    if (gebucht.length > 0) fotos += fotoIds(stapel).length;
  }
  const erster = stapelListe[0];
  if (fotos === 0 || !erster) return;
  try {
    const bezeichnung = await dealBezeichnung(erster.dealRecordId!);
    await sendeAnInterne(erster.workspaceId, alarmText({ bezeichnung, fotos, fehler }), { nachholen: true });
  } catch (err) {
    console.error("[inventar-fotos] Meldung fehlgeschlagen:", err);
  }
}

/** Mehrfoto-Stapel in Einzelfotos neu vormerken und den alten schließen. */
async function aufteilen(stapel: OffenerStapel): Promise<void> {
  const ids = fotoIds(stapel);
  await db
    .insert(agentEvents)
    .values(
      inStapel(ids, FOTOS_JE_LAUF).map((teil) => ({
        workspaceId: stapel.workspaceId,
        dealRecordId: stapel.dealRecordId,
        engine: "inventar",
        eventType: "fotos_offen",
        payload: { attachmentIds: teil },
        idempotencyKey: teilSchluessel(stapel.dealRecordId!, teil, stapel.id),
      }))
    )
    .onConflictDoNothing();
  await db
    .insert(agentEvents)
    .values({
      workspaceId: stapel.workspaceId,
      dealRecordId: stapel.dealRecordId,
      engine: "inventar",
      eventType: "fotos_erledigt",
      payload: { bezug: stapel.id, aufgeteilt: Math.ceil(ids.length / FOTOS_JE_LAUF) },
      idempotencyKey: `fotos-erledigt:${stapel.id}`,
    })
    .onConflictDoNothing();
}

interface Ergebnis {
  stapel: number;
  ergebnis: string;
}

/**
 * Bis zu GLEICHZEITIG offene Einzelfotos erkennen; leere Liste, wenn nichts
 * offen ist. Der Versuch wird vor der Analyse gezählt: bricht Vercel den Lauf
 * ab, zählt er trotzdem, und nach zwei Versuchen wird das Foto gemeldet. Die
 * Erkennung läuft gleichzeitig, das Übernehmen ins Umzugsgut je Lead
 * nacheinander, damit dasselbe Sofa auf zwei Fotos nicht zwei Zeilen anlegt.
 */
export async function fotosAbarbeiten(jetzt = new Date()): Promise<Ergebnis[]> {
  // Zuerst einsammeln, was der Agent nie vorgemerkt hat; es kommt gleich in
  // diesem Lauf dran. Ein Fehler dabei hält die Erkennung nicht auf.
  try {
    const eingesammelt = await fotosEinsammeln(jetzt);
    if (eingesammelt > 0) console.log(`[inventar-fotos] ${eingesammelt} Foto(s) eingesammelt, die der Agent nicht vorgemerkt hatte`);
  } catch (err) {
    console.error("[inventar-fotos] Einsammeln fehlgeschlagen:", err);
  }
  const seit = new Date(jetzt.getTime() - FENSTER_MS);
  const offen = await db
    .select({ id: agentEvents.id, workspaceId: agentEvents.workspaceId, dealRecordId: agentEvents.dealRecordId, payload: agentEvents.payload })
    .from(agentEvents)
    .where(and(eq(agentEvents.eventType, "fotos_offen"), gt(agentEvents.createdAt, seit)))
    .orderBy(agentEvents.createdAt);
  if (offen.length === 0) return [];
  const spaeter = await db
    .select({ eventType: agentEvents.eventType, payload: agentEvents.payload, createdAt: agentEvents.createdAt })
    .from(agentEvents)
    .where(
      and(
        inArray(agentEvents.eventType, ["fotos_versuch", "fotos_erledigt", "fotos_fehler", "fotos_aufgegeben"]),
        gt(agentEvents.createdAt, seit)
      )
    );
  const plan = planeLauf({ offen, spaeter, jetzt });

  const aufgebenJeLead = new Map<string, OffenerStapel[]>();
  for (const stapel of plan.aufgeben) {
    aufgebenJeLead.set(stapel.dealRecordId!, [...(aufgebenJeLead.get(stapel.dealRecordId!) ?? []), stapel]);
  }
  for (const liste of aufgebenJeLead.values()) {
    const ids = new Set(liste.map((o) => o.id));
    const fehler = spaeter
      .filter((e) => e.eventType === "fotos_fehler" && ids.has(bezugVon(e) ?? -1))
      .map((e) => String((e.payload as { error?: string }).error ?? ""))
      .pop();
    await aufgebenUndMelden(liste, fehler ? fehler.slice(0, 120) : null);
  }
  for (const stapel of plan.aufteilen) await aufteilen(stapel);

  const nacheinander = nacheinanderJe();
  const geaendert = new Map<string, string>();
  const ergebnisse = await Promise.all(
    plan.naechste.map(async (stapel): Promise<Ergebnis | null> => {
      try {
        return await stapelAbarbeiten(stapel);
      } catch (err) {
        // Ein Datenbankfehler bei einem Foto hält die anderen und die Kalkulation nicht auf;
        // ohne gebuchtes Ergebnis kommt das Foto nach der Wartezeit wieder dran.
        console.error("[inventar-fotos] Stapel", stapel.id, err);
        return { stapel: stapel.id, ergebnis: `fehler: ${(err instanceof Error ? err.message : String(err)).slice(0, 80)}` };
      }
    })
  );
  // Einmal je Lead neu rechnen, nicht je Foto.
  for (const [dealRecordId, workspaceId] of geaendert) kalkulationAnstossen(workspaceId, dealRecordId);
  return ergebnisse.filter((e): e is Ergebnis => e !== null);

  async function stapelAbarbeiten(stapel: (typeof plan.naechste)[number]): Promise<Ergebnis | null> {
    const versuch = spaeter.filter((e) => e.eventType === "fotos_versuch" && bezugVon(e) === stapel.id).length + 1;
    const gebucht = await db
      .insert(agentEvents)
      .values({
        workspaceId: stapel.workspaceId,
        dealRecordId: stapel.dealRecordId,
        engine: "inventar",
        eventType: "fotos_versuch",
        payload: { bezug: stapel.id, versuch },
        idempotencyKey: `fotos-versuch:${stapel.id}:${versuch}`,
      })
      .onConflictDoNothing()
      .returning({ id: agentEvents.id });
    // Ein anderer Lauf hat diesen Versuch schon gebucht.
    if (gebucht.length === 0) return null;

    const dealRecordId = stapel.dealRecordId!;
    let fehler: string | null = null;
    let r: { analysiert: number; zugeordnet: number; neu: number } | null = null;
    try {
      const fotos = await loadDealInventoryPhotos(stapel.workspaceId, dealRecordId, fotoIds(stapel));
      const erkannt = fotos.length === 0
        ? ({ ok: false, error: "keine Kundenfotos am Lead", skipped: 0 } as const)
        // Nicht background: die Hintergrundspur des VPS hat einen Platz, vier
        // Fotos warteten aufeinander bis über die 290 s des Abrufs. Gemessen:
        // vier Grok-Fotojobs lassen die CPU zu 75 bis 94 % frei.
        // Eine Seite je Aufruf, höchstens zwei je Stapel: zwei Fotos brauchten
        // bis 281 s. Weitere PDF-Seiten kommen als eigene Stapel wieder.
        : await fotosErkennen(stapel.workspaceId, fotos, { bilderJeBatch: 1, maxBatches: 2 });
      if (!erkannt.ok) fehler = erkannt.error;
      else {
        const rest = erkannt.skippedIds ?? [];
        if (rest.length > 0) {
          await fotosVormerken(stapel.workspaceId, dealRecordId, null, rest);
        }
        const u = await nacheinander(dealRecordId, () => fotoItemsUebernehmen(stapel.workspaceId, dealRecordId, erkannt.items, erkannt));
        r = { analysiert: erkannt.analyzed, zugeordnet: u.matched, neu: u.added };
        if (u.matched + u.added > 0) geaendert.set(dealRecordId, stapel.workspaceId);
      }
    } catch (err) {
      fehler = err instanceof Error ? err.message : String(err);
    }
    await db
      .insert(agentEvents)
      .values({
        workspaceId: stapel.workspaceId,
        dealRecordId,
        engine: "inventar",
        eventType: fehler || !r ? "fotos_fehler" : "fotos_erledigt",
        payload: { bezug: stapel.id, ...(fehler || !r ? { error: (fehler ?? "").slice(0, 300), versuch } : r) },
        idempotencyKey: fehler || !r ? `fotos-fehler:${stapel.id}:${versuch}` : `fotos-erledigt:${stapel.id}`,
      })
      .onConflictDoNothing();
    return { stapel: stapel.id, ergebnis: fehler || !r ? `fehler: ${(fehler ?? "").slice(0, 80)}` : `${r.analysiert} Fotos, ${r.zugeordnet} zugeordnet, ${r.neu} neu` };
  }
}
