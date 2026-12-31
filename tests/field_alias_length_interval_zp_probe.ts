// Length interval of a local alias of an array
// struct field: 'a e -> arr joins the field's
// construction/set_arrow lengths, so a # proves
// what e -> arr # proves. Alias and field joins
// feed each other in shared passes (a field
// initialised from an alias, an alias chain off a
// field). An uninitialised construction poisons
// the field and the alias proves nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/field_alias_length_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldaliaslen-" });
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
const wideCmp = (asm: string) =>
    (asm.match(/unsigned subtraction compare/g) ?? []).length;
const read = (setup: string, base: string) => `include "lib/c64.cazz"
${setup}
'acc 0
if ${base} # <= 3 [ acc: acc + 1 ]
if ${base} # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`;
const head = `struct Box ['arr array Number]
'valsa array [1 2]
'valsb array [1 2 3]
'e new Box ['arr valsa]
'f new Box ['arr valsb]`;
const alias = await program("alias-of-field",
    read(`${head}\n'a e -> arr`, "a"), "1 DONE");
check("alias of field length prunes",
    wideCmp(alias) === 0, `wide compares: ${wideCmp(alias)}`);
const chain = await program("alias-chain-of-field",
    read(`${head}\n'a e -> arr\n'b a`, "b"), "1 DONE");
check("alias chain off field length prunes",
    wideCmp(chain) === 0, `wide compares: ${wideCmp(chain)}`);
// Field initialised from an alias, then aliased back.
const roundTrip = await program("field-from-alias",
    read(`struct Box ['arr array Number]
'valsa array [1 2]
'valsb array [1 2 3]
'src either true [valsa] [valsb]
'e new Box ['arr src]
'a e -> arr`, "a"), "1 DONE");
check("field from alias length prunes",
    wideCmp(roundTrip) === 0, `wide compares: ${wideCmp(roundTrip)}`);
// set_arrow length joins through the alias too.
const setArrow = await program("alias-after-set-arrow", `include "lib/c64.cazz"
${head}
e -> arr: valsb
'a e -> arr
'acc 0
if a # <= 3 [ acc: acc + 1 ]
if a # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("alias joins set_arrow length",
    wideCmp(setArrow) === 0, `wide compares: ${wideCmp(setArrow)}`);
// Reassignment joins the field length with a literal.
const reassigned = await program("alias-reassigned", `include "lib/c64.cazz"
${head}
'a e -> arr
a: valsb
'acc 0
if a # <= 3 [ acc: acc + 1 ]
if a # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("reassigned field alias length joins both",
    wideCmp(reassigned) === 0, `wide compares: ${wideCmp(reassigned)}`);
// Uninitialised construction poisons field and alias.
const uninit = await program("alias-uninitialised-field", `include "lib/c64.cazz"
struct Box ['arr array Number]
'vals array [1 2]
'e new Box ['arr vals]
'g new Box []
'a e -> arr
'acc 0
prin g -> arr #
if a # <= 3 [ acc: acc + 1 ]
if a # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "01 DONE");
check("uninitialised field alias proves nothing",
    wideCmp(uninit) === 2, `wide compares: ${wideCmp(uninit)}`);
console.log(failures === 0 ? "FIELD ALIAS LENGTH INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
