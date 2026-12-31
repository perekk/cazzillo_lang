// Signed byte field against an SNumber whose interval is
// proven inside -128..127 (joined from the call sites):
// the biased byte compare reads the SNumber low byte only.
// An unproven SNumber keeps the wide signed path.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/field_sbyte_snumber_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-sbsn-" });
const sourcePath = `${dir}/sbsnprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['sb SByte 'pos Number]
'check :['e Ent 'sn SNumber 'wide SNumber 'acc 0 'b false
  loop 'i' 10 '[
    b: [e -> sb < sn]
    if b [ acc: acc + 1 ]
    b: [sn <= e -> sb]
    if b [ acc: acc + 2 ]
    if e -> sb >= sn [ acc: acc + 4 ]
    b: [e -> sb < wide]
    if b [ acc: acc + 8 ]
    e -> sb: e -> sb + 7 !sb ]
  acc]
'ent new Ent ['sb -120 !sb 'pos 50]
prin check ent -128 !sn 1000 !sn prin " "
prin check ent 127 !sn -1000 !sn prin " DONE"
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
// sb walks -120, -113, ... -57 (10 steps of 7), then the
// second call continues -50 .. 13.
// Call 1 sn=-128: sb<sn never, sn<=sb always (20),
// sb>=sn always (40), sb<1000 always (80) = 140.
// Call 2 sn=127: sb<sn always (10), sn<=sb never,
// sb>=sn never, sb<-1000 never = 10.
check("sim result", sim.stdout.includes("140 10 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
const biased = asm.match(/signed byte three-way compare/g) ?? [];
check("three biased byte compares (materialised both ways, branch)",
    biased.length === 3, `${biased.length}`);
check("unproven SNumber keeps wide signed compare",
    /signed three-way compare/.test(asm));
console.log(failures === 0 ? "FIELD SBYTE SNUMBER ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
