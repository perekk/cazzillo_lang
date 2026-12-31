// Change through an array struct field records
// its element write under the field key instead
// of poisoning every array: a binder over the
// field and over the source array both join the
// change value (the alias group propagation), a
// field built from a literal joins its own change,
// an either of fields joins under both names, and
// a change past the bound widens every name.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/change_field_array_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changefield-" });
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
const body = (setup: string, iterable: string) => `include "lib/c64.cazz"
struct Box ['arr array 2Long]
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const src = `'vals array [1000000000 !2l 2000000000 !2l]\n'e new Box ['arr vals]`;
const field = await program("change-field-binder-field",
    body(`${src}\nchange [e -> arr] 0 1200000000 !2l`, "[e -> arr]"),
    "12 DONE");
check("change through field joins binder over field",
    wide(field) === 1, `wide compares: ${wide(field)}`);
const source = await program("change-field-binder-source",
    body(`${src}\nchange [e -> arr] 0 1200000000 !2l`, "vals"),
    "12 DONE");
check("change through field joins binder over source",
    wide(source) === 1, `wide compares: ${wide(source)}`);
const literal = await program("change-literal-field",
    body(`'e new Box ['arr [array [1000000000 !2l 2000000000 !2l]]]\nchange [e -> arr] 0 1200000000 !2l`,
        "[e -> arr]"), "12 DONE");
check("change through literal field joins",
    wide(literal) === 1, `wide compares: ${wide(literal)}`);
const either = await program("change-either-fields",
    body(`${src}\n'f new Box ['arr [array [1100000000 !2l 2100000000 !2l]]]\n'c true\nchange [either c [e -> arr] [f -> arr]] 0 1200000000 !2l`,
        "[e -> arr]"), "12 DONE");
check("change through either of fields joins",
    wide(either) === 1, `wide compares: ${wide(either)}`);
const big = await program("change-field-big",
    body(`${src}\nchange [e -> arr] 0 20000000000 !2l`, "vals"),
    "21 DONE");
check("big change through field widens source binder",
    wide(big) === 2, `wide compares: ${wide(big)}`);
const atRead = await program("change-field-at-source", `include "lib/c64.cazz"
struct Box ['arr array 2Long]
${src}
change [e -> arr] 0 20000000000 !2l
'acc 0
if [vals at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [vals at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "10 DONE");
check("big change through field widens at read over source",
    wide(atRead) === 2, `wide compares: ${wide(atRead)}`);
console.log(failures === 0 ? "CHANGE FIELD ARRAY ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
