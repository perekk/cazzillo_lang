// orbit-x/orbit-y: full-turn unsigned scale-128 table,
// declared approximate orbit words; orbit-x is
// cos (quarter-turn shift inside), orbit-y sin.
// Exhaustive
// table/error check against Math.sin, simulator
// values, C64 asm DCE when unused and table present
// when used; sin/cos scale-127 values unchanged.
// Run: deno run --allow-all tests/trig_orbit_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-orbit-" });
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
    if (!ok) failures++;
}
const lib = Deno.readTextFileSync(`${root}lib/trig.cazz`);
const block = lib.match(/'trig-full128 rom-array Byte \[([\d\s]+)\]/);
check("full128 table present", !!block);
const table = block ? block[1].trim().split(/\s+/).map(Number) : [];
check("full128 table has 256 values", table.length === 256,
    `got ${table.length}`);
let tableBad = 0;
for (let a = 0; a < 256; a++) {
    const want = Math.max(0, Math.min(255,
        Math.round(Math.sin(a * 2 * Math.PI / 256) * 128) + 128));
    if (table[a] !== want) tableBad++;
}
check("full128 table exhaustive vs round(sin*128)+128 clamp",
    tableBad === 0, `${tableBad} values differ`);
for (const r of [74, 120]) {
    let max = 0, sum = 0;
    for (let a = 0; a < 256; a++) {
        const got = -r + ((r * table[a]) >> 7);
        const err = Math.abs(got - r * Math.sin(a * 2 * Math.PI / 256));
        max = Math.max(max, err); sum += err;
    }
    console.log(`orbit-y r=${r}: max err ${max.toFixed(3)} px, ` +
        `mean ${(sum / 256).toFixed(3)} px`);
    check(`orbit-y r=${r} max error about 1px`, max < 1.4,
        `max ${max}`);
}
async function runCli(args: string[]) {
    const p = new Deno.Command("deno", {
        args: ["run", "--allow-all", "cazz.ts", ...args],
        cwd: root, stdout: "piped", stderr: "piped",
    });
    const out = await p.output();
    return {
        success: out.success,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
    };
}
const usedPath = `${dir}/used.cazz`;
Deno.writeTextFileSync(usedPath, `include "lib/trig.cazz"
prin orbit-y 148 120 0 prin " "
prin orbit-y 148 120 64 prin " "
prin orbit-y 148 120 192 prin " "
prin orbit-x 148 120 0 prin " "
prin orbit-x 148 120 64 prin " "
prin orbit-y 88 74 64 prin \" \"
prin orbit-y 148 120 320 prin \" \"
prin [sin 64 !<] !n prin " "
prin [cos 0 !<] !n prin " DONE"
`);
const sim = await runCli(["sim", usedPath, "--quiet"]);
check("sim succeeds", sim.success, sim.stderr);
check("sim orbit + sin/cos127 values",
    sim.stdout.includes("148 267 28 267 148 161 267 127 127 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", usedPath, "--quiet",
    "--zp-fallback-report"]);
check("c64 compile succeeds", zp.success, zp.stderr);
check("c64 zero classic fallback",
    (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"),
    zp.stdout + zp.stderr);
const usedAsm = Deno.readTextFileSync(usedPath.replace(/\.cazz$/, ".asm"));
check("used orbit emits full128 table",
    usedAsm.includes("trig-full128") || usedAsm.includes("trig_full128"));
const unusedPath = `${dir}/unused.cazz`;
Deno.writeTextFileSync(unusedPath,
    `include "lib/trig.cazz"\nprint 42\n`);
const unused = await runCli(["c64", "compile", unusedPath, "--quiet"]);
check("unused compile succeeds", unused.success, unused.stderr);
const unusedAsm = Deno.readTextFileSync(
    unusedPath.replace(/\.cazz$/, ".asm"));
check("unused trig emits no full128 table (DCE)",
    !unusedAsm.includes("trig-full128") &&
    !unusedAsm.includes("trig_full128"));
console.log(failures === 0
    ? "TRIG ORBIT PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
