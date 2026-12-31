// Byte maximum for a Byte struct field: the field
// declaration key joins construction initializers
// and guarded steps in the same byte-maximum map
// scalar bytes use, so e -> b: e -> b + k under
// e -> b < bound keeps the maximum at bound - 1 + k
// and the array index on the field keeps the
// no-page-carry form. Guard past 127 and unguarded
// self-plus keep the carry form. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/field_byte_max_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldbytemax-" });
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
const setup = `include "lib/c64.cazz"
struct Box ['b Byte]
'arr array [10 20 30 40 50 60 70 80 90 100 110 120]
'e new Box ['b [[peek 49152] !< band 100]]
'n 0
`;
const tail = `'acc 0
'i 0
while i < 10 [
  acc: acc + [arr at e -> b]
  inc i ]
prin acc prin " DONE"
`;
const strict = await program("field-strict",
    `${setup}while n < 30 [\n  if e -> b < 100 [ e -> b: e -> b + 5 !< ]\n  inc n ]\n${tail}`,
    "0 DONE");
check("guarded field self-plus keeps byte maximum",
    !strict.includes("on offset carry"),
    "byte index kept the page-carry form");
const nonStrict = await program("field-non-strict",
    `${setup}while e -> b <= 90 [\n  e -> b: e -> b + 5 !< ]\n${tail}`,
    "0 DONE");
check("while-guarded field self-plus keeps byte maximum",
    !nonStrict.includes("on offset carry"),
    "byte index kept the page-carry form");
const inc = await program("field-inc",
    `${setup}while n < 30 [\n  if e -> b < 10 [ inc e -> b ]\n  inc n ]\n${tail}`,
    "1100 DONE");
check("guarded field inc keeps byte maximum",
    !inc.includes("on offset carry"),
    "byte index kept the page-carry form");
const dec = await program("field-dec",
    `${setup}while n < 30 [\n  if e -> b >= 10 [ dec e -> b ]\n  inc n ]\n${tail}`,
    "100 DONE");
check("guarded field dec keeps byte maximum",
    !dec.includes("on offset carry"),
    "byte index kept the page-carry form");
const exactSide = await program("field-selfplus-exact",
    `${setup}'flag [3 < 5]\nwhile n < 30 [\n  if [e -> b < 10] and flag [ e -> b: e -> b + 1 !< ]\n  inc n ]\n${tail}`,
    "1100 DONE");
check("exact-side field self-plus keeps byte maximum",
    !exactSide.includes("on offset carry"),
    "byte index kept the page-carry form");
const wide = await program("field-wide",
    `${setup}while n < 30 [\n  if e -> b < 200 [ e -> b: e -> b + 5 !< ]\n  inc n ]\n${tail}`,
    "0 DONE");
check("field guard past 127 keeps page carry",
    wide.includes("on offset carry"),
    "byte index lost the page-carry form");
const unguarded = await program("field-unguarded",
    `${setup}while n < 3 [\n  e -> b: e -> b + 1 !<\n  inc n ]\n${tail}`,
    "400 DONE");
check("unguarded field self-plus keeps page carry",
    unguarded.includes("on offset carry"),
    "byte index lost the page-carry form");
console.log(failures === 0 ? "FIELD BYTE MAX ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
