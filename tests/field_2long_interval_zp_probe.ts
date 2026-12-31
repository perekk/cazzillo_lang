// 2Long/S2Long scalar and struct field intervals join the
// same whole-program fixpoint as the narrower scalars:
// a field proven below 1e10 and an S2Long field proven
// above -1e10 prune those 64-bit comparisons outright,
// and a scalar cast from Long carries its interval. The
// full 64-bit range is unbounded in double intervals, so
// a value past the safe-integer range (1.8e19) never
// prunes a test it fails. A computed poke poisons the
// field intervals back to full range. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/field_2long_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-field2longinterval-" });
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
async function program(name: string, extra: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['huge 2Long 'shuge S2Long]
'check :['e Ent 'acc 0 'q 5000000000 !2l 'top 18000000000000000000 !2l
  loop 'i' 10 '[
    e -> huge: [i % 10] !2l + 7000000000 !2l
    e -> shuge: [i % 10] !s2l - 7000000000 !s2l
    if e -> huge < 10000000000 !2l [ acc: acc + 1 ]
    if e -> shuge > -10000000000 !s2l [ acc: acc + 2 ]
    if q < 10000000000 !2l [ acc: acc + 4 ]
    if top < 10000000000000000 !2l [ acc: acc + 8 ]
    if e -> huge > 7000000005 !2l [ acc: acc + 16 ] ]
  ${extra}
  acc]
'ent new Ent ['huge 7 !2l 'shuge -7 !s2l]
prin check ent prin " DONE"
`);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    // Per iteration: huge<1e10, shuge>-1e10, q<1e10 hold
    // (1+2+4), top<1e16 never, huge>7000000005 for
    // i=6..9 (16*4): 70+64 = 134.
    check(`${name} sim result`, sim.stdout.includes("134 DONE"), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const wide = (asm: string) =>
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const clean = await program("clean", "");
// Only the unproven top test and the huge > 7000000005
// test keep their 64-bit compares.
check("2long intervals prune proven compares", wide(clean) === 2,
    `64-bit compares: ${wide(clean)}`);
const poisoned = await program("poisoned", "poke [acc + 49152] 0 !<");
check("computed poke poisons 2long field intervals", wide(poisoned) === 4,
    `64-bit compares: ${wide(poisoned)}`);
console.log(failures === 0 ? "FIELD 2LONG INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
