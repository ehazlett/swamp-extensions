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
 * Path rules impair traffic between groups rather than a whole link: a rule is
 * `{from, to, rate?, delay?, jitter?, loss?, reorder?, duplicate?, note?}`,
 * with the firewall's endpoints (a tag, `vm:<name>`, `any`; `to` may also be
 * `edge`, the members' edge addresses; `any` is the network's subnet, so
 * traffic to the outside is never impaired). Rules are ordered (the network's
 * own, then owners' sets by owner) and the first one whose `from` matches the
 * sender and `to` the destination wins. A rule is applied once, on the sending
 * host, on the IFB that already carries its attachments' sent traffic: the
 * sender's class (its up rate, or {@link UNLIMITED}) gets one child per rule
 * that can match it and a default child (its own up shaping) for the rest;
 * u32 filters pick the child by source and destination, in rule order. A rule
 * adds to the sender's up delay, jitter and loss (links in series), and its
 * rate is per sender, never above the sender's up rate. Traffic an edge
 * address sends doesn't cross the IFB, so `from: edge` isn't supported.
 *
 * The IFB link's alias holds a hash of the tree ({@link qosAlias}), so apply
 * reloads the tree only when the network's data changed it or the host lost it
 * (a reboot clears both). A reload replaces the whole tree, which drops what
 * was queued in it at that moment.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type Endpoint, OWNER_RE, parseEndpoint } from "./rules.ts";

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

/** A percentage for reorder and duplicate, 0–100. */
export const PCT_RE = LOSS_RE;

export const PathSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  rate: ShapeSchema.shape.rate,
  delay: ShapeSchema.shape.delay,
  jitter: ShapeSchema.shape.jitter,
  loss: ShapeSchema.shape.loss,
  reorder: z.string().regex(PCT_RE, "a percentage like 25%").optional(),
  duplicate: z.string().regex(PCT_RE, "a percentage like 1%").optional(),
  /** Optional note shown with the rule. */
  note: z.string().max(200).optional(),
}).strict();
export type PathRule = z.infer<typeof PathSchema>;

/** The most path rules one sender can be given (one HTB child each, under its class). */
export const MAX_PATHS = 200;

