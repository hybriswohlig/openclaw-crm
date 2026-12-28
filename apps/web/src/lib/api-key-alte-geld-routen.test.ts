import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALTE_GELD_ROUTEN,
  geldScopeNoetig,
  isReadOnlyApiKeyScopes,
  scopesMitGeld,
} from "@/lib/api-key-scopes";

/**
 * Sperre W2 (Rest): die alten Geld-Routen außerhalb von /api/v1/geld. Eine
 * Liste, Pfad plus Methode; dieser Test sichert sie gegen die vorhandenen
 * `route.ts`-Dateien ab, auch gegen künftige Routen, die Geld schreiben.
 */
const API = path.join(__dirname, "..", "app", "api");
const V1 = path.join(API, "v1");

function routeDateien(wurzel: string): string[] {
  const dateien: string[] = [];
  const lauf = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = path.join(d, n);
      if (statSync(p).isDirectory()) lauf(p);
      else if (n === "route.ts") dateien.push(p);
    }
  };
  lauf(wurzel);
  return dateien;
}

/** `app/api/v1/deals/[recordId]/expenses/route.ts` → `/api/v1/deals/[id]/expenses`. */
function pfadVonDatei(datei: string): string {
  const rel = path.relative(path.join(__dirname, "..", "app"), path.dirname(datei));
  return "/" + rel.split(path.sep).map((s) => (/^\[.+\]$/.test(s) ? "[id]" : s)).join("/");
}

