/**
 * Wraps Baileys' `downloadMediaMessage` with the bits the inbound handler
 * needs: a base64 payload, a sensible filename, and a stable external id
 * for dedup.
 */
import { downloadMediaMessage } from "baileys";
import type { proto, WAMessage, WASocket } from "baileys";
import type { Logger } from "../lib/logger.js";
import { mediaKindOf, captionOf, filenameOf, mimeOf } from "./envelope.js";

/** Live messages keep the 25 MB cap. History downloads use a tighter one. */
export const HISTORY_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
/** Process-wide cap so two accounts cannot download history media at once unbounded. */
export const HISTORY_MEDIA_CONCURRENCY = 2;

export function historyMediaMaxBytes(
  raw: string | undefined = process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES,
): number {
  if (raw == null || raw.trim() === "") return HISTORY_MEDIA_MAX_BYTES;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 * 1024 || n > MAX_BYTES) return HISTORY_MEDIA_MAX_BYTES;
  return n;
}

/**
 * At most `concurrency` history downloads hold a buffer. Callers wait in a
 * queue instead of starting one download per message in a FULL chunk.
 */
export function createMediaGate(concurrency: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= concurrency) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = waiters.shift();
      if (next) next();
    }
  };
}

const historyMediaGate = createMediaGate(HISTORY_MEDIA_CONCURRENCY);

export function withHistoryMediaSlot<T>(fn: () => Promise<T>): Promise<T> {
  return historyMediaGate(fn);
}

export interface DownloadedAttachment {
  fileName: string;
  mimeType: string;
  fileSize: number;
  fileContentBase64: string;
  externalMediaId: string | null;
}

const MAX_BYTES = 25 * 1024 * 1024; // match WABA's 25MB inbound cap

export async function tryDownloadAttachment(params: {
  msg: WAMessage;
  sock: WASocket;
  log: Logger;
  /** Defaults to the live 25 MB cap. History passes a smaller one. */
  maxBytes?: number;
}): Promise<DownloadedAttachment | null> {
  const { msg, sock, log } = params;
  const maxBytes = params.maxBytes ?? MAX_BYTES;
  const m: proto.IMessage | null | undefined = msg.message;
  if (!m) return null;
  const kind = mediaKindOf(m);
  if (!kind) return null;

  try {
    const buffer = (await downloadMediaMessage(
      msg,
      "buffer",
      {},
      {
        logger: log as never,
        reuploadRequest: sock.updateMediaMessage,
      },
    )) as Buffer;

    if (buffer.byteLength > maxBytes) {
      log.warn(
        { kind, byteLength: buffer.byteLength, cap: maxBytes },
        "[media-downloader] media exceeds size cap, skipping",
      );
      return null;
    }

    const mimeType = mimeOf(m, kind);
    const fileName = filenameOf(m, kind, mimeType);
    return {
      fileName,
      mimeType,
      fileSize: buffer.byteLength,
      fileContentBase64: buffer.toString("base64"),
      externalMediaId: extractMediaId(m, kind),
    };
  } catch (err) {
    log.warn(
      { err, kind },
      "[media-downloader] download failed, dropping attachment",
    );
    return null;
  }
}

export { mediaKindOf, captionOf };

function extractMediaId(
  m: proto.IMessage,
  kind: ReturnType<typeof mediaKindOf>,
): string | null {
  if (!kind) return null;
  // WhatsApp media envelopes carry directPath or mediaKey hashes; the
  // directPath uniquely identifies the upload at the CDN level.
  const env = (m as Record<string, unknown>)[`${kind}Message`] as
    | { directPath?: string; mediaKey?: Uint8Array | Buffer }
    | undefined;
  if (env?.directPath) return env.directPath;
  if (env?.mediaKey) {
    return Buffer.from(env.mediaKey).toString("base64").slice(0, 32);
  }
  return null;
}
