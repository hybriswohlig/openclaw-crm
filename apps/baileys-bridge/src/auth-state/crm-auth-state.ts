/**
 * CRM-backed Baileys AuthenticationState.
 *
 * Replaces `useMultiFileAuthState` with a Postgres-backed adapter that
 * proxies through the CRM HTTPS API. The full state (creds + keys) is
 * stored as a single encrypted JSON blob in `workspace_settings` keyed
 * by channelAccountId.
 *
 * Why a single blob instead of one row per signal-key? The blob is
 * tens of KB — well below any DB-row size concern — and round-tripping
 * it as one document means cold-start is one HTTP GET, not N. Writes
 * are debounced (~500ms) so a busy session doesn't hammer the CRM.
 *
 * Buffer + Uint8Array survive the round trip via `BufferJSON.replacer`
 * /`BufferJSON.reviver` from baileys/Utils.
 */
// `proto` is a real named ESM export in this Baileys build. require("baileys")
// loads whatsapp-rust-bridge through a CJS path Node cannot resolve under tsx.
import {
  initAuthCreds,
  BufferJSON,
  proto,
  type AuthenticationState,
  type AuthenticationCreds,
  type SignalDataTypeMap,
  type SignalDataSet,
  type SignalKeyStore,
} from "baileys";
import type { Logger } from "../lib/logger.js";
import type { CrmClient } from "../lib/crm-client.js";
import { decideFullHistoryRequest } from "../inbound/history.js";

interface KeyMap {
  [type: string]: { [id: string]: unknown };
}

interface FullState {
  creds: AuthenticationCreds;
  keys: KeyMap;
  /**
   * True from the start of a pair or reset until the phone reports history
   * progress 100. Survives the post-scan reconnect, which already has
   * `creds.me.id`. Absent on blobs written before this flag existed.
   */
  historyCatchupPending?: boolean;
}

export const PERSIST_DEBOUNCE_MS = 500;
/**
 * Mindestabstand zwischen zwei PUTs des Zugangsblobs je Konto. Der Blob ist
 * inzwischen rund 1 MB groß und läuft bei jedem PUT durch Vercel (Fast Origin
 * Transfer). Im Dezember 2026 schrieb die Bridge ihn zwölf Tage lang etwa
 * 2,5 Mal pro Sekunde und verursachte 2,9 TB. Mit 15 s sind es höchstens
 * 5760 Schreibvorgänge pro Tag und Konto, auch wenn Baileys ununterbrochen
 * Änderungen meldet. Ausnahmen, die die Sperre bewusst umgehen: `flush()`
 * (Abschalten), `setHistoryCatchupPending()` (Ende des History-Abgleichs) und
 * ein Wechsel der Identität `creds.me.id` (Pairing, damit der Reconnect nach
 * dem QR-Scan die Sitzung findet).
 */
export const MIN_PERSIST_INTERVAL_MS = 15_000;
/** Nach fehlgeschlagenen PUTs verdoppelt sich der Abstand bis zu dieser Grenze. */
export const MAX_PERSIST_BACKOFF_MS = 300_000;

export interface CrmAuthStateHandle {
  state: AuthenticationState;
  /**
   * Mark the cached state dirty so it gets persisted on the next debounce
   * tick. Bind this to `sock.ev.on('creds.update', ...)` — Baileys mutates
   * `state.creds` in place, so we just need to schedule a write.
   */
  markDirty: () => void;
  /**
   * Write any pending creds and return only once nothing is scheduled or
   * in flight. A follow-up that used to be left on the debounce timer is
   * written before this resolves.
   */
  flush: () => Promise<void>;
  /**
   * Close this handle without deleting the CRM blob (reconnect: the next socket
   * loads a fresh handle). Call `flush()` first; afterwards nothing is written.
   */
  detach: () => void;
  /** True while this account still needs the post-pair full history sync. */
  isHistoryCatchupPending: () => boolean;
  /**
   * Persist the catch-up flag immediately. Clearing it after progress 100
   * must not wait on the debounce, or the next reconnect would ask again.
   */
  setHistoryCatchupPending: (pending: boolean) => Promise<void>;
  /**
   * Drop in-memory creds and delete the CRM blob. Cancels a scheduled
   * persist, waits out one that has already started, then writes null so
   * the in-flight snapshot cannot land afterwards. Further markDirty calls
   * on this handle do not persist.
   */
  clear: () => Promise<void>;
}

