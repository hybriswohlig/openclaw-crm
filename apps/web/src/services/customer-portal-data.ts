/**
 * Customer-portal data adapter.
 *
 * SEPARATION BOUNDARY.
 *
 * The public API routes under app/api/public/[token]/* call ONLY this module.
 * No other CRM service is imported there. That means the day the customer
 * portal is lifted into its own repo / Vercel project, the work is:
 *
 *   1. Move app/api/public/* and app/(public)/* to the new app.
 *   2. Replace this file with a thin HTTP client that calls the CRM's same
 *      `/api/public/[token]/state` endpoint.
 *   3. (Optionally) replicate the four `customer_*` tables to a portal-owned DB
 *      and keep the adapter local; the API contract stays unchanged.
 *
 * Therefore: nothing in this module should leak Drizzle types upstream.
 * Outputs are the portable shapes from `@openclaw-crm/customer-portal-core`.
 */

import { nameAusWert } from "@/lib/personen-name";
import { and, asc, desc, eq, inArray, isNotNull, like, or, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  customerStatusLinks,
  customerPortalVisits,
  kvaConfirmations,
  moveTimeEntries,
  customerEmployeeRatings,
  operatingCompanyPortalSettings,
  offerPackages,
  quotationDateOffers,
  quotationPackageOptions,
  customerDateSelections,
} from "@/db/schema/customer-portal";
import { quotations, quotationLineItems } from "@/db/schema/quotations";
import { dealCalculationVersions } from "@/db/schema/deal-calculation-versions";
import { kundenAnnahmen } from "@/lib/kunden-annahmen";
import { parseDokumentEmpfaenger, vertretenDurchZeile } from "@/lib/dokument-empfaenger";
import {
  istEntruempelung,
  portalTermine,
  WERTSTOFFHOF_GESCHLOSSEN,
  wertstoffhofGeschlossen,
} from "@/lib/feiertag-bw";
import { activityEvents } from "@/db/schema/activity";
import { dealDocuments, payments, dealNumbers } from "@/db/schema/financial";
import { aktiveRechnung, stornierteRechnungsDokumente } from "./rechnungen";
import { offenAus } from "@/lib/geld";
import { anzahlungReferenz, rechnungReferenz } from "@/lib/zahlungsreferenz";
import { dealEmployees, employees } from "@/db/schema/employees";
import { workspaceMembers } from "@/db/schema/workspace";
import { objects, attributes, selectOptions } from "@/db/schema/objects";
import { records, recordValues } from "@/db/schema/records";
import { inboxMessageAttachments, inboxMessages } from "@/db/schema/inbox";
import { isInternalPhotoCarrier } from "@/lib/deal-photo-upload";
import { dealInventoryItems } from "@/db/schema/inventory";
import {
  buildGirocodePayload,
  buildPayPalUrl,
  deriveStage,
  generateToken,
  acceptanceMayWritePackageSlug,
  offerAcceptanceBlockReason,
  pickDefaultDealOption,
  resolvePortalOfferView,
  portalFeatures,
  resolveSelectedPackageAfterReplace,
  validateTokenShape,
  annahmeRegeln,
  annahmeSperrgrund,
  berlinDateString,
  erwarteterGesamtpreis,
  firmaKontakt,
  type ServiceArt,
  type AttachmentRef,
  type ConfirmKvaPayload,
  type CrewMember,
  type CustomerEmailStatus,
  type CustomerPortalContext,
  type CustomerSignals,
  type DateOfferOption,
  type DateOfferSelection,
  type DateOfferSlot,
  type DateOffersContext,
  type DealPackageOption,
  type FurnitureListItem,
  type DealPackageOffersContext,
  type FirmaBranding,
  type KvaLineItem,
  type KvaSnapshot,
  type MoveScope,
  type MoveTiming,
  type OfferInclusions,
  type OfferPackage,
  type OfferPackagesContext,
  type PaymentInstructions,
  type PaymentMethodPreference,
  leistungsWorte,
  portalLeistung,
  type PortalLeistung,
  annahmeKvSperre,
  type AnnahmeRegeln,
  type KvStand as PortalKvStand,
  gesamtpreisMitWahl,
  hatTagespreise,
  stundenAngebotAus,
  tagHatPreis,
  preisAmTag,
  wahlPaketSlug,
  terminPreise,
  type AngebotenerPreis,
  type AnnahmeWahl,
  type KvaAnnahmeSnapshot,
  type PortalStundenAngebot,
} from "@openclaw-crm/customer-portal-core";
import { isKleinanzeigenRelayAddress } from "./inbox-kleinanzeigen";
import { loadEffectiveBranding, type EffectiveBranding } from "./customer-portal-config";
import { emitEvent } from "./activity-events";
import { createTask } from "./tasks";
import { aktualisiereWartet, aktualisiereWartetNachBesuch } from "./wartet";
import { annahmeNachlauf, nachlaufNoetig } from "./kva-bestaetigung";
import { ladeWiderrufKontext } from "./kva-widerruf";
import { portalHaken } from "./bewertung-einwilligung-portal";
import { angezeigtesKvDokument, gueltigeAuftragsbestaetigung, neuestesKvDokument, oeffentlichAbrufbar, vertragUrl } from "@/lib/portal-dokumente";
import {
  aktivBedingung,
  aktuellesKvDokument,
  annahmeAusZeile,
  ladeLetzteAufhebung,
  ladeAgbFuerAnnahme,
  ladeAktiveAnnahme,
  pruefeNichtAngenommen,
} from "./kva-annahme";
import type { DbExecutor, KvaConfirmationRow as KvaConfirmationZeile, Umzugsrahmen } from "./kva-annahme";
import { preisZahlungenCent } from "@/lib/preis-zahlungen";
import { angebotSperren } from "./quotations";
import { kvStand, wahlPreis, type KvStand, type StundenAngebot } from "@/lib/angebot-wahl";
import { restzahlungLesen, type Restzahlung } from "@/lib/restzahlung";
import { euroText, ladeWahlKontext, wahlDatum, wahlPaket, wahlSchreiben } from "./kundenwahl";

// Vertrag (CRM) und Portal-Core beschreiben denselben Stand.
const _kvStandGleich: [KvStand] extends [PortalKvStand] ? ([PortalKvStand] extends [KvStand] ? true : never) : never = true;
void _kvStandGleich;
// Stunden-KV aus der Version: Portal-Core spiegelt den Vertrag Feld für Feld.
const _stundenGleich: [StundenAngebot] extends [PortalStundenAngebot] ? ([PortalStundenAngebot] extends [StundenAngebot] ? true : never) : never = true;
void _stundenGleich;

// ─── Token / link lifecycle ────────────────────────────────────────────────────

export interface CreateLinkInput {
  workspaceId: string;
  dealRecordId: string;
  createdBy: string | null;
}

export interface EnsureLinkResult {
  token: string | null;
  created: boolean;
  /** True when the deal's operating company has the portal feature switched off. */
  skipped: boolean;
}

/**
 * Kundenportal der Firma des Deals an (`loadEffectiveBranding(...).enabled`)?
 * Dieselbe Regel für das Anlegen eines Links und für das Lesen eines
 * vorhandenen (kv-danach M1: bei „Portal aus“ keinen Link herausgeben).
 */
export async function portalAnFuerDeal(workspaceId: string, dealRecordId: string): Promise<boolean> {
  const dealAttrs = await loadDealAttributeMap(workspaceId);
  const dealValues = await loadValuesForRecord(dealRecordId);
  const ocId = await refValue(dealValues, dealAttrs.bySlug.get("operating_company")?.id);
  return (await loadEffectiveBranding(ocId)).enabled;
}

/**
 * Idempotent: returns the existing link's token if one already exists for
 * the deal, otherwise creates a new row with a fresh token.
 *
 * Respects the per-operating-company `enabled` flag — if the OC has the
 * portal feature switched off in settings, returns `{ skipped: true }`
 * without creating anything. Existing links are not deleted on disable;
 * they stay revocable from the share panel.
 */
export async function ensureCustomerStatusLink(
  input: CreateLinkInput
): Promise<EnsureLinkResult> {
  // Nur im eigenen Workspace suchen: nie den Token eines fremden Workspace zurückgeben.
  const existing = await db
    .select({ token: customerStatusLinks.token })
    .from(customerStatusLinks)
    .where(
      and(
        eq(customerStatusLinks.workspaceId, input.workspaceId),
        eq(customerStatusLinks.dealRecordId, input.dealRecordId)
      )
    )
    .limit(1);

  if (existing.length > 0) {
    return { token: existing[0].token, created: false, skipped: false };
  }

  // Nur für einen Deal dieses Workspace anlegen (der Aufrufer prüft meist schon; hier hart).
  const [deal] = await db
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, eq(records.objectId, objects.id))
    .where(and(eq(records.id, input.dealRecordId), eq(objects.workspaceId, input.workspaceId), eq(objects.slug, "deals")))
    .limit(1);
  if (!deal) return { token: null, created: false, skipped: true };

  // Block link creation for deals whose operating company has the feature off.
  if (!(await portalAnFuerDeal(input.workspaceId, input.dealRecordId))) {
    return { token: null, created: false, skipped: true };
  }

  const token = await generateToken();
  await db.insert(customerStatusLinks).values({
    workspaceId: input.workspaceId,
    dealRecordId: input.dealRecordId,
    token,
    createdBy: input.createdBy,
  });
  return { token, created: true, skipped: false };
}

export async function revokeCustomerStatusLink(token: string): Promise<void> {
  if (!validateTokenShape(token)) return;
  await db
    .update(customerStatusLinks)
    .set({ revokedAt: new Date() })
    .where(eq(customerStatusLinks.token, token));
}

/**
 * Clears `revoked_at` on the deal's link so the customer can use it again.
 * Returns the token + dealRecordId on success, or null when no link exists.
 */
export async function reactivateCustomerStatusLink(input: {
  workspaceId: string;
  dealRecordId: string;
}): Promise<{ token: string; dealRecordId: string } | null> {
  const [row] = await db
    .update(customerStatusLinks)
    .set({ revokedAt: null })
    .where(
      and(
        eq(customerStatusLinks.workspaceId, input.workspaceId),
        eq(customerStatusLinks.dealRecordId, input.dealRecordId)
      )
    )
    .returning({
      token: customerStatusLinks.token,
      dealRecordId: customerStatusLinks.dealRecordId,
    });
  return row ?? null;
}

/**
 * Neuer Token für den Link des Auftrags, gesperrt wird aufgehoben. Für einen
 * weitergegebenen Link: Der alte Token führt danach ins Leere, der Kunde
 * bekommt den neuen und behält seinen Widerrufsbutton. Annahmen und
 * Terminwahl hängen an der Link-ID und bleiben erhalten.
 */
export async function erneuereCustomerStatusLink(input: {
  workspaceId: string;
  dealRecordId: string;
}): Promise<{ token: string; dealRecordId: string } | null> {
  const token = await generateToken();
  const [row] = await db
    .update(customerStatusLinks)
    .set({ token, revokedAt: null })
    .where(
      and(
        eq(customerStatusLinks.workspaceId, input.workspaceId),
        eq(customerStatusLinks.dealRecordId, input.dealRecordId)
      )
    )
    .returning({
      token: customerStatusLinks.token,
      dealRecordId: customerStatusLinks.dealRecordId,
    });
  return row ?? null;
}

/**
 * Resolve which origin the public-facing URL for a given deal should use.
 *
 * Priority:
 *   1) Per-OC `customDomain` once `domainVerificationState === 'verified'` —
 *      this is the customer-facing brand the operator wants.
 *   2) `NEXT_PUBLIC_APP_URL` — the workspace-wide fallback (set in Vercel env).
 *   3) Best-effort default of the vercel deployment URL.
 *
 * Returns the bare origin without a trailing slash so the caller can append
 * `/s/<token>` directly.
 */
export async function resolveCustomerLinkOrigin(
  dealRecordId: string,
  workspaceId: string,
  envFallback: string | null
): Promise<string> {
  const dealAttrs = await loadDealAttributeMap(workspaceId);
  const dealValues = await loadValuesForRecord(dealRecordId);
  const ocId = await refValue(dealValues, dealAttrs.bySlug.get("operating_company")?.id);
  if (ocId) {
    const [s] = await db
      .select({
        customDomain: operatingCompanyPortalSettings.customDomain,
        state: operatingCompanyPortalSettings.domainVerificationState,
      })
      .from(operatingCompanyPortalSettings)
      .where(eq(operatingCompanyPortalSettings.operatingCompanyRecordId, ocId))
      .limit(1);
    if (s?.customDomain && s.state === "verified") {
      return `https://${s.customDomain}`;
    }
  }
  if (envFallback) return envFallback.replace(/\/+$/, "");
  return "https://openclaw-crm-web.vercel.app";
}

/**
 * Increments view counters. Fire-and-forget — never blocks rendering.
 */
export async function bumpView(token: string): Promise<void> {
  if (!validateTokenShape(token)) return;
  const now = new Date();
  const [link] = await db
    .update(customerStatusLinks)
    .set({
      viewCount: sql`${customerStatusLinks.viewCount} + 1`,
      lastViewedAt: now,
      firstViewedAt: sql`COALESCE(${customerStatusLinks.firstViewedAt}, ${now})`,
    })
    .where(eq(customerStatusLinks.token, token))
    .returning({ workspaceId: customerStatusLinks.workspaceId, dealRecordId: customerStatusLinks.dealRecordId })
    .catch(() => []);
  if (!link) return;
  // Geöffneter KV beendet „KV seit N Tagen ungesehen“.
  try {
    await aktualisiereWartetNachBesuch(link.workspaceId, link.dealRecordId);
  } catch (err) {
    console.error("[wartet] nach Portalbesuch fehlgeschlagen:", err);
  }
}

/**
 * True when the status link may still accept mutations / document streams.
 * Matches loadContextByToken's display rule: revoked OR past expiresAt = unusable.
 */
function isLinkUsable(
  link: { revokedAt: Date | null; expiresAt?: Date | null },
  now: Date = new Date()
): boolean {
  if (link.revokedAt) return false;
  if (link.expiresAt != null && link.expiresAt < now) return false;
  return true;
}

// ─── Context load ──────────────────────────────────────────────────────────────

/**
 * Returns the full portable context for a given token, or null if the token
 * doesn't exist. If the link is revoked / expired, returns a context with
 * `meta.revoked = true` so the UI can render a friendly message.
 *
 * This is the heaviest read of the portal — it intentionally fans out into
 * many small queries to keep each one indexed and fast. A future optimisation
 * is to collapse them into a single SQL with CTEs once we know the access
 * pattern is stable.
 */
