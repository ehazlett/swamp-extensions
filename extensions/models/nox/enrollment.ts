/**
 * `@ehazlett/nox/enrollment` — the record of one host joining nox (behavior
 * `enroll-<host>`): who asked for it and when, when it joined and with which
 * components, and when it was removed. Pure data, so its methods run on
 * serve; it outlives the host's own records, which go when it's removed.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { ResourceName } from "../_lib/host/paths.ts";

/** One change to a host's enrollment: what happened, when and by whom. */
const Event = z.object({
  at: z.string(),
  event: z.enum(["requested", "joined", "updated", "removed"]),
  by: z.string().nullable(),
  detail: z.string().nullable(),
});

/** The enrollment record: where the host stands and how it got there. */
const EnrollmentSchema = z.object({
  host: z.string(),
  status: z.enum(["requested", "joined", "removed"]),
  requestedBy: z.string().nullable(),
  requestedAt: z.string().nullable(),
  /** When the Connect link stops working. */
  expiresAt: z.string().nullable(),
  joinedAt: z.string().nullable(),
  /** Component versions the host reported when it last joined or updated. */
  components: z.record(z.string(), z.string()),
  removedBy: z.string().nullable(),
  removedAt: z.string().nullable(),
  history: z.array(Event).describe(
    "Every request, join, update and removal, oldest first (the last 50)",
  ),
});
/** An enrollment record, as stored. */
type Enrollment = z.infer<typeof EnrollmentSchema>;

type Ctx = {
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
};

const Who = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/).describe(
  "Who did it (a nox-ui user)",
);
const RequestArgs = z.object({
  by: Who,
  expiresAt: z.string().describe("When the Connect link expires (ISO 8601)"),
});
const JoinedArgs = z.object({
  components: z.record(z.string(), z.string()).default({}).describe(
    "Versions on the host (swamp, cloud-hypervisor, nox-migrate, …)",
  ),
});
const UpdatedArgs = JoinedArgs;
const RemovedArgs = z.object({
  by: Who,
  detail: z.string().max(500).nullish(),
});

/** The host this enrollment is for (behavior `enroll-<host>`). Exported for tests. */
export function hostOf(definitionName: string): string {
  return ResourceName.parse(definitionName).replace(/^enroll-/, "");
}

/** Apply one event to the record. Exported for tests. */
export function applyEvent(
  prev: Enrollment | null,
  host: string,
  e: z.infer<typeof Event>,
  patch: Partial<Enrollment>,
): Enrollment {
  const base: Enrollment = prev ?? {
    host,
    status: "requested",
    requestedBy: null,
    requestedAt: null,
    expiresAt: null,
    joinedAt: null,
    components: {},
    removedBy: null,
    removedAt: null,
    history: [],
  };
  return EnrollmentSchema.parse({
    ...base,
    ...patch,
    history: [...base.history, e].slice(-50),
  });
}

async function record(
  ctx: Ctx,
  e: z.infer<typeof Event>,
  patch: Partial<Enrollment>,
) {
  const host = hostOf(ctx.definition.name);
  const prev = EnrollmentSchema.safeParse(await ctx.readResource("enrollment"));
  const next = applyEvent(prev.success ? prev.data : null, host, e, patch);
  ctx.logger.info("{host}: {event}", { host, event: e.event });
  return {
    dataHandles: [await ctx.writeResource("enrollment", "enrollment", next)],
  };
}

/** The `@ehazlett/nox/enrollment` behavior: a host's enrollment record (data only, on serve). */
export const behavior = {
  type: "@ehazlett/nox/enrollment",
  version: "2026.11.05.1",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    enrollment: {
      description:
        "Who connected this host and when; when it joined, updated and was removed",
      schema: EnrollmentSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    request: {
      description:
        "Record that a user started connecting this host (Hosts → Connect)",
      arguments: RequestArgs,
      execute: async (a: z.infer<typeof RequestArgs>, ctx: Ctx) => {
        const at = new Date().toISOString();
        return await record(ctx, {
          at,
          event: "requested",
          by: a.by,
          detail: null,
        }, {
          status: "requested",
          requestedBy: a.by,
          requestedAt: at,
          expiresAt: a.expiresAt,
          removedBy: null,
          removedAt: null,
        });
      },
    },
    joined: {
      description:
        "Record that the host joined and was set up, with its component versions",
      arguments: JoinedArgs,
      execute: async (a: z.infer<typeof JoinedArgs>, ctx: Ctx) => {
        const at = new Date().toISOString();
        return await record(ctx, {
          at,
          event: "joined",
          by: null,
          detail: null,
        }, { status: "joined", joinedAt: at, components: a.components });
      },
    },
    updated: {
      description:
        "Record that the host's nox components were refreshed (nox-bootstrap update)",
      arguments: UpdatedArgs,
      execute: async (a: z.infer<typeof UpdatedArgs>, ctx: Ctx) => {
        const at = new Date().toISOString();
        return await record(ctx, {
          at,
          event: "updated",
          by: null,
          detail: null,
        }, { components: a.components });
      },
    },
    removed: {
      description: "Record that the host was removed from nox",
      arguments: RemovedArgs,
      execute: async (a: z.infer<typeof RemovedArgs>, ctx: Ctx) => {
        const at = new Date().toISOString();
        return await record(ctx, {
          at,
          event: "removed",
          by: a.by,
          detail: a.detail ?? null,
        }, { status: "removed", removedBy: a.by, removedAt: at });
      },
    },
  },
};
