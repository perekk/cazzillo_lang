// A negative SByte literal interval must be the signed
// value: zpConstantLiteral sign-extends to 16 bits, and
// the interval once subtracted only 256, claiming -120
// was 65160 and pruning `sb <= -120 !sb` as always true.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/sbyte_literal_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-sbyteint-" });
const sourcePath = `${dir}/sbyteintprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['v8 SByte]
'check :['e Ent 'acc 0 'sb 10 !sb
  if sb <= -120 !sb [ acc: acc + 8 ]
  if e -> v8 <= -120 !sb [ acc: acc + 16 ]
  if sb >= -120 !sb [ acc: acc + 32 ]
  acc]
'ent new Ent ['v8 10 !sb]
prin check ent prin " DONE"
`);
async function runCli(args: string[]) {
    const p = new Deno.Command("deno", { args: ["run", "--allow-all", "cazz.ts", ...args], cwd: root, stdout: "piped", stderr: "piped" });
    const out = await p.output();
    return { success: out.success, stdout: new TextDecoder().decode(out.stdout), stderr: new TextDecoder().decode(out.stderr) };
}
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
    if (!ok) failures++;
}
const sim = await runCli(["sim", sourcePath, "--quiet"]);
check("sim result", sim.stdout.includes("32 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
// sb and the field both join to exactly 10 now, so both
// <= -120 tests prune as always false and >= -120 as
// always true: no lteq branch remains, and the sim
// result above (32, never 8 or 16) is the semantic
// guard against the old always-true pruning.
check("sbyte literal compare pruned by exact interval, not always true",
    !/branch on lteq/.test(asm));
console.log(failures === 0 ? "SBYTE LITERAL INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
