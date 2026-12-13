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

  it("jede Route, die Ausgaben, Buchungen, Konto, Lohn oder Privates anfasst, ist gesperrt oder nur für Menschen", () => {
    const GELD_DIENSTE =
      /\b(createExpense|updateExpense|deleteExpense|createCompanyBooking|updateCompanyBooking|deleteCompanyBooking|createEmployeeLedgerEntry|updateEmployeeLedgerEntry|deleteEmployeeLedgerEntry|listDealEmployeeLedger|createPrivateTransaction|updatePrivateTransaction|deletePrivateTransaction|listPrivateTransactions|getEmployeeLiabilities|getEmployeeDetailExtras|ladeLohnZeilen|lohnFuerAuftragBuchen|createPayment|updatePayment|deletePayment|employeeLedger|privateTransactions)\b/;
    const gefunden: string[] = [];
    for (const datei of DATEIEN) {
      const pfad = pfadVonDatei(datei);
      if (pfad.startsWith("/api/v1/geld/") || pfad.startsWith("/api/v1/portal/")) continue;
      const text = readFileSync(datei, "utf8");
      if (!GELD_DIENSTE.test(text)) continue;
      gefunden.push(pfad);
      const gesperrt = ALTE_GELD_ROUTEN.some((r) => r.pfad === pfad);
      const nurMenschen = /authMethod\s*===\s*"api_key"|authMethod\s*!==\s*"cookie"|menschMitDeal|einsatzVorlauf/.test(text);
      expect(gesperrt || nurMenschen, `${pfad}: in ALTE_GELD_ROUTEN aufnehmen oder nur für Menschen`).toBe(true);
    }
    // Die Suche findet wirklich etwas (sonst prüft der Test nichts).
    expect(gefunden).toContain("/api/v1/financial/bookings");
    expect(gefunden).toContain("/api/v1/deals/[id]/payments");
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
