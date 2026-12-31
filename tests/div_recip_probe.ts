// Reciprocal shared-helper probe: compile, one VICE warp
// run, result bytes at $C800 against an oracle, plus asm
// assertions on the activation threshold: one body per used
// divisor, the single cold /15 site stays restoring, and no
// helper is emitted for an unused divisor.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/div_recip_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-divrecip-" });

async function run(cmd: string[]): Promise<string> {
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd: root, stdout: "piped", stderr: "piped",
  });
  const out = await p.output();
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return text;
}

await run([
  "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "tests/div_recip_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/div_recip_probe.asm`);
for (const label of ["ZP_DIVC_6:", "ZP_DIVMODC_6:", "ZP_DIVC_10:",
  "ZP_DIVMODC_10:", "ZP_DIVC_3:", "ZP_DIVMODC_3:"]) {
  const count = asm.split(label).length - 1;
  if (count !== 1) throw new Error(`${label} emitted ${count} times`);
}
if (asm.includes("ZP_DIVC_15") || asm.includes("ZP_DIVMODC_15")) {
  throw new Error("single cold /15 site took the helper");
}
if (!asm.includes("/ 15 by constant restoring loop")) {
  throw new Error("single cold /15 site is not restoring");
}
if (!asm.includes("R5 / 10 by constant restoring loop")) {
  throw new Error("deep-register /10 site is not restoring");
}
const sym = await Deno.readTextFile(`${root}tests/div_recip_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/divrecip.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/div_recip_probe.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "500000000",
    "-directory", viceDir,
  ],
  stdin: "piped", stdout: "piped", stderr: "piped",
});
const child = vice.spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode([
  "bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", "",
].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
if (mem.length < 65536) throw new Error("no RAM dump: probe did not reach END_PRG");

let acc = 0;
for (let w = 0; w < 65536; w++) {
  acc = (((acc << 1) & 65535) + (acc >> 15) + (w % 6)) & 65535;
}
const b = (v: number) => v & 255;
const s16 = (v: number) => ((v + 32768) & 65535) - 32768;
const s = s16(acc - 20000);
const t = s16(acc + 1000);
const w = 54321;
const expected = [
  b(acc), b(acc >> 8),
  b(Math.trunc(s / 10)), b(s % 10),
  b(Math.trunc(s / -10)), b(s % -10),
  b(Math.trunc(t / -3)), b(t % -3),
  b(Math.trunc(t / 3)), b(t % 3),
  b(Math.floor(w / 15)),
  b((acc + 100) + (acc + 200) + (acc + 300) + (acc + 400) +
    (acc + 500) + Math.floor(w / 10)),
  b(Math.floor(w / 10)), b(w % 10),
];
for (let i = 0; i < expected.length; i++) {
  const got = mem[0xc800 + i];
  if (got !== expected[i]) {
    throw new Error(
      `byte $C80${i.toString(16)}: got ${got}, expected ${expected[i]}`);
  }
}
console.log(
  `div_recip_probe OK: exhaustive %6 checksum ${acc}, ` +
  `${expected.length} result bytes match, threshold assertions hold`);
