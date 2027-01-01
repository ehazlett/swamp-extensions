/**
 * `@ehazlett/aster/providers`: the providers a person connects to Aster. One
 * behavior, `aster-providers`. `look` finds the installed providers that can be
 * set up and writes how; `check` tries what was given; `connect` stores the
 * credentials in the vault and makes the provider behavior and its state
 * directory (the `@swamp/ssh` fleet is a command: see provider_guide.ts); `replaceCredential` changes a credential once the
 * new one works; `remove` takes a connection away. The cluster template reads a
 * connection's record, so a provider's settings are written once.
 *
 * A credential comes in as a sensitive argument, or is in the vault already and
 * is named by its key. It goes to the vault and nowhere else: a provider's
 * setup gets the key's name.
 */
import { z } from "npm:zod@4";
import {
  answerProblems,
  SETUP_METHODS,
  SETUP_SUFFIX,
  setupAnswers,
  setupChecked,
  type SetupForm,
  setupForm,
  setupMade,
  type SetupMethod,
  setupRecords,
  type SetupSecrets,
  withDefaults,
} from "../provider/contract/setup.ts";
import { swampJson } from "./cli.ts";
import {
  fleetCommand,
  fleetOf,
  guide,
  guideOf,
  KNOWN_PROVIDERS,
  PROVIDERS_BEHAVIOR,
  pullGuide,
  secretKey,
  SSH_TYPE,
} from "./provider_guide.ts";
import {
  authoritativeRecord,
  names,
  revisionRecord,
  REVISIONS_BEHAVIOR,
  SpecError,
} from "./revision.ts";
import { PREFIX } from "./settings.ts";
import { behaviors, brief, io } from "./setup.ts";

export { PROVIDERS_BEHAVIOR };

const connectionName = z.string().regex(
  /^[a-z][a-z0-9-]{0,40}$/,
  "a provider's name is lowercase, starts with a letter and has at most 41 characters",
).refine((n) => !n.startsWith(PREFIX), {
  message: "a provider's name may not start with " + PREFIX,
});
const typeName = setupForm.shape.provider;
const vaultWord = z.string().regex(/^[a-z][a-z0-9-]{0,127}$/);

export const providersSettings = z.object({
  /** Each provider's state is in `<stateRoot>/<name>`, made when needed. */
  stateRoot: z.string().regex(/^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/).max(160)
    .default("/var/lib/aster/providers"),
  /** The vault credentials go into. */
  vault: vaultWord.default("aster"),
});

const line = z.string().max(300);
const vaultRef = z.strictObject({ vault: z.string(), key: z.string() });

export const connectionRecord = z.strictObject({
  name: connectionName,
  type: typeName,
  title: line,
  /**
   * `connecting`: under way, or cut off. `failed`: read `reason`; connecting
   * it again goes on. `removed`: gone, and its name free.
   */
  status: z.enum(["connecting", "connected", "failed", "removed"]),
  reason: line,
  answers: setupAnswers,
  /** Where each credential is. Never one. */
  credentials: z.record(z.string(), vaultRef),
  stateDir: z.string(),
  fleet: z.string(),
  /** What a cluster's operator configuration has for it, once connected. */
  entry: z.record(z.string(), z.unknown()).nullable(),
  connectedAt: z.string().nullable(),
  at: z.string(),
});
export type Connection = z.infer<typeof connectionRecord>;

export const providersRecord = z.strictObject({
  /** Those that can be set up here, by their own form. */
  forms: z.array(setupForm),
  /** How to set each up: installed ones, then those that can be pulled. */
  guides: z.array(guide),
  /** The provider behaviors there are, connected here or made by hand. */
  existing: z.array(z.strictObject({
    name: z.string(),
    type: z.string(),
    /** For one connected here without its SSH fleet: what makes that. */
    fleetCommand: z.string().nullable(),
  })),
  vault: z.strictObject({ name: z.string(), exists: z.boolean() }),
  at: z.string(),
});

export const checkedRecord = setupChecked.extend({
  type: typeName,
  at: z.string(),
});

