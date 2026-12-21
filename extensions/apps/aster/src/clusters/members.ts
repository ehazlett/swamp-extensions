import type {
  FederationMember,
  FederationMemberListReply,
} from "@swamp-club/app-sdk";

/**
 * A cluster's federation membership as the Hub sees it. The Hub's own states,
 * plus `missing` (the cluster recorded a member id the Hub does not list),
 * `not enrolled` (no member id yet) and `unavailable` (the read failed).
 */
export type MemberState =
  | FederationMember["status"]
  | "missing"
  | "not enrolled"
  | "unavailable";

export interface MemberStatus {
  state: MemberState;
  memberId: string | null;
  name: string | null;
  swampVersion: string | null;
  lastSeenAt: string | null;
  /** Since the last check-in, on the Hub's clock when it sent one. */
  ageMs: number | null;
  workers: number | null;
  ready: boolean | null;
  /** Why the state is unavailable. */
  error: string | null;
}

const none = (state: MemberState, memberId: string | null): MemberStatus => ({
  state,
  memberId,
  name: null,
  swampVersion: null,
  lastSeenAt: null,
  ageMs: null,
  workers: null,
  ready: null,
  error: null,
});

/** The member list read: a reply, or why there is none. */
export type MemberRead =
  | { reply: FederationMemberListReply; error?: undefined }
  | { reply?: undefined; error: string }
  | null;

/**
 * Matches the cluster's recorded member id against the Hub's members. `read`
 * null means the list has not arrived yet.
 */
export function memberStatus(
  memberId: string | null,
  read: MemberRead,
  now: number = Date.now(),
): MemberStatus | null {
  if (!memberId) return none("not enrolled", null);
  if (read === null) return null;
  if (read.error !== undefined) {
    return { ...none("unavailable", memberId), error: read.error };
  }
  const member = read.reply.members.find((m) => m.memberId === memberId);
  if (!member) return none("missing", memberId);
  const lastSeenAt = member.live?.lastSeenAt ?? null;
  const hubNow = read.reply.now ? Date.parse(read.reply.now) : now;
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return {
    state: member.status,
    memberId,
    name: member.name,
    swampVersion: member.fingerprint?.swampVersion ?? null,
    lastSeenAt,
    ageMs: Number.isFinite(seen) && Number.isFinite(hubNow)
      ? Math.max(0, hubNow - seen)
      : null,
    workers: member.fingerprint?.workers?.total ?? null,
    ready: member.live?.instances?.[0]?.runtime?.ready ??
      member.fingerprint?.ready ?? null,
    error: null,
  };
}

/** "45 s", "12 min", "3 h", "2 d". */
export function formatAge(ms: number | null): string {
  if (ms === null) return "–";
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 90) return `${min} min`;
  const h = Math.round(min / 60);
  if (h < 36) return `${h} h`;
  return `${Math.round(h / 24)} d`;
}
