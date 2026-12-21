import { describe, expect, test } from "bun:test";
import type { FederationMemberListReply } from "@swamp-club/app-sdk";
import { formatAge, type MemberRead, memberStatus } from "./members.ts";
import { client, member, MEMBER_ID } from "../testing/fixtures.ts";

const NOW = "2026-12-18T01:00:00.000Z";

/** The member list as the app reads it: a reply, or the refusal's message. */
async function readMembers(
  members: NonNullable<Parameters<typeof client>[0]>["members"],
): Promise<MemberRead> {
  const c = await client({ members, now: NOW });
  return await c.request<FederationMemberListReply>("federation.member.list")
    .then(
      (reply) => ({ reply }),
      (e: Error) => ({ error: e.message }),
    );
}

describe("member status through the mock host (federation:read)", () => {
  test("online: last check-in and its age on the Hub's clock", async () => {
    const s = memberStatus(
      MEMBER_ID,
      await readMembers([member("online", "2026-12-18T00:59:30.000Z")]),
    );
    expect(s).toMatchObject({
      state: "online",
      name: "alpha",
      lastSeenAt: "2026-12-18T00:59:30.000Z",
      ageMs: 30_000,
      workers: 2,
      ready: true,
      error: null,
    });
  });

  test("stale: the Hub's own state, with how long ago", async () => {
    const s = memberStatus(
      MEMBER_ID,
      await readMembers([member("stale", "2026-12-18T00:40:00.000Z")]),
    );
    expect(s?.state).toBe("stale");
    expect(formatAge(s!.ageMs)).toBe("20 min");
  });

  test("missing: the recorded member id is not on the Hub", async () => {
    const s = memberStatus(
      MEMBER_ID,
      await readMembers([
        member("online", NOW, "11111111-2222-4333-8444-555555555555"),
      ]),
    );
    expect(s).toMatchObject({ state: "missing", memberId: MEMBER_ID });
  });

  test("never checked in: no age", async () => {
    const s = memberStatus(
      MEMBER_ID,
      await readMembers([member("offline", null)]),
    );
    expect(s).toMatchObject({
      state: "offline",
      lastSeenAt: null,
      ageMs: null,
    });
  });

  test("not enrolled: no member id recorded, nothing to match", () => {
    expect(memberStatus(null, null)?.state).toBe("not enrolled");
  });

  test("unavailable: a refused read (not a Hub) keeps its message", async () => {
    const read = await readMembers({ error: "federation is not enabled" });
    expect(read).toEqual({ error: "federation is not enabled" });
    expect(memberStatus(MEMBER_ID, read)).toMatchObject({
      state: "unavailable",
      error: "federation is not enabled",
    });
  });

  test("not read yet: null", () => {
    expect(memberStatus(MEMBER_ID, null)).toBeNull();
  });

  test("ages", () => {
    expect(formatAge(null)).toBe("–");
    expect(formatAge(45_000)).toBe("45 s");
    expect(formatAge(3 * 3600_000)).toBe("3 h");
    expect(formatAge(3 * 86400_000)).toBe("3 d");
  });
});