export async function loadContextByToken(
  token: string
): Promise<CustomerPortalContext | null> {
  if (!validateTokenShape(token)) return null;

  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);

  if (!link) return null;

  const now = new Date();
  const revoked =
    !!link.revokedAt || (link.expiresAt != null && link.expiresAt < now);

  const workspaceId = link.workspaceId;
  const dealRecordId = link.dealRecordId;

  // Deal fields
  const dealAttrs = await loadDealAttributeMap(workspaceId);
  const dealValues = await loadValuesForRecord(dealRecordId);

  const scope = projectMoveScope(dealAttrs, dealValues);
  const operatingCompanyId = dealAttrs.byId.has(dealAttrs.bySlug.get("operating_company")?.id ?? "")
    ? null
    : await refValue(dealValues, dealAttrs.bySlug.get("operating_company")?.id);
  const ocId = await refValue(dealValues, dealAttrs.bySlug.get("operating_company")?.id);
  void operatingCompanyId; // silence unused

  // Per-OC branding + enabled flag come from the DB. The fallback to stamm.ts
  // constants happens inside loadEffectiveBranding for any unconfigured firma.
  const effective = await loadEffectiveBranding(ocId);
  const dokument = dokumentVomDeal(dealAttrs, dealValues);
  const branding: FirmaBranding = dokument.anrede
    ? { ...effective.branding, anrede: dokument.anrede }
    : effective.branding;
  const dokumentAnschrift = dokument.auftraggeber?.name
    ? {
        name: dokument.auftraggeber.name,
        zeile: vertretenDurchZeile(dokument.vertretenDurch),
        adresse: dokument.auftraggeber.adresse,
        briefanrede: dokument.auftraggeber.anrede ?? ("neutral" as const),
      }
    : null;
  const features = portalFeatures(effective);

  // Customer display name from associated_people (first only, lightweight)
  const customerDisplayName = await loadCustomerDisplayName(dealValues, dealAttrs);

  // Email status: do we have a usable address for confirmations? When a
  // customer arrived via Kleinanzeigen the only address on file is the
  // anonymising relay, which is no good for long-form transactional mail.
  const emailInfo = await loadCustomerEmailInfo(dealValues, dealAttrs);
  const customerEmailStatus: CustomerEmailStatus = emailInfo.status;
  const customerEmailMasked = emailInfo.masked;

  // Deal number
  const [dealNumberRow] = await db
    .select({ dealNumber: dealNumbers.dealNumber })
    .from(dealNumbers)
    .where(eq(dealNumbers.dealRecordId, dealRecordId))
    .limit(1);
  const dealNumber = dealNumberRow?.dealNumber ?? dealRecordId.slice(0, 8);

  // Heal stale/missing package selections before we read the price card.
  // Existing links that were sent before the default-option write would
  // otherwise render 0 € with nothing clicked.
  await ensureDefaultPackageSelection(dealRecordId);

  // Multi-date offer (candidate dates + the customer's selection, if any).
  // Vor dem Angebot gelesen: der Preis folgt dem gewählten Tag (Plan 5b).
  const dateOffers = ohneLeereTagespreise(await loadDateOffersContext(dealRecordId));

  // Quotation + line items
  const kva = await loadKvaSnapshot(dealRecordId, db, dateOffers);

  // Crew
  const crew = await loadCrew(dealRecordId);

  // Offer inclusions (derived from the linked auftrag, plus a baseline of
  // always-included services every move gets).
  const inclusions = await loadInclusions(workspaceId, dealRecordId);

  // Festpreis packages for this operating company + the operator's pick.
  const packages = await loadPackagesContext(workspaceId, ocId, dealRecordId);

  // Per-deal package options — take precedence over the catalogue when the
  // operator has set them up via the share panel composer.
  const dealPackageOffers = await loadDealPackageOffersContext(dealRecordId);

  // Mirror the chosen slot's arrival window into the scope. The selection row
  // stores the slot's "HH:MM" strings at pick time, so no extra query needed.
  if (dateOffers.selection?.startTime) scope.timeStart = dateOffers.selection.startTime;
  if (dateOffers.selection?.endTime) scope.timeEnd = dateOffers.selection.endTime;

  // Customer-side soft signals (marked paid, crew rating).
  const customerSignals = await loadCustomerSignals(workspaceId, dealRecordId);

  // Confirmation
  // Zeile behalten: AcceptanceRecord trägt kein vertragDocumentId.
  const annahmeZeile = await ladeAktiveAnnahme(dealRecordId);
  const acceptance = annahmeZeile ? annahmeAusZeile(annahmeZeile) : null;
  // Nach „Annahme aufheben“ gilt der alte Stand nicht mehr (auch nicht seine AB).
  // Für die AB zählt die letzte Aufhebung auch nach einer neuen Annahme: sonst
  // erscheint die alte AB (alter Preis), bis die neue hochgeladen ist.
  const letzteAufhebung = await ladeLetzteAufhebung(dealRecordId);
  const aufgehobenAm = acceptance ? null : letzteAufhebung;

  // Rechtsregeln der Annahme; Dialog und confirmKvaForToken nutzen dieselben.
  const { serviceType, leistung, restzahlung } = await loadLeistung(dealRecordId);
  const annahmeRecht = {
    restzahlung,
    ...annahmeRegeln({
      serviceType,
      moveDate: scope.moveDate,
      hasOpenDateChoice: dateOffers.options.length > 0 && !dateOffers.selection,
      now,
    }),
    kontakt: firmaKontakt(branding.firmaSlug),
  };

  // Documents (presence only — the public route streams them through a scoped URL)
  const alleDocRows = await db
    .select({
      id: dealDocuments.id,
      type: dealDocuments.documentType,
      uploadedAt: dealDocuments.uploadedAt,
      calculationVersionId: dealDocuments.calculationVersionId,
    })
    .from(dealDocuments)
    .where(
      and(
        eq(dealDocuments.workspaceId, workspaceId),
        eq(dealDocuments.dealRecordId, dealRecordId)
      )
    ).orderBy(desc(dealDocuments.uploadedAt));
  // Plan 9 (G4): eine stornierte Rechnung verschwindet aus dem Portal, vor deriveStage.
  const storniert = await stornierteRechnungsDokumente(dealRecordId);
  const docRows = alleDocRows.filter((d) => !(d.type === "invoice" && storniert.has(d.id)));
  const orderConfirmationDoc = gueltigeAuftragsbestaetigung(
    docRows.find((d) => d.type === "order_confirmation"),
    letzteAufhebung
  );
  const invoiceDoc = docRows.find((d) => d.type === "invoice");

  const quotationDoc = neuestesKvDokument(docRows.filter((d) => d.type === "quotation"));
  // Gleiche Regel wie confirmKvaForToken: PDF einer anderen Version sperrt die Annahme.
  const kvDokumentStand = kvStand(kva?.calculationVersionId ?? null, quotationDoc);
  // Nach der Annahme zeigt das Portal das angenommene PDF; ohne gebundenes
  // PDF (Altbestand) gilt die normale Regel weiter. Vorher kein veraltetes
  // PDF: Stufe 1 zeigt dann die Angebotsansicht mit dem aktuellen Preis.
  const quotationDocShown =
    !acceptance && annahmeKvSperre(kvDokumentStand)
      ? null
      : angezeigtesKvDokument({
          quotationDocumentId: acceptance?.quotationDocumentId ?? null,
          angenommen: !!acceptance,
          docRows,
          aktuellesKv: quotationDoc ?? null,
        });

  // Move timing
  const [timingRow] = await db
    .select()
    .from(moveTimeEntries)
    .where(eq(moveTimeEntries.dealRecordId, dealRecordId))
    .limit(1);
  const timing: MoveTiming = {
    departureAt: timingRow?.departureAt?.toISOString() ?? null,
    onsiteAt: timingRow?.onsiteAt?.toISOString() ?? null,
    finishedAt: timingRow?.finishedAt?.toISOString() ?? null,
  };

  // Sum of confirmed payments — used for Anzahlung gating.
  const paymentRows = await db
    .select({ amount: payments.amount, taxTreatment: payments.taxTreatment })
    .from(payments)
    .where(eq(payments.dealRecordId, dealRecordId));
  const paymentsReceivedCents = preisZahlungenCent(paymentRows);
  // Fix-Welle I1: der offene Rest kommt aus derselben Funktion wie überall
  // (`offenAus`): gestellte Rechnung (auch Mehraufwand mit Grund, Stunden-KV mit
  // Betrag) vor Annahme vor Angebot. Vor der Annahme gilt der Portalpreis mit Wahl.
  const aktiveRe = await aktiveRechnung(workspaceId, dealRecordId);
  const offen = offenAus({
    rechnung: aktiveRe ? { status: aktiveRe.status, bruttoCent: aktiveRe.bruttoCent } : null,
    annahmeCent: annahmeZeile?.confirmedTotalCents ?? null,
    festpreis: kva && !kva.isVariable ? (kva.totalCents / 100).toFixed(2) : null,
    istStunden: kva?.isVariable ?? false,
    zahlungen: paymentRows,
  });

  // Stage derivation
  const stage = deriveStage({
    hasInvoice: !!invoiceDoc,
    hasOrderConfirmation: !!orderConfirmationDoc,
    moveDate: scope.moveDate,
    departureAt: timingRow?.departureAt ?? null,
    finishedAt: timingRow?.finishedAt ?? null,
    depositRequiredCents: kva?.depositRequiredCents ?? null,
    paymentsReceivedCents,
    kvaAccepted: !!acceptance,
    now,
  });

  // Attachments (only fetched when stage >= 3 to keep Stage-1 fast).
  const attachments = features.liveTracking && stage >= 3 ? await loadAttachments(workspaceId, dealRecordId, scope.moveDate) : [];

  // All deal photos for "Ihre Fotos": customer inbound + operator portal
  // uploads. AI selection is independent and does not filter this list.
  const customerPhotos = await loadPortalCustomerPhotos(workspaceId, dealRecordId);
  const furnitureList = await loadFurnitureList(workspaceId, dealRecordId);

  // Payment instructions are computed when:
  //   - Stage 4 (Rechnung-Zahlung), OR
  //   - Stage 1 with a deposit required.
  let payment: PaymentInstructions | null = null;
  const quotationMethod = await loadPaymentMethodPreference(dealRecordId);
  if (features.payments && stage === 4 && offen.restCent != null) {
    payment = buildPaymentInstructions({
      method: quotationMethod,
      amountCents: offen.restCent,
      reference: rechnungReferenz(dealNumber),
      branding,
    });
  } else if (features.payments && stage === 1 && kva?.depositRequiredCents && kva.depositRequiredCents > 0) {
    payment = buildPaymentInstructions({
      method: quotationMethod,
      amountCents: Math.max(0, kva.depositRequiredCents - paymentsReceivedCents),
      reference: anzahlungReferenz(dealNumber),
      branding,
    });
  }


  // Widerrufs-Button (§ 356a BGB) oder Hinweis auf einen eingegangenen Widerruf.
  const widerruf = await ladeWiderrufKontext({
    workspaceId,
    dealRecordId,
    dealNumber,
    kundeName: customerDisplayName,
    leistungErbracht: !!timing.finishedAt,
    aufgehobenAm,
    now,
  });
  // Nach einem Widerruf kein „Bitte prüfen Sie das neue Angebot“.
  const fruehereAnnahmeAufgehoben = !!aufgehobenAm && !widerruf.eingegangen;
  // Plan 11: Haken zur Bewertungsanfrage, nur vor der Annahme und nie mit Einfluss auf sie.
  const bewertungHaken = acceptance ? null : await portalHaken(workspaceId, dealRecordId).catch((err) => {
    console.error("[customer-portal] Bewertungs-Haken nicht geladen:", err);
    return null;
  });
  return {
    stage,
    features,
    paymentStatus: features.payments && (kva || aktiveRe) ? {
      receivedCents: paymentsReceivedCents,
      remainingCents: offen.restCent,
      paid: offen.gesamtCent != null && offen.gesamtCent > 0 && offen.restCent === 0,
    } : null,
    dealNumber,
    customerDisplayName,
    dokumentAnschrift,
    customerEmailStatus,
    customerEmailMasked,
    branding,
    scope,
    packages,
    dealPackageOffers,
    dateOffers,
    crew,
    kva,
    acceptance,
    annahmeRecht: { ...annahmeRecht, kvStand: kvDokumentStand },
    leistung,
    // Umzugs-Standards (Decken, Kartons …) gehören nicht zu Küche oder Entrümpelung.
    inclusions: leistungsWorte(leistung, branding).standardleistungen ? inclusions : { included: [], optional: [] },
    fruehereAnnahmeAufgehoben,
    // Nur gesetzt, wenn der Haken erscheint: ohne Schalter bleibt der Kontext wie vor Plan 11.
    ...(bewertungHaken
      ? { bewertungHaken: { anrede: bewertungHaken.anrede, frage: bewertungHaken.frage, hinweis: bewertungHaken.hinweis } }
      : {}),
    widerruf,
    documents: {
      quotationUrl: quotationDocShown ? `/api/public/${token}/documents/${quotationDocShown.id}` : null,
      orderConfirmationUrl: orderConfirmationDoc
        ? `/api/public/${token}/documents/${orderConfirmationDoc.id}`
        : null,
      invoiceUrl: invoiceDoc ? `/api/public/${token}/documents/${invoiceDoc.id}` : null,
      signedContractUrl: vertragUrl({ token, angenommen: !!annahmeZeile, vertragDocumentId: annahmeZeile?.vertragDocumentId ?? null }),
    },
    attachments,
    customerPhotos,
    furnitureList,
    timing: features.liveTracking ? timing : { departureAt: null, onsiteAt: null, finishedAt: null },
    payment,
    customerSignals: features.payments ? customerSignals : { ...customerSignals, markedPaidDepositAt: null, markedPaidFinalAt: null },
    meta: {
      serverTime: now.toISOString(),
      revoked,
      featureDisabled: !effective.enabled,
      // Only a VERIFIED domain may become the canonical host: a saved-but-
      // unverified domain would 308 every /s/<token> link to a dead host.
      canonicalHost: effective.domainVerified ? effective.customDomain : null,
    },
  };
}

// ─── Confirm KVA ───────────────────────────────────────────────────────────────

export interface ConfirmKvaContext {
  ipAddress: string;
  userAgent: string;
}

/** Bestätigung nachholen, wenn sie für eine neue Annahme noch fehlt. */
function nachholenFuer(row: { id: string; widerrufModus: string | null; confirmationSentAt: Date | null; confirmationChannels: string | null }) {
  return nachlaufNoetig(row) ? () => annahmeNachlauf(row.id, { mitTeamAlarm: false }) : null;
}

type AnnahmeLink = typeof customerStatusLinks.$inferSelect;

/** Alles, was die Annahme prüft und bindet, aus einem Stand gelesen. */
type AnnahmePruefung =
  | { ok: false; reason: string }
  | {
      ok: true;
      effective: EffectiveBranding;
      kva: KvaSnapshot;
      preisCents: number;
      serviceType: ServiceArt;
      regeln: AnnahmeRegeln;
      scope: MoveScope;
      selectedOption: DealPackageOption | null;
      kvDokument: Awaited<ReturnType<typeof aktuellesKvDokument>>;
      /** Gewählter Termin (Kundenwahl), auch ohne Tagespreis. */
      termin: DateOffersContext["selection"];
      /** Schnappschuss für `kva_confirmations`: mit Plan-5-Preisen samt Wahl und allen angebotenen Preisen. */
      snapshot: KvaAnnahmeSnapshot;
    };

/**
 * Prüft die Annahme gegen den gespeicherten Stand. Läuft zweimal: vorab ohne
 * Sperre (Ablehnung ohne AGB-Abruf) und mit `tx` unter `angebotSperren`; nur
 * die zweite Lesung zählt für den Insert. Die Firma (Portal an, AGB) kommt
 * aus der ersten Lesung.
 */
async function annahmePruefen(
  link: AnnahmeLink,
  body: ConfirmKvaPayload,
  unterSperre?: { tx: DbExecutor; effective: EffectiveBranding }
): Promise<AnnahmePruefung> {
  const ex = unterSperre?.tx ?? db;
  const deal = link.dealRecordId;
  await ensureDefaultPackageSelection(deal, unterSperre?.tx);
  const dateOffers = await loadDateOffersContext(deal, ex);
  const kva = await loadKvaSnapshot(deal, ex, dateOffers);
  if (!kva) return { ok: false, reason: "no_quotation" };

  const dealOffers = await loadDealPackageOffersContext(deal, ex);
  const hasOpenDateChoice = dateOffers.options.length > 0 && !dateOffers.selection;
  const acceptBlock = offerAcceptanceBlockReason({
    dealOptions: dealOffers.options,
    selectedOptionId: dealOffers.selectedOptionId,
    totalCents: kva.totalCents,
    isVariable: kva.isVariable,
    hasOpenDateChoice,
  });
  if (acceptBlock === "date") return { ok: false, reason: "date_required" };
  if (acceptBlock === "option") return { ok: false, reason: "option_required" };
  if (acceptBlock === "zero_price") return { ok: false, reason: "zero_price" };
  if (kva.totalCents <= 0) return { ok: false, reason: "zero_price" };
  const selectedOption = dealOffers.options.find((o) => o.id === dealOffers.selectedOptionId) ?? null;

  if (kva.validUntil && kva.validUntil < berlinDateString(new Date())) {
    return { ok: false, reason: "offer_expired" };
  }

  const dealAttrs = await loadDealAttributeMap(link.workspaceId, ex);
  const dealValues = await loadValuesForRecord(deal, ex);
  const scope = projectMoveScope(dealAttrs, dealValues);
  let effective = unterSperre?.effective;
  if (!effective) {
    const ocId = await refValue(dealValues, dealAttrs.bySlug.get("operating_company")?.id);
    effective = await loadEffectiveBranding(ocId);
  }
  if (!effective.enabled) return { ok: false, reason: "feature_disabled" };

  const { serviceType } = await loadLeistung(deal, ex);
  const regeln = annahmeRegeln({ serviceType, moveDate: scope.moveDate, hasOpenDateChoice, now: new Date() });
  // Dieselbe Funktion wie Dialog, Preiskarte und Mobil-Leiste: Tag vor Paket.
  const preisCents = erwarteterGesamtpreis({
    dealOptions: dealOffers.options,
    selectedOptionId: dealOffers.selectedOptionId,
    totalCents: kva.totalCents,
    dateOffers: terminPreise(dateOffers.options),
    selectedDateOfferId: dateOffers.selection?.dateOfferId ?? null,
  });
  // Wahl ohne Preis in der Version (Paket an diesem Tag nicht kalkuliert).
  if (preisCents <= 0) return { ok: false, reason: "zero_price" };
  const sperre = annahmeSperrgrund({
    payload: body,
    regeln,
    agbVorhanden: !!effective.branding.agbPdfUrl,
    aktuellerPreisCents: preisCents,
  });
  if (sperre) return { ok: false, reason: sperre };

  // Quotation aus einer Version: nur mit dem PDF genau dieser Version (Kottke:
  // das VPS-PDF kommt Minuten nach dem Sperren). Ohne Version wie bisher.
  const kvDokument = await aktuellesKvDokument(link.workspaceId, deal, ex);
  const kvSperre = annahmeKvSperre(kvStand(kva.calculationVersionId ?? null, kvDokument));
  if (kvSperre) return { ok: false, reason: kvSperre };

  const snapshot = await annahmeSnapshot(ex, deal, kva, dealOffers, dateOffers, selectedOption, preisCents);
  return {
    ok: true, effective, kva, preisCents, serviceType, regeln, scope, selectedOption, kvDokument,
    termin: dateOffers.selection, snapshot,
  };
}

