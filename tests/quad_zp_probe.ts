// Quad (2Long/S2Long) zp probe: comparisons branch and
// materialised (either/if/while, value either, print and
// a Bool parameter), casts down to narrow/Bool/String,
// shl/shr/bnot/not and inc/dec of a variable all stay
// on the zp register path -- zero classic fallback --
// with the simulator's semantics: signed promotion,
// literal non-adaptation in comparisons (b = -5 is
// false, the Number literal zero-extends), shift count
// at/past 64 or negative is 0, arithmetic shr for
// S2Long, inc/dec wrap modulo 2^64. The quad call
// boundary and quad composites are not covered here;
// they keep the classic fallback.
//
// Run: deno run --allow-all tests/quad_zp_probe.ts
// Exit code is non-zero when a case stops behaving.

const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-quad-zp-" });
const sourcePath = `${dir}/quadprobe.cazz`;
Deno.writeTextFileSync(sourcePath, String.raw`include "lib/c64.cazz"
'pb :['v Bool prin v prin " "]
'psn :['v SNumber prin v prin " "]
'psl :['v SLong prin v prin " "]
'u 18446744073709551615 !2l
's -9223372036854775808 !s2l
'a 5 !2l
'b -5 !s2l
'n 3
'neg -1 !sn
'big 64 !2l
; compare materialized: prin + pb, all ops, signed/unsigned/mixed
prin u > s prin " "
pb u > s pb s < 0 pb b = -5 pb b <= -5 pb b >= -4 pb a < 6 pb a > 6
pb -1 !s2l = u pb u < -1 !sl pb a > -1 !sb pb b < 200 !<
pb [a + 1] > [b + 10] pb [a * a] = 25 pb [b - 1] < b
'flag b < 0
prin flag prin " "
flag: a < 0
prin flag prin " "
prin [b < 0] and [a > 0] prin " "
prin [b > 0] or [a > 0] prin " "
prin [b < 0] ! prin " "
; branch: either/if/while + value either
either s < 0 [prin "E1 "] [prin "E0 "]
either u < s [prin "E1 "] [prin "E0 "]
if b < 0 [prin "I1 "]
if a < 0 [prin "I0 "]
'i 0
while a > i !2l [inc i]
prin i prin " "
prin either b < 0 [111] [222] prin " "
prin either u < 10 [111] [222] prin " "
; cast narrow/bool/str
prin u !< prin " "
prin u !n prin " "
psn u !sn
psl s !sl
prin s !l prin " "
prin b !sb prin " "
prin a !bool prin " "
prin 0 !2l !bool prin " "
prin u !str prin " "
prin s !str prin " "
prin [b !str] # prin " "
'str s !str
prin str # prin " "
'num u !n
prin num prin " "
'bl b !bool
prin bl prin " "
; shift/bnot/not
prin u shr 63 prin " "
prin u shl 1 prin " "
prin s shr 63 prin " "
prin b shr 2 prin " "
prin a shl n prin " "
prin a shr n prin " "
prin a shl 64 prin " "
prin b shr 64 prin " "
prin a shl neg prin " "
prin a shl big prin " "
prin a shl [n + 1] prin " "
prin bnot a prin " "
prin bnot b prin " "
prin [0 !2l] ! prin " "
prin a ! prin " "
prin b ! prin " "
'a2 a shl 4
prin a2 prin " "
; inc/dec variable wrap
dec u
prin u = 18446744073709551614 !2l prin " "
inc u
inc u
prin u prin " "
inc s
prin s = -9223372036854775807 !s2l prin " "
dec s
dec s
prin s prin " "
prin "DONE"
`);

async function runCli(args: string[]):
    Promise<{ success: boolean; stdout: string; stderr: string }> {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", root + "cazz.ts", ...args],
        cwd: root, stdout: "piped", stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return { success: out.success,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr) };
}

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (!condition) failures++;
    console.log(`${condition ? "ok  " : "FAIL"} ${name}${condition ? "" : " -- " + detail}`);
}

const sim = await runCli(["sim", sourcePath, "--quiet"]);
check("sim succeeds", sim.success, sim.stderr);
check("sim output", sim.stdout.trim() === "Y Y Y N Y N Y N Y N Y Y Y Y Y Y N Y Y N E1 E0 I1 5 111 222 255 65535 -1 0 0 -5 Y N 18446744073709551615 -9223372036854775808 2 20 65535 Y 1 18446744073709551614 -1 -2 40 0 0 0 0 0 80 18446744073709551610 4 1 18446744073709551612 6 80 Y 0 Y 9223372036854775807 DONE",
    JSON.stringify(sim.stdout.trim()));

const zp = await runCli(["c64", "compile", sourcePath,
    "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback",
    (zp.stdout + zp.stderr).includes(
        "zp fallback report: 0 emitted fallback occurrence(s), 0 site(s)"),
    zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(`${dir}/quadprobe.asm`);
check("asm has quad compare/shift forms",
    asm.includes("64-bit three-way compare")
        && asm.includes("64-bit subtraction compare")
        && asm.includes("bnot 2Long")
        && asm.includes("inc 2Long")
        && asm.includes("dec 2Long"));

if (failures > 0) {
    console.log(`${failures} quad zp case(s) failed`);
    Deno.exit(1);
}
console.log("quad zp probe: all cases ok");
