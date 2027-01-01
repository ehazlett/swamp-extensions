// Connecting a provider, without React: what aster-providers wrote, the form
// a provider asks for itself, and the methods the app runs. Aster knows no
// provider here: its fields, checks and words are the provider's own.
//
// A credential goes from its field into one method's sensitive argument, which
// puts it into the vault. Nothing here keeps, logs or reads one back.
import type {
  DataQueryPayload,
  DataRecord,
  SwampClient,
} from "@swamp-club/app-sdk";
import {
  type Fields,
  fields,
  latestByName,
  list,
  object,
  ofType,
  strings,
  text,
} from "../clusters/records.ts";

/** The methods the app runs on it: app.yaml's `methods:`, no more. */
export const PROVIDERS = {
  behavior: "aster-providers",
  type: "@ehazlett/aster/providers",
  methods: ["look", "check", "connect", "replaceCredential", "remove"],
} as const;

export const providersQuery: DataQueryPayload = {
  predicate: `modelType == "${PROVIDERS.type}" && lifecycle != "deleted"`,
  limit: 200,
  sort: { field: "createdAt", direction: "desc" },
};

/** For the Hub's address when the app cannot tell it: the reader fills it in. */
export const YOUR_HUB = "wss://YOUR-HUB";

/**
 * The Hub's address for `--server`, from the app's own page on its dashboard:
 * `<origin>/apps/@<collective>/<name>`. In a workspace the page is under
 * `<origin>/apps/w/<workspace>/`, and the address is `<origin>/w/<workspace>`.
 */
export function hubOf(pageUrl: string | null | undefined): string {
  const m =
    /^(https?:\/\/[A-Za-z0-9.:[\]-]+)\/apps\/(?:(w\/[A-Za-z0-9._-]+)\/)?@/
      .exec(pageUrl ?? "");
  return m ? m[1] + (m[2] ? "/" + m[2] : "") : YOUR_HUB;
}

export interface FormField {
  name: string;
  label: string;
  help: string;
  kind: "text" | "number" | "choice" | "secret";
  required: boolean;
  initial: string;
  example: string;
}
export interface ProviderForm {
  type: string;
  title: string;
  summary: string;
  before: string[];
  fields: FormField[];
}
export interface Guide {
  type: string;
  title: string;
  summary: string;
  installed: boolean;
  steps: { title: string; commands: string[] }[];
  prompt: string;
}
export interface Connection {
  name: string;
  type: string;
  title: string;
  status: string;
  reason: string;
  answers: Record<string, string | number>;
}
export interface Providers {
  /** `look` ran at least once. */
  looked: boolean;
  /** Its commands are for a reader at this address, as the app asks. */
  forHub: boolean;
  forms: ProviderForm[];
  guides: Guide[];
  connections: Connection[];
  /** Names whose connection was removed: their old records say nothing. */
  removed: Set<string>;
  /** By provider: the command that makes its missing SSH fleet. */
  fleets: Map<string, string>;
  vault: string;
}

const scalar = (v: unknown): v is string | number =>
  typeof v === "string" || typeof v === "number";

function formOf(f: Fields): ProviderForm | null {
  const type = text(f.provider);
  if (!type) return null;
  return {
    type,
    title: text(f.title) ?? type,
    summary: text(f.summary) ?? "",
    before: strings(f.before),
    fields: list(f.fields).flatMap((x) => {
      const name = text(x.name);
      const kind = text(x.kind);
      return name
        ? [{
          name,
          label: text(x.label) ?? name,
          help: text(x.help) ?? "",
          kind: kind === "number" || kind === "choice" || kind === "secret"
            ? kind
            : "text",
          required: x.required === true,
          initial: scalar(x.default) ? String(x.default) : "",
          example: text(x.example) ?? "",
        }]
        : [];
    }),
  };
}

