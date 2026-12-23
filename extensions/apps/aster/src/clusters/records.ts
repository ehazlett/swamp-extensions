import type { DataRecord } from "@swamp-club/app-sdk";

export type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** A record's body: its JSON content, else the attributes swamp parsed. */
export function fields(record: DataRecord): Fields {
  const content = record.content;
  if (isObject(content)) return content;
  if (typeof content === "string") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (isObject(parsed)) return parsed;
    } catch {
      // not JSON: fall back to the attributes swamp parsed
    }
  }
  return record.attributes ?? {};
}

export const text = (v: unknown): string | null =>
  typeof v === "string" && v.length > 0 ? v : null;
export const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
export const object = (v: unknown): Fields | null => isObject(v) ? v : null;
export const list = (v: unknown): Fields[] =>
  Array.isArray(v) ? v.filter(isObject) : [];

export const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Newer by creation time, then by version: a query may return several. */
export const newer = (a: DataRecord, b: DataRecord | undefined): boolean =>
  !b || a.createdAt > b.createdAt ||
  (a.createdAt === b.createdAt && a.version > b.version);

/** Live records of one behavior type: deleted ones and other types left out. */
export function ofType(
  records: readonly DataRecord[],
  type: string,
): DataRecord[] {
  return records.filter((r) =>
    r.modelType === type && r.lifecycle !== "deleted" && !!r.modelName
  );
}

/** The newest version of each item, by behavior and data name. */
export function latestByName(
  records: readonly DataRecord[],
): Map<string, DataRecord> {
  const out = new Map<string, DataRecord>();
  for (const r of records) {
    const key = `${r.modelName}\u0000${r.name}`;
    if (newer(r, out.get(key))) out.set(key, r);
  }
  return out;
}

/** The newest of the given records, or undefined. */
export function newest(
  records: readonly (DataRecord | undefined)[],
): DataRecord | undefined {
  let best: DataRecord | undefined;
  for (const r of records) if (r && newer(r, best)) best = r;
  return best;
}
