/**
 * Swamp vault provider for Ward, which keeps variables behind Touch ID on a
 * Mac. Reads go through the `ward` CLI, so Ward decides when to ask. Read-only:
 * secrets are added with `ward set`.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** A Ward space, set or variable name: never something the CLI reads as a flag. */
const Name = z.string().min(1).regex(/^[^-]/, "must not start with '-'");

/** Where in Ward this vault's secrets are. Holds no secret values. */
const ConfigSchema = z.object({
  space: Name.default("global").describe(
    "Ward space to read; 'global' is the one shared by every space",
  ),
  set: Name.default("default").describe(
    "Set of variables within the space, as in ward's --set",
  ),
  command: z.string().min(1).default("ward").describe(
    "The ward executable, for when it is not on swamp's PATH",
  ),
}).strict();

/** One entry of `ward ls --json`; only the fields read here. */
const Listing = z.array(z.object({
  kind: z.string(),
  name: z.string(),
  space: z.string(),
  variables: z.array(z.string()),
}));

/** Ward's documented exit code for a name that is not there. */
const NOT_FOUND = 3;

/** What Ward's other documented exit codes mean. */
const FAILURES: Record<number, string> = {
  4: "the request was refused",
  5: "nobody answered the request",
  6: "Ward could not ask for approval",
  7: "Ward is not running",
};

/** `ward ls` never waits for a person, so a slow one is a hung one. */
const LIST_TIMEOUT_MS = 30_000;

/**
 * A backstop for reads, which do wait for a person. Ward gives up on its own
 * first and says so with exit code 5.
 */
const GET_TIMEOUT_MS = 10 * 60_000;

/** The error swamp recognises as "this key does not exist". */
class SecretNotFound extends Error {
  /** The code swamp looks for. */
  readonly code = "secret_not_found";
  constructor(vaultName: string, key: string) {
    super(`Secret '${key}' not found in vault '${vaultName}'`);
    this.name = "SecretNotFoundError";
  }
}

/** What `ward get --json` prints for several variables. */
const Values = z.record(z.string(), z.string());

/**
 * "TOKEN#Nightly build" is TOKEN, for "Nightly build": what Ward shows the
 * person it asks. "KEY_ID,KEY#Nightly build" is both, asked for at once. Ward's
 * variables have no '#' or ',' in their names.
 */
function parseKey(key: string): { variables: string[]; label: string } {
  const at = key.indexOf("#");
  const names = at < 0 ? key : key.slice(0, at);
  return {
    variables: names.split(",").map((name) => name.trim()),
    label: at < 0 ? "" : key.slice(at + 1).trim(),
  };
}

/** Run ward without a shell. Its output may be a secret: never log it. */
async function ward(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let out: Deno.CommandOutput;
  try {
    // swamp-quality-ignore deno-command: the ward CLI is Ward's only interface
    out = await new Deno.Command(command, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal,
    }).output();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(
        `Could not find '${command}'. Install Ward, or set this vault's ` +
          `'command' to the full path of the ward executable`,
      );
    }
    throw error;
  }
  if (signal.aborted) {
    throw new Error(`ward ${args[0]} did not finish in ${timeoutMs / 1000}s`);
  }
  let stdout: string;
  try {
    // Exactly what ward printed: no dropped BOM, no replaced bytes.
    stdout = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(out.stdout);
  } catch {
    throw new Error(`ward ${args[0]} printed something that is not UTF-8`);
  }
  return {
    code: out.code,
    stdout,
    stderr: new TextDecoder().decode(out.stderr),
  };
}

/** The error for a failed call: Ward's reason, and never its stdout. */
function failure(what: string, code: number, stderr: string): Error {
  const reason = FAILURES[code] ?? `ward exited with ${code}`;
  const detail = stderr.trim();
  return new Error(`${what}: ${reason}${detail ? ` (${detail})` : ""}`);
}

/** Vault provider definition. */
export const vault = {
  type: "@ehazlett/ward",
  name: "Ward",
  description:
    "Reads variables from Ward on this Mac, approved with Touch ID. Read-only.",
  configSchema: ConfigSchema,
  createProvider: (name: string, config: Record<string, unknown>) => {
    const { space, set, command } = ConfigSchema.parse(config);
    // Always explicit. Left out, ward uses the current Herdr space, and `ls`
    // also matches variables in other sets, which `get` would not read.
    const where = [
      ...(space === "global" ? ["--global"] : ["--space", space]),
      "--set",
      set,
    ];

    /** Names of the variables in this vault's set. Never asks. */
    const list = async (): Promise<string[]> => {
      const args = ["ls", "--json", ...where];
      const { code, stdout, stderr } = await ward(
        command,
        args,
        LIST_TIMEOUT_MS,
      );
      if (code === NOT_FOUND) return [];
      if (code !== 0) {
        throw failure(`Could not list vault '${name}'`, code, stderr);
      }
      let listing: z.infer<typeof Listing>;
      try {
        listing = Listing.parse(JSON.parse(stdout));
      } catch {
        throw new Error(
          `Could not list vault '${name}': ward ls --json printed something ` +
            `this version of @ehazlett/ward does not understand`,
        );
      }
      return listing
        .filter((e) => e.kind === "env" && e.space === space && e.name === set)
        .flatMap((e) => e.variables)
        .sort();
    };

    return {
      // Parallel reads are left to Ward: it asks one at a time, and an approval
      // that unlocks a space settles every read waiting on it.
      get: async (secretKey: string): Promise<string> => {
        // Ward has no such names, and the CLI would take them as flags.
        const { variables, label } = parseKey(secretKey);
        if (!variables.every((v) => Name.safeParse(v).success)) {
          throw new SecretNotFound(name, secretKey);
        }
        const several = variables.length > 1;
        const { code, stdout, stderr } = await ward(
          command,
          [
            "get",
            ...variables,
            "--use-unlock",
            ...where,
            ...(several ? ["--json"] : []),
            ...(label ? ["--as", label] : []),
          ],
          GET_TIMEOUT_MS,
        );
        if (code === NOT_FOUND) throw new SecretNotFound(name, secretKey);
        if (code !== 0) {
          throw failure(
            `Could not read '${secretKey}' from vault '${name}'`,
            code,
            stderr,
          );
        }
        if (!several) return stdout;
        // Only what was asked for, and all of it. Never say what ward printed.
        let values: z.infer<typeof Values> = {};
        try {
          values = Values.parse(JSON.parse(stdout));
        } catch { /* Then they are all missing. */ }
        const missing = variables.filter((v) => !Object.hasOwn(values, v));
        if (missing.length > 0) {
          throw new Error(
            `Could not read '${secretKey}' from vault '${name}': ward get ` +
              `did not return ${missing.join(", ")}. Reading several at once ` +
              `needs Ward 1.4 or later`,
          );
        }
        return JSON.stringify(
          Object.fromEntries(variables.map((v) => [v, values[v]])),
        );
      },
      put: (secretKey: string, _secretValue: string): Promise<void> =>
        Promise.reject(
          new Error(
            `Vault '${name}' is read-only. Add '${secretKey}' with: ` +
              `ward set ${parseKey(secretKey).variables.join(" ")} ` +
              where.join(" "),
          ),
        ),
      list,
      /** Whether all of it is there, without reading it or asking. */
      has: async (secretKey: string): Promise<boolean> => {
        const there = await list();
        return parseKey(secretKey).variables.every((v) => there.includes(v));
      },
      getName: (): string => name,
    };
  },
};
