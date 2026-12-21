/**
 * The alert evaluation engine: a pure function from rules, routes, the latest
 * probe samples, and the previous alert state to the next state and the
 * transitions worth notifying about. No I/O, no clock — the caller supplies
 * `now` — so every behaviour is testable with plain values.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  MetricSchema,
  type Sample,
  SAMPLE_SCHEMA,
  StatusSchema as SampleStatusSchema,
} from "../../_lib/sample.ts";
import {
  type Severity,
  SeveritySchema,
  type Transition,
  TRANSITIONS_SCHEMA,
  TransitionSchema,
  TransitionsSchema,
} from "../../_lib/alert.ts";

// The transitions contract lives in _lib/alert.ts, shared with notify/*.
export {
  type Severity,
  type Transition,
  TRANSITIONS_SCHEMA,
  TransitionSchema,
  TransitionsSchema,
};

// --- configuration ----------------------------------------------------------

/** Schema identifier of the persisted alert state. */
export const STATE_SCHEMA = "ehazlett.alert.state/v1" as const;

const DURATION = /^(\d+[smhd])+$/;
const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Milliseconds in a duration such as `90s`, `30m`, or `1h30m`. */
export function parseDuration(text: string): number {
  if (!DURATION.test(text)) throw new Error(`invalid duration: ${text}`);
  let ms = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)([smhd])/g)) {
    ms += Number(n) * UNIT_MS[unit];
  }
  if (ms <= 0) throw new Error(`duration must be positive: ${text}`);
  return ms;
}

/** A duration such as `90s`, `30m`, or `1h30m`. */
export const DurationSchema = z.string().regex(DURATION, {
  message: "a duration such as 90s, 30m, 2h, or 1h30m",
}).refine((d) => {
  try {
    parseDuration(d);
    return true;
  } catch {
    return false;
  }
}, { message: "duration must be positive" });

const LabelsSchema = z.record(z.string(), z.string());

const common = {
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, {
    message: "letters, digits, '.', '_' and '-', starting alphanumeric",
  }).describe("Unique rule name; part of every alert's identity"),
  description: z.string().min(1).optional().describe(
    "Operator-facing text carried on every transition, e.g. a runbook link",
  ),
  probe: z.string().min(1).optional().describe(
    "Only samples from this probe type, e.g. @ehazlett/probe/system",
  ),
  target: z.string().min(1).optional().describe(
    "Only samples from this target",
  ),
};

const seriesCommon = {
  ...common,
  where: LabelsSchema.optional().describe(
    "Only series whose labels include all of these",
  ),
  for: z.number().int().min(1).max(1000).default(1).describe(
    "Consecutive breaching samples before the alert fires",
  ),
  renotifyAfter: DurationSchema.optional().describe(
    "Re-notify while firing at this interval, e.g. 4h",
  ),
};

const OpSchema = z.enum([">=", ">", "<=", "<"]);

const ThresholdRuleSchema = z.strictObject({
  ...seriesCommon,
  metric: z.string().min(1).describe("Metric name to compare"),
  op: OpSchema.default(">=").describe(
    "Comparison that counts as a breach: >=, >, <=, or <",
  ),
  warn: z.number().finite().optional().describe("warn threshold"),
  crit: z.number().finite().optional().describe("crit threshold"),
}).superRefine((r, ctx) => {
  if (r.warn === undefined && r.crit === undefined) {
    ctx.addIssue({
      code: "custom",
      message: `rule ${r.name}: set warn, crit, or both`,
    });
  }
  if (r.warn !== undefined && r.crit !== undefined) {
    const above = r.op === ">=" || r.op === ">";
    if (above ? r.warn > r.crit : r.warn < r.crit) {
      ctx.addIssue({
        code: "custom",
        message: `rule ${r.name}: warn must be ${
          above ? "at or below" : "at or above"
        } crit for op ${r.op}`,
      });
    }
  }
});

const StatusRuleSchema = z.strictObject({
  ...seriesCommon,
  status: z.string().min(1).describe(
    "Status name whose probe classification to follow",
  ),
  unknownAs: z.enum(["ignore", "warn", "crit"]).default("warn").describe(
    "How to treat a status the probe could not classify",
  ),
});

const StaleRuleSchema = z.strictObject({
  ...common,
  staleAfter: DurationSchema.describe(
    "Fire when a target's latest sample is older than this, e.g. 15m",
  ),
  severity: SeveritySchema.default("crit").describe("Severity when stale"),
  renotifyAfter: DurationSchema.optional().describe(
    "Re-notify while stale at this interval",
  ),
});

