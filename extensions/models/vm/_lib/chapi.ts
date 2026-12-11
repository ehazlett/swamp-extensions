/**
 * Minimal cloud-hypervisor REST client over the VMM's unix API socket.
 * Hand-rolled HTTP/1.1 (Content-Length framing) to avoid depending on
 * unstable Deno unix-socket fetch support.
 *
 * @module
 */

/** Response from the cloud-hypervisor API. */
export interface ChResponse {
  /** HTTP status code. */
  status: number;
  /** Raw response body. */
  body: string;
}

/** Transport used by {@link ChClient}; injectable for tests. */
export type ChTransport = (
  socketPath: string,
  method: "GET" | "PUT",
  endpoint: string,
  body: string | undefined,
  timeoutMs: number,
) => Promise<ChResponse>;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Parse a complete HTTP/1.x response buffer. Returns null if incomplete. */
export function parseHttpResponse(buf: Uint8Array): ChResponse | null {
  const text = dec.decode(buf);
  const headerEnd = text.indexOf("\r\n\r\n");
  if (headerEnd < 0) return null;
  const head = text.slice(0, headerEnd);
  const [statusLine, ...headerLines] = head.split("\r\n");
  const m = statusLine.match(/^HTTP\/1\.[01] (\d{3})/);
  if (!m) throw new Error(`malformed HTTP status line: ${statusLine}`);
  const status = Number(m[1]);
  let contentLength = 0;
  for (const h of headerLines) {
    const [k, ...v] = h.split(":");
    if (k.trim().toLowerCase() === "content-length") {
      contentLength = Number(v.join(":").trim());
    }
  }
  // Measure body in bytes, not UTF-16 units.
  const headerBytes = enc.encode(text.slice(0, headerEnd + 4)).length;
  if (buf.length - headerBytes < contentLength) return null;
  return {
    status,
    body: dec.decode(buf.slice(headerBytes, headerBytes + contentLength)),
  };
}

/** Default transport: one request per connection over `Deno.connect({transport:"unix"})`. */
export const unixTransport: ChTransport = async (
  socketPath,
  method,
  endpoint,
  body,
  timeoutMs,
) => {
  const conn = await Deno.connect({ transport: "unix", path: socketPath });
  const timer = setTimeout(() => {
    try {
      conn.close();
    } catch { /* already closed */ }
  }, timeoutMs);
  try {
    const payload = body ?? "";
    const req = `${method} /api/v1/${endpoint} HTTP/1.1\r\n` +
      "Host: localhost\r\nAccept: application/json\r\n" +
      (body !== undefined ? "Content-Type: application/json\r\n" : "") +
      `Content-Length: ${enc.encode(payload).length}\r\n\r\n` + payload;
    await conn.write(enc.encode(req));
    let buf = new Uint8Array(0);
    const chunk = new Uint8Array(64 * 1024);
    while (true) {
      const n = await conn.read(chunk);
      if (n === null) break;
      const next = new Uint8Array(buf.length + n);
      next.set(buf);
      next.set(chunk.subarray(0, n), buf.length);
      buf = next;
      const parsed = parseHttpResponse(buf);
      if (parsed) return parsed;
    }
    const parsed = parseHttpResponse(buf);
    if (!parsed) {
      throw new Error(`incomplete response from ${socketPath} (${endpoint})`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof Deno.errors.BadResource) {
      throw new Error(
        `timed out after ${timeoutMs}ms calling ${endpoint} on ${socketPath}`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* already closed */ }
  }
};

/** Subset of `GET vm.info` we rely on. */
export interface VmInfo {
  /** "Created" | "Running" | "Shutdown" | "Paused" | "BreakPoint". */
  state: string;
  /** Guest memory actually plugged. */
  memory_actual_size?: number;
  /** Full config echo. */
  config?: Record<string, unknown>;
}

/** Thin typed wrapper over the cloud-hypervisor HTTP API. */
export class ChClient {
  /** Create a client for the given API socket. */
  constructor(
    readonly socketPath: string,
    private readonly transport: ChTransport = unixTransport,
    private readonly timeoutMs = 10_000,
  ) {}

  private async call(
    method: "GET" | "PUT",
    endpoint: string,
    body?: unknown,
  ): Promise<string> {
    const res = await this.transport(
      this.socketPath,
      method,
      endpoint,
      body === undefined ? undefined : JSON.stringify(body),
      this.timeoutMs,
    );
    if (res.status >= 300) {
      throw new Error(
        `cloud-hypervisor ${endpoint} failed (HTTP ${res.status}): ${res.body.trim()}`,
      );
    }
    return res.body;
  }

  /** `GET vmm.ping` — true when the VMM answers. */
  async ping(): Promise<boolean> {
    try {
      await this.call("GET", "vmm.ping");
      return true;
    } catch {
      return false;
    }
  }

  /** `GET vm.info`. */
  async info(): Promise<VmInfo> {
    return JSON.parse(await this.call("GET", "vm.info")) as VmInfo;
  }

  /** ACPI power button (graceful guest shutdown). */
  /**
   * `PUT vm.add-vsock` — hot-add a hybrid vsock device to the running VM:
   * the host reaches guest port P by connecting to `socket` and sending
   * "CONNECT P". The device is gone at the next boot unless the VM's launch
   * config has it too.
   */
  async addVsock(cid: number, socket: string): Promise<void> {
    if (!Number.isInteger(cid) || cid < 3) {
      throw new Error(`vsock cid must be an integer >= 3 (got ${cid})`);
    }
    await this.call("PUT", "vm.add-vsock", { cid, socket });
  }

  /** Whether the running VM has a vsock device (from `vm.info`'s config). */
  async hasVsock(): Promise<boolean> {
    const c = (await this.info()).config as { vsock?: unknown } | undefined;
    return c?.vsock != null;
  }

  /**
   * `PUT vm.add-disk` — hot-plug a disk (a durable volume's block device) into
   * the running VM. The guest sees it as /dev/disk/by-id/virtio-<serial>.
   */
  async addDisk(
    d: { path: string; id: string; serial: string; readonly?: boolean },
  ): Promise<void> {
    await this.call("PUT", "vm.add-disk", {
      path: d.path,
      id: d.id,
      serial: d.serial,
      readonly: d.readonly ?? false,
      image_type: "Raw",
    });
  }

  /** `PUT vm.remove-device` — unplug a hot-plugged device by its id (the guest is told through ACPI). */
  async removeDevice(id: string): Promise<void> {
    await this.call("PUT", "vm.remove-device", { id });
  }

  /** The ids of the running VM's disks (from `vm.info`'s config). */
  async diskIds(): Promise<string[]> {
    const c = (await this.info()).config as
      | { disks?: { id?: string }[] | null }
      | undefined;
    return (c?.disks ?? []).map((d) => d.id ?? "").filter(Boolean);
  }

  async powerButton(): Promise<void> {
    await this.call("PUT", "vm.power-button");
  }

  /** Hard reboot of the guest. */
  async reboot(): Promise<void> {
    await this.call("PUT", "vm.reboot");
  }

  /** Pause vCPUs. */
  async pause(): Promise<void> {
    await this.call("PUT", "vm.pause");
  }

  /** Resume vCPUs. */
  async resume(): Promise<void> {
    await this.call("PUT", "vm.resume");
  }
}
