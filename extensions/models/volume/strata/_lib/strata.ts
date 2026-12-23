/**
 * The Strata console API, as `@ehazlett/volume/strata` uses it: console
 * volumes (create, read, grow, delete) found by their labels (`nox/prefix`, `nox/volume`: the keys volumes made under
 * `@ehazlett/nox` carry, kept so they're still found). A token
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
  spec: {
    size_bytes: number;
    extent_kib?: number;
    origin: string;
    [k: string]: unknown;
  };
  volume_id: string | null;
  placement?: {
    state: string;
    instance: string | null;
    instance_name?: string | null;
    attachment?: Record<string, unknown> | null;
  } | null;
}

/** A snapshot (ADR 0034), as the console lists it. */
export interface StrataSnapshot {
  id: string;
  name: string;
  state: "live" | "deleting";
  created_unix_ms: number;
  generation: number;
}

/** A node attachment (node API), as much of it as this package reads. */
export interface NodeAttachment {
  metadata: { id: string; name: string; generation: number };
  spec: { volume: string; state: string; [k: string]: unknown };
  status: {
    phase: string;
    reason?: string;
    device?: { path?: string; ublk_id?: number; in_use?: boolean };
    conditions?: {
      type: string;
      status: string;
      reason?: string;
      message?: string;
    }[];
    /** Why the node won't act on the spec (a guardrail, say): `phase` is then `failed`. */
    refusals?: {
      code: string;
      detail?: string;
      guardrail?: string;
    }[];
  };
}

export interface NodeOperation {
  id: string;
  state: "queued" | "running" | "succeeded" | "failed" | "partial";
  reason?: string;
  error?: { code?: string; detail?: string };
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class StrataConsole {
  private readonly fetcher: Fetch;

  constructor(
    private readonly url: string,
    private readonly token: string,
    opts: { caCert?: string; fetch?: Fetch } = {},
  ) {
    if (opts.fetch) this.fetcher = opts.fetch;
    else if (opts.caCert) {
      const client = Deno.createHttpClient({ caCerts: [opts.caCert] });
      this.fetcher = (input, init) =>
        fetch(input, { ...init, client } as RequestInit);
    } else this.fetcher = (input, init) => fetch(input, init);
  }

  async call<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const r = await this.raw(method, path, body, headers);
    if (r.status >= 300) {
      throw new StrataError(
        r.status,
        String(r.body.code ?? "error"),
        String(r.body.detail ?? r.body.title ?? ""),
      );
    }
    return r.body as T;
  }

