// A struct field every construction initialises to
// the same constant and nothing mutates is exact at
// every read: a multiply by the field becomes the
// constant-multiplier form. A set_arrow mutation, a
// second construction disagreeing, or a computed poke
// (field poison) keeps the general form. Simulator
// and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_field_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exactfield-" });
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
    const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
    const prg = Deno.statSync(sourcePath.replace(/\.cazz$/, ".prg")).size;
    return { asm, prg };
}
const body = (setup: string) => `include "lib/c64.cazz"
struct Cfg [
  'k Number
]
${setup}
'x [peek 49152] !<
'y x * e -> k
prin y prin " DONE"
`;
const one = `'e new Cfg [
  'k 7
]`;
const exact = await program("exact", body(one), "0 DONE");
check("exact field multiply uses constant form",
    !exact.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// Two constructions agreeing stay exact.
const agree = await program("agree", body(`${one}
'f new Cfg [
  'k 7
]
prin f -> k`), "70 DONE");
check("agreeing constructions stay exact",
    !agree.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// A mutation keeps the general multiply.
const mutated = await program("mutated", body(`${one}
'flag [peek 49152] = 0 !<
if flag [ e -> k: 9 ]`), "0 DONE");
check("mutated field keeps general multiply",
    mutated.asm.includes("zp_mul_sshift"), "constant form wrongly used");
check("exact prg smaller than mutated", exact.prg < mutated.prg,
    `${exact.prg} vs ${mutated.prg}`);
// A disagreeing construction keeps the general form.
const disagree = await program("disagree", body(`${one}
'f new Cfg [
  'k 9
]
prin f -> k`), "90 DONE");
check("disagreeing constructions keep general multiply",
    disagree.asm.includes("zp_mul_sshift"), "constant form wrongly used");
// A computed poke poisons field exactness.
const poked = await program("poked", body(`${one}
'addr 8192 + [peek 49152] !n
poke addr 1`), "0 DONE");
check("computed poke poisons exact field",
    poked.asm.includes("zp_mul_sshift"), "constant form wrongly used");
console.log(failures === 0 ? "EXACT FIELD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
