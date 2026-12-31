/**
 * What to do when a swamp has no provider: the commands a person runs, and a
 * prompt for an agent that does the same with them. Both are made from the
 * provider's own form (../provider/contract/setup.ts), and both keep a secret
 * out of arguments, shell history and chats: it goes from a hidden prompt into
 * the vault, and everything after that names its key. Pure: no I/O here.
 */
import { z } from "npm:zod@4";
import { fleetHosts } from "../provider/contract/contract.ts";
import type { SetupForm } from "../provider/contract/setup.ts";

export const PROVIDERS_BEHAVIOR = "aster-providers";

/** Provider packages with a setup of their own, for a swamp that has none. */
export const KNOWN_PROVIDERS = [{
  type: "@ehazlett/aster/provider/nox",
  title: "Nox",
  summary: "Makes a cluster's machines as VMs on a Nox",
}];

export const guide = z.strictObject({
  type: z.string(),
  title: z.string(),
  summary: z.string(),
  installed: z.boolean(),
  steps: z.array(z.strictObject({
    title: z.string(),
    /** Shell commands, each complete. None holds a secret. */
    commands: z.array(z.string()),
  })),
  /** What to give an agent that has a shell. */
  prompt: z.string(),
});
export type Guide = z.infer<typeof guide>;

const quote = (text: string) =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(text)
    ? text
    : "'" + text.replaceAll("'", `'\\''`) + "'";

/** The vault key a connection's secret is in: `lab`, `apiToken`: `lab-api-token`. */
export const secretKey = (name: string, field: string) =>
  name + "-" + field.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

export const SSH_TYPE = "@swamp/ssh";
/** The behavior that reaches a connection's machines. */
export const fleetOf = (name: string) => name + "-ssh";

/**
 * Makes a connection's fleet, whose hosts are the provider's records. A person
 * runs it: only `swamp behavior create` keeps the expression, and a method
 * cannot run that under a serve, which alone writes its datastore.
 */
export const fleetCommand = (name: string, server: string | null) =>
  [
    "swamp behavior create",
    SSH_TYPE,
    fleetOf(name),
    "--global-arg name=" + fleetOf(name),
    "--global-arg identityContentMode=agent",
    "--global-arg " + quote('transport:json={"kind":"ssh"}'),
    "--global-arg " + quote("hosts=" + fleetHosts(name)),
    ...server ? ["--server " + quote(server)] : [],
  ].join(" ");

export interface Place {
  /** The Hub's address as the reader reaches it. Null: on the Hub itself. */
  server: string | null;
  vault: string;
  vaultExists: boolean;
}

const RECORD = (name: string) =>
  `model("${PROVIDERS_BEHAVIOR}") && name == "${name}"`;

function commandsOf(place: Place) {
  const at = place.server ? " --server " + quote(place.server) : "";
  const json = (name: string, value: unknown) =>
    " --input " + quote(name + ":json=" + JSON.stringify(value));
  return {
    look: `swamp behavior run ${PROVIDERS_BEHAVIOR} look` + at,
    read: (name: string) =>
      "swamp data query " + quote(RECORD(name)) + " --select content" + at,
    vault: "swamp vault create local_encryption " + place.vault + at,
    /** Asks for the secret without showing it. In a shell of the reader's. */
    secret: (label: string, key: string) =>
      `printf ${quote(label + ": ")}; stty -echo; IFS= read -r SECRET; ` +
      `stty echo; echo; printf %s "$SECRET" | ` +
      `swamp vault put ${place.vault} ${key}${at} --yes; unset SECRET`,
    check: (type: string, answers: unknown, stored: unknown) =>
      `swamp behavior run ${PROVIDERS_BEHAVIOR} check --input type=${type}` +
      json("answers", answers) + json("stored", stored) + at,
    connect: (type: string, name: string, answers: unknown, stored: unknown) =>
      `swamp behavior run ${PROVIDERS_BEHAVIOR} connect --input type=${type}` +
      ` --input name=${name}` + json("answers", answers) +
      json("stored", stored) + at,
  };
}

const sample = (f: SetupForm["fields"][number]) =>
  f.default ?? f.example ?? "<" + f.label.toLowerCase() + ">";

