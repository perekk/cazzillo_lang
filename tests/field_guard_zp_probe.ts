// Loop guard on a struct field: while e -> pos < 100
// stamps field reads in the body, so a wider test inside
// (pos < 1000) prunes even when another write keeps the
// whole-program field interval full; the same test after
// the loop keeps its compare. A call inside the guard
// kills the stamp (the record may be aliased into the
// callee), so the test after the call keeps its compare
// too. A guarded inc e -> pos joins the field interval
// at the bound, so the loop test itself becomes a byte
// compare. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/field_guard_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldguard-" });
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
    (asm.match(/compare \(\d+\),Y against #232/g) ?? []).length;
// pos written wide (acc * 1000), then counted up under the
// guard: inside, pos < 1000 is proven by the stamp alone.
const stamped = await program("stamped", `include "lib/c64.cazz"
struct Ent ['pos 0]
'check :['e Ent 'acc 3
  e -> pos: acc * 1000
  e -> pos: 90
  while e -> pos < 100 [
    if e -> pos < 1000 [ acc: acc + 1 ]
    inc e -> pos ]
  if e -> pos < 1000 [ acc: acc + 2 ]
  acc]
'ent new Ent ['pos 0]
prin check ent prin " DONE"
`, "15 DONE");
check("guard stamp prunes wide field test inside loop",
    wide(stamped) === 1, `wide compares: ${wide(stamped)}`);
// A call inside the guard can write the record through
// the alias: the stamp dies, both wide tests compare.
const called = await program("called", `include "lib/c64.cazz"
struct Ent ['pos 0]
'bump :['e Ent e -> pos: 5000]
'check :['e Ent 'acc 0
  while e -> pos < 100 [
    acc: acc + 1
    bump e
    if e -> pos < 1000 [ acc: acc + 2 ] ]
  if e -> pos < 1000 [ acc: acc + 4 ]
  acc]
'ent new Ent ['pos 90]
prin check ent prin " DONE"
`, "1 DONE");
check("call inside guard kills field stamp",
    wide(called) === 2, `wide compares: ${wide(called)}`);
// Guarded inc joins the interval at the bound: pos is a
// byte-range field whole-program, loop test is byte form.
const counted = await program("counted", `include "lib/c64.cazz"
struct Ent ['pos 0]
'check :['e Ent 'acc 0
  while e -> pos < 100 [
    if e -> pos < 50 [ acc: acc + 1 ]
    inc e -> pos ]
  acc]
'ent new Ent ['pos 0]
prin check ent prin " DONE"
`, "50 DONE");
check("guarded field inc proves byte compare",
    /unsigned byte carry compare \(\d+\),Y against #100/.test(counted), counted);
console.log(failures === 0 ? "FIELD GUARD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
