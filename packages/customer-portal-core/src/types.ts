import type { AnnahmeRegeln, KvStand, ServiceArt, WiderrufModus } from "./annahme-recht";
import type { FirmaKontakt } from "./rechtstexte";
import type { UnterschriftRecord } from "./unterschrift";
import type { PortalLeistung } from "./leistung";
/**
 * Portable types shared between the CRM's public API and the customer portal
 * UI. Keep these stable — they form the public contract.
 *
 * Note on dates: every Date is serialized as an ISO-8601 string in JSON, so
 * fields that the API returns over the wire are typed `string`. Internal DB
 * code converts to Date before returning.
 */

export type CustomerLinkStage = 1 | 2 | 3 | 4;

export type Firma = "kottke" | "ceylan" | (string & {});

export type PaymentMethodPreference =
  | "bank_transfer"
  | "paypal"
  | "cash"
  | "card";

/**
 * Branding pulled from the operating company (or a per-firma constant for v1).
 * The public route uses this to theme the page.
 */
export interface FirmaBranding {
  firmaSlug: Firma;
  displayName: string;
  /** Hex without leading # — used for accents, buttons, headers. */
  primaryColor: string;
  /** Optional logo URL or data URI. */
  logoUrl: string | null;
  /** Optional human-readable footer line. */
  footer: string | null;
  /** Where the customer should leave a Google review at Stage 4. */
  googleReviewUrl: string | null;
  /** WhatsApp contact for the "Frage stellen" button (E.164, no leading +). */
  whatsappNumberE164: string | null;
  /** Payment destinations (one or both may be filled). */
  bank: {
    iban: string | null;
    bic: string | null;
    holder: string | null;
  };
  paypal: {
    /** Either an email or a paypal.me handle. */
    handleOrEmail: string | null;
  };
  /** Acceptance flow uses this string as the AGB version stored on the snapshot. */
  agbVersion: string;
  /** URL of the AGB PDF the customer should be able to download/inspect. */
  agbPdfUrl: string | null;
  /** Persönlicher Absender im Portal (Foto, Gruß). Null: Gruß vom Team. */
  ansprechpartner: Ansprechpartner | null;
  /**
   * Anrede am Deal. Gesetzt gewinnt sie gegen die Firmenregel.
   * Fehlt sie, gilt weiter: Kottke du, sonst Sie.
   */
  anrede?: "sie" | "du" | null;
  /** Logo je Leistung (Umzug, Entrümpelung, Küche); fehlt eine, gilt logoUrl. */
  logoJeLeistung: Partial<Record<ServiceArt, string>> | null;
}

export interface Ansprechpartner {
  name: string;
  rolle: string;
  fotoUrl: string | null;
  /** Nur als Gruß unter dem Angebot im Portal, nie auf der Annahmeseite. */
  unterschriftUrl: string | null;
}

/**
 * One line item on the offer.
 */
export interface KvaLineItem {
  type: "helper" | "transporter" | "other";
  description: string;
  quantity: number;
  unitRate: number; // EUR
  /** quantity * unitRate, rounded to 2 dp. */
  lineTotal: number;
}

/**
 * The price block the customer sees. For variable-priced offers the totals
 * are an estimate (lineItems.length > 0); for fixed-price offers totalCents
 * is the binding number.
 */
