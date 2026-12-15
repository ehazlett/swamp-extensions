/**
 * QoS: link profiles that shape an attachment's own link, for network
 * simulations (a VM on a slow, lossy or distant link).
 *
 * A profile is `{match, down?, up?, note?}`. `match` is a tag (`web` or
 * `tag:web`), `vm:<name>` or `any` (every attachment, never an edge). `down`
 * shapes what the attachment receives, `up` what it sends; each is a
 * {@link Shape}: `rate` (`512kbit`, `10mbit`, `1gbit`), `delay` and `jitter`
 * (`us`, `ms`, `s`), `loss` (a percentage). Profiles are ordered: the first one
 * matching an attachment is its profile. The network's own list comes first,
 * then each owner's set (sorted by owner), so an owner's profile never
 * overrides one the network's own list gives.
 *
 * Everything an attachment sends or receives goes through its host's bridge
 * (ports are isolated, the bridge answers ARP), so a profile is enforced on
 * the attachment's own host and covers all of its traffic: to attachments on
 * the same host or others, to edges and to the outside.
 *
 * - down: the bridge's egress gets an HTB root (`1:`, unclassified traffic
 *   passes straight through), one class per shaped attachment (its rate, or
 *   {@link UNLIMITED}) with a netem leaf for delay, jitter and loss (and its
 *   queue), picked by destination address.
 * - up: the bridge's ingress redirects the attachment's packets (by source
 *   address) to the network's IFB device (`ovq-<id>`), which has the same tree
 *   picked by source address.
 *
 * The IFB link's alias holds a hash of the tree ({@link qosAlias}), so apply
 * reloads the tree only when the network's data changed it or the host lost it
 * (a reboot clears both). A reload replaces the whole tree, which drops what
 * was queued in it at that moment.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { OWNER_RE, parseEndpoint } from "./rules.ts";

/** A rate tc reads the same way everywhere. */
export const RATE_RE = /^\d+(\.\d+)?(kbit|mbit|gbit)$/;
/** A time tc reads the same way everywhere. */
export const TIME_RE = /^\d+(\.\d+)?(us|ms|s)$/;
/** A loss percentage, 0–100. */
export const LOSS_RE = /^(100(\.0+)?|\d{1,2}(\.\d+)?)%$/;

/** The rate of a class that only delays or drops: as fast as the host goes. */
export const UNLIMITED = "10gbit";
/** netem's queue length (its default 1000 packets drops traffic under any real delay). */
export const NETEM_LIMIT = 10000;

export const ShapeSchema = z.object({
  rate: z.string().regex(RATE_RE, "a rate like 512kbit, 10mbit or 1gbit")
    .optional(),
  delay: z.string().regex(TIME_RE, "a time like 500us, 40ms or 1s")
    .optional(),
  jitter: z.string().regex(TIME_RE, "a time like 500us, 5ms or 1s")
    .optional(),
  loss: z.string().regex(LOSS_RE, "a percentage like 0.5% or 2%").optional(),
}).strict();
export type Shape = z.infer<typeof ShapeSchema>;

export const ProfileSchema = z.object({
  match: z.string().min(1),
  down: ShapeSchema.optional(),
  up: ShapeSchema.optional(),
  /** Optional note shown with the profile. */
  note: z.string().max(200).optional(),
}).strict();
export type Profile = z.infer<typeof ProfileSchema>;

/** One owner's profile set. */
export interface OwnedProfiles {
  owner: string;
  profiles: Profile[];
}

/** What a profile matches. */
export type Match = { kind: "any" } | { kind: "tag"; tag: string } | {
  kind: "vm";
  vm: string;
};

/** Parse a profile's `match` (a tag, `vm:<name>` or `any`; never `edge`). */
export function parseMatch(s: string): Match {
  const e = parseEndpoint(s);
  if (e.kind === "edge") {
    throw new Error(
      `"${s}": profiles shape attachments; an edge isn't one`,
    );
  }
  return e;
}

const shapeEmpty = (s?: Shape) =>
  !s || (!s.rate && !s.delay && !s.jitter && !s.loss);

function checkShape(s: Shape | undefined, where: string): void {
  if (!s) return;
  if (s.jitter && !s.delay) throw new Error(`${where}: jitter needs a delay`);
}