/** One rule: a threshold, a status, or a staleness check. */
export const RuleSchema = z.union([
  ThresholdRuleSchema,
  StatusRuleSchema,
  StaleRuleSchema,
]);

/** A validated rule. */
export type Rule = z.infer<typeof RuleSchema>;
type ThresholdRule = z.infer<typeof ThresholdRuleSchema>;
type StatusRule = z.infer<typeof StatusRuleSchema>;
type StaleRule = z.infer<typeof StaleRuleSchema>;

/** The rule list; names must be unique. */
export const RulesSchema = z.array(RuleSchema).superRefine((rules, ctx) => {
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.name)) {
      ctx.addIssue({ code: "custom", message: `duplicate rule ${r.name}` });
    }
    seen.add(r.name);
  }
});

/** Where an alert's transitions go. The first matching route wins. */
export const RouteSchema = z.strictObject({
  match: z.strictObject({
    severity: SeveritySchema.optional(),
    kind: z.enum(["firing", "changed", "reminder", "resolved"]).optional(),
    rule: z.string().min(1).optional(),
    probe: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
    labels: LabelsSchema.optional().describe(
      "Series labels that must all be present with these values",
    ),
  }).default({}).describe(
    "Conditions that must all hold; an empty match matches everything",
  ),
  notify: z.array(z.string().min(1)).min(1).describe(
    "Notifier names to hand matching transitions to",
  ),
});

/** A validated route. */
export type Route = z.infer<typeof RouteSchema>;

// --- persisted state and output ---------------------------------------------

/** One active (pending or firing) alert. Resolved alerts are not kept. */
export const AlertSchema = z.object({
  key: z.string().describe("Stable identity: rule, probe, target, labels"),
  rule: z.string(),
  probe: z.string(),
  target: z.string(),
  labels: LabelsSchema.optional(),
  state: z.enum(["pending", "firing"]),
  severity: SeveritySchema,
  value: z.number().optional().describe("Last observed metric value"),
  threshold: z.number().optional().describe("Threshold the value breached"),
  summary: z.string(),
  breaches: z.number().int().min(1).describe(
    "Consecutive breaching samples so far",
  ),
  activeSince: z.string().describe("First breaching sample's time"),
  firingSince: z.string().optional(),
  lastSampleAt: z.string().describe("collectedAt of the sample last counted"),
  lastNotifiedAt: z.string().optional(),
});

/** An active alert. */
export type Alert = z.infer<typeof AlertSchema>;

/** The persisted state between runs. */
export const StateSchema = z.object({
  schema: z.literal(STATE_SCHEMA),
  evaluatedAt: z.string(),
  alerts: z.array(AlertSchema),
});

/** Persisted alert state. */
export type State = z.infer<typeof StateSchema>;

// --- evaluation ---------------------------------------------------------------

/** Inputs to {@link evaluate}. */
export type EvaluateInput = {
  rules: Rule[];
  routes: Route[];
  /** Raw sample records; invalid ones are skipped and reported. */
  samples: unknown[];
  previous: State | null;
  now: Date;
  /**
   * Resolve an alert whose target has sent no usable sample for this long.
   * Until then a missing target's alerts are held. Default 7 days.
   */
  forgetAfterMs?: number;
};

/** Samples dated further ahead of `now` than this are reported as skewed. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const DEFAULT_FORGET_AFTER_MS = 7 * 86_400_000;

/** Output of {@link evaluate}. */
export type EvaluateOutput = {
  state: State;
  transitions: Transition[];
  /** Inputs that were skipped, e.g. a sample that fails the contract. */
  problems: string[];
  /** Samples evaluated after de-duplication. */
  sampleCount: number;
};

type Observation = {
  key: string;
  rule: Rule;
  sample: Sample;
  labels?: Record<string, string>;
  /**
   * null when the series is within bounds; "hold" when the rule says to keep
   * whatever state the alert already has.
   */
  severity: Severity | null | "hold";
  value?: number;
  threshold?: number;
  summary: string;
};

const isThreshold = (r: Rule): r is ThresholdRule => "metric" in r;
const isStatus = (r: Rule): r is StatusRule => "status" in r;
const isStale = (r: Rule): r is StaleRule => "staleAfter" in r;