/**
 * Schnappschuss der Annahme. Ohne Paket- oder Tagespreise aus der Version
 * genau der Kontext-Schnappschuss wie vor 5b. Mit ihnen zusätzlich die Wahl
 * (Paket, Tag, Betrag) und alle angebotenen Kundenpreise, damit Bestätigung,
 * Mappe und ein späterer Streit dieselben Zahlen sehen. Nur Kundenpreise:
 * Selbstkosten, Marge und Gründe stehen nie in Optionen oder Terminangeboten.
 */
async function annahmeSnapshot(
  ex: DbExecutor,
  deal: string,
  kva: KvaSnapshot,
  dealOffers: DealPackageOffersContext,
  dateOffers: DateOffersContext,
  selectedOption: DealPackageOption | null,
  preisCents: number
): Promise<KvaAnnahmeSnapshot> {
  const tagesPreise = hatTagespreise(dateOffers.options);
  const paketPreise = await paketeAusVersion(ex, deal, kva.calculationVersionId ?? null);
  if (!tagesPreise && !paketPreise) return kva;
  // F2 (M7): nur die Zellen, die das Portal anbietet. Mit Tagen je Tag die Pakete (Preis am
  // Tag wie `preisAmTag`), ohne Pakete der Tagespreis; ohne Tage die Paketoptionen. Paket-
  // preise am Basistag sind mit Tagen nie wählbar und stehen deshalb nicht drin.
  const paketOptionen = dealOffers.options.filter((o) => o.gebunden !== false && o.catalogueSlug);
  const angebotenePreise: AngebotenerPreis[] = [];
  if (tagesPreise) {
    for (const t of dateOffers.options) {
      if (!tagHatPreis(t)) continue;
      if (paketOptionen.length > 0 && t.packagePrices) {
        for (const o of paketOptionen) {
          angebotenePreise.push({ paketSlug: o.catalogueSlug, paketName: o.displayName, datum: t.date, cent: preisAmTag(t, o.catalogueSlug) });
        }
      } else {
        angebotenePreise.push({ paketSlug: null, paketName: null, datum: t.date, cent: t.priceCents ?? null });
      }
    }
  } else {
    for (const o of dealOffers.options) angebotenePreise.push({ paketSlug: o.catalogueSlug, paketName: o.displayName, datum: null, cent: o.priceCents });
  }
  // Paket der Wahl nach derselben Regel wie Preis und CRM (`wahlPaketSlug`).
  const wahlSlug = tagesPreise ? wahlPaketSlug(dealOffers.options, dealOffers.selectedOptionId) : selectedOption?.catalogueSlug ?? null;
  const wahlOption = !tagesPreise
    ? selectedOption
    : wahlSlug
      ? dealOffers.options.find((o) => o.catalogueSlug === wahlSlug && o.gebunden !== false) ?? null
      : null;
  const wahl: AnnahmeWahl = {
    paketSlug: wahlOption?.catalogueSlug ?? null,
    paketName: wahlOption?.displayName ?? null,
    dateOfferId: dateOffers.selection?.dateOfferId ?? null,
    datum: dateOffers.selection?.selectedDate ?? null,
    priceCents: preisCents,
  };
  return { ...kva, wahl, angebotenePreise };
}

/** Trägt der Deal Paketoptionen genau der Version der Quotation (beim Sperren mit Schalter geschrieben)? */
async function paketeAusVersion(ex: DbExecutor, deal: string, versionId: string | null): Promise<boolean> {
  if (!versionId) return false;
  const [row] = await ex
    .select({ id: quotationPackageOptions.id })
    .from(quotationPackageOptions)
    .where(and(eq(quotationPackageOptions.dealRecordId, deal), eq(quotationPackageOptions.calculationVersionId, versionId)))
    .limit(1);
  return !!row;
}

/**
 * Terminangebote ohne Preis tragen im Portal-Kontext keine Preisfelder:
 * ohne Tagespreise bleibt der Kontext genau wie vor 5b (Snapshot-Test).
 */
function ohneLeereTagespreise(d: DateOffersContext): DateOffersContext {
  return {
    ...d,
    options: d.options.map((o) => {
      if (tagHatPreis(o)) return o;
      const { priceCents: _p, packagePrices: _pp, ...rest } = o;
      void _p;
      void _pp;
      return rest;
    }),
  };
}

export async function confirmKvaForToken(
  token: string,
  body: ConfirmKvaPayload,
  ctx: ConfirmKvaContext
): Promise<{ ok: true; nachlauf: (() => Promise<void>) | null } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const [link] = await db.select().from(customerStatusLinks).where(eq(customerStatusLinks.token, token)).limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  // Doppelklick: keine zweite Zeile. Fehlt die Bestätigung, wird sie nachgeholt.
  const vorhanden = await ladeAktiveAnnahme(link.dealRecordId);
  if (vorhanden) return { ok: true, nachlauf: nachholenFuer(vorhanden) };

  const vorab = await annahmePruefen(link, body);
  if (!vorab.ok) return vorab;
  const { effective } = vorab;

  // AGB in dem Stand speichern, den der Kunde abrufen konnte. Nicht abrufbar = keine Annahme.
  // Netz bleibt vor der Transaktion: die Sperre hält nur kurz.
  const agb = effective.branding.agbPdfUrl ? await ladeAgbFuerAnnahme(effective.branding.firmaSlug) : null;
  if (effective.branding.agbPdfUrl && !agb) return { ok: false, reason: "agb_unavailable" };

  // Unter derselben Sperre wie das Sperren einer Kalkulationsversion: Preis,
  // PDF und Insert kommen aus einem Stand. Sperren zuerst → neuer Preis →
  // price_changed; Annahme zuerst → das Sperren endet mit KVA_ACCEPTED.
  type Ausgang =
    | { art: "doppelt"; row: KvaConfirmationZeile }
    | { art: "abgelehnt"; reason: string }
    | { art: "angenommen"; id: string; p: Extract<AnnahmePruefung, { ok: true }> };
  let ausgang: Ausgang;
  try {
    ausgang = await db.transaction(async (tx): Promise<Ausgang> => {
      await angebotSperren(tx, link.dealRecordId);
      const schon = await ladeAktiveAnnahme(link.dealRecordId, tx);
      if (schon) return { art: "doppelt", row: schon };
      const p = await annahmePruefen(link, body, { tx, effective });
      if (!p.ok) return { art: "abgelehnt", reason: p.reason };
      const { kva, regeln, scope, selectedOption, kvDokument, termin, snapshot } = p;
      const signedAt = new Date();
      const [row] = await tx.insert(kvaConfirmations).values({
        workspaceId: link.workspaceId,
        dealRecordId: link.dealRecordId,
        customerLinkId: link.id,
        quotationSnapshot: snapshot,
        confirmedTotalCents: p.preisCents,
        agbVersionAccepted: effective.branding.agbVersion,
        widerrufVerzichtAccepted: false,
        ipAddress: ctx.ipAddress.slice(0, 200),
        userAgent: ctx.userAgent.slice(0, 1000),
        acceptedFullName: body.fullName?.trim().slice(0, 200) || null,
        signedAt,
        serviceType: p.serviceType,
        widerrufModus: regeln.widerrufModus,
        vorzeitigerBeginnVerlangt: regeln.vorzeitigerBeginnErforderlich && body.vorzeitigerBeginnVerlangt,
        haftungshinweisBestaetigt: regeln.haftungshinweisErforderlich && body.haftungshinweisBestaetigt,
        versicherungGewuenscht: regeln.haftungshinweisErforderlich && body.versicherungGewuenscht,
        selectedOptionId: selectedOption?.id ?? null,
        selectedOptionName: selectedOption?.displayName ?? null,
        // Plan 5b: gewählter Termin (aus derselben Lesung unter der Sperre).
        selectedDateOfferId: termin?.dateOfferId ?? null,
        selectedDate: termin?.selectedDate ?? null,
        moveDate: scope.moveDate,
        fromAddress: scope.fromAddress,
        toAddress: scope.toAddress,
        quotationDocumentId: kvDokument?.id ?? null,
        quotationDocumentSha256: kvDokument?.sha256 ?? null,
        calculationVersionId: kva.calculationVersionId ?? null,
        agbTextSha256: agb?.sha256 ?? null,
        agbText: agb?.text ?? null,
      }).returning({ id: kvaConfirmations.id });
      return { art: "angenommen", id: row.id, p };
    });
  } catch (err) {
    // 23505 bricht die Transaktion ab, deshalb erst hier. Unter der Sperre
    // selten (ein zweiter Klick sieht die Annahme), aber möglich.
    if (istEindeutigkeitsFehler(err)) {
      // Paralleler Klick hat gewonnen; dessen Versand ist beansprucht, sonst holen wir nach.
      const gewinner = await ladeAktiveAnnahme(link.dealRecordId);
      return { ok: true, nachlauf: gewinner ? nachholenFuer(gewinner) : null };
    }
    throw err;
  }
  if (ausgang.art === "doppelt") return { ok: true, nachlauf: nachholenFuer(ausgang.row) };
  if (ausgang.art === "abgelehnt") return { ok: false, reason: ausgang.reason };

  const { id: confirmationId, p } = ausgang;
  await emitEvent({
    workspaceId: link.workspaceId,
    recordId: link.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.kva_confirmed",
    payload: {
      confirmationId,
      confirmedTotalCents: p.preisCents,
      agbVersion: effective.branding.agbVersion,
      agbTextSha256: agb?.sha256 ?? null,
      quotationDocumentId: p.kvDokument?.id ?? null,
      calculationVersionId: p.kva.calculationVersionId ?? null,
      widerrufModus: p.regeln.widerrufModus,
      versicherungGewuenscht: p.regeln.haftungshinweisErforderlich && body.versicherungGewuenscht,
      acceptedFullName: body.fullName ?? null,
      ipAddress: ctx.ipAddress.slice(0, 200),
    },
  });

  // Annahme gespeichert: „AB fehlt“ zählt ab jetzt. Nie die Annahme brechen.
  try {
    await aktualisiereWartet(link.workspaceId, link.dealRecordId);
  } catch (err) {
    console.error("[wartet] nach KV-Annahme fehlgeschlagen:", err);
  }

  return { ok: true, nachlauf: () => annahmeNachlauf(confirmationId, { mitTeamAlarm: true }) };
}

/** Postgres 23505, auch in `cause` verpackt (Drizzle). */
function istEindeutigkeitsFehler(err: unknown): boolean {
  const gesehen = new Set<unknown>();
  let e: unknown = err;
  while (e && typeof e === "object" && !gesehen.has(e)) {
    gesehen.add(e);
    if ((e as { code?: unknown }).code === "23505") return true;
    if (e instanceof Error && /unique|duplicate/i.test(e.message)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return typeof err === "string" && /unique|duplicate/i.test(err);
}

/**
 * "Ich habe bezahlt" — customer-side soft acknowledgement. Does NOT write a
 * payments row (operator does that after bank reconciliation). Emits an
 * activity event so the operator sees it on the deal timeline + can pick up
 * the work.
 */
export async function recordMarkedPaid(
  token: string,
  body: { method: string; amountCents: number; variant: "deposit" | "final" },
  ctx: { ipAddress: string; userAgent: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  const portal = await loadContextByToken(token);
  if (!portal || portal.meta.featureDisabled || portal.features?.payments !== true) return { ok: false, reason: "feature_disabled" };
  if (!portal.payment || portal.payment.amountCents <= 0 || body.amountCents !== portal.payment.amountCents || body.method !== portal.payment.method || body.variant !== (portal.stage === 1 ? "deposit" : "final")) {
    return { ok: false, reason: "payment_changed" };
  }

  await emitEvent({
    workspaceId: link.workspaceId,
    recordId: link.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.marked_paid",
    payload: {
      method: body.method,
      amountCents: body.amountCents,
      variant: body.variant,
      ipAddress: ctx.ipAddress.slice(0, 200),
      userAgent: ctx.userAgent.slice(0, 200),
    },
  });

  // Plan 9 (G7): einmal je Meldung ein Alarm an beide Inhaber; Fehler brechen nie.
  try {
    const { nachMeldung } = await import("./zahlungsmeldungen");
    await nachMeldung(link.workspaceId, link.dealRecordId);
  } catch (err) {
    console.error("[marked-paid] Alarm fehlgeschlagen:", err);
  }

  return { ok: true };
}

/**
 * Portal self-service request (Terminänderung, Rückfrage, Schadensmeldung).
 * Writes a structured activity event so the deal timeline shows it, then
 * creates a CRM task for the workspace admin. Task creation is best-effort:
 * if no admin can be resolved the event still stands and the call succeeds.
 */
export type CustomerRequestKind = "reschedule" | "question" | "damage";

const CUSTOMER_REQUEST_EVENT_TYPES = {
  reschedule: "customer.reschedule_requested",
  question: "customer.question",
  damage: "customer.damage_reported",
} as const;

const CUSTOMER_REQUEST_TASK_LABELS: Record<CustomerRequestKind, string> = {
  reschedule: "Kundenanfrage Terminänderung",
  question: "Kundenfrage",
  damage: "Schadensmeldung",
};

/** Hard cap on self-service requests per deal. Keeps the task board sane. */
const CUSTOMER_REQUEST_MAX_PER_DEAL = 20;

/** Operative area for a self-service portal request (spec §15 R3). */
export function customerRequestArea(kind: CustomerRequestKind): "schaden" | "auftrag" | "kunde" {
  if (kind === "damage") return "schaden";
  if (kind === "reschedule") return "auftrag";
  return "kunde";
}

export async function recordCustomerRequest(
  token: string,
  input: { kind: CustomerRequestKind; message: string; preferredDates?: string[] },
  meta: { ipAddress: string; userAgent: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "not_found" };

  const eventType = CUSTOMER_REQUEST_EVENT_TYPES[input.kind];
  if (!eventType) return { ok: false, reason: "invalid_input" };

  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (message.length < 1 || message.length > 2000) {
    return { ok: false, reason: "invalid_input" };
  }

  let preferredDates: string[] | null = null;
  if (input.preferredDates !== undefined) {
    if (
      input.kind !== "reschedule" ||
      !Array.isArray(input.preferredDates) ||
      input.preferredDates.length > 3 ||
      !input.preferredDates.every(
        (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)
      )
    ) {
      return { ok: false, reason: "invalid_input" };
    }
    preferredDates = input.preferredDates;
  }

  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  // Abuse cap: count all prior self-service requests on this deal.
  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(activityEvents)
    .where(
      and(
        eq(activityEvents.workspaceId, link.workspaceId),
        eq(activityEvents.recordId, link.dealRecordId),
        inArray(
          activityEvents.eventType,
          Object.values(CUSTOMER_REQUEST_EVENT_TYPES)
        )
      )
    );
  if (Number(countRow?.count ?? 0) >= CUSTOMER_REQUEST_MAX_PER_DEAL) {
    return { ok: false, reason: "rate_limited" };
  }

  await emitEvent({
    workspaceId: link.workspaceId,
    recordId: link.dealRecordId,
    objectSlug: "deals",
    eventType,
    payload: {
      message,
      preferredDates: preferredDates ?? null,
      ipAddress: meta.ipAddress.slice(0, 200),
      userAgent: meta.userAgent.slice(0, 200),
    },
  });

  // Best-effort task so the request lands on the Aufgaben board. The event
  // above is the source of truth; a task failure must not fail the request.
  try {
    const [admin] = await db
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, link.workspaceId),
          eq(workspaceMembers.role, "admin")
        )
      )
      .orderBy(workspaceMembers.createdAt)
      .limit(1);
    if (!admin) throw new Error("no admin member in workspace");

    const [dealNumberRow] = await db
      .select({ dealNumber: dealNumbers.dealNumber })
      .from(dealNumbers)
      .where(eq(dealNumbers.dealRecordId, link.dealRecordId))
      .limit(1);

    const label = CUSTOMER_REQUEST_TASK_LABELS[input.kind];
    const content = dealNumberRow?.dealNumber
      ? `${label}: ${dealNumberRow.dealNumber}`
      : label;
    const description =
      preferredDates && preferredDates.length > 0
        ? `${message}\nWunschtermine: ${preferredDates.join(", ")}`
        : message;

    await createTask(content, admin.userId, link.workspaceId, {
      recordIds: [link.dealRecordId],
      description,
      priority: input.kind === "damage" ? "hoch" : undefined,
      kind: "operativ",
      area: customerRequestArea(input.kind),
    });
  } catch (err) {
    console.error("[customer-portal] request task creation failed:", err);
  }

  return { ok: true };
}

