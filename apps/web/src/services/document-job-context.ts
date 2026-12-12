/**
 * Server-authoritative context for KV/AB rendering.
 * Browser-supplied _document_context is discarded. Totals come from the
 * quotation (or accepted KVA snapshot). Receipts come from booked payments.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { restzahlungPruefen, RestzahlungFehler } from "@/lib/restzahlung";
import { db } from "@/db";
import { objects } from "@/db/schema/objects";
import { records } from "@/db/schema/records";
import { payments } from "@/db/schema/financial";
import { dealInventoryItems } from "@/db/schema/inventory";
import { dealCalculationVersions } from "@/db/schema/deal-calculation-versions";
import { dealCalculations } from "@/db/schema/deal-calculations";
import { umzugsgutZustaendigkeit, type MassgeblicheKalkulation } from "@/lib/umzugsgut-zustaendigkeit";
import type { RechnerAnfrage } from "@/services/rechner/eingabe";
import type { RechnerErgebnis } from "@/services/rechner/client";
import { leistungenFuerPaket } from "@/services/rechner/kv-posten";
import { paketDesDokuments } from "./paket-wahl-dokument";
import { kvaConfirmations } from "@/db/schema/customer-portal";
import { dealDocuments } from "@/db/schema/financial";
import { getQuotation } from "@/services/quotations";
import { quotations, type QuotationDocumentDetails } from "@/db/schema/quotations";
import { serviceTypeZuSpeichern, vpsLeistungen, vpsLeistungsart } from "@/lib/portal-dokumente";
import type { ServiceArt } from "@openclaw-crm/customer-portal-core";
import { aktivBedingung } from "./kva-annahme";
import { preisQuelleAusAnnahme, type PreisQuelle } from "@/lib/ab-preise";
import { vpsPreiseMitStunden, vpsStundenAusVersion, type VpsPreisQuelle } from "@/lib/angebot-vorbelegung";
import { preisZahlungenCent } from "@/lib/preis-zahlungen";
import { angebotsStandAus } from "./rechnungen";
import { kvFelderVpsGeprueft, type KvAenderung, type KvBasis } from "@/lib/kv-editor";
import { vpsAnwenden, vpsBasis, vpsErwarteteBetraege } from "@/lib/kv-editor-anwenden";
import { kundenNotiz } from "@/lib/inventar-notiz";

type ServiceType = ServiceArt;
type InventoryOwner = "company" | "customer" | "none";

function asServiceType(value: unknown): ServiceType {
  return value === "kitchen_installation" || value === "clearance" ? value : "move";
}

function asInventoryOwner(value: unknown): InventoryOwner {
  return value === "company" || value === "customer" ? value : "none";
}

function toCents(euros: number): number {
  if (!Number.isFinite(euros)) return 0;
  return Math.round(euros * 100);
}

export async function assertDealInWorkspace(
  workspaceId: string,
  dealRecordId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, eq(records.objectId, objects.id))
    .where(
      and(
        eq(records.id, dealRecordId),
        eq(objects.workspaceId, workspaceId),
        sql`${records.deletedAt} is null`
      )
    )
    .limit(1);
  return !!row;
}

/**
 * Gesamtbetrag des Angebots für `_document_context` und das Job-Register. Beim
 * Stunden-KV aus der Version die Schätzung (wie Portal, Annahme und CRM-PDF),
 * nicht die Summe der Stundensätze.
 */
function quotationTotalCents(q: VpsPreisQuelle): number | undefined {
  const stunden = vpsStundenAusVersion(q);
  if (stunden) return stunden.summeGeschaetztCent;
  if (q.isVariable && q.lineItems.length > 0) {
    return q.lineItems.reduce(
      (sum, li) => sum + toCents(Number(li.unitRate) * li.quantity),
      0
    );
  }
  if (q.fixedPrice) return toCents(Number(q.fixedPrice));
  return undefined;
}