/** Check profiles (match, shapes); returns them as given. */
export function checkProfiles(profiles: Profile[]): Profile[] {
  for (const p of profiles) {
    parseMatch(p.match);
    if (shapeEmpty(p.down) && shapeEmpty(p.up)) {
      throw new Error(`${p.match}: a profile needs down or up`);
    }
    checkShape(p.down, `${p.match} down`);
    checkShape(p.up, `${p.match} up`);
  }
  return profiles;
}

/** One shaped attachment on this host, in one direction. */
export interface QosClass {
  ip: string;
  rate?: string;
  delay?: string;
  jitter?: string;
  loss?: string;
}

/** The host's QoS, in network.json. */
export interface QosSpec {
  /** The IFB device the attachments' sent traffic is shaped on. */
  ifb: string;
  /** By destination, on the bridge's egress. */
  down: QosClass[];
  /** By source, on the IFB. */
  up: QosClass[];
}

const matches = (
  m: Match,
  l: { name: string; tags?: string[] },
): boolean =>
  m.kind === "any" ||
  (m.kind === "vm" ? l.name === m.vm : (l.tags ?? []).includes(m.tag));

const toClass = (ip: string, s: Shape): QosClass => ({
  ip,
  ...(s.rate ? { rate: s.rate } : {}),
  ...(s.delay ? { delay: s.delay } : {}),
  ...(s.jitter ? { jitter: s.jitter } : {}),
  ...(s.loss ? { loss: s.loss } : {}),
});

/**
 * This host's QoS: each attachment running here (by `worker`) gets the first
 * profile that matches it, the network's own list before owners' sets (sorted
 * by owner). Null when nothing here is shaped.
 */
export function compileQos(
  profiles: Profile[],
  leases: {
    name: string;
    ip: string;
    host: string;
    tags?: string[];
    kind?: string;
  }[],
  worker: string,
  ifb: string,
  owned: OwnedProfiles[] = [],
): QosSpec | null {
  const all = [
    ...profiles,
    ...owned.filter((o) => OWNER_RE.test(o.owner))
      .sort((a, b) => a.owner.localeCompare(b.owner))
      .flatMap((o) => o.profiles),
  ].flatMap((p) => {
    try {
      return [{ p, m: parseMatch(p.match) }];
    } catch {
      return [];
    }
  });
  const down: QosClass[] = [], up: QosClass[] = [];
  const here = leases.filter((l) => l.host === worker && l.kind !== "edge")
    .sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
  for (const l of here) {
    const hit = all.find((x) => matches(x.m, l))?.p;
    if (!hit) continue;
    if (!shapeEmpty(hit.down)) down.push(toClass(l.ip, hit.down!));
    if (!shapeEmpty(hit.up)) up.push(toClass(l.ip, hit.up!));
  }
  return down.length || up.length ? { ifb, down, up } : null;
}

const IPV4 = /^(\d{1,3})(\.\d{1,3}){3}$/;

/** Check network.json's `qos`; throws with what's wrong. */
export function checkQosSpec(q: QosSpec, bad: (what: string) => never): void {
  if (typeof q.ifb !== "string" || !/^[A-Za-z0-9_.-]{1,15}$/.test(q.ifb)) {
    bad(`qos ifb ${q.ifb}`);
  }
  for (const c of [...(q.down ?? []), ...(q.up ?? [])]) {
    if (!IPV4.test(c.ip ?? "")) bad(`qos address ${c.ip}`);
    if (c.rate !== undefined && !RATE_RE.test(c.rate)) {
      bad(`qos rate ${c.rate}`);
    }
    for (const t of [c.delay, c.jitter]) {
      if (t !== undefined && !TIME_RE.test(t)) bad(`qos time ${t}`);
    }
    if (c.loss !== undefined && !LOSS_RE.test(c.loss)) {
      bad(`qos loss ${c.loss}`);
    }
  }
  if (!Array.isArray(q.down) || !Array.isArray(q.up)) {
    bad("qos down and up must be lists");
  }
}

/** FNV-1a (64-bit) of a string, in base 36. */
export function fnv64(s: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(s)) {
    h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  }
  return h.toString(36);
}