interface DataRecord {
  name: string;
  version?: number;
  createdAt?: string;
  attributes: Record<string, unknown>;
}
export interface Context {
  repoDir: string;
  globalArgs: unknown;
  definition: { name: string };
  logger: { info(message: string, props?: Record<string, unknown>): void };
  vaultService?: {
    get(vault: string, key: string): Promise<string>;
    put?(vault: string, key: string, value: string): Promise<void>;
    delete?(vault: string, key: string): Promise<void>;
    getVaultNames?(): string[];
  };
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
  readModelData(behavior: string, spec?: string): Promise<DataRecord[]>;
  runModel?: (options: {
    modelType: string;
    name: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    { ok: true; resources: { name: string }[] } | {
      ok: false;
      error: { message: string };
    }
  >;
}

const now = () => new Date().toISOString();

async function newest(
  context: Pick<Context, "readModelData">,
  behavior: string,
  spec: string,
  name: string,
) {
  return (await context.readModelData(behavior, spec))
    .filter((r) => r.name === name)
    .toSorted((a, b) =>
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      (b.version ?? 0) - (a.version ?? 0)
    )[0]?.attributes;
}

/** The connection of that name, or null. */
export async function connectionOf(
  context: Pick<Context, "readModelData">,
  name: string,
  record: "connection-" | "started-" = "connection-",
): Promise<Connection | null> {
  const parsed = connectionRecord.safeParse(
    await newest(
      context,
      PROVIDERS_BEHAVIOR,
      "connection",
      record + name,
    ),
  );
  return parsed.success ? parsed.data : null;
}

/** `aster-setup-for-ehazlett-provider-nox`: the behavior a setup type runs as. */
const setupBehavior = (type: string) =>
  PREFIX + "setup-for-" + type.replace(/[^a-z0-9]+/g, "-").replace(/^-/, "");

/** Run one setup method of a provider, and read the record it wrote. */
async function ask<T>(
  context: Context,
  type: string,
  method: SetupMethod,
  input: Record<string, unknown>,
  schema: z.ZodType<T>,
): Promise<T> {
  if (!context.runModel) {
    throw new SpecError("runModel is not available: run on the orchestrator");
  }
  const name = setupBehavior(type);
  const result = await context.runModel({
    modelType: type + SETUP_SUFFIX,
    name,
    method,
    arguments: input,
  });
  if (!result.ok) {
    throw new SpecError(type + ": " + brief(result.error.message));
  }
  const spec = setupRecords[method];
  const parsed = schema.safeParse(await newest(context, name, spec, spec));
  if (!parsed.success) {
    throw new SpecError(type + " broke the setup contract: " + method);
  }
  return parsed.data;
}

const typeList = z.object({
  results: z.array(z.object({ normalized: z.string() })),
});
const described = z.object({
  methods: z.array(z.object({ name: z.string() })),
});

/** The installed provider types that have a setup, and every type's name. */
async function installed(cwd: string) {
  const all = new Set(
    typeList.parse(
      await swampJson(io.runner, cwd, ["behavior", "type", "search"]),
    ).results.map((r) => r.normalized),
  );
  const found: string[] = [];
  for (const type of [...all].sort()) {
    const provider = type.slice(0, -SETUP_SUFFIX.length);
    if (!type.endsWith(SETUP_SUFFIX) || !all.has(provider)) continue;
    const d = described.safeParse(
      await swampJson(io.runner, cwd, [
        "behavior",
        "type",
        "describe",
        type,
        "--compact",
      ]).catch(() => null),
    );
    const has = d.success ? d.data.methods.map((m) => m.name) : [];
    if (SETUP_METHODS.every((m) => has.includes(m))) found.push(provider);
  }
  return { all, found };
}

const formOf = (context: Context, type: string) =>
  ask(context, type, "setupForm", {}, setupForm);

const lookArgs = z.object({
  /** The Hub's address, for the commands of the guides. A workspace has a path. */
  server: z.string()
    .regex(/^(wss?|https?):\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._-]+)*$/)
    .optional(),
});

/** What can be set up here, and how. Makes no provider. */
export async function look(
  input: z.infer<typeof lookArgs>,
  context: Context,
) {
  const g = providersSettings.parse(context.globalArgs);
  const { all, found } = await installed(context.repoDir);
  const place = {
    server: input.server ?? null,
    vault: g.vault,
    vaultExists: context.vaultService?.getVaultNames?.().includes(g.vault) ??
      false,
  };
  const forms: SetupForm[] = [];
  for (const type of found) forms.push(await formOf(context, type));
  const there = await behaviors(context.repoDir);
  const existing = [];
  const types = new Set([...found, ...KNOWN_PROVIDERS.map((k) => k.type)]);
  for (const [name, type] of [...there].sort()) {
    if (!types.has(type)) continue;
    const c = await connectionOf(context, name);
    // Only its definition is left, for the next one of the name.
    if (c?.status === "removed") continue;
    const lacks = c?.status === "connected" && there.get(c.fleet) !== SSH_TYPE;
    existing.push({
      name,
      type,
      fleetCommand: lacks ? fleetCommand(name, place.server) : null,
    });
  }
  return providersRecord.parse({
    forms,
    guides: [
      ...forms.map((f) => guideOf(f, place)),
      ...KNOWN_PROVIDERS.filter((k) => !all.has(k.type))
        .map((k) => pullGuide(k, place)),
    ],
    existing,
    vault: { name: g.vault, exists: place.vaultExists },
    at: now(),
  });
}

