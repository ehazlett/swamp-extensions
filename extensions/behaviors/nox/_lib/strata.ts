/**
 * The Strata console API, as `@ehazlett/nox/volume/strata` uses it: console
 * volumes (create, read, grow, delete) found by their nox labels. A token
 * (Bearer sck_…) reaches it; a console with a private CA is trusted through
 * `caCert`.
 *
 * @module
 */

export interface StrataProblem {
  status: number;
  code: string;
  detail: string;
}

export class StrataError extends Error {
  constructor(readonly status: number, readonly code: string, detail: string) {
    super(`${status} ${code}${detail ? `: ${detail}` : ""}`);
  }
}

export interface StrataVolume {
  id: string;
  name: string;
  generation: number;
  instance: string | null;
  labels: Record<string, string>;
  node_volume: string | null;
  source: string;
  spec: { size_bytes: number; extent_kib?: number; origin: string; [k: string]: unknown };
  volume_id: string | null;
  placement?: { state: string; instance: string | null; instance_name?: string | null; attachment?: Record<string, unknown> | null } | null;
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class StrataConsole {
  private readonly fetcher: Fetch;

  constructor(private readonly url: string, private readonly token: string, opts: { caCert?: string; fetch?: Fetch } = {}) {
    if (opts.fetch) this.fetcher = opts.fetch;
    else if (opts.caCert) {
      const client = Deno.createHttpClient({ caCerts: [opts.caCert] });
      this.fetcher = (input, init) => fetch(input, { ...init, client } as RequestInit);
    } else this.fetcher = (input, init) => fetch(input, init);
  }

  async call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.fetcher(`${this.url.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await r.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { detail: text.slice(0, 300) };
    }
    if (!r.ok) throw new StrataError(r.status, String(parsed.code ?? "error"), String(parsed.detail ?? parsed.title ?? ""));
    return parsed as T;
  }

  /** Console volumes with these labels (key=value, all must match). */
  async findByLabels(labels: Record<string, string>): Promise<StrataVolume[]> {
    const q = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(",");
    const out: StrataVolume[] = [];
    for (let offset = 0;; offset += 500) {
      const r = await this.call<{ items: StrataVolume[]; total: number }>("GET", `/api/v1/volumes?label=${encodeURIComponent(q)}&limit=500&offset=${offset}&sort=name`);
      out.push(...r.items);
      if (offset + r.items.length >= r.total || !r.items.length) return out;
    }
  }

  async get(id: string): Promise<{ volume: StrataVolume; live: Record<string, unknown> | null }> {
    return await this.call("GET", `/api/v1/volumes/${encodeURIComponent(id)}`);
  }

  async create(req: { name: string; source: string; labels: Record<string, string>; sizeBytes: number; extentKib: number }): Promise<StrataVolume> {
    return await this.call<StrataVolume>("POST", "/api/v1/volumes", {
      name: req.name,
      source: req.source,
      labels: req.labels,
      spec: { origin: "new", size_bytes: req.sizeBytes, extent_kib: req.extentKib },
    });
  }

  async grow(v: StrataVolume, sizeBytes: number): Promise<StrataVolume> {
    return await this.call<StrataVolume>("PUT", `/api/v1/volumes/${encodeURIComponent(v.id)}`, { size_bytes: sizeBytes }, { "If-Match": `"${v.generation}"` });
  }

  async remove(v: StrataVolume): Promise<void> {
    await this.call("DELETE", `/api/v1/volumes/${encodeURIComponent(v.id)}`, undefined, { "If-Match": `"${v.generation}"` });
  }
}

/** Labels nox puts on its Strata volumes; `nox/prefix` keeps two nox installs on one console apart. */
export function noxLabels(prefix: string, volume: string): Record<string, string> {
  return { "nox/prefix": prefix, "nox/volume": volume };
}

/** The console volume's name: a DNS label, `<prefix>-<volume>`. */
export function strataName(prefix: string, volume: string): string {
  const n = `${prefix}-${volume}`;
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(n)) throw new Error(`${n}: the Strata volume name must be a DNS label of at most 63 characters`);
  return n;
}
