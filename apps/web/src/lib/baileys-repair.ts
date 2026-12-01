/**
 * Re-pair an existing in-house Baileys channel account without minting a
 * second row. Conversations stay on the same channel_accounts id.
 *
 * The banner link used to be a plain `/integrations` href. On that page the
 * App Router treats the click as a same-route navigation and does nothing,
 * which is why "Jetzt verbinden" was a no-op on the iPhone.
 */

export const BAILEYS_REPAIR_QUERY = "baileysRepair";
/** Several accounts are down: scroll the channel list instead of picking one. */
export const BAILEYS_REPAIR_LIST = "list";
export const BAILEYS_REPAIR_EVENT = "kottke:baileys-repair";
export const KANAL_ACCOUNTS_ANCHOR = "kanal-accounts";

/**
 * Fallback when the bridge has no POST /accounts/:id/reset (404, old
 * process). The auth adapter debounces 500ms, and a PUT already on the
 * wire can still finish after a short wait. Three seconds lets that write
 * land before the blob is deleted; the route deletes once more immediately
 * before /start. Kept out of the route module: Next.js only allows HTTP
 * handlers and route config to be exported from route.ts.
 */
export const BAILEYS_REPAIR_FLUSH_WAIT_MS = 3_000;

/**
 * How long `connecting` may sit with no QR before it is a hung resume of
 * an old session, not a scan the operator is looking at. The dialog uses
 * the same window before it offers "Neu verbinden".
 */
export const BAILEYS_STUCK_CONNECTING_MS = 20_000;

export const BAILEYS_STUCK_SESSION_COPY = {
  title: "Alte Sitzung hängt",
  body: "Die alte Sitzung hängt und es kommt kein QR-Code. Neu verbinden setzt nur dieses Konto zurück und zeigt einen neuen QR-Code.",
  button: "Neu verbinden",
} as const;

/** Encrypted Baileys auth blob in workspace_settings. One key per account. */
export function baileysAuthStateKey(accountId: string): string {
  return `baileys.auth_state.${accountId}`;
}

export interface BaileysRepairAccount {
  id: string;
  channelType: string;
  baileysBridgeProvider: string | null;
  isActive: boolean;
  baileysPairingStatus: string | null;
  /** Omitted when the caller has not loaded the column. Null means no QR. */
  baileysQrPayload?: string | null;
  /** When the bridge last wrote this pairing status. */
  baileysLastSeenAt?: string | Date | null;
}

/** In-house Baileys row that is not currently active and connected. */
export function isInhouseBaileysDown(acc: BaileysRepairAccount): boolean {
  return (
    acc.channelType === "whatsapp" &&
    acc.baileysBridgeProvider === "inhouse" &&
    !(acc.isActive && acc.baileysPairingStatus === "connected")
  );
}

/**
 * `repair` clears this account's auth blob so the bridge prints a fresh QR.
 * `resume` only restarts the socket (in-progress scan, or a voluntary stop
 * that left a still-valid session). `null` means the row is healthy.
 */
export type BaileysRepairMode = "repair" | "resume";

const LIVE_SCAN = new Set(["awaiting_qr", "awaiting_code"]);

