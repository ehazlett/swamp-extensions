import { assertEquals } from "jsr:@std/assert@1.0.19";
import { cpuInfo } from "./host.ts";

Deno.test("cpuInfo: the first CPU's model and flags (x86) or Features (arm64)", () => {
  const x86 = "processor\t: 0\nmodel name\t: Intel(R) Xeon(R) CPU E5-2660 0 @ 2.20GHz\nflags\t\t: fpu sse avx fpu\n\nprocessor\t: 1\nflags\t\t: other\n";
  assertEquals(cpuInfo(x86), { model: "Intel(R) Xeon(R) CPU E5-2660 0 @ 2.20GHz", flags: ["avx", "fpu", "sse"] });
  const arm = "processor\t: 0\nBogoMIPS\t: 48.00\nFeatures\t: fp asimd aes\nCPU implementer\t: 0x61\nCPU part\t: 0x000\n";
  assertEquals(cpuInfo(arm), { model: "0x61/0x000", flags: ["aes", "asimd", "fp"] });
  assertEquals(cpuInfo("processor\t: 0\n"), undefined);
});
