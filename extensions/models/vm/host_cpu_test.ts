import { assertEquals } from "jsr:@std/assert@1.0.19";
import { cpuInfo } from "./host.ts";
import { nestedKvm } from "../_lib/host/paths.ts";
import type { Runner } from "../_lib/host/exec.ts";

Deno.test("cpuInfo: the first CPU's model and flags (x86) or Features (arm64)", () => {
  const x86 =
    "processor\t: 0\nmodel name\t: Intel(R) Xeon(R) CPU E5-2660 0 @ 2.20GHz\nflags\t\t: fpu sse avx fpu\n\nprocessor\t: 1\nflags\t\t: other\n";
  assertEquals(cpuInfo(x86), {
    model: "Intel(R) Xeon(R) CPU E5-2660 0 @ 2.20GHz",
    flags: ["avx", "fpu", "sse"],
  });
  const arm =
    "processor\t: 0\nBogoMIPS\t: 48.00\nFeatures\t: fp asimd aes\nCPU implementer\t: 0x61\nCPU part\t: 0x000\n";
  assertEquals(cpuInfo(arm), {
    model: "0x61/0x000",
    flags: ["aes", "asimd", "fp"],
  });
  assertEquals(cpuInfo("processor\t: 0\n"), undefined);
});

Deno.test("nestedKvm: kvm_intel's or kvm_amd's nested parameter is Y or 1 (x86_64 only)", async () => {
  const fake = (files: Record<string, string>) =>
    ({
      run: (_cmd: string, args: string[]) => {
        const out = files[args[0]];
        return Promise.resolve({
          code: out === undefined ? 1 : 0,
          stdout: out ?? "",
          stderr: "",
        });
      },
    }) as unknown as Runner;
  const x86 = Deno.build.arch === "x86_64";
  assertEquals(
    await nestedKvm(fake({ "/sys/module/kvm_intel/parameters/nested": "Y\n" })),
    x86,
  );
  assertEquals(
    await nestedKvm(fake({ "/sys/module/kvm_amd/parameters/nested": "1\n" })),
    x86,
  );
  assertEquals(
    await nestedKvm(fake({ "/sys/module/kvm_intel/parameters/nested": "N\n" })),
    false,
  );
  assertEquals(await nestedKvm(fake({})), false);
});