export function providersOf(
  records: readonly DataRecord[],
  hub: string = YOUR_HUB,
): Providers {
  const latest = [...latestByName(ofType(records, PROVIDERS.type)).values()]
    .filter((r) => r.modelName === PROVIDERS.behavior);
  const looked = latest.find((r) => r.name === "providers");
  const f = looked ? fields(looked) : {};
  return {
    looked: !!looked,
    forHub: new RegExp(
      ` --server ${hub.replace(/[^A-Za-z0-9]/g, "\\$&")}(?![A-Za-z0-9./:-])`,
    ).test(JSON.stringify(f)),
    forms: list(f.forms).map(formOf).filter((x) => x !== null),
    guides: list(f.guides).map((g) => ({
      type: text(g.type) ?? "",
      title: text(g.title) ?? "",
      summary: text(g.summary) ?? "",
      installed: g.installed === true,
      steps: list(g.steps).map((s) => ({
        title: text(s.title) ?? "",
        commands: strings(s.commands),
      })),
      prompt: text(g.prompt) ?? "",
    })),
    fleets: new Map(
      list(f.existing).flatMap((e) => {
        const name = text(e.name);
        const command = text(e.fleetCommand);
        return name && command ? [[name, command] as const] : [];
      }),
    ),
    vault: text(object(f.vault)?.name) ?? "",
    removed: new Set(
      latest.filter((r) => r.name.startsWith("connection-")).map(fields)
        .flatMap((c) => c.status === "removed" ? [text(c.name) ?? ""] : []),
    ),
    connections: latest.filter((r) => r.name.startsWith("connection-"))
      .map(fields).flatMap((c) => {
        const name = text(c.name);
        return name && c.status !== "removed"
          ? [{
            name,
            type: text(c.type) ?? "",
            title: text(c.title) ?? "",
            status: text(c.status) ?? "",
            reason: text(c.reason) ?? "",
            answers: Object.fromEntries(
              Object.entries(object(c.answers) ?? {}).filter(
                (e): e is [string, string | number] => scalar(e[1]),
              ),
            ),
          }]
          : [];
      }).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * The two steps of a form: what a person must know, with which the provider
 * can be asked what there is, and then what is chosen or has a default.
 */
export function stepsOf(form: ProviderForm) {
  const first = (f: FormField) =>
    f.kind === "secret" ||
    (f.kind !== "choice" && f.required && f.initial === "");
  return {
    first: form.fields.filter(first),
    second: form.fields.filter((f) => !first(f)),
  };
}

/** What is typed, by field. */
export type Typed = Record<string, string>;
export const startOf = (form: ProviderForm): Typed =>
  Object.fromEntries(form.fields.map((f) => [f.name, f.initial]));

/** A form as the methods take it: settings, and secrets apart from them. */
export function givenOf(form: ProviderForm, typed: Typed) {
  const answers: Record<string, string | number> = {};
  const credentials: Record<string, string> = {};
  for (const f of form.fields) {
    const v = (typed[f.name] ?? "").trim();
    if (!v) continue;
    if (f.kind === "secret") credentials[f.name] = v;
    // Not a number: as typed, for the provider to refuse.
    else if (f.kind === "number") {
      answers[f.name] = Number.isFinite(Number(v)) ? Number(v) : v;
    } else answers[f.name] = v;
  }
  return { answers, credentials };
}

/** Why a name cannot be the provider's, or null. */
export function nameProblem(name: string, taken: readonly string[]) {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) {
    return "Lowercase letters, digits and dashes, starting with a letter";
  }
  if (name.startsWith("aster-")) return "It may not start with aster-";
  return taken.includes(name) ? "There is a provider of that name" : null;
}

export interface Checked {
  ok: boolean;
  /** By field; "" is the whole. */
  problems: Record<string, string>;
  choices: Record<string, { value: string; label: string }[]>;
  notes: string[];
}

/**
 * A check without its complaints about what was not given yet: a person sees
 * which fields are empty, and may have filled them since.
 */
export const withoutEmpty = (c: Checked, sent: Typed): Checked => ({
  ...c,
  problems: Object.fromEntries(
    Object.entries(c.problems).filter(([k]) =>
      k === "" || !!sent[k]?.trim() || !c.choices[k]?.length
    ),
  ),
});

export function checkedOf(f: Fields): Checked {
  return {
    ok: f.ok === true,
    problems: Object.fromEntries(
      list(f.problems).reverse()
        .map((p) => [text(p.field) ?? "", text(p.message) ?? ""]),
    ),
    choices: Object.fromEntries(
      Object.entries(object(f.choices) ?? {}).map(([k, v]) => [
        k,
        list(v).flatMap((c) => {
          const value = text(c.value);
          return value ? [{ value, label: text(c.label) ?? value }] : [];
        }),
      ]),
    ),
    notes: strings(f.notes),
  };
}

/** Whether the first step is right: what is still to choose is no problem yet. */
export const firstIsRight = (form: ProviderForm, c: Checked) =>
  !c.problems[""] && stepsOf(form).first.every((f) => !c.problems[f.name]);

/** Run one method, and return the record of that name it wrote. */
export async function runProviders(
  client: SwampClient,
  method: typeof PROVIDERS.methods[number],
  inputs: Record<string, unknown>,
  record: string,
): Promise<{ record: Fields } | { error: string }> {
  try {
    for await (
      const event of client.modelMethodRunStream({
        modelIdOrName: PROVIDERS.behavior,
        methodName: method,
        inputs,
        // what is typed is data; never evaluated
        literalInputs: true,
        expectedType: PROVIDERS.type,
      })
    ) {
      if (event.kind === "error") return { error: event.error.message };
      if (event.kind === "cancelled") {
        return { error: event.reason ?? `${method} was cancelled` };
      }
      if (event.kind === "completed") {
        if (event.run.status !== "succeeded") {
          return { error: `${method} finished ${event.run.status}` };
        }
        const made = event.run.dataArtifacts.find((d) => d.name === record);
        return { record: object(made?.attributes) ?? {} };
      }
    }
    return { error: `${method} ended without a result` };
  } catch (reason) {
    return { error: reason instanceof Error ? reason.message : String(reason) };
  }
}

export interface ProviderRow {
  name: string;
  /** What it is, in a line. */
  about: string;
  state: "connected" | "fleet" | "failed" | "outside";
  /** Why it failed, or the command that is left. */
  detail: string;
  /** Its form's type: its credential can be replaced here. */
  form: ProviderForm | null;
  clusters: number;
  /** It was connected here, so it can be removed here. */
  ours: boolean;
}

/** Every provider there is: connected here, or made by hand. */
export function providerRows(
  p: Providers,
  made: readonly string[],
  clustersOn: (provider: string) => number,
): ProviderRow[] {
  const rows = p.connections.map((c): ProviderRow => {
    const command = p.fleets.get(c.name);
    const form = p.forms.find((f) => f.type === c.type) ?? null;
    const where = (form?.fields ?? []).filter((f) =>
      f.kind === "text" && f.required
    ).map((f) => c.answers[f.name]).filter(scalar);
    return {
      name: c.name,
      about: [c.title, ...where].join(", "),
      state: c.status !== "connected"
        ? "failed"
        : command
        ? "fleet"
        : "connected",
      detail: c.status !== "connected"
        ? c.reason || "It stopped half way"
        : command ?? "",
      form,
      clusters: clustersOn(c.name),
      ours: true,
    };
  });
  const known = new Set(rows.map((r) => r.name));
  for (const name of made) {
    if (known.has(name)) continue;
    rows.push({
      name,
      about: "Set up outside Aster",
      state: "outside",
      detail: "",
      form: null,
      clusters: clustersOn(name),
      ours: false,
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