/** Identity of an alert. Labels are sorted so their order never matters. */
export function alertKey(
  rule: string,
  probe: string,
  target: string,
  labels?: Record<string, string>,
): string {
  const sorted = Object.entries(labels ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return JSON.stringify([rule, probe, target, sorted]);
}

const includes = (
  labels: Record<string, string> | undefined,
  where: Record<string, string> | undefined,
): boolean => Object.entries(where ?? {}).every(([k, v]) => labels?.[k] === v);

const fmtLabels = (labels?: Record<string, string>): string => {
  const e = Object.entries(labels ?? {});
  return e.length ? ` {${e.map(([k, v]) => `${k}=${v}`).join(", ")}}` : "";
};

const fmtNumber = (n: number): string =>
  Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(4)));

function breaches(op: z.infer<typeof OpSchema>, v: number, t: number): boolean {
  switch (op) {
    case ">=":
      return v >= t;
    case ">":
      return v > t;
    case "<=":
      return v <= t;
    case "<":
      return v < t;
  }
}

function fmtAge(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48
    ? `${h}h${m % 60 ? `${m % 60}m` : ""}`
    : `${Math.floor(h / 24)}d`;
}

function applies(rule: Rule, s: Sample): boolean {
  return (rule.probe === undefined || rule.probe === s.probe) &&
    (rule.target === undefined || rule.target === s.target);
}

function observe(rule: Rule, s: Sample, now: Date): Observation[] {
  if (!applies(rule, s)) return [];
  if (isStale(rule)) {
    // A fast clock makes age negative; that is fresh, not an error.
    const age = Math.max(0, now.getTime() - Date.parse(s.collectedAt));
    const stale = age > parseDuration(rule.staleAfter);
    return [{
      key: alertKey(rule.name, s.probe, s.target),
      rule,
      sample: s,
      severity: stale ? rule.severity : null,
      // The resolved transition carries the fresh observation's summary, so
      // the wording must read right for both states.
      summary: stale
        ? `no sample from ${s.probe} on ${s.target} for ${
          fmtAge(age)
        } (limit ${rule.staleAfter})`
        : `${s.target} is reporting again: latest sample from ${s.probe} is ${
          fmtAge(age)
        } old (limit ${rule.staleAfter})`,
    }];
  }
  if (isThreshold(rule)) {
    return s.metrics
      .filter((m) =>
        m.name === rule.metric && Number.isFinite(m.value) &&
        includes(m.labels, rule.where)
      )
      .map((m) => {
        const severity = rule.crit !== undefined &&
            breaches(rule.op, m.value, rule.crit)
          ? "crit"
          : rule.warn !== undefined && breaches(rule.op, m.value, rule.warn)
          ? "warn"
          : null;
        const threshold = severity === "crit"
          ? rule.crit
          : severity === "warn"
          ? rule.warn
          : undefined;
        return {
          key: alertKey(rule.name, s.probe, s.target, m.labels),
          rule,
          sample: s,
          labels: m.labels,
          severity,
          value: m.value,
          threshold,
          summary: `${rule.metric}${fmtLabels(m.labels)} on ${s.target} is ${
            fmtNumber(m.value)
          }${
            threshold === undefined
              ? ""
              : ` (${rule.op} ${fmtNumber(threshold)})`
          }`,
        };
      });
  }
  if (!isStatus(rule)) return [];
  const sr = rule;
  return (s.status ?? [])
    .filter((st) => st.name === sr.status && includes(st.labels, sr.where))
    .map((st) => {
      // An unclassified status says nothing about health, so "ignore" holds
      // the alert as it was rather than clearing it.
      const severity: Severity | null | "hold" =
        st.state === "warn" || st.state === "crit"
          ? st.state
          : st.state === "unknown"
          ? (sr.unknownAs === "ignore" ? "hold" : sr.unknownAs)
          : null;
      return {
        key: alertKey(sr.name, s.probe, s.target, st.labels),
        rule: sr,
        sample: s,
        labels: st.labels,
        severity,
        summary: `${sr.status}${
          fmtLabels(st.labels)
        } on ${s.target} is ${st.state}${st.detail ? `: ${st.detail}` : ""}`,
      };
    });
}

const EnvelopeSchema = z.object({
  schema: z.literal(SAMPLE_SCHEMA),
  probe: z.string().min(1),
  target: z.string().min(1),
  collectedAt: z.string(),
  metrics: z.array(z.unknown()),
  status: z.array(z.unknown()).optional(),
  errors: z.array(z.unknown()).optional(),
});

