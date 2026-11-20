/**
 * Argument helpers shared by the behaviors.
 *
 * @module
 */
import { z } from "npm:zod@4";

/**
 * An optional argument that also takes `null` for "unset". A workflow can
 * only leave an argument out by giving it a null (`cond ? null : value`); this
 * reads that as the argument not being given.
 */
export function unset<T extends z.ZodType>(schema: T) {
  return z.preprocess((v) => v ?? undefined, schema.optional());
}
