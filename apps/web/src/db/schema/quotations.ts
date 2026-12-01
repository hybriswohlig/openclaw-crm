import type { StundenAngebot } from "@/lib/angebot-wahl";
import { pgTable, text, timestamp, numeric, boolean, integer, date, pgEnum, index, jsonb, foreignKey } from "drizzle-orm/pg-core";
import { records } from "./records";
import { workspaces } from "./workspace";
import { dealCalculationVersions } from "./deal-calculation-versions";
import type { Restzahlung } from "@/lib/restzahlung";

export const lineItemTypeEnum = pgEnum("line_item_type", [
  "helper",
  "transporter",
  "other",
]);

export const quotations = pgTable(
  "quotations",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    dealRecordId: text("deal_record_id")
      .notNull()
      .unique()
      .references(() => records.id, { onDelete: "cascade" }),
    fixedPrice: numeric("fixed_price", { precision: 12, scale: 2 }),
    isVariable: boolean("is_variable").notNull().default(false),
    notes: text("notes"),
    /**
     * Customer-facing free-text description of what the offer covers
     * (e.g. "Transport einer Waschmaschine von A nach B inkl. einem Helfer").
     * Shown prominently on the customer portal at Stage 1 when set.
     * Independent from `notes`, which is operator-internal.
     */
    summary: text("summary"),
    /**
     * Whether to render the Leistungsumfang block (baseline move inclusions
     * + auftrag conditional list) on the customer portal. Off for one-off
     * transports (laundry machine, piano-only) so the customer does not see
     * irrelevant items like "Decken" or "Halteverbot". Default true for
     * backward compatibility with existing rows; the calculator defaults
     * new transports to false.
     */
    showStandardInclusions: boolean("show_standard_inclusions")
      .notNull()
      .default(true),
    /**
     * If set, the customer portal gates Stage 2 (Auftragsbestätigung) on an
     * operator-confirmed payment >= this amount. Null = no Anzahlung required.
     */
    depositRequiredCents: integer("deposit_required_cents"),
    /**
     * Per-deal payment method shown to the customer at Stage 4 (and Stage 1
     * when a deposit is required). One of: bank_transfer | paypal | cash | card.
     * Null falls back to bank_transfer.
     */
    paymentMethodPreference: text("payment_method_preference"),
    /** ISO date — offer valid until. Optional. */
    validUntil: date("valid_until"),
    /**
     * Selected package slug from offer_packages for this operating company.
     * Customer portal shows it in the package selector as the chosen tier.
     * Null = no package picked, customer just sees the line items / fixed price.
     */
    selectedPackageSlug: text("selected_package_slug"),
    /**
     * Set when the customer picks one of the per-deal `quotation_package_options`
     * rows (operator-typed custom prices per Auftrag). Independent from
     * selectedPackageSlug: that one names the catalogue tier even after the
     * options table changes; this one points at the exact priced row the
     * customer committed to. Cleared by ON DELETE SET NULL when the operator
     * replaces the option set.
     */
    selectedPackageOptionId: text("selected_package_option_id"),
    /**
     * Kalkulationsgrundlagen des Angebots (Anfahrt, Etagen, Zugang,
     * Inventarbasis). Wird über loadKvaSnapshot in die KVA-Bestätigung
     * eingefroren — Abweichungen am Umzugstag sind damit dokumentierte
     * Abweichungen von den Annahmen, nicht Auslegungssache.
     */
    calculationAssumptions: jsonb("calculation_assumptions").$type<CalculationAssumptions>(),
    /**
     * move | kitchen_installation | clearance (Entrümpelung). Independent of
     * brand and of KV/AB. clearance hat auf dem VPS ein eigenes Layout (Einsatzort, kein § 451g).
     */
    serviceType: text("service_type")
      .$type<"move" | "kitchen_installation" | "clearance">()
      .notNull()
      .default("move"),
    /**
     * KV/AB scope that is not already in line items: services, kitchen,
     * inventory snapshot, card agreement, referenced KV number.
     */
    documentDetails: jsonb("document_details").$type<QuotationDocumentDetails>(),
    /**
     * Gesperrte Kalkulationsversion, aus der Preis und Posten stammen
     * (Migration 0057). Null = KV ohne Version (Angebotsformular, Altbestand).
     */
    calculationVersionId: text("calculation_version_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("quotations_deal_idx").on(table.dealRecordId),
    foreignKey({
      name: "quotations_calculation_version_fk",
      columns: [table.calculationVersionId],
      foreignColumns: [dealCalculationVersions.id],
    }).onDelete("set null"),
  ]
);

