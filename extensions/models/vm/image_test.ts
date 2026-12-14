import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  behavior as image,
  canCopyImages,
  copyPaths,
  hasDigest,
  pooled,
  receiveArgv,
  sendArgv,
} from "./image.ts";
import {
  type CommandResult,
  denoRunner,
  pathExists,
  type Runner,
  type RunOptions,
} from "../_lib/host/exec.ts";
import { MIGRATE_BIN } from "./_lib/migrate.ts";
import { hostArch } from "./_lib/artifacts.ts";
import { kvmPresent } from "../_lib/host/paths.ts";

// The methods refuse to run off a KVM host; their tests only run where there's one.
const kvm = Deno.build.os === "linux" && await kvmPresent();

type Data = Record<string, unknown>;

function ctxFor(name: string, dataDir: string, runner: Runner) {
  const store = new Map<string, Data>();
  return {
    store,
    ctx: {
      globalArgs: image.globalArguments.parse({ dataDir }),
      definition: { name },
      logger: { info() {} },
      writeResource: (_spec: string, inst: string, data: Data) => {
        store.set(inst, structuredClone(data));
        return Promise.resolve({ name: inst });
      },
      readResource: (inst: string) => Promise.resolve(store.get(inst) ?? null),
      deleteResource: (inst: string) => {
        store.delete(inst);
        return Promise.resolve();
      },
      _runner: runner,
    },
  };
}

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

/**
 * Plays the host's commands: nox-migrate (its receiver "streams" `payload` into
 * the incoming file as systemd-run starts it), ip, df, ss, systemctl, fuser.
 * sha256sum and cp run for real.
 */
function fakeHost(
  o: { payload?: () => Uint8Array; sendFails?: string[]; calls?: string[][] } =
    {},
): Runner {
  return {
    async run(
      cmd: string,
      args: string[],
      opts?: RunOptions,
    ): Promise<CommandResult> {
      o.calls?.push([cmd, ...args]);
      if (cmd === "sha256sum" || cmd === "cp") {
        return await denoRunner.run(cmd, args, opts);
      }
      if (cmd === MIGRATE_BIN && args[1] === "-h") {
        return ok(
          args[0] === "receive" ? "-disk SRC=DST ... -offline" : "-offline",
        );
      }
      if (cmd === MIGRATE_BIN && args[0] === "send") {
        const to = args[args.indexOf("-to") + 1];
        if (o.sendFails?.includes(to)) {
          return {
            code: 1,
            stdout: '{"phase":"failed","error":"connection refused"}\n',
            stderr: "",
          };
        }
        return ok('{"phase":"done","offline":true}\n');
      }
      if (cmd === "systemd-run") {
        const ready = args[args.indexOf("-ready-file") + 1];
        const incoming = args[args.indexOf("-disk") + 1].split("=")[1];
        if (o.payload) await Deno.writeFile(incoming, o.payload());
        await Deno.writeTextFile(
          ready,
          JSON.stringify({ fingerprint: "ab".repeat(32), port: "7461" }),
        );
        return ok();
      }
      if (cmd === "ip") {
        return ok(
          `${args.at(-1)} via 10.0.0.1 dev eth0 src ${
            args.at(-1) === "1.1.1.1" ? "10.0.0.5" : "10.0.0.9"
          } uid 0\n`,
        );
      }
      if (cmd === "df") return ok("Avail\n999999999999\n");
      if (cmd === "ss") return ok("LISTEN 0 4096 0.0.0.0:7460 0.0.0.0:*\n");
      if (cmd === "systemctl") {
        return ok(args[0] === "is-active" ? "inactive\n" : "");
      }
      if (cmd === "fuser") return { code: 1, stdout: "", stderr: "" };
      throw new Error(`unexpected command ${cmd} ${args.join(" ")}`);
    },
  };
}

/** A source host with the image pulled (no digest recorded: an older pull). */
async function seededSource(bytes: Uint8Array) {
  const dir = await Deno.makeTempDir();
  const { ctx, store } = ctxFor("debian-13-hv-1", dir, fakeHost());
  const p = copyPaths(dir, "debian-13-hv-1");
  await Deno.mkdir(`${dir}/images`, { recursive: true });
  await Deno.writeFile(p.dest, bytes);
  store.set("image", {
    name: "debian-13-hv-1",
    path: p.dest,
    sourceUrl: "https://e.x/debian-13.qcow2",
    sourceFormat: "qcow2",
    arch: hostArch(),
    sha256: "c".repeat(64),
    osFamily: "debian",
    sizeBytes: bytes.length,
    allocatedBytes: 4096,
    pulledAt: "2026-11-01T00:00:00.000Z",
    syncedAt: "2026-11-01T00:00:00.000Z",
    present: true,
  });
  return { dir, ctx, store };
}