export interface KvaSnapshot {
  isVariable: boolean;
  fixedPriceCents: number | null;
  lineItems: KvaLineItem[];
  notes: string | null;
  /** Sum of lineItems OR fixedPrice — always populated for display. */
  totalCents: number;
  /** Optional Anzahlung due before the AB unlocks. */
  depositRequiredCents: number | null;
  /** ISO date until which the offer is valid. */
  validUntil: string | null;
  /**
   * Customer-facing free-text description of what the offer covers. Set by
   * the operator in the quotation calculator. The portal renders this as a
   * card above the price so the customer never has to guess. Use this for
   * one-off jobs like "Transport einer Waschmaschine".
   */
  summary: string | null;
  /**
   * Whether the portal should render the standard move-inclusions block.
   * False for one-off transports where decken/halteverbot are irrelevant.
   */
  showStandardInclusions: boolean;
  /**
   * Kalkulationsgrundlagen des Angebots (Anfahrt, Etagen, Zugang, Inventar-
   * basis). Rendered in the portal AND frozen into kva_confirmations via the
   * snapshot — deviations on moving day are documented deviations.
   */
  calculationAssumptions: KvaCalculationAssumptions | null;
  /** Kalkulationsversion der Quotation; null = von Hand oder Altbestand. Fehlt bei alten Schnappschüssen. */
  calculationVersionId?: string | null;
  /** Plan 5b: Stunden-KV aus der Version (Schätzung, Mindeststunden). Nur mit `stundenModell` „version“. */
  stunden?: PortalStundenAngebot | null;
  /**
   * Plan 5b, nur bei `isVariable`: „version“ = Stunden-KV aus der Kalkulation
   * (`totalCents` ist die Schätzung), „alt“ = Stunden-KV von Hand (die
   * Postensumme ist der Stundensatz, F11). Fehlt beim Festpreis.
   */
  stundenModell?: "version" | "alt";
}

/**
 * Stunden-KV aus der gesperrten Version, wie Portal und Annahme ihn sehen
 * (Spiegel von `StundenAngebot` im CRM, `quotations.document_details.stunden`).
 * Nur Kundenzahlen: Sätze, Stunden, Beträge.
 */
export interface PortalStundenAngebot {
  helfer: number;
  transporter: number;
  /** In halben Stunden gerundet. */
  stundenGeschaetzt: number;
  mindestStunden: number;
  satzHelferEur: number;
  satzTransporterEur: number;
  /** Annahmebetrag (F10). */
  summeGeschaetztCent: number;
  mindestbetragCent: number;
  quelle: "version";
}

/** Was der Kunde mit der Annahme gewählt hat (Plan 5b, Entscheidung 10). */
export interface AnnahmeWahl {
  paketSlug: string | null;
  paketName: string | null;
  dateOfferId: string | null;
  /** YYYY-MM-DD. */
  datum: string | null;
  priceCents: number;
}

/** Ein angebotener Kundenpreis zum Zeitpunkt der Annahme (Paket am Basistag, Tag, Paket am Tag). */
export interface AngebotenerPreis {
  paketSlug: string | null;
  paketName: string | null;
  datum: string | null;
  cent: number | null;
}

/**
 * Schnappschuss in `kva_confirmations.quotation_snapshot`. Mit Paket- oder
 * Tagespreisen aus der Version zusätzlich Wahl und alle angebotenen Preise;
 * ohne sie genau `KvaSnapshot` wie vor 5b.
 */
export interface KvaAnnahmeSnapshot extends KvaSnapshot {
  wahl?: AnnahmeWahl;
  angebotenePreise?: AngebotenerPreis[];
}

/** Mirror of the quotations.calculation_assumptions jsonb (apps/web). */
export interface KvaCalculationAssumptions {
  /** Kilometer ab Firmensitz. Ohne diesen Wert ist eine Minutenangabe keine Kunden-Anfahrt. */
  anfahrtKm?: number | null;
  anfahrtMinuten?: number | null;
  anfahrtQuelle?: "berechnet" | "manuell" | null;
  etageVon?: string | null;
  etageBis?: string | null;
  zugangVon?: string | null;
  zugangBis?: string | null;
  inventarPositionen?: number | null;
  inventarVolumenCbm?: number | null;
  hinweis?: string | null;
}

/**
 * Scope details shown to the customer so they know what they're agreeing to.
 * All fields optional — populate what's known.
 */
export interface MoveScope {
  moveDate: string | null;            // YYYY-MM-DD
  timeStart: string | null;           // "HH:MM" from the customer's chosen slot
  timeEnd: string | null;             // "HH:MM" from the customer's chosen slot
  fromAddress: string | null;
  toAddress: string | null;
  floorsFrom: number | null;
  floorsTo: number | null;
  accessFrom: string | null;          // resolved select title
  accessTo: string | null;            // resolved select title
  volumeCbm: number | null;
  workerCount: number | null;
  transporterName: string | null;
  specialRequests: string | null;
  inventoryNotes: string | null;
}

