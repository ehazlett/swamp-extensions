/**
 * gateway-add hands the edge's install where nox-gateway comes from
 * (binarySource, binaryCaCert, binaryVersion, binarySha256). Their empty
 * defaults choose nothing, so a run without them keeps the source an earlier
 * install kept on the edge.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { behavior, chooseSource } from "../gateway.ts";
import { binaryRoute } from "./gateway.ts";

const BINARY = [
  "binarySource",
  "binaryCaCert",
  "binaryVersion",
  "binarySha256",
] as const;

type Workflow = {
  inputs: {
    properties: Record<string, { type?: string; default?: unknown }>;
  };
  jobs: {
    name: string;
    steps: {
      name: string;
      task: {
        behaviorType?: string;
        methodName?: string;
        inputs?: Record<string, unknown>;
      };
    }[];
  }[];
};

const gatewayAdd = async () =>
  parse(
    await Deno.readTextFile(
      new URL("../workflows/gateway-add.yaml", import.meta.url),
    ),
  ) as Workflow;

const install = behavior.methods.install.arguments;

Deno.test("gateway-add: the binary source inputs default to empty and reach the edge's install as is", async () => {
  const wf = await gatewayAdd();
  const step = wf.jobs.flatMap((j) => j.steps).find((s) =>
    s.task.methodName === "install"
  )!;
  assertEquals(step.task.behaviorType, "@ehazlett/gateway/edge");
  for (const k of BINARY) {
    assertEquals(wf.inputs.properties[k]?.type, "string", k);
    assertEquals(wf.inputs.properties[k]?.default, "", `${k} default`);
    assertEquals(step.task.inputs?.[k], `\${{ inputs.${k} }}`, k);
    assert(k in install.shape, `install takes ${k}`);
  }
  // Every input install gets is one of its arguments.
  for (const k of Object.keys(step.task.inputs ?? {})) {
    assert(k in install.shape, `install has no ${k}`);
  }
});

Deno.test("gateway-add: empty binary inputs choose nothing; a mirror is kept for later runs", async () => {
  const wf = await gatewayAdd();
  const defaults = Object.fromEntries(
    BINARY.map((k) => [k, wf.inputs.properties[k].default]),
  );
  const none = install.parse(defaults);
  assertEquals(chooseSource(null, none), null, "no source, ever");
  assertEquals(
    binaryRoute({ sourceChosen: false, bootstrap: true, agent: false }),
    "bootstrap",
    "a host nox manages keeps nox's route when nothing is chosen",
  );

  const mirror = install.parse({
    ...defaults,
    binarySource: "nox:https://nox.example.test:7444",
  });
  const kept = chooseSource(null, mirror);
  assertEquals(kept, {
    source: "nox:https://nox.example.test:7444",
    caCert: null,
  });
  // A later gateway-add with the defaults keeps it (install writes only a change).
  assertEquals(chooseSource(kept, none), kept);

  const ca = "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----";
  const withCa = chooseSource(
    kept,
    install.parse({ ...defaults, binaryCaCert: ca }),
  );
  assertEquals(withCa, { source: kept!.source, caCert: ca + "\n" });
  assertEquals(chooseSource(withCa, none), withCa);
  assertEquals(
    chooseSource(
      withCa,
      install.parse({ ...defaults, binarySource: "default" }),
    ),
    { source: "default", caCert: null },
    "default goes back to the public release and drops the CA",
  );
});
