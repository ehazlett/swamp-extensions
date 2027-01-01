import { expect, test } from "bun:test";
import { connectApp, createMockHost } from "@swamp-club/app-sdk";
import { manifest, record } from "../testing/fixtures.ts";
import {
  checkedOf,
  firstIsRight,
  givenOf,
  hubOf,
  nameProblem,
  providerRows,
  PROVIDERS,
  providersOf,
  runProviders,
  startOf,
  stepsOf,
  withoutEmpty,
  YOUR_HUB,
} from "./providers.ts";

const TYPE = "@acme/provider/vms";
const form = {
  provider: TYPE,
  title: "Acme",
  summary: "Makes VMs",
  before: ["Make a token"],
  fields: [
    { name: "url", label: "URL", help: "Where", kind: "text", required: true },
    {
      name: "token",
      label: "Token",
      help: "T",
      kind: "secret",
      required: true,
    },
    { name: "zone", label: "Zone", help: "Z", kind: "choice", required: true },
    {
      name: "maxCpus",
      label: "CPUs",
      help: "C",
      kind: "number",
      required: true,
      default: 4,
    },
    { name: "note", label: "Note", help: "N", kind: "text", required: false },
  ],
};
const written = (name: string, content: Record<string, unknown>) =>
  record({
    modelName: PROVIDERS.behavior,
    modelType: PROVIDERS.type,
    specName: name.startsWith("connection") ? "connection" : name,
    name,
    content,
  });
const looked = written("providers", {
  forms: [form],
  guides: [{
    type: TYPE,
    title: "Acme",
    summary: "Makes VMs",
    installed: true,
    steps: [{ title: "One", commands: ["swamp x"] }],
    prompt: "Do it",
  }],
  existing: [{ name: "west", type: TYPE, fleetCommand: "swamp make west-ssh" }],
  vault: { name: "aster", exists: true },
});
const connection = (name: string, status: string, reason = "") =>
  written(`connection-${name}`, {
    name,
    type: TYPE,
    title: "Acme",
    status,
    reason,
    answers: { url: "u.example", maxCpus: 4 },
  });

test("the Hub's address comes from the app's own page", () => {
  const app = "/apps/@acme/aster";
  expect(hubOf("https://hub.example.com" + app)).toBe(
    "https://hub.example.com",
  );
  expect(hubOf("http://127.0.0.1:9090" + app)).toBe("http://127.0.0.1:9090");
  expect(hubOf("https://hub.example.com/apps/w/edge/@acme/aster")).toBe(
    "https://hub.example.com/w/edge",
  );
  for (
    const none of [null, undefined, "", "about:srcdoc", "https://h/$(x)/apps/a"]
  ) {
    expect(hubOf(none)).toBe(YOUR_HUB);
  }
});

test("commands are shown once they are for this address", () => {
  const r = written("providers", {
    guides: [{ prompt: "swamp x --server https://hub.example.com" }],
  });
  expect(providersOf([r], "https://hub.example.com").forHub).toBe(true);
  expect(providersOf([r], "https://hub.example").forHub).toBe(false);
  expect(providersOf([r]).forHub).toBe(false);
});

test("a removed provider is no row, whatever its old records say", () => {
  const p = providersOf([
    looked,
    connection("lab", "connected"),
    connection("gone", "removed"),
  ]);
  expect(p.connections.map((c) => c.name)).toEqual(["lab"]);
  expect([...p.removed]).toEqual(["gone"]);
  const made = ["lab", "hosts"];
  expect(providerRows(p, made, () => 0).map((r) => [r.name, r.ours])).toEqual([
    ["hosts", false],
    ["lab", true],
  ]);
});