/** The IFB link's alias for a tree: what apply compares to know it's loaded. */
export const qosAlias = (q: QosSpec) =>
  `overlay-qos ${fnv64(JSON.stringify(q))}`;

/** What the host has of the QoS tree. */
export interface QosState {
  /** The IFB link exists (and is an ifb). */
  ifb: boolean;
  ifbKind: string;
  ifbUp: boolean;
  /** The IFB link's alias ("" for none). */
  alias: string;
  /** The bridge's root qdisc, `<kind> <handle>` ("" for none or the default). */
  root: string;
  /** The bridge has an ingress qdisc. */
  ingress: boolean;
}

export const NO_QOS: QosState = {
  ifb: false,
  ifbKind: "",
  ifbUp: false,
  alias: "",
  root: "",
  ingress: false,
};

/** Our root on the bridge. */
export const QOS_ROOT = "htb 1:";

/** `tc -j qdisc show dev <bridge>` → its root (`<kind> <handle>`) and whether it has an ingress qdisc. */
export function parseQdiscs(json: string): { root: string; ingress: boolean } {
  const qs = JSON.parse(json || "[]") as Array<
    { kind?: string; handle?: string; root?: boolean; parent?: string }
  >;
  const r = qs.find((q) => q.root === true);
  return {
    // A link without a qdisc of its own shows noqueue (or none at all).
    root: r && r.kind !== "noqueue" ? `${r.kind} ${r.handle}` : "",
    ingress: qs.some((q) => q.kind === "ingress"),
  };
}

/** A step of the QoS plan (the shape of hostnet's Change). */
export interface QosChange {
  what: string;
  cmd: string;
  args: string[];
  remove?: boolean;
  unless?: string;
  qos: true;
}

/**
 * Every class gets a netem leaf, even one with a rate alone: HTB's default
 * leaf is a pfifo as long as the device's txqueuelen, and a bridge's is 0 (a
 * one-packet queue that drops nearly everything over the rate).
 */
const netemArgs = (c: QosClass): string[] => [
  "netem",
  "limit",
  String(NETEM_LIMIT),
  ...(c.delay ? ["delay", c.delay, ...(c.jitter ? [c.jitter] : [])] : []),
  ...(c.loss ? ["loss", c.loss] : []),
];

const describe = (c: QosClass) =>
  [
    c.rate,
    c.delay && `delay ${c.delay}${c.jitter ? ` ±${c.jitter}` : ""}`,
    c.loss && `loss ${c.loss}`,
  ].filter(Boolean).join(", ");

/** Classes, leaves and filters for one direction's tree on `dev`, picking by `dir` (dst or src) address. */
function tree(dev: string, list: QosClass[], dir: "dst" | "src"): QosChange[] {
  const cs: QosChange[] = [];
  list.forEach((c, i) => {
    const minor = (i + 0x10).toString(16);
    const rate = c.rate ?? UNLIMITED;
    const label = `${dir === "dst" ? "down" : "up"} ${c.ip}`;
    cs.push({
      what: `${label}: ${describe(c)} on ${dev}`,
      cmd: "tc",
      args: [
        "class",
        "add",
        "dev",
        dev,
        "parent",
        "1:",
        "classid",
        `1:${minor}`,
        "htb",
        "rate",
        rate,
        "ceil",
        rate,
      ],
      qos: true,
    });
    cs.push({
      what: `${label}: netem on ${dev} 1:${minor}`,
      cmd: "tc",
      args: [
        "qdisc",
        "add",
        "dev",
        dev,
        "parent",
        `1:${minor}`,
        "handle",
        `${minor}:`,
        ...netemArgs(c),
      ],
      qos: true,
    });
    cs.push({
      what: `${label}: classify by ${dir} on ${dev}`,
      cmd: "tc",
      args: [
        "filter",
        "add",
        "dev",
        dev,
        "parent",
        "1:",
        "protocol",
        "ip",
        "prio",
        "1",
        "u32",
        "match",
        "ip",
        dir,
        `${c.ip}/32`,
        "flowid",
        `1:${minor}`,
      ],
      qos: true,
    });
  });
  return cs;
}

