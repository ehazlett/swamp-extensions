// A cluster's address on the internet, without React: how it stands, from the
// record the cluster writes (`public`), and who a form lets in. The cluster
// and its provider decide what works; their words are shown.
import type { ClusterModel, RunEntry } from "./clusters.ts";
import { desiredOf } from "./clusters.ts";
import { type Fields, object, strings, text } from "./records.ts";

/**
 * `planned`: a new cluster is to get one. `working`: it is being set up or
 * taken away. `waiting`: a person has to approve the serve at Swamp Club.
 * `open`: it works. `stopped`: half done.
 */
export type AddressState =
  | "planned"
  | "working"
  | "waiting"
  | "open"
  | "stopped";

export interface Address {
  state: AddressState;
  hostname: string | null;
  admins: string[];
  collectives: string[];
  /** While `waiting`: where to approve, and the code to compare. */
  signIn: { url: string; code: string } | null;
  reason: string;
}

const HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/;

export const isAddressRun = (r: { kind: string }) =>
  r.kind === "public" || r.kind === "private";

/** How the address stands, or null for a cluster that has none. */
export function addressOf(
  m: ClusterModel,
  ends: { has(runId: string): boolean } = new Map(),
): Address | null {
  const f = m.public;
  const status = text(f?.status);
  if (!f || !status || status === "closed" || status === "refused") return null;
  if (desiredOf(m).state === "absent") return null;
  const run = m.runs.find((r) => r.runId === text(f.run));
  // Its run is over, and the record was left on the way.
  const over = run !== undefined &&
    (run.status !== "running" || ends.has(run.runId));
  const state: AddressState = status === "open" || status === "kept"
    ? "open"
    : status === "stopped" || over
    ? "stopped"
    : status === "waiting"
    ? "waiting"
    : "working";
  const hostname = text(f.hostname);
  const ask = object(f.signIn);
  const url = text(ask?.url);
  const code = text(ask?.code);
  return {
    state,
    hostname: hostname && HOST.test(hostname) ? hostname : null,
    admins: strings(f.admins),
    collectives: strings(f.collectives),
    signIn: state === "waiting" && url?.startsWith("https://") && code
      ? { url, code }
      : null,
    reason: text(f.reason) ?? "",
  };
}

/** The last try to open or change the address, when it did not work. */
export function failedTry(m: ClusterModel): RunEntry | null {
  const last = m.runs.find(isAddressRun);
  return last && (last.status === "failed" || last.status === "refused")
    ? last
    : null;
}

/** Whether a refusal is about the Hub's shared Swamp Club key. */
export const needsKey = (reason: string | null | undefined) =>
  // The second is what an older run says.
  /swamp auth token create|club-key\.sh/.test(reason ?? "");

/** The cluster template, which knows where the key is. */
export const KEY_CHECK = {
  behavior: "aster-cluster-template",
  type: "@ehazlett/aster/cluster-template",
  method: "checkKey",
  record: "key",
} as const;

/** Where the key and its sign-in token are in the Hub's vaults. */
export interface KeyPlace {
  club: { vault: string; key: string };
  signin: { vault: string; key: string };
}
const PLACE: KeyPlace = {
  club: { vault: "aster", key: "member-club" },
  signin: { vault: "aster", key: "member-signin" },
};

/** What the Hub says of the key: `reason` when it will not do. */
export interface KeyCheck {
  state: "fits" | "refused" | "unknown";
  reason: string;
  place: KeyPlace;
}

const WORD = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export function keyCheckOf(f: Fields): KeyCheck {
  const place = (v: unknown, or: KeyPlace["club"]) => {
    const vault = text(object(v)?.vault);
    const key = text(object(v)?.key);
    // They go into a command.
    return vault && key && WORD.test(vault) && WORD.test(key)
      ? { vault, key }
      : or;
  };
  return {
    state: f.status === "fits" || f.status === "refused" ? f.status : "unknown",
    reason: text(f.reason) ?? "",
    place: {
      club: place(f.club, PLACE.club),
      signin: place(f.signin, PLACE.signin),
    },
  };
}

/**
 * What makes a right one and stores it, without showing it. The app does not
 * know the reader's collective: they fill it in. One chain, so that nothing is
 * stored when no key was made.
 */
export const keyCommand = (hub: string, { club, signin } = PLACE) =>
  `HUB=${hub}
COLLECTIVE=YOUR-COLLECTIVE
jq --version >/dev/null &&
KEY=$(swamp auth token create --collective "$COLLECTIVE" --scopes 'serve:*,oauth:manage' --name aster-clusters --json) &&
printf %s "$KEY" | jq -j .key | swamp vault put ${club.vault} ${club.key} --server "$HUB" --yes &&
printf %s "$KEY" | jq -j .signinToken | swamp vault put ${signin.vault} ${signin.key} --server "$HUB" --yes
unset KEY`;

/** Who gets in, as typed. */
export interface AccessForm {
  on: boolean;
  admins: string;
  collectives: string;
}
export const noAccess = (): AccessForm => ({
  on: false,
  admins: "",
  collectives: "",
});
export const namesOf = (typed: string): string[] => [
  ...new Set(
    typed.split(/[\s,]+/).map((s) => s.replace(/^@/, "")).filter(Boolean),
  ),
];
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** What a workflow would refuse about it before it starts, in words. */
export function accessProblem(f: AccessForm): string {
  const admins = namesOf(f.admins);
  const collectives = namesOf(f.collectives);
  const bad = [...admins, ...collectives].find((n) => !NAME.test(n));
  if (bad) return `${bad} is not a Swamp Club name.`;
  if (admins.length === 0) {
    return "Name at least one person who gets every right.";
  }
  return admins.length > 16 || collectives.length > 16
    ? "At most 16 of each."
    : "";
}
export const accessInputs = (f: AccessForm) => ({
  admins: namesOf(f.admins),
  collectives: namesOf(f.collectives),
});

export const ADDRESS_SAYS: Record<AddressState, string> = {
  planned: "Address on the internet, named by the provider",
  working: "Address being set up",
  waiting: "Waiting for your approval",
  open: "Open, with Swamp Club sign-in",
  stopped: "Address half done",
};