/**
 * Stage-4 crew rating. Upserts on (dealRecordId, employeeId) so a customer
 * can revise a star count if they tap again. Server validates 1-5.
 */
export async function recordCrewRatings(
  token: string,
  ratings: Array<{ employeeId: string; stars: number; comment: string | null }>,
  ctx: { ipAddress: string }
): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  // Only persist ratings whose employee is actually assigned to this deal.
  const assigned = await db
    .select({ employeeId: dealEmployees.employeeId })
    .from(dealEmployees)
    .where(eq(dealEmployees.dealRecordId, link.dealRecordId));
  const valid = new Set(assigned.map((a) => a.employeeId));

  let written = 0;
  for (const r of ratings) {
    if (!valid.has(r.employeeId)) continue;
    if (!Number.isInteger(r.stars) || r.stars < 1 || r.stars > 5) continue;
    // Upsert via two-step (no Drizzle helper for ON CONFLICT on a compound
    // unique index here — write fresh, delete prior first).
    await db
      .delete(customerEmployeeRatings)
      .where(
        and(
          eq(customerEmployeeRatings.dealRecordId, link.dealRecordId),
          eq(customerEmployeeRatings.employeeId, r.employeeId)
        )
      );
    await db.insert(customerEmployeeRatings).values({
      workspaceId: link.workspaceId,
      dealRecordId: link.dealRecordId,
      employeeId: r.employeeId,
      stars: r.stars,
      comment: r.comment ?? null,
      ipAddress: ctx.ipAddress.slice(0, 200),
    });
    written++;
  }

  if (written > 0) {
    await emitEvent({
      workspaceId: link.workspaceId,
      recordId: link.dealRecordId,
      objectSlug: "deals",
      eventType: "customer.rated_crew",
      payload: {
        ratings: ratings
          .filter((r) => valid.has(r.employeeId) && r.stars >= 1 && r.stars <= 5)
          .map((r) => ({ employeeId: r.employeeId, stars: r.stars })),
      },
    });
  }

  return { ok: true, count: written };
}

// ─── Document streaming (token-scoped guard) ───────────────────────────────────

/**
 * Resolves a document id under the token's deal scope. Returns null if the
 * document doesn't belong to the deal of this token, so the public route can
 * safely 404 without leaking existence.
 */
export async function getScopedDocument(
  token: string,
  documentId: string
): Promise<{ mimeType: string; fileName: string; fileContent: string } | null> {
  if (!validateTokenShape(token)) return null;

  const [link] = await db
    .select({
      dealRecordId: customerStatusLinks.dealRecordId,
      revokedAt: customerStatusLinks.revokedAt,
      expiresAt: customerStatusLinks.expiresAt,
    })
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link || !isLinkUsable(link)) return null;

  const [doc] = await db
    .select({
      documentType: dealDocuments.documentType,
      mimeType: dealDocuments.mimeType,
      fileName: dealDocuments.fileName,
      fileContent: dealDocuments.fileContent,
    })
    .from(dealDocuments)
    .where(
      and(
        eq(dealDocuments.id, documentId),
        eq(dealDocuments.dealRecordId, link.dealRecordId)
      )
    )
    .limit(1);

  // Interne Dokumente (Auftragsanweisung, Zahlungsbestätigung) nie über den Kundenlink.
  if (!doc || !oeffentlichAbrufbar(doc.documentType)) return null;
  // Stornierte Rechnung (Plan 9) nicht mehr über den Kundenlink.
  if (doc.documentType === "invoice" && (await stornierteRechnungsDokumente(link.dealRecordId)).has(documentId)) {
    return null;
  }
  return { mimeType: doc.mimeType, fileName: doc.fileName, fileContent: doc.fileContent };
}

export async function getScopedAttachment(
  token: string,
  attachmentId: string
): Promise<{ mimeType: string; fileName: string; fileContent: string } | null> {
  if (!validateTokenShape(token)) return null;

  const [link] = await db
    .select({
      dealRecordId: customerStatusLinks.dealRecordId,
      revokedAt: customerStatusLinks.revokedAt,
      expiresAt: customerStatusLinks.expiresAt,
    })
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link || !isLinkUsable(link)) return null;

  const [att] = await db
    .select({
      mimeType: inboxMessageAttachments.mimeType,
      fileName: inboxMessageAttachments.fileName,
      fileContent: inboxMessageAttachments.fileContent,
      externalMessageId: inboxMessages.externalMessageId,
    })
    .from(inboxMessageAttachments)
    .innerJoin(inboxMessages, eq(inboxMessages.id, inboxMessageAttachments.messageId))
    .where(
      and(
        eq(inboxMessageAttachments.id, attachmentId),
        eq(inboxMessageAttachments.dealRecordId, link.dealRecordId)
      )
    )
    .limit(1);
  // Agent uploads are internal. The public URL must not serve them even if
  // the attachment id is known.
  if (!att || isInternalPhotoCarrier(att.externalMessageId)) return null;

  return { mimeType: att.mimeType, fileName: att.fileName, fileContent: att.fileContent };
}

// ─── Helpers (kept internal — never imported outside this file) ────────────────

interface DealAttrIndex {
  bySlug: Map<string, { id: string; type: string }>;
  byId: Map<string, { id: string; type: string; slug: string }>;
}

async function loadDealAttributeMap(workspaceId: string, ex: DbExecutor = db): Promise<DealAttrIndex> {
  const [dealObj] = await ex
    .select({ id: objects.id })
    .from(objects)
    .where(and(eq(objects.workspaceId, workspaceId), eq(objects.slug, "deals")))
    .limit(1);
  if (!dealObj) return { bySlug: new Map(), byId: new Map() };

  const attrs = await ex
    .select({ id: attributes.id, slug: attributes.slug, type: attributes.type })
    .from(attributes)
    .where(eq(attributes.objectId, dealObj.id));

  const bySlug = new Map<string, { id: string; type: string }>();
  const byId = new Map<string, { id: string; type: string; slug: string }>();
  for (const a of attrs) {
    bySlug.set(a.slug, { id: a.id, type: a.type });
    byId.set(a.id, { id: a.id, type: a.type, slug: a.slug });
  }
  return { bySlug, byId };
}

type ValueRow = typeof recordValues.$inferSelect;

async function loadValuesForRecord(recordId: string, ex: DbExecutor = db): Promise<Map<string, ValueRow>> {
  const rows = await ex
    .select()
    .from(recordValues)
    .where(eq(recordValues.recordId, recordId));
  const map = new Map<string, ValueRow>();
  for (const r of rows) map.set(r.attributeId, r);
  return map;
}

function dokumentVomDeal(dealAttrs: DealAttrIndex, values: Map<string, ValueRow>) {
  const attr = dealAttrs.bySlug.get("dokument_empfaenger");
  if (!attr) return parseDokumentEmpfaenger(null);
  return parseDokumentEmpfaenger(values.get(attr.id)?.jsonValue ?? null);
}

function projectMoveScope(
  dealAttrs: DealAttrIndex,
  values: Map<string, ValueRow>
): MoveScope {
  const get = (slug: string) => values.get(dealAttrs.bySlug.get(slug)?.id ?? "");
  return {
    moveDate: get("move_date")?.dateValue ?? null,
    timeStart: null,
    timeEnd: null,
    fromAddress: extractLocation(get("move_from_address")?.jsonValue),
    toAddress: extractLocation(get("move_to_address")?.jsonValue),
    floorsFrom: numOrNull(get("floors_from")?.numberValue),
    floorsTo: numOrNull(get("floors_to")?.numberValue),
    accessFrom: null,
    accessTo: null,
    volumeCbm: null,
    workerCount: null,
    transporterName: null,
    specialRequests: null,
    inventoryNotes: textOrNull(get("inventory_notes")?.textValue),
  };
}

/** Termin und Adressen, wie sie jetzt am Deal stehen, im Format der Annahme. */
export async function ladeUmzugsrahmen(workspaceId: string, dealRecordId: string): Promise<Umzugsrahmen> {
  const scope = projectMoveScope(await loadDealAttributeMap(workspaceId), await loadValuesForRecord(dealRecordId));
  return { moveDate: scope.moveDate, fromAddress: scope.fromAddress, toAddress: scope.toAddress };
}

function extractLocation(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const parts = [o.line1, o.postcode, o.city].filter(Boolean) as string[];
  return parts.length ? parts.join(", ") : textOrNull(o.line1);
}

function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function textOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length ? v : null;
}

async function refValue(
  values: Map<string, ValueRow>,
  attrId: string | undefined
): Promise<string | null> {
  if (!attrId) return null;
  const v = values.get(attrId);
  return v?.referencedRecordId ?? null;
}

async function loadRecordNameText(recordId: string): Promise<string | null> {
  // Look up record's object → its `name` attribute → the value on this record.
  const [r] = await db.select({ objectId: records.objectId }).from(records).where(eq(records.id, recordId)).limit(1);
  if (!r) return null;
  const [nameAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .where(and(eq(attributes.objectId, r.objectId), eq(attributes.slug, "name")))
    .limit(1);
  if (!nameAttr) return null;
  const [val] = await db
    .select({ textValue: recordValues.textValue, jsonValue: recordValues.jsonValue })
    .from(recordValues)
    .where(and(eq(recordValues.recordId, recordId), eq(recordValues.attributeId, nameAttr.id)))
    .limit(1);
  // Personen speichern den Namen als personal_name-JSON, nicht als Text.
  return val ? nameAusWert(val.textValue, val.jsonValue) : null;
}

async function loadCustomerDisplayName(
  values: Map<string, ValueRow>,
  dealAttrs: DealAttrIndex
): Promise<string | null> {
  const attr = dealAttrs.bySlug.get("associated_people");
  if (!attr) return null;
  const v = values.get(attr.id);
  if (!v?.referencedRecordId) return null;
  // For multi-select record references the schema stores one row per linked
  // record; we grab the first. Good enough for a customer headline.
  return loadRecordNameText(v.referencedRecordId);
}

interface CustomerEmailInfo {
  status: CustomerEmailStatus;
  /** Masked rendering of the address ("d…@gmail.com") when status is 'present'. */
  masked: string | null;
  /** Internal: the actual people record id (used by the write path). */
  peopleRecordId: string | null;
}

async function loadCustomerEmailInfo(
  values: Map<string, ValueRow>,
  dealAttrs: DealAttrIndex
): Promise<CustomerEmailInfo> {
  const attr = dealAttrs.bySlug.get("associated_people");
  if (!attr) return { status: "missing", masked: null, peopleRecordId: null };
  const v = values.get(attr.id);
  const peopleRecordId = v?.referencedRecordId ?? null;
  if (!peopleRecordId) {
    return { status: "missing", masked: null, peopleRecordId: null };
  }

  const email = await loadFirstEmailOnPeople(peopleRecordId);
  if (!email) return { status: "missing", masked: null, peopleRecordId };
  if (isKleinanzeigenRelayAddress(email)) {
    return { status: "kleinanzeigen_relay", masked: null, peopleRecordId };
  }
  return { status: "present", masked: maskEmail(email), peopleRecordId };
}

async function loadFirstEmailOnPeople(peopleRecordId: string): Promise<string | null> {
  // Resolve the people object id, find the email_addresses attribute, read the
  // first row. For multi-value attributes Drizzle stores one row per value;
  // sorting by sortOrder mirrors the operator's intended ordering.
  const [rec] = await db
    .select({ objectId: records.objectId })
    .from(records)
    .where(eq(records.id, peopleRecordId))
    .limit(1);
  if (!rec) return null;
  const [emailAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .where(
      and(eq(attributes.objectId, rec.objectId), eq(attributes.slug, "email_addresses"))
    )
    .limit(1);
  if (!emailAttr) return null;
  const rows = await db
    .select({ textValue: recordValues.textValue, sortOrder: recordValues.sortOrder })
    .from(recordValues)
    .where(
      and(
        eq(recordValues.recordId, peopleRecordId),
        eq(recordValues.attributeId, emailAttr.id)
      )
    )
    .orderBy(recordValues.sortOrder);
  for (const r of rows) {
    if (r.textValue && r.textValue.includes("@")) return r.textValue;
  }
  return null;
}

function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return email;
  const local = email.slice(0, at);
  const domain = email.slice(at);
  if (local.length <= 2) return `${local[0]}…${domain}`;
  return `${local[0]}${local[1]}…${local[local.length - 1]}${domain}`;
}

/**
 * Public-facing email save. Used by the inline banner on Stage 1 when the
 * lead's email is missing or a Kleinanzeigen relay. Validates the address
 * server-side, writes it as the primary email on the people record, and
 * returns the new status the UI should render.
 *
 * Idempotent: if the new email already exists in the email_addresses values
 * we don't duplicate it; we just promote it to sortOrder 0 so future loads
 * pick it up as primary.
 */
export async function recordCustomerEmail(
  token: string,
  rawEmail: string
): Promise<{ ok: true; status: CustomerEmailStatus; masked: string | null } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const email = rawEmail.trim().toLowerCase();
  // Conservative validator. Same shape Better Auth uses upstream.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, reason: "invalid_email" };
  }
  if (isKleinanzeigenRelayAddress(email)) {
    return { ok: false, reason: "relay_not_allowed" };
  }

  const [link] = await db
    .select({
      workspaceId: customerStatusLinks.workspaceId,
      dealRecordId: customerStatusLinks.dealRecordId,
      revokedAt: customerStatusLinks.revokedAt,
      expiresAt: customerStatusLinks.expiresAt,
    })
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  // Find the people record.
  const dealAttrs = await loadDealAttributeMap(link.workspaceId);
  const dealValues = await loadValuesForRecord(link.dealRecordId);
  const assocAttr = dealAttrs.bySlug.get("associated_people");
  const peopleRecordId = assocAttr ? dealValues.get(assocAttr.id)?.referencedRecordId ?? null : null;
  if (!peopleRecordId) {
    return { ok: false, reason: "no_people_record" };
  }

  // Resolve the email_addresses attribute on the people object.
  const [rec] = await db
    .select({ objectId: records.objectId })
    .from(records)
    .where(eq(records.id, peopleRecordId))
    .limit(1);
  if (!rec) return { ok: false, reason: "no_people_record" };
  const [emailAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .where(and(eq(attributes.objectId, rec.objectId), eq(attributes.slug, "email_addresses")))
    .limit(1);
  if (!emailAttr) return { ok: false, reason: "no_email_attribute" };

  // Promote the new email to sortOrder 0 and shift existing values down.
  // We don't delete the old Kleinanzeigen relay row — it's evidence of the
  // lead source and the operator may want to see it.
  const existing = await db
    .select({ id: recordValues.id, textValue: recordValues.textValue })
    .from(recordValues)
    .where(
      and(
        eq(recordValues.recordId, peopleRecordId),
        eq(recordValues.attributeId, emailAttr.id)
      )
    )
    .orderBy(recordValues.sortOrder);

  // Bump everyone else down by one.
  for (let i = 0; i < existing.length; i++) {
    if (existing[i].textValue?.toLowerCase() === email) {
      // Already in the list — just bring it to the top.
      await db
        .update(recordValues)
        .set({ sortOrder: 0 })
        .where(eq(recordValues.id, existing[i].id));
      // Push the rest down.
      let next = 1;
      for (const other of existing) {
        if (other.id === existing[i].id) continue;
        await db.update(recordValues).set({ sortOrder: next++ }).where(eq(recordValues.id, other.id));
      }
      return { ok: true, status: "present", masked: maskEmail(email) };
    }
  }

  // New email — insert at sortOrder 0, push existing rows down.
  let next = 1;
  for (const other of existing) {
    await db.update(recordValues).set({ sortOrder: next++ }).where(eq(recordValues.id, other.id));
  }
  await db.insert(recordValues).values({
    recordId: peopleRecordId,
    attributeId: emailAttr.id,
    textValue: email,
    sortOrder: 0,
  });

  return { ok: true, status: "present", masked: maskEmail(email) };
}

/**
 * Angebot für Portal und Annahme. `dateOffers`: Terminangebote samt Wahl aus
 * derselben Lesung; mit Tagespreisen aus der Version folgt `totalCents` dem
 * gewählten Tag (Plan 5b). Ohne Tagespreise und ohne Stunden-KV aus der
 * Version genau wie vor 5b.
 */
