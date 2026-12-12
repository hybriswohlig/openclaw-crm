import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, numeric, pgTable, text, timestamp, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { workspaces } from "./workspace";
import { records } from "./records";
import { employees } from "./employees";
import { employeeLedger } from "./employee-ledger";
import { expenses, payments } from "./financial";
import type { GeldortArt, UmbuchungArt } from "@/lib/geldorte";
import type { AboRhythmus } from "@/lib/abo-vorlagen";

// ─── Geldorte (Migration 0073) ────────────────────────────────────────────────
// Orte, an denen Geld einer Firma liegt: Bank, PayPal, Bargeld, Person usw.
// Der Bestand ergibt sich aus Startbestand plus Buchungen und Umbuchungen.

export const geldorte = pgTable(
  "geldorte",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    operatingCompanyId: text("operating_company_id")
      .notNull()
      .references(() => records.id, { onDelete: "restrict" }),
    /** bank, paypal, bar, person, inhaber, fremdkonto (CHECK `geldorte_art_check`). */
    art: text("art").$type<GeldortArt>().notNull(),
    name: text("name").notNull(),
    /** Bei wem das Geld liegt (z.B. Bargeld beim Inhaber). */
    liegtBeiEmployeeId: text("liegt_bei_employee_id").references(() => employees.id, { onDelete: "set null" }),
    liegtBeiText: text("liegt_bei_text"),
    /** Nur bei art = person: die Person, deren Geldort das ist (CHECK `geldorte_person_check`). */
    employeeId: text("employee_id").references(() => employees.id, { onDelete: "restrict" }),
    startbestandCents: integer("startbestand_cents").notNull().default(0),
    startDatum: date("start_datum").notNull().default(sql`CURRENT_DATE`),
    gebuehrProzent: numeric("gebuehr_prozent", { precision: 5, scale: 2 }),
    aktiv: boolean("aktiv").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("geldorte_workspace_idx").on(t.workspaceId),
    uniqueIndex("geldorte_person_uq")
      .on(t.operatingCompanyId, t.employeeId)
      .where(sql`${t.art} = 'person'`),
    check("geldorte_art_check", sql`${t.art} IN ('bank','paypal','bar','person','inhaber','fremdkonto')`),
    check("geldorte_person_check", sql`(${t.art} = 'person') = (${t.employeeId} IS NOT NULL)`),
  ]
);

// ─── Umbuchungen zwischen Geldorten ───────────────────────────────────────────

export const geldUmbuchungen = pgTable(
  "geld_umbuchungen",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    datum: date("datum").notNull(),
    betragCents: integer("betrag_cents").notNull(),
    vonGeldortId: text("von_geldort_id").references(() => geldorte.id, { onDelete: "restrict" }),
    nachGeldortId: text("nach_geldort_id").references(() => geldorte.id, { onDelete: "restrict" }),
    /** abhebung, einzahlung, abgabe, inhaber, firmenausgleich, sonstiges, storno (CHECK `geld_umbuchungen_art_check`). */
    art: text("art").$type<UmbuchungArt>().notNull(),
    notiz: text("notiz"),
    paymentId: text("payment_id").references(() => payments.id, { onDelete: "set null" }),
    /** Gegenbuchung: diese Umbuchung wurde durch die genannte Zeile storniert. */
    storniertVonId: text("storniert_von_id").references((): AnyPgColumn => geldUmbuchungen.id, { onDelete: "set null" }),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("geld_umbuchungen_workspace_idx").on(t.workspaceId, t.datum),
    check(
      "geld_umbuchungen_art_check",
      sql`${t.art} IN ('abhebung','einzahlung','abgabe','inhaber','firmenausgleich','sonstiges','storno')`
    ),
    check("geld_umbuchungen_orte_check", sql`${t.vonGeldortId} IS NOT NULL OR ${t.nachGeldortId} IS NOT NULL`),
    check("geld_umbuchungen_verschieden_check", sql`${t.vonGeldortId} IS DISTINCT FROM ${t.nachGeldortId}`),
  ]
);

// ─── Zuordnung Auszahlung zu Forderung ────────────────────────────────────────

export const ledgerZuordnungen = pgTable(
  "ledger_zuordnungen",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    auszahlungId: text("auszahlung_id")
      .notNull()
      .references(() => employeeLedger.id, { onDelete: "restrict" }),
    forderungId: text("forderung_id")
      .notNull()
      .references(() => employeeLedger.id, { onDelete: "restrict" }),
    betragCents: integer("betrag_cents").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ledger_zuordnungen_auszahlung_idx").on(t.auszahlungId),
    index("ledger_zuordnungen_forderung_idx").on(t.forderungId),
    check("ledger_zuordnungen_betrag_check", sql`${t.betragCents} > 0`),
  ]
);

// ─── Lohn-Einstellungen je Firma ──────────────────────────────────────────────