test("the records as the screens show them", () => {
  expect(providersOf([])).toMatchObject({ looked: false, guides: [] });
  const p = providersOf([
    looked,
    connection("lab", "connected"),
    connection("west", "connected"),
    connection("bad", "failed", "the token is wrong"),
    // Only a note of what was about to be written.
    written("started-lab", { name: "lab", status: "connecting" }),
  ]);
  expect(p.looked).toBe(true);
  expect(p.connections.map((c) => c.name)).toEqual(["bad", "lab", "west"]);
  const rows = providerRows(p, ["lab", "hosts"], (n) => n === "lab" ? 2 : 0);
  expect(rows.map((r) => [r.name, r.state, r.detail, r.clusters])).toEqual([
    ["bad", "failed", "the token is wrong", 0],
    ["hosts", "outside", "", 0],
    ["lab", "connected", "", 2],
    ["west", "fleet", "swamp make west-ssh", 0],
  ]);
  expect(rows[2].about).toBe("Acme, u.example");
});

test("a form in two steps, its secrets apart from its settings", () => {
  const [f] = providersOf([looked]).forms;
  expect(stepsOf(f).first.map((x) => x.name)).toEqual(["url", "token"]);
  expect(stepsOf(f).second.map((x) => x.name))
    .toEqual(["zone", "maxCpus", "note"]);
  const typed = { ...startOf(f), url: " u.example ", token: "s3cret-value" };
  expect(givenOf(f, typed)).toEqual({
    answers: { url: "u.example", maxCpus: 4 },
    credentials: { token: "s3cret-value" },
  });
  expect(givenOf(f, { maxCpus: "many" }).answers).toEqual({ maxCpus: "many" });
});

test("the first step is right when only choices are left", () => {
  const [f] = providersOf([looked]).forms;
  const of = (field: string | null) =>
    checkedOf({ ok: false, problems: [{ field, message: "no" }] });
  expect(firstIsRight(f, of("zone"))).toBe(true);
  expect(firstIsRight(f, of("token"))).toBe(false);
  expect(firstIsRight(f, of(null))).toBe(false);
});

test("what was not given is no complaint, unless there is nothing to give", () => {
  const c = checkedOf({
    ok: false,
    problems: ["zone", "size", "none"].map((field) => ({
      field,
      message: "no",
    })),
    choices: {
      zone: [{ value: "a", label: "a" }],
      size: [{ value: "b", label: "b" }],
      none: [],
    },
  });
  expect(Object.keys(withoutEmpty(c, { zone: "", size: "x" }).problems).sort())
    .toEqual(["none", "size"]);
});

test("a provider's name", () => {
  expect(nameProblem("lab", ["west"])).toBeNull();
  expect(nameProblem("lab", ["lab"])).toMatch(/of that name/);
  for (const n of ["", "Lab", "1a", "aster-x"]) {
    expect(nameProblem(n, [])).not.toBeNull();
  }
});

test("a method runs as data, on the pinned type, within the app's grant", async () => {
  const seen: unknown[] = [];
  const host = createMockHost({
    app: {
      capabilities: manifest.capabilities,
      methods: manifest.methods as never,
    },
    streams: {
      "model.method.run": async function* (payload: unknown) {
        seen.push(payload);
        yield {
          kind: "completed",
          run: {
            status: "succeeded",
            dataArtifacts: [
              { name: "started-lab", attributes: { status: "connecting" } },
              { name: "connection-lab", attributes: { status: "connected" } },
            ],
          },
        };
      },
    } as never,
  });
  const { client } = await connectApp({}, host.port);
  const inputs = {
    name: "lab",
    credentials: { token: "${{ vault.get(a, b) }}" },
  };
  expect(await runProviders(client, "connect", inputs, "connection-lab"))
    .toEqual({ record: { status: "connected" } });
  expect(seen).toEqual([{
    modelIdOrName: PROVIDERS.behavior,
    methodName: "connect",
    inputs,
    literalInputs: true,
    expectedType: PROVIDERS.type,
  }]);
  expect(manifest.methods).toContainEqual({
    behavior: PROVIDERS.behavior,
    type: PROVIDERS.type,
    methods: [...PROVIDERS.methods],
  });
});