const given = {
  /** The settings, by field of the provider's form. */
  answers: setupAnswers.default({}),
  /** Secrets, by field. They go to the vault and are never recorded. */
  credentials: z.record(z.string(), z.string().min(1).max(16384)).optional()
    .meta({ sensitive: true }),
  /** Secrets that are in the vault already: the key of each, by field. */
  stored: z.record(z.string(), vaultWord).default({}),
};
export const checkArgs = z.object({ type: typeName, ...given });
export const connectArgs = checkArgs.extend({ name: connectionName });
export const replaceArgs = z.object({
  name: connectionName,
  credentials: given.credentials,
  stored: given.stored,
});
export const removeArgs = z.object({ name: connectionName });
type Given = Pick<z.infer<typeof checkArgs>, "credentials" | "stored">;

function vaultOf(context: Context) {
  const v = context.vaultService;
  if (!v?.get || !v.put || !v.delete) {
    throw new SpecError(
      "no vault that can be written here: run this on the Hub or its serve",
    );
  }
  return {
    get: v.get.bind(v),
    put: v.put.bind(v),
    delete: v.delete.bind(v),
  };
}

/** Run a vault call whose own error could say too much. */
async function quietly<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new SpecError(what);
  }
}

/**
 * Hand `use` the vault key of each credential while it is tried. Those that
 * came as arguments wait under a fixed key, which is gone again afterwards: a
 * run that was killed leaves one at most, and the next one replaces it.
 */
async function tried<T>(
  context: Context,
  vault: string,
  { credentials = {}, stored }: Given,
  use: (secrets: SetupSecrets) => Promise<T>,
): Promise<T> {
  const v = vaultOf(context);
  const both = Object.keys(credentials).find((f) => Object.hasOwn(stored, f));
  if (both) throw new SpecError(both + " is given twice: once is enough");
  const secrets: SetupSecrets = {};
  const waiting: string[] = [];
  try {
    for (const [field, value] of Object.entries(credentials)) {
      const key = secretKey(PREFIX + "trying", field);
      waiting.push(key);
      await quietly(
        "vault " + vault + " did not take the credential",
        () => v.put(vault, key, value),
      );
      secrets[field] = { vault, key };
    }
    for (const [field, key] of Object.entries(stored)) {
      secrets[field] = { vault, key };
    }
    return await use(secrets);
  } finally {
    for (const key of waiting) {
      await v.delete(vault, key).catch(() =>
        context.logger.info(
          "Left in vault {vault}: {key}. Delete it with swamp vault delete",
          { vault, key },
        )
      );
    }
  }
}

/** What the provider says of the answers, with the form's own checks first. */
async function verdict(
  context: Context,
  form: SetupForm,
  answers: z.infer<typeof setupAnswers>,
  secrets: SetupSecrets,
) {
  // Nothing misplaced goes any further: it could be a secret.
  const misplaced = answerProblems(form, answers, secrets).filter((p) =>
    !/ is needed$/.test(p.message)
  );
  if (misplaced.length) {
    return setupChecked.parse({
      ok: false,
      problems: misplaced,
      choices: {},
      notes: [],
    });
  }
  return await ask(
    context,
    form.provider,
    "setupCheck",
    { answers, secrets },
    setupChecked,
  );
}

/** Try what was given so far. Makes nothing, and keeps no credential. */
export async function check(
  input: z.infer<typeof checkArgs>,
  context: Context,
) {
  const g = providersSettings.parse(context.globalArgs);
  const form = await formOf(context, input.type);
  const said = await tried(
    context,
    g.vault,
    input,
    (secrets) => verdict(context, form, input.answers, secrets),
  );
  return checkedRecord.parse({ ...said, type: input.type, at: now() });
}

const holds = (v: ReturnType<typeof vaultOf>, vault: string, key: string) =>
  v.get(vault, key).then(() => true, () => false);

