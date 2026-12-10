/**
 * Updates je Lead: Quelle einer Notiz und der lesbare Verlauf aus
 * `activity_events`. Reine Funktionen, ohne Datenbank und ohne React.
 */

export type NotizQuelle = "mensch" | "bot" | "system";

/** Wirksame Quelle: alte Zeilen ohne Verfasser stammen vom System (Nachfass). */
export function notizQuelle(gespeichert: string | null | undefined, createdBy: string | null): NotizQuelle {
  if (gespeichert === "bot" || gespeichert === "system") return gespeichert;
  return createdBy ? "mensch" : "system";
}

/** Eine Notiz, wie die API sie für das Updates-Panel liefert. */
export interface UpdateNotiz {
  id: string;
  title: string;
  content: unknown;
  source: NotizQuelle;
  authorName: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Name in der Kopfzeile eines Updates. */
export function verfasserName(n: Pick<UpdateNotiz, "source" | "authorName">): string {
  if (n.authorName && n.authorName.trim() !== "") return n.authorName;
  return n.source === "bot" ? "Bot" : n.source === "system" ? "System" : "Team";
}

/** Zwei Buchstaben für den Kreis: „Grok Bot“ → „GB“, „Dario“ → „DA“. */
export function kuerzel(name: string): string {
  const teile = name.trim().split(/\s+/).filter(Boolean);
  if (teile.length === 0) return "?";
  const roh = teile.length === 1 ? teile[0].slice(0, 2) : teile[0][0] + teile[teile.length - 1][0];
  return roh.toUpperCase();
}

// ── Verlauf ──────────────────────────────────────────────────────────────────

export type VerlaufArt = "stufe" | "dokument" | "nachricht" | "notiz" | "zahlung" | "ki" | "sonst";

export interface VerlaufEintrag {
  id: string;
  art: VerlaufArt;
  titel: string;
  zusatz: string | null;
  /** ISO-Zeit. */
  am: string;
}

export interface VerlaufEreignis {
  id: string;
  eventType: string;
  payload: unknown;
  createdAt: Date | string;
}

const KANAL: Record<string, string> = { whatsapp: "WhatsApp", email: "E-Mail", sms: "SMS", kleinanzeigen: "Kleinanzeigen" };

function text(p: Record<string, unknown>, schluessel: string): string {
  const w = p[schluessel];
  return typeof w === "string" ? w.trim() : "";
}

function kanal(p: Record<string, unknown>): string | null {
  const k = text(p, "channelType") || text(p, "channel");
  return k ? `über ${KANAL[k.toLowerCase()] ?? k}` : null;
}

/** Feste Texte je Ereignis; alles Unbekannte fällt weg, damit keine Rohnamen im Verlauf stehen. */
const FEST: Record<string, { art: VerlaufArt; titel: string }> = {
  "customer.marked_paid": { art: "zahlung", titel: "Kunde meldet: bezahlt" },
  "payment.meldung_bestaetigt": { art: "zahlung", titel: "Zahlungsmeldung bestätigt" },
  "payment.meldung_verworfen": { art: "zahlung", titel: "Zahlungsmeldung verworfen" },
  "payment.bar_erhalten": { art: "zahlung", titel: "Barzahlung erhalten" },
  "payment.geaendert": { art: "zahlung", titel: "Zahlung geändert" },
  "payment.storniert": { art: "zahlung", titel: "Zahlung storniert" },
  "invoice.storniert": { art: "dokument", titel: "Rechnung storniert" },
  "quotation.put": { art: "dokument", titel: "Kostenvoranschlag gespeichert" },
  "kva.annahme_aufgehoben": { art: "dokument", titel: "Annahme des Kostenvoranschlags aufgehoben" },
  "kalkulation.pakete_geschaltet": { art: "dokument", titel: "Pakete in der Kalkulation geändert" },
  "inventar.korrigiert": { art: "sonst", titel: "Inventar korrigiert" },
  "consent.eingetragen": { art: "sonst", titel: "Einwilligung eingetragen" },
  "portal.notification_sent": { art: "nachricht", titel: "Hinweis zum Portal gesendet" },
  "person.merge": { art: "sonst", titel: "Kontakt zusammengeführt" },
  "person.unmerge": { art: "sonst", titel: "Kontakt wieder getrennt" },
};

/** Ein Ereignis als Zeile im Verlauf; null für stille, technische und unbekannte Ereignisse. */
export function verlaufZeile(ev: VerlaufEreignis): VerlaufEintrag | null {
  const p = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
  if (p.silent === true) return null;
  const am = typeof ev.createdAt === "string" ? ev.createdAt : ev.createdAt.toISOString();
  const zeile = (art: VerlaufArt, titel: string, zusatz: string | null = null): VerlaufEintrag => ({
    id: ev.id,
    art,
    titel,
    zusatz: zusatz && zusatz.trim() !== "" ? zusatz : null,
    am,
  });

  switch (ev.eventType) {
    case "deal.stage_changed": {
      const nach = text(p, "toLabel") || text(p, "to") || text(p, "newStageTitle");
      return zeile("stufe", nach ? `Stufe auf „${nach}“ gesetzt` : "Stufe geändert", text(p, "reason"));
    }
    case "message.received":
      return zeile("nachricht", "Nachricht vom Kunden", [kanal(p), text(p, "subject")].filter(Boolean).join(" · "));
    case "message.sent":
      return zeile("nachricht", "Nachricht gesendet", kanal(p));
    case "ai.insights_extracted":
      return zeile("ki", "KI-Analyse", text(p, "note") || text(p, "summary"));
    case "ai.field_enrichment": {
      const feld = text(p, "fieldLabel") || "Feld";
      const wert = text(p, "valueLabel");
      return zeile("ki", `KI: ${feld}${wert ? ` → ${wert}` : ""}`, text(p, "reason"));
    }
    case "agent.action": {
      const aktion = text(p, "action");
      if (aktion === "no_op") return null;
      const titel = aktion === "ask" ? "KI-Assistent: Rückfrage gesendet" : aktion === "handoff" ? "KI-Assistent: ans Team übergeben" : "KI-Assistent";
      return zeile("ki", titel, text(p, "ownerNote") || text(p, "message"));
    }
    default: {
      const fest = FEST[ev.eventType];
      return fest ? zeile(fest.art, fest.titel, text(p, "reason") || text(p, "note")) : null;
    }
  }
}

/** Verlauf eines Deals, neueste zuerst: Ereignisse plus je Notiz eine Zeile ohne Inhalt. */
export function verlaufAus(
  ereignisse: VerlaufEreignis[],
  notizen: Pick<UpdateNotiz, "id" | "source" | "authorName" | "createdAt">[],
  angelegtAm: string | null
): VerlaufEintrag[] {
  const liste: VerlaufEintrag[] = [];
  for (const ev of ereignisse) {
    const z = verlaufZeile(ev);
    if (z) liste.push(z);
  }
  for (const n of notizen) {
    liste.push({ id: `notiz-${n.id}`, art: "notiz", titel: "Update geschrieben", zusatz: verfasserName(n), am: n.createdAt });
  }
  if (angelegtAm) liste.push({ id: "angelegt", art: "sonst", titel: "Lead angelegt", zusatz: null, am: angelegtAm });
  return liste.sort((a, b) => Date.parse(b.am) - Date.parse(a.am));
}

/** Filter im Verlauf. */
export const VERLAUF_FILTER: { wert: VerlaufArt | "alle"; label: string }[] = [
  { wert: "alle", label: "Alles" },
  { wert: "stufe", label: "Stufe" },
  { wert: "dokument", label: "Dokumente" },
  { wert: "nachricht", label: "Nachrichten" },
  { wert: "notiz", label: "Updates" },
  { wert: "zahlung", label: "Zahlungen" },
];

// ── Dateien ──────────────────────────────────────────────────────────────────

/** Woher ein Bild stammt: vom Kunden, von uns gesendet oder intern hochgeladen. */
export type FotoHerkunft = "kunde" | "wir" | "intern";