const methods = image.methods as unknown as Record<
  string,
  {
    arguments: { parse(v: unknown): unknown };
    execute(a: unknown, c: unknown): Promise<unknown>;
  }
>;
const call = (m: string, args: unknown, ctx: unknown) =>
  methods[m].execute(methods[m].arguments.parse(args), ctx);

Deno.test("image: receive and send command lines", () => {
  assertEquals(
    receiveArgv({
      port: 7461,
      tokenFile: "/s/t",
      readyFile: "/s/r",
      sourcePath: "/a/images/x-hv-1.raw",
      incoming: "/b/images/.x-hv-2.incoming",
    }),
    [
      MIGRATE_BIN,
      "receive",
      "-offline",
      "-listen",
      "0.0.0.0:7461",
      "-token-file",
      "/s/t",
      "-ready-file",
      "/s/r",
      "-disk",
      "/a/images/x-hv-1.raw=/b/images/.x-hv-2.incoming",
    ],
  );
  assertEquals(
    sendArgv("/a/images/x-hv-1.raw", {
      target: "hv-2",
      address: "10.0.0.9:7461",
      fingerprint: "fp",
      token: "t",
    }, "/s/t"),
    [
      "send",
      "-offline",
      "-to",
      "10.0.0.9:7461",
      "-fingerprint",
      "fp",
      "-token-file",
      "/s/t",
      "-disk",
      "/a/images/x-hv-1.raw",
    ],
  );
  assert(
    canCopyImages(
      "  -disk value  a disk file (SRC=DST: ...)\n  -offline  a stopped VM's disks only",
    ),
  );
  assert(
    !canCopyImages("  -disk value  a disk file\n  -offline"),
    "a nox-migrate that can't remap paths can't take an image",
  );
  assertEquals(copyPaths("/srv/nox", "x-hv-2"), {
    dest: "/srv/nox/images/x-hv-2.raw",
    incoming: "/srv/nox/images/.x-hv-2.incoming",
    dir: "/srv/nox/images/.x-hv-2.copy",
    unit: "nox-image-in-x-hv-2",
  });
});

Deno.test("image: hasDigest needs the same file, present, with that digest", () => {
  const d = "a".repeat(64);
  assert(
    hasDigest({ present: true, path: "/i/x.raw", rawSha256: d }, "/i/x.raw", d),
  );
  assert(
    !hasDigest(
      { present: true, path: "/i/x.raw", rawSha256: "b".repeat(64) },
      "/i/x.raw",
      d,
    ),
  );
  assert(
    !hasDigest(
      { present: false, path: "/i/x.raw", rawSha256: d },
      "/i/x.raw",
      d,
    ),
  );
  assert(
    !hasDigest(
      { present: true, path: "/old/x.raw", rawSha256: d },
      "/i/x.raw",
      d,
    ),
    "an image under an old storage path is copied again",
  );
  assert(!hasDigest(null, "/i/x.raw", d));
});

Deno.test("image: pooled keeps order and runs at most `limit` at once", async () => {
  let active = 0, peak = 0;
  const out = await pooled([5, 1, 4, 2, 3], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, n * 3));
    active--;
    return n * 10;
  });
  assertEquals(out, [50, 10, 40, 20, 30]);
  assertEquals(peak, 2);
  assertEquals(await pooled([], 3, () => Promise.resolve(1)), []);
});

Deno.test("image: records from before digests still read", () => {
  const old = {
    name: "x",
    path: "/i/x.raw",
    sourceUrl: "u",
    sourceFormat: "qcow2",
    arch: "x86_64",
    sha256: null,
    osFamily: "linux",
    sizeBytes: 1,
    allocatedBytes: 1,
    pulledAt: "t",
    syncedAt: "t",
    present: true,
  };
  const r = image.resources.image.schema.parse(old);
  assertEquals([r.rawSha256, r.copiedFrom], [null, null]);
  assertEquals(
    image.globalArguments.parse({}).maxDownloadBytes,
    20 * 1024 ** 3,
  );
});