/** The first of `key`, `key-2`, ... that holds nothing: what is there stays. */
async function freeKey(
  v: ReturnType<typeof vaultOf>,
  vault: string,
  key: string,
) {
  for (let n = 1; n < 100; n++) {
    const next = n === 1 ? key : key + "-" + n;
    if (!await holds(v, vault, next)) return next;
  }
  throw new SpecError("vault " + vault + " has too many keys called " + key);
}

const told = (problems: { message: string }[]) =>
  problems.map((p) => p.message).join(". ").slice(0, 300);

/**
 * Connect a provider: store its credentials, then make what it needs. It says
 * in a record of its own which vault keys it is about to write, so that one
 * that is cut off can be gone on with. (A run may write each record once.)
 */
export async function connect(
  input: z.infer<typeof connectArgs>,
  context: Context,
): Promise<{ connection: Connection; handles: unknown[] }> {
  const g = providersSettings.parse(context.globalArgs);
  const { name, type } = input;
  const v = vaultOf(context);
  const before = await connectionOf(context, name);
  // Written once every check passed: what has that name since is ours.
  const noted = await connectionOf(context, name, "started-");
  const started = noted?.type === type ? noted : null;
  const there = await behaviors(context.repoDir);
  const has = there.get(name);
  if (has === type && before?.status === "connected") {
    throw new SpecError(
      name + " is connected: use another name, or replaceCredential for a " +
        "new credential",
    );
  }
  if (has && (has !== type || !started)) {
    throw new SpecError(
      "the name " + name + " is taken by a behavior of type " + has +
        ": use another name",
    );
  }
  const form = await formOf(context, type);
  const handles: unknown[] = [];
  let record: Connection = {
    name,
    type,
    title: form.title,
    status: "connecting",
    reason: "",
    answers: {},
    credentials: started?.credentials ?? {},
    stateDir: g.stateRoot + "/" + name,
    fleet: fleetOf(name),
    entry: null,
    connectedAt: null,
    at: now(),
  };
  if (![undefined, SSH_TYPE].includes(there.get(record.fleet))) {
    throw new SpecError(
      "the name " + record.fleet + " is taken: use another name than " + name,
    );
  }
  const save = async (as: string, change: Partial<Connection>) => {
    record = connectionRecord.parse({ ...record, ...change, at: now() });
    handles.push(
      await context.writeResource("connection", as + name, record),
    );
  };
  try {
    await tried(context, g.vault, input, async (secrets) => {
      context.logger.info("Checking the settings with {title}", {
        title: form.title,
      });
      const said = await verdict(context, form, input.answers, secrets);
      if (!said.ok) throw new SpecError(told(said.problems));
      record.answers = withDefaults(form, input.answers);

      // Each credential's own key, noted before anything is written to it.
      const credentials: Connection["credentials"] = {};
      for (const field of Object.keys(secrets)) {
        const key = input.stored[field] ?? record.credentials[field]?.key ??
          await freeKey(v, g.vault, secretKey(name, field));
        credentials[field] = { vault: g.vault, key };
      }
      await save("started-", { credentials });
      context.logger.info("Storing the credentials in vault {vault}", {
        vault: g.vault,
      });
      for (const [field, value] of Object.entries(input.credentials ?? {})) {
        await quietly(
          "vault " + g.vault + " did not take the credential",
          () => v.put(g.vault, credentials[field].key, value),
        );
      }
    });
    context.logger.info("Making the provider {name}", { name });
    await quietly(
      "the directory " + record.stateDir + " could not be made",
      async () => {
        await Deno.mkdir(record.stateDir, { recursive: true, mode: 0o700 });
        await Deno.chmod(record.stateDir, 0o700);
      },
    );
    const made = await ask(context, type, "setupSettings", {
      answers: record.answers,
      secrets: record.credentials,
      stateDir: record.stateDir,
      fleet: record.fleet,
      keyVault: g.vault,
    }, setupMade);
    const result = await context.runModel!({
      modelType: type,
      name,
      method: "capabilities",
      arguments: made.globalArguments,
    });
    if (!result.ok) throw new SpecError(brief(result.error.message));
    await save("connection-", {
      status: "connected",
      entry: made.entry,
      connectedAt: now(),
    });
  } catch (error) {
    // Only what this file and the provider say of themselves.
    await save("connection-", {
      status: "failed",
      reason: error instanceof SpecError
        ? error.message.slice(0, 300)
        : "connecting failed",
    });
  }
  return { connection: record, handles };
}

