import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { Buffer } from "node:buffer";
import net from "node:net";
import tls from "node:tls";
import { liveConnector } from "./connect.ts";

// Everything here talks to servers on loopback only.

/** One DER element. */
function der(tag: number, ...parts: (Uint8Array | number[])[]): Uint8Array {
  const body = Buffer.concat(parts.map((p) => Uint8Array.from(p)));
  const n = body.length;
  const len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Uint8Array.from([tag, ...len, ...body]);
}
const seq = (...p: (Uint8Array | number[])[]) => der(0x30, ...p);
const text = (s: string) => new TextEncoder().encode(s);

const pem = (label: string, body: Uint8Array) =>
  `-----BEGIN ${label}-----\n${
    Buffer.from(body).toString("base64").replace(/.{64}/g, "$&\n")
  }\n-----END ${label}-----\n`;

/** A throwaway self-signed certificate, so no key is kept in the repository. */
async function selfSigned(name: string, from: string, to: string) {
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const raw = async (f: "spki" | "pkcs8", k: CryptoKey) =>
    new Uint8Array(await crypto.subtle.exportKey(f, k));
  const ed25519 = seq(der(0x06, [0x2b, 0x65, 0x70]));
  const subject = seq(
    der(0x31, seq(der(0x06, [0x55, 4, 3]), der(0x0c, text(name)))),
  );
  const san = seq(
    der(0x06, [0x55, 0x1d, 0x11]),
    der(0x04, seq(der(0x82, text(name)))),
  );
  const tbs = seq(
    der(0xa0, der(0x02, [2])),
    der(0x02, [1]),
    ed25519,
    subject,
    seq(der(0x17, text(from)), der(0x17, text(to))),
    subject,
    await raw("spki", keys.publicKey),
    der(0xa3, seq(san)),
  );
  const sig = await crypto.subtle.sign(
    "Ed25519",
    keys.privateKey,
    Uint8Array.from(tbs),
  );
  return {
    cert: pem(
      "CERTIFICATE",
      seq(tbs, ed25519, der(0x03, [0], new Uint8Array(sig))),
    ),
    key: pem("PRIVATE KEY", await raw("pkcs8", keys.privateKey)),
  };
}

/** Run `fn` against a loopback server, then close it and its connections. */
async function withServer(
  server: net.Server,
  fn: (port: number) => Promise<void>,
) {
  const open = new Set<net.Socket>();
  server.on("connection", (s: net.Socket) => {
    open.add(s);
    s.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    await fn((server.address() as net.AddressInfo).port);
  } finally {
    for (const s of open) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const request = (port: number, timeoutMs = 5000) => ({
  address: "127.0.0.1",
  port,
  servername: "r.example.com",
  timeoutMs,
});

Deno.test("liveConnector returns an unverifiable certificate, also for an IP server name", async () => {
  const pair = await selfSigned(
    "r.example.com",
    "260101000000Z",
    "470101000000Z",
  );
  const server = tls.createServer(pair, (s) => {
    s.on("error", () => {});
  });
  await withServer(server, async (port) => {
    const cert = await liveConnector(request(port));
    assertEquals(cert, {
      authorized: false,
      authorizationError: "DEPTH_ZERO_SELF_SIGNED_CERT",
      validFrom: "Jan  1 00:00:00 2026 GMT",
      validTo: "Jan  1 00:00:00 2047 GMT",
      subjectAltName: "DNS:r.example.com",
      issuer: { CN: "r.example.com" },
    });
    // An IP address as the server name connects without SNI, not throws.
    const ip = await liveConnector({
      ...request(port),
      servername: "192.0.2.1",
    });
    assertEquals(ip.validTo, cert.validTo);
    assertEquals(ip.authorized, false);
  });
});

Deno.test("liveConnector: sends the SNI; a close before a certificate is a readable error", async () => {
  let hello = "";
  const server = net.createServer((s) => {
    s.once("data", (d) => {
      // The server name travels in the clear in the ClientHello.
      hello = d.toString("latin1");
      s.end();
    });
  });
  await withServer(server, async (port) => {
    const e = await assertRejects(() => liveConnector(request(port)), Error);
    assert(/disconnected|closed/.test(e.message), e.message);
    assert(hello.includes("r.example.com"));
    await assertRejects(() =>
      liveConnector({ ...request(port), servername: "192.0.2.1" })
    );
    assert(!hello.includes("192.0.2.1"));
  });
});

Deno.test("liveConnector: a server that isn't speaking TLS is an error", async () => {
  const server = net.createServer((s) => {
    s.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  await withServer(server, async (port) => {
    await assertRejects(() => liveConnector(request(port)), Error);
  });
});

Deno.test("liveConnector: a silent server fails at the timeout", async () => {
  await withServer(net.createServer(), async (port) => {
    const t0 = performance.now();
    await assertRejects(
      () => liveConnector(request(port, 200)),
      Error,
      "timed out after 200ms",
    );
    assert(performance.now() - t0 < 2000);
  });
});

Deno.test("liveConnector: a refused connection is an error", async () => {
  let free = 0;
  await withServer(net.createServer(), (port) => {
    free = port;
    return Promise.resolve();
  });
  await assertRejects(
    () => liveConnector(request(free)),
    Error,
    "ECONNREFUSED",
  );
});