  /** Status, body and headers, whatever the status. */
  async raw(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<
    { status: number; body: Record<string, unknown>; headers: Headers }
  > {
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
    return { status: r.status, body: parsed, headers: r.headers };
  }

  /** A node's API, through the console's proxy (the console holds the node's token). */
  async node<T = Record<string, unknown>>(
    instance: string,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    return await this.call<T>(
      method,
      `/api/v1/instances/${encodeURIComponent(instance)}/proxy/${
        path.replace(/^\/+/, "")
      }`,
      body,
      headers,
    );
  }

  /** The node's attachment by reference (an id or name:NAME); null when it has none. */
  async attachment(
    instance: string,
    ref: string,
  ): Promise<NodeAttachment | null> {
    try {
      return await this.node<NodeAttachment>(
        instance,
        "GET",
        `attachments/${ref}`,
      );
    } catch (err) {
      if (err instanceof StrataError && err.status === 404) return null;
      throw err;
    }
  }

  /** Set an attachment's desired state (running, stopped, released), keeping the rest of its spec. */
  async setAttachmentState(
    instance: string,
    a: NodeAttachment,
    state: "running" | "stopped" | "released",
    extra: Record<string, unknown> = {},
  ): Promise<NodeAttachment> {
    return await this.node<NodeAttachment>(
      instance,
      "PUT",
      `attachments/${a.metadata.id}/spec`,
      { ...a.spec, state, ...extra },
      { "If-Match": `"${a.metadata.generation}"` },
    );
  }

  async attach(
    v: StrataVolume,
    req: { instance: string; name: string; class?: string | null },
  ): Promise<
    {
      ok: boolean;
      code: string | null;
      detail: string | null;
      steps: { key: string; state: string; detail: string }[];
    }
  > {
    return await this.call(
      "POST",
      `/api/v1/volumes/${encodeURIComponent(v.id)}/attach`,
      {
        instance: req.instance,
        name: req.name,
        state: "running",
        ...(req.class ? { class: req.class } : {}),
      },
    );
  }

  /** Console volumes with these labels (key=value, all must match). */
  async findByLabels(labels: Record<string, string>): Promise<StrataVolume[]> {
    const q = Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(",");
    return await this.list(`label=${encodeURIComponent(q)}`);
  }

  /**
   * The console volume named exactly `name`, whatever its labels (names are
   * unique on a console). Only to refuse a create: a volume to use is found by
   * its labels.
   */
  async findByName(name: string): Promise<StrataVolume | null> {
    const hits = await this.list(`q=${encodeURIComponent(name)}`);
    return hits.find((v) => v.name === name) ?? null;
  }

  /** Every console volume a list query matches, page by page. */
  private async list(query: string): Promise<StrataVolume[]> {
    const out: StrataVolume[] = [];
    for (let offset = 0;; offset += 500) {
      const r = await this.call<{ items: StrataVolume[]; total: number }>(
        "GET",
        `/api/v1/volumes?${query}&limit=500&offset=${offset}&sort=name`,
      );
      out.push(...r.items);
      if (offset + r.items.length >= r.total || !r.items.length) return out;
    }
  }

  async get(
    id: string,
  ): Promise<{ volume: StrataVolume; live: Record<string, unknown> | null }> {
    return await this.call("GET", `/api/v1/volumes/${encodeURIComponent(id)}`);
  }

  async create(
    req: {
      name: string;
      source: string;
      labels: Record<string, string>;
      sizeBytes: number;
      extentKib: number;
    },
  ): Promise<StrataVolume> {
    return await this.call<StrataVolume>("POST", "/api/v1/volumes", {
      name: req.name,
      source: req.source,
      labels: req.labels,
      spec: {
        origin: "new",
        size_bytes: req.sizeBytes,
        extent_kib: req.extentKib,
      },
    });
  }

  async grow(v: StrataVolume, sizeBytes: number): Promise<StrataVolume> {
    return await this.call<StrataVolume>(
      "PUT",
      `/api/v1/volumes/${encodeURIComponent(v.id)}`,
      { size_bytes: sizeBytes },
      { "If-Match": `"${v.generation}"` },
    );
  }

  async move(
    v: StrataVolume,
    req: { instance: string; name: string; class?: string | null },
  ): Promise<
    {
      ok: boolean;
      code: string | null;
      detail: string | null;
      device?: string | null;
      steps: { key: string; state: string; detail: string }[];
    }
  > {
    return await this.call(
      "POST",
      `/api/v1/volumes/${encodeURIComponent(v.id)}/move`,
      {
        instance: req.instance,
        name: req.name,
        when_in_use: "refuse",
        ...(req.class ? { class: req.class } : {}),
      },
    );
  }

  async snapshots(v: StrataVolume): Promise<StrataSnapshot[]> {
    return (await this.call<{ items: StrataSnapshot[] }>(
      "GET",
      `/api/v1/volumes/${encodeURIComponent(v.id)}/snapshots`,
    )).items ?? [];
  }

  async snapshot(v: StrataVolume, name: string): Promise<StrataSnapshot> {
    return (await this.call<{ snapshot: StrataSnapshot }>(
      "POST",
      `/api/v1/volumes/${encodeURIComponent(v.id)}/snapshots`,
      { name },
    )).snapshot;
  }

  async deleteSnapshot(v: StrataVolume, id: string): Promise<void> {
    await this.call(
      "DELETE",
      `/api/v1/volumes/${encodeURIComponent(v.id)}/snapshots/${id}`,
    );
  }

  /**
   * A new, unplaced console volume from a snapshot, labelled. A clone starts
   * with no labels (not its source's), and the clone request takes none, so
   * they are set after: a failure there leaves the clone unlabelled, and says so.
   */
  async clone(
    v: StrataVolume,
    snapshot: string,
    name: string,
    labels: Record<string, string>,
  ): Promise<StrataVolume> {
    const c = await this.call<StrataVolume>(
      "POST",
      `/api/v1/volumes/${encodeURIComponent(v.id)}/snapshots/${snapshot}/clone`,
      { name },
    );
    try {
      await this.call(
        "PATCH",
        `/api/v1/volumes/${encodeURIComponent(c.id)}/labels`,
        { set: labels },
      );
    } catch (err) {
      throw new Error(
        `cloned into ${c.name} (${c.id}), but labelling it failed: ${
          err instanceof Error ? err.message : err
        }. It has no labels, so nothing will use it; remove it from the console before cloning to that name again`,
      );
    }
    return (await this.get(c.id)).volume;
  }

  async remove(v: StrataVolume): Promise<void> {
    await this.call(
      "DELETE",
      `/api/v1/volumes/${encodeURIComponent(v.id)}`,
      undefined,
      { "If-Match": `"${v.generation}"` },
    );
  }
}

/**
 * Labels this package puts on its Strata volumes; `nox/prefix` keeps two
 * installs on one console apart. The keys are the ones `@ehazlett/nox` used,
 * so volumes made before the split are still found.
 */
export function noxLabels(
  prefix: string,
  volume: string,
): Record<string, string> {
  return { "nox/prefix": prefix, "nox/volume": volume };
}

/** The console volume's name: a DNS label, `<prefix>-<volume>`. */
export function strataName(prefix: string, volume: string): string {
  const n = `${prefix}-${volume}`;
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(n)) {
    throw new Error(
      `${n}: the Strata volume name must be a DNS label of at most 63 characters`,
    );
  }
  return n;
}
