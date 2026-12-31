/**
 * How a provider says what it needs to be set up, so that a caller can ask for
 * it without knowing the provider. A provider type `<type>` may have a second
 * behavior type, `<type>/setup`, with three methods and no settings:
 *
 * - `setupForm` says which fields to ask for, and which are secret;
 * - `setupCheck` tries what was given so far and lists what may be chosen;
 * - `setupSettings` turns the answers into the provider behavior's settings.
 *
 * A secret never passes through here: the caller stores it in a vault, and the
 * provider gets the vault's and the key's name. See README.md.
 */
import { z } from "npm:zod@4";
import { vaultRef } from "./contract.ts";

/** Every method of a setup type. A type with all of them is one. */
export const SETUP_METHODS = [
  "setupForm",
  "setupCheck",
  "setupSettings",
] as const;
export type SetupMethod = typeof SETUP_METHODS[number];
/** The setup type of a provider type is named after it. */
export const SETUP_SUFFIX = "/setup";

const fieldName = z.string().regex(/^[a-z][A-Za-z0-9]{0,31}$/);
/** Text for a person: one line, never a secret. */
const line = z.string().regex(/^[^\r\n]{1,300}$/);
const typeName = z.string().regex(
  /^@[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)+$/,
);

export const setupField = z.strictObject({
  name: fieldName,
  label: line,
  help: line,
  /**
   * `choice`: `setupCheck` lists what there is once the fields before it are
   * right. `secret`: goes to a vault, never into the settings.
   */
  kind: z.enum(["text", "number", "choice", "secret"]),
  required: z.boolean(),
  default: z.union([z.string(), z.number()]).optional(),
  example: line.optional(),
});
export type SetupField = z.infer<typeof setupField>;

export const setupForm = z.strictObject({
  /** The provider type this sets up. */
  provider: typeName,
  title: line,
  summary: line,
  /** What a person does first, outside swamp: where the credential is made. */
  before: z.array(line).max(8),
  fields: z.array(setupField).min(1).max(32),
}).refine(
  (f) => new Set(f.fields.map((x) => x.name)).size === f.fields.length,
  "field names must be unique",
);
export type SetupForm = z.infer<typeof setupForm>;

/** The answers that are not secret, by field. */
export const setupAnswers = z.record(
  fieldName,
  z.union([z.string().max(1024), z.number()]),
);
export type SetupAnswers = z.infer<typeof setupAnswers>;
/** Where each secret is, by field: references, never a value. */
// swamp-quality-ignore credentials-sensitive-field
export const setupSecrets = z.record(fieldName, vaultRef);
export type SetupSecrets = z.infer<typeof setupSecrets>;

export const setupChecked = z.strictObject({
  /** Everything needed is given, and works. */
  ok: z.boolean(),
  /** What is wrong, or still to be given. `field` is null for the whole. */
  problems: z.array(z.strictObject({
    field: fieldName.nullable(),
    message: line,
  })).max(32),
  /** What may be chosen, by field: of those that could be read. */
  choices: z.record(
    fieldName,
    z.array(z.strictObject({
      value: z.string().min(1).max(256),
      label: line,
    })).max(500),
  ),
  /** What the check cannot tell and a person should know. */
  notes: z.array(line).max(8),
});
export type SetupChecked = z.infer<typeof setupChecked>;

export const setupMade = z.strictObject({
  /** The provider behavior's global arguments. References, never a secret. */
  globalArguments: z.record(z.string(), z.unknown()),
  /** The entry a cluster's operator configuration has for this provider. */
  entry: z.record(z.string(), z.unknown()),
});
export type SetupMade = z.infer<typeof setupMade>;

/** The arguments of each method. The top level cannot be strict (contract.ts). */
export const setupArguments = {
  setupForm: z.object({}),
  setupCheck: z.object({ answers: setupAnswers, secrets: setupSecrets }),
  setupSettings: z.object({
    answers: setupAnswers,
    secrets: setupSecrets,
    /** A private directory that exists, for the provider's state. */
    stateDir: z.string().startsWith("/").max(256),
    /** The `@swamp/ssh` definition over the provider's hosts. */
    fleet: z.string().min(1).max(128),
    /** The vault the provider keeps its machines' keys in. */
    keyVault: vaultRef.shape.vault,
  }),
};

/** The one record each method writes: its spec, which is also its name. */
export const setupRecords = {
  setupForm: "form",
  setupCheck: "checked",
  setupSettings: "made",
} as const;

export const setupResources = {
  form: {
    description: "What the provider asks for to be set up",
    schema: setupForm,
    lifetime: "infinite" as const,
    garbageCollection: 3,
  },
  checked: {
    description: "Whether the answers work, and what may be chosen",
    schema: setupChecked,
    lifetime: "infinite" as const,
    garbageCollection: 3,
  },
  made: {
    description: "The provider behavior's settings, by reference to its vault",
    schema: setupMade,
    lifetime: "infinite" as const,
    garbageCollection: 3,
  },
};

/**
 * What is wrong with answers before anything is asked of the provider: a field
 * the form does not have, a secret among the settings, one of the wrong kind,
 * or one that is missing. Never repeats a value.
 */
export function answerProblems(
  form: SetupForm,
  answers: SetupAnswers,
  secrets: Record<string, unknown>,
): SetupChecked["problems"] {
  const problems: SetupChecked["problems"] = [];
  const fields = new Map(form.fields.map((f) => [f.name, f]));
  for (const [name, value] of Object.entries(answers)) {
    const f = fields.get(name);
    if (!f) {
      problems.push({ field: name, message: "There is no such setting" });
    } else if (f.kind === "secret") {
      problems.push({
        field: name,
        message: f.label + " is a secret: give it as a credential",
      });
    } else if ((f.kind === "number") !== (typeof value === "number")) {
      problems.push({
        field: name,
        message: f.label + " must be " +
          (f.kind === "number" ? "a number" : "text"),
      });
    }
  }
  for (const name of Object.keys(secrets)) {
    if (fields.get(name)?.kind !== "secret") {
      problems.push({ field: name, message: "There is no such credential" });
    }
  }
  for (const f of form.fields) {
    const given = f.kind === "secret"
      ? Object.hasOwn(secrets, f.name)
      : answers[f.name] !== undefined && answers[f.name] !== "";
    if (f.required && !given && f.default === undefined) {
      problems.push({ field: f.name, message: f.label + " is needed" });
    }
  }
  return problems;
}

/** The answers with the form's defaults filled in, and empty ones left out. */
export function withDefaults(form: SetupForm, answers: SetupAnswers) {
  const out: SetupAnswers = {};
  for (const f of form.fields) {
    if (f.kind === "secret") continue;
    const value = answers[f.name];
    if (value !== undefined && value !== "") out[f.name] = value;
    else if (f.default !== undefined) out[f.name] = f.default;
  }
  return out;
}
