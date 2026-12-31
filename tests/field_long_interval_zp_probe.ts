// Long/SLong struct field interval from struct analysis:
// construction initializers and every set_arrow value join
// whole-program like the narrow scalars, so a Long field
// proven below 100000 and an SLong field proven above -1000
// prune those comparisons outright. A computed poke
// poisons the field intervals back to the full 32-bit
// range and both wide compares return. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/field_long_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldlonginterval-" });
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
struct Ent ['big Long 'sbig SLong]
'check :['e Ent 'acc 0
  loop 'i' 10 '[
    e -> big: [i % 10] !l + 40 !l
    e -> sbig: [i % 10] !sl - 30 !sl
    if e -> big < 100000 !l [ acc: acc + 1 ]
    if e -> sbig > -1000 !sl [ acc: acc + 2 ]
    if e -> big > 45 !l [ acc: acc + 4 ] ]
  ${extra}
  acc]
'ent new Ent ['big 7 !l 'sbig -7 !sl]
prin check ent prin " DONE"
`);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    // big = 40..49: < 100000 always (10), sbig = -30..-21:
    // > -1000 always (20), big > 45 for i = 6..9 (16): 46.
    check(`${name} sim result`, sim.stdout.includes("46 DONE"), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const clean = await program("clean", "");
check("long field interval prunes wide compare",
    !/32-bit .* compare .* against #160\.\./.test(clean), clean);
check("slong field interval prunes wide compare",
    !/; zp: signed 32-bit .* compare/.test(clean), clean);
check("unproven long compare stays",
    /unsigned 32-bit .* compare .* against #45\.\./.test(clean), clean);
const poisoned = await program("poisoned", "poke [acc + 49152] 0 !<");
check("computed poke poisons long field interval",
    /32-bit .* compare .* against #160\.\./.test(poisoned), poisoned);
check("computed poke poisons slong field interval",
    /; zp: signed 32-bit .* compare/.test(poisoned), poisoned);
console.log(failures === 0 ? "FIELD LONG INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