/**
 * Preisblock für den VPS-Renderer (KV und AB). Die Regel steht rein in
 * `lib/angebot-vorbelegung.ts`, damit der VPS-Dialog dieselben Posten zeigt,
 * die der VPS druckt. Liegt ein Stundenangebot aus der Version am Dokument und
 * hängt die Quotation an dieser Version, gelten Helfer, Sätze, geschätzte und
 * Mindeststunden daraus. Mit mehr oder weniger als einem Transporter oder mit
 * festen Zusatzposten wirft es `VpsStundenError` (der VPS-Block kennt beides
 * nicht). Sonst bleibt es bei der bisherigen Ableitung (beim Stundensatz: die
 * Transporter-Menge).
 */
export function preiseFromQuotation(firma: string, q: VpsPreisQuelle) {
  return vpsPreiseMitStunden(firma, q);
}

/** Version und Preis des KV aus genau der Lesung, aus der die Preise an den VPS gehen. */
export interface KvJobBezug {
  calculationVersionId: string | null;
  priceCents: number | null;
}

/**
 * RE (Plan 9): was der VPS aus genau dieser Lesung drucken wird. Der Aufrufer
 * vergleicht `angebotsStand` unter der Angebots-Sperre und prüft damit.
 */
export interface ReJobBezug {
  istStunden: boolean;
  /** `quotationTotalCents(quotation)`; Stunden: null (der bestätigte Betrag gilt). */
  pdfBetragCent: number | null;
  angebotsStand: string;
  firma: string;
}

/**
 * Kalkulation, aus der der KV stammt: die Version am Angebot (bzw. der Annahme), sonst
 * die neueste gesperrte Version, sonst die laufende Kalkulation des Deals (Altbestand).
 */
async function massgeblicheKalkulation(
  workspaceId: string,
  dealRecordId: string,
  versionId: string | null
): Promise<MassgeblicheKalkulation | null> {
  const ausVersion = (v: { rechnerRequest: unknown; rechnerResult: unknown } | undefined) =>
    v && v.rechnerResult && typeof v.rechnerResult === "object"
      ? { anfrage: (v.rechnerRequest ?? null) as RechnerAnfrage | null, ergebnis: v.rechnerResult as RechnerErgebnis }
      : null;
  const spalten = { rechnerRequest: dealCalculationVersions.rechnerRequest, rechnerResult: dealCalculationVersions.rechnerResult };
  if (versionId) {
    const [v] = await db
      .select(spalten)
      .from(dealCalculationVersions)
      .where(
        and(
          eq(dealCalculationVersions.id, versionId),
          eq(dealCalculationVersions.workspaceId, workspaceId),
          eq(dealCalculationVersions.dealRecordId, dealRecordId)
        )
      )
      .limit(1);
    const k = ausVersion(v);
    if (k) return k;
  }
  const [gesperrt] = await db
    .select(spalten)
    .from(dealCalculationVersions)
    .where(
      and(
        eq(dealCalculationVersions.workspaceId, workspaceId),
        eq(dealCalculationVersions.dealRecordId, dealRecordId),
        eq(dealCalculationVersions.status, "gesperrt")
      )
    )
    .orderBy(desc(dealCalculationVersions.version))
    .limit(1);
  const k = ausVersion(gesperrt);
  if (k) return k;
  const [laufend] = await db
    .select({ rechnerRequest: dealCalculations.request, rechnerResult: dealCalculations.result })
    .from(dealCalculations)
    .where(and(eq(dealCalculations.workspaceId, workspaceId), eq(dealCalculations.dealRecordId, dealRecordId)))
    .limit(1);
  return ausVersion(laufend);
}

/** KV-Editor (Plan 2c): Änderungen auf das VPS-Paket und Lesen ohne Schreiben. */
export interface DokumentKontextOptionen {
  /**
   * Änderungen, die nach dem Bau des Pakets angewendet werden (`vpsAnwenden`), oder eine Funktion
   * der Basis vor den Änderungen (Mitwandern: `abgleichen(basis, …).liste`). Nur beim KV.
   */
  aenderungen?: readonly KvAenderung[] | ((basis: KvBasis) => readonly KvAenderung[]);
  /** Editor-Entwurf: Leistungsart und „mit Entrümpelung“ nicht in die Quotation schreiben. */
  nurLesen?: boolean;
  /** Freigegebene VPS-Felder (Tests); sonst `kvFelderVpsGeprueft(details.serviceType)`. */
  gepruefte?: ReadonlySet<string>;
}