/** The guide of a provider whose setup is installed. */
export function guideOf(form: SetupForm, place: Place): Guide {
  const run = commandsOf(place);
  const name = form.provider.slice(form.provider.lastIndexOf("/") + 1);
  const secrets = form.fields.filter((f) => f.kind === "secret");
  const open = form.fields.filter((f) => f.kind !== "secret");
  const stored = Object.fromEntries(
    secrets.map((f) => [f.name, secretKey(name, f.name)]),
  );
  const asked = open.filter((f) => f.required);
  const first = Object.fromEntries(
    asked.filter((f) => f.kind !== "choice" && f.default === undefined)
      .map((f) => [f.name, sample(f)]),
  );
  const all = Object.fromEntries(asked.map((f) => [f.name, sample(f)]));
  const steps = [
    ...form.before.length
      ? [{ title: form.before.join(". "), commands: [] }]
      : [],
    ...place.vaultExists
      ? []
      : [{ title: "Make the vault for credentials", commands: [run.vault] }],
    ...secrets.map((f) => ({
      title: `Store the ${f.label}. The command asks for it and does not ` +
        "show it",
      commands: [run.secret(f.label, stored[f.name])],
    })),
    {
      title: "Check it, and list what there is to choose from",
      commands: [
        run.check(form.provider, first, stored),
        run.read("checked"),
      ],
    },
    {
      title: "Connect it with your choices",
      commands: [
        run.connect(form.provider, name, all, stored),
        run.read("connection-" + name),
      ],
    },
    {
      title: "Make its SSH fleet, through which clusters reach their machines",
      commands: [fleetCommand(name, place.server)],
    },
  ];
  const fields = open.map((f) =>
    `- ${f.name}: ${f.label}. ${f.help}.` +
    (f.kind === "choice" ? " Choose from what the check lists." : "") +
    (f.default !== undefined ? ` Default: ${f.default}.` : "") +
    (f.required ? "" : " Optional.")
  );
  const prompt = [
    `Set up ${form.title} as a provider for Aster, my swamp cluster manager, ` +
    "with the swamp command line.",
    "",
    "Secrets:",
    "- Never ask me to paste a secret into this chat, and never read, print " +
    "or log one.",
    "- For each secret, give me the command below to run in my own terminal. " +
    "It asks for the value without showing it and puts it in the swamp " +
    "vault. Wait until I say it is done, then use only the key's name.",
    "",
    "Before the first command, ask me to do this:",
    ...form.before.map((b) => "- " + b),
    ...place.vaultExists ? [] : [
      "",
      `The vault "${place.vault}" is not there yet. Ask me, then make it:`,
      "  " + run.vault,
    ],
    "",
    "1. Give me these to run myself:",
    ...secrets.map((f) => "  " + run.secret(f.label, stored[f.name])),
    `2. Ask me for ${
      asked.filter((f) => f.name in first).map((f) => f.label).join(", ") ||
      "nothing yet"
    }, then check it. This changes nothing:`,
    "  " + run.check(form.provider, first, stored),
    "  " + run.read("checked"),
    "3. If the record has problems, tell me what they say and help me fix " +
    "them. Then show me its choices and ask me for the rest:",
    ...fields,
    "4. Check again with every answer. Show me the settings and a name for " +
    `the provider (lowercase, such as "${name}"), and ask me before you ` +
    "connect it:",
    "  " + run.connect(form.provider, name, all, stored),
    "  " + run.read("connection-" + name),
    '5. The record\'s status must be "connected". If it is not, tell me its ' +
    "reason, and do not work around it.",
    `6. Make its SSH fleet, with the provider's name in place of "${name}" ` +
    "wherever it is:",
    "  " + fleetCommand(name, place.server),
  ].join("\n");
  return guide.parse({
    type: form.provider,
    title: form.title,
    summary: form.summary,
    installed: true,
    steps,
    prompt,
  });
}

/** The guide of a provider whose package is not on this swamp yet. */
export function pullGuide(
  known: typeof KNOWN_PROVIDERS[number],
  place: Place,
): Guide {
  const run = commandsOf(place);
  const at = place.server ? " --server " + quote(place.server) : "";
  // A serve runs what it loaded: it takes up a pulled type when it reloads.
  const install = [
    "swamp extension pull " + known.type + at,
    "swamp serve reload" + at,
  ];
  return guide.parse({
    ...known,
    installed: false,
    steps: [{
      title: place.server
        ? "Install the provider on the Hub"
        : "Install the provider, in the Hub's own swamp repository",
      commands: install,
    }, {
      title: "Look again: the rest of the steps follow",
      commands: [run.look, run.read("providers")],
    }],
    prompt: [
      `Install the ${known.title} provider for Aster, my swamp cluster ` +
      "manager, with the swamp command line.",
      "",
      place.server
        ? "1. Install the provider on the Hub, and have its serve load it:"
        : "1. In the Hub's own swamp repository, on the Hub's machine, run:",
      ...install.map((c) => "  " + c),
      "2. Then run these, and follow the prompt that the record's guide for " +
      known.type + " gives:",
      "  " + run.look,
      "  " + run.read("providers"),
    ].join("\n"),
  });
}
