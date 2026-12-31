/**
 * `@ehazlett/provider/nox/setup`: what a Nox provider needs, asked for,
 * checked against that Nox and turned into the provider behavior's settings
 * (../contract/setup.ts). It only reads from Nox. The API token is read from
 * the vault it is in and goes nowhere but the `Authorization` header.
 */
import { z } from "npm:zod@4";
import { sshJump } from "../contract/contract.ts";
import {
  answerProblems,
  type SetupAnswers,
  setupArguments,
  type SetupChecked,
  setupChecked,
  setupForm,
  type SetupMade,
  setupMade,
  setupRecords,
  setupResources,
  type SetupSecrets,
  withDefaults,
} from "../contract/setup.ts";
import { Client, DEADLINE } from "./client.ts";
import { credentialRef, ProviderError, target } from "./state.ts";

export const form = setupForm.parse({
  provider: "@ehazlett/provider/nox",
  title: "Nox",
  summary: "Makes a cluster's machines as VMs on a Nox",
  before: [
    "Sign in to your Nox as an admin and open Settings, API Tokens",
    "Make a token that is not read-only, and copy it: Nox shows it once",
  ],
  fields: [{
    name: "url",
    label: "Nox URL",
    help: "Where your Nox is, without a path",
    kind: "text",
    required: true,
    example: "https://nox.example.com",
  }, {
    name: "token",
    label: "API token",
    help: "A token of an admin. It is kept in the vault",
    kind: "secret",
    required: true,
  }, {
    name: "project",
    label: "Project",
    help: "The Nox project the machines are made in",
    kind: "choice",
    required: true,
  }, {
    name: "network",
    label: "Network",
    help: "The network the machines are on. The Hub must reach it",
    kind: "choice",
    required: true,
  }, {
    name: "worker",
    label: "Host",
    help: "The Nox host that runs the machines",
    kind: "choice",
    required: true,
  }, {
    name: "image",
    label: "Image",
    help: "What the machines run",
    kind: "choice",
    required: true,
    default: "debian-13",
  }, {
    name: "maxCpus",
    label: "Most CPUs",
    help: "The most CPUs one machine may have",
    kind: "number",
    required: true,
    default: 4,
  }, {
    name: "maxMemoryMb",
    label: "Most memory",
    help: "The most memory one machine may have, in MB",
    kind: "number",
    required: true,
    default: 8192,
  }, {
    name: "maxDiskGb",
    label: "Most disk",
    help: "The largest disk one machine may have, in GB",
    kind: "number",
    required: true,
    default: 64,
  }, {
    name: "jumpIdentityFile",
    label: "Jump host key file",
    help: "Only when the Hub is not on that network: a private key file on " +
      "the Hub that Nox's jump host takes",
    kind: "text",
    required: false,
    example: "/etc/aster/nox-jump-key",
  }],
});

/** How long all the reads of one check may take. Tests shorten it. */
export const patience = { ms: 15000 };

const named = z.array(z.object({ name: z.string() }));
const networks = z.array(z.object({
  name: z.string(),
  members: z.array(z.object({ worker: z.string() })),
}));
const hosts = z.array(z.object({
  worker: z.string(),
  ready: z.boolean(),
  online: z.boolean(),
  cpus: z.number(),
}));
const images = z.object({
  images: z.array(z.object({ id: z.string(), hosts: z.array(z.string()) })),
});
const ssh = z.object({ enabled: z.boolean(), allowed: z.boolean().optional() });

interface Context {
  vaultService?: { get(vault: string, key: string): Promise<string> };
  writeResource(spec: string, name: string, value: unknown): Promise<unknown>;
}

/** The origin of a URL a person gave, or null for one that is not a Nox's. */
function originOf(value: unknown) {
  const parsed = target.shape.baseUrl.safeParse(
    typeof value === "string" ? value.trim().replace(/\/+$/, "") : value,
  );
  return parsed.success ? parsed.data : null;
}

