// Unproven Byte at read must not cycle between
// zpByteMaxOf and zpIntervalOf: the byte maximum
// of an at read bounds through its proven element
// interval, and the interval of a Byte at read
// bounds back through the byte maximum, so an
// unproven element (here a change through a struct
// field array poisoning every array join, with
// byte at reads inside the included library)
// recursed until the stack gave out instead of
// reading the full byte range. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/byte_at_unproven_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-byteatunproven-" });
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
await program("change-field-array", `include "lib/c64.cazz"
struct Box ['arr array 2Long]
'vals array [1000000000 !2l 2000000000 !2l]
'e new Box ['arr vals]
change [e -> arr] 0 1200000000 !2l
prin [e -> arr at 0] prin " DONE"
`, "1200000000 DONE");
await program("byte-field-at-unproven-index", `include "lib/c64.cazz"
struct Box ['arr array Byte]
'e new Box ['arr [array [10 !< 20 !<]]]
'other array [1000000000 !2l]
change [e -> arr] 0 30 !<
prin [e -> arr at 0] prin " DONE"
`, "30 DONE");
console.log(failures === 0 ? "BYTE AT UNPROVEN INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
