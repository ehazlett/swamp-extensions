/**
 * A fake host for the move tests: links (with altnames, up/down, taps on a
 * master), nft tables, systemd units read from a real unit dir (their
 * drop-ins decide what start and stop run), and nox-host's nat commands.
 * Any command can be made to fail, to drive the rollbacks.
 *
 * @module
 */
import {
  CommandError,
  type CommandResult,
  type Runner,
  type RunOptions,
} from "../../_lib/host/exec.ts";

/** A link on the fake host. */
export interface FakeLink {
  up: boolean;
  altnames: string[];
  master?: string;
}

/** A unit's runtime state (its files live in the unit dir). */
export interface FakeUnit {
  active: boolean;
  enabled: boolean;
}

/** The fake host's state, and what ran. */
export class FakeHost implements Runner {
  links = new Map<string, FakeLink>();
  tables = new Set<string>();
  units = new Map<string, FakeUnit>();
  /** Routes by device, as `ip -j route` gives them. */
  routes = new Map<string, Array<Record<string, string>>>();
  calls: string[] = [];
  /** A command line containing this fails (exit 1). */
  failOn: string[] = [];
  /** The kernel refuses altnames (before 5.5). */
  noAltnames = false;
  /** nat up/down runs, `<cmd> <nat.json>`. */
  nat: string[] = [];

  constructor(
    readonly unitDir: string,
    readonly hostBin = "/opt/vm/nox-host/nox-host",
  ) {}

  unit(name: string): FakeUnit {
    let u = this.units.get(name);
    if (!u) this.units.set(name, u = { active: false, enabled: false });
    return u;
  }

  /** The link a name finds (its own or an altname). */
  find(name: string): string | null {
    if (this.links.has(name)) return name;
    for (const [n, l] of this.links) if (l.altnames.includes(name)) return n;
    return null;
  }

  async run(
    cmd: string,
    args: string[],
    opts: RunOptions = {},
  ): Promise<CommandResult> {
    const line = [cmd, ...args].join(" ");
    this.calls.push(
      opts.stdin !== undefined ? `${line} <<${opts.stdin}` : line,
    );
    let r: CommandResult;
    if (this.failOn.some((f) => line.includes(f))) {
      r = { code: 1, stdout: "", stderr: `injected failure: ${line}` };
    } else {
      r = await this.exec(cmd, args, opts);
    }
    if (r.code !== 0 && !opts.allowFailure) {
      throw new CommandError(cmd, args, r);
    }
    return r;
  }

  private ok(stdout = ""): CommandResult {
    return { code: 0, stdout, stderr: "" };
  }
  private bad(stderr: string): CommandResult {
    return { code: 1, stdout: "", stderr };
  }

  private async exec(
    cmd: string,
    a: string[],
    opts: RunOptions,
  ): Promise<CommandResult> {
    if (cmd === "ip") return this.ip(a);
    if (cmd === "nft") return this.nft(a, opts.stdin ?? "");
    if (cmd === "systemctl") return await this.systemctl(a);
    if (cmd === this.hostBin && a[0] === "caps") {
      return this.ok(JSON.stringify({
        areas: {
          nat: ["up", "down", "check"],
          vm: ["prestart", "run", "stop", "poststop", "afterstop"],
        },
      }));
    }
    if (cmd === this.hostBin && a[0] === "nat") {
      this.nat.push(`${a[1]} ${a[2]}`);
      return this.natRun(a[1], a[2]);
    }
    return this.bad(`fake: no ${cmd}`);
  }

  private natRun(op: string, file: string): CommandResult {
    const j = JSON.parse(Deno.readTextFileSync(file));
    if (op === "up") {
      if (!this.find(j.bridge)) {
        this.links.set(j.bridge, { up: true, altnames: [] });
      }
      this.links.get(this.find(j.bridge)!)!.up = true;
      if (j.nat) this.tables.add(j.nftTable);
    } else if (op === "down") {
      this.tables.delete(j.nftTable);
      const l = this.find(j.bridge);
      if (l) this.links.delete(l);
    }
    return this.ok();
  }

  private ip(a: string[]): CommandResult {
    const j = a[0] === "-j";
    const rest = j ? a.slice(1) : a;
    if (rest[0] === "-4" && rest[1] === "route") {
      return this.ok(JSON.stringify(this.routes.get(rest[4]) ?? []));
    }
    if (rest[0] === "route" && rest[1] === "replace") {
      const dev = rest[rest.indexOf("dev") + 1];
      const list = this.routes.get(dev) ?? [];
      list.push({ dst: rest[2] });
      this.routes.set(dev, list);
      return this.ok();
    }
    if (rest[0] === "link" && rest[1] === "show") {
      const n = this.find(rest[3]);
      return n
        ? this.ok(JSON.stringify([{ ifname: n }]))
        : this.bad("does not exist");
    }
    if (rest[0] === "link" && rest[1] === "property") {
      const n = this.find(rest[4]);
      if (!n) return this.bad("no such device");
      const l = this.links.get(n)!;
      if (rest[2] === "add") {
        if (this.noAltnames) return this.bad("Operation not supported");
        if (this.find(rest[6])) return this.bad("File exists");
        l.altnames.push(rest[6]);
      } else {
        if (!l.altnames.includes(rest[6])) return this.bad("No such file");
        l.altnames = l.altnames.filter((x) => x !== rest[6]);
      }
      return this.ok();
    }
    if (rest[0] === "link" && rest[1] === "set") {
      const n = this.find(rest[3]);
      if (!n) return this.bad("no such device");
      const l = this.links.get(n)!;
      if (rest[4] === "up") l.up = true;
      else if (rest[4] === "down") l.up = false;
      else if (rest[4] === "name") {
        if (l.up) return this.bad("Device or resource busy");
        if (this.find(rest[5])) return this.bad("File exists");
        this.links.delete(n);
        this.links.set(rest[5], l);
        for (const o of this.links.values()) {
          if (o.master === n) o.master = rest[5];
        }
        const r = this.routes.get(n);
        this.routes.delete(n);
        if (r) this.routes.set(rest[5], r);
      }
      return this.ok();
    }
    return this.bad(`fake ip: ${a.join(" ")}`);
  }

