/**
 * Whether a periodic sync should write a new data version. Every write is a
 * version swamp keeps until data gc removes it, and queries scan them, so a
 * sync writes when something changed (ignoring fields that change every time,
 * like its own timestamp) or when the last write is older than the heartbeat,
 * so a reader can still tell the record is current.
 *
 * @module
 */

/** How old a record may get before a sync writes it anyway. */
export const SYNC_HEARTBEAT_MS = 10 * 60_000;

function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>).sort().map((
        k,
      ) => [k, stable((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/**
 * `prev` is the latest record (null: none yet), `next` the new one; `volatile`
 * are top-level fields left out of the comparison; `stamp` is the field holding
 * the record's time (in `prev`).
 */
export function worthWriting(
  prev: Record<string, unknown> | null,
  next: Record<string, unknown>,
  volatile: string[],
  stamp: string,
  now = Date.now(),
  heartbeatMs = SYNC_HEARTBEAT_MS,
): boolean {
  if (!prev) return true;
  const at = Date.parse(String(prev[stamp] ?? ""));
  if (!Number.isFinite(at) || now - at >= heartbeatMs) return true;
  const strip = (r: Record<string, unknown>) => {
    const c = { ...r };
    for (const k of volatile) delete c[k];
    return JSON.stringify(stable(c));
  };
  return strip(prev) !== strip(next);
}
