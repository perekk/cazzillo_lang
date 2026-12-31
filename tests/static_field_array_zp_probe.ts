// An array struct field initialised with a literal
// or sized array is not a static-array candidate:
// the lit_word in the record is a field name, and
// the array escapes into the record. Treating the
// initializer as a variable assignment gave every
// construction at that site the same static buffer,
// so a make function called twice handed both
// records one array and a change through the first
// was visible through the second (simulator: 10,
// the shared buffer would read 99). A plain static
// variable keeps its buffer, and a rom-array field
// keeps its shared ROM table.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/static_field_array_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-staticfield-" });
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
const statics = (asm: string) =>
    (asm.match(/ZPSTATIC_\d+ DS/g) ?? []).length;
// Literal field array built twice by one make site.
const literal = await program("literal-field", `include "lib/c64.cazz"
struct Box ['arr array Byte]
'make :[ new Box ['arr array [10 !< 20 !< 30 !<]] ]
'e make
'f make
change [e -> arr] 0 99 !<
prin [[f -> arr] at 0] prin " DONE"
`, "10 DONE");
check("literal field array is not static",
    statics(literal) === 0, `static buffers: ${statics(literal)}`);
// Sized field array, same sharing shape.
const sized = await program("sized-field", `include "lib/c64.cazz"
struct Box ['arr array Byte]
'make :[ new Box ['arr array 3 Byte] ]
'e make
'f make
change [e -> arr] 0 99 !<
prin [[f -> arr] at 0] prin " DONE"
`, "0 DONE");
check("sized field array is not static",
    statics(sized) === 0, `static buffers: ${statics(sized)}`);
// A plain static variable keeps its buffer.
const plain = await program("plain-static", `include "lib/c64.cazz"
'vals array [10 !< 20 !< 30 !<]
change vals 0 99 !<
prin [vals at 0] prin " DONE"
`, "99 DONE");
check("plain variable stays static",
    statics(plain) === 1, `static buffers: ${statics(plain)}`);
console.log(failures === 0
    ? "STATIC FIELD ARRAY ZP PROBE ALL OK"
    : `${failures} FAILURES`);
if (failures) Deno.exit(1);