  private nft(a: string[], stdin: string): CommandResult {
    if (a[0] === "list" && a[1] === "table") {
      return this.tables.has(a[3])
        ? this.ok(`table ip ${a[3]} {}`)
        : this.bad("No such file");
    }
    if (a[0] === "-c") return this.ok();
    if (a[0] === "-f" && a[1] === "-") {
      const next = new Set(this.tables);
      for (const l of stdin.split("\n")) {
        const del = l.match(/^delete table ip (\S+)/);
        if (del) {
          if (!next.has(del[1])) return this.bad(`No such table ${del[1]}`);
          next.delete(del[1]);
          continue;
        }
        const add = l.match(/^table ip (\S+) \{/);
        if (add) next.add(add[1]);
      }
      this.tables = next;
      return this.ok();
    }
    return this.bad(`fake nft: ${a.join(" ")}`);
  }

  /** The last value a unit's drop-ins give a key (an empty one resets it). */
  private setting(unit: string, key: string): string {
    let v = "";
    const dir = `${this.unitDir}/${unit}.d`;
    let files: string[] = [];
    try {
      files = [...Deno.readDirSync(dir)].map((e) => e.name).sort();
    } catch { /* none */ }
    for (const f of files) {
      for (const line of Deno.readTextFileSync(`${dir}/${f}`).split("\n")) {
        if (line.startsWith(`${key}=`)) v = line.slice(key.length + 1);
      }
    }
    return v;
  }

  private loaded(unit: string): boolean {
    const tmpl = unit.replace(/@.*\.service$/, "@.service");
    try {
      Deno.statSync(`${this.unitDir}/${unit}.d`);
      return true;
    } catch { /* fall through */ }
    try {
      Deno.statSync(`${this.unitDir}/${tmpl}`);
      return false;
    } catch {
      return false;
    }
  }

  private runStep(cmdline: string): CommandResult {
    if (!cmdline || cmdline === "/bin/true") return this.ok();
    const [bin, op, area, file] = cmdline.split(" ");
    if (bin === this.hostBin && op === "nat") return this.natRun(area, file);
    if (bin.endsWith("nox-host") && op === "vm") return this.ok();
    return this.bad(`fake: can't run ${cmdline}`);
  }

  private async systemctl(a: string[]): Promise<CommandResult> {
    const args = a.filter((x) => !x.startsWith("--"));
    const [op, unit] = args;
    await Promise.resolve();
    switch (op) {
      case "daemon-reload":
      case "reset-failed":
        return this.ok();
      case "show": {
        const u = this.units.get(unit);
        const loaded = this.loaded(unit);
        return this.ok(
          [
            `LoadState=${loaded ? "loaded" : "not-found"}`,
            `ActiveState=${u?.active ? "active" : "inactive"}`,
            `SubState=${u?.active ? "running" : "dead"}`,
            `MainPID=${u?.active ? 42 : 0}`,
            "ExecMainStatus=0",
            "Result=success",
            `UnitFileState=${u?.enabled ? "enabled" : "disabled"}`,
            "ActiveEnterTimestamp=",
          ].join("\n"),
        );
      }
      case "is-active":
        return this.units.get(unit)?.active
          ? this.ok("active")
          : this.bad("inactive");
      case "enable":
        this.unit(unit).enabled = true;
        return this.ok();
      case "disable":
        this.unit(unit).enabled = false;
        if (a.includes("--now")) return this.stop(unit);
        return this.ok();
      case "start": {
        const u = this.unit(unit);
        if (u.active) return this.ok();
        if (!this.loaded(unit)) return this.bad(`Unit ${unit} not found`);
        const r = this.runStep(this.setting(unit, "ExecStart"));
        if (r.code !== 0) return r;
        u.active = true;
        return this.ok();
      }
      case "stop":
        return this.stop(unit);
      case "kill":
        return this.ok();
    }
    return this.bad(`fake systemctl: ${a.join(" ")}`);
  }

  private stop(unit: string): CommandResult {
    const u = this.unit(unit);
    if (!u.active) return this.ok();
    const r = this.runStep(this.setting(unit, "ExecStop"));
    u.active = false;
    return r;
  }
}
