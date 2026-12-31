// Loop guard on a struct 2Long field with a bound past
// 2^32: while e -> huge < lim64 stamps field reads below
// lim64 once its interval is proven, and the stamped read
// passed to a callee carries its bound into the parameter
// join, so the callee's wider 64-bit test prunes. A
// literal bound past 2^32 stamps the same way. An
// unproven bound (lim64 joined from a wide either past
// the callee test) stamps nothing useful and both
// compares stay. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/field_guard_2long_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldguard2long-" });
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
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const body = (guard: string, extra = "") => `include "lib/c64.cazz"
struct Ent ['huge 2Long]
'test :['v 2Long 'acc 0
  if v < 10000000000 !2l [ acc: acc + 1 ]
  acc]
'check :['e Ent ${extra} 'acc 0
  e -> huge: acc !2l * 1000000000 !2l
  while e -> huge < ${guard} [
    acc: acc + test e -> huge
    e -> huge: e -> huge + 2000000000 !2l ]
  acc]
'ent new Ent ['huge 0 !2l]
`;
// lim joins 5000000000 from the call site: the guard
// stamps huge reads below it, the callee parameter joins
// the stamped read, and v < 10000000000 prunes. Only the
// loop guard compare itself stays.
const proven = await program("proven",
    body("lim", "'lim 2Long") + `prin check ent 5000000000 !2l prin " DONE"\n`,
    "3 DONE");
check("2long variable bound stamp reaches callee parameter",
    wide(proven) === 1, `wide compares: ${wide(proven)}`);
// A literal bound past 2^32 stamps the same way.
const literal = await program("literal",
    body("5000000000 !2l") + `prin check ent prin " DONE"\n`,
    "3 DONE");
check("2long literal bound stamp reaches callee parameter",
    wide(literal) === 1, `wide compares: ${wide(literal)}`);
// lim joins a wide either past the callee test: the
// stamp proves nothing under 10000000000 and the callee
// compare stays next to the guard compare.
const unproven = await program("unproven",
    body("lim", "'lim 2Long") +
    `'flag [peek 49152] = 0 !<\nprin check ent either flag [5000000000 !2l] [40000000000 !2l] prin " DONE"\n`,
    "3 DONE");
check("unproven 2long bound stamps nothing useful",
    wide(unproven) === 2, `wide compares: ${wide(unproven)}`);
console.log(failures === 0 ? "FIELD GUARD 2LONG ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