const htbRoot = (dev: string): QosChange => ({
  what: `HTB root on ${dev}`,
  cmd: "tc",
  args: [
    "qdisc",
    "add",
    "dev",
    dev,
    "root",
    "handle",
    "1:",
    "htb",
    "default",
    "0",
  ],
  qos: true,
});

/**
 * The QoS changes for the bridge `br`: nothing when the host has the tree the
 * spec wants (by the IFB's alias), else the whole tree replaced; without a
 * spec, the tree taken away if the host has one.
 */
export function planQos(
  br: string,
  ifb: string,
  q: QosSpec | undefined,
  s: QosState,
): QosChange[] {
  const delRoot: QosChange = {
    what: `remove the QoS root on ${br}`,
    cmd: "tc",
    args: ["qdisc", "del", "dev", br, "root"],
    remove: true,
    qos: true,
  };
  const delIngress: QosChange = {
    what: `remove the QoS ingress on ${br}`,
    cmd: "tc",
    args: ["qdisc", "del", "dev", br, "ingress"],
    remove: true,
    qos: true,
  };
  if (!q) {
    const cs: QosChange[] = [];
    if (s.root === QOS_ROOT) cs.push(delRoot);
    if (s.ingress) cs.push(delIngress);
    // Only an IFB is ours to delete.
    if (s.ifb && s.ifbKind === "ifb") {
      cs.push({
        what: `remove ${ifb}`,
        cmd: "ip",
        args: ["link", "del", "dev", ifb],
        remove: true,
        qos: true,
      });
    }
    return cs;
  }
  if (s.ifb && s.ifbKind !== "ifb") {
    throw new Error(`${ifb} exists and isn't an IFB device`);
  }
  const alias = qosAlias(q);
  if (
    s.ifb && s.ifbUp && s.alias === alias && s.root === QOS_ROOT &&
    s.ingress === q.up.length > 0
  ) return [];
  const cs: QosChange[] = [];
  if (!s.ifb) {
    cs.push({
      what: `create IFB device ${ifb}`,
      cmd: "ip",
      args: ["link", "add", ifb, "type", "ifb"],
      unless: `ip link show dev ${ifb} >/dev/null 2>&1`,
      qos: true,
    });
  }
  cs.push(
    {
      what: `bring ${ifb} up`,
      cmd: "ip",
      args: ["link", "set", "dev", ifb, "up"],
      qos: true,
    },
    delRoot,
    delIngress,
    {
      what: `remove the QoS root on ${ifb}`,
      cmd: "tc",
      args: ["qdisc", "del", "dev", ifb, "root"],
      remove: true,
      qos: true,
    },
    htbRoot(br),
    ...tree(br, q.down, "dst"),
  );
  if (q.up.length) {
    cs.push(
      {
        what: `ingress on ${br}`,
        cmd: "tc",
        args: ["qdisc", "add", "dev", br, "handle", "ffff:", "ingress"],
        qos: true,
      },
      ...q.up.map((c): QosChange => ({
        what: `up ${c.ip}: send to ${ifb}`,
        cmd: "tc",
        args: [
          "filter",
          "add",
          "dev",
          br,
          "parent",
          "ffff:",
          "protocol",
          "ip",
          "prio",
          "1",
          "u32",
          "match",
          "ip",
          "src",
          `${c.ip}/32`,
          "action",
          "mirred",
          "egress",
          "redirect",
          "dev",
          ifb,
        ],
        qos: true,
      })),
      htbRoot(ifb),
      ...tree(ifb, q.up, "src"),
    );
  }
  // Last: a reload that stopped half way leaves the old alias, so the next apply loads it again.
  cs.push({
    what: `mark ${ifb} loaded (${alias})`,
    cmd: "ip",
    args: ["link", "set", "dev", ifb, "alias", alias],
    qos: true,
  });
  return cs;
}

/** A tc failure that means the kernel lacks a QoS module, explained. */
export function qosHint(stderr: string): string | null {
  return /unknown|could not be found|not supported/i.test(stderr)
    ? "the kernel lacks a QoS module (sch_htb, sch_netem, ifb, act_mirred, cls_u32); on Ubuntu install linux-modules-extra-$(uname -r)"
    : null;
}