/** One owner's set: link profiles and path rules. */
export interface OwnedProfiles {
  owner: string;
  profiles: Profile[];
  paths?: PathRule[];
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

/** Check path rules (endpoints, impairments); returns them normalised (trimmed, lower-case endpoints). */
export function checkPaths(paths: PathRule[]): PathRule[] {
  if (paths.length > MAX_PATHS) {
    throw new Error(`${paths.length} path rules: at most ${MAX_PATHS}`);
  }
  return paths.map((r, i) => {
    const where = `path rule ${i + 1} (${r.from} -> ${r.to})`;
    try {
      if (parseEndpoint(r.from).kind === "edge") {
        throw new Error(
          `from: edge isn't supported: what an edge address sends doesn't cross the IFB rules are applied on`,
        );
      }
      parseEndpoint(r.to);
    } catch (err) {
      throw new Error(`${where}: ${(err as Error).message}`);
    }
    if (
      !r.rate && !r.delay && !r.loss && !r.reorder && !r.duplicate
    ) {
      throw new Error(
        `${where}: a rule needs rate, delay, loss, reorder or duplicate`,
      );
    }
    if (r.jitter && !r.delay) throw new Error(`${where}: jitter needs a delay`);
    if (r.reorder && !r.delay) {
      throw new Error(
        `${where}: reorder needs a delay (netem reorders by sending some packets without it)`,
      );
    }
    return {
      ...r,
      from: r.from.trim().toLowerCase(),
      to: r.to.trim().toLowerCase(),
    };
  });
}

/** One rule's impairment of one sender's traffic to some destinations (on the IFB). */
export interface QosPath {
  /** The destinations, as CIDR (`<ip>/32`, or the subnet for `any`), in order. */
  to: string[];
  rate?: string;
  delay?: string;
  jitter?: string;
  loss?: string;
  reorder?: string;
  duplicate?: string;
}

/** One shaped attachment on this host, in one direction. */
export interface QosClass {
  ip: string;
  rate?: string;
  delay?: string;
  jitter?: string;
  loss?: string;
  /** Up only: the path rules this sender's traffic is impaired by, first match first. */
  paths?: QosPath[];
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

/** A time (TIME_RE) in microseconds. */
export function timeUs(t: string): number {
  const m = /^(\d+(?:\.\d+)?)(us|ms|s)$/.exec(t);
  if (!m) throw new Error(`bad time ${t}`);
  return Number(m[1]) * { us: 1, ms: 1e3, s: 1e6 }[m[2] as "us" | "ms" | "s"];
}

/** A rate (RATE_RE) in bit/s (tc's kbit is 1000 bit/s). */
export function rateBits(r: string): number {
  const m = /^(\d+(?:\.\d+)?)(kbit|mbit|gbit)$/.exec(r);
  if (!m) throw new Error(`bad rate ${r}`);
  return Number(m[1]) *
    { kbit: 1e3, mbit: 1e6, gbit: 1e9 }[m[2] as "kbit" | "mbit" | "gbit"];
}

/** Two times in series: as given when one is missing, else their sum in us. */
function addTimes(a?: string, b?: string): string | undefined {
  if (!a || !b) return a ?? b;
  return `${Math.round(timeUs(a) + timeUs(b))}us`;
}

/** Two losses in series: as given when one is missing, else 1-(1-a)(1-b). */
function addLoss(a?: string, b?: string): string | undefined {
  if (!a || !b) return a ?? b;
  const [x, y] = [parseFloat(a) / 100, parseFloat(b) / 100];
  const pct = (1 - (1 - x) * (1 - y)) * 100;
  return `${Number(pct.toFixed(4))}%`;
}

/** The lower of two rates (either may be missing). */
function minRate(a?: string, b?: string): string | undefined {
  if (!a || !b) return a ?? b;
  return rateBits(a) <= rateBits(b) ? a : b;
}

type QosLease = {
  name: string;
  ip: string;
  host: string;
  tags?: string[];
  kind?: string;
};

const byIp = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

/**
 * A sender's paths: each rule whose `from` matches it, in order, with the
 * destinations no earlier rule took (a rule naming none left is dropped; after
 * `any`, nothing is left). The sender's up delay, jitter and loss add to each
 * rule's; its up rate caps the rule's.
 */
function pathsOf(
  sender: QosLease,
  up: Shape | undefined,
  rules: { r: PathRule; from: Match; to: Endpoint }[],
  leases: QosLease[],
  subnet: string,
): QosPath[] {
  const taken = new Set<string>();
  let all = false;
  const out: QosPath[] = [];
  const attachments = leases.filter((l) => l.kind !== "edge");
  for (const { r, from, to } of rules) {
    if (all) break;
    if (!matches(from, sender)) continue;
    let dst: string[];
    if (to.kind === "any") {
      if (!subnet) continue;
      dst = [subnet];
      all = true;
    } else {
      const ips = to.kind === "edge"
        ? leases.filter((l) => l.kind === "edge").map((l) => l.ip)
        : attachments.filter((l) => matches(to, l)).map((l) => l.ip);
      dst = [...new Set(ips)].filter((ip) => ip !== sender.ip && !taken.has(ip))
        .sort(byIp).map((ip) => `${ip}/32`);
      for (const d of dst) taken.add(d.slice(0, -3));
    }
    if (!dst.length) continue;
    const delay = addTimes(up?.delay, r.delay);
    const jitter = addTimes(up?.jitter, r.jitter);
    const loss = addLoss(up?.loss, r.loss);
    const rate = minRate(r.rate, up?.rate);
    out.push({
      to: dst,
      ...(rate && r.rate ? { rate } : {}),
      ...(delay ? { delay } : {}),
      ...(jitter ? { jitter } : {}),
      ...(loss ? { loss } : {}),
      ...(r.reorder ? { reorder: r.reorder } : {}),
      ...(r.duplicate ? { duplicate: r.duplicate } : {}),
    });
  }
  return out;
}

/**
 * This host's QoS: each attachment running here (by `worker`) gets the first
 * profile that matches it, the network's own list before owners' sets (sorted
 * by owner), and the path rules (likewise ordered) whose `from` matches it.
 * `subnet` is what `to: any` means. Null when nothing here is shaped.
 */
export function compileQos(
  profiles: Profile[],
  leases: QosLease[],
  worker: string,
  ifb: string,
  owned: OwnedProfiles[] = [],
  paths: PathRule[] = [],
  subnet = "",
): QosSpec | null {
  const sets = owned.filter((o) => OWNER_RE.test(o.owner))
    .sort((a, b) => a.owner.localeCompare(b.owner));
  const all = [...profiles, ...sets.flatMap((o) => o.profiles)].flatMap((p) => {
    try {
      return [{ p, m: parseMatch(p.match) }];
    } catch {
      return [];
    }
  });
  const rules = [...paths, ...sets.flatMap((o) => o.paths ?? [])].flatMap(
    (r) => {
      try {
        const from = parseEndpoint(r.from), to = parseEndpoint(r.to);
        return from.kind === "edge" ? [] : [{ r, from: from as Match, to }];
      } catch {
        return [];
      }
    },
  );
  const down: QosClass[] = [], up: QosClass[] = [];
  const here = leases.filter((l) => l.host === worker && l.kind !== "edge")
    .sort((a, b) => byIp(a.ip, b.ip));
  for (const l of here) {
    const hit = all.find((x) => matches(x.m, l))?.p;
    if (!shapeEmpty(hit?.down)) down.push(toClass(l.ip, hit!.down!));
    const ps = pathsOf(l, hit?.up, rules, leases, subnet).slice(0, MAX_PATHS);
    if (!shapeEmpty(hit?.up) || ps.length) {
      up.push({
        ...toClass(l.ip, hit?.up ?? {}),
        ...(ps.length ? { paths: ps } : {}),
      });
    }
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
    if (c.paths === undefined) continue;
    if (!Array.isArray(c.paths) || c.paths.length > MAX_PATHS) {
      bad(`qos paths of ${c.ip}`);
    }
    for (const p of c.paths) {
      if (!Array.isArray(p.to) || !p.to.length) bad(`qos path of ${c.ip}`);
      for (const d of p.to) {
        const [ip, len, ...rest] = String(d).split("/");
        if (
          rest.length || !IPV4.test(ip) || !/^\d{1,2}$/.test(len ?? "") ||
          Number(len) > 32
        ) bad(`qos path destination ${d}`);
      }
      if (p.rate !== undefined && !RATE_RE.test(p.rate)) {
        bad(`qos rate ${p.rate}`);
      }
      for (const t of [p.delay, p.jitter]) {
        if (t !== undefined && !TIME_RE.test(t)) bad(`qos time ${t}`);
      }
      for (const v of [p.loss, p.reorder, p.duplicate]) {
        if (v !== undefined && !LOSS_RE.test(v)) bad(`qos percentage ${v}`);
      }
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
const netemArgs = (c: Omit<QosPath, "to">): string[] => [
  "netem",
  "limit",
  String(NETEM_LIMIT),
  ...(c.delay ? ["delay", c.delay, ...(c.jitter ? [c.jitter] : [])] : []),
  ...(c.loss ? ["loss", c.loss] : []),
  ...(c.reorder ? ["reorder", c.reorder] : []),
  ...(c.duplicate ? ["duplicate", c.duplicate] : []),
];

const describe = (c: Omit<QosPath, "to">) =>
  [
    c.rate,
    c.delay && `delay ${c.delay}${c.jitter ? ` ±${c.jitter}` : ""}`,
    c.loss && `loss ${c.loss}`,
    c.reorder && `reorder ${c.reorder}`,
    c.duplicate && `duplicate ${c.duplicate}`,
  ].filter(Boolean).join(", ") || "unshaped";

/** A path child's guaranteed rate: tiny, so it always borrows and its parent's (the sender's) rate caps it. */
const CHILD_RATE = "1kbit";
/** A path child's quantum (one full frame; the default from CHILD_RATE would be tiny). */
const CHILD_QUANTUM = "1514";

const htbClass = (
  dev: string,
  parent: string,
  classid: string,
  rate: string,
  ceil: string,
  child = false,
): string[] => [
  "class",
  "add",
  "dev",
  dev,
  "parent",
  parent,
  "classid",
  classid,
  "htb",
  "rate",
  rate,
  "ceil",
  ceil,
  ...(child ? ["quantum", CHILD_QUANTUM] : []),
];

const netemLeaf = (
  dev: string,
  minor: string,
  c: Omit<QosPath, "to">,
): string[] => [
  "qdisc",
  "add",
  "dev",
  dev,
  "parent",
  `1:${minor}`,
  "handle",
  `${minor}:`,
  ...netemArgs(c),
];

const u32 = (
  dev: string,
  prio: number,
  match: string[],
  minor: string,
): string[] => [
  "filter",
  "add",
  "dev",
  dev,
  "parent",
  "1:",
  "protocol",
  "ip",
  "prio",
  String(prio),
  "u32",
  ...match,
  "flowid",
  `1:${minor}`,
];

/**
 * A sender with path rules: its class (its up rate) with a default child (its
 * own up shaping) and one child per path (`<sender+1><path>` in hex, so they
 * never meet the senders' `1:10`–`1:ff`), each with a netem leaf. Each path's
 * filters (by source and destination) come at prio = its place + 1, the
 * sender's catch-all after them.
 */
function pathTree(
  dev: string,
  c: QosClass,
  i: number,
  minor: string,
  label: string,
): QosChange[] {
  const paths = c.paths ?? [];
  const ceil = c.rate ?? UNLIMITED;
  const kid = (j: number) => (((i + 1) << 8) | j).toString(16);
  const childRate = (r: string) =>
    rateBits(r) < rateBits(CHILD_RATE) ? r : CHILD_RATE;
  const cs: QosChange[] = [{
    what: `${label}: ${c.rate ?? "unlimited"} on ${dev}`,
    cmd: "tc",
    args: htbClass(dev, "1:", `1:${minor}`, ceil, ceil),
    qos: true,
  }];
  const own = { ...c, paths: undefined };
  [own, ...paths].forEach((p, j) => {
    const k = kid(j), r = p.rate ?? ceil;
    const what = j === 0 ? `${label} (default)` : `${label} path ${j}`;
    cs.push(
      {
        what: `${what}: ${describe(p)} on ${dev} 1:${k}`,
        cmd: "tc",
        args: htbClass(dev, `1:${minor}`, `1:${k}`, childRate(r), r, true),
        qos: true,
      },
      {
        what: `${what}: netem on ${dev} 1:${k}`,
        cmd: "tc",
        args: netemLeaf(dev, k, p),
        qos: true,
      },
    );
  });
  paths.forEach((p, j) => {
    for (const d of p.to) {
      cs.push({
        what: `${label} path ${j + 1}: classify to ${d} on ${dev}`,
        cmd: "tc",
        args: u32(dev, j + 1, [
          "match",
          "ip",
          "src",
          `${c.ip}/32`,
          "match",
          "ip",
          "dst",
          d,
        ], kid(j + 1)),
        qos: true,
      });
    }
  });
  cs.push({
    what: `${label} (default): classify by src on ${dev}`,
    cmd: "tc",
    args: u32(
      dev,
      paths.length + 1,
      ["match", "ip", "src", `${c.ip}/32`],
      kid(0),
    ),
    qos: true,
  });
  return cs;
}

/** Classes, leaves and filters for one direction's tree on `dev`, picking by `dir` (dst or src) address. */
function tree(dev: string, list: QosClass[], dir: "dst" | "src"): QosChange[] {
  const cs: QosChange[] = [];
  list.forEach((c, i) => {
    const minor = (i + 0x10).toString(16);
    const rate = c.rate ?? UNLIMITED;
    const label = `${dir === "dst" ? "down" : "up"} ${c.ip}`;
    if (dir === "src" && c.paths?.length) {
      cs.push(...pathTree(dev, c, i, minor, label));
      return;
    }
    cs.push(
      {
        what: `${label}: ${describe(c)} on ${dev}`,
        cmd: "tc",
        args: htbClass(dev, "1:", `1:${minor}`, rate, rate),
        qos: true,
      },
      {
        what: `${label}: netem on ${dev} 1:${minor}`,
        cmd: "tc",
        args: netemLeaf(dev, minor, c),
        qos: true,
      },
      {
        what: `${label}: classify by ${dir} on ${dev}`,
        cmd: "tc",
        args: u32(dev, 1, ["match", "ip", dir, `${c.ip}/32`], minor),
        qos: true,
      },
    );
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
  if (/duplicating netem/i.test(stderr)) {
    return "this kernel refuses a netem duplicate beside other netems in one tree; drop duplicate from the path rules";
  }
  return /unknown|could not be found|not supported/i.test(stderr)
    ? "the kernel lacks a QoS module (sch_htb, sch_netem, ifb, act_mirred, cls_u32); on Ubuntu install linux-modules-extra-$(uname -r)"
    : null;
}
