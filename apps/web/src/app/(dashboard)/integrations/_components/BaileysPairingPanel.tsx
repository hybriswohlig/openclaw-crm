"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw, CheckCircle2, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  BAILEYS_STUCK_CONNECTING_MS,
  pairingDialogView,
  pairingRepairCall,
} from "@/lib/baileys-repair";

interface QrSnapshot {
  id: string;
  pairingStatus:
    | "idle"
    | "awaiting_qr"
    | "awaiting_code"
    | "connecting"
    | "connected"
    | "logged_out"
    | "error"
    | null;
  qrPayload: string | null;
  qrUpdatedAt: string | null;
  pairingCode: string | null;
  ownJid: string | null;
  lastSeenAt: string | null;
  lastDisconnectReason: string | null;
  isActive: boolean;
}

interface Props {
  accountId: string;
  /**
   * Re-pair of an existing row: POST /baileys/repair clears that account's
   * auth blob and then starts the bridge. A brand-new row only needs start.
   */
  resetSession?: boolean;
  /** Called once `pairingStatus === 'connected'`. */
  onConnected?: () => void;
}

/** How long a stale logged_out/error may sit before we treat it as terminal. */
const STALE_TERMINAL_MS = 20_000;

/**
 * Modal-content component that drives the Baileys QR pairing flow.
 *
 * Flow:
 *   1. POST /api/v1/integrations/baileys/start   (new row)
 *      or  /api/v1/integrations/baileys/repair  (existing logged-out row)
 *   2. Poll  /api/v1/integrations/baileys/qr     every 3s for pairing state.
 *   3. Render the QR string as a PNG via the `qrcode` package (dynamic
 *      import keeps it out of the SSR bundle). Pairing codes are shown when
 *      the bridge supplies one.
 *   4. Stop polling once status is 'connected', or 'logged_out' / 'error'
 *      after the bridge has actually moved (a leftover logged_out from
 *      before this attempt must not hide the QR).
 *   5. `connecting` with no QR for ~20s is a hung old session. Offer
 *      "Neu verbinden", which repairs only this accountId. Polling keeps
 *      going so a QR that does arrive still shows. `connected` never
 *      offers that repair.
 */