/**
 * The newest usable sample per (probe, target), as of `now`.
 *
 * A record is refused only when its envelope is unusable — no probe, target,
 * or parseable time. Individual malformed or non-finite metrics and statuses
 * are dropped and the rest of the sample kept, so one bad value cannot hide a
 * target; what was dropped is returned in `dropped`, so the alerts on those
 * series can be held rather than resolved. A sample dated more than
 * {@link MAX_CLOCK_SKEW_MS} ahead is kept but reported: a host with a fast
 * clock must stay visible. Everything unusual is reported in `problems`.
 */
export function latestSamples(
  records: unknown[],
  now: Date,
): {
  samples: Sample[];
  problems: string[];
  dropped: Map<string, DroppedEntry[]>;
  /** (probe, target) keys whose newest sample reports collection errors. */
  partial: Set<string>;
} {
  const problems: string[] = [];
  const partial = new Set<string>();
  const latest = new Map<string, Sample>();
  const droppedBy = new Map<string, DroppedEntry[]>();
  const seen = new Map<string, number>();
  for (const [i, raw] of records.entries()) {
    const env = EnvelopeSchema.safeParse(raw);
    const t = env.success ? Date.parse(env.data.collectedAt) : Number.NaN;
    if (!env.success || Number.isNaN(t)) {
      const r = typeof raw === "object" && raw !== null
        ? raw as Record<string, unknown>
        : undefined;
      const who = r ? `${r.probe ?? "?"} on ${r.target ?? "?"}` : `record ${i}`;
      problems.push(`skipped an invalid sample (${who})`);
      continue;
    }
    const { probe, target, collectedAt } = env.data;
    if (t > now.getTime() + MAX_CLOCK_SKEW_MS) {
      problems.push(
        `sample from ${probe} on ${target} is dated in the future (${collectedAt}); check that host's clock`,
      );
    }
    const lost: DroppedEntry[] = [];
    const metrics = env.data.metrics.flatMap((m) => {
      const p = MetricSchema.safeParse(m);
      if (p.success && Number.isFinite(p.data.value)) return [p.data];
      lost.push(droppedEntry("metric", m));
      return [];
    });
    const status = (env.data.status ?? []).flatMap((st) => {
      const p = SampleStatusSchema.safeParse(st);
      if (p.success) return [p.data];
      lost.push(droppedEntry("status", st));
      return [];
    });
    const dropped = lost.length;
    if (dropped > 0) {
      problems.push(
        `dropped ${dropped} invalid metric or status entr${
          dropped === 1 ? "y" : "ies"
        } from ${probe} on ${target}`,
      );
    }
    const s: Sample = {
      schema: SAMPLE_SCHEMA,
      probe,
      target,
      collectedAt,
      metrics,
      ...(status.length ? { status } : {}),
    };
    const k = JSON.stringify([probe, target]);
    seen.set(k, (seen.get(k) ?? 0) + 1);
    const prev = latest.get(k);
    if (!prev || t > Date.parse(prev.collectedAt)) {
      latest.set(k, s);
      droppedBy.set(k, lost);
      if ((env.data.errors ?? []).length > 0) partial.add(k);
      else partial.delete(k);
    }
  }
  for (const [k, n] of seen) {
    if (n > 1) {
      const [probe, target] = JSON.parse(k) as [string, string];
      problems.push(
        `${n} sources report ${probe} on ${target}; only the newest sample is evaluated`,
      );
    }
  }
  return {
    samples: [...latest.values()],
    problems,
    dropped: droppedBy,
    partial,
  };
}

/** What can be told about a metric or status entry that was dropped. */
export type DroppedEntry = {
  kind: "metric" | "status";
  /** Absent when the entry had no usable name: it could be any series. */
  name?: string;
  /** Absent when the entry had no labels; `unreadable` when they were bad. */
  labels?: Record<string, string> | "unreadable";
};

function droppedEntry(kind: DroppedEntry["kind"], raw: unknown): DroppedEntry {
  const r = typeof raw === "object" && raw !== null
    ? raw as Record<string, unknown>
    : {};
  const name = typeof r.name === "string" && r.name ? r.name : undefined;
  const parsed = z.record(z.string(), z.string()).safeParse(r.labels);
  const labels = r.labels === undefined
    ? undefined
    : parsed.success
    ? parsed.data
    : "unreadable" as const;
  return {
    kind,
    ...(name ? { name } : {}),
    ...(labels ? { labels } : {}),
  };
}