/** Try what was given, and list what this Nox has to choose from. */
export async function check(
  input: { answers: SetupAnswers; secrets: SetupSecrets },
  context: Pick<Context, "vaultService">,
): Promise<SetupChecked> {
  const problems = answerProblems(form, input.answers, input.secrets);
  const choices: SetupChecked["choices"] = {};
  const notes: string[] = [];
  const done = () =>
    setupChecked.parse({ ok: problems.length === 0, problems, choices, notes });
  const wrong = (field: string | null, message: string) => {
    if (!problems.some((p) => field !== null && p.field === field)) {
      problems.push({ field, message });
    }
  };
  const a = withDefaults(form, input.answers);
  for (const name of ["maxCpus", "maxMemoryMb", "maxDiskGb"]) {
    if (!Number.isInteger(a[name]) || (a[name] as number) < 1) {
      wrong(name, "This must be a whole number above 0");
    }
  }
  if (
    a.jumpIdentityFile !== undefined &&
    !sshJump.shape.identityFile.safeParse(a.jumpIdentityFile).success
  ) wrong("jumpIdentityFile", "This must be the full path of a file");
  const origin = originOf(a.url);
  if (a.url !== undefined && !origin) {
    wrong("url", "This must be an https:// address without a path");
  }
  if (!origin || !input.secrets.token) return done();

  let token: string;
  try {
    const { vault, key } = input.secrets.token;
    token = await context.vaultService!.get(vault, key);
  } catch {
    wrong("token", "The token could not be read from the vault");
    return done();
  }
  if (!/^[\x21-\x7e]{8,1024}$/.test(token)) {
    wrong("token", "This is not an API token");
    return done();
  }
  const client = new Client(origin, token, patience.ms);
  const read = async <T>(path: string, schema: z.ZodType<T>) => {
    const parsed = schema.safeParse((await client.get(path)).body);
    if (!parsed.success) throw new ProviderError("not Nox");
    return parsed.data;
  };
  try {
    // One first: a wrong token is told once, before anything else is asked.
    const projects = await read("/projects", named);
    const [nets, fleet, catalog, edge] = await Promise.all([
      read("/networks", networks),
      read("/hosts", hosts),
      read("/images", images),
      read("/ssh", ssh),
    ]);
    const net = nets.find((n) => n.name === a.network);
    const up = fleet.filter((h) => h.online && h.ready);
    // Of the hosts, those the chosen network is on.
    const usable = up.filter((h) =>
      !net || net.members.some((m) => m.worker === h.worker)
    );
    const host = usable.find((h) => h.worker === a.worker);
    const offered = catalog.images.filter((i) =>
      !host || i.hosts.includes(host.worker)
    );
    const plain = (value: string) => ({ value, label: value });
    choices.project = projects.map((p) => plain(p.name));
    choices.network = nets.map((n) => plain(n.name));
    choices.worker = usable.map((h) => ({
      value: h.worker,
      label: h.worker + " (" + h.cpus + " CPUs)",
    }));
    choices.image = offered.map((i) => plain(i.id));
    for (
      const [name, none] of [
        ["project", "This Nox has no project: make one first"],
        ["network", "This Nox has no network: make one first"],
        ["worker", "No host of this network is up"],
        ["image", "This host has no image"],
      ] as const
    ) {
      const given = a[name];
      if (!choices[name].length) {
        wrong(name, none);
      } else if (
        given !== undefined && !choices[name].some((c) => c.value === given)
      ) {
        wrong(name, "This Nox does not offer that here: choose one it lists");
      }
    }
    if (host && (a.maxCpus as number) > host.cpus) {
      wrong("maxCpus", "That host has " + host.cpus + " CPUs");
    }
    if (a.jumpIdentityFile !== undefined && !edge.enabled) {
      wrong("jumpIdentityFile", "This Nox has no jump host");
    }
    if (edge.allowed === false) {
      wrong("token", "This token's user may not make machines: use an admin's");
    }
    notes.push(
      "Nox does not say whether a token is read-only: with one that is, the " +
        "first cluster fails when its machines are made",
    );
  } catch (error) {
    const said = error instanceof ProviderError ? error.message : "";
    if (said === "Nox credential refused") {
      wrong("token", "Nox does not take this token: it is wrong or has ended");
    } else if (said === "Nox permission refused") {
      wrong("token", "This token may not read what is needed");
    } else if (said === DEADLINE) {
      wrong(
        "url",
        "No answer from there: check the address, and that the " +
          "Hub can reach it",
      );
    } else wrong("url", "What answers there is not a Nox this works with");
  }
  return done();
}

/** The provider behavior's settings, and its entry for a cluster. */
export function settings(
  input: z.infer<typeof setupArguments.setupSettings>,
): SetupMade {
  const [problem] = answerProblems(form, input.answers, input.secrets);
  if (problem) throw new ProviderError(problem.message);
  const a = withDefaults(form, input.answers);
  const { vault, key } = input.secrets.token;
  const reference = credentialRef.safeParse("vault:" + vault + "/" + key);
  if (!reference.success) {
    throw new ProviderError(
      "the token's vault and key need lowercase names, with digits and dashes",
    );
  }
  const entry = target.safeParse({
    baseUrl: originOf(a.url),
    project: a.project,
    network: a.network,
    image: a.image,
    credentialRef: reference.data,
    limits: {
      cpus: a.maxCpus,
      memoryMb: a.maxMemoryMb,
      diskGb: a.maxDiskGb,
    },
  });
  if (!entry.success) throw new ProviderError("invalid provider settings");
  return setupMade.parse({
    globalArguments: {
      stateDir: input.stateDir,
      fleet: input.fleet,
      keyVault: input.keyVault,
      target: entry.data,
      policy: { worker: a.worker, deadlineMs: 60000 },
      ...a.jumpIdentityFile === undefined
        ? {}
        : { jumpIdentityFile: a.jumpIdentityFile },
    },
    entry: entry.data,
  });
}

const written = async (context: Context, spec: string, value: unknown) => ({
  dataHandles: [await context.writeResource(spec, spec, value)],
});

export const model = {
  type: "@ehazlett/provider/nox/setup",
  version: "2026.12.31.1",
  globalArguments: z.object({}),
  resources: setupResources,
  methods: {
    setupForm: {
      description: "Say what a Nox provider needs. Asks nothing of Nox",
      arguments: setupArguments.setupForm,
      execute: (_: unknown, context: Context) =>
        written(context, setupRecords.setupForm, form),
    },
    setupCheck: {
      description:
        "Try the URL and token given so far and list the projects, networks, hosts and images to choose from. GETs only",
      arguments: setupArguments.setupCheck,
      async execute(args: unknown, context: Context) {
        const input = setupArguments.setupCheck.parse(args);
        return await written(
          context,
          setupRecords.setupCheck,
          await check(input, context),
        );
      },
    },
    setupSettings: {
      description:
        "Turn the answers into the provider behavior's settings, by reference to the token's vault key. Asks nothing of Nox",
      arguments: setupArguments.setupSettings,
      execute: (args: unknown, context: Context) =>
        written(
          context,
          setupRecords.setupSettings,
          settings(setupArguments.setupSettings.parse(args)),
        ),
    },
  },
};
