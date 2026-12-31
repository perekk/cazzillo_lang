// Loop guard on a struct Long field with a variable
// bound: while e -> big < lim stamps field reads once
// lim's interval is proven, and the stamped read passed
// to a callee carries its bound into the parameter join,
// so the callee's wider test prunes. An unproven bound
// (lim written from a wide product) stamps nothing and
// both compares stay. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/field_guard_varbound_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldguardvarbound-" });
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
async function program(name: string, source: string, expected: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes(expected), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const wide = (asm: string) =>
    (asm.match(/32-bit subtraction compare/g) ?? []).length;
const body = (limArg: string) => `include "lib/c64.cazz"
struct Ent ['big Long]
'test :['v Long 'acc 0
  if v < 100000 !l [ acc: acc + 1 ]
  acc]
'check :['e Ent 'lim Long 'acc 0
  e -> big: acc * 1000 !l
  while e -> big < lim [
    acc: acc + test e -> big
    e -> big: e -> big + 10000 !l ]
  acc]
'ent new Ent ['big 0 !l]
prin check ent ${limArg} prin " DONE"
`;
// lim joins 50000 from the call site: the guard stamps
// big reads below 50000, the callee parameter joins the
// stamped read, and v < 100000 prunes. Only the loop
// guard compare itself stays.
const proven = await program("proven", body("50000 !l"), "5 DONE");
check("variable bound stamp reaches callee parameter",
    wide(proven) === 1, `wide compares: ${wide(proven)}`);
// lim joins a wide either: its interval reaches
// 4000000000, so the stamp proves nothing under 100000
// and the callee compare stays next to the guard compare.
const unproven = await program("unproven",
    body("either flag [50000 !l] [4000000000 !l]").replace("'ent new", "'flag [peek 49152] = 0 !<\n'ent new"), "5 DONE");
check("unproven variable bound stamps nothing",
    wide(unproven) === 2, `wide compares: ${wide(unproven)}`);
console.log(failures === 0 ? "FIELD GUARD VARBOUND ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
