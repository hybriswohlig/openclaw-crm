import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, numeric, pgTable, text, timestamp, uniqueIndex, type AnyPgColumn } from "drizzle-orm/pg-core";
import { workspaces } from "./workspace";
import { records } from "./records";
import { employees } from "./employees";
import { employeeLedger } from "./employee-ledger";
import { payments } from "./financial";
import type { GeldortArt, UmbuchungArt } from "@/lib/geldorte";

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
