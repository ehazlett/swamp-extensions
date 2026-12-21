/**
 * `@ehazlett/alert/rules` — evaluate threshold, status, and staleness rules
 * against the latest probe samples (`ehazlett.probe.sample/v1`), keep each
 * alert's state between runs, and record the transitions worth notifying.
 *
 * Read-only toward the hosts: it reads samples other models wrote and writes
 * only its own state.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { SAMPLE_SCHEMA } from "../../_lib/sample.ts";
import { TRANSITIONS_INSTANCE } from "../../_lib/alert.ts";
import {
  DurationSchema,
  evaluate,
  parseDuration,
  RouteSchema,
  RulesSchema,
  type State,
  StateSchema,
  type Transition,
  TRANSITIONS_SCHEMA,
  TransitionsSchema,
} from "./engine.ts";

const GlobalArgsSchema = z.strictObject({
  rules: RulesSchema.default([
    { name: "probe-stale", staleAfter: "15m", severity: "crit" },
  ])
    .describe(
      "Threshold ({metric, warn, crit}), status ({status}), and staleness ({staleAfter}) rules",
    ),
  routes: z.array(RouteSchema).default([]).describe(
    "Ordered routes; each transition goes to the notifiers of the first route that matches",
  ),
  forgetAfter: DurationSchema.default("7d").describe(
    "Resolve alerts for a target that has sent no usable sample for this long",
  ),
  sources: z.array(z.string().min(1)).min(1).optional().describe(
    "Read samples only from these models; by default every sample in the repository is read",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const EvaluateArgsSchema = z.object({});

/** A record as returned by `readModelData` and `queryData`. */
type DataRecord = { attributes?: unknown };

type Context = {
  globalArgs: GlobalArgs;
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  queryData?: (predicate: string) => Promise<unknown[]>;
  readModelData?: (model: string) => Promise<DataRecord[]>;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/** Instance name of the persisted alert state. */
export const STATE_INSTANCE = "current";
/** Instance name of the latest run's transitions (shared with notify/*). */
export { TRANSITIONS_INSTANCE };

async function readSamples(ctx: Context): Promise<unknown[]> {
  const isSample = (a: unknown): boolean =>
    typeof a === "object" && a !== null &&
    (a as Record<string, unknown>).schema === SAMPLE_SCHEMA;
  const sources = ctx.globalArgs.sources;
  let records: DataRecord[];
  if (sources) {
    if (!ctx.readModelData) {
      throw new Error("this swamp does not provide readModelData");
    }
    const read = ctx.readModelData;
    const perModel = await Promise.all(sources.map((m) => read(m)));
    for (const [i, own] of perModel.entries()) {
      // An empty source is usually a typo; say so rather than stay silent.
      if (!own.some((r) => isSample(r.attributes))) {
        ctx.logger.warning("Source model {model} has no probe samples", {
          model: sources[i],
        });
      }
    }
    records = perModel.flat();
  } else {
    if (!ctx.queryData) {
      throw new Error("this swamp does not provide queryData");
    }
    records = await ctx.queryData(
      `attributes.schema == "${SAMPLE_SCHEMA}"`,
    ) as DataRecord[];
  }
  return records.map((r) => r.attributes).filter(isSample);
}

async function readState(ctx: Context): Promise<State | null> {
  if (!ctx.readResource) {
    // Reading nothing would look like a first run every time and re-notify
    // every firing alert.
    throw new Error("This swamp cannot read stored data (readResource)");
  }
  const raw = await ctx.readResource(STATE_INSTANCE);
  if (raw === null) return null;
  const parsed = StateSchema.safeParse(raw);
  if (!parsed.success) {
    ctx.logger.warning(
      "Previous alert state is unreadable; starting fresh, so firing alerts will notify again",
    );
    return null;
  }
  return parsed.data;
}

/** The `@ehazlett/alert/rules` model. */
export const model = {
  type: "@ehazlett/alert/rules",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    state: {
      description:
        "Active (pending and firing) alerts, carried between runs (ehazlett.alert.state/v1)",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    transitions: {
      description:
        "The notify-worthy changes of the latest run, empty when nothing changed (ehazlett.alert.transitions/v1)",
      schema: TransitionsSchema,
      lifetime: "infinite",
      garbageCollection: 500,
    },
  },
  methods: {
    evaluate: {
      description:
        "Evaluate every rule against the latest probe samples and record alert transitions",
      arguments: EvaluateArgsSchema,
      execute: async (
        args: { _now?: Date },
        context: Context,
      ): Promise<{ dataHandles: { name: string }[] }> => {
        const g = context.globalArgs;
        context.logger.info("Evaluating {rules} rule(s)", {
          rules: g.rules.length,
        });
        const [samples, previous] = await Promise.all([
          readSamples(context),
          readState(context),
        ]);
        const out = evaluate({
          rules: g.rules,
          routes: g.routes,
          samples,
          previous,
          now: args._now ?? new Date(),
          forgetAfterMs: parseDuration(g.forgetAfter),
        });
        for (const p of out.problems) {
          context.logger.warning("{problem}", { problem: p });
        }
        for (const t of out.transitions) logTransition(context, t);
        const transitions = TransitionsSchema.parse({
          schema: TRANSITIONS_SCHEMA,
          evaluatedAt: out.state.evaluatedAt,
          transitions: out.transitions,
        });
        const state = StateSchema.parse(out.state);
        // Transitions first: if the state write then fails, the next run
        // still holds the old state and repeats these transitions. A repeated
        // notification is recoverable; a lost one is not.
        const transitionsHandle = await context.writeResource(
          "transitions",
          TRANSITIONS_INSTANCE,
          transitions,
        );
        const stateHandle = await context.writeResource(
          "state",
          STATE_INSTANCE,
          state,
        );
        const firing = out.state.alerts.filter((a) => a.state === "firing");
        context.logger.info(
          "Evaluated {samples} sample(s): {firing} firing, {pending} pending, {transitions} transition(s)",
          {
            samples: out.sampleCount,
            firing: firing.length,
            pending: out.state.alerts.length - firing.length,
            transitions: out.transitions.length,
          },
        );
        return { dataHandles: [stateHandle, transitionsHandle] };
      },
    },
  },
};

function logTransition(ctx: Context, t: Transition): void {
  const routed = t.notify.length ? t.notify.join(", ") : "no route";
  ctx.logger.info("{kind} {severity} {rule}: {summary} -> {routed}", {
    kind: t.kind,
    severity: t.severity,
    rule: t.rule,
    summary: t.summary,
    routed,
  });
}