/** Change a connection's credentials, once the new ones work with its settings. */
export async function replaceCredential(
  input: z.infer<typeof replaceArgs>,
  context: Context,
): Promise<Connection> {
  const c = await connectionOf(context, input.name);
  if (c?.status !== "connected") {
    throw new SpecError(input.name + " is not a connected provider");
  }
  const fields = [
    ...Object.keys(input.credentials ?? {}),
    ...Object.keys(input.stored),
  ];
  if (!fields.length) throw new SpecError("no credential is given");
  const form = await formOf(context, c.type);
  const v = vaultOf(context);
  const { vault } = providersSettings.parse(context.globalArgs);
  await tried(context, vault, input, async (secrets) => {
    const said = await verdict(context, form, c.answers, {
      ...c.credentials,
      ...secrets,
    });
    if (!said.ok) {
      throw new SpecError("nothing was changed: " + told(said.problems));
    }
    for (const [field, from] of Object.entries(secrets)) {
      const to = c.credentials[field] ??
        { vault, key: secretKey(c.name, field) };
      if (from.vault !== to.vault || from.key !== to.key) {
        await quietly(
          "vault " + to.vault + " did not take the credential",
          async () =>
            v.put(to.vault, to.key, await v.get(from.vault, from.key)),
        );
      }
      c.credentials[field] = to;
    }
  });
  return connectionRecord.parse({ ...c, at: now() });
}

/** The clusters that are to be there, and on this provider. */
async function clustersOn(context: Context, provider: string) {
  const found: string[] = [];
  const seen = new Set(
    (await context.readModelData(REVISIONS_BEHAVIOR, "authoritative")).map((
      r,
    ) => r.name),
  );
  for (const record of seen) {
    const a = authoritativeRecord.safeParse(
      await newest(context, REVISIONS_BEHAVIOR, "authoritative", record),
    );
    if (!a.success) throw new SpecError("unreadable record " + record);
    const { cluster, revision, state } = a.data;
    if (state !== "present") continue;
    const r = revisionRecord.safeParse(
      await newest(
        context,
        REVISIONS_BEHAVIOR,
        "revision",
        names.revision(cluster, revision),
      ),
    );
    if (!r.success) throw new SpecError("unreadable revision of " + cluster);
    if (r.data.desired?.provider === provider) found.push(cluster);
  }
  return found.sort();
}

/** The machines a provider last recorded as being there. */
async function machinesOf(context: Context, provider: string) {
  const all = new Set(
    (await context.readModelData(provider, "machine")).map((r) => r.name),
  );
  const there: string[] = [];
  for (const name of all) {
    const m = await newest(context, provider, "machine", name);
    if (m?.state !== "absent") there.push(name);
  }
  return there.sort();
}