/**
 * Customer-facing furniture / inventory line on the offer (Stage 1).
 * Only items marked "comes with the move" (moveFlag) are included.
 */
export interface FurnitureListItem {
  name: string;
  quantity: number;
  category: string | null;
}

/**
 * What the customer is getting (and what they could still add) at Stage 1.
 *
 * Two-section model based on the popular Check24 / Updater pattern:
 *   included   → operator already promised this. Renders with a check icon.
 *   optional   → not part of the offer today, customer can ask for it.
 *
 * Each item has a stable `key` for analytics + future per-item add-on flows,
 * a human `label` shown to the customer, and an optional one-line `detail`
 * (e.g. "Anzahl: 30" for boxes).
 */
export interface OfferInclusionItem {
  key: string;
  label: string;
  detail: string | null;
}

export interface OfferInclusions {
  included: OfferInclusionItem[];
  optional: OfferInclusionItem[];
}

/**
 * Per-operating-company Festpreis package (Basis / Komfort / Premium / …).
 * Surfaced to the customer as a radio-card group on Stage 1.
 */
export interface OfferPackage {
  slug: string;
  displayName: string;
  shortDescription: string | null;
  targetSegment: string | null;
  /** Price-from in cents. Null = "auf Anfrage" or pricing entirely in line items. */
  priceFromCents: number | null;
  /** When true the customer sees this as the binding price; otherwise "ab X €". */
  priceFixedFlag: boolean;
  includedItems: string[];
  isRecommended: boolean;
  sortOrder: number;
}

export interface OfferPackagesContext {
  /** All active packages for the deal's operating company, sorted. */
  available: OfferPackage[];
  /** The slug the operator chose for this quote, if any. */
  selectedSlug: string | null;
}

/**
 * Per-deal package option the operator typed in the share panel composer.
 * Independent from the catalogue: same `displayName` / `includedItems` may
 * appear, but the price always wins from here when at least one row exists
 * for the deal. `catalogueSlug` is kept for analytics ("this option was
 * offered as the Komfort tier") but is not required.
 */
export interface DealPackageOption {
  id: string;
  catalogueSlug: string | null;
  displayName: string;
  shortDescription: string | null;
  priceCents: number;
  includedItems: string[];
  /** Ausdrücklich NICHT enthaltene Leistungen ("Nicht enthalten"-Liste). */
  excludedItems: string[];
  /** "Auf Wunsch zubuchbar" — optionale Zusatzleistungen gegen Aufpreis. */
  addableItems: string[];
  note: string | null;
  isRecommended: boolean;
  sortOrder: number;
  /**
   * Plan 5b, F2 (M2): an die Version der Terminpreise gebunden. Nur gesetzt,
   * wenn Terminangebote mit Preis aus dieser Version vorliegen; dann zählen
   * für den Preis am Tag nur gebundene Optionen (`wahlPaketSlug`).
   */
  gebunden?: boolean;
}

export interface DealPackageOffersContext {
  options: DealPackageOption[];
  /** Id of the option the customer picked, or null. */
  selectedOptionId: string | null;
}

/**
 * One time window the operator offers within a given candidate date.
 * `startTime` / `endTime` are "HH:MM" 24h strings or null when only the
 * human-readable `label` is given ("ganztags", "auf Anfrage").
 */
export interface DateOfferSlot {
  label: string;
  startTime: string | null;
  endTime: string | null;
}

/**
 * One candidate move date the operator proposes to the customer. The
 * customer picks exactly one slot from exactly one option; on selection the
 * underlying deal's `move_date` is updated so the rest of the CRM agrees.
 */