Deno.test({
  name: "image: copy from one host to another lands the same bytes, checked",
  ignore: !kvm,
}, async () => {
  const bytes = new TextEncoder().encode("cloud image bytes ".repeat(500));
  const src = await seededSource(bytes);
  const tdir = await Deno.makeTempDir();
  try {
    await call("copyExport", { worker: "hv-1" }, src.ctx);
    const exp = (src.store.get("transfer") as Data).export as Data;
    assertEquals([exp.source, exp.sourceAddress, exp.sizeBytes], [
      "hv-1",
      "10.0.0.5",
      bytes.length,
    ]);
    // The older pull had no digest: export worked it out and recorded it.
    assertEquals((src.store.get("image") as Data).rawSha256, exp.rawSha256);

    const calls: string[][] = [];
    const tgt = ctxFor(
      "debian-13-hv-2",
      tdir,
      fakeHost({ payload: () => bytes, calls }),
    );
    await call(
      "copyIn",
      { export: exp, worker: "hv-2", run: "run-1" },
      tgt.ctx,
    );
    const t = tgt.store.get("transfer") as Data;
    assertEquals([t.phase, t.run, t.address], [
      "incoming",
      "run-1",
      "10.0.0.9:7461",
    ]);
    const p = copyPaths(tdir, "debian-13-hv-2");
    const run = calls.find((c) => c[0] === "systemd-run")!;
    assert(
      run.includes(`${exp.path}=${p.incoming}`),
      "the stream named by the source's path lands in the incoming file",
    );
    assert(
      run.includes("-listen") &&
        run[run.indexOf("-listen") + 1] === "0.0.0.0:7461",
      "the first free port",
    );

    const out = fakeHost();
    const sent = ctxFor("debian-13-hv-1", src.dir, out);
    sent.store.set("transfer", src.store.get("transfer")!);
    await call("copyOut", {
      targets: [{
        target: "hv-2",
        address: t.address,
        fingerprint: t.fingerprint,
        token: t.token,
      }],
    }, sent.ctx);
    assertEquals((sent.store.get("transfer") as Data).results, [{
      target: "hv-2",
      ok: true,
      error: null,
      elapsedMs:
        ((sent.store.get("transfer") as Data).results as Data[])[0].elapsedMs,
    }]);
    assert(
      !(await pathExists(`${src.dir}/images/.debian-13-hv-1.out`)),
      "the send's token files are gone",
    );

    await call("copyFinish", { run: "run-1" }, tgt.ctx);
    const img = tgt.store.get("image") as Data;
    assertEquals([
      img.present,
      img.rawSha256,
      img.copiedFrom,
      img.sourceUrl,
      img.path,
    ], [true, exp.rawSha256, "hv-1", "https://e.x/debian-13.qcow2", p.dest]);
    assertEquals(await Deno.readFile(p.dest), bytes);
    assert(!(await pathExists(p.incoming)) && !(await pathExists(p.dir)));
    const done = tgt.store.get("transfer") as Data;
    assertEquals([done.phase, done.token], ["finished", null]);

    // Again, to a host that has it now: nothing is received, and finish only records it.
    await call(
      "copyIn",
      { export: exp, worker: "hv-2", run: "run-2" },
      tgt.ctx,
    );
    assertEquals((tgt.store.get("transfer") as Data).phase, "present");
    await call("copyFinish", { run: "run-2" }, tgt.ctx);
    assertEquals((tgt.store.get("transfer") as Data).phase, "finished");
  } finally {
    await Deno.remove(src.dir, { recursive: true });
    await Deno.remove(tdir, { recursive: true });
  }
});

Deno.test({
  name:
    "image: a copy that doesn't match the digest is removed, and the old image is kept",
  ignore: !kvm,
}, async () => {
  const bytes = new TextEncoder().encode("the real image ".repeat(300));
  const src = await seededSource(bytes);
  const tdir = await Deno.makeTempDir();
  try {
    await call("copyExport", { worker: "hv-1" }, src.ctx);
    const exp = (src.store.get("transfer") as Data).export;
    const p = copyPaths(tdir, "debian-13-hv-2");
    await Deno.mkdir(`${tdir}/images`, { recursive: true });
    await Deno.writeTextFile(p.dest, "an older image");
    const tgt = ctxFor(
      "debian-13-hv-2",
      tdir,
      fakeHost({ payload: () => new TextEncoder().encode("truncated") }),
    );
    await call(
      "copyIn",
      { export: exp, worker: "hv-2", run: "run-1" },
      tgt.ctx,
    );
    await assertRejects(
      () => call("copyFinish", { run: "run-1" }, tgt.ctx),
      Error,
      "didn't arrive whole",
    );
    assertEquals((tgt.store.get("transfer") as Data).phase, "aborted");
    assert(!(await pathExists(p.incoming)) && !(await pathExists(p.dir)));
    assertEquals(await Deno.readTextFile(p.dest), "an older image");
    assertEquals(tgt.store.get("image"), undefined);
  } finally {
    await Deno.remove(src.dir, { recursive: true });
    await Deno.remove(tdir, { recursive: true });
  }
});

