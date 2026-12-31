// A 2Long scalar declared once at top level with a
// literal is exact at every read, at both widths: past
// 2^32 it is a compile-time constant for wide consumers
// (immediate bytes instead of a slot load, constant
// compare operand), and declared small (7 !2l) it feeds
// narrow consumers through the cast, where the narrow
// literal reader cannot see. A second write anywhere
// removes the exactness and the slot load returns.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_2long_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exact2long-" });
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
const body = (extra: string) => `include "lib/c64.cazz"
'k 5000000000 !2l
${extra}
'x [peek 49152] !2l + 12345 !2l
prin x % k prin " DONE"
`;
const exact = await program("exact", body(""), "12345 DONE");
check("wide exact constant loads as immediate",
    (exact.match(/2Long constant into/g) ?? []).length === 2,
    "k not constant-folded at its use");
const rewritten = await program("rewritten",
    body("'flag [peek 49152] = 0 !<\nif flag [ k: 6000000000 !2l ]"),
    "12345 DONE");
// The two declaration literals and 12345 load as
// constants; the use of k reads its slot, so the
// program is longer than the exact form despite the
// same constant-load count shape.
check("second write removes wide exactness",
    (rewritten.match(/2Long constant into/g) ?? []).length === 3
        && rewritten.length > exact.length,
    "rewritten k still constant-folded");
// Declared small, the exact 2Long feeds narrow consumers
// through the cast: the shift count is the constant 7,
// emitted as fixed shifts, not a variable-count loop.
const narrow = await program("narrow", `include "lib/c64.cazz"
'k 7 !2l
'x [peek 49152] + 100
prin x shr k !< prin " " prin x * k !< prin " DONE"
`, "0 700 DONE");
check("small exact 2long feeds narrow consumers",
    (narrow.match(/LSR/g) ?? []).length >= 7
        && narrow.includes("Horner shift/add/subtract chain"),
    "shift/multiplier not constant-folded");
console.log(failures === 0 ? "EXACT 2LONG ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
