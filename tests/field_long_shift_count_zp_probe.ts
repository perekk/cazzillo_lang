// Long shift by a struct field count: the count reads
// through (pointer),Y in the >= 32 check itself, no
// register materialisation, in both the slot-direct self
// form and the register form. Number, Byte, Long and
// SNumber field counts; a negative or >= 32 count yields
// the defined 0. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/field_long_shift_count_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldshift-" });
const sourcePath = `${dir}/fieldshiftprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['pos Number 'small Byte 'big Long 'delta SNumber]
'check :['e Ent 'acc 0 !l 'lg 0 !l
  loop 'i' 6 '[
    e -> pos: i + 1
    e -> small: [i + 1] !<
    e -> big: 1000 !l + [i * 100] !l
    e -> delta: [i - 2] !sn
    lg: 100000 !l
    lg: lg shr e -> pos
    acc: acc + [lg band 255]
    lg: e -> big shl e -> pos
    acc: acc + [lg band 255]
    lg: 50000 !l
    lg: lg shl e -> small
    acc: acc + [lg band 255]
    lg: 77777 !l
    lg: lg shr e -> delta
    acc: acc + [lg band 255]
    lg: 99999 !l
    lg: lg shl e -> big
    acc: acc + [lg band 255] ]
  acc]
'ent new Ent ['pos 1 'small 1 !< 'big 1000 !l 'delta -2]
prin check ent prin " DONE"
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
// Python oracle over i=0..5, pos=small=1+i, big=1000+100i,
// delta=i-2: low bytes of 100000>>pos, big<<pos,
// 50000<<small, 77777>>delta (0 while delta<0),
// 99999<<big (0, count >= 32) sum to 2380.
check("sim result", sim.stdout.includes("2380 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("register form reads field count direct",
    /by variable count from struct field/.test(asm));
check("no field count materialised into a register pair",
    !/struct field (pos|small|delta) at offset \d+ through zp slot \d+ into R/.test(asm));
console.log(failures === 0 ? "FIELD LONG SHIFT COUNT ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
