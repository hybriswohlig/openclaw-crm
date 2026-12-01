// apps/web/src/components/GenerateDocumentDialog.tsx
//
// Modal that collects pricing fields the deal doesn't contain (Stundensatz vs.
// Pauschale, helpers, hours, deposit, discount) and kicks off the
// rechnungen-und-auftragsbestaetigungen skill via the global background job
// center. The dialog closes as soon as the job is started; progress and the
// finished PDF surface as a popup in the bottom-right tray, so the user can
// keep working anywhere in the app. Attaching the PDF to the deal happens in
// the tray too (store-as-document), independent of this dialog's lifetime.
//
// Optional "Sonderhinweis / Anweisung" lets the user mark invoices as already
// paid (cash/card/transfer) or free-text payment notes. Company master data,
// AGB and bank stammdaten are never changed by that path.
//
// Inputs come from the deal page — pass `dealData` already loaded by the
// surrounding page. The dialog does NOT re-fetch the deal.
"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useBackgroundJobs } from "@/components/background-jobs";
import { ausPortalLeistung, type PortalLeistung } from "@openclaw-crm/customer-portal-core";
import {
  KOTTKE_CRM_RENDERER_MESSAGE,
  showCrmRendererChoice,
} from "@/lib/kottke-crm-renderer";
import type { VpsPreise } from "@/lib/angebot-vorbelegung";
import { ADRESSE_RISIKO_TEXT } from "@/lib/kalkulation-p15";
import { auftragFuerLeistung, fehltFuerLeistung, listenLink } from "@/lib/kv-vorpruefung";
import { anpassungCent, type RechnungAnpassung } from "@/lib/geld";
import {
  restzahlungPruefen,
  type Restzahlung,
  type RestzahlungArt,
} from "@/lib/restzahlung";

export type Firma = "kottke" | "ceylan";

/** Rechnungsschritt der neuen Oberfläche: Rechnungsbetrag (mit Zeilen), Grund, Nachlass und Aufschlag. */
export interface RechnungAusSchritt {
  bruttoCent: number;
  abweichungGrund?: string;
  anpassungen?: RechnungAnpassung[];
}

function euroAnzeige(cent: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(cent / 100);
}
export type DocumentType = "KV" | "AB" | "RE";
/** Leistung im Dialog; „clearance_move“ wird als Umzug mit Entrümpelung gespeichert. */
export type ServiceType = PortalLeistung;
export type Preismodell = "stundensatz" | "pauschale";
/**
 * How the customer pays the Anzahlung. "bar" is collected on-site by the
 * crew; "bank_transfer" / "paypal" are routed through the customer portal's
 * payment section (girocode QR for the bank case, paypal.me URL for PayPal).
 */
export type AnzahlungMethod = "bar" | "bank_transfer" | "paypal";

export interface DealData {
  dealRecordId: string;
  firma: Firma;
  kunde: {
    vorname?: string;
    nachname: string;
    adresse?: string;
    email?: string;
  };
  auftrag: {
    strecke_von?: string;
    strecke_nach?: string;
    datum?: string; // YYYY-MM-DD
    volumen?: string;
    besonderheiten?: string;
  };
  serviceType?: ServiceType;
}

interface PauschalePosition {
  titel: string;
  betrag: number;
}

/**
 * Optional prefill from the Auftrags-Tab Kalkulator. When passed, the dialog
 * opens with these values pre-populated so the user only has to click "PDF
 * erstellen". The user can still tweak fields before generating.
 */
export interface PrefilledPreise {
  modell?: Preismodell;
  helferAnzahl?: number;
  stundenGeschaetzt?: number;
  helferRate?: number;
  transporterRate?: number;
  mindestStunden?: number;
  pauschalePositionen?: PauschalePosition[];
  pauschaleBetragCeylan?: number;
  anzahlungBar?: number;
  anzahlungMethod?: AnzahlungMethod;
  /** Gespeicherte Restzahlung am Angebot (`document_details.restzahlung`). */
  restzahlung?: Restzahlung;
  stammkundenrabatt?: boolean;
  /**
   * Quotation aus einer gesperrten Kalkulationsversion: beim KV zeigt der Dialog
   * genau diese Posten schreibgeschützt (der Server baut die Preise ohnehin aus
   * der Quotation). Ändern geht nur über die Kalkulation.
   */
  ausVersion?: { versionId: string; preise: VpsPreise };
  /**
   * F2 (Review N2): der VPS kann den Stunden-KV aus der Version nicht drucken
   * (nicht genau ein Transporter oder feste Zusatzposten). Die Meldung, mit der
   * der Server den VPS-Auftrag ablehnen würde. Mit CRM-Vorlage (Ceylan) stellt
   * der Dialog sie ein.
   */
  vpsNichtDruckbar?: string;
}

/**
 * Nummer der gesperrten Version zu ihrer ID. Die Versionsliste trägt keine IDs,
 * deshalb die neuesten gesperrten Versionen einzeln lesen (meist trifft die erste).
 */
async function versionsNummerSuchen(dealRecordId: string, versionId: string): Promise<number | null> {
  const basis = `/api/v1/deals/${dealRecordId}/calculation/versions`;
  const liste = await fetch(basis, { cache: "no-store" });
  if (!liste.ok) return null;
  const json = (await liste.json()) as { data?: { versionen?: Array<{ version: number; status: string }> } };
  const gesperrt = (json.data?.versionen ?? [])
    .filter((v) => v.status === "gesperrt")
    .map((v) => v.version)
    .sort((a, b) => b - a)
    .slice(0, 3);
  for (const nr of gesperrt) {
    const res = await fetch(`${basis}/${nr}`, { cache: "no-store" });
    if (!res.ok) continue;
    const v = (await res.json()) as { data?: { version?: { id?: string } } };
    if (v.data?.version?.id === versionId) return nr;
  }
  return null;
}

const euro = (betrag: number) =>
  betrag.toLocaleString("de-DE", { style: "currency", currency: "EUR" });

