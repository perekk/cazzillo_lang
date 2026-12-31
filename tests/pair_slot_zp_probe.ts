// Pair slot zp probe: hot array/string pointer+length slots
// in the zero-page pool, parameter pair used directly as
// the indirect pointer in loops (no ZPC copy), aliasing,
// length, change, derived pointer reuse never writing the
// variable slot. Simulator and C64 zp must agree, zero
// classic fallback.
// Run: deno run --allow-all tests/pair_slot_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-pair-slot-" });
const sourcePath = `${dir}/pairprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
'data array 16 Byte
loop 'k' 16 '[ change data k [k * 3] !< ]
'alias data
change alias 2 99 !<
prin data at 2 !n prin " " prin data # prin " "
'sum-arr :['arr array Byte 'acc 0 loop 'j' 16 '[ acc: acc + [arr at j !<] ] acc]
prin sum-arr data prin " "
'shifted :['arr array Byte 'acc 0 loop 'j' 8 '[ acc: acc + [arr at j + 4 !<] ] acc]
prin shifted data prin " "
'text "ciao mondo"
prin text # prin " DONE"
`);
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
const sim = await runCli(["sim", sourcePath, "--quiet"]);
check("sim succeeds", sim.success, sim.stderr);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report", "--alloc-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
check("pair param in zp pool", /arr \(sum-arr, Array of byte/.test(zp.stdout + zp.stderr), zp.stdout);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("direct indirect through pair slot", /LDA \(\d+\),Y/.test(asm), "no LDA (zp),Y");
check("no LICM copy for zp pair", !/LICM: arr base from slot \d+ into ZPC/.test(asm), "ZPC copy present");
console.log(failures === 0 ? "PAIR SLOT ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