export const lohnEinstellungen = pgTable("lohn_einstellungen", {
  operatingCompanyId: text("operating_company_id")
    .primaryKey()
    .references(() => records.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  spritgeldCents: integer("spritgeld_cents").notNull().default(1500),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Aufteilung einer Ausgabe auf Aufträge (Migration 0075) ───────────────────
// Hat eine Ausgabe Anteile, ist `expenses.deal_record_id` null und die Summe
// der Anteile gleich dem Betrag (erzwingt `services/ausgabe.ts`). Storno einer
// geteilten Ausgabe bekommt dieselben Anteile mit negativem Betrag.

export const expenseAllocations = pgTable(
  "expense_allocations",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    expenseId: text("expense_id")
      .notNull()
      .references(() => expenses.id, { onDelete: "cascade" }),
    dealRecordId: text("deal_record_id")
      .notNull()
      .references(() => records.id),
    /** Anteil in Cent, bei einer Storno-Ausgabe negativ (CHECK `<> 0`). */
    betragCents: integer("betrag_cents").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("expense_allocations_expense_deal_uq").on(t.expenseId, t.dealRecordId),
    index("expense_allocations_deal_idx").on(t.dealRecordId),
    index("expense_allocations_workspace_idx").on(t.workspaceId),
    check("expense_allocations_betrag_check", sql`${t.betragCents} <> 0`),
  ]
);

// ─── Import von Geldbewegungen (Migration 0075) ───────────────────────────────
// Eine Zeile je importierter CSV-Zeile: die Prüfsumme erkennt doppelte Zeilen
// beim nächsten Import, `zielId` ist die angelegte Buchung.

export const geldImportZeilen = pgTable(
  "geld_import_zeilen",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    pruefsumme: text("pruefsumme").notNull(),
    /** einnahme, ausgabe, auszahlung, umbuchung (CHECK `geld_import_zeilen_art_check`). */
    art: text("art").$type<"einnahme" | "ausgabe" | "auszahlung" | "umbuchung">().notNull(),
    zielId: text("ziel_id").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("geld_import_zeilen_pruefsumme_uq").on(t.workspaceId, t.pruefsumme),
    check("geld_import_zeilen_art_check", sql`${t.art} IN ('einnahme','ausgabe','auszahlung','umbuchung')`),
  ]
);

// ─── Abo-Vorlagen (Migration 0076) ────────────────────────────────────────────
// Wiederkehrende Ausgaben als Vorlage. Gebucht wird nie automatisch: das Büro
// bucht eine fällige Vorlage als Ausgabe (`expenses.vorlage_id`, `vorlage_zeitraum`).

export const ausgabeVorlagen = pgTable(
  "ausgabe_vorlagen",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    betragCents: integer("betrag_cents").notNull(),
    /** Wert aus `expense_category`. */
    kategorie: text("kategorie").notNull(),
    geldortId: text("geldort_id")
      .notNull()
      .references(() => geldorte.id, { onDelete: "restrict" }),
    /** Firma, zu der die Kosten gehören; die zahlende Firma folgt beim Buchen dem Geldort. */
    operatingCompanyId: text("operating_company_id")
      .notNull()
      .references(() => records.id, { onDelete: "restrict" }),
    /** monatlich, jaehrlich (CHECK `ausgabe_vorlagen_rhythmus_check`). */
    rhythmus: text("rhythmus").$type<AboRhythmus>().notNull(),
    /** Tag im Monat 1 bis 31 (kürzere Monate: letzter Tag). */
    tag: integer("tag").notNull(),
    /** Nur jährlich: Monat 1 bis 12. */
    monat: integer("monat"),
    notiz: text("notiz"),
    aktiv: boolean("aktiv").notNull().default(true),
    /** Erste Fälligkeit frühestens an diesem Tag (Fixwelle 1). */
    giltAb: date("gilt_ab").notNull().default(sql`CURRENT_DATE`),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ausgabe_vorlagen_workspace_idx").on(t.workspaceId),
    check("ausgabe_vorlagen_betrag_check", sql`${t.betragCents} > 0`),
    check("ausgabe_vorlagen_rhythmus_check", sql`${t.rhythmus} IN ('monatlich','jaehrlich')`),
    check("ausgabe_vorlagen_tag_check", sql`${t.tag} BETWEEN 1 AND 31`),
    check(
      "ausgabe_vorlagen_monat_check",
      sql`(${t.rhythmus} = 'monatlich' AND ${t.monat} IS NULL) OR (${t.rhythmus} = 'jaehrlich' AND ${t.monat} BETWEEN 1 AND 12)`
    ),
  ]
);

/** „Diesmal überspringen“ je Vorlage und Zeitraum; zurücknehmen setzt `zurueckgenommenAm`. */
export const ausgabeVorlagenUebersprungen = pgTable(
  "ausgabe_vorlagen_uebersprungen",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    vorlageId: text("vorlage_id")
      .notNull()
      .references(() => ausgabeVorlagen.id, { onDelete: "restrict" }),
    /** „2026-12“ oder „2026“. */
    zeitraum: text("zeitraum").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    zurueckgenommenAm: timestamp("zurueckgenommen_am", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("ausgabe_vorlagen_uebersprungen_uq")
      .on(t.vorlageId, t.zeitraum)
      .where(sql`${t.zurueckgenommenAm} IS NULL`),
    check("ausgabe_vorlagen_uebersprungen_zeitraum_check", sql`${t.zeitraum} ~ '^[0-9]{4}(-[0-9]{2})?$'`),
  ]
);