async function loadKvaSnapshot(
  dealRecordId: string,
  ex: DbExecutor = db,
  dateOffers: DateOffersContext | null = null
): Promise<KvaSnapshot | null> {
  const [q] = await ex
    .select()
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);
  if (!q) return null;

  const lineItemRows = await ex
    .select()
    .from(quotationLineItems)
    .where(eq(quotationLineItems.quotationId, q.id))
    .orderBy(quotationLineItems.sortOrder);

  const lineItems: KvaLineItem[] = lineItemRows.map((li) => {
    const unit = Number(li.unitRate);
    const total = roundCents(unit * li.quantity);
    return {
      type: li.type,
      description: li.description ?? "",
      quantity: li.quantity,
      unitRate: unit,
      lineTotal: total,
    };
  });

  const optionRows = await ex
    .select({
      id: quotationPackageOptions.id,
      priceCents: quotationPackageOptions.priceCents,
      isRecommended: quotationPackageOptions.isRecommended,
      catalogueSlug: quotationPackageOptions.catalogueSlug,
      calculationVersionId: quotationPackageOptions.calculationVersionId,
    })
    .from(quotationPackageOptions)
    .where(eq(quotationPackageOptions.dealRecordId, dealRecordId))
    .orderBy(quotationPackageOptions.sortOrder);
  const boundOption = pickDefaultDealOption(optionRows, q.selectedPackageOptionId);

  let totalCents = 0;
  if (boundOption && !q.isVariable) {
    totalCents = boundOption.priceCents;
  } else if (q.isVariable && lineItems.length > 0) {
    totalCents = lineItems.reduce((s, li) => s + toCents(li.lineTotal), 0);
  } else if (q.fixedPrice) {
    totalCents = toCents(Number(q.fixedPrice));
  }

  // Plan 5b: Stunden-KV aus der Version nur, solange die Quotation an ihr
  // hängt (von Hand geänderte Sätze lösen den Bezug, dann gilt „alt“).
  const stunden = q.isVariable && q.calculationVersionId
    ? stundenAngebotAus(q.documentDetails?.stunden)
    : null;
  totalCents = gesamtpreisMitWahl({
    isVariable: q.isVariable,
    bisherCents: totalCents,
    stunden,
    // Preis am Tag nur über Optionen der Version der Quotation (wie `wahlPaket` im CRM, M2).
    dealOptions: optionRows.map((o) => ({ ...o, gebunden: q.calculationVersionId !== null && o.calculationVersionId === q.calculationVersionId })),
    boundOptionId: boundOption?.id ?? null,
    dateOffers,
  });

  return {
    isVariable: q.isVariable,
    fixedPriceCents: q.fixedPrice ? toCents(Number(q.fixedPrice)) : null,
    lineItems,
    // Interne Notiz des Angebots nie an den Kundenbrowser (Fix-Welle, Fund vor Plan 9).
    notes: null,
    totalCents,
    depositRequiredCents: q.depositRequiredCents ?? null,
    summary: q.summary ?? null,
    showStandardInclusions: q.showStandardInclusions ?? true,
    validUntil: q.validUntil ?? null,
    calculationAssumptions: kundenAnnahmen(q.calculationAssumptions),
    calculationVersionId: q.calculationVersionId ?? null,
    // Nur beim Stunden-KV; der Festpreis bleibt Feld für Feld wie vor 5b.
    ...(q.isVariable ? (stunden ? { stunden, stundenModell: "version" as const } : { stundenModell: "alt" as const }) : {}),
  };
}

async function loadPaymentMethodPreference(
  dealRecordId: string
): Promise<PaymentMethodPreference> {
  const [q] = await db
    .select({ method: quotations.paymentMethodPreference })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);
  const m = q?.method;
  if (m === "bank_transfer" || m === "paypal" || m === "cash" || m === "card") return m;
  return "bank_transfer";
}

async function loadCrew(dealRecordId: string): Promise<CrewMember[]> {
  const rows = await db
    .select({
      employeeId: dealEmployees.employeeId,
      role: dealEmployees.role,
      name: employees.name,
      photoBase64: employees.photoBase64,
    })
    .from(dealEmployees)
    .innerJoin(employees, eq(employees.id, dealEmployees.employeeId))
    .where(eq(dealEmployees.dealRecordId, dealRecordId));

  return rows.map((r) => ({
    employeeId: r.employeeId,
    name: r.name,
    role: r.role,
    photoBase64DataUrl:
      r.photoBase64 && r.photoBase64.startsWith("data:")
        ? r.photoBase64
        : r.photoBase64
          ? `data:image/jpeg;base64,${r.photoBase64}`
          : null,
  }));
}

async function loadLeistung(
  dealRecordId: string,
  ex: DbExecutor = db
): Promise<{ serviceType: ServiceArt; leistung: PortalLeistung; restzahlung: Restzahlung | null }> {
  const [q] = await ex
    .select({ serviceType: quotations.serviceType, documentDetails: quotations.documentDetails })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .orderBy(desc(quotations.updatedAt))
    .limit(1);
  const serviceType: ServiceArt =
    q?.serviceType === "kitchen_installation" || q?.serviceType === "clearance" ? q.serviceType : "move";
  return {
    serviceType,
    leistung: portalLeistung(serviceType, q?.documentDetails?.mitEntruempelung),
    restzahlung: restzahlungLesen(q?.documentDetails?.restzahlung),
  };
}

/**
 * Customer-side soft signals for the context. "Ich habe bezahlt" taps live as
 * `customer.marked_paid` activity events (newest per payload.variant wins);
 * the crew-rating timestamp is the latest ratings row for the deal.
 */
async function loadCustomerSignals(
  workspaceId: string,
  dealRecordId: string
): Promise<CustomerSignals> {
  const paidRows = await db
    .select({
      payload: activityEvents.payload,
      createdAt: activityEvents.createdAt,
    })
    .from(activityEvents)
    .where(
      and(
        eq(activityEvents.workspaceId, workspaceId),
        eq(activityEvents.recordId, dealRecordId),
        eq(activityEvents.eventType, "customer.marked_paid")
      )
    )
    .orderBy(desc(activityEvents.createdAt));

  let markedPaidDepositAt: string | null = null;
  let markedPaidFinalAt: string | null = null;
  for (const r of paidRows) {
    const variant = (r.payload as Record<string, unknown> | null)?.variant;
    if (variant === "deposit" && !markedPaidDepositAt) {
      markedPaidDepositAt = r.createdAt.toISOString();
    } else if (variant === "final" && !markedPaidFinalAt) {
      markedPaidFinalAt = r.createdAt.toISOString();
    }
    if (markedPaidDepositAt && markedPaidFinalAt) break;
  }

  const [latestRating] = await db
    .select({ createdAt: customerEmployeeRatings.createdAt })
    .from(customerEmployeeRatings)
    .where(eq(customerEmployeeRatings.dealRecordId, dealRecordId))
    .orderBy(desc(customerEmployeeRatings.createdAt))
    .limit(1);

  return {
    markedPaidDepositAt,
    markedPaidFinalAt,
    crewRatedAt: latestRating?.createdAt.toISOString() ?? null,
  };
}

async function loadAttachments(
  workspaceId: string,
  dealRecordId: string,
  moveDateYmd: string | null
): Promise<AttachmentRef[]> {
  // For Stage 3: per the answered question, default visibility is
  //   - outbound: shown when sent on or after the move day
  //   - inbound:  never (customer's own pre-quote photos stay private)
  const rows = await db
    .select({
      id: inboxMessageAttachments.id,
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileSize: inboxMessageAttachments.fileSize,
      createdAt: inboxMessageAttachments.createdAt,
      messageId: inboxMessageAttachments.messageId,
    })
    .from(inboxMessageAttachments)
    .where(
      and(
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        eq(inboxMessageAttachments.dealRecordId, dealRecordId)
      )
    );
  if (rows.length === 0) return [];

  const messageIds = rows.map((r) => r.messageId);
  const messageRows = await db
    .select({
      id: inboxMessages.id,
      direction: inboxMessages.direction,
      body: inboxMessages.body,
      sentAt: inboxMessages.sentAt,
      createdAt: inboxMessages.createdAt,
      externalMessageId: inboxMessages.externalMessageId,
    })
    .from(inboxMessages)
    .where(inArray(inboxMessages.id, messageIds));

  const byMsg = new Map(messageRows.map((m) => [m.id, m]));

  const moveStart = moveDateYmd ? new Date(`${moveDateYmd}T00:00:00+02:00`) : null;

  const out: AttachmentRef[] = [];
  for (const r of rows) {
    const m = byMsg.get(r.messageId);
    if (!m) continue;
    if (m.direction !== "outbound") continue;
    // internal-photo:* is an agent upload stored on the deal, not move-day media.
    if (isInternalPhotoCarrier(m.externalMessageId)) continue;
    const ts = m.sentAt ?? m.createdAt ?? r.createdAt;
    if (moveStart && ts && ts < moveStart) continue;
    out.push({
      id: r.id,
      fileName: r.fileName,
      mimeType: r.mimeType,
      fileSize: r.fileSize,
      sentAt: (ts ?? r.createdAt).toISOString(),
      isImage: r.mimeType.startsWith("image/"),
      caption: m.body ?? "",
      direction: "outbound",
    });
  }
  out.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
  return out;
}

/**
 * Photos shown on the status portal under "Ihre Fotos".
 *
 * Includes:
 *   - every inbound image linked to the deal (customer-sent), and
 *   - operator portal uploads (outbound messages tagged portal-upload:*)
 *
 * Agent JSON uploads are internal and must stay out of this list: both
 * historical internal-photo:* inbox rows and deal_internal_photos. This
 * query only reads inbox messages. Do not widen it to every image on the deal.
 *
 * AI-selection events (`deal.portal_photos_curated`) no longer filter this
 * list — selection is only for the KI-Zusammenfassung in the wizard.
 */
async function loadPortalCustomerPhotos(
  workspaceId: string,
  dealRecordId: string
): Promise<AttachmentRef[]> {
  const rows = await db
    .select({
      id: inboxMessageAttachments.id,
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileSize: inboxMessageAttachments.fileSize,
      createdAt: inboxMessageAttachments.createdAt,
      messageId: inboxMessageAttachments.messageId,
      direction: inboxMessages.direction,
      body: inboxMessages.body,
      sentAt: inboxMessages.sentAt,
      messageCreatedAt: inboxMessages.createdAt,
      externalMessageId: inboxMessages.externalMessageId,
    })
    .from(inboxMessageAttachments)
    .innerJoin(inboxMessages, eq(inboxMessages.id, inboxMessageAttachments.messageId))
    .where(
      and(
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        eq(inboxMessageAttachments.dealRecordId, dealRecordId),
        like(inboxMessageAttachments.mimeType, "image/%"),
        or(
          eq(inboxMessages.direction, "inbound"),
          like(inboxMessages.externalMessageId, "portal-upload:%")
        )
      )
    )
    .orderBy(desc(inboxMessageAttachments.createdAt));

  return rows.map((r) => {
    const ts = r.sentAt ?? r.messageCreatedAt ?? r.createdAt;
    const isPortalUpload = (r.externalMessageId ?? "").startsWith("portal-upload:");
    return {
      id: r.id,
      fileName: r.fileName,
      mimeType: r.mimeType,
      fileSize: r.fileSize,
      sentAt: (ts ?? r.createdAt).toISOString(),
      isImage: true,
      caption: isPortalUpload ? "" : (r.body ?? ""),
      direction: r.direction === "outbound" ? ("outbound" as const) : ("inbound" as const),
    };
  });
}

/** Move-flagged inventory items for the customer-facing furniture list. */
async function loadFurnitureList(
  workspaceId: string,
  dealRecordId: string
): Promise<FurnitureListItem[]> {
  const rows = await db
    .select({
      name: dealInventoryItems.name,
      quantity: dealInventoryItems.quantity,
      category: dealInventoryItems.category,
    })
    .from(dealInventoryItems)
    .where(
      and(
        eq(dealInventoryItems.workspaceId, workspaceId),
        eq(dealInventoryItems.dealRecordId, dealRecordId),
        eq(dealInventoryItems.moveFlag, true)
      )
    )
    .orderBy(asc(dealInventoryItems.sortOrder), asc(dealInventoryItems.createdAt));

  return rows.map((r) => ({
    name: r.name,
    quantity: r.quantity,
    category: r.category,
  }));
}

function buildPaymentInstructions(args: {
  method: PaymentMethodPreference;
  amountCents: number;
  reference: string;
  branding: FirmaBranding;
}): PaymentInstructions {
  const { method, amountCents, reference, branding } = args;
  if (method === "bank_transfer" && branding.bank.iban) {
    return {
      method: "bank_transfer",
      amountCents,
      reference,
      bank: {
        iban: branding.bank.iban,
        bic: branding.bank.bic ?? "",
        holder: branding.bank.holder ?? branding.displayName,
      },
      paypalUrl: null,
      girocodePayload: buildGirocodePayload({
        beneficiaryName: branding.bank.holder ?? branding.displayName,
        iban: branding.bank.iban,
        bic: branding.bank.bic,
        amountCents,
        remittance: reference,
      }),
    };
  }
  if (method === "paypal" && branding.paypal.handleOrEmail) {
    return {
      method: "paypal",
      amountCents,
      reference,
      bank: null,
      paypalUrl: buildPayPalUrl({
        handleOrEmail: branding.paypal.handleOrEmail,
        amountCents,
        reference,
      }),
      girocodePayload: null,
    };
  }
  if (method === "cash") {
    return { method, amountCents, reference, bank: null, paypalUrl: null, girocodePayload: null };
  }
  if (method === "card") {
    return { method, amountCents, reference, bank: null, paypalUrl: null, girocodePayload: null };
  }
  // Fallback: bank_transfer without IBAN — still rendered, customer sees a note
  return {
    method: "bank_transfer",
    amountCents,
    reference,
    bank: null,
    paypalUrl: null,
    girocodePayload: null,
  };
}

function toCents(eur: number): number {
  return Math.round(eur * 100);
}

function roundCents(eur: number): number {
  return Math.round(eur * 100) / 100;
}

// ─── Offer inclusions ─────────────────────────────────────────────────────────
// What the customer is getting. Baseline = always-included services every
// Kottke / Ceylan move ships with. Conditional items are flipped between
// "included" and "optional" based on the linked auftrag's checkbox + number
// flags. If no auftrag exists yet the customer still sees the baseline.

const BASELINE_INCLUSIONS: { key: string; label: string }[] = [
  { key: "blankets", label: "Decken und Polstermaterial" },
  { key: "tools", label: "Werkzeug (Sackkarre, Gurte, Möbelhund)" },
  { key: "load_unload", label: "An- und Abladen" },
];

interface ConditionalDef {
  /** Slug of the boolean/number attribute on the auftrag record. */
  slug: string;
  /** What it's called on the offer. */
  label: string;
  /** Stable key for analytics. */
  key: string;
  /** Optional formatter for numeric attributes ("Anzahl 30" etc.). */
  detailFromNumber?: (n: number) => string;
}

const CONDITIONALS: ConditionalDef[] = [
  { slug: "dismantling_required", label: "Demontage und Montage", key: "dismantling" },
  { slug: "packing_service", label: "Einpackservice", key: "packing" },
  { slug: "piano_transport", label: "Klaviertransport", key: "piano" },
  { slug: "disposal_required", label: "Sperrmüll und Entsorgung", key: "disposal" },
  { slug: "storage_required", label: "Einlagerung", key: "storage" },
  { slug: "parking_halteverbot_needed", label: "Halteverbotszone einrichten", key: "halteverbot" },
  {
    slug: "boxes_needed",
    label: "Umzugskartons",
    key: "boxes",
    detailFromNumber: (n) => (n > 0 ? `Anzahl ${n}` : ""),
  },
];

async function loadPackagesContext(
  workspaceId: string,
  operatingCompanyRecordId: string | null,
  dealRecordId: string
): Promise<OfferPackagesContext> {
  if (!operatingCompanyRecordId) {
    return { available: [], selectedSlug: null };
  }

  const rows = await db
    .select()
    .from(offerPackages)
    .where(
      and(
        eq(offerPackages.workspaceId, workspaceId),
        eq(offerPackages.operatingCompanyRecordId, operatingCompanyRecordId),
        eq(offerPackages.active, true)
      )
    )
    .orderBy(offerPackages.sortOrder);

  const available: OfferPackage[] = rows.map((r) => ({
    slug: r.slug,
    displayName: r.displayName,
    shortDescription: r.shortDescription,
    targetSegment: r.targetSegment,
    priceFromCents: r.priceFromCents,
    priceFixedFlag: r.priceFixedFlag,
    includedItems: Array.isArray(r.includedItems) ? r.includedItems : [],
    isRecommended: r.isRecommended,
    sortOrder: r.sortOrder,
  }));

  const [q] = await db
    .select({ selectedPackageSlug: quotations.selectedPackageSlug })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);

  return {
    available,
    selectedSlug: q?.selectedPackageSlug ?? null,
  };
}

