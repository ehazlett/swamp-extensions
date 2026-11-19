/**
 * Tart's OCI image cache: a pulled image is listed under its tag and its
 * digest, but is one copy on disk, so they are grouped into one image.
 *
 * @module
 */
import type { TartHost } from "./host.ts";
import type { Tart, TartListEntry } from "./tart.ts";

/** One cached image. */
export type CachedImage = {
  repository: string;
  /** sha256:…, when Tart lists it. */
  digest: string | null;
  tags: string[];
  /** Every name Tart lists it under. */
  names: string[];
  sizeGb: number | null;
  /** When Tart last used it. */
  accessed: string | null;
};

/** `repo:tag` or `repo@sha256:…`, split. */
export function splitRef(
  ref: string,
): { repository: string; tag: string | null; digest: string | null } {
  const at = ref.indexOf("@");
  if (at >= 0) {
    return {
      repository: ref.slice(0, at),
      tag: null,
      digest: ref.slice(at + 1),
    };
  }
  // A tag follows the last ":" after the last "/" (a registry may have a port).
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  return colon > slash
    ? {
      repository: ref.slice(0, colon),
      tag: ref.slice(colon + 1),
      digest: null,
    }
    : { repository: ref, tag: "latest", digest: null };
}

/** The name an image is best deleted and shown by: a tag, else its digest. */
export function primaryName(i: CachedImage): string {
  return i.tags.length > 0
    ? `${i.repository}:${i.tags[0]}`
    : `${i.repository}@${i.digest}`;
}

/**
 * Group Tart's OCI entries into images. A tag's cache directory links to its
 * digest's, so `digestOf` (the link's target's last component) ties them.
 */
export async function groupImages(
  entries: TartListEntry[],
  digestOf: (ref: string) => Promise<string | null>,
): Promise<CachedImage[]> {
  const byKey = new Map<string, CachedImage>();
  for (const e of entries.filter((e) => e.source === "oci")) {
    const r = splitRef(e.name);
    const digest = r.digest ?? await digestOf(e.name);
    const key = `${r.repository}@${digest ?? e.name}`;
    const img = byKey.get(key) ?? {
      repository: r.repository,
      digest,
      tags: [],
      names: [],
      sizeGb: e.sizeGb,
      accessed: e.accessed,
    };
    if (r.tag !== null) img.tags.push(r.tag);
    img.names.push(e.name);
    if (e.accessed && (!img.accessed || e.accessed > img.accessed)) {
      img.accessed = e.accessed;
    }
    byKey.set(key, img);
  }
  return [...byKey.values()].sort((a, b) =>
    primaryName(a).localeCompare(primaryName(b))
  );
}

/** Whether `ref` names `img`, by any tag or its digest. */
export function names(img: CachedImage, ref: string): boolean {
  const r = splitRef(ref);
  if (r.repository !== img.repository) return false;
  return r.digest !== null
    ? r.digest === img.digest
    : img.tags.includes(r.tag!);
}

/** The images cached in the Tart data directory `home`. */
export async function readImages(
  host: TartHost,
  tart: Tart,
  home: string,
  entries?: TartListEntry[],
): Promise<CachedImage[]> {
  const cache = `${home}/cache/OCIs`;
  return await groupImages(entries ?? await tart.list(), async (ref) => {
    const r = splitRef(ref);
    const real = await host.realPath(`${cache}/${r.repository}/${r.tag}`);
    const last = real?.slice(real.lastIndexOf("/") + 1) ?? "";
    return /^sha256:[0-9a-f]{64}$/.test(last) ? last : null;
  });
}