export interface DateOfferOption {
  id: string;
  /** YYYY-MM-DD. */
  date: string;
  slots: DateOfferSlot[];
  /** Optional one-liner shown under the date (e.g. "Stoßzeit, früh anmelden"). */
  note: string | null;
  isRecommended: boolean;
  sortOrder: number;
  /**
   * Plan 5b: Kundenpreis an diesem Tag in Cent (Standardpaket), aus der
   * gesperrten Version. Fehlt oder null: Termin ohne Preis (Altbestand).
   */
  priceCents?: number | null;
  /** Plan 5b: Kundenpreis je Paket-Slug an diesem Tag in Cent; null ohne Pakete. */
  packagePrices?: Record<string, number> | null;
}

export interface DateOfferSelection {
  dateOfferId: string;
  /** YYYY-MM-DD. */
  selectedDate: string;
  /** Human label of the chosen slot ("vormittags 08-11"). */
  slotLabel: string | null;
  startTime: string | null;
  endTime: string | null;
  /** ISO timestamp. */
  selectedAt: string;
}

export interface DateOffersContext {
  /** Sorted candidate dates. Empty array = operator did not propose any. */
  options: DateOfferOption[];
  /** Customer's pick, or null while no selection has been made. */
  selection: DateOfferSelection | null;
}

export interface CrewMember {
  employeeId: string;
  name: string;
  role: string;
  photoBase64DataUrl: string | null;
}

export interface AttachmentRef {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  /** Full ISO timestamp. */
  sentAt: string;
  /** "image/*" / "video/*" / etc. — caller can branch on this. */
  isImage: boolean;
  /** Caption from inbox_messages.body if any. */
  caption: string;
  /** "inbound" (from customer) vs "outbound" (from crew/operator). */
  direction: "inbound" | "outbound";
}

export interface MoveTiming {
  departureAt: string | null;
  onsiteAt: string | null;
  finishedAt: string | null;
}

export interface PaymentInstructions {
  method: PaymentMethodPreference;
  amountCents: number;
  reference: string;          // Verwendungszweck (e.g. invoice number)
  /** For "bank_transfer": destination details. Null on cash / card. */
  bank: {
    iban: string;
    bic: string;
    holder: string;
  } | null;
  /** For "paypal": ready-to-use paypal.me URL. */
  paypalUrl: string | null;
  /** Pre-built EPC Girocode payload (string). Null when method != bank_transfer. */
  girocodePayload: string | null;
}

export interface WiderrufKontext {
  /** Button „Vertrag widerrufen“ zeigen: Annahme mit Widerrufsrecht, Frist läuft. */
  aktiv: boolean;
  /** Letzter Tag der Frist (YYYY-MM-DD), wenn aktiv. */
  fristEnde: string | null;
  /** Vorbelegung der Angaben nach § 356a Abs. 2 BGB. */
  name: string | null;
  vertrag: string | null;
  /** Bekannte E-Mail (maskiert), null = keine bekannt. */
  emailMaskiert: string | null;
  /** WhatsApp-Chat mit dem Kunden vorhanden. */
  whatsapp: boolean;
  /** Zeitpunkt der Annahme, die widerrufen würde (ISO); geht im Widerruf mit. */
  annahmeAm: string | null;
  /** Eingegangener Widerruf, solange danach keine neue Annahme kam. */
  eingegangen: { at: string; vertrag: string } | null;
}

export interface AcceptanceRecord {
  signedAt: string;
  acceptedFullName: string | null;
  agbVersionAccepted: string;
  /** Angenommener Preis. Das Portal zeigt diesen Wert, nicht den aktuellen. */
  confirmedTotalCents: number;
  selectedOptionName: string | null;
  /** null bei Annahmen vor 2026-10 (Altbestand). */
  widerrufModus: WiderrufModus | null;
  vorzeitigerBeginnVerlangt: boolean;
  /** Altbestand: früheres Verzichts-Häkchen. */
  widerrufVerzichtAccepted: boolean;
  /** Gebundenes KV-PDF; das Portal zeigt nach der Annahme genau dieses. */
  quotationDocumentId: string | null;
  /** Unterschrift im Portal; null solange nicht unterschrieben (oder nur reserviert). */
  unterschrift: UnterschriftRecord | null;
}

