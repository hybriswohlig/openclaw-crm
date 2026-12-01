import { fetchLatestBaileysVersion, type WAVersion } from "baileys";

export interface ResolvedWaVersion {
  /**
   * Tuple passed to makeWASocket. Absent when the lookup threw and there
   * is no tuple to offer; the socket then keeps the library default.
   */
  version?: WAVersion;
  /** True only when the lookup read the current Baileys master. */
  isLatest: boolean;
}

export type WaVersionFetcher = () => Promise<{
  version: readonly number[];
  isLatest?: boolean;
}>;

function isWaVersion(value: readonly number[]): value is WAVersion {
  return value.length === 3 && value.every((part) => Number.isFinite(part));
}

/**
 * WhatsApp rejects a handshake whose client revision it no longer accepts
 * (`Connection Failure`, no QR). rc14 baked that revision in and the socket
 * never overrode it. Ask Baileys for the tuple on master; on failure the
 * caller keeps the revision shipped with this package.
 */
export async function resolveWaWebVersion(
  fetchLatest: WaVersionFetcher = () => fetchLatestBaileysVersion(),
): Promise<ResolvedWaVersion> {
  try {
    const result = await fetchLatest();
    if (!isWaVersion(result.version)) return { isLatest: false };
    return { version: result.version, isLatest: result.isLatest === true };
  } catch {
    return { isLatest: false };
  }
}