export function BaileysPairingPanel({
  accountId,
  resetSession = false,
  onConnected,
}: Props) {
  const [snapshot, setSnapshot] = useState<QrSnapshot | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [resetThisAttempt, setResetThisAttempt] = useState(resetSession);
  const stoppedPolling = useRef(false);
  const sawProgress = useRef(false);
  const pollStartedAt = useRef<number>(Date.now());
  const connectingSince = useRef<number | null>(null);
  const [, setStuckClock] = useState(0);

  useEffect(() => {
    setResetThisAttempt(resetSession);
  }, [resetSession, accountId]);

  useEffect(() => {
    let cancelled = false;
    stoppedPolling.current = false;
    sawProgress.current = false;
    pollStartedAt.current = Date.now();
    connectingSince.current = null;
    setSnapshot(null);
    setQrDataUrl(null);
    setStartError(null);
    setStarting(true);
    const call = resetThisAttempt
      ? pairingRepairCall(accountId)
      : {
          url: "/api/v1/integrations/baileys/start" as const,
          method: "POST" as const,
          body: { accountId },
        };
    (async () => {
      try {
        const res = await fetch(call.url, {
          method: call.method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(call.body),
        });
        if (!cancelled && !res.ok) {
          const j = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
          };
          setStartError(
            j.error?.message ?? "Bridge konnte nicht gestartet werden",
          );
        }
      } catch (err) {
        if (!cancelled) {
          setStartError(
            err instanceof Error
              ? err.message
              : "Netzwerkfehler beim Bridge-Start",
          );
        }
      } finally {
        if (!cancelled) setStarting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt, resetThisAttempt]);

  const fetchSnapshot = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/v1/integrations/baileys/qr?accountId=${encodeURIComponent(accountId)}`,
      );
      if (!res.ok) return;
      const data = (await res.json()) as QrSnapshot;
      setSnapshot(data);
      const status = data.pairingStatus;
      if (
        status === "awaiting_qr" ||
        status === "awaiting_code" ||
        status === "connecting" ||
        data.qrPayload ||
        data.pairingCode
      ) {
        sawProgress.current = true;
      }
      const elapsed = Date.now() - pollStartedAt.current;
      const staleTerminal =
        (status === "logged_out" || status === "error") &&
        !sawProgress.current &&
        elapsed < STALE_TERMINAL_MS;
      if (
        status === "connected" ||
        ((status === "logged_out" || status === "error") && !staleTerminal)
      ) {
        stoppedPolling.current = true;
      }
      if (status === "connected") onConnected?.();
    } catch {
      // network blip — try again on the next tick
    }
  }, [accountId, onConnected]);

  useEffect(() => {
    if (starting) return;
    void fetchSnapshot();
    const handle = setInterval(() => {
      if (stoppedPolling.current) return;
      void fetchSnapshot();
    }, 3000);
    return () => clearInterval(handle);
  }, [starting, fetchSnapshot, attempt]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!snapshot?.qrPayload) {
        setQrDataUrl(null);
        return;
      }
      try {
        const QRCode = (await import("qrcode")).default;
        const url = await QRCode.toDataURL(snapshot.qrPayload, {
          width: 280,
          margin: 1,
          errorCorrectionLevel: "M",
        });
        if (!cancelled) setQrDataUrl(url);
      } catch {
        if (!cancelled) setQrDataUrl(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [snapshot?.qrPayload]);

  function retry() {
    setResetThisAttempt(true);
    setAttempt((n) => n + 1);
  }

  const hungConnecting =
    !starting &&
    !startError &&
    snapshot?.pairingStatus === "connecting" &&
    !snapshot.qrPayload &&
    !snapshot.pairingCode &&
    !stoppedPolling.current;
  if (!hungConnecting) {
    connectingSince.current = null;
  } else if (connectingSince.current == null) {
    connectingSince.current = Date.now();
  }
  const connectingForMs =
    connectingSince.current == null ? 0 : Date.now() - connectingSince.current;

  useEffect(() => {
    if (connectingSince.current == null) return;
    const wait = Math.max(
      0,
      BAILEYS_STUCK_CONNECTING_MS - (Date.now() - connectingSince.current),
    );
    // A few extra milliseconds so the clock is past the threshold when the
    // timer fires. The 3s poll is the backstop if this runs early.
    const timer = setTimeout(() => setStuckClock((n) => n + 1), wait + 50);
    return () => clearTimeout(timer);
  }, [snapshot, starting, startError, attempt]);

  const view = pairingDialogView({
    accountId,
    starting,
    repairing: resetThisAttempt,
    startError,
    status: snapshot?.pairingStatus ?? null,
    qrPayload: snapshot?.qrPayload ?? null,
    pairingCode: snapshot?.pairingCode ?? null,
    elapsedMs: connectingForMs,
    terminal: stoppedPolling.current,
  });

  if (view.kind === "starting") {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground py-6">
        <Loader2 className="h-4 w-4 animate-spin" />
        {view.label}
      </div>
    );
  }

  if (view.kind === "start_error") {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
        <div className="flex items-center gap-2 font-medium">
          <AlertTriangle className="h-4 w-4" />
          Bridge-Start fehlgeschlagen
        </div>
        <p className="mt-1 text-xs">{view.message}</p>
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={retry}>
          {view.button}
        </Button>
      </div>
    );
  }

  if (view.kind === "connected") {
    return (
      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm">
        <div className="flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4" />
          Verbunden
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {snapshot?.ownJid
            ? `Eigene Nummer: ${snapshot.ownJid.replace(/@.*$/, "")}`
            : "Pairing erfolgreich abgeschlossen."}
        </p>
      </div>
    );
  }

  if (view.kind === "logged_out") {
    return (
      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
        <div className="flex items-center gap-2 font-medium text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4" />
          Gerät abgemeldet
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          Das verknüpfte Gerät wurde vom Telefon entfernt. Neu verbinden setzt
          nur diese Sitzung zurück und zeigt einen neuen QR-Code.
        </p>
        <Button type="button" size="sm" className="mt-3" onClick={retry}>
          {view.button}
        </Button>
      </div>
    );
  }

  if (view.kind === "bridge_error") {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
        <div className="flex items-center gap-2 font-medium">
          <AlertTriangle className="h-4 w-4" />
          Verbindungsfehler
        </div>
        <p className="mt-1 text-xs">
          {snapshot?.lastDisconnectReason ?? "Bridge meldet einen Fehler."}
        </p>
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={retry}>
          {view.button}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {resetThisAttempt && (
        <p className="text-xs text-muted-foreground">
          Dieser QR verbindet den bestehenden Kanal neu. Bestehende
          Unterhaltungen bleiben diesem Account zugeordnet.
        </p>
      )}
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <RefreshCw className="h-3.5 w-3.5 animate-spin" />
        {view.statusLabel}
      </div>
      {view.stuck && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
          <div className="flex items-center gap-2 font-medium text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4" />
            {view.stuck.title}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{view.stuck.body}</p>
          <Button type="button" size="sm" className="mt-3" onClick={retry}>
            {view.stuck.button}
          </Button>
        </div>
      )}

      {qrDataUrl ? (
        <div className="flex flex-col items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={qrDataUrl}
            alt="WhatsApp pairing QR"
            className="h-auto w-full max-w-[280px] rounded-lg border border-border bg-white p-2"
          />
          <ol className="text-xs text-muted-foreground space-y-1 list-decimal pl-5 self-stretch">
            <li>
              WhatsApp auf dem Telefon → <em>Einstellungen</em>
            </li>
            <li>
              <em>Verknüpfte Geräte</em> → <em>Gerät verknüpfen</em>
            </li>
            <li>QR-Code scannen.</li>
          </ol>
        </div>
      ) : snapshot?.pairingCode ? (
        <div className="rounded-lg border border-border bg-muted/30 p-4 text-center">
          <div className="text-xs text-muted-foreground mb-1">
            Pairing-Code
          </div>
          <div className="font-mono text-2xl tracking-widest break-all">
            {snapshot.pairingCode}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            WhatsApp → Verknüpfte Geräte → Gerät verknüpfen → Stattdessen mit
            Telefonnummer verknüpfen.
          </p>
        </div>
      ) : (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      )}
    </div>
  );
}