/**
 * Soft signals the customer gave through the portal. They do not change deal
 * state on their own; the operator verifies them in the CRM. All values are
 * ISO timestamps, null while the signal has not been given yet.
 */
export interface CustomerSignals {
  /** Newest "Ich habe bezahlt" tap for the Anzahlung. */
  markedPaidDepositAt: string | null;
  /** Newest "Ich habe bezahlt" tap for the Restzahlung. */
  markedPaidFinalAt: string | null;
  /** Latest crew rating submission. */
  crewRatedAt: string | null;
}

/**
 * The full context the public route fetches for a given token. The public API
 * returns exactly this shape — UI components read straight from it.
 *
 * Field rule of thumb: if the field is sensitive (DB id of a deal,
 * conversation, employee receipt etc.), DO NOT include it here.
 */
/**
 * Where the customer's email currently sits.
 *
 *   present              → we have a usable email on file, confirmations go out.
 *   missing              → no email at all on the lead. UI shows a capture banner.
 *   kleinanzeigen_relay  → only a Kleinanzeigen relay address is on file. Those
 *                          can't receive long-form transactional mail reliably,
 *                          so UI also shows the capture banner.
 */
export type CustomerEmailStatus = "present" | "missing" | "kleinanzeigen_relay";

export interface CustomerPortalContext {
  /** Computed every request from underlying data. */
  stage: CustomerLinkStage;
  /** Optional for backwards compatibility. Missing flags mean disabled. */
  features?: { liveTracking: boolean; payments: boolean; signature: boolean };
  /** Operator-recorded receipts, never inferred from customer payment reports. */
  paymentStatus?: { receivedCents: number; remainingCents: number | null; paid: boolean } | null;
  /** Always set — used for human reference and Verwendungszweck. */
  dealNumber: string;
  /** Customer's display name as the operator stored it. WhatsApp und Ansprechpartner. */
  customerDisplayName: string | null;
  /**
   * Abweichender Empfänger auf Dokumenten und der Statusseite.
   * Fehlt er, gilt `customerDisplayName`. Der Kontakt bleibt davon unberührt.
   */
  dokumentAnschrift?: {
    name: string;
    /** z. B. „vertreten durch Elisabeth Bath (gesetzliche Betreuerin)“. */
    zeile: string | null;
    adresse: string | null;
    briefanrede: "frau" | "herr" | "neutral";
  } | null;
  /**
   * Whether confirmations can land in the customer's inbox. The actual address
   * is intentionally NOT exposed to the public context unless it's already a
   * full, non-relay email — we just say "present" and let the page mask it
   * for privacy on a shared device.
   */
  customerEmailStatus: CustomerEmailStatus;
  /** Last few chars of the email when status === 'present', masked otherwise. */
  customerEmailMasked: string | null;

  branding: FirmaBranding;
  scope: MoveScope;
  inclusions: OfferInclusions;
  packages: OfferPackagesContext;
  /**
   * Per-deal package options the operator typed in the CRM share panel.
   * When `options.length > 0` the customer's package picker uses these
   * instead of the catalogue. Empty array = fall back to `packages`.
   */
  dealPackageOffers: DealPackageOffersContext;
  /** Multi-date offer + customer's selection. Empty `options` = nothing to pick. */
  dateOffers: DateOffersContext;
  crew: CrewMember[];
  kva: KvaSnapshot | null;

  /** Was the KVA already accepted? Drives Stage 2 visibility. */
  acceptance: AcceptanceRecord | null;