async function loadInclusions(
  workspaceId: string,
  dealRecordId: string
): Promise<OfferInclusions> {
  // If the operator opted out of the standard move-inclusions block for this
  // quote (e.g. it's a single laundry-machine transport), short-circuit early
  // so the portal does not render baseline items the customer does not care
  // about.
  const [q] = await db
    .select({ showStandardInclusions: quotations.showStandardInclusions })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);
  if (q && q.showStandardInclusions === false) {
    return { included: [], optional: [] };
  }

  // Find the auftrag (if any) attached to this deal.
  const [auftragObj] = await db
    .select({ id: objects.id })
    .from(objects)
    .where(and(eq(objects.workspaceId, workspaceId), eq(objects.slug, "auftraege")))
    .limit(1);

  const included: OfferInclusions["included"] = BASELINE_INCLUSIONS.map((b) => ({
    key: b.key,
    label: b.label,
    detail: null,
  }));
  const optional: OfferInclusions["optional"] = [];

  if (!auftragObj) {
    // No auftrag-object provisioned in this workspace: ship only the baseline,
    // mark every conditional as optional.
    for (const c of CONDITIONALS) {
      optional.push({ key: c.key, label: c.label, detail: null });
    }
    return { included, optional };
  }

  // Resolve auftrag attributes by slug.
  const attrRows = await db
    .select({ id: attributes.id, slug: attributes.slug, type: attributes.type })
    .from(attributes)
    .where(eq(attributes.objectId, auftragObj.id));
  const attrBySlug = new Map(attrRows.map((a) => [a.slug, a]));

  // Find the auftrag record linked to the deal via the `deal` ref attribute.
  const dealRefAttr = attrBySlug.get("deal");
  let auftragRecordId: string | null = null;
  if (dealRefAttr) {
    const [link] = await db
      .select({ recordId: recordValues.recordId })
      .from(recordValues)
      .innerJoin(records, eq(records.id, recordValues.recordId))
      .where(
        and(
          eq(records.objectId, auftragObj.id),
          eq(recordValues.attributeId, dealRefAttr.id),
          eq(recordValues.referencedRecordId, dealRecordId)
        )
      )
      .limit(1);
    auftragRecordId = link?.recordId ?? null;
  }

  // No linked auftrag yet: same fallback as above.
  if (!auftragRecordId) {
    for (const c of CONDITIONALS) {
      optional.push({ key: c.key, label: c.label, detail: null });
    }
    return { included, optional };
  }

  // Bulk-load values for the conditional attributes on the auftrag.
  const wantedAttrIds = CONDITIONALS.map((c) => attrBySlug.get(c.slug)?.id).filter(
    (id): id is string => !!id
  );
  const vals = wantedAttrIds.length
    ? await db
        .select({
          attributeId: recordValues.attributeId,
          booleanValue: recordValues.booleanValue,
          numberValue: recordValues.numberValue,
        })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.recordId, auftragRecordId),
            inArray(recordValues.attributeId, wantedAttrIds)
          )
        )
    : [];
  const valByAttr = new Map(vals.map((v) => [v.attributeId, v]));

  for (const c of CONDITIONALS) {
    const attr = attrBySlug.get(c.slug);
    if (!attr) {
      optional.push({ key: c.key, label: c.label, detail: null });
      continue;
    }
    const v = valByAttr.get(attr.id);
    if (c.detailFromNumber) {
      const n = v?.numberValue != null ? Number(v.numberValue) : 0;
      if (n > 0) {
        included.push({ key: c.key, label: c.label, detail: c.detailFromNumber(n) });
      } else {
        optional.push({ key: c.key, label: c.label, detail: null });
      }
    } else {
      if (v?.booleanValue === true) {
        included.push({ key: c.key, label: c.label, detail: null });
      } else {
        optional.push({ key: c.key, label: c.label, detail: null });
      }
    }
  }

  return { included, optional };
}

// ─── Multi-date offer ─────────────────────────────────────────────────────────

// ─── Per-deal package options ─────────────────────────────────────────────────

async function loadDealPackageOffersContext(
  dealRecordId: string,
  ex: DbExecutor = db
): Promise<DealPackageOffersContext> {
  const rows = await ex
    .select()
    .from(quotationPackageOptions)
    .where(eq(quotationPackageOptions.dealRecordId, dealRecordId))
    .orderBy(quotationPackageOptions.sortOrder);

  const [q] = await ex
    .select({ selectedPackageOptionId: quotations.selectedPackageOptionId, calculationVersionId: quotations.calculationVersionId })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);

  // F2 (M2): Liegen Terminangebote mit Preis aus der Version der Quotation vor, zählen für
  // den Preis am Tag nur Optionen derselben Version. Sonst kein Feld (Kontext wie vor 5b).
  const versionId = q?.calculationVersionId ?? null;
  const [tagAusVersion] = versionId
    ? await ex
        .select({ id: quotationDateOffers.id })
        .from(quotationDateOffers)
        .where(and(eq(quotationDateOffers.dealRecordId, dealRecordId), eq(quotationDateOffers.calculationVersionId, versionId)))
        .limit(1)
    : [];

  const options: DealPackageOption[] = rows.map((r) => ({
    id: r.id,
    catalogueSlug: r.catalogueSlug,
    displayName: r.displayName,
    shortDescription: r.shortDescription,
    priceCents: r.priceCents,
    includedItems: Array.isArray(r.includedItems) ? r.includedItems : [],
    excludedItems: Array.isArray(r.excludedItems) ? r.excludedItems : [],
    addableItems: Array.isArray(r.addableItems) ? r.addableItems : [],
    note: r.note,
    isRecommended: r.isRecommended,
    sortOrder: r.sortOrder,
    ...(tagAusVersion ? { gebunden: r.calculationVersionId === versionId } : {}),
  }));

  return {
    options,
    selectedOptionId: q?.selectedPackageOptionId ?? null,
  };
}

/**
 * Persist a default option + matching price when options exist but the
 * quotation has no valid selection. Self-heals offers that were sent
 * before the default-bind write, so the first portal view is never 0 €.
 *
 * Schreibt unter `angebotSperren` (wie das Sperren einer Version). `tx`: die
 * Transaktion des Aufrufers (Annahme), sonst eine eigene, aber nur, wenn
 * es überhaupt etwas zu schreiben gibt (jeder Portal-Aufruf kommt hier vorbei).
 */
export async function ensureDefaultPackageSelection(dealRecordId: string, tx?: DbExecutor): Promise<void> {
  if (tx) return defaultAuswahlSchreiben(tx, dealRecordId);
  if (!(await defaultAuswahlPlanen(db, dealRecordId))) return;
  await db.transaction((t) => defaultAuswahlSchreiben(t, dealRecordId));
}

async function defaultAuswahlSchreiben(tx: DbExecutor, dealRecordId: string): Promise<void> {
  await angebotSperren(tx, dealRecordId);
  const plan = await defaultAuswahlPlanen(tx, dealRecordId);
  if (!plan) return;
  const { q, chosen, priceEur, ausVersion } = plan;
  if (q && ausVersion) {
    // Entscheidung 8: Preis und Posten der Wahl aus der gesperrten Version, Bezug bleibt.
    await wahlSchreiben(tx, q.id, ausVersion, {
      selectedPackageOptionId: chosen.id,
      selectedPackageSlug: chosen.catalogueSlug,
    });
  } else if (q) {
    await tx
      .update(quotations)
      .set({
        selectedPackageOptionId: chosen.id,
        selectedPackageSlug: chosen.catalogueSlug,
        fixedPrice: priceEur,
        isVariable: false,
        updatedAt: new Date(),
      })
      .where(eq(quotations.id, q.id));
  } else {
    await tx.insert(quotations).values({
      dealRecordId,
      selectedPackageOptionId: chosen.id,
      selectedPackageSlug: chosen.catalogueSlug,
      fixedPrice: priceEur,
      isVariable: false,
      showStandardInclusions: true,
    });
  }
}

/** Was zu schreiben wäre; null = nichts (keine Optionen, schon gebunden, angenommen). */
async function defaultAuswahlPlanen(ex: DbExecutor, dealRecordId: string) {
  // Nach der Annahme ist das Angebot eingefroren; ein GET schreibt nichts mehr.
  if (await ladeAktiveAnnahme(dealRecordId, ex)) return null;
  const rows = await ex
    .select()
    .from(quotationPackageOptions)
    .where(eq(quotationPackageOptions.dealRecordId, dealRecordId))
    .orderBy(quotationPackageOptions.sortOrder);
  if (rows.length === 0) return null;

  const { quotation: q, version } = await ladeWahlKontext(ex, dealRecordId);

  const chosen = pickDefaultDealOption(rows, q?.selectedPackageOptionId ?? null);
  if (!chosen) return null;
  // Only a deal-specific package selection may persist a catalogue slug.
  // A Festangebot has no such rows and must stay without one on accept.
  const offerView = resolvePortalOfferView({
    hasOffer: !!q,
    fixedPriceCents: q && !q.isVariable && q.fixedPrice != null ? toCents(Number(q.fixedPrice)) : null,
    isVariable: q?.isVariable ?? false,
    dealOptionCount: rows.length,
  });
  if (!acceptanceMayWritePackageSlug(offerView)) return null;

  // Option aus der gesperrten Version: Preis der Wahl (Paket am gewählten, sonst Standardtag).
  let ausVersion: ReturnType<typeof wahlPreis> = null;
  if (q && version && chosen.calculationVersionId === version.id && chosen.catalogueSlug) {
    ausVersion = wahlPreis(version, {
      paketSlug: chosen.catalogueSlug,
      datum: await wahlDatum(ex, dealRecordId, version),
    });
    // Ohne Preis für diese Wahl keinen Preis von Hand darüberschreiben.
    if (!ausVersion) return null;
  }

  const priceEur = ausVersion ? euroText(ausVersion.priceCents) : (chosen.priceCents / 100).toFixed(2);
  const alreadyBound =
    q?.selectedPackageOptionId === chosen.id &&
    q?.isVariable === false &&
    q?.fixedPrice === priceEur;
  if (alreadyBound) return null;
  return { q: q ?? null, chosen, priceEur, ausVersion };
}

/**
 * Operator-side write. Replaces the deal's full set of options. Any
 * customer selection that no longer points at a surviving option is
 * cleared (FK ON DELETE SET NULL handles it automatically because we
 * delete the old rows first).
 */
export interface DealPackageOptionInput {
  catalogueSlug: string | null;
  displayName: string;
  shortDescription: string | null;
  priceCents: number;
  includedItems: string[];
  excludedItems?: string[];
  addableItems?: string[];
  note: string | null;
  isRecommended: boolean;
}

/** Ob die Kalkulationsversion Paketpreise trägt (nur über `tx` des Aufrufers). */
async function versionHatPaketpreise(tx: DbExecutor, versionId: string): Promise<boolean> {
  const [v] = await tx
    .select({ packagePrices: dealCalculationVersions.packagePrices })
    .from(dealCalculationVersions)
    .where(eq(dealCalculationVersions.id, versionId))
    .limit(1);
  return Array.isArray(v?.packagePrices) && v.packagePrices.length > 0;
}

export async function replaceDealPackageOptions(input: {
  workspaceId: string;
  dealRecordId: string;
  createdBy: string | null;
  options: DealPackageOptionInput[];
}): Promise<{ count: number }> {
  await pruefeNichtAngenommen(input.dealRecordId);
  // Unter der Sperre des Angebots: Annahme oder Sperren einer Version laufen nie dazwischen.
  const count = await db.transaction(async (tx) => {
    await angebotSperren(tx, input.dealRecordId);
    await pruefeNichtAngenommen(input.dealRecordId, tx);
    const [existingQ] = await tx
      .select({
        id: quotations.id,
        selectedPackageSlug: quotations.selectedPackageSlug,
        calculationVersionId: quotations.calculationVersionId,
      })
      .from(quotations)
      .where(eq(quotations.dealRecordId, input.dealRecordId))
      .limit(1);
    const previousSlug = existingQ?.selectedPackageSlug ?? null;
    // Plan 5b (Entscheidung 8): Paketoptionen von Hand (Composer, Wizard, MCP,
    // Paketberater) lösen den Bezug zur Kalkulationsversion: bei Firmen mit Schalter
    // immer, sonst (F2, Review M2), wenn die Version der Quotation Paketpreise trägt.
    // Die neuen Optionen haben ohnehin keinen Bezug (neue Zeilen).
    const { plan5Schalter } = await import("./plan5-schalter");
    const schalter = await plan5Schalter(input.workspaceId, input.dealRecordId, tx);
    const vonHand =
      schalter.angebotAusKalkulation ||
      (existingQ?.calculationVersionId ? await versionHatPaketpreise(tx, existingQ.calculationVersionId) : false);

    await tx
      .delete(quotationPackageOptions)
      .where(eq(quotationPackageOptions.dealRecordId, input.dealRecordId));

    const validated = input.options
      .filter(
        (o) =>
          typeof o.displayName === "string" &&
          o.displayName.trim().length > 0 &&
          Number.isFinite(o.priceCents) &&
          o.priceCents >= 0
      )
      .map((o, i) => ({
        workspaceId: input.workspaceId,
        dealRecordId: input.dealRecordId,
        catalogueSlug: o.catalogueSlug,
        displayName: o.displayName.slice(0, 80),
        shortDescription: o.shortDescription
          ? o.shortDescription.slice(0, 200)
          : null,
        priceCents: Math.round(o.priceCents),
        includedItems: (o.includedItems ?? [])
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.slice(0, 200))
          .slice(0, 10),
        excludedItems: (o.excludedItems ?? [])
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.slice(0, 200))
          .slice(0, 10),
        addableItems: (o.addableItems ?? [])
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.slice(0, 200))
          .slice(0, 10),
        note: o.note ? o.note.slice(0, 200) : null,
        isRecommended: !!o.isRecommended,
        sortOrder: i,
        createdBy: input.createdBy,
      }));

    let inserted: Array<typeof quotationPackageOptions.$inferSelect> = [];
    if (validated.length > 0) {
      inserted = await tx
        .insert(quotationPackageOptions)
        .values(validated)
        .returning();
    }

    // After DELETE+INSERT every option id is new. Always rebind the quotation
    // to a surviving row (keep the previous catalogue slug when it still
    // exists, otherwise recommended / first) so the portal never opens with
    // "nothing selected" and a 0 € price card.
    const chosen = resolveSelectedPackageAfterReplace(inserted, previousSlug);
    if (chosen) {
      const priceEur = (chosen.priceCents / 100).toFixed(2);
      if (existingQ) {
        await tx
          .update(quotations)
          .set({
            selectedPackageOptionId: chosen.id,
            selectedPackageSlug: chosen.catalogueSlug,
            fixedPrice: priceEur,
            isVariable: false,
            ...(vonHand ? { calculationVersionId: null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(quotations.id, existingQ.id));
      } else {
        await tx.insert(quotations).values({
          dealRecordId: input.dealRecordId,
          selectedPackageOptionId: chosen.id,
          selectedPackageSlug: chosen.catalogueSlug,
          fixedPrice: priceEur,
          isVariable: false,
          showStandardInclusions: true,
        });
      }
    }

    // Ohne neue Option (alle entfernt) löst das Setzen von Hand den Bezug ebenso.
    if (vonHand && existingQ && !chosen) {
      await tx.update(quotations).set({ calculationVersionId: null, updatedAt: new Date() }).where(eq(quotations.id, existingQ.id));
    }
    // Paketoptionen von Hand lösen alles: Termine mit Preis aus der Version verlieren Preis und
    // Bezug wie beim alten Termin-Weg (I6), mit oder ohne Tagespreis-Schalter. Sonst zeigte das
    // Portal den Preis am Tag, Quotation und KV den Optionspreis von Hand. Neue Tage mit Preis
    // bietet der Termin-Dialog über eine neue Version an.
    if (vonHand) {
      await terminpreiseLoesen(tx, input.dealRecordId);
    }

    return validated.length;
  });

  await emitEvent({
    workspaceId: input.workspaceId,
    recordId: input.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.package_options_set",
    payload: { count },
  });

  return { count };
}

/**
 * Customer-side pick from the per-deal options. Binds the chosen option's
 * price into `quotations.fixed_price` and remembers the option id so the
 * picker can render the lock state on subsequent loads. Locked once an
 * acceptance exists for the deal — same rationale as the catalogue path.
 */
