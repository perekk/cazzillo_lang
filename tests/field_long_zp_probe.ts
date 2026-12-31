// Long/SLong comparisons against a struct field read the
// field through (pointer),Y in the compare itself, LDY
// reloaded per byte, no four-byte materialisation into a
// register pair. Field against literal, scalar against
// field, signed field against field, branch form.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/field_long_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldlong-" });
const sourcePath = `${dir}/fieldlongprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['big Long 'sbig SLong]
'check :['e Ent 'f Ent 'acc 0 'b false 'lg 70000 !l
  loop 'i' 10 '[
    b: e -> big > 60000 !l
    if b [ acc: acc + 1 ]
    b: lg <= e -> big
    if b [ acc: acc + 2 ]
    b: e -> sbig < f -> sbig
    if b [ acc: acc + 4 ]
    if e -> big >= 70000 !l [ acc: acc + 8 ]
    if e -> sbig = -70000 !sl [ acc: acc + 16 ]
    e -> big: e -> big + 1 !l
    e -> sbig: e -> sbig + 1 !sl ]
  acc]
'ent new Ent ['big 69995 !l 'sbig -70005 !sl]
'foe new Ent ['big 70000 !l 'sbig 5 !sl]
prin check ent foe prin " DONE"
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
check("sim succeeds", sim.success, sim.stderr);
check("sim result", sim.stdout.includes("116 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("long field against literal direct",
    /unsigned 32-bit three-way compare \(\d+\),Y\.\. against #96\.\., select gt\n\tLDY #3\n\tLDA \(\d+\),Y/.test(asm));
check("scalar against long field direct",
    /unsigned 32-bit three-way compare R0\.\. against \(\d+\),Y\.\., select lteq/.test(asm));
check("signed long field against field direct",
    /signed 32-bit three-way compare \(\d+\),Y\.\. against \(\d+\),Y\.\., select lt/.test(asm));
check("long field branch direct",
    /unsigned 32-bit subtraction compare \(\d+\),Y\.\. against #112\.\., branch on gteq/.test(asm));
check("signed long field equality branch direct",
    /32-bit equality compare \(\d+\),Y\.\. against #.*branch on eq/.test(asm));
console.log(failures === 0 ? "FIELD LONG ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