function methoden(text: string): string[] {
  return [...text.matchAll(/export (?:async )?(?:function|const) (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
}

const DATEIEN = routeDateien(V1);
const PFADE = new Map(DATEIEN.map((d) => [pfadVonDatei(d), d]));

/** Dateien, die API-Schlüssel annehmen (alle anderen haben eine eigene Anmeldung). */
const API_SCHLUESSEL_MOEGLICH = /getAuthContext\(|einsatzVorlauf\(|menschMitDeal\(|kvRoute\(|schreibRoute\(/;
/** Ein Handler, der jeden API-Schlüssel abweist (heute über `!istMensch(…)`, früher direkt über authMethod). */
const NUR_MENSCHEN =
  /!istMensch\(|authMethod\s*===\s*"api_key"|authMethod\s*!==\s*"cookie"|einsatzVorlauf\(|menschMitDeal\(|kvRoute\(|nurMenschVerwaltetSchluessel\(/;
/** Geld-, Lohn- und Kontotabellen sowie Lohnspalten. */
const GELD_TABELLEN = [
  "payments", "expenses", "expenseAllocations", "employeeTransactions", "privateTransactions", "geldorte",
  "geldUmbuchungen", "ledgerZuordnungen", "lohnEinstellungen", "geldImportZeilen", "ausgabeVorlagen",
  "ausgabeVorlagenUebersprungen", "employeeLedger", "employeeTimeEntries",
];
const SRC = path.join(__dirname, "..");

function aufloesen(von: string, spec: string): string | null {
  let basis: string;
  if (spec.startsWith("@/")) basis = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) basis = path.resolve(path.dirname(von), spec);
  else return null;
  for (const k of [basis + ".ts", basis + ".tsx", path.join(basis, "index.ts")]) {
    try {
      if (statSync(k).isFile()) return k;
    } catch {
      // weiter
    }
  }
  return null;
}

/** Lokale Importe (ohne `import type`). */
function importe(datei: string): string[] {
  const text = readFileSync(datei, "utf8");
  const out: string[] = [];
  for (const m of text.matchAll(/import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/g)) {
    const ziel = aufloesen(datei, m[1]);
    if (ziel) out.push(ziel);
  }
  for (const m of text.matchAll(/import\(\s*"([^"]+)"\s*\)/g)) {
    const ziel = aufloesen(datei, m[1]);
    if (ziel) out.push(ziel);
  }
  return out;
}

const TABELLEN = GELD_TABELLEN.join("|");
/** Schreibt in eine Geld-, Lohn- oder Kontotabelle. */
const SCHREIBT_GELD = new RegExp(`\\.(insert|update|delete)\\(\\s*(${TABELLEN})\\s*\\)`);
/** Liest Zeilen je Person (Konto, Privates, Zeiten). */
const LIEST_JE_PERSON = /\.from\(\s*(employeeLedger|privateTransactions|employeeTimeEntries|employeeTransactions|ledgerZuordnungen)\s*\)/;
/** Schreibt Personen oder Team und kennt dabei Lohnspalten (Sätze, Lohnart, Pauschale, Override, Minuten). */
const SCHREIBT_PERSON = /\.(insert|update)\(\s*(employees|dealEmployees)\s*\)/;
const LOHN_FELDER_IM_TEXT =
  /\b(rateWorkCents|rateDriveCents|pauschaleCents|lohnartOverride|pauschaleOverrideCents|istGefahren|plannedWorkMinutes|plannedDriveMinutes)\b/;

/** Fasst die Datei selbst Geld, Lohn oder Konto an (schreibend, oder lesend je Person)? */
function fasstGeldAn(datei: string): boolean {
  const text = readFileSync(datei, "utf8");
  if (SCHREIBT_GELD.test(text) || LIEST_JE_PERSON.test(text)) return true;
  return SCHREIBT_PERSON.test(text) && LOHN_FELDER_IM_TEXT.test(text);
}

const RELEVANZ = new Map<string, boolean>();
/**
 * Route selbst und die Dienste, die sie importiert (eine Ebene tief, ohne die
 * Datenbank-Schicht). Zwei Ebenen treffen über Sammeldienste fast jede Route;
 * die bekannten tieferen Wege stehen in `TIEFE_GELDWEGE`.
 */
function geldRelevant(route: string): boolean {
  const cached = RELEVANZ.get(route);
  if (cached !== undefined) return cached;
  const ohneSchema = (d: string) => !d.includes(`${path.sep}db${path.sep}`);
  const ergebnis = [route, ...importe(route).filter(ohneSchema)].some(fasstGeldAn);
  RELEVANZ.set(route, ergebnis);
  return ergebnis;
}

/**
 * Wege, die erst tiefer als eine Ebene Geld oder Lohn bewegen und die der
 * Wächter darum ausdrücklich prüft (Methode und Pfadmuster).
 */
const TIEFE_GELDWEGE = [
  // Stufe „Durchgeführt“: updateRecord → nachStatuswechsel → markiereDurchgefuehrt → lohnFuerAuftragBuchen.
  "PATCH /api/v1/objects/[id]/records/[id]",
];

/** Lokale Hilfsfunktionen der Datei, die jeden API-Schlüssel abweisen (z. B. `vorlauf` in payments/[id]). */
function menschenHelfer(text: string): string[] {
  const namen: string[] = [];
  const defs = [...text.matchAll(/(?:^|\n)(?:async\s+)?function\s+([A-Za-z_]\w*)\s*\(/g)];
  defs.forEach((m, i) => {
    const rumpf = text.slice(m.index, i + 1 < defs.length ? defs[i + 1].index : text.length);
    if (NUR_MENSCHEN.test(rumpf)) namen.push(m[1]);
  });
  return namen;
}

function nurMenschen(rumpf: string, helfer: string[]): boolean {
  return NUR_MENSCHEN.test(rumpf) || helfer.some((n) => new RegExp(`\\b${n}\\(`).test(rumpf));
}

/**
 * Lässt der Handler einen Schlüssel mit Scope zu, direkt oder über Hilfsfunktionen
 * derselben Datei (auch verschachtelt, auch als Pfeilfunktion)? „Mensch oder Scope“
 * ist keine Nur-Mensch-Sperre.
 */
function mitScope(text: string, rumpf: string): boolean {
  const defs = [...text.matchAll(/(?:^|\n)(?:export\s+)?(?:(?:async\s+)?function\s+([A-Za-z_]\w*)|const\s+([A-Za-z_]\w*)[^=\n]*=\s*(?:async\s*)?(?:\(|[A-Za-z_]\w*\s*=>))/g)];
  const funktionen = defs.map((m, i) => ({
    name: m[1] ?? m[2],
    rumpf: text.slice(m.index, i + 1 < defs.length ? defs[i + 1].index : text.length),
  }));
  const gesehen = new Set<string>();
  const pruefen = (r: string): boolean => {
    if (/apiKeyGeld/.test(r)) return true;
    return funktionen.some((f) => {
      if (gesehen.has(f.name) || !new RegExp(`\\b${f.name}\\b`).test(r)) return false;
      gesehen.add(f.name);
      return pruefen(f.rumpf);
    });
  };
  return pruefen(rumpf);
}

/** Exportierte Handler mit ihrem Rumpf (bis zum nächsten Export). */
function handler(text: string): { methode: string; rumpf: string }[] {
  const reExport = /export\s*\{([^}]*)\}/.exec(text);
  if (reExport) {
    const methoden = [...reExport[1].matchAll(/as\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
    if (methoden.length) return methoden.map((methode) => ({ methode, rumpf: text }));
  }
  const treffer = [...text.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b|export\s+const\s+(GET|POST|PUT|PATCH|DELETE)\s*=/g)];
  return treffer.map((m, i) => ({
    methode: m[1] ?? m[2],
    rumpf: text.slice(m.index, i + 1 < treffer.length ? treffer[i + 1].index : text.length),
  }));
}

function beispielPfad(muster: string): string {
  return muster.replace(/\[id\]/g, "x1");
}

/**
 * Bewusst frei mit Begründung (Methode und Pfadmuster). Jeder Eintrag muss
 * gebraucht werden, sonst schlägt der Wächter an.
 */
const AUSNAHMEN: Record<string, string> = {
  "GET /api/v1/company-settings/[id]": "Firmeneinstellungen lesen; importiert rechnungen nur für das Stoppen von Erinnerungen.",
  "GET /api/v1/deals/[id]/deal-number": "Auftragsnummer lesen.",
  "GET /api/v1/deals/[id]/documents": "Dokumente eines Auftrags auflisten; rechnungen nur für das Hochladen (POST).",
  "GET /api/v1/deals/[id]/invoices/vorschlag": "Rechnungsvorschlag (Forderung), liest Zeiten nur als Summe für die Rechnung.",
  "GET /api/v1/deals/[id]/employees": "Teamplanung lesen (Name, Rolle); Stundensatz bewusst offen (C6).",
  "POST /api/v1/deals/[id]/employees":
    "Teamplanung: Zuweisung ohne Bestätigung; Lohn zählt nur das bestätigte Team aus der Einsatzplanung (nur Menschen).",
  "PATCH /api/v1/deals/[id]/employees/[id]": "Teamplanung: nur die Rolle (Helfer oder Leitung), kein Lohnfeld.",
  "DELETE /api/v1/deals/[id]/employees/[id]":
    "Teamplanung: wer fährt mit. Entfernt auch eine bestätigte Person (dann kein Lohn beim Abschluss), siehe Bericht.",
  "GET /api/v1/deals/[id]/expenses": "Allgemeiner Finanz-Leseweg (Ausgaben am Auftrag).",
  "GET /api/v1/deals/[id]/payments": "Allgemeiner Finanz-Leseweg (crm_list_deal_payments).",
  "GET /api/v1/deals/[id]/profit": "Gewinn je Auftrag; Kosten je Person ohne Scope weggelassen (W2).",
  "GET /api/v1/employees": "Liste für Teamplanung (crm_list_employees); Saldo ohne Scope weggelassen, Stundensatz offen (C6).",
  "POST /api/v1/employees": "Anlegen braucht einen Satz (Pflichtfeld), bleibt deshalb frei; Antwort ohne Lohnfelder (W3).",
  "PATCH /api/v1/employees/[id]": "Stammdaten frei; Lohnsätze, Lohnart und Pauschale ohne Scope 403 in der Route (W3).",
  "DELETE /api/v1/employees/[id]": "Deaktivieren, kein Lohnfeld.",
  "GET /api/v1/financial/bookings": "Allgemeiner Finanz-Leseweg (crm_list_financial_bookings).",
  "GET /api/v1/financial/companies/[id]/details": "Firmendetails; Lohn je Person, Kontozeilen und Privates ohne Scope weggelassen (W2).",
  "GET /api/v1/financial/overview": "Übersicht; Lohn je Person und Privates ohne Scope weggelassen (W2).",
  "GET /api/v1/financial/receipt": "Belege für Einnahmen und Ausgaben frei; type=ledger über die Query-Regel gesperrt (W1).",
  "GET /api/v1/objects/[id]/records": "Datensätze lesen; financial nur für Auftragsnummern.",
  "POST /api/v1/objects/[id]/records": "Datensatz anlegen; financial nur für die Auftragsnummer.",
  "PATCH /api/v1/objects/[id]/records/[id]":
    "Stufe „Durchgeführt“ bucht Lohn aus Sätzen, Zeiten und bestätigtem Team; diese Eingaben sind ohne Scope gesperrt (Geschäftsablauf, siehe Bericht).",
  "GET /api/v1/statistics/company-comparison": "Summen je Firma, keine Person.",
  "GET /api/v1/statistics/operations": "Summen, keine Person.",
  "GET /api/v1/statistics/overview": "Summen, keine Person.",
  "GET /api/v1/statistics/pipeline": "Summen, keine Person.",
  "GET /api/v1/statistics/team": "Vertriebsteam (CRM-Nutzer), keine Mitarbeiterkonten.",
};

describe("geldScopeNoetig: Pfad plus Methode", () => {
  it("Schreiben an den alten Ausgabe-, Buchungs-, Konto- und Privat-Routen braucht den Scope", () => {
    for (const [pfad, method] of [
      ["/api/v1/deals/d1/expenses", "POST"],
      ["/api/v1/deals/d1/expenses/e1", "PUT"],
      ["/api/v1/deals/d1/expenses/e1", "DELETE"],
      ["/api/v1/financial/bookings", "POST"],
      ["/api/v1/financial/bookings/b1", "PATCH"],
      ["/api/v1/financial/bookings/b1", "DELETE"],
      ["/api/v1/deals/d1/employee-costs", "POST"],
      ["/api/v1/deals/d1/employee-costs/t1", "PUT"],
      ["/api/v1/deals/d1/employee-costs/t1", "DELETE"],
      ["/api/v1/deals/d1/lohn", "POST"],
      ["/api/v1/employees/m1/ledger", "POST"],
      ["/api/v1/employee-ledger/l1", "PATCH"],
      ["/api/v1/employee-ledger/l1", "DELETE"],
      ["/api/v1/private-transactions", "POST"],
      ["/api/v1/private-transactions/p1", "PUT"],
      ["/api/v1/private-transactions/p1", "DELETE"],
      ["/api/v1/geld/orte", "POST"],
    ] as const) {
      expect(geldScopeNoetig(pfad, method), `${method} ${pfad}`).toBe(true);
    }
  });

  it("Lesen von Lohn, Konto einzelner Mitarbeiter und Privatem braucht den Scope", () => {
    for (const pfad of [
      "/api/v1/deals/d1/lohn",
      "/api/v1/deals/d1/employee-costs",
      "/api/v1/employees/m1",
      "/api/v1/employees/liabilities",
      "/api/v1/employee-ledger/l1/receipt",
      "/api/v1/private-transactions",
      "/api/v1/geld/uebersicht",
    ]) {
      expect(geldScopeNoetig(pfad, "GET"), pfad).toBe(true);
      expect(geldScopeNoetig(pfad, "HEAD"), pfad).toBe(true);
    }
  });

  it("allgemeine Finanz-Lesewege, Belegbilder, Anzahlung und Mitarbeiter-Stammdaten bleiben frei", () => {
    for (const [pfad, method] of [
      ["/api/v1/financial/overview", "GET"],
      ["/api/v1/financial/bookings", "GET"],
      ["/api/v1/financial/companies/c1/details", "GET"],
      ["/api/v1/financial/receipt", "GET"],
      ["/api/v1/deals/d1/payments", "GET"],
      ["/api/v1/deals/d1/profit", "GET"],
      ["/api/v1/deals/d1/expenses", "GET"],
      ["/api/v1/deals/d1/expenses/e1/receipt", "GET"],
      ["/api/v1/deals/d1/quotation/anzahlung", "PATCH"],
      ["/api/v1/employees", "GET"],
      ["/api/v1/employees", "POST"],
      ["/api/v1/employees/m1", "PATCH"],
      ["/api/v1/employees/m1/crew-link", "GET"],
      ["/api/v1/kasse", "GET"],
      ["/api/v1/portal/deals/d1/expense", "POST"],
      ["/api/crew/v1/abrechnung/buchungen", "POST"],
      ["/api/v1/geldboerse", "GET"],
    ] as const) {
      expect(geldScopeNoetig(pfad, method), `${method} ${pfad}`).toBe(false);
    }
  });

  it("Schreibweisen am Pfad helfen nicht vorbei: Schrägstrich am Ende, doppelte Schrägstriche, kodierte Zeichen, Großbuchstaben", () => {
    for (const pfad of [
      "/api/v1/financial/bookings/",
      "//api/v1//financial//bookings",
      "/api/v1/financial/book%69ngs",
      "/api/v1/financial%2Fbookings",
      "/api/v1/Financial/Bookings",
      "/api/v1//geld/orte",
    ]) {
      expect(geldScopeNoetig(pfad, "POST"), pfad).toBe(true);
    }
    expect(geldScopeNoetig("/api/v1/private-transactions/", "GET")).toBe(true);
  });

  it("Fixwelle W4: %2F im dynamischen Segment zählt wie bei Next als ein Segment", () => {
    // Next routet das als deals/[recordId]/expenses mit recordId "abc/def".
    for (const pfad of [
      "/api/v1/deals/abc%2Fdef/expenses",
      "/api/v1/deals/abc%2fdef/expenses",
      "/api/v1/deals/a%2Fb%2Fc/expenses/e1",
      "/api/v1/employees/x%2Fy/ledger",
      "/api/v1/private-transactions/p%2F1",
    ]) {
      expect(geldScopeNoetig(pfad, "POST"), pfad).toBe(true);
    }
    expect(geldScopeNoetig("/api/v1/employee-ledger/l%2F1/receipt", "GET")).toBe(true);
    expect(geldScopeNoetig("/api/v1/deals/abc%2Fdef/lohn", "GET")).toBe(true);
    // Freie Wege bleiben frei, auch mit %2F in der ID.
    expect(geldScopeNoetig("/api/v1/deals/abc%2Fdef/expenses", "GET")).toBe(false);
    expect(geldScopeNoetig("/api/v1/employees/x%2Fy", "PATCH")).toBe(false);
  });

  it("Fixwelle W4: kaputte Kodierung sperrt", () => {
    for (const pfad of ["/api/v1/deals/%E0%A4%A/expenses", "/api/v1/%zz/irgendwas", "/api/v1/financial/bookings%"]) {
      expect(geldScopeNoetig(pfad, "GET"), pfad).toBe(true);
    }
  });

  it("Fixwelle W1: Lohn- und Kontobeleg per Query braucht den Scope, andere Belege nicht", () => {
    const q = (s: string) => new URLSearchParams(s);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET", q("type=ledger&id=l1"))).toBe(true);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET", q("id=l1&type=LEDGER"))).toBe(true);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET", q("type=income&type=ledger&id=l1"))).toBe(true);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET", q("type=%20ledger%20&id=l1"))).toBe(true);
    expect(geldScopeNoetig("/api/v1/financial/receipt/", "GET", q("type=ledger"))).toBe(true);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET", q("type=expense&id=e1"))).toBe(false);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET", q("type=income&id=e1"))).toBe(false);
    expect(geldScopeNoetig("/api/v1/financial/receipt", "GET")).toBe(false);
  });
});

describe("ALTE_GELD_ROUTEN gegen die route.ts-Dateien", () => {
  it("jeder Eintrag hat eine route.ts, sperrt dort mindestens eine vorhandene Methode und gibt die Ablehnung weiter", () => {
    expect(ALTE_GELD_ROUTEN.length).toBeGreaterThanOrEqual(14);
    for (const r of ALTE_GELD_ROUTEN) {
      const datei = PFADE.get(r.pfad);
      expect(datei, r.pfad).toBeTruthy();
      const text = readFileSync(datei!, "utf8");
      const m = methoden(text);
      const gesperrt = m.filter((x) => (x === "GET" ? r.lesen : r.schreiben) === "geld");
      expect(gesperrt.length, `${r.pfad} sperrt keine der Methoden ${m.join(", ")}`).toBeGreaterThan(0);
      expect(text, r.pfad).toContain("getAuthContext(req)");
      expect(text, r.pfad).toContain("unauthorized(req)");
      expect(text, r.pfad).not.toMatch(/unauthorized\(\s*\)/);
    }
  });

  it("Wächter (Fixwelle W5): jede Route, die Geld, Lohn oder Konto anfasst, ist je Methode gesperrt, nur für Menschen oder begründet frei", () => {
    const offen: string[] = [];
    const gebraucht = new Set<string>();
    for (const datei of routeDateien(API)) {
      const pfad = pfadVonDatei(datei);
      const text = readFileSync(datei, "utf8");
      if (!API_SCHLUESSEL_MOEGLICH.test(text)) continue; // eigene Anmeldung (Portal, Crew, Cron, Webhooks, öffentlich)
      const tief = handler(text).some(({ methode }) => TIEFE_GELDWEGE.includes(`${methode} ${pfad}`));
      if (!tief && !geldRelevant(datei)) continue;
      const helfer = menschenHelfer(text);
      for (const { methode, rumpf } of handler(text)) {
        const schluessel = `${methode} ${pfad}`;
        if (!geldRelevant(datei) && !TIEFE_GELDWEGE.includes(schluessel)) continue;
        if (geldScopeNoetig(beispielPfad(pfad), methode)) continue;
        if (nurMenschen(rumpf, helfer)) continue;
        if (schluessel in AUSNAHMEN) {
          gebraucht.add(schluessel);
          continue;
        }
        offen.push(schluessel);
      }
    }
    expect(offen, "in ALTE_GELD_ROUTEN aufnehmen, nur für Menschen machen oder in AUSNAHMEN begründen").toEqual([]);
    // Keine verwaisten Ausnahmen.
    expect(Object.keys(AUSNAHMEN).filter((k) => !gebraucht.has(k))).toEqual([]);
  });

  it("Wächter: unter /api/v1/geld schreibt ein Schlüssel mit Scope nur an den geführten Routen, sonst nur ein Mensch", () => {
    const MIT_SCOPE: Record<string, string> = {
      "POST /api/v1/geld/orte": "Geldort anlegen (Admin), bewegt kein Geld.",
      "PATCH /api/v1/geld/orte/[id]": "Geldort ändern (Admin).",
      "PATCH /api/v1/geld/einstellungen": "Lohn-Einstellungen (Admin).",
      "POST /api/v1/geld/kundenzahlung": "Kundenzahlung mit Vorschau und Dublettenwarnung, wie crm_kundenzahlung_buchen.",
      "POST /api/v1/geld/auszahlung": "Mitarbeiter-Auszahlung einzeln und sammel; stornieren bleibt nur für Menschen.",
    };
    const offen: string[] = [];
    for (const datei of routeDateien(path.join(V1, "geld"))) {
      const text = readFileSync(datei, "utf8");
      const helfer = menschenHelfer(text);
      for (const { methode, rumpf } of handler(text)) {
        if (methode === "GET" || (nurMenschen(rumpf, helfer) && !mitScope(text, rumpf))) continue;
        offen.push(`${methode} ${pfadVonDatei(datei)}`);
      }
    }
    expect(offen.sort()).toEqual(Object.keys(MIT_SCOPE).sort());
    // Die alte Zahlungs-Route bleibt nur für Menschen.
    const alt = handler(readFileSync(PFADE.get("/api/v1/deals/[id]/payments")!, "utf8")).find((h) => h.methode === "POST")!.rumpf;
    expect(alt).toMatch(/!istMensch\(ctx\)\) return forbidden/);
    expect(alt).not.toContain("apiKeyGeld");
  });

  it("Wächter erkennt „Mensch oder Scope“ auch in Hilfsfunktionen", () => {
    const post = (helfer: string) => {
      const text = `import x from "y";\n${helfer}\nexport async function POST(req) {\n  const v = await vorlauf(req);\n  return v;\n}\n`;
      return mitScope(text, handler(text)[0].rumpf);
    };
    expect(post("async function vorlauf(req) {\n  if (!istMensch(ctx) && ctx.apiKeyGeld !== true) return forbidden();\n}")).toBe(true);
    expect(post("const vorlauf = async (req) => {\n  if (!istMensch(ctx) && !ctx.apiKeyGeld) return forbidden();\n};")).toBe(true);
    expect(post("function darf(ctx) {\n  return istMensch(ctx) || ctx.apiKeyGeld;\n}\nasync function vorlauf(req) {\n  if (!darf(ctx)) return forbidden();\n}")).toBe(true);
    expect(post("async function vorlauf(req) {\n  if (!istMensch(ctx)) return forbidden();\n}")).toBe(false);
    expect(post("function andere(ctx) {\n  return ctx.apiKeyGeld;\n}\nasync function vorlauf(req) {\n  if (!istMensch(ctx)) return forbidden();\n}")).toBe(false);
  });

  it("Wächter findet bekannte Fälle (sonst prüft er nichts)", () => {
    const pfadDatei = (rel: string) => path.join(API, rel, "route.ts");
    expect(geldRelevant(pfadDatei("v1/financial/bookings"))).toBe(true);
    expect(geldRelevant(pfadDatei("v1/financial/receipt"))).toBe(true);
    expect(geldRelevant(pfadDatei("v1/deals/[recordId]/payments"))).toBe(true);
    expect(geldRelevant(pfadDatei("v1/employees/[employeeId]"))).toBe(true);
    expect(geldRelevant(pfadDatei("v1/deals/[recordId]/employees"))).toBe(true);
    // Lohn beim Stufenwechsel liegt tiefer: dafür steht der Weg in TIEFE_GELDWEGE.
    expect(TIEFE_GELDWEGE).toContain("PATCH /api/v1/objects/[id]/records/[id]");
    // Lokale Hilfsfunktion `vorlauf` weist Schlüssel ab und zählt für PUT/DELETE.
    expect(menschenHelfer(readFileSync(pfadDatei("v1/deals/[recordId]/payments/[paymentId]"), "utf8"))).toContain("vorlauf");
    expect(geldRelevant(pfadDatei("v1/calendar/events"))).toBe(false);
    // „nur Menschen“ gilt je Methode: in employees/route.ts weist nur GET (Saldo) Schlüssel teilweise ab, POST nicht.
    const mitarbeiter = handler(readFileSync(pfadDatei("v1/employees"), "utf8"));
    expect(mitarbeiter.find((h) => h.methode === "POST")?.rumpf).not.toMatch(NUR_MENSCHEN);
  });
});

describe("scopesMitGeld: Haken setzen und entfernen, Typ bleibt", () => {
  it("voll bleibt voll, nur lesen bleibt nur lesen", () => {
    expect(scopesMitGeld(["*"], true)).toEqual(["*", "geld"]);
    expect(scopesMitGeld(["*", "geld"], false)).toEqual(["*"]);
    expect(scopesMitGeld(["read"], true)).toEqual(["read", "geld"]);
    expect(scopesMitGeld(["read", "geld"], false)).toEqual(["read"]);
  });

  it("doppelt kodierte Produktionswerte und Sonderfälle", () => {
    expect(scopesMitGeld('["*"]', true)).toEqual(["*", "geld"]);
    expect(scopesMitGeld('["read"]', true)).toEqual(["read", "geld"]);
    // Unlesbar, leer oder fehlend heißt voller Zugriff: bleibt voll.
    for (const roh of [null, undefined, "", "kaputt", [], "[]", [1]]) {
      const mit = scopesMitGeld(roh, true);
      expect(mit, JSON.stringify(roh)).toEqual(["*", "geld"]);
      expect(isReadOnlyApiKeyScopes(mit)).toBe(false);
      expect(isReadOnlyApiKeyScopes(scopesMitGeld(roh, false))).toBe(false);
    }
    // Nur „geld“ allein ist heute nur lesen; ohne Haken bleibt es nur lesen.
    expect(scopesMitGeld(["geld"], false)).toEqual(["read"]);
    // Groß/klein und doppelte Einträge.
    expect(scopesMitGeld(["*", "GELD", " geld "], false)).toEqual(["*"]);
    expect(scopesMitGeld(["*", "Geld"], true)).toEqual(["*", "geld"]);
    // Andere Scopes bleiben stehen.
    expect(scopesMitGeld(["crm:write", "inbox"], true)).toEqual(["crm:write", "inbox", "geld"]);
  });
});