export async function selectDealPackageOptionForToken(
  token: string,
  body: { optionId: string },
  ctx: { ipAddress: string; userAgent: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  const [acceptance] = await db
    .select({ id: kvaConfirmations.id })
    .from(kvaConfirmations)
    .where(aktivBedingung(link.dealRecordId))
    .limit(1);
  if (acceptance) return { ok: false, reason: "already_accepted" };

  // Unter der Sperre des Angebots, Annahme dort erneut prüfen.
  const ausgang = await db.transaction(async (tx) => {
    await angebotSperren(tx, link.dealRecordId);
    if (await ladeAktiveAnnahme(link.dealRecordId, tx)) return { ok: false as const, reason: "already_accepted" };

    const [option] = await tx
      .select()
      .from(quotationPackageOptions)
      .where(
        and(
          eq(quotationPackageOptions.id, body.optionId),
          eq(quotationPackageOptions.dealRecordId, link.dealRecordId)
        )
      )
      .limit(1);
    if (!option) return { ok: false as const, reason: "option_not_found" };

    const { quotation: existingQ, version } = await ladeWahlKontext(tx, link.dealRecordId);

    // Entscheidung 8: an die Version gebundene Option → Preis und Posten aus der Version.
    if (existingQ && version && option.calculationVersionId === version.id && option.catalogueSlug) {
      const preis = wahlPreis(version, {
        paketSlug: option.catalogueSlug,
        datum: await wahlDatum(tx, link.dealRecordId, version),
      });
      if (!preis) return { ok: false as const, reason: "price_unavailable" };
      await wahlSchreiben(tx, existingQ.id, preis, {
        selectedPackageOptionId: option.id,
        selectedPackageSlug: option.catalogueSlug,
      });
      return { ok: true as const, option, priceCents: preis.priceCents };
    }

    const priceEur = (option.priceCents / 100).toFixed(2);

    if (existingQ) {
      await tx
        .update(quotations)
        .set({
          selectedPackageOptionId: option.id,
          selectedPackageSlug: option.catalogueSlug ?? quotations.selectedPackageSlug,
          fixedPrice: priceEur,
          isVariable: false,
          updatedAt: new Date(),
        })
        .where(eq(quotations.id, existingQ.id));
    } else {
      await tx.insert(quotations).values({
        dealRecordId: link.dealRecordId,
        selectedPackageOptionId: option.id,
        selectedPackageSlug: option.catalogueSlug,
        fixedPrice: priceEur,
        isVariable: false,
        showStandardInclusions: true,
      });
    }
    return { ok: true as const, option, priceCents: option.priceCents };
  });
  if (!ausgang.ok) return ausgang;
  const { option, priceCents } = ausgang;

  await emitEvent({
    workspaceId: link.workspaceId,
    recordId: link.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.package_option_selected",
    payload: {
      optionId: option.id,
      displayName: option.displayName,
      priceCents,
      catalogueSlug: option.catalogueSlug,
      ipAddress: ctx.ipAddress.slice(0, 200),
      userAgent: ctx.userAgent.slice(0, 200),
    },
  });

  return { ok: true };
}

/**
 * Customer-side package pick. Updates `quotations.selected_package_slug`
 * and, when the package is priceFixedFlag, also mirrors the package's
 * price into `quotations.fixed_price` so the customer's price card reads
 * the picked tier. Locked once the deal has a confirmed acceptance —
 * picking a different tier post-acceptance would silently change the
 * already-signed price.
 */
export async function selectPackageForToken(
  token: string,
  body: { slug: string },
  ctx: { ipAddress: string; userAgent: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  // Lock after binding acceptance.
  const [acceptance] = await db
    .select({ id: kvaConfirmations.id })
    .from(kvaConfirmations)
    .where(aktivBedingung(link.dealRecordId))
    .limit(1);
  if (acceptance) return { ok: false, reason: "already_accepted" };

  // Resolve the operating company so we only let the customer pick from
  // packages that actually belong to this deal's firma.
  const dealAttrs = await loadDealAttributeMap(link.workspaceId);
  const dealValues = await loadValuesForRecord(link.dealRecordId);
  const ocId = await refValue(dealValues, dealAttrs.bySlug.get("operating_company")?.id);
  if (!ocId) return { ok: false, reason: "no_operating_company" };

  const [pkg] = await db
    .select()
    .from(offerPackages)
    .where(
      and(
        eq(offerPackages.workspaceId, link.workspaceId),
        eq(offerPackages.operatingCompanyRecordId, ocId),
        eq(offerPackages.slug, body.slug),
        eq(offerPackages.active, true)
      )
    )
    .limit(1);
  if (!pkg) return { ok: false, reason: "package_not_found" };

  // Unter der Sperre des Angebots, Annahme dort erneut prüfen.
  const ausgang = await db.transaction(async (tx): Promise<{ ok: true } | { ok: false; reason: string }> => {
    await angebotSperren(tx, link.dealRecordId);
    if (await ladeAktiveAnnahme(link.dealRecordId, tx)) return { ok: false, reason: "already_accepted" };
    const optionRows = await tx
      .select({
        id: quotationPackageOptions.id,
        catalogueSlug: quotationPackageOptions.catalogueSlug,
        calculationVersionId: quotationPackageOptions.calculationVersionId,
      })
      .from(quotationPackageOptions)
      .where(eq(quotationPackageOptions.dealRecordId, link.dealRecordId))
      .orderBy(quotationPackageOptions.sortOrder);
    const { quotation: existingQ, version } = await ladeWahlKontext(tx, link.dealRecordId);

    // Entscheidung 8: Optionen aus der gesperrten Version → nur deren Preis, nie der Katalogpreis.
    if (existingQ && version && optionRows.some((o) => o.calculationVersionId === version.id)) {
      const option = optionRows.find((o) => o.calculationVersionId === version.id && o.catalogueSlug === pkg.slug);
      if (!option) return { ok: false, reason: "fixed_offer" };
      const preis = wahlPreis(version, { paketSlug: pkg.slug, datum: await wahlDatum(tx, link.dealRecordId, version) });
      if (!preis) return { ok: false, reason: "price_unavailable" };
      await wahlSchreiben(tx, existingQ.id, preis, { selectedPackageOptionId: option.id, selectedPackageSlug: pkg.slug });
      return { ok: true };
    }
    const offerView = resolvePortalOfferView({
      hasOffer: !!existingQ,
      fixedPriceCents:
        existingQ && !existingQ.isVariable && existingQ.fixedPrice != null
          ? toCents(Number(existingQ.fixedPrice))
          : null,
      isVariable: existingQ?.isVariable ?? false,
      dealOptionCount: optionRows.length,
    });
    // Catalogue clicks must not overwrite a finished fixed price or attach its slug.
    if (offerView === "festangebot" || offerView === "einzelangebot") {
      return { ok: false, reason: "fixed_offer" };
    }

    if (existingQ) {
      // Update existing quotation. Only touch fixed_price when the package
      // carries a fixed binding price; otherwise leave the operator's
      // numbers alone and treat the click as a "preference signal" the
      // operator will react to.
      const patch: Partial<typeof quotations.$inferInsert> = {
        selectedPackageSlug: pkg.slug,
        updatedAt: new Date(),
      };
      if (pkg.priceFixedFlag && pkg.priceFromCents != null) {
        patch.fixedPrice = (pkg.priceFromCents / 100).toFixed(2);
        patch.isVariable = false;
      }
      await tx
        .update(quotations)
        .set(patch)
        .where(eq(quotations.id, existingQ.id));
    } else {
      // No quotation yet — create a thin one so the customer's price card
      // can render. Operator fills in the rest later.
      await tx.insert(quotations).values({
        dealRecordId: link.dealRecordId,
        selectedPackageSlug: pkg.slug,
        isVariable: !pkg.priceFixedFlag,
        fixedPrice:
          pkg.priceFixedFlag && pkg.priceFromCents != null
            ? (pkg.priceFromCents / 100).toFixed(2)
            : null,
        showStandardInclusions: true,
      });
    }
    return { ok: true };
  });
  if (!ausgang.ok) return ausgang;

  await emitEvent({
    workspaceId: link.workspaceId,
    recordId: link.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.package_selected",
    payload: {
      slug: pkg.slug,
      displayName: pkg.displayName,
      priceFromCents: pkg.priceFromCents,
      priceFixedFlag: pkg.priceFixedFlag,
      ipAddress: ctx.ipAddress.slice(0, 200),
      userAgent: ctx.userAgent.slice(0, 200),
    },
  });

  return { ok: true };
}

/** Terminangebot im Portal-Kontext; Preise nur additiv (Plan 5b, Entscheidung 9). */
type DateOfferOptionMitPreis = DateOfferOption & {
  priceCents?: number | null;
  packagePrices?: Record<string, number> | null;
};

/** Nur ganze, nicht negative Cent-Beträge je Paket-Slug (jsonb kann alles enthalten). */
function kundenPaketpreise(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const aus: Record<string, number> = {};
  for (const [slug, cent] of Object.entries(v as Record<string, unknown>)) {
    if (typeof cent === "number" && Number.isSafeInteger(cent) && cent >= 0) aus[slug] = cent;
  }
  return Object.keys(aus).length > 0 ? aus : null;
}

async function loadDateOffersContext(
  dealRecordId: string,
  ex: DbExecutor = db
): Promise<DateOffersContext> {
  const rows = await ex
    .select()
    .from(quotationDateOffers)
    .where(eq(quotationDateOffers.dealRecordId, dealRecordId))
    .orderBy(quotationDateOffers.sortOrder);

  // Preise nur aus der Version, an die auch die Quotation gebunden ist (eine Wahrheit).
  const [q] = rows.some((r) => r.calculationVersionId)
    ? await ex
        .select({ calculationVersionId: quotations.calculationVersionId })
        .from(quotations)
        .where(eq(quotations.dealRecordId, dealRecordId))
        .limit(1)
    : [];
  const versionId = q?.calculationVersionId ?? null;

  const options: DateOfferOptionMitPreis[] = rows.map((r) => {
    const basis: DateOfferOptionMitPreis = {
      id: r.id,
      date: r.offerDate,
      slots: Array.isArray(r.slots)
        ? (r.slots as DateOfferSlot[]).map((s) => ({
            label: s.label,
            startTime: s.startTime ?? null,
            endTime: s.endTime ?? null,
          }))
        : [],
      note: r.note,
      isRecommended: r.isRecommended,
      sortOrder: r.sortOrder,
    };
    if (versionId === null || r.calculationVersionId !== versionId) return basis;
    // Nur Kundenpreise; Selbstkosten, Marge und Gründe stehen nie an diesen Zeilen.
    const priceCents = typeof r.priceCents === "number" && r.priceCents >= 0 ? r.priceCents : null;
    const packagePrices = kundenPaketpreise(r.packagePrices);
    if (priceCents === null && packagePrices === null) return basis;
    return { ...basis, priceCents, packagePrices };
  });

  const [sel] = await ex
    .select()
    .from(customerDateSelections)
    .where(eq(customerDateSelections.dealRecordId, dealRecordId))
    .limit(1);

  const selection: DateOfferSelection | null = sel
    ? {
        dateOfferId: sel.dateOfferId,
        selectedDate: sel.selectedDate,
        slotLabel: sel.selectedSlotLabel,
        startTime: sel.selectedSlotStart,
        endTime: sel.selectedSlotEnd,
        selectedAt: sel.selectedAt.toISOString(),
      }
    : null;

  const [angebot] = await ex
    .select({ serviceType: quotations.serviceType })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);

  return {
    options: portalTermine(options, { serviceType: angebot?.serviceType, selectedDate: selection?.selectedDate }),
    selection,
  };
}

/**
 * Operator-side write path for the multi-date-offer composer.
 *
 * Angebote werden je Datum aktualisiert statt gelöscht (Plan 5b, F18): ein
 * Tag, der angeboten bleibt, behält seine ID und damit die Kundenwahl. Ein
 * entfernter Tag löscht sein Angebot und eine Wahl darauf.
 */
export interface DateOfferInput {
  date: string; // YYYY-MM-DD
  slots: DateOfferSlot[];
  note: string | null;
  isRecommended: boolean;
  /** Plan 5b, nur aus einer gesperrten Version: Preis an diesem Tag (Standardpaket), Cent. */
  priceCents?: number | null;
  /** Plan 5b, nur aus einer gesperrten Version: Preis je Paket-Slug an diesem Tag, Cent. */
  packagePrices?: Record<string, number> | null;
}

/** Der alte Termin-Weg (ohne Preis) darf Termine aus einer Version nicht überschreiben. */
export class TermineMitPreisError extends Error {
  readonly code = "TERMINE_MIT_PREIS";
  constructor() {
    super("Termine mit Preis bitte im Termin-Dialog ändern.");
    this.name = "TermineMitPreisError";
  }
}

/** Entrümpelung: Sonntag oder Feiertag in BW darf nicht angeboten werden. */
export class GeschlossenerTagError extends Error {
  readonly code = "TAG_GESCHLOSSEN";
  constructor(message: string) {
    super(message);
    this.name = "GeschlossenerTagError";
  }
}

/**
 * Schreibt die Terminangebote des Deals je Datum (anlegen, aktualisieren,
 * nicht mehr angebotene löschen). Nur in der Transaktion des Aufrufers, der
 * `angebotSperren` schon hält; alles über `tx`.
 *
 * `calculationVersionId` null = von Hand (alter Dialog): Preise bleiben leer,
 * und liegen schon Angebote aus einer Version vor, wirft es
 * `TermineMitPreisError`, außer mit `versionLoesen` (F2, I6: die Firma hat den
 * Tagespreis-Schalter nicht mehr): dann ersetzt es die Termine wie vor 5b und
 * löst den Versionsbezug (`calculation_version_id`, `price_cents`,
 * `package_prices` werden null), F2 (N1) im selben `tx` auch den von Quotation
 * und Paketoptionen (`angebotVonVersionLoesen`). Mit Version (Sperren, Task K): Preis,
 * Paketpreise und Bezug je Tag aus der Version. Doppelte Daten in der Eingabe:
 * das erste gilt.
 */
export async function terminangeboteSchreiben(
  tx: DbExecutor,
  input: {
    workspaceId: string;
    dealRecordId: string;
    createdBy: string | null;
    offers: DateOfferInput[];
    calculationVersionId: string | null;
    versionLoesen?: boolean;
  }
): Promise<number> {
  const [art] = await tx
    .select({ serviceType: quotations.serviceType })
    .from(quotations)
    .where(eq(quotations.dealRecordId, input.dealRecordId))
    .limit(1);
  if (istEntruempelung(art?.serviceType)) {
    const zu = input.offers.find((o) => wertstoffhofGeschlossen(o.date));
    if (zu) throw new GeschlossenerTagError(`${zu.date}: ${WERTSTOFFHOF_GESCHLOSSEN}`);
  }
  input = {
    ...input,
    offers: input.offers.map((o) =>
      wertstoffhofGeschlossen(o.date) && o.isRecommended ? { ...o, isRecommended: false } : o
    ),
  };
  const vonHand = input.calculationVersionId === null;
  const bestand = await tx
    .select({
      id: quotationDateOffers.id,
      offerDate: quotationDateOffers.offerDate,
      calculationVersionId: quotationDateOffers.calculationVersionId,
    })
    .from(quotationDateOffers)
    .where(eq(quotationDateOffers.dealRecordId, input.dealRecordId))
    .orderBy(quotationDateOffers.sortOrder);
  const ausVersion = bestand.some((b) => b.calculationVersionId !== null);
  if (vonHand && !input.versionLoesen && ausVersion) throw new TermineMitPreisError();

  const [wahl] = await tx
    .select({ dateOfferId: customerDateSelections.dateOfferId, selectedDate: customerDateSelections.selectedDate })
    .from(customerDateSelections)
    .where(eq(customerDateSelections.dealRecordId, input.dealRecordId))
    .limit(1);

  // Bestehende Zeile je Datum; bei doppelten Daten (Altbestand) die der Kundenwahl.
  const jeDatum = new Map<string, string>();
  for (const b of bestand) {
    if (!jeDatum.has(b.offerDate) || b.id === wahl?.dateOfferId) jeDatum.set(b.offerDate, b.id);
  }

  const gesehen = new Set<string>();
  const neu = input.offers.filter((o) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date) || gesehen.has(o.date)) return false;
    gesehen.add(o.date);
    return true;
  });

  const behalten = new Set<string>();
  for (const [i, o] of neu.entries()) {
    const werte = {
      slots: o.slots.map((s) => ({
        label: (s.label ?? "").slice(0, 80),
        startTime: s.startTime || null,
        endTime: s.endTime || null,
      })),
      note: o.note ? o.note.slice(0, 200) : null,
      isRecommended: !!o.isRecommended,
      sortOrder: i,
      priceCents:
        !vonHand && typeof o.priceCents === "number" && Number.isSafeInteger(o.priceCents) && o.priceCents >= 0
          ? o.priceCents
          : null,
      packagePrices: vonHand ? null : kundenPaketpreise(o.packagePrices),
      calculationVersionId: input.calculationVersionId,
    };
    const id = jeDatum.get(o.date);
    if (id) {
      await tx.update(quotationDateOffers).set(werte).where(eq(quotationDateOffers.id, id));
      behalten.add(id);
    } else {
      await tx.insert(quotationDateOffers).values({
        ...werte,
        workspaceId: input.workspaceId,
        dealRecordId: input.dealRecordId,
        offerDate: o.date,
        createdBy: input.createdBy,
      });
    }
  }

  const weg = bestand.filter((b) => !behalten.has(b.id)).map((b) => b.id);
  if (weg.length > 0) {
    // Die Wahl auf einem gelöschten Angebot fällt per FK (ON DELETE CASCADE) mit.
    await tx.delete(quotationDateOffers).where(inArray(quotationDateOffers.id, weg));
  }
  // Wahl auf einem nicht mehr angebotenen Tag ausdrücklich löschen (der Kunde wird neu gefragt).
  if (wahl && !gesehen.has(wahl.selectedDate)) {
    await tx.delete(customerDateSelections).where(eq(customerDateSelections.dealRecordId, input.dealRecordId));
  }
  // F2 (Review N1): hat der alte Weg Termine aus einer Version tatsächlich gelöst, hängen
  // auch Quotation und Paketoptionen nicht mehr an ihr. Sonst trüge die Quotation den Preis
  // am Standardtag, Portal und Annahme den Optionspreis, und das KV-PDF alte Tage.
  if (vonHand && input.versionLoesen && ausVersion) {
    await angebotVonVersionLoesen(tx, input.dealRecordId);
  }
  return neu.length;
}

