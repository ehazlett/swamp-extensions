/**
 * The probe sample contract (`ehazlett.probe.sample/v1`).
 *
 * Every `@ehazlett/probe/*` model writes exactly this shape, so alert rules,
 * reports, and dashboards can read any probe's output without probe-specific
 * code. Probes import this module; the swamp packager bundles a copy into each
 * published extension.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** The schema identifier carried by every v1 sample. */
export const SAMPLE_SCHEMA = "ehazlett.probe.sample/v1" as const;

/** One numeric measurement. */
export type Metric = {
  /** OpenTelemetry semantic-convention style name, e.g. `system.memory.usage`. */
  name: string;
  /** The measured value. Ratios are 0–1, never percentages. */
  value: number;
  /** UCUM unit: `By` (bytes), `1` (ratio or count), `s` (seconds). */
  unit?: string;
  /** Dimensions that distinguish series of the same name. */
  labels?: Record<string, string>;
};

/** A classified, non-numeric state, such as a pool reporting DEGRADED. */
export type Status = {
  /** Dotted name of the condition, e.g. `zfs.pool.health`. */
  name: string;
  /** The probe's classification of the condition. */
  state: "ok" | "warn" | "crit" | "unknown";
  /** Human-readable detail: the raw state, or why it is unknown. */
  detail?: string;
  /** Dimensions that distinguish conditions of the same name. */
  labels?: Record<string, string>;
};

/** One point-in-time observation of one target by one probe. */
export type Sample = {
  /** Always {@link SAMPLE_SCHEMA}; a breaking change bumps the version. */
  schema: typeof SAMPLE_SCHEMA;
  /** The probe type that wrote the sample, e.g. `@ehazlett/probe/system`. */
  probe: string;
  /** What was observed: a host name, or a cluster id. */
  target: string;
  /** ISO-8601 time the observation completed. */
  collectedAt: string;
  /** Numeric measurements. */
  metrics: Metric[];
  /** Classified states. Omitted when the probe has none to report. */
  status?: Status[];
  /** What could not be collected. A partial sample is a result, not a failure. */
  errors?: string[];
};

const LabelsSchema = z.record(z.string(), z.string());

/** Runtime schema for {@link Metric}. */
export const MetricSchema = z.object({
  name: z.string().min(1).describe("Semantic-convention metric name"),
  value: z.number().describe("Measured value; ratios are 0-1"),
  unit: z.string().optional().describe("UCUM unit"),
  labels: LabelsSchema.optional().describe("Series dimensions"),
});

/** Runtime schema for {@link Status}. */
export const StatusSchema = z.object({
  name: z.string().min(1).describe("Dotted condition name"),
  state: z.enum(["ok", "warn", "crit", "unknown"]).describe(
    "Probe classification",
  ),
  detail: z.string().optional().describe("Raw state or reason"),
  labels: LabelsSchema.optional().describe("Condition dimensions"),
});

/** Runtime schema for {@link Sample}. Use it as a probe's resource schema. */
export const SampleSchema = z.object({
  schema: z.literal(SAMPLE_SCHEMA).describe("Contract version"),
  probe: z.string().min(1).describe("Probe type that wrote the sample"),
  target: z.string().min(1).describe("Observed host or cluster"),
  collectedAt: z.string().describe("ISO-8601 completion time"),
  metrics: z.array(MetricSchema).describe("Numeric measurements"),
  status: z.array(StatusSchema).optional().describe("Classified states"),
  errors: z.array(z.string()).optional().describe(
    "What could not be collected",
  ),
});

// The public types are declared by hand (inferred types exported from a
// module produce slow-type diagnostics). These assertions bind them to the
// schemas in both directions, so any drift fails the type-check.
type Inferred = z.infer<typeof SampleSchema>;
const _toSchema = (s: Sample): Inferred => s;
const _fromSchema = (s: Inferred): Sample => s;
void _toSchema;
void _fromSchema;