export async function makeCrmAuthState(params: {
  accountId: string;
  crm: CrmClient;
  log: Logger;
}): Promise<CrmAuthStateHandle> {
  const { accountId, crm, log } = params;

  // Cold-start: pull the existing blob (or null = first-pair).
  const remote = await crm.getAuthState(accountId);
  const parsed: FullState | null = remote
    ? (JSON.parse(JSON.stringify(remote), BufferJSON.reviver) as FullState)
    : null;
  const creds = parsed?.creds ?? initAuthCreds();
  const storedFlag =
    parsed && typeof parsed.historyCatchupPending === "boolean"
      ? parsed.historyCatchupPending
      : null;
  // A missing identity is the start of pairing. Remember that in memory so
  // the creds persist that follows the QR scan still carries the flag.
  // Do not write here: reset's delete must stay the last PUT until creds
  // actually change.
  const requestFullHistory = decideFullHistoryRequest({
    catchupPending: storedFlag,
    hasIdentity: Boolean(creds.me?.id),
  }).requestFullHistory;

  // Mutable local copy. Baileys reads/writes creds in place.
  let cached: FullState = {
    creds,
    keys: parsed?.keys ?? {},
    historyCatchupPending: requestFullHistory,
  };

  // Single-flight debounced persistence.
  // `closed` is set by clear(). A scheduled or later persist must not put
  // the creds this handle still has in memory back into the CRM.
  let persistTimer: NodeJS.Timeout | null = null;
  let inflight: Promise<void> | null = null;
  let closed = false;
  // Beginn des letzten PUT und sein Inhalt. Ein Snapshot, der dem zuletzt
  // geschriebenen (oder beim Start geladenen) gleicht, wird nicht gesendet.
  let lastPutAt: number | null = null;
  let failedPuts = 0;
  let lastPersistedJson: string | null = remote
    ? JSON.stringify(JSON.parse(JSON.stringify(cached, BufferJSON.replacer)))
    : null;
  let lastPersistedMeId: string | null = remote
    ? (cached.creds.me?.id ?? null)
    : null;
  // Der geplante Timer ist ein Sofort-Timer (Identitätswechsel beim Pairing).
  let persistTimerImmediate = false;
  const currentGap = () =>
    Math.min(
      MIN_PERSIST_INTERVAL_MS * 2 ** Math.min(failedPuts, 10),
      MAX_PERSIST_BACKOFF_MS,
    );
  const armTimer = (wait: number, immediate: boolean) => {
    persistTimerImmediate = immediate;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistTimerImmediate = false;
      void persistNow();
    }, wait);
  };
  // Drosselung statt Debounce: ein bereits geplanter Schreibvorgang wird nicht
  // weiter hinausgeschoben, sonst käme er bei Dauer-Änderungen nie an die Reihe.
  // Er schreibt den Stand zum Zeitpunkt des Auslösens.
  const schedulePersist = () => {
    if (closed) return;
    // Pairing: neue Identität sofort schreiben, der Reconnect nach dem Scan
    // liest den Blob. Nur ohne vorherigen Fehler, sonst gilt der Backoff, und
    // ein schon geplanter Sofort-Timer wird nicht noch einmal neu gesetzt.
    const identityChanged = (cached.creds.me?.id ?? null) !== lastPersistedMeId;
    if (identityChanged && failedPuts === 0) {
      if (persistTimer && persistTimerImmediate) return;
      if (persistTimer) clearTimeout(persistTimer);
      armTimer(0, true);
      return;
    }
    if (persistTimer) return;
    // Die Uhr kann zurückspringen: die Wartezeit ist nie länger als der Abstand.
    const wait =
      lastPutAt !== null
        ? Math.max(
            PERSIST_DEBOUNCE_MS,
            currentGap() -
              Math.min(Math.max(Date.now() - lastPutAt, 0), currentGap()),
          )
        : PERSIST_DEBOUNCE_MS;
    armTimer(wait, false);
  };
  /** @returns false, wenn der PUT abgelehnt wurde (Aufrufer können warnen). */
  const persistNow = async (): Promise<boolean> => {
    if (closed) return true;
    // Wait out a write that already captured a snapshot, then write the
    // current cache. Scheduling another debounce here used to let flush()
    // return while that follow-up was still pending, so a later delete
    // lost the race to the PUT.
    while (inflight) {
      await inflight;
      if (closed) return true;
    }
    if (closed) return true;
    const snapshotJson = JSON.stringify(cached, BufferJSON.replacer);
    if (snapshotJson === lastPersistedJson) {
      log.debug(
        { accountId },
        "[crm-auth-state] state unchanged; skipping PUT",
      );
      return true;
    }
    const snapshot = JSON.parse(snapshotJson);
    // Die Identität aus dem Snapshot merken, nicht aus dem Stand nach dem PUT:
    // währenddessen kann ein QR-Scan eine neue Identität gesetzt haben.
    const snapshotMeId = cached.creds.me?.id ?? null;
    let ok = true;
    let write!: Promise<void>;
    write = (async () => {
      try {
        if (closed) return;
        lastPutAt = Date.now();
        await crm.putAuthState(accountId, snapshot);
        lastPersistedJson = snapshotJson;
        lastPersistedMeId = snapshotMeId;
        failedPuts = 0;
        log.info(
          { accountId, bytes: Buffer.byteLength(snapshotJson) },
          "[crm-auth-state] persisted",
        );
      } catch (err) {
        ok = false;
        failedPuts += 1;
        log.error(
          { err, accountId, failedPuts },
          "[crm-auth-state] persist failed; retrying with backoff",
        );
        // Auch ohne weitere Änderung neu versuchen, sonst bleibt der Stand
        // eines ruhigen Kontos bis zum nächsten Ereignis ungesichert.
        if (!persistTimer) schedulePersist();
      } finally {
        if (inflight === write) inflight = null;
      }
    })();
    inflight = write;
    await write;
    return ok;
  };

  const keys: SignalKeyStore = {
    get: async <T extends keyof SignalDataTypeMap>(
      type: T,
      ids: string[],
    ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
      const bucket = cached.keys[type as string] ?? {};
      const out: { [id: string]: SignalDataTypeMap[T] } = {};
      for (const id of ids) {
        let value = bucket[id];
        if (value == null) continue;
        // Baileys requires app-state-sync-key values to be reified into
        // the proto class. Mirror what useMultiFileAuthState does.
        if (type === "app-state-sync-key") {
          value = proto.Message.AppStateSyncKeyData.fromObject(
            value as object,
          );
        }
        out[id] = value as SignalDataTypeMap[T];
      }
      return out;
    },
    set: async (data: SignalDataSet): Promise<void> => {
      let dirty = false;
      for (const category in data) {
        const items = data[category as keyof SignalDataSet];
        if (!items) continue;
        const bucket = (cached.keys[category] ??= {});
        for (const id in items) {
          const value = items[id];
          if (value === null || value === undefined) {
            if (bucket[id] !== undefined) {
              delete bucket[id];
              dirty = true;
            }
          } else {
            bucket[id] = value;
            dirty = true;
          }
        }
      }
      if (dirty) schedulePersist();
    },
    clear: async (): Promise<void> => {
      cached.keys = {};
      schedulePersist();
    },
  };

  const state: AuthenticationState = {
    creds: cached.creds,
    keys,
  };

  return {
    state,
    markDirty: () => schedulePersist(),
    isHistoryCatchupPending: () => cached.historyCatchupPending === true,
    setHistoryCatchupPending: async (pending: boolean) => {
      if (closed) return;
      cached.historyCatchupPending = pending;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      // Scheitert der PUT, bleibt der Backoff-Timer aus persistNow gesetzt und
      // schreibt den Stand später; der Aufrufer bekommt trotzdem den Fehler.
      if (!(await persistNow())) {
        throw new Error("catch-up flag was not persisted");
      }
    },
    flush: async () => {
      if (closed) return;
      // persistNow waits for an in-flight PUT and then writes the latest
      // cache. Genau ein Durchgang: Änderungen, die während dieses letzten
      // PUT eintreffen, würden sonst Schreibvorgang um Schreibvorgang
      // nachziehen und flush() unter Dauer-Events nie beenden.
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      if (!(await persistNow())) {
        throw new Error("auth state was not persisted");
      }
    },
    /**
     * Schließt dieses Handle, ohne den Blob im CRM zu löschen: kein geplanter
     * oder späterer Schreibvorgang mehr. Nach einem Reconnect darf der alte
     * Handle nie den Stand des neuen überschreiben.
     */
    detach: () => {
      closed = true;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
    },
    clear: async () => {
      closed = true;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      // A PUT that already passed the `closed` check still carries the old
      // snapshot. Wait for it, then delete, so null is the last write.
      if (inflight) await inflight;
      const fresh: FullState = {
        creds: initAuthCreds(),
        keys: {},
        historyCatchupPending: false,
      };
      cached = fresh;
      lastPersistedJson = null;
      lastPersistedMeId = null;
      // Replace the live references the socket holds, so any in-flight
      // operations see the wiped state too.
      state.creds = fresh.creds;
      try {
        await crm.putAuthState(accountId, null);
      } catch (err) {
        log.error({ err, accountId }, "[crm-auth-state] clear failed");
        throw err;
      }
    },
  };
}