/** Posten der Version, wie der VPS sie druckt (nur lesen). */
function VersionsPosten({ preise, nummer }: { preise: VpsPreise; nummer: number | null }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm dark:border-gray-700 dark:bg-gray-800/50">
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-300">
        Preise kommen aus {nummer !== null ? `v${nummer}` : "der gesperrten Version"}. Ändern nur in der Kalkulation.
      </p>
      {preise.modell === "stundensatz" ? (
        <ul className="space-y-1">
          <li className="flex justify-between">
            <span>{preise.helfer_anzahl} Helfer je Stunde</span>
            <span>{euro(preise.stundensatz_helfer_eur)}</span>
          </li>
          <li className="flex justify-between">
            <span>Transporter je Stunde</span>
            <span>{euro(preise.stundensatz_transporter_eur)}</span>
          </li>
          <li className="flex justify-between text-gray-500">
            <span>Stunden geschätzt</span>
            <span>{preise.stunden_geschaetzt}</span>
          </li>
        </ul>
      ) : preise.pauschale_betrag !== undefined ? (
        <p className="flex justify-between">
          <span>Pauschalbetrag</span>
          <span>{euro(preise.pauschale_betrag)}</span>
        </p>
      ) : (
        <ul className="space-y-1">
          {(preise.pauschale_positionen ?? []).map((p, i) => (
            <li key={`${p.titel}-${i}`} className="flex justify-between gap-3">
              <span>{p.titel}</span>
              <span className="shrink-0">{euro(p.betrag)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface Props {
  open: boolean;
  onClose: () => void;
  documentType: DocumentType;
  deal: DealData;
  prefill?: PrefilledPreise;
  /** Nicht blockierende Hinweise aus der Vorprüfung (Umzugsgut, Preis). */
  hinweise?: Array<{ art: "umzugsgut" | "preis"; text: string }>;
  /** Sprungziele, die es in der aufrufenden Ansicht gibt. */
  ziele?: Array<"umzugsgut" | "preis">;
  onZiel?: (ziel: "umzugsgut" | "preis") => void;
  /**
   * Nur Rechnung (Plan 9): Betrag, Grund und Nachlass/Aufschlag aus dem Rechnungsschritt der Akte,
   * unverändert durchgereicht.
   */
  rechnung?: RechnungAusSchritt;
  /** Oben im Formular, von der neuen Oberfläche (Pakete-Zeile beim KV, kv-danach). */
  kopfZusatz?: ReactNode;
  /** KV trotz fehlender Belade- oder Entladeadresse, nach der Bestätigung im Dialog. */
  allowMissingAddress?: boolean;
}

export function GenerateDocumentDialog({
  open,
  onClose,
  documentType,
  deal,
  prefill,
  hinweise = [],
  ziele = [],
  onZiel,
  rechnung,
  kopfZusatz,
  allowMissingAddress = false,
}: Props) {
  const isKottke = deal.firma === "kottke";
  const [modell, setModell] = useState<Preismodell>(
    prefill?.modell ?? (isKottke ? "stundensatz" : "pauschale")
  );
  const [helferAnzahl, setHelferAnzahl] = useState(prefill?.helferAnzahl ?? 3);
  const [stundenGeschaetzt, setStundenGeschaetzt] = useState(
    prefill?.stundenGeschaetzt ?? 4
  );
  const [helferRate, setHelferRate] = useState(prefill?.helferRate ?? 35);
  const [transporterRate, setTransporterRate] = useState(
    prefill?.transporterRate ?? 25
  );
  const [mindestStunden, setMindestStunden] = useState(prefill?.mindestStunden ?? 3);
  const [pauschalePositionen, setPauschalePositionen] = useState<PauschalePosition[]>(
    prefill?.pauschalePositionen && prefill.pauschalePositionen.length > 0
      ? prefill.pauschalePositionen
      : [{ titel: "Möbeltransport", betrag: 0 }]
  );
  const [pauschaleBetragCeylan, setPauschaleBetragCeylan] = useState(
    prefill?.pauschaleBetragCeylan ?? 0
  );
  // Anzahlung amount + method. Method drives both the AB PDF wording (via
  // the skill payload) and how the customer portal renders the Anzahlung
  // instructions on Stage 1 (via quotations.payment_method_preference).
  const [anzahlungBetrag, setAnzahlungBetrag] = useState(prefill?.anzahlungBar ?? 0);
  const [anzahlungMethod, setAnzahlungMethod] = useState<AnzahlungMethod>(
    prefill?.anzahlungMethod ?? "bar"
  );
  // Restzahlung nach Abschluss (AGB Kottke § 4 Abs. 4): Standard, bar, Echtzeit, Teil bar + Echtzeit, auf Rechnung.
  const [restArt, setRestArt] = useState<RestzahlungArt | "standard">(
    prefill?.restzahlung?.art ?? "standard"
  );
  const [restBarEur, setRestBarEur] = useState(prefill?.restzahlung?.barEur ?? 0);
  // Nur eine bewusst geänderte Wahl wird gesendet: alte Einstiege ohne Vorbelegung
  // (DealDocumentActions, Zeitschätzung) überschreiben die gespeicherte sonst mit Standard.
  const [restGeaendert, setRestGeaendert] = useState(false);
  function restWaehlen(art: RestzahlungArt | "standard") {
    setRestArt(art);
    setRestGeaendert(true);
  }
  const [stammkundenrabatt, setStammkundenrabatt] = useState(
    prefill?.stammkundenrabatt ?? false
  );
  // Double-click guard + inline error for START failures (validation etc.).
  // Once the job is started, the dialog closes and the global tray takes over.
  const [submitting, setSubmitting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  // Optional free-text instruction for edge cases (e.g. already paid cash).
  // Never used to change company master data / AGB — only payment wording & status.
  const [showAnweisung, setShowAnweisung] = useState(false);
  const [anweisung, setAnweisung] = useState("");
  const [zahlungsstatus, setZahlungsstatus] = useState<"offen" | "bezahlt">(
    "offen"
  );
  const [zahlungsweg, setZahlungsweg] = useState<
    "bar" | "karte" | "bank_transfer" | "paypal" | null
  >(null);
  const [serviceType, setServiceType] = useState<ServiceType>(
    deal.serviceType ?? "move"
  );
  // Opt-in CRM template. Unchecked keeps the VPS job. Kann der VPS den Stunden-KV
  // nicht drucken (F2, Review N2), ist die CRM-Vorlage gleich eingestellt, wo es sie gibt.
  const [useCrmRenderer, setUseCrmRenderer] = useState(
    () => showCrmRendererChoice(deal.firma) && !!prefill?.vpsNichtDruckbar
  );
  const [intro, setIntro] = useState("");
  const [closing, setClosing] = useState("");
  const [remarks, setRemarks] = useState("");
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // Einbauort wie in der Kalkulation (Review 19.11.): Auszugsadresse, sonst Einzugsadresse.
  const [kitchenAddress, setKitchenAddress] = useState(
    deal.auftrag.strecke_von || deal.auftrag.strecke_nach || ""
  );
  const [cardAgreed, setCardAgreed] = useState(false);

  const { startDocumentJob } = useBackgroundJobs();
  const crmRendererChoice = showCrmRendererChoice(deal.firma);
  // Rechnung anpassen: Nachlass/Aufschlag druckt bei Ceylan nur die CRM-Vorlage (das alte Ceylan-Programm
  // auf dem Server kennt die Zeilen nicht). Kottke druckt sie auf dem Server.
  const anpassungen = documentType === "RE" ? rechnung?.anpassungen ?? [] : [];
  const nurCrmVorlage = anpassungen.length > 0 && crmRendererChoice;
  // Nur beim KV: AB und Rechnung rechnen mit Annahme bzw. eigenem Stand.
  const ausVersion = documentType === "KV" ? prefill?.ausVersion : undefined;
  const [versionsNummer, setVersionsNummer] = useState<number | null>(null);

  useEffect(() => {
    if (!crmRendererChoice) setUseCrmRenderer(false);
  }, [crmRendererChoice]);

  // Dasselbe, wenn die Vorbelegung erst nach dem ersten Rendern kommt oder der Dialog
  // erneut öffnet. Kottke hat keine CRM-Vorlage und sieht nur die Meldung.
  const vpsNichtDruckbar = prefill?.vpsNichtDruckbar ?? null;
  useEffect(() => {
    if (open && vpsNichtDruckbar && crmRendererChoice) setUseCrmRenderer(true);
  }, [open, vpsNichtDruckbar, crmRendererChoice]);
  useEffect(() => {
    if (open && nurCrmVorlage) setUseCrmRenderer(true);
  }, [open, nurCrmVorlage]);

  const versionId = ausVersion?.versionId ?? null;
  useEffect(() => {
    if (!open || !versionId) return;
    let aktuell = true;
    setVersionsNummer(null);
    versionsNummerSuchen(deal.dealRecordId, versionId)
      .then((nr) => {
        if (aktuell) setVersionsNummer(nr);
      })
      .catch(() => {});
    return () => {
      aktuell = false;
    };
  }, [open, versionId, deal.dealRecordId]);

  if (!open) return null;

  function buildPreise() {
    // Anzahlung block forwarded to every preismodell. anzahlung_bar_eur is
    // kept populated only when method=bar so the skill's existing branch
    // (which renders the cash-collection line on the AB PDF) still works.
    // anzahlung_zahlungsweg + anzahlung_betrag_eur are the new generalised
    // fields the skill can branch on for "Überweisung" / "PayPal" wording.
    const anzahlungBlock = {
      anzahlung_betrag_eur: anzahlungBetrag || 0,
      anzahlung_zahlungsweg: anzahlungMethod,
      anzahlung_bar_eur: anzahlungMethod === "bar" ? anzahlungBetrag || 0 : 0,
    };

    // Full-invoice payment status (RE as Quittung when already paid).
    const paymentExtra =
      zahlungsstatus === "bezahlt"
        ? {
            zahlungsstatus: "bezahlt" as const,
            zahlungsweg: zahlungsweg || ("bar" as const),
          }
        : zahlungsweg
          ? { zahlungsweg }
          : {};

    if (ausVersion) {
      return {
        ...ausVersion.preise,
        ...anzahlungBlock,
        ...(isKottke || documentType === "RE" ? {} : { stammkundenrabatt }),
        ...paymentExtra,
      };
    }
    if (!isKottke) {
      return {
        modell: "pauschale" as const,
        pauschale_betrag: pauschaleBetragCeylan,
        ...anzahlungBlock,
        // Bei der Rechnung gilt der Nachlass aus dem Rechnungsschritt (sonst wiche das PDF vom gespeicherten Betrag ab).
        ...(documentType === "RE" ? {} : { stammkundenrabatt }),
        ...paymentExtra,
      };
    }
    if (modell === "stundensatz") {
      return {
        modell: "stundensatz" as const,
        helfer_anzahl: helferAnzahl,
        stunden_geschaetzt: stundenGeschaetzt,
        stundensatz_helfer_eur: helferRate,
        stundensatz_transporter_eur: transporterRate,
        mindest_stunden: mindestStunden,
        ...anzahlungBlock,
        ...paymentExtra,
      };
    }
    return {
      modell: "pauschale" as const,
      pauschale_positionen: pauschalePositionen.filter((p) => p.titel && p.betrag > 0),
      ...anzahlungBlock,
      ...paymentExtra,
    };
  }

  /** null = Standard. Wirft bei ungültigem Baranteil oder Zahlungsziel. */
  function buildRestzahlung(): Restzahlung | null {
    if (restArt === "standard") return null;
    return restzahlungPruefen({ art: restArt, barEur: restBarEur });
  }

  function applyChip(
    status: "offen" | "bezahlt",
    weg: "bar" | "karte" | "bank_transfer" | "paypal" | null,
    text: string
  ) {
    setShowAnweisung(true);
    setZahlungsstatus(status);
    setZahlungsweg(weg);
    setAnweisung(text);
  }

  async function handleGenerate() {
    if (submitting) return;
    // Wechsel der Leistung im Dialog prüft neu (Review M4): ein Umzug braucht die Einzugsadresse.
    const fehlt = fehltFuerLeistung(serviceType, deal, kitchenAddress);
    if (fehlt.length > 0) {
      setStartError(`Für diese Leistung fehlt noch: ${fehlt.join(", ")}. Bitte in der Akte unter „Kunde und Adressen“ ergänzen.`);
      return;
    }
    // Nur Kottke (eigene AGB § 4 Abs. 4); Ceylan behält den Standardsatz.
    // Gesendet wird nur, was vom gespeicherten Stand abweicht: ein Klick auf die schon
    // gewählte Option darf die AB nach der Annahme nicht blockieren (409).
    let restzahlung: Restzahlung | null = null;
    let mitRestzahlung = isKottke && restGeaendert && (documentType === "AB" || documentType === "KV");
    if (mitRestzahlung) {
      try {
        restzahlung = buildRestzahlung();
      } catch (err) {
        setStartError(err instanceof Error ? err.message : "Restzahlung ist ungültig.");
        return;
      }
      mitRestzahlung = JSON.stringify(restzahlung) !== JSON.stringify(prefill?.restzahlung ?? null);
    }
    setSubmitting(true);
    setStartError(null);

    try {
      // Persist the Anzahlung choice on the quotation BEFORE the skill runs,
      // so that as soon as the customer opens the portal Stage 1 they see the
      // right payment instructions (girocode for bank, paypal.me URL for
      // PayPal, no payment block for cash). Best-effort: failure here doesn't
      // block PDF generation.
      // Eine geänderte Restzahlung muss am Angebot gespeichert sein, sonst wichen AB,
      // Portal und Rechnung vom PDF ab. Nach der Annahme ist sie festgelegt (409).
      if (mitRestzahlung) {
        let res: Response;
        try {
          res = await fetch(`/api/v1/deals/${deal.dealRecordId}/quotation/anzahlung`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...(anzahlungBetrag > 0
                ? {
                    depositRequiredCents: Math.round(anzahlungBetrag * 100),
                    paymentMethodPreference: anzahlungMethod === "bar" ? "cash" : anzahlungMethod,
                  }
                : {}),
              restzahlung,
            }),
          });
        } catch {
          throw new Error("Die Restzahlung konnte nicht gespeichert werden. Bitte noch einmal versuchen.");
        }
        if (!res.ok) {
          throw new Error(
            res.status === 409
              ? "Der KV ist schon angenommen, die Restzahlung gilt wie angenommen. Für eine Änderung zuerst die Annahme aufheben."
              : "Die Restzahlung konnte nicht gespeichert werden. Bitte die Angaben prüfen."
          );
        }
      } else if ((documentType === "AB" || documentType === "KV") && anzahlungBetrag > 0) {
        try {
          await fetch(
            `/api/v1/deals/${deal.dealRecordId}/quotation/anzahlung`,
            {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                depositRequiredCents: Math.round(anzahlungBetrag * 100),
                paymentMethodPreference:
                  anzahlungMethod === "bar" ? "cash" : anzahlungMethod,
              }),
            }
          );
        } catch {
          // Ignore — the PDF is the primary artefact, the portal sync can be
          // retried by re-opening the dialog.
        }
      }

      // Forward image attachments from the Lead (apartment photos etc.) so the
      // headless skill can use them as visual context for volume / floors /
      // besonderheiten. Failures are non-fatal — generation still proceeds
      // without images.
      let imageIds: string[] = [];
      try {
        const res = await fetch(`/api/v1/deals/${deal.dealRecordId}/attachments`);
        if (res.ok) {
          const json = (await res.json()) as {
            data?: { id: string; mimeType: string; customerVisible?: boolean }[];
          };
          imageIds = (json.data ?? [])
            .filter((a) => a.mimeType.startsWith("image/") && a.customerVisible !== false)
            .map((a) => a.id);
        }
      } catch {
        // ignore — skill runs without images
      }

      const kundeName = [deal.kunde.vorname, deal.kunde.nachname]
        .filter(Boolean)
        .join(" ");
      const trimmedAnweisung = anweisung.trim();
      if ((useCrmRenderer || nurCrmVorlage) && crmRendererChoice) {
        const res = await fetch(
          `/api/v1/deals/${deal.dealRecordId}/documents/render`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              renderer: "crm",
              documentType,
              copy: copyPayload(),
              notifyCustomer: false,
              ...(documentType === "KV" && allowMissingAddress
                ? { allowMissingAddress: true, reason: ADRESSE_RISIKO_TEXT }
                : {}),
              ...(documentType === "RE" && rechnung ? { rechnung } : {}),
            }),
          }
        );
        const json = (await res.json().catch(() => ({}))) as {
          error?: { message?: string } | string;
        };
        if (!res.ok) {
          const message =
            typeof json.error === "string"
              ? json.error
              : json.error?.message || "CRM-Vorlage konnte nicht erzeugt werden.";
          throw new Error(message);
        }
        window.dispatchEvent(
          new CustomEvent("crm-deal-document-stored", { detail: deal.dealRecordId })
        );
        handleClose();
        return;
      }
      await startDocumentJob({
        skill: "rechnungen-und-auftragsbestaetigungen",
        params: {
          firma: deal.firma,
          document_type: documentType,
          ...(documentType === "KV" && allowMissingAddress
            ? {
                allowMissingAddress: true,
                reason: ADRESSE_RISIKO_TEXT,
              }
            : {}),
          kunde: deal.kunde,
          auftrag: auftragFuerLeistung(deal.auftrag, serviceType),
          preise: buildPreise(),
          ...(trimmedAnweisung ? { anweisung: trimmedAnweisung } : {}),
          service_type: ausPortalLeistung(serviceType).serviceType,
          document_details: {
            serviceType: ausPortalLeistung(serviceType).serviceType,
            mitEntruempelung: ausPortalLeistung(serviceType).mitEntruempelung,
            cardAgreed,
            ...(mitRestzahlung ? { restzahlung } : {}),
            ...(serviceType === "kitchen_installation"
              ? {
                  kitchen: {
                    address: kitchenAddress || deal.auftrag.strecke_von || deal.auftrag.strecke_nach,
                    date: deal.auftrag.datum,
                    notes: deal.auftrag.besonderheiten,
                    services: {
                      installation: { owner: "company" },
                      oldKitchenDismantling: { owner: "none" },
                      delivery: { owner: "company" },
                      worktop: { owner: "none" },
                      appliances: { owner: "none" },
                      connections: { owner: "none" },
                      packagingRemoval: { owner: "none" },
                      disposal: { owner: "none" },
                    },
                    components: [],
                  },
                }
              : {}),
          },
          _deal_record_id: deal.dealRecordId,
          _image_attachment_ids: imageIds,
          ...(documentType === "RE" && rechnung ? { _rechnung: rechnung } : {}),
        },
        dealRecordId: deal.dealRecordId,
        label: kundeName || "Lead",
        docType: documentType,
      });

      // Job is running in the background; the tray takes over from here.
      handleClose();
    } catch (e) {
      setStartError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  function copyPayload() {
    const introText = intro.trim();
    const closingText = closing.trim();
    const remarksText = remarks.trim();
    if (!introText && !closingText && !remarksText) return undefined;
    return {
      ...(introText ? { intro: introText } : {}),
      ...(closingText ? { closing: closingText } : {}),
      ...(remarksText ? { remarks: remarksText } : {}),
    };
  }

  async function handlePreview(format: "html" | "pdf") {
    setPreviewing(true);
    setStartError(null);
    try {
      const res = await fetch(
        `/api/v1/deals/${deal.dealRecordId}/documents/preview`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            documentType,
            format,
            copy: copyPayload(),
            ...(documentType === "RE" && rechnung ? { rechnung } : {}),
          }),
        }
      );
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as {
          error?: { message?: string } | string;
        };
        const message =
          typeof json.error === "string"
            ? json.error
            : json.error?.message || "Vorschau fehlgeschlagen.";
        throw new Error(message);
      }
      if (format === "pdf") {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        window.open(url, "_blank", "noopener");
        return;
      }
      setPreviewHtml(await res.text());
    } catch (e) {
      setStartError((e as Error).message);
    } finally {
      setPreviewing(false);
    }
  }

  function handleClose() {
    setStartError(null);
    setPreviewHtml(null);
    onClose();
  }

  return (
    // iPhone Safari: 100vh is the large viewport and runs under the floating
    // toolbar, and this overlay did not scroll. Cap the sheet with svh/dvh,
    // scroll only the form body, and keep the actions in a sticky footer with
    // room for the home indicator and the toolbar (same 104px reserve as the
    // mobile shell). Do not lock document scrolling — on iOS that blocks the
    // inner scroller.
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 lg:items-center lg:p-4">
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[min(100dvh,100svh)] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-xl lg:max-h-[min(92dvh,92svh)] lg:rounded-lg dark:bg-gray-900"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 px-6 pt-[max(1.25rem,env(safe-area-inset-top))] pb-4">
          <div>
            <h2 className="text-lg font-semibold">
              {documentType === "KV"
                ? "Kostenvoranschlag"
                : documentType === "AB"
                  ? "Auftragsbestätigung"
                  : "Rechnung"}{" "}
              erstellen
            </h2>
            <p className="text-sm text-gray-500">
              {deal.firma === "kottke" ? "Kottke Entrümpelung & Umzüge" : "Ceylan Umzüge"} ·{" "}
              {deal.kunde.vorname} {deal.kunde.nachname}
            </p>
          </div>
          <button onClick={handleClose} className="text-gray-400 hover:text-gray-600">
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain px-6 pb-4">
        {kopfZusatz}
        {hinweise.length > 0 && (
          <div className="mb-4 space-y-2">
            {hinweise.map((h) => (
              <div
                key={h.art}
                className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-950 dark:bg-amber-950/30 dark:text-amber-100"
              >
                {h.text}
                {onZiel && ziele.includes(h.art) && (
                  <button
                    type="button"
                    onClick={() => onZiel(h.art)}
                    className="ml-1 font-medium underline underline-offset-2"
                  >
                    {h.art === "umzugsgut" ? listenLink(serviceType) : "Kalkulation öffnen"}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="space-y-4">
          {documentType !== "RE" && (
            <div className="space-y-2">
              <h3 className="text-sm font-medium">Leistung</h3>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={serviceType === "move"}
                    onChange={() => setServiceType("move")}
                  />
                  Umzug
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={serviceType === "kitchen_installation"}
                    onChange={() => setServiceType("kitchen_installation")}
                  />
                  Kücheneinbau
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={serviceType === "clearance"}
                    onChange={() => setServiceType("clearance")}
                  />
                  Entrümpelung
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={serviceType === "clearance_move"}
                    onChange={() => setServiceType("clearance_move")}
                  />
                  Entrümpelung + Umzug
                </label>
              </div>
              {serviceType === "kitchen_installation" && (
                <label className="block text-sm">
                  Einbauadresse
                  <input
                    className="mt-1 w-full rounded border px-2 py-1.5"
                    value={kitchenAddress}
                    onChange={(e) => setKitchenAddress(e.target.value)}
                    placeholder="Straße, PLZ Ort"
                  />
                </label>
              )}
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={cardAgreed}
                  onChange={(e) => setCardAgreed(e.target.checked)}
                />
                Kartenzahlung vorab vereinbart
              </label>
            </div>
          )}
          <h3 className="text-sm font-medium">Preise</h3>

          {documentType === "RE" && rechnung && anpassungen.length > 0 && (
            <div className="rounded-md bg-gray-50 px-3 py-2 text-sm dark:bg-gray-800">
              <p className="font-medium">Aus dem Rechnungsschritt</p>
              <ul className="mt-1 space-y-0.5">
                {anpassungen.map((a) => (
                  <li key={a.art} className="flex justify-between gap-3">
                    <span>{a.bezeichnung}</span>
                    <span className="tabular-nums">{euroAnzeige(anpassungCent(a))}</span>
                  </li>
                ))}
                <li className="flex justify-between gap-3 font-medium">
                  <span>Rechnungsbetrag</span>
                  <span className="tabular-nums">{euroAnzeige(rechnung.bruttoCent)}</span>
                </li>
              </ul>
              {nurCrmVorlage && (
                <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">
                  Mit Nachlass oder Aufschlag speichert Ceylan über die CRM-Vorlage.
                </p>
              )}
            </div>
          )}

          {ausVersion && <VersionsPosten preise={ausVersion.preise} nummer={versionsNummer} />}

          {!ausVersion && isKottke && (
            <div className="flex gap-4">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  checked={modell === "stundensatz"}
                  onChange={() => setModell("stundensatz")}
                />
                Stundensatz
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  checked={modell === "pauschale"}
                  onChange={() => setModell("pauschale")}
                />
                Pauschale
              </label>
            </div>
          )}

          {!ausVersion && isKottke && modell === "stundensatz" && (
            <div className="grid grid-cols-2 gap-3">
              <NumberField
                label="Helfer-Anzahl"
                value={helferAnzahl}
                onChange={setHelferAnzahl}
              />
              <NumberField
                label="Stunden (geschätzt)"
                value={stundenGeschaetzt}
                onChange={setStundenGeschaetzt}
                step={0.5}
              />
            </div>
          )}

          {!ausVersion && isKottke && modell === "pauschale" && (
            <PauschalePositionsEditor
              value={pauschalePositionen}
              onChange={setPauschalePositionen}
            />
          )}

          {!ausVersion && !isKottke && (
            <NumberField
              label="Pauschalbetrag (€)"
              value={pauschaleBetragCeylan}
              onChange={setPauschaleBetragCeylan}
              step={50}
            />
          )}

          {/* ── Anzahlung block ──────────────────────────────────────── */}
          <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
            <div className="grid grid-cols-2 gap-3">
              <NumberField
                label="Anzahlung (€)"
                value={anzahlungBetrag}
                onChange={setAnzahlungBetrag}
                step={10}
              />
              {!isKottke && documentType !== "RE" && (
                <label className="flex items-center gap-2 self-end pb-1 text-sm">
                  <input
                    type="checkbox"
                    checked={stammkundenrabatt}
                    onChange={(e) =>
                      setStammkundenrabatt(e.target.checked)
                    }
                  />
                  Stammkundenrabatt (3% Skonto)
                </label>
              )}
            </div>

            {anzahlungBetrag > 0 && (
              <fieldset className="mt-3">
                <legend className="text-xs uppercase tracking-wide text-gray-500">
                  Zahlungsweg für die Anzahlung
                </legend>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  <AnzahlungRadio
                    label="Bar"
                    hint="Crew kassiert vor Ort"
                    checked={anzahlungMethod === "bar"}
                    onChange={() => setAnzahlungMethod("bar")}
                  />
                  <AnzahlungRadio
                    label="Überweisung"
                    hint="Kunde sieht IBAN + Girocode"
                    checked={anzahlungMethod === "bank_transfer"}
                    onChange={() => setAnzahlungMethod("bank_transfer")}
                  />
                  <AnzahlungRadio
                    label="PayPal"
                    hint="paypal.me-Link"
                    checked={anzahlungMethod === "paypal"}
                    onChange={() => setAnzahlungMethod("paypal")}
                  />
                </div>
                <p className="mt-2 text-[11px] leading-relaxed text-gray-500">
                  {anzahlungMethod === "bar"
                    ? "Wird auf der AB als Barzahlung am Umzugstag vermerkt."
                    : anzahlungMethod === "bank_transfer"
                      ? "Der Kunde sieht im Status-Portal sofort IBAN, BIC und einen Girocode-QR zur Überweisung."
                      : "Der Kunde sieht im Status-Portal einen paypal.me-Link mit dem Betrag vorausgefüllt."}
                </p>
              </fieldset>
            )}
          </div>

          {/* ── Restzahlung nach Abschluss (KV/AB) ─────────────────────── */}
          {isKottke && (documentType === "KV" || documentType === "AB") && (
            <fieldset className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <legend className="px-1 text-sm font-medium">Restzahlung nach Abschluss</legend>
              <div className="grid grid-cols-3 gap-2">
                <AnzahlungRadio
                  label="Standard"
                  hint="Bar oder Echtzeit, Kunde wählt"
                  checked={restArt === "standard"}
                  onChange={() => restWaehlen("standard")}
                />
                <AnzahlungRadio
                  label="Bar"
                  hint="Crew kassiert alles"
                  checked={restArt === "bar"}
                  onChange={() => restWaehlen("bar")}
                />
                <AnzahlungRadio
                  label="Echtzeitüberweisung"
                  hint="Gutschrift vor Abfahrt"
                  checked={restArt === "echtzeit"}
                  onChange={() => restWaehlen("echtzeit")}
                />
                <AnzahlungRadio
                  label="Teil bar + Echtzeit"
                  hint="Baranteil festlegen"
                  checked={restArt === "bar_echtzeit"}
                  onChange={() => restWaehlen("bar_echtzeit")}
                />
              </div>
              {restArt === "bar_echtzeit" && (
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <NumberField
                    label="Davon bar (€)"
                    value={restBarEur}
                    onChange={(v) => {
                      setRestBarEur(v);
                      setRestGeaendert(true);
                    }}
                    step={50}
                  />
                </div>
              )}
              <p className="mt-2 text-[11px] leading-relaxed text-gray-500">
                {restzahlungHinweis(restArt, serviceType === "move" || serviceType === "clearance_move")}
                {restGeaendert ? "" : " Ohne Klick bleibt die am Angebot gespeicherte Wahl."}
              </p>
            </fieldset>
          )}

          {/* Optional free-text / chips: special payment cases (e.g. RE already paid) */}
          <div className="rounded border border-dashed border-gray-300 p-3 dark:border-gray-600">
            <button
              type="button"
              onClick={() => setShowAnweisung((v) => !v)}
              className="flex w-full items-center justify-between text-left text-sm font-medium"
            >
              <span>
                Sonderhinweis / Anweisung{" "}
                <span className="font-normal text-gray-500">(optional)</span>
              </span>
              <span className="text-gray-400">{showAnweisung ? "▾" : "▸"}</span>
            </button>
            {showAnweisung && (
              <div className="mt-3 space-y-3">
                <p className="text-xs text-gray-500">
                  z. B. wenn der Kunde schon bar gezahlt hat und eine Rechnung
                  als Quittung braucht. Firma, AGB und Bankstammdaten werden
                  nie geändert — nur Zahlungsstatus und Formulierungen.
                </p>
                <div className="flex flex-wrap gap-2">
                  <ChipButton
                    active={zahlungsstatus === "bezahlt" && zahlungsweg === "bar"}
                    onClick={() =>
                      applyChip(
                        "bezahlt",
                        "bar",
                        "Kunde hat den gesamten Betrag bereits bar bezahlt. Rechnung als Quittung ohne offene Zahlung / Überweisungsaufforderung ausstellen."
                      )
                    }
                  >
                    Bereits bar bezahlt
                  </ChipButton>
                  <ChipButton
                    active={zahlungsstatus === "bezahlt" && zahlungsweg === "karte"}
                    onClick={() =>
                      applyChip(
                        "bezahlt",
                        "karte",
                        "Kunde hat den gesamten Betrag bereits per Karte bezahlt. Rechnung als Quittung ohne offene Zahlung ausstellen."
                      )
                    }
                  >
                    Bereits per Karte
                  </ChipButton>
                  <ChipButton
                    active={
                      zahlungsstatus === "bezahlt" &&
                      zahlungsweg === "bank_transfer"
                    }
                    onClick={() =>
                      applyChip(
                        "bezahlt",
                        "bank_transfer",
                        "Kunde hat den gesamten Betrag bereits per Überweisung bezahlt. Rechnung als Quittung, kein offener Betrag."
                      )
                    }
                  >
                    Bereits überwiesen
                  </ChipButton>
                  <ChipButton
                    active={zahlungsstatus === "offen" && !anweisung}
                    onClick={() => {
                      setZahlungsstatus("offen");
                      setZahlungsweg(null);
                      setAnweisung("");
                    }}
                  >
                    Zurücksetzen
                  </ChipButton>
                </div>
                <label className="block text-sm">
                  <span className="text-gray-600">Freitext-Anweisung</span>
                  <textarea
                    value={anweisung}
                    onChange={(e) => setAnweisung(e.target.value)}
                    rows={3}
                    placeholder='z. B. „Kunde hat gestern bar bezahlt, bitte Quittungs-Rechnung ohne Überweisungsaufforderung.“'
                    className="mt-1 w-full rounded border px-2 py-1.5 text-sm"
                  />
                </label>
                {zahlungsstatus === "bezahlt" && (
                  <p className="text-xs text-green-700 dark:text-green-300">
                    ✓ Status: vollständig bezahlt
                    {zahlungsweg ? ` (${zahlungsweg})` : ""} — PDF ohne
                    offene Zahlung
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="rounded border border-dashed border-gray-300 p-3 dark:border-gray-600">
            {vpsNichtDruckbar && !(crmRendererChoice && useCrmRenderer) && (
              <p className="mb-2 rounded bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-900/20 dark:text-amber-200">
                {vpsNichtDruckbar}
              </p>
            )}
            {vpsNichtDruckbar && crmRendererChoice && useCrmRenderer && (
              <p className="mb-2 text-xs text-gray-600 dark:text-gray-300">
                Der bisherige Server kann diesen Stunden-KV nicht drucken. Darum ist die CRM-Vorlage eingestellt.
              </p>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={crmRendererChoice && useCrmRenderer}
                disabled={!crmRendererChoice || nurCrmVorlage}
                onChange={(e) => {
                  if (!crmRendererChoice || nurCrmVorlage) return;
                  setUseCrmRenderer(e.target.checked);
                }}
              />
              <span>
                <span className="font-medium">Mit CRM-Vorlage speichern</span>
                <span className="mt-1 block text-xs text-gray-500">
                  {crmRendererChoice
                    ? "Standard bleibt der bisherige Server. Ist das angehakt, erzeugt das CRM das PDF selbst. Preise, Anzahlung, Gültigkeit und Zahlungsart kommen aus dem gespeicherten Angebot, nicht aus den Feldern oben. Interne Notizen erscheinen nicht. Es geht keine Nachricht an den Kunden."
                    : KOTTKE_CRM_RENDERER_MESSAGE}
                </span>
              </span>
            </label>
            {crmRendererChoice && <div className="mt-3 space-y-2">
              <label className="block text-sm">
                <span className="text-gray-600">Einleitung (optional)</span>
                <textarea
                  value={intro}
                  onChange={(e) => setIntro(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded border px-2 py-1.5 text-sm"
                />
              </label>
              <label className="block text-sm">
                <span className="text-gray-600">Hinweise (optional)</span>
                <textarea
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded border px-2 py-1.5 text-sm"
                />
              </label>
              <label className="block text-sm">
                <span className="text-gray-600">Schluss (optional)</span>
                <textarea
                  value={closing}
                  onChange={(e) => setClosing(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded border px-2 py-1.5 text-sm"
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handlePreview("html")}
                  disabled={previewing}
                  className="rounded border px-3 py-1.5 text-xs"
                >
                  {previewing ? "Vorschau…" : "HTML-Vorschau"}
                </button>
                <button
                  type="button"
                  onClick={() => handlePreview("pdf")}
                  disabled={previewing}
                  className="rounded border px-3 py-1.5 text-xs"
                >
                  PDF-Vorschau
                </button>
              </div>
            </div>}
          </div>

          {startError && (
            <div className="rounded bg-red-50 p-3 text-sm text-red-900 dark:bg-red-900/20 dark:text-red-200">
              Start fehlgeschlagen: {startError}
            </div>
          )}

          <p className="text-xs text-gray-500">
            {useCrmRenderer
              ? "Die CRM-Vorlage wird sofort gespeichert. Der Kunde wird nicht benachrichtigt."
              : "Das PDF wird im Hintergrund erstellt (normalerweise unter 30 Sekunden). Sie können währenddessen weiterarbeiten; unten rechts erscheint eine Meldung, sobald es fertig ist und am Lead hängt."}
          </p>

        </div>
        </div>
        <div className="sticky bottom-0 z-10 shrink-0 border-t border-gray-200 bg-white px-6 pt-3 pb-[calc(env(safe-area-inset-bottom)+104px)] dark:border-gray-700 dark:bg-gray-900 lg:pb-4">
          <div className="flex justify-end gap-2">
            <button onClick={handleClose} className="rounded border px-4 py-2 text-sm">
              Abbrechen
            </button>
            <button
              onClick={handleGenerate}
              disabled={submitting}
              className="rounded bg-blue-600 px-4 py-2 text-sm text-white disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? "Wird gestartet…"
                : useCrmRenderer
                  ? "Mit CRM-Vorlage speichern"
                  : "PDF erstellen"}
            </button>
          </div>
        </div>
      </div>
      {previewHtml && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/60 lg:items-center lg:p-4">
          <div className="flex h-[min(100dvh,100svh)] w-full max-w-4xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-xl lg:h-[min(92dvh,92svh)] lg:rounded-lg">
            <div className="flex shrink-0 items-center justify-between border-b px-4 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
              <p className="text-sm font-medium">Vorschau der CRM-Vorlage</p>
              <button
                type="button"
                onClick={() => setPreviewHtml(null)}
                className="text-sm text-gray-500"
              >
                Schließen
              </button>
            </div>
            <iframe title="Dokumentvorschau" className="min-h-0 w-full flex-1 bg-white" srcDoc={previewHtml} />
            <div className="h-[calc(env(safe-area-inset-bottom)+104px)] shrink-0 lg:hidden" />
          </div>
        </div>
      )}
    </div>
  );
}

// ─── tiny field components ──────────────────────────────────────────────────

/**
 * Live mm:ss counter since mount. Honest feedback while a job runs.
 */
export function ElapsedTimer() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const mm = Math.floor(seconds / 60);
  const ss = String(seconds % 60).padStart(2, "0");
  return (
    <span>
      {mm}:{ss} min
    </span>
  );
}

function ChipButton({
  children,
  onClick,
  active,
}: {
  children: ReactNode;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        active
          ? "rounded-full bg-blue-600 px-3 py-1 text-xs text-white"
          : "rounded-full border px-3 py-1 text-xs text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-gray-800"
      }
    >
      {children}
    </button>
  );
}

function NumberField({
  label,
  value,
  onChange,
  step = 1,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  step?: number;
}) {
  return (
    <label className="text-sm">
      <span className="block text-gray-600">{label}</span>
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        step={step}
        className="mt-1 w-full rounded border px-2 py-1"
      />
    </label>
  );
}

function restzahlungHinweis(art: RestzahlungArt | "standard", umzug: boolean): string {
  const gut = umzug ? " Bis dahin darf das Umzugsgut im Fahrzeug bleiben (AGB § 7)." : "";
  switch (art) {
    case "bar":
      return `Der ganze Restbetrag wird bar an die Crew gezahlt${umzug ? ", auf Verlangen vor dem Entladen der letzten Teile" : " direkt nach Abschluss"}.${gut}`;
    case "echtzeit":
      return `Restbetrag per Echtzeitüberweisung, solange die Crew vor Ort ist. Es zählt die Gutschrift auf dem Konto, ein Screenshot der Bank-App reicht nicht.${gut}`;
    case "bar_echtzeit":
      return `Der Baranteil geht direkt an die Crew, der Rest per Echtzeitüberweisung. Den Baranteil kleiner als den Restbetrag wählen, sonst gilt alles bar.${gut}`;
    default:
      return umzug
        ? "Restbetrag bei Ablieferung, auf Verlangen vor dem Entladen der letzten Teile, bar oder per Echtzeitüberweisung (AGB § 4)."
        : "Restbetrag direkt nach Abschluss, bar oder per Echtzeitüberweisung (AGB § 4).";
  }
}

function AnzahlungRadio({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onChange}
      aria-pressed={checked}
      className={
        "flex flex-col items-start gap-0.5 rounded-md border px-3 py-2 text-left text-xs transition " +
        (checked
          ? "border-blue-500 bg-blue-50 text-blue-900 dark:border-blue-400 dark:bg-blue-950/40 dark:text-blue-100"
          : "border-gray-300 bg-white text-gray-700 hover:border-gray-400 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200")
      }
    >
      <span className="font-medium">{label}</span>
      <span className="text-[10px] text-gray-500 dark:text-gray-400">
        {hint}
      </span>
    </button>
  );
}

function PauschalePositionsEditor({
  value,
  onChange,
}: {
  value: PauschalePosition[];
  onChange: (v: PauschalePosition[]) => void;
}) {
  function update(i: number, patch: Partial<PauschalePosition>) {
    onChange(value.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  }
  function add() {
    onChange([...value, { titel: "", betrag: 0 }]);
  }
  function remove(i: number) {
    onChange(value.filter((_, idx) => idx !== i));
  }
  return (
    <div className="space-y-2">
      <div className="text-sm text-gray-600">Pauschale Positionen</div>
      {value.map((p, i) => (
        <div key={i} className="flex gap-2">
          <input
            type="text"
            value={p.titel}
            onChange={(e) => update(i, { titel: e.target.value })}
            placeholder="Titel"
            className="flex-1 rounded border px-2 py-1 text-sm"
          />
          <input
            type="number"
            value={p.betrag}
            onChange={(e) => update(i, { betrag: Number(e.target.value) })}
            placeholder="€"
            className="w-28 rounded border px-2 py-1 text-sm"
          />
          <button
            onClick={() => remove(i)}
            className="rounded border px-2 text-sm text-gray-500 hover:bg-gray-50"
            type="button"
          >
            ✕
          </button>
        </div>
      ))}
      <button
        onClick={add}
        className="text-sm text-blue-600 hover:underline"
        type="button"
      >
        + Position hinzufügen
      </button>
    </div>
  );
}
