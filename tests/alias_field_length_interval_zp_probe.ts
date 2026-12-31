// Length interval of a local array alias and of an
// array struct field: a # joins every live assignment
// length (plain alias, either/call assignment,
// reassignment) and every construction/set_arrow
// length for the field, so the always-true test
// prunes and the live one stays a byte compare. An
// unproven assignment, a sized count nobody proved
// and an uninitialised construction prove nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/alias_field_length_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-aliaslen-" });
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
const alias = await program("alias-local", read(
    `'vals array [1 2]\n'a vals`, "a"), "1 DONE");
check("alias length prunes always-true test",
    wideCmp(alias) === 0, `wide compares: ${wideCmp(alias)}`);
const eitherAlias = await program("either-alias", read(
    `'valsa array [1 2]\n'valsb array [1 2 3]\n'flag true\n'a either flag [valsa] [valsb]`,
    "a"), "1 DONE");
check("either alias length prunes",
    wideCmp(eitherAlias) === 0, `wide compares: ${wideCmp(eitherAlias)}`);
const callAlias = await program("call-alias", read(
    `'valsa array [1 2]\n'valsb array [1 2 3]\n'pick :['f Bool either f [valsa] [valsb]]\n'a pick true`,
    "a"), "1 DONE");
check("call alias length prunes",
    wideCmp(callAlias) === 0, `wide compares: ${wideCmp(callAlias)}`);
// Reassignment joins: the name can hold length 2 or 3.
const reassigned = await program("alias-reassigned", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3]
'a valsa
a: valsb
'acc 0
if a # <= 3 [ acc: acc + 1 ]
if a # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("reassigned alias length joins both",
    wideCmp(reassigned) === 0, `wide compares: ${wideCmp(reassigned)}`);
// Alias of an alias recurses into its assignments.
const chain = await program("alias-chain", read(
    `'vals array [1 2]\n'a vals\n'b a`, "b"), "1 DONE");
check("alias chain length prunes",
    wideCmp(chain) === 0, `wide compares: ${wideCmp(chain)}`);
// Unproven sized count proves nothing.
const unproven = await program("alias-unproven", `include "lib/c64.cazz"
'n [peek 49152] !n
'big array n Number
'a big
'acc 0
if a # <= 3 [ acc: acc + 1 ]
if a # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "DONE");
check("unproven alias length proves nothing",
    wideCmp(unproven) === 2, `wide compares: ${wideCmp(unproven)}`);
const field = await program("field-array", `include "lib/c64.cazz"
struct Box ['arr array Number]
'valsa array [1 2]
'valsb array [1 2 3]
'e new Box ['arr valsa]
'f new Box ['arr valsb]
'acc 0
if e -> arr # <= 3 [ acc: acc + 1 ]
if e -> arr # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "1 DONE");
check("field length joins constructions",
    wideCmp(field) === 0, `wide compares: ${wideCmp(field)}`);
// set_arrow joins too.
const fieldSet = await program("field-set-arrow", `include "lib/c64.cazz"
struct Box ['arr array Number]
'valsa array [1 2]
'valsb array [1 2 3]
'e new Box ['arr valsa]
e -> arr: valsb
'acc 0
if e -> arr # <= 3 [ acc: acc + 1 ]
if e -> arr # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("field length joins set_arrow",
    wideCmp(fieldSet) === 0, `wide compares: ${wideCmp(fieldSet)}`);
// Uninitialised construction poisons the field.
const fieldUninit = await program("field-uninitialised", `include "lib/c64.cazz"
struct Box ['arr array Number]
'vals array [1 2]
'e new Box ['arr vals]
'f new Box []
'acc 0
prin f -> arr #
if e -> arr # <= 3 [ acc: acc + 1 ]
if e -> arr # > 2 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "01 DONE");
check("uninitialised field proves nothing",
    wideCmp(fieldUninit) === 2, `wide compares: ${wideCmp(fieldUninit)}`);
console.log(failures === 0 ? "ALIAS FIELD LENGTH INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