export interface QuotationDocumentDetails {
  serviceType?: "move" | "kitchen_installation" | "clearance";
  /** Nur bei serviceType "move": Entrümpelung gehört dazu (Portal zeigt „Entrümpelung und Umzug“). */
  mitEntruempelung?: boolean;
  /** Die Leistung wurde bewusst gewählt (KV-Dialog, Bot); dann zählt kein Textvorschlag mehr. */
  leistungBestaetigt?: boolean;
  services?: Record<string, { owner: "company" | "customer" | "none"; note?: string }>;
  inventory?: Array<{
    room?: string;
    name: string;
    quantity: number;
    dismantling: "company" | "customer" | "none";
    assembly: "company" | "customer" | "none";
    note?: string;
  }>;
  kitchen?: {
    address?: string;
    details?: string;
    date?: string;
    time?: string;
    dimensions?: string;
    customerPrep?: string;
    companyWork?: string;
    excluded?: string;
    otherContractor?: string;
    notes?: string;
    services?: Record<string, { owner: "company" | "customer" | "none"; note?: string }>;
    components?: Array<{ category?: string; name: string; quantity: number; note?: string }>;
  };
  from?: { details?: string };
  to?: { details?: string };
  time?: string;
  cardAgreed?: boolean;
  /** Wie der Restbetrag gezahlt wird (siehe lib/restzahlung.ts). Fehlt/null = Standard. */
  restzahlung?: Restzahlung | null;
  depositDue?: string;
  validUntil?: string;
  reference?: string;
  /** Plan 5b: Stunden-KV aus der gesperrten Version (Entscheidung 7). Fehlt bei Festpreis und altem Stunden-KV. */
  stunden?: StundenAngebot;
  /**
   * KV trotz fehlender Belade- oder Entladeadresse. Wer, wann und mit welchem Grund
   * bestätigt hat, dass der Preis auf Annahmen beruht.
   */
  adresseRisiko?: {
    userId: string | null;
    quelle: "mensch" | "agent";
    zeit: string;
    grund: string;
  };
}

/** Annahmen, auf denen der Angebotspreis beruht (siehe quotations-Spalte). */
export interface CalculationAssumptions {
  /** Kilometer ab Firmensitz der Gesellschaft, nie ab der Mietstation. */
  anfahrtKm?: number | null;
  /** Fahrzeit dieser Strecke in Minuten. Ohne `anfahrtKm` keine Kunden-Anfahrt. */
  anfahrtMinuten?: number | null;
  /** 'berechnet' = Google-Zeitschätzung, 'manuell' = Operator-Annahme (z. B. Adresse fehlte). */
  anfahrtQuelle?: "berechnet" | "manuell" | null;
  etageVon?: string | null;
  etageBis?: string | null;
  /** z. B. "3. OG ohne Aufzug, normal breites Treppenhaus angenommen". */
  zugangVon?: string | null;
  zugangBis?: string | null;
  inventarPositionen?: number | null;
  inventarVolumenCbm?: number | null;
  /** Hinweis für den Kunden (Portal „Kalkulationsgrundlagen“). */
  hinweis?: string | null;
  /** Intern: Hinweise des Rechners aus der Übernahme (Mietstation, Schnellschätzung, Annahmen). Nie an Kunden. */
  rechnerHinweis?: string | null;
  /** Selbstkosten, auf denen der übernommene Preis beruht. */
  selbstkosten?: number | null;
  margeVorschlagProzent?: number | null;
  margeGruende?: Array<{ text: string; punkte: number }> | null;
  margeGewaehltProzent?: number | null;
  /** Tatsächliche Marge nach Rundung: (Preis - Selbstkosten) / Preis. */
  margeTatsaechlichProzent?: number | null;
  uebernommenVon?: "mensch" | "agent" | null;
  uebernommenAm?: string | null;
}

export const quotationLineItems = pgTable(
  "quotation_line_items",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    quotationId: text("quotation_id")
      .notNull()
      .references(() => quotations.id, { onDelete: "cascade" }),
    type: lineItemTypeEnum("type").notNull().default("helper"),
    description: text("description"),
    quantity: integer("quantity").notNull().default(1),
    unitRate: numeric("unit_rate", { precision: 10, scale: 2 }).notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("quotation_line_items_quotation_idx").on(table.quotationId)]
);

/**
 * Immutable snapshot of the move SCOPE (the price-drivers) at the moment a
 * quote was issued. The price itself is frozen elsewhere (kvaConfirmations),
 * but nothing recorded what inventory/volume the price was based on — this
 * table is that anchor. On every later KI extraction we diff the live scope
 * against the latest snapshot here; a divergence means the customer changed
 * the scope after we quoted, which must warn the team (never silently
 * overwrite). Keep history (one row per issue / approved re-issue), newest
 * row is the active baseline.
 */
export const quotationScopeSnapshots = pgTable(
  "quotation_scope_snapshots",
  {
    id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    dealRecordId: text("deal_record_id")
      .notNull()
      .references(() => records.id, { onDelete: "cascade" }),
    capturedAt: timestamp("captured_at").notNull().defaultNow(),
    /** 'issue' = first quote put in front of the customer; 'reissue_approved' = operator re-quoted after an approved change. */
    capturedReason: text("captured_reason").notNull().default("issue"),
    /** Quoted total in cents at capture time (from the quotation), for the warning UI. */
    quotedTotalCents: integer("quoted_total_cents"),
    /** The frozen price-driver scope: inventory_notes, volume_cbm, floors, piano/packing/disposal/storage, special_requests, addresses. */
    scope: jsonb("scope").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [index("quotation_scope_snapshots_deal_idx").on(table.dealRecordId)]
);