const sameLabels = (
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean => alertKey("", "", "", a) === alertKey("", "", "", b);

/** Whether a dropped entry could have been this alert's series. */
function couldBe(e: DroppedEntry, rule: Rule | undefined, a: Alert): boolean {
  const name = rule && isThreshold(rule)
    ? rule.metric
    : rule && isStatus(rule)
    ? rule.status
    : undefined;
  const kind = rule && isThreshold(rule) ? "metric" : "status";
  if (name === undefined || e.kind !== kind) return false;
  if (e.name !== undefined && e.name !== name) return false;
  return e.labels === "unreadable" || sameLabels(e.labels, a.labels);
}

/** The notifiers for a transition: those of the first route that matches. */
export function routeFor(
  t: Omit<Transition, "notify">,
  routes: Route[],
): string[] {
  const route = routes.find(({ match: m }) =>
    (m.severity === undefined || m.severity === t.severity) &&
    (m.kind === undefined || m.kind === t.kind) &&
    (m.rule === undefined || m.rule === t.rule) &&
    (m.probe === undefined || m.probe === t.probe) &&
    (m.target === undefined || m.target === t.target) &&
    includes(t.labels, m.labels)
  );
  return route ? [...route.notify] : [];
}

/** Evaluate every rule against the latest samples. Pure. */
export function evaluate(input: EvaluateInput): EvaluateOutput {
  const { rules, routes, now } = input;
  const at = now.toISOString();
  const { samples: read, problems, dropped, partial } = latestSamples(
    input.samples,
    now,
  );
  const forgetAfter = input.forgetAfterMs ?? DEFAULT_FORGET_AFTER_MS;
  const age = (s: Sample) => now.getTime() - Date.parse(s.collectedAt);
  // Probes keep their last sample forever, so a retired target's sample is
  // read on every run. Once it is older than forgetAfter it is not evaluated,
  // and its alerts resolve below as "no data" -- but only while some other
  // sample is recent: when every sample is that old, the probe is broken,
  // not the targets, and everything is held.
  const anyRecent = read.some((s) => age(s) <= forgetAfter);
  const samples = anyRecent ? read.filter((s) => age(s) <= forgetAfter) : read;
  if (samples.length === 0 && (input.previous?.alerts.length ?? 0) > 0) {
    problems.push(
      `no usable samples were read; holding ${
        input.previous!.alerts.length
      } active alert(s)`,
    );
  }
  const previous = new Map(
    (input.previous?.alerts ?? []).map((a) => [a.key, a]),
  );
  const rulesByName = new Map(rules.map((r) => [r.name, r]));
  const sampleFor = new Map(
    read.map((s) => [JSON.stringify([s.probe, s.target]), s]),
  );

  const next: Alert[] = [];
  const pending: Omit<Transition, "notify">[] = [];
  const emit = (
    kind: Transition["kind"],
    a: Alert,
    extra: Partial<Transition> = {},
  ) => {
    const rule = rulesByName.get(a.rule);
    pending.push({
      kind,
      key: a.key,
      rule: a.rule,
      ...(rule?.description ? { description: rule.description } : {}),
      probe: a.probe,
      target: a.target,
      ...(a.labels ? { labels: a.labels } : {}),
      severity: a.severity,
      ...(a.value !== undefined ? { value: a.value } : {}),
      ...(a.threshold !== undefined ? { threshold: a.threshold } : {}),
      summary: a.summary,
      activeSince: a.activeSince,
      at,
      ...extra,
    });
  };

  const observed = new Set<string>();
  for (const rule of rules) {
    for (const s of samples) {
      for (const o of observe(rule, s, now)) {
        if (observed.has(o.key)) continue; // same series twice in one sample
        observed.add(o.key);
        const prev = previous.get(o.key);
        if (o.severity === "hold") {
          if (prev) next.push(prev);
          continue;
        }
        if (o.severity === null) {
          if (prev?.state === "firing") {
            // The clearing observation's numbers, not the breaching ones.
            const { value: _v, threshold: _t, ...rest } = prev;
            emit("resolved", {
              ...rest,
              ...(o.value !== undefined ? { value: o.value } : {}),
              ...(o.threshold !== undefined ? { threshold: o.threshold } : {}),
              summary: o.summary,
            });
          }
          continue;
        }
        // Stale rules judge age at every run; series rules count distinct
        // samples, so evaluating more often than probing cannot fire early.
        // "Distinct" is a different time, not a later one: a sample once
        // dated in the future must not make every later sample look old.
        const fresh = isStale(rule) || !prev ||
          Date.parse(s.collectedAt) !== Date.parse(prev.lastSampleAt);
        if (prev && !fresh) {
          next.push(prev);
          continue;
        }
        const needed = isStale(rule) ? 1 : (rule as ThresholdRule).for;
        const count = prev ? prev.breaches + 1 : 1;
        // Once firing, an alert stays firing until it clears: raising `for`
        // mid-alert must not demote it to pending and swallow its resolve.
        const firing = prev?.state === "firing" || count >= needed;
        const a: Alert = {
          key: o.key,
          rule: rule.name,
          probe: s.probe,
          target: s.target,
          ...(o.labels ? { labels: o.labels } : {}),
          state: firing ? "firing" : "pending",
          severity: o.severity,
          ...(o.value !== undefined ? { value: o.value } : {}),
          ...(o.threshold !== undefined ? { threshold: o.threshold } : {}),
          summary: o.summary,
          breaches: count,
          activeSince: prev?.activeSince ?? s.collectedAt,
          ...(prev?.firingSince ? { firingSince: prev.firingSince } : {}),
          lastSampleAt: s.collectedAt,
          ...(prev?.lastNotifiedAt
            ? { lastNotifiedAt: prev.lastNotifiedAt }
            : {}),
        };
        if (firing) {
          const renotify = rule.renotifyAfter
            ? parseDuration(rule.renotifyAfter)
            : undefined;
          if (prev?.state !== "firing") {
            a.firingSince = at;
            a.lastNotifiedAt = at;
            emit("firing", a);
          } else if (prev.severity !== a.severity) {
            a.lastNotifiedAt = at;
            emit("changed", a, { previousSeverity: prev.severity });
          } else if (
            renotify !== undefined &&
            now.getTime() - Date.parse(prev.lastNotifiedAt ?? at) >= renotify
          ) {
            a.lastNotifiedAt = at;
            emit("reminder", a);
          }
        }
        next.push(a);
      }
    }
  }

  // Alerts not observed this run. A removed rule, or a newer sample that no
  // longer carries the series, resolves the alert. Missing data does not: an
  // empty read, an unusable sample, or a quiet target holds the alert (going
  // quiet is the stale rule's to report) until forgetAfter has passed.
  for (const prev of previous.values()) {
    if (observed.has(prev.key)) continue;
    const sample = sampleFor.get(JSON.stringify([prev.probe, prev.target]));
    const k = JSON.stringify([prev.probe, prev.target]);
    const silentFor = now.getTime() - Date.parse(prev.lastSampleAt);
    const rule = rulesByName.get(prev.rule);
    const newer = sample !== undefined &&
      Date.parse(sample.collectedAt) !== Date.parse(prev.lastSampleAt);
    // A newer sample whose entry for this series was dropped as invalid says
    // nothing about the series: hold rather than resolve.
    const unreadable = newer &&
      (dropped.get(k) ?? []).some((e) => couldBe(e, rule, prev));
    // A newer sample that reports collection errors is partial: a series it
    // leaves out may simply have failed to collect. Hold rather than resolve.
    const incomplete = newer && partial.has(k);
    // When nothing recent was read, the source is broken, not the targets.
    const forget = anyRecent && silentFor > forgetAfter;
    const reason = !rule
      ? "rule removed"
      : newer && !unreadable && !incomplete
      ? "series no longer reported"
      : forget
      ? `no data for ${fmtAge(silentFor)}`
      : undefined;
    if (reason === undefined) {
      next.push(prev);
    } else if (prev.state === "firing") {
      // Nothing current was measured: carry no value or threshold.
      const { value: _v, threshold: _t, ...rest } = prev;
      emit("resolved", { ...rest, summary: `${prev.summary} — ${reason}` });
    }
  }

  next.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    state: { schema: STATE_SCHEMA, evaluatedAt: at, alerts: next },
    transitions: pending.map((t) => ({ ...t, notify: routeFor(t, routes) })),
    problems,
    sampleCount: samples.length,
  };
}
