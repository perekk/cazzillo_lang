// Scalar struct field interval from struct analysis: an
// SNumber field whose construction initializer and every
// set_arrow value stay in -128..127 proves that interval
// whole-program, so a signed byte compare against the
// field takes the biased byte form. A computed poke
// poisons the field interval back to the full range and
// the wide signed compare returns. Simulator and C64 zp
// agree, zero fallback.
// Run: deno run --allow-all tests/field_snumber_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldinterval-" });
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
async function program(name: string, extra: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['sb SByte 'delta SNumber]
'check :['e Ent 'acc 0
  loop 'i' 10 '[
    e -> delta: [i % 10] !sn - 3
    if e -> sb < e -> delta [ acc: acc + 1 ]
    if e -> delta < 100 [ acc: acc + 2 ] ]
  ${extra}
  acc]
'ent new Ent ['sb 2 !sb 'delta -30]
prin check ent prin " DONE"
`);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    // delta = i-3 for i=0..9: sb=2 < delta for i>=6 (4
    // times), delta < 100 always (10 times): 4 + 20 = 24.
    check(`${name} sim result`, sim.stdout.includes("24 DONE"), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const clean = await program("clean", "");
check("field interval proves biased byte compare",
    /signed byte three-way compare/.test(clean));
const poisoned = await program("poisoned", "poke [acc + 49152] 0 !<");
check("computed poke poisons field interval",
    !/signed byte three-way compare/.test(poisoned));
console.log(failures === 0 ? "FIELD SNUMBER INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