/**
 * Löst Quotation und Paketoptionen des Deals von ihrer Kalkulationsversion, wie
 * eine Handänderung (F2, Review N1). Nur in der Transaktion des Aufrufers, der
 * `angebotSperren` hält; alles über `tx`. Danach gelten die Regeln von vor 5b:
 * Hing die Quotation an einer Version und ist sie ein Festpreis, trägt sie den
 * Preis der gewählten (sonst empfohlenen, sonst ersten) Option, so wie eine
 * Paketwahl im Portal ohne Version. Portal, Annahme und KV nennen dann
 * denselben Betrag. Ein Preis von Hand (Quotation schon ohne Version) bleibt.
 */
async function angebotVonVersionLoesen(tx: DbExecutor, dealRecordId: string): Promise<void> {
  await tx
    .update(quotationPackageOptions)
    .set({ calculationVersionId: null })
    .where(and(eq(quotationPackageOptions.dealRecordId, dealRecordId), isNotNull(quotationPackageOptions.calculationVersionId)));
  const [q] = await tx
    .select({
      id: quotations.id,
      calculationVersionId: quotations.calculationVersionId,
      isVariable: quotations.isVariable,
      selectedPackageOptionId: quotations.selectedPackageOptionId,
    })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealRecordId))
    .limit(1);
  if (!q?.calculationVersionId) return;
  const optionen = await tx
    .select({
      id: quotationPackageOptions.id,
      priceCents: quotationPackageOptions.priceCents,
      isRecommended: quotationPackageOptions.isRecommended,
      catalogueSlug: quotationPackageOptions.catalogueSlug,
    })
    .from(quotationPackageOptions)
    .where(eq(quotationPackageOptions.dealRecordId, dealRecordId))
    .orderBy(quotationPackageOptions.sortOrder);
  const option = q.isVariable ? null : pickDefaultDealOption(optionen, q.selectedPackageOptionId);
  await tx
    .update(quotations)
    .set({
      calculationVersionId: null,
      ...(option && option.priceCents > 0
        ? {
            selectedPackageOptionId: option.id,
            selectedPackageSlug: option.catalogueSlug ?? quotations.selectedPackageSlug,
            fixedPrice: (option.priceCents / 100).toFixed(2),
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(quotations.id, q.id));
}

/**
 * Löst Terminangebote aus einer Version wie der alte Termin-Weg ohne Schalter
 * (I6): Termine und Kundenwahl bleiben, Preis, Paketpreise und Bezug werden null.
 * Nur unter der Sperre des Aufrufers über `tx`.
 */
async function terminpreiseLoesen(tx: DbExecutor, dealRecordId: string): Promise<void> {
  await tx
    .update(quotationDateOffers)
    .set({ priceCents: null, packagePrices: null, calculationVersionId: null })
    .where(and(eq(quotationDateOffers.dealRecordId, dealRecordId), isNotNull(quotationDateOffers.calculationVersionId)));
}

export async function replaceDateOffers(input: {
  workspaceId: string;
  dealRecordId: string;
  createdBy: string | null;
  offers: DateOfferInput[];
}): Promise<{ count: number }> {
  await pruefeNichtAngenommen(input.dealRecordId);
  // Unter der Sperre des Angebots: die Terminwahl ändert Annahmeregeln, Termin und Preis.
  const count = await db.transaction(async (tx) => {
    await angebotSperren(tx, input.dealRecordId);
    await pruefeNichtAngenommen(input.dealRecordId, tx);
    // F2 (I6): Termine mit Preis ändert nur der Termin-Dialog, solange die Firma Tagespreise hat
    // (409). Ohne Schalter gibt es den Dialog nicht: dann ersetzt der alte Weg die Termine wie
    // früher und löst den Versionsbezug (Preise null), statt jede Änderung abzulehnen.
    const { plan5Schalter } = await import("./plan5-schalter");
    const mitSchalter = (await plan5Schalter(input.workspaceId, input.dealRecordId, tx)).tagespreise;
    return terminangeboteSchreiben(tx, { ...input, calculationVersionId: null, versionLoesen: !mitSchalter });
  });

  await emitEvent({
    workspaceId: input.workspaceId,
    recordId: input.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.date_offers_set",
    payload: { count },
  });

  return { count };
}

/**
 * Customer-side pick: writes the selection, mirrors the chosen date into
 * the deal's `move_date` attribute, and emits an activity event. Ist das
 * Angebot an die Version der Quotation gebunden und trägt die Version
 * Tagespreise, tauscht die Wahl Preis und Posten (Entscheidung 8).
 */
export async function selectDateOffer(
  token: string,
  body: { dateOfferId: string; slotIndex: number },
  ctx: { ipAddress: string; userAgent: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  const [link] = await db
    .select()
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };
  // Der Termin ist mit der Annahme festgelegt.
  if (await ladeAktiveAnnahme(link.dealRecordId)) return { ok: false, reason: "already_accepted" };

  // Unter der Sperre des Angebots: der Termin gehört zum Stand, den die Annahme bindet.
  const ausgang = await db.transaction(async (tx) => {
    await angebotSperren(tx, link.dealRecordId);
    if (await ladeAktiveAnnahme(link.dealRecordId, tx)) return { ok: false as const, reason: "already_accepted" };

    const [offer] = await tx
      .select()
      .from(quotationDateOffers)
      .where(
        and(
          eq(quotationDateOffers.id, body.dateOfferId),
          eq(quotationDateOffers.dealRecordId, link.dealRecordId)
        )
      )
      .limit(1);
    if (!offer) return { ok: false as const, reason: "offer_not_found" };

    const [art] = await tx
      .select({ serviceType: quotations.serviceType })
      .from(quotations)
      .where(eq(quotations.dealRecordId, link.dealRecordId))
      .limit(1);
    if (istEntruempelung(art?.serviceType) && wertstoffhofGeschlossen(offer.offerDate)) {
      return { ok: false as const, reason: "closed_day" };
    }

    const slots = Array.isArray(offer.slots) ? (offer.slots as DateOfferSlot[]) : [];
    if (body.slotIndex < 0 || body.slotIndex >= slots.length) {
      return { ok: false as const, reason: "invalid_slot" };
    }
    const slot = slots[body.slotIndex];

    // Entscheidung 8: Tag aus der gesperrten Version → Preis und Posten dieses Tags.
    const { quotation: q, version } = await ladeWahlKontext(tx, link.dealRecordId);
    let preis: ReturnType<typeof wahlPreis> = null;
    if (q && version && version.dayPrices.length > 0 && offer.calculationVersionId === version.id) {
      preis = wahlPreis(version, {
        paketSlug: await wahlPaket(tx, link.dealRecordId, version, q.selectedPackageOptionId),
        datum: offer.offerDate,
      });
      if (!preis) return { ok: false as const, reason: "price_unavailable" };
    }

    // Upsert by deal — one customer pick per deal.
    await tx
      .delete(customerDateSelections)
      .where(eq(customerDateSelections.dealRecordId, link.dealRecordId));
    await tx.insert(customerDateSelections).values({
      workspaceId: link.workspaceId,
      dealRecordId: link.dealRecordId,
      customerLinkId: link.id,
      dateOfferId: offer.id,
      selectedDate: offer.offerDate,
      selectedSlotLabel: slot.label ?? null,
      selectedSlotStart: slot.startTime ?? null,
      selectedSlotEnd: slot.endTime ?? null,
      ipAddress: ctx.ipAddress.slice(0, 200),
      userAgent: ctx.userAgent.slice(0, 1000),
    });

    // Mirror into the deal's `move_date` attribute so calendars + the rest of
    // the CRM read the agreed-upon date without special-casing the portal.
    await mirrorMoveDateOntoDeal(link.workspaceId, link.dealRecordId, offer.offerDate, tx);
    if (q && preis) await wahlSchreiben(tx, q.id, preis);
    return { ok: true as const, offer, slot, priceCents: preis?.priceCents ?? null };
  });
  if (!ausgang.ok) return ausgang;
  const { offer, slot, priceCents } = ausgang;

  await emitEvent({
    workspaceId: link.workspaceId,
    recordId: link.dealRecordId,
    objectSlug: "deals",
    eventType: "customer.date_selected",
    payload: {
      dateOfferId: offer.id,
      selectedDate: offer.offerDate,
      slotLabel: slot.label ?? null,
      slotStart: slot.startTime ?? null,
      slotEnd: slot.endTime ?? null,
      ...(priceCents !== null ? { priceCents } : {}),
      ipAddress: ctx.ipAddress.slice(0, 200),
    },
  });

  return { ok: true };
}

async function mirrorMoveDateOntoDeal(
  workspaceId: string,
  dealRecordId: string,
  ymd: string,
  ex: DbExecutor = db
): Promise<void> {
  const dealAttrs = await loadDealAttributeMap(workspaceId, ex);
  const moveDateAttr = dealAttrs.bySlug.get("move_date");
  if (!moveDateAttr) return;
  await ex
    .delete(recordValues)
    .where(
      and(
        eq(recordValues.recordId, dealRecordId),
        eq(recordValues.attributeId, moveDateAttr.id)
      )
    );
  await ex.insert(recordValues).values({
    recordId: dealRecordId,
    attributeId: moveDateAttr.id,
    dateValue: ymd,
  });
}

// ─── Visit tracking (open + heartbeat beacons) ────────────────────────────────
//
// The customer portal's stage-portal client posts to /api/public/[token]/track
// on mount and every ~25s while the tab is visible. We dedupe by sessionId
// (UUID stored in localStorage) so opening the same link in three tabs counts
// as one session, not three.
//
// Each call sends a *delta* of foreground-active ms since the last beacon —
// we sum into customer_portal_visits.active_ms. We also re-roll the link's
// `total_active_ms` and `session_count` columns so the share-panel can read
// them without a join. Errors are swallowed: telemetry must never break the
// customer's page.

export interface VisitBeaconInput {
  sessionId: string;
  /** Foreground-active ms since the last beacon. */
  activeMsDelta: number;
  /** Visible (incl. idle) ms since the last beacon. */
  visibleMsDelta: number;
  /** "open" on first beacon for the session, "heartbeat" thereafter. */
  event: "open" | "heartbeat";
  channel: string | null;
  referrer: string | null;
  isMobile: boolean | null;
  stageAtOpen: number | null;
}

export async function recordVisitBeacon(
  token: string,
  input: VisitBeaconInput,
  ctx: { ipAddress: string; userAgent: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!validateTokenShape(token)) return { ok: false, reason: "invalid_token" };
  if (!input.sessionId || input.sessionId.length > 64) {
    return { ok: false, reason: "invalid_session" };
  }

  const [link] = await db
    .select({
      id: customerStatusLinks.id,
      workspaceId: customerStatusLinks.workspaceId,
      dealRecordId: customerStatusLinks.dealRecordId,
      revokedAt: customerStatusLinks.revokedAt,
      expiresAt: customerStatusLinks.expiresAt,
    })
    .from(customerStatusLinks)
    .where(eq(customerStatusLinks.token, token))
    .limit(1);
  if (!link) return { ok: false, reason: "not_found" };
  if (!isLinkUsable(link)) return { ok: false, reason: "revoked" };

  // Clamp to a sane upper bound — a single heartbeat can never represent
  // more than ~10 min of activity.
  const activeDelta = clampMs(input.activeMsDelta);
  const visibleDelta = clampMs(input.visibleMsDelta);

  const [existing] = await db
    .select({ id: customerPortalVisits.id })
    .from(customerPortalVisits)
    .where(
      and(
        eq(customerPortalVisits.customerLinkId, link.id),
        eq(customerPortalVisits.sessionId, input.sessionId)
      )
    )
    .limit(1);

  if (existing) {
    await db
      .update(customerPortalVisits)
      .set({
        lastHeartbeatAt: new Date(),
        activeMs: sql`${customerPortalVisits.activeMs} + ${activeDelta}`,
        pageVisibleMs: sql`${customerPortalVisits.pageVisibleMs} + ${visibleDelta}`,
      })
      .where(eq(customerPortalVisits.id, existing.id));
  } else {
    await db.insert(customerPortalVisits).values({
      customerLinkId: link.id,
      workspaceId: link.workspaceId,
      dealRecordId: link.dealRecordId,
      sessionId: input.sessionId,
      channel: input.channel?.slice(0, 32) ?? null,
      userAgent: ctx.userAgent.slice(0, 1000),
      ipAddress: ctx.ipAddress.slice(0, 200),
      referrer: input.referrer?.slice(0, 500) ?? null,
      isMobile: input.isMobile,
      stageAtOpen: input.stageAtOpen,
      activeMs: activeDelta,
      pageVisibleMs: visibleDelta,
    });
  }

  // Re-roll roll-ups. Cheap because we just touched the table.
  const [agg] = await db
    .select({
      total: sql<number>`COALESCE(SUM(${customerPortalVisits.activeMs}), 0)::bigint`,
      sessions: sql<number>`COUNT(*)::int`,
    })
    .from(customerPortalVisits)
    .where(eq(customerPortalVisits.customerLinkId, link.id));

  await db
    .update(customerStatusLinks)
    .set({
      totalActiveMs: Number(agg?.total ?? 0),
      sessionCount: Number(agg?.sessions ?? 0),
      lastViewedAt: new Date(),
      firstViewedAt: sql`COALESCE(${customerStatusLinks.firstViewedAt}, NOW())`,
    })
    .where(eq(customerStatusLinks.id, link.id));

  return { ok: true };
}

function clampMs(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), 10 * 60 * 1000);
}

/**
 * Operator-side: aggregate visit telemetry for a deal. Returns a tidy shape
 * the share-link-panel can render directly. Returns null when no visits.
 */
export interface VisitTelemetry {
  sessionCount: number;
  totalActiveMs: number;
  firstViewedAt: string | null;
  lastViewedAt: string | null;
  recent: Array<{
    sessionId: string;
    openedAt: string;
    lastHeartbeatAt: string;
    activeMs: number;
    channel: string | null;
    isMobile: boolean | null;
    stageAtOpen: number | null;
  }>;
}

export async function loadVisitTelemetry(
  workspaceId: string,
  dealRecordId: string
): Promise<VisitTelemetry | null> {
  const [link] = await db
    .select({
      id: customerStatusLinks.id,
      firstViewedAt: customerStatusLinks.firstViewedAt,
      lastViewedAt: customerStatusLinks.lastViewedAt,
      sessionCount: customerStatusLinks.sessionCount,
      totalActiveMs: customerStatusLinks.totalActiveMs,
    })
    .from(customerStatusLinks)
    .where(
      and(
        eq(customerStatusLinks.workspaceId, workspaceId),
        eq(customerStatusLinks.dealRecordId, dealRecordId)
      )
    )
    .limit(1);
  if (!link) return null;

  const recent = await db
    .select({
      sessionId: customerPortalVisits.sessionId,
      openedAt: customerPortalVisits.openedAt,
      lastHeartbeatAt: customerPortalVisits.lastHeartbeatAt,
      activeMs: customerPortalVisits.activeMs,
      channel: customerPortalVisits.channel,
      isMobile: customerPortalVisits.isMobile,
      stageAtOpen: customerPortalVisits.stageAtOpen,
    })
    .from(customerPortalVisits)
    .where(eq(customerPortalVisits.customerLinkId, link.id))
    .orderBy(desc(customerPortalVisits.openedAt))
    .limit(10);

  return {
    sessionCount: link.sessionCount,
    totalActiveMs: Number(link.totalActiveMs ?? 0),
    firstViewedAt: link.firstViewedAt?.toISOString() ?? null,
    lastViewedAt: link.lastViewedAt?.toISOString() ?? null,
    recent: recent.map((r) => ({
      sessionId: r.sessionId,
      openedAt: r.openedAt.toISOString(),
      lastHeartbeatAt: r.lastHeartbeatAt.toISOString(),
      activeMs: r.activeMs,
      channel: r.channel,
      isMobile: r.isMobile,
      stageAtOpen: r.stageAtOpen,
    })),
  };
}

/** Public facade: document delivery is implemented separately from data reads. */
export async function emailPortalDocument(token: string, documentId: string) {
  const { sendPortalDocumentEmail } = await import("./customer-portal-document-email");
  return sendPortalDocumentEmail(token, documentId);
}
