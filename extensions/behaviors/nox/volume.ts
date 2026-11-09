/**
 * `@ehazlett/nox/volume` — the old name of `@ehazlett/nox/volume/local`, kept
 * so behaviors not yet moved over still load. nox-ui's local-volume migration
 * recreates each as `@ehazlett/nox/volume/local` (same name, arguments and
 * file); once every serve has migrated, this goes.
 *
 * @module
 */
import { behavior as local } from "./volume-local.ts";

/** Volume behavior definition (deprecated name). */
export const behavior = {
  ...local,
  type: "@ehazlett/nox/volume",
  version: "2026.11.04.1",
  upgrades: [
    {
      toVersion: "2026.11.04.1",
      description: "Changes up to this version only added arguments with defaults; no migration needed",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
};