Deno.test({
  name:
    "image: copies refuse the wrong architecture, the wrong run and the source itself",
  ignore: !kvm,
}, async () => {
  const src = await seededSource(new TextEncoder().encode("x".repeat(100)));
  const tdir = await Deno.makeTempDir();
  try {
    await call("copyExport", { worker: "hv-1" }, src.ctx);
    const exp = (src.store.get("transfer") as Data).export as Data;
    const tgt = ctxFor(
      "debian-13-hv-2",
      tdir,
      fakeHost({ payload: () => new TextEncoder().encode("x".repeat(100)) }),
    );
    const other = hostArch() === "x86_64" ? "aarch64" : "x86_64";
    await assertRejects(
      () =>
        call(
          "copyIn",
          { export: { ...exp, arch: other }, worker: "hv-2" },
          tgt.ctx,
        ),
      Error,
      `an ${other} image`,
    );
    await assertRejects(
      () => call("copyIn", { export: exp, worker: "hv-1" }, tgt.ctx),
      Error,
      "can't be copied to it too",
    );
    await assertRejects(
      () => call("copyFinish", {}, tgt.ctx),
      Error,
      "no copy",
    );
    await call(
      "copyIn",
      { export: exp, worker: "hv-2", run: "run-1" },
      tgt.ctx,
    );
    await assertRejects(
      () => call("copyFinish", { run: "run-2" }, tgt.ctx),
      Error,
      "started in this run",
    );
    await call("copyAbort", {}, tgt.ctx);
    assertEquals((tgt.store.get("transfer") as Data).phase, "aborted");
    assert(!(await pathExists(copyPaths(tdir, "debian-13-hv-2").incoming)));
  } finally {
    await Deno.remove(src.dir, { recursive: true });
    await Deno.remove(tdir, { recursive: true });
  }
});

Deno.test({
  name:
    "image: copyOut tries every target and fails naming the ones that failed",
  ignore: !kvm,
}, async () => {
  const src = await seededSource(new TextEncoder().encode("y".repeat(100)));
  try {
    const calls: string[][] = [];
    const { ctx, store } = ctxFor(
      "debian-13-hv-1",
      src.dir,
      fakeHost({ sendFails: ["10.0.0.3:7460"], calls }),
    );
    const targets = ["2", "3", "4"].map((n) => ({
      target: `hv-${n}`,
      address: `10.0.0.${n}:7460`,
      fingerprint: "fp",
      token: `t${n}`,
    }));
    await assertRejects(
      () => call("copyOut", { targets }, ctx),
      Error,
      "hv-3 (connection refused)",
    );
    const results = (store.get("transfer") as Data).results as Data[];
    assertEquals(results.map((r) => [r.target, r.ok]), [["hv-2", true], [
      "hv-3",
      false,
    ], ["hv-4", true]]);
    assertEquals(
      calls.filter((c) =>
        c[0] === MIGRATE_BIN && c[1] === "send" && c[2] !== "-h"
      ).length,
      3,
    );
    // No targets (they all had it): nothing to do.
    await call("copyOut", { targets: [] }, ctx);
    assertEquals((store.get("transfer") as Data).results, []);
  } finally {
    await Deno.remove(src.dir, { recursive: true });
  }
});

Deno.test("image copies protect the receiver token in the transfer and each sender target", () => {
  const { transfer } = image.resources;
  assertEquals(transfer.vaultName, "vm-keys");
  assert(transfer.schema.shape.token.meta()?.sensitive);
  assert(
    image.methods.copyOut.arguments.shape.targets.element.shape.token.meta()
      ?.sensitive,
  );
});

Deno.test("image-distribute sends only to incoming receivers from this run's receive job", async () => {
  const workflow = parse(
    await Deno.readTextFile(
      new URL("./workflows/image-distribute.yaml", import.meta.url),
    ),
  ) as {
    jobs: {
      name: string;
      steps: { task: { inputs: { targets: string } } }[];
    }[];
  };
  const targets =
    workflow.jobs.find((j) => j.name === "send")!.steps[0].task.inputs.targets;
  const env = new Environment({
    unlistedVariablesAreDyn: true,
    homogeneousAggregateLiterals: false,
  });
  const receiver = {
    target: "dest",
    address: "dest.example.org:7460",
    fingerprint: "a".repeat(64),
    token: "b".repeat(64),
  };
  const transfer = {
    modelType: "@ehazlett/vm/image",
    name: "transfer",
    workflowRunId: "current",
    jobName: "receive",
    attributes: { ...receiver, phase: "incoming" },
  };
  const rows = [transfer, { ...transfer, workflowRunId: "old" }, {
    ...transfer,
    jobName: "export",
  }, { ...transfer, attributes: { phase: "present" } }];
  class Transfers {}
  env.registerType("Transfers", Transfers);
  env.registerFunction(
    "Transfers.query(string): dyn",
    (_data: Transfers, predicate: string) =>
      rows.filter((row) => env.evaluate(predicate, row)),
  );
  assertEquals(
    env.evaluate(targets.slice(3, -2).trim(), {
      data: new Transfers(),
      run: { id: "current" },
    }),
    [receiver],
  );
});