export interface DokumentKontext {
  params: Record<string, unknown>;
  kv: KvJobBezug | null;
  re?: ReJobBezug | null;
  /** Nur KV: Katalog des Pakets vor den Änderungen. */
  kvBasis: KvBasis | null;
  /** Nur KV: Beträge, die im VPS-PDF stehen müssen bzw. dürfen (`vpsErwarteteBetraege`). */
  kvPreise: { erwartetCent: number[]; erlaubtCent: number[] } | null;
  /** `_image_attachment_ids` vor den Änderungen. */
  bildIds: string[];
  /** Je `document_details.inventory[i]` die `deal_inventory_items.id`; null bei gespeichertem Inventar. */
  inventarIds: (string | null)[];
}

export async function attachDocumentJobContext(
  workspaceId: string,
  params: Record<string, unknown>,
  opts: DokumentKontextOptionen = {}
): Promise<DokumentKontext> {
  const next: Record<string, unknown> = { ...params };
  delete next._document_context;
  // Keine Kalkulationsversion an den VPS: /jobs/{id}/result gibt nur das PDF zurück.
  // Den Bezug hält das Job-Register (`kv`), ein Wert aus dem Browser wird entfernt.
  delete next._calculation_version_id;

  const dealRecordId =
    typeof next._deal_record_id === "string" ? next._deal_record_id : null;
  const bildIds = Array.isArray(next._image_attachment_ids)
    ? (next._image_attachment_ids as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  if (!dealRecordId) return { params: next, kv: null, kvBasis: null, kvPreise: null, bildIds, inventarIds: [] };

  if (!(await assertDealInWorkspace(workspaceId, dealRecordId))) {
    throw new Error("Auftrag gehört nicht zu diesem Workspace.");
  }

  const payRows = await db
    .select({ amount: payments.amount, taxTreatment: payments.taxTreatment })
    .from(payments)
    .where(
      and(
        eq(payments.workspaceId, workspaceId),
        eq(payments.dealRecordId, dealRecordId)
      )
    );
  // Kaution und durchlaufende Posten sind keine Zahlung auf den Preis.
  const paidCents = preisZahlungenCent(payRows);

  // Kopf und Posten aus einem Stand: Version und Preise des KV passen sicher zusammen.
  const quotation = await getQuotation(dealRecordId, { konsistent: true });
  const [accepted] = await db
    .select()
    .from(kvaConfirmations)
    .where(
      and(
        eq(kvaConfirmations.workspaceId, workspaceId),
        aktivBedingung(dealRecordId)
      )
    )
    .limit(1);

  const clientDetails =
    next.document_details && typeof next.document_details === "object"
      ? (next.document_details as QuotationDocumentDetails)
      : {};

  const storedDetails = (quotation?.documentDetails || {}) as QuotationDocumentDetails;
  // Auch das Top-Level-Feld service_type zählt (MCP-Werkzeug setzt nur das).
  // „clearance_move“ (Entrümpelung + Umzug) ist ein Umzug mit Zusatz.
  const roheArt = clientDetails.serviceType || next.service_type || quotation?.serviceType || storedDetails.serviceType;
  const kombiniert = roheArt === "clearance_move";
  const serviceType = asServiceType(
    // Die Spalte ist die gespeicherte Wahl; ältere Detaildaten tragen oft nur „move“.
    kombiniert ? "move" : (roheArt as string | undefined)
  );
  const mitEntruempelung =
    serviceType !== "move"
      ? false
      : kombiniert || (typeof clientDetails.mitEntruempelung === "boolean" ? clientDetails.mitEntruempelung : storedDetails.mitEntruempelung === true);

  // Die beim KV gewählte Auftragsart steuert im Portal Widerruf und § 451g.
  // Ohne Speichern bliebe jedes Angebot auf „move“ (Spalten-Default).
  const neueArt = quotation
    ? serviceTypeZuSpeichern({
        documentType: next.document_type,
        gewaehlt: serviceType,
        gespeichert: quotation.serviceType,
        angenommen: !!accepted,
      })
    : null;
  if (quotation && neueArt && !opts.nurLesen) {
    // Ohne updatedAt: das ist keine neue Angebotsfassung.
    await db.update(quotations).set({ serviceType: neueArt }).where(eq(quotations.id, quotation.id));
  }
  // Zusatz „mit Entrümpelung“ wie die Leistungsart nur beim KV und vor der Annahme speichern.
  // Beim KV ist die Leistung bewusst gewählt: danach überstimmt kein Textvorschlag sie mehr.
  const risiko = clientDetails.adresseRisiko;
  const risikoOk =
    !!risiko &&
    (risiko.quelle === "mensch" || risiko.quelle === "agent") &&
    typeof risiko.zeit === "string" &&
    typeof risiko.grund === "string" &&
    risiko.grund.trim().length >= 3 &&
    (risiko.userId === null || typeof risiko.userId === "string");
  if (
    quotation &&
    !opts.nurLesen &&
    next.document_type === "KV" &&
    !accepted &&
    ((storedDetails.mitEntruempelung === true) !== mitEntruempelung ||
      storedDetails.leistungBestaetigt !== true ||
      (risikoOk && storedDetails.adresseRisiko?.zeit !== risiko.zeit))
  ) {
    await db
      .update(quotations)
      .set({
        documentDetails: {
          ...storedDetails,
          mitEntruempelung,
          leistungBestaetigt: true,
          ...(risikoOk ? { adresseRisiko: { ...risiko, grund: risiko.grund.trim() } } : {}),
        },
      })
      .where(eq(quotations.id, quotation.id));
  }

  const inventory = await db
    .select()
    .from(dealInventoryItems)
    .where(
      and(
        eq(dealInventoryItems.workspaceId, workspaceId),
        eq(dealInventoryItems.dealRecordId, dealRecordId)
      )
    )
    .orderBy(dealInventoryItems.sortOrder);

  const mitnehmen = inventory.filter((item) => item.moveFlag);

  let totalCents = quotation ? quotationTotalCents(quotation) : undefined;
  let reference: string | undefined = clientDetails.reference || storedDetails.reference;
  let snapshotDetails: QuotationDocumentDetails = {};
  // Die AB rechnet mit dem angenommenen Stand, nicht mit dem aktuellen Angebot.
  let abPreise: PreisQuelle | null = null;

  if (next.document_type === "AB" && accepted) {
    abPreise = preisQuelleAusAnnahme(accepted.quotationSnapshot);
    totalCents = accepted.confirmedTotalCents;
    const snap = accepted.quotationSnapshot as {
      totalCents?: number;
      documentDetails?: QuotationDocumentDetails;
      kvNumber?: string;
    };
    if (typeof snap?.totalCents === "number") totalCents = snap.totalCents;
    snapshotDetails = snap?.documentDetails || {};
    if (typeof snap?.kvNumber === "string") reference = snap.kvNumber;
  }

  if (!reference && next.document_type === "AB") {
    const [kvDoc] = await db
      .select({ fileName: dealDocuments.fileName })
      .from(dealDocuments)
      .where(
        and(
          eq(dealDocuments.workspaceId, workspaceId),
          eq(dealDocuments.dealRecordId, dealRecordId),
          eq(dealDocuments.documentType, "quotation")
        )
      )
      .orderBy(dealDocuments.uploadedAt)
      .limit(1);
    const match = kvDoc?.fileName.match(/KV-[A-Z]{2}-[0-9A-Z-]+/);
    if (match) reference = match[0];
  }

  // Paket-KV (Review I2): „Unsere Leistungen“ beim Sperren kommen aus dem Standard der Version
  // (alle Hebel). Gedruckt wird das Paket des Dokuments (KV: aktuelle Wahl, AB/RE: angenommene Wahl,
  // `paketDesDokuments`, dieselbe Regel wie die CRM-Vorlage): was es nicht enthält, nie als Firma.
  const paket = await paketDesDokuments({
    dealRecordId,
    kind: String(next.document_type ?? ""),
    quotation,
    annahmeSnapshot: accepted?.quotationSnapshot,
  });
  const gespeicherteLeistungen = clientDetails.services || storedDetails.services;
  const services =
    gespeicherteLeistungen && paket ? leistungenFuerPaket(gespeicherteLeistungen, paket.hebel, paket.anfrage) : gespeicherteLeistungen;
  // Demontage/Montage je Stück wie die maßgebliche Kalkulation (KV-Meldung 10.11.): sonst stand
  // bei Möbeln, die der Rechner nach Regel zerlegt, „Nicht vorgesehen“ trotz Montage im Preis.
  // Ohne gespeicherte Leistungen (Review M3) deckelt das Paket allein: ohne Montage nie die Firma.
  const deckel =
    services ??
    (paket
      ? leistungenFuerPaket({ dismantling: { owner: "company" as const }, assembly: { owner: "company" as const } }, paket.hebel, paket.anfrage)
      : null);
  const kalkulation =
    mitnehmen.length > 0
      ? await massgeblicheKalkulation(workspaceId, dealRecordId, abPreise?.calculationVersionId ?? quotation?.calculationVersionId ?? null)
      : null;
  const zustaendig = umzugsgutZustaendigkeit(mitnehmen, kalkulation, deckel);
  const inventoryRows = mitnehmen.map((item, i) => ({
    room: item.category || "",
    name: item.name,
    quantity: item.quantity,
    dismantling: zustaendig[i]?.dismantling ?? asInventoryOwner(item.dismantlingOwner),
    assembly: zustaendig[i]?.assembly ?? asInventoryOwner(item.assemblyOwner),
    // Nur Team-Notizen, nie KI-Arbeitskommentare (Inhaber 19.11.).
    note: kundenNotiz(item),
  }));

  const defaultMoveServices = {
    transport: { owner: "company" as const },
    packing: { owner: "none" as const },
    unpacking: { owner: "none" as const },
    dismantling: { owner: "none" as const },
    assembly: { owner: "none" as const },
    parkingPickup: { owner: "none" as const },
    parkingDestination: { owner: "none" as const },
    materials: { owner: "none" as const },
  };
  // Am Angebot zählt die gewählte Art (Widerruf im Portal). Der VPS hat ein eigenes Entrümpelungs-Layout.
  const vpsArt = vpsLeistungsart(serviceType);
  const gespeichertesInventar = clientDetails.inventory || storedDetails.inventory;
  let details: QuotationDocumentDetails = {
    ...storedDetails,
    ...snapshotDetails,
    ...clientDetails,
    serviceType: vpsArt,
    mitEntruempelung,
    reference,
    inventory: gespeichertesInventar || inventoryRows,
    services: vpsLeistungen(vpsArt, services, defaultMoveServices),
    kitchen: kuecheZusammen(clientDetails.kitchen, storedDetails.kitchen),
    cardAgreed:
      clientDetails.cardAgreed ??
      storedDetails.cardAgreed ??
      quotation?.paymentMethodPreference === "card",
    validUntil: clientDetails.validUntil || storedDetails.validUntil || quotation?.validUntil || undefined,
  };
  // Restzahlung vom Client (Dialog, MCP) prüfen; ungültig bricht ab statt still auf Standard zu fallen.
  if (clientDetails.restzahlung !== undefined) {
    try {
      details.restzahlung = restzahlungPruefen(clientDetails.restzahlung);
    } catch (err) {
      if (err instanceof RestzahlungFehler) throw new Error(err.message);
      throw err;
    }
  }

  if (quotation) {
    // AB: Stunden aus der Annahme (der Schnappschuss trägt sie als `stunden`, nicht in documentDetails).
    const preisQuelle: VpsPreisQuelle = abPreise
      ? {
          ...abPreise,
          calculationVersionId: abPreise.calculationVersionId ?? null,
          documentDetails: abPreise.stunden ? { stunden: abPreise.stunden } : null,
        }
      : quotation;
    const rebuilt = preiseFromQuotation(String(next.firma || "kottke"), preisQuelle);
    if (rebuilt) {
      const prev = (next.preise && typeof next.preise === "object" ? next.preise : {}) as Record<
        string,
        unknown
      >;
      next.preise = {
        ...prev,
        ...rebuilt,
        anzahlung_betrag_eur:
          prev.anzahlung_betrag_eur ??
          (quotation.depositRequiredCents != null
            ? quotation.depositRequiredCents / 100
            : prev.anzahlung_betrag_eur),
        anzahlung_zahlungsweg:
          prev.anzahlung_zahlungsweg ??
          (quotation.paymentMethodPreference === "cash"
            ? "bar"
            : quotation.paymentMethodPreference || prev.anzahlung_zahlungsweg),
      };
    }
  }

  // KV-Editor (Spec 7.1, 7.6): Katalog des Pakets vor den Änderungen, dann die Änderungen. Umzugsgut
  // nur mit Lead-ID; gespeichertes Inventar (Altbestand, MCP) bleibt ohne ID und damit lesend.
  const inventarIds: (string | null)[] = gespeichertesInventar
    ? gespeichertesInventar.map(() => null)
    : mitnehmen.map((item) => item.id);
  let kvBasis: KvBasis | null = null;
  if (next.document_type === "KV") {
    const auftrag = (next.auftrag && typeof next.auftrag === "object" ? next.auftrag : {}) as Record<string, unknown>;
    const teile = { details, auftrag, inventarIds, bildIds };
    kvBasis = vpsBasis(teile, opts.gepruefte ?? kvFelderVpsGeprueft(details.serviceType));
    const liste = typeof opts.aenderungen === "function" ? opts.aenderungen(kvBasis) : (opts.aenderungen ?? []);
    if (liste.length > 0) {
      const angewendet = vpsAnwenden(teile, liste);
      details = angewendet.details;
      next.auftrag = angewendet.auftrag;
      next._image_attachment_ids = angewendet.bildIds;
    }
  }

  next.document_details = details;
  next.service_type = vpsArt;
  next._document_context = { paidCents, totalCents };
  const kvPreise =
    next.document_type === "KV"
      ? vpsErwarteteBetraege((next.preise && typeof next.preise === "object" ? next.preise : {}) as Record<string, unknown>, {
          gesamtCent: totalCents ?? null,
          bezahltCent: paidCents,
        })
      : null;
  const kv: KvJobBezug | null =
    next.document_type === "KV"
      ? {
          calculationVersionId: quotation?.calculationVersionId ?? null,
          priceCents: quotation ? (quotationTotalCents(quotation) ?? null) : null,
        }
      : null;
  const re: ReJobBezug | null =
    String(next.document_type ?? "").toUpperCase() === "RE" && quotation
      ? {
          istStunden: quotation.isVariable,
          pdfBetragCent: quotation.isVariable ? null : (quotationTotalCents(quotation) ?? null),
          angebotsStand: angebotsStandAus(quotation),
          firma: String(next.firma || "kottke"),
        }
      : null;
  return { params: next, kv, re, kvBasis, kvPreise, bildIds, inventarIds };
}

/**
 * Küchenblock: der KV-Dialog schickt Adresse, Termin und Standard-Leistungen; die Kalkulation hat
 * Maße, Etage und wer was macht ins Angebot geschrieben (Inhaber 19.11.). Adresse, Termin und
 * Notizen aus dem Dialog gewinnen, das Übrige aus dem Angebot, wenn es dort steht.
 */
export function kuecheZusammen(
  dialog: QuotationDocumentDetails["kitchen"],
  gespeichert: QuotationDocumentDetails["kitchen"]
): QuotationDocumentDetails["kitchen"] {
  if (!dialog) return gespeichert;
  if (!gespeichert) return dialog;
  return {
    ...dialog,
    ...gespeichert,
    address: dialog.address || gespeichert.address,
    date: dialog.date || gespeichert.date,
    notes: dialog.notes || gespeichert.notes,
    time: dialog.time || gespeichert.time,
    services: gespeichert.services ?? dialog.services,
    components: gespeichert.components?.length ? gespeichert.components : dialog.components,
  };
}

