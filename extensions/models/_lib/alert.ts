/**
 * The alert transitions contract (`ehazlett.alert.transitions/v1`).
 *
 * `@ehazlett/alert/rules` writes one of these per evaluation (data instance
 * `last-run` of its `transitions` resource); every `@ehazlett/notify/*`
 * extension reads it and delivers the transitions routed to it. Defined once
 * here so the writer and the readers cannot drift apart; the swamp packager
 * bundles a copy into each published extension.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** The schema identifier carried by every v1 transitions record. */
export const TRANSITIONS_SCHEMA = "ehazlett.alert.transitions/v1" as const;

/** Spec name of the transitions resource on an alert/rules model. */
export const TRANSITIONS_SPEC = "transitions";
/** Data instance holding the latest evaluation's transitions. */
export const TRANSITIONS_INSTANCE = "last-run";

/** Alert severity. */
export const SeveritySchema = z.enum(["warn", "crit"]);

/** An alert severity. */
export type Severity = z.infer<typeof SeveritySchema>;

/** Why a transition happened. */
export const TransitionKindSchema = z.enum([
  "firing",
  "changed",
  "reminder",
  "resolved",
]);

/** A transition kind. */
export type TransitionKind = z.infer<typeof TransitionKindSchema>;

/** One notify-worthy change of one alert. */
export const TransitionSchema = z.object({
  kind: TransitionKindSchema,
  key: z.string().describe("Stable alert identity"),
  rule: z.string(),
  description: z.string().optional(),
  probe: z.string(),
  target: z.string(),
  labels: z.record(z.string(), z.string()).optional(),
  severity: SeveritySchema.describe(
    "Current severity; for resolved, the severity it held",
  ),
  previousSeverity: SeveritySchema.optional(),
  value: z.number().optional(),
  threshold: z.number().optional(),
  summary: z.string(),
  activeSince: z.string(),
  at: z.string(),
  notify: z.array(z.string()).describe("Notifiers chosen by the routes"),
});

/** A transition. */
export type Transition = z.infer<typeof TransitionSchema>;

/** One evaluation's transitions; empty when nothing changed. */
export const TransitionsSchema = z.object({
  schema: z.literal(TRANSITIONS_SCHEMA),
  evaluatedAt: z.string(),
  transitions: z.array(TransitionSchema),
});

/** One evaluation's transitions. */
export type Transitions = z.infer<typeof TransitionsSchema>;