/** Whether a provider's state directory has one of a machine in it. */
async function holdsMachines(stateDir: string) {
  try {
    for await (const entry of Deno.readDir(stateDir)) {
      if (!entry.isFile) return true;
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  return false;
}

/**
 * Take a connection away: its own credentials, its state directory and its
 * settings. Refused while a cluster or a machine is on it: what it knows of
 * them is in there. Only `swamp behavior delete` removes a definition, so the
 * provider's and its fleet's stay, for the next connection of the name.
 */
export async function remove(
  input: z.infer<typeof removeArgs>,
  context: Context,
): Promise<{ connection: Connection; kept: string[] }> {
  const g = providersSettings.parse(context.globalArgs);
  const { name } = input;
  const c = await connectionOf(context, name);
  const noted = await connectionOf(context, name, "started-");
  const from = c ?? noted;
  if (!from || (c ?? noted)?.status === "removed") {
    throw new SpecError(name + " is not a provider connected here");
  }
  const clusters = await clustersOn(context, name);
  if (clusters.length) {
    throw new SpecError(
      brief(name + " has clusters: destroy them first: " + clusters.join(", ")),
    );
  }
  if (!from.stateDir.endsWith("/" + name)) {
    throw new SpecError(name + " has an unknown state directory");
  }
  if (
    (await machinesOf(context, name)).length ||
    await holdsMachines(from.stateDir)
  ) {
    throw new SpecError(
      name + " still has machines: destroy their clusters first",
    );
  }
  // A key that was made for it goes. One that was only lent to it stays.
  const v = vaultOf(context);
  const kept: string[] = [];
  const elsewhere = new Set<string>();
  for (
    const r of await context.readModelData(PROVIDERS_BEHAVIOR, "connection")
  ) {
    const other = r.name.replace(/^(connection|started)-/, "");
    if (other === name) continue;
    const o = await connectionOf(context, other);
    if (!o || o.status === "removed") continue;
    for (const { vault, key } of Object.values(o.credentials)) {
      elsewhere.add(vault + "/" + key);
    }
  }
  const held = [noted, c].flatMap((r) => Object.entries(r?.credentials ?? {}));
  for (const [field, { vault, key }] of held) {
    const own = secretKey(name, field);
    const made = key === own ||
      (key.startsWith(own + "-") && /^\d+$/.test(key.slice(own.length + 1)));
    if (!made || elsewhere.has(vault + "/" + key)) {
      if (!kept.includes(vault + "/" + key)) kept.push(vault + "/" + key);
    } else if (await holds(v, vault, key)) {
      await quietly(
        "vault " + vault + " did not delete the credential",
        () => v.delete(vault, key),
      );
    }
  }
  await quietly(
    "the directory " + from.stateDir + " could not be removed",
    () =>
      Deno.remove(from.stateDir, { recursive: true }).catch((e) => {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }),
  );
  return {
    connection: connectionRecord.parse({
      ...from,
      stateDir: g.stateRoot + "/" + name,
      status: "removed",
      reason: "",
      answers: {},
      credentials: {},
      entry: null,
      connectedAt: null,
      at: now(),
    }),
    kept,
  };
}

export const model = {
  type: "@ehazlett/aster/providers",
  version: "2026.12.31.1",
  globalArguments: providersSettings,
  resources: {
    providers: {
      description:
        "The providers that can be set up here, with the commands and the agent prompt that do it",
      schema: providersRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    checked: {
      description: "Whether what was given works, and what may be chosen",
      schema: checkedRecord,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
    connection: {
      description:
        "One connected provider: its settings, and where its credentials are",
      schema: connectionRecord,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    look: {
      description:
        "Find the providers that can be set up here and write how, by command or with an agent. Makes no provider",
      arguments: lookArgs,
      async execute(args: unknown, context: Context) {
        const value = await look(lookArgs.parse(args), context);
        return {
          dataHandles: [
            await context.writeResource("providers", "providers", value),
          ],
        };
      },
    },
    check: {
      description:
        "Try a provider's settings and credentials and list what there is to choose from. Makes nothing and keeps no credential",
      arguments: checkArgs,
      async execute(args: unknown, context: Context) {
        const value = await check(checkArgs.parse(args), context);
        return {
          dataHandles: [
            await context.writeResource("checked", "checked", value),
          ],
        };
      },
    },
    connect: {
      description:
        "Check a provider, store its credentials in the vault and make its behavior and state directory. The record says connected or failed",
      arguments: connectArgs,
      async execute(args: unknown, context: Context) {
        const { connection, handles } = await connect(
          connectArgs.parse(args),
          context,
        );
        context.logger.info("{name}: {status} {reason}", {
          name: connection.name,
          status: connection.status,
          reason: connection.reason,
        });
        if (connection.status === "connected") {
          context.logger.info(
            "If it is not there yet, make its SSH fleet: {command}",
            {
              command: fleetCommand(connection.name, null),
            },
          );
        }
        return { dataHandles: handles };
      },
    },
    replaceCredential: {
      description:
        "Give a connected provider a new credential, once it works with the provider's settings",
      arguments: replaceArgs,
      async execute(args: unknown, context: Context) {
        const c = await replaceCredential(replaceArgs.parse(args), context);
        return {
          dataHandles: [
            await context.writeResource(
              "connection",
              "connection-" + c.name,
              c,
            ),
          ],
        };
      },
    },
    remove: {
      description:
        "Take a connected provider away, with its credentials and state directory, and free its name. Refused while a cluster or machine is on it",
      arguments: removeArgs,
      async execute(args: unknown, context: Context) {
        const { connection: c, kept } = await remove(
          removeArgs.parse(args),
          context,
        );
        // The note goes first: cut off between them, it can be run again.
        const dataHandles = [];
        for (const as of ["started-", "connection-"]) {
          dataHandles.push(
            await context.writeResource("connection", as + c.name, c),
          );
        }
        context.logger.info("{name} is removed", { name: c.name });
        if (kept.length) {
          context.logger.info("Left in the vault, not made for it: {kept}", {
            kept: kept.join(", "),
          });
        }
        return { dataHandles };
      },
    },
  },
};