  /** Rechtsregeln der Annahme; Dialog und Server nutzen dieselben Werte. */
  annahmeRecht: AnnahmeRegeln & {
    kontakt: FirmaKontakt;
    /** Passt das neueste KV-PDF zur Version der Quotation? „veraltet“ sperrt die Annahme (annahmeKvSperre). */
    kvStand?: KvStand;
    /** Im KV vereinbarte Restzahlung vor Ort (Kottke AGB § 4 Abs. 4); fehlt/null = Standardsatz. */
    restzahlung?: { art: "bar" | "echtzeit" | "bar_echtzeit"; barEur?: number } | null;
  };
  /** Leistung für die Texte (Umzug, Küche, Entrümpelung, Entrümpelung + Umzug). Recht folgt annahmeRecht.serviceType. */
  leistung: PortalLeistung;
  /** Eine frühere Annahme wurde aufgehoben: Kunde soll das neue Angebot prüfen. */
  fruehereAnnahmeAufgehoben: boolean;
  /**
   * Freiwilliger Haken zur Bewertungsanfrage im Annahmedialog (Plan 11). Nur
   * gesetzt, wenn die Firma den Schalter an hat und einen Google-Link führt.
   * Liegt außerhalb der Annahmeregeln und ändert die Annahme nicht. Frage und
   * Hinweis kommen vom Server, je Anrede und Leistung (dieser Wortlaut wird gespeichert).
   */
  bewertungHaken?: { anrede: "sie" | "du"; frage: string; hinweis: string } | null;
  /** Widerrufs-Button (§ 356a BGB) oder Hinweis auf einen eingegangenen Widerruf. */
  widerruf: WiderrufKontext;

  /** Documents that already exist as PDFs. URLs are public-token-scoped. */
  documents: {
    quotationUrl?: string | null;
    orderConfirmationUrl: string | null;
    invoiceUrl: string | null;
    /** Unterschriebene Vertragsmappe, nur bei aktiver Annahme mit Unterschrift. */
    signedContractUrl: string | null;
  };

  /** Live media feed for Stage 3 — chronological. Already filtered server-side. */
  attachments: AttachmentRef[];

  /**
   * All deal photos shown under "Ihre Fotos": customer inbound images plus
   * operator-uploaded portal photos. Empty when none exist. Selection for
   * AI analysis is independent and does not filter this list.
   */
  customerPhotos: AttachmentRef[];

  /**
   * Structured furniture / inventory list for the offer (moveFlag=true only).
   * Empty when nothing has been captured yet.
   */
  furnitureList: FurnitureListItem[];

  /** Three timestamps the operator clicks during the move. */
  timing: MoveTiming;

  /** Set on Stage 4 (or earlier when a deposit is required). */
  payment: PaymentInstructions | null;

  /** Customer-side soft signals (marked paid, crew rating). */
  customerSignals: CustomerSignals;

  /** Customer-side rate-limiting hint to the UI. */
  meta: {
    serverTime: string;
    /** Token revoked or expired? UI shows a friendly message. */
    revoked: boolean;
    /**
     * Per-OC feature flag was turned off in settings → UI shows a friendly
     * "currently unavailable" message instead of the stage stack.
     */
    featureDisabled: boolean;
    /**
     * If the operating company has a verified custom domain, this is it.
     * The public page redirects the browser to that host so the customer
     * always sees the matching brand, regardless of which host they hit.
     */
    canonicalHost: string | null;
  };
}

/**
 * Payload posted from the KVA acceptance dialog.
 */
export interface ConfirmKvaPayload {
  /** Angebot gelesen und angenommen. */
  acceptedOffer: boolean;
  /** Pflicht, sobald die Firma AGB hat (§ 305 Abs. 2 BGB). */
  acceptedAgb: boolean;
  /** Pflicht bei Umzug: § 451g HGB gelesen. */
  haftungshinweisBestaetigt: boolean;
  /** Freiwillig: Angebot für Höherhaftung oder Versicherung gewünscht. */
  versicherungGewuenscht: boolean;
  /** Küchenmontage unter 14 Tagen: Beginn vor Fristende verlangt (§ 357a Abs. 2 BGB). */
  vorzeitigerBeginnVerlangt: boolean;
  /** Preis, den der Kunde im Dialog gesehen hat. Abweichung = price_changed. */
  expectedTotalCents: number;
  /** Optional self-typed full name. Strengthens evidence. */
  fullName: string | null;
}