function seenAtMs(value: string | Date | null | undefined): number | null {
  if (value == null || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * `connecting` with no QR is a resume of stored creds. Past the timeout it
 * is not a scan we must leave alone — start() is a no-op while the bridge
 * stays in that state, so the row has to be repaired.
 * A missing `baileysQrPayload` field means the caller does not know; keep
 * the old "don't wipe" answer in that case.
 */
export function connectingWithoutQrIsStale(
  acc: BaileysRepairAccount,
  nowMs: number,
  timeoutMs = BAILEYS_STUCK_CONNECTING_MS,
): boolean {
  if (acc.baileysPairingStatus !== "connecting") return false;
  if (!Object.prototype.hasOwnProperty.call(acc, "baileysQrPayload")) return false;
  if (acc.baileysQrPayload) return false;
  const seen = seenAtMs(acc.baileysLastSeenAt);
  if (seen == null) return false;
  return nowMs - seen >= timeoutMs;
}

export function baileysRepairMode(
  acc: BaileysRepairAccount,
  now: Date = new Date(),
): BaileysRepairMode | null {
  if (acc.channelType !== "whatsapp" || acc.baileysBridgeProvider !== "inhouse") {
    return null;
  }
  if (acc.isActive && acc.baileysPairingStatus === "connected") return null;
  // A QR or pairing code already on screen must not be wiped.
  if (acc.isActive && acc.baileysPairingStatus && LIVE_SCAN.has(acc.baileysPairingStatus)) {
    return "resume";
  }
  if (acc.isActive && acc.baileysPairingStatus === "connecting") {
    if (connectingWithoutQrIsStale(acc, now.getTime())) return "repair";
    return "resume";
  }
  // Voluntary "Trennen" leaves status=connected and isActive=false. The
  // session is still valid; restart it instead of forcing a new QR.
  if (!acc.isActive && acc.baileysPairingStatus === "connected") return "resume";
  // logged_out, idle, error, null, or inactive without a live session.
  return "repair";
}

export interface PairingRepairCall {
  url: "/api/v1/integrations/baileys/repair";
  method: "POST";
  body: { accountId: string };
}

/** Repair request for exactly one account. The route refuses any other id. */
export function pairingRepairCall(accountId: string): PairingRepairCall {
  return {
    url: "/api/v1/integrations/baileys/repair",
    method: "POST",
    body: { accountId },
  };
}

export interface PairingDialogSnapshot {
  accountId: string;
  starting: boolean;
  repairing: boolean;
  startError: string | null;
  status:
    | "idle"
    | "awaiting_qr"
    | "awaiting_code"
    | "connecting"
    | "connected"
    | "logged_out"
    | "error"
    | null;
  qrPayload: string | null;
  pairingCode: string | null;
  /** How long this attempt has already been `connecting` with no QR. */
  elapsedMs: number;
  terminal: boolean;
}

export type PairingDialogView =
  | { kind: "starting"; label: string }
  | { kind: "start_error"; message: string; button: "Erneut versuchen"; repair: PairingRepairCall }
  | { kind: "connected"; offerRepair: false }
  | { kind: "logged_out"; button: "Neu verbinden"; repair: PairingRepairCall }
  | { kind: "bridge_error"; button: "Neu verbinden"; repair: PairingRepairCall }
  | {
      kind: "pending";
      statusLabel: string;
      stuck: null | {
        title: typeof BAILEYS_STUCK_SESSION_COPY.title;
        body: typeof BAILEYS_STUCK_SESSION_COPY.body;
        button: typeof BAILEYS_STUCK_SESSION_COPY.button;
        repair: PairingRepairCall;
      };
    };

/**
 * What the pairing dialog should show. Kept pure because the web app has
 * no jsdom — the component renders this and does not decide on its own.
 */
export function pairingDialogView(s: PairingDialogSnapshot): PairingDialogView {
  if (s.starting) {
    return {
      kind: "starting",
      label: s.repairing ? "Sitzung wird zurückgesetzt…" : "Bridge wird gestartet…",
    };
  }
  if (s.startError) {
    return {
      kind: "start_error",
      message: s.startError,
      button: "Erneut versuchen",
      repair: pairingRepairCall(s.accountId),
    };
  }
  const status = s.status ?? "idle";
  if (status === "connected") return { kind: "connected", offerRepair: false };
  if (s.terminal && status === "logged_out") {
    return { kind: "logged_out", button: "Neu verbinden", repair: pairingRepairCall(s.accountId) };
  }
  if (s.terminal && status === "error") {
    return { kind: "bridge_error", button: "Neu verbinden", repair: pairingRepairCall(s.accountId) };
  }
  const statusLabel =
    status === "awaiting_qr" || status === "logged_out" || status === "idle"
      ? "Warte auf QR-Code…"
      : status === "awaiting_code"
        ? "Pairing-Code wird angefordert…"
        : status === "connecting"
          ? "Verbinde mit WhatsApp…"
          : "Status wird geladen…";
  const hung =
    status === "connecting" &&
    !s.qrPayload &&
    !s.pairingCode &&
    s.elapsedMs >= BAILEYS_STUCK_CONNECTING_MS;
  return {
    kind: "pending",
    statusLabel,
    stuck: hung
      ? { ...BAILEYS_STUCK_SESSION_COPY, repair: pairingRepairCall(s.accountId) }
      : null,
  };
}

export function baileysRepairHref(down: { id: string }[]): string {
  if (down.length === 1) {
    return `/integrations?${BAILEYS_REPAIR_QUERY}=${encodeURIComponent(down[0]!.id)}`;
  }
  if (down.length > 1) {
    return `/integrations?${BAILEYS_REPAIR_QUERY}=${BAILEYS_REPAIR_LIST}#${KANAL_ACCOUNTS_ANCHOR}`;
  }
  return "/integrations";
}

export function repairTargetFromHref(href: string): string | null {
  try {
    const url = new URL(href, "https://crm.local");
    const raw = url.searchParams.get(BAILEYS_REPAIR_QUERY);
    return raw && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function isIntegrationsPath(pathname: string): boolean {
  return pathname === "/integrations" || pathname === "/integrations/";
}

/**
 * Decide whether the banner click has to be handled on the current page.
 * A modified click (new tab) and a click from any other route stay on the
 * real link so the browser / Next router can navigate.
 */
export function handleBaileysRepairClick(args: {
  pathname: string;
  href: string;
  modified: boolean;
}): { preventDefault: boolean; target: string | null } {
  if (args.modified || !isIntegrationsPath(args.pathname)) {
    return { preventDefault: false, target: null };
  }
  return { preventDefault: true, target: repairTargetFromHref(args.href) };
}
