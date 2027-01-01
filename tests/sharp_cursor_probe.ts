// Sharp derived cursor: affine peek/poke and
// at/change by the counted-loop counter compile
// through a cursor cell advanced by ADM, with no
// address arithmetic or PEEK/POKE/AT/CHANGE runtime
// at the site; foreach inlines its cursor state
// machine in both modes. Results must match the
// simulator; the change bounds trap must fire at
// the same iteration as the plain form.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_cursor_probe.ts
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp"]) {
    files[`/lib/${name}.cazz`] = Deno.readTextFileSync(
        root + `lib/${name}.cazz`);
}

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

async function compileSharp(source: string, compact: boolean) {
    return await compileCazzillo({
        files: { ...files, "/main.cazz": source },
        entry: "/main.cazz", target: "sharp", sharpRam: 10000,
        sharpRom: "A03", compact, logLevel: "quiet",
    });
}

async function simOutput(source: string): Promise<string> {
    const tmp = Deno.makeTempFileSync({ suffix: ".cazz" });
    try {
        Deno.writeTextFileSync(tmp, source);
        const { code, stdout, stderr } = await new Deno.Command(
            Deno.execPath(),
            { args: ["run", "--allow-all", root + "cazz.ts", "sim", tmp,
                "--quiet"], cwd: root, stdout: "piped", stderr: "piped" },
        ).output();
        if (code !== 0) {
            throw new Error("simulator failed: " +
                new TextDecoder().decode(stderr).slice(0, 200));
        }
        return new TextDecoder().decode(stdout).trim();
    } finally {
        Deno.removeSync(tmp);
    }
}

// Emulator + ROM are the owner's, local only (as in
// check_sharp.ts); absent either, runs are skipped
// with a declared message and asm checks still run.
const emulatorDir = Deno.env.get("PC1500_EMULATOR_DIR")
    ?? root + "../pc1500-emulator";
let Pc1500: (new () => any) | null = null;
let rom: Uint8Array | null = null;
try {
    Pc1500 = (await import(emulatorDir + "/src/machine.ts")).Pc1500;
} catch { /* declared below */ }
for (const candidate of [Deno.env.get("PC1500_ROM"),
    emulatorDir + "/rom/PC-1500-A03.BIN"]) {
    if (candidate === undefined) continue;
    try { rom = Deno.readFileSync(candidate); break; } catch { /* next */ }
}
const canRun = Pc1500 !== null && rom !== null;
if (!canRun) console.log("skip emulator runs: emulator or ROM not found");

function decodeLcd(px: Uint8Array, compact: boolean): string {
    let out = "";
    for (let cell = 0; cell < 26; cell++) {
        {
            const cols: number[] = [];
            for (let x = 0; x < 5; x++) {
                let bits = 0;
                for (let y = 0; y < 7; y++) {
                    if (px[y * 156 + cell * 6 + x]) bits |= 1 << y;
                }
                cols.push(bits);
            }
            let match = "?";
            for (let ch = 0x20; ch < 0x80; ch++) {
                const base = 0xfca0 - 0xc000 + (ch - 0x20) * 5;
                if (cols.every((c, i) => rom![base + i] === c)) {
                    match = String.fromCharCode(ch);
                    break;
                }
            }
            out += match;
        }
    }
    return out.trimEnd();
}

function runBinary(binary: Uint8Array, compact: boolean): string {
    const m = new Pc1500!();
    m.loadRom(rom!);
    m.reset();
    for (let i = 0; i < 200000 && !m.cpu.halted; i++) m.stepInstruction();
    binary.forEach((b, i) => m.write(0x4100 + i, b));
    m.write(0x6ff2, 0xfd);
    m.write(0x6ff3, 0xb1);
    m.cpu.s = 0x6fef;
    m.write(0x6ff0, 0x6f);
    m.write(0x6ff1, 0xf2);
    m.cpu.p = 0x4100;
    m.cpu.halted = false;
    let steps = 0;
    while (steps < 5000000 && !m.cpu.halted && !m.cpu.illegalOpcode) {
        m.stepInstruction();
        steps++;
    }
    if (!m.cpu.halted || m.cpu.illegalOpcode) {
        throw new Error(`did not return cleanly p=$${m.cpu.p.toString(16)}`);
    }
    return decodeLcd(m.lcdPixels(), compact);
}

async function runCheck(name: string, source: string) {
    const sim = await simOutput(source);
    for (const compact of [false, true]) {
        const built = await compileSharp(source, compact);
        const tag = compact ? " compact" : " speed";
        if (!canRun) {
            console.log(`ok ${name}${tag} builds (run skipped)`);
            continue;
        }
        const text = runBinary(built.binary!, compact);
        check(`${name}${tag} display = simulator`, text === sim,
            `(display ${JSON.stringify(text)}, sim ${JSON.stringify(sim)})`);
    }
}


await runCheck("array change and at by counter", `include "lib/std.cazz"
'data array 50 Byte
loop i 50 [change data i [i * 3 + 1] !<]
'sum 0
loop i 50 [sum: sum + data at i]
prin sum
`);
await runCheck("array number elements by counter", `include "lib/std.cazz"
'data array 30 Number
loop i 30 [change data i i * 100]
'sum 0
loop i 30 [sum: sum + data at i]
prin sum
`);
await runCheck("array sbyte by counter", `include "lib/std.cazz"
'data array 20 SByte
loop i 20 [change data i [i - 10] !sb]
'sum 0 !sn
loop i 20 [sum: sum + [data at i] !sn]
prin sum
`);
await runCheck("counter starts nonzero", `include "lib/std.cazz"
'data array 50 Byte
loop i 50 [change data i i !<]
'i 40
'sum 0
while i < 50 [sum: sum + data at i i: i + 1]
prin sum prin " " prin i
`);
await runCheck("foreach both modes", `include "lib/std.cazz"
'data array 40 Byte
loop i 40 [change data i [i + 1] !<]
'sum 0
foreach data '_' 'v' [sum: sum + v]
'words array 10 Number
loop i 10 [change words i i * 7]
foreach words '_' 'w' [sum: sum + w]
prin sum
`);
await runCheck("foreach index binder", `include "lib/std.cazz"
'data array 10 Byte
loop i 10 [change data i [i * 2] !<]
'sum 0
foreach data 'idx' 'v' [sum: sum + v + idx]
prin sum
`);

// Scroll shape: affine peek/poke in both directions,
// display memory seeded and read back through peek.
// The simulator has no display memory, so this is an
// emulator-only check with a hand-computed result:
// seed 0x7000+i = i, shift right by one over 76
// bytes, then sum the region.
if (canRun) {
    for (const compact of [false, true]) {
        const built = await compileSharp(`include "lib/sharp.cazz"
'i 0
while i < 76 [
  poke 28749 - i peek 28748 - i
  i: i + 1
]
'sum 0
i: 0
while i < 77 [sum: sum + peek [28672 + i] i: i + 1]
prin sum
`, compact);
        const tag = compact ? " compact" : " speed";
        check(`scroll affine no RT_SUB16${tag}`,
            !built.asm.includes("RT_SUB16:"));
        check(`scroll affine cursor advance${tag}`,
            built.asm.includes("cursor_adv")
            || built.asm.includes("DEC YH"));
        // Resident Y + fused cursor copy: the scroll
        // loop body carries no stack traffic at all.
        const loopBody = built.asm.split("counted_body")[1] ?? "";
        check(`scroll resident Y fused copy${tag}`,
            !loopBody.split("counted_end")[0]
                .includes("SJP"));
    }
}

// Change bounds trap: index past the end must trap
// (HLT, never return) in both modes, after the
// in-range stores.
if (canRun) {
    for (const compact of [false, true]) {
        const built = await compileSharp(`include "lib/std.cazz"
'data array 10 Byte
loop i 20 [change data i 1 !<]
prin 999
`, compact);
        const m = new Pc1500!();
        m.loadRom(rom!);
        m.reset();
        for (let i = 0; i < 200000 && !m.cpu.halted; i++) {
            m.stepInstruction();
        }
        built.binary!.forEach((b: number, i: number) =>
            m.write(0x4100 + i, b));
        m.write(0x6ff2, 0xfd);
        m.write(0x6ff3, 0xb1);
        m.cpu.s = 0x6fef;
        m.write(0x6ff0, 0x6f);
        m.write(0x6ff1, 0xf2);
        m.cpu.p = 0x4100;
        m.cpu.halted = false;
        let steps = 0;
        while (steps < 5000000 && !m.cpu.halted
            && !m.cpu.illegalOpcode) {
            m.stepInstruction();
            steps++;
        }
        const tag = compact ? " compact" : " speed";
        check(`change bounds traps${tag}`,
            m.cpu.halted && m.cpu.p !== 0x6ff2,
            `(p=$${m.cpu.p.toString(16)})`);
    }
}

// Asm-level: fill loop alone emits no CHANGE_BYTE;
// foreach speed emits no FOREACH runtime.
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const fill = await compileSharp(`include "lib/std.cazz"
'data array 50 Byte
loop i 50 [change data i 1 !<]
prin data at 49
`, compact);
    check(`fill cursor no RT_CHANGE_BYTE${tag}`,
        !fill.asm.includes("RT_CHANGE_BYTE:"));
    const each = await compileSharp(`include "lib/std.cazz"
'data array 40 Byte
'sum 0
foreach data '_' 'v' [sum: sum + v]
prin sum
`, compact);
    check(`foreach inline no RT_FOREACH_INIT${tag}`,
        !each.asm.includes("RT_FOREACH_INIT:"));
    check(`foreach inline no RT_GE16${tag}`,
        !each.asm.includes("RT_GE16:"));
}

// Two resident cursors and the down-count form:
// two arrays written by the counter in one
// straight-line loop, counter value after the loop,
// and stack traffic after it (U restored). A body
// that never reads the counter counts trips in UL
// with LOP and keeps the cursors in X + Y; a body
// that reads it keeps the X counter and Y + U.
await runCheck("two arrays one loop resident YU", `include "lib/std.cazz"
'a array 40 Byte
'b array 40 Byte
'i 0
while i < 40 [change a i [i + 1] !< change b i [i + 2] !< i: i + 1]
'sum 0
loop i 40 [sum: sum + a at i + b at i]
prin sum prin " " prin i
`);
await runCheck("down-count zero trip keeps counter", `include "lib/std.cazz"
'a array 10 Byte
'b array 10 Byte
'i 80
while i < 76 [change a i 1 !< change b i 2 !< i: i + 1]
prin i prin " " prin a at 0
`);
await runCheck("down-count start at limit", `include "lib/std.cazz"
'a array 10 Byte
'b array 10 Byte
'i 76
while i < 76 [change a i 1 !< change b i 2 !< i: i + 1]
prin i prin " " prin a at 0
`);
await runCheck("down-count start past 255", `include "lib/std.cazz"
'a array 10 Byte
'b array 10 Byte
'i 300
while i < 76 [change a i 1 !< change b i 2 !< i: i + 1]
prin i prin " " prin a at 0
`);
await runCheck("down-count byte counter", `include "lib/std.cazz"
'a array 50 Byte
'b array 50 Byte
'i 40 !<
while i < 50 [change a i i change b i [i + 1] !< i: [i + 1] !<]
prin i prin " " prin a at 49 prin " " prin b at 40
`);
await runCheck("down-count start nonzero", `include "lib/std.cazz"
'a array 50 Byte
'b array 50 Byte
'i 40
while i < 50 [change a i i !< change b i [i + 1] !< i: i + 1]
prin i prin " " prin a at 49 prin " " prin b at 40
`);
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const two = await compileSharp(`include "lib/sharp.cazz"
'i 0
while i < 76 [
  poke 28749 - i peek 28748 - i
  poke 28925 - i peek 28924 - i
  i: i + 1
]
prin i
`, compact);
    check(`two-area scroll resident XY LOP${tag}`,
        two.asm.includes("PSH U")
        && two.asm.includes("LDA (X)+")
        && two.asm.includes("LOP counted_body")
        && two.asm.includes("POP U")
        && !two.asm.includes("DEC XL"));
    check(`two-area scroll down-count${tag}`,
        !two.asm.split("counted_body")[1]
            .split("counted_end")[0].includes("SJP"));
    // Post-inc/dec fold + direct register init:
    // no cursor cell load/store in the loop init.
    check(`two-area scroll post fold${tag}`,
        two.asm.includes("LDA (Y)+")
        && two.asm.includes("STA (Y)-"));
    check(`two-area scroll direct init${tag}`,
        !/STA xslot_\d/.test(two.asm)
        && two.asm.includes("LD XL,#$4D")
        && two.asm.includes("LD YL,#$FD")
        && two.asm.includes("LD UL,#$4B"));
    // Tail nibble swap is AEX, slot peek/poke direct.
    const tail = await compileSharp(`include "lib/sharp.cazz"
's peek 28748
poke 28672 [[s shl 4] bor [s shr 4]] !<
poke 28928 s
s: [[s shl 4] bor [s shr 4]] !<
prin s
`, compact);
    check(`tail nibble AEX${tag}`,
        (tail.asm.match(/AEX/g) ?? []).length >= 2
        && !tail.asm.includes("RT_OR16:"));
}

// Proven counter start: a literal assignment
// immediately before the loop initialises cursors
// and the down-count register from constants, a
// proven zero trip emits no loop at all, and a
// stackless resident scroll pays no entry stack
// relocation. Speed keeps page-apart areas in X+Y
// with the trip counter in UL (LOP); compact shares
// one cursor with a YH walk and still counts in UL.
await runCheck("known start nonzero", `include "lib/std.cazz"
'a array 50 Byte
'sum 0
'i 40
while i < 50 [change a i i !< i: i + 1]
loop j 50 [sum: sum + a at j]
prin sum prin " " prin i
`);
await runCheck("known start zero trip", `include "lib/std.cazz"
'a array 10 Byte
'i 76
while i < 76 [change a i 1 !< i: i + 1]
prin i prin " " prin a at 0
`);
await runCheck("direct slot op and identity band", `include "lib/std.cazz"
'crc 4660
'mix 0
'dst 0
mix: crc band 32768
crc: crc band 65535
dst: crc + 3
prin mix prin " " prin crc prin " " prin dst
`);
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const scroll = await compileSharp(`include "lib/sharp.cazz"
'edge1 peek 28748
'edge2 peek 29004
'i 0
while i < 76 [
  poke 28749 - i peek 28748 - i
  poke 29005 - i peek 29004 - i
  i: i + 1
]
poke 28672 [[edge1 shl 4] bor [edge1 shr 4]]
poke 28928 [[edge2 shl 4] bor [edge2 shr 4]]
`, compact);
    check(`stackless scroll entry${tag}`,
        !scroll.asm.includes("LDS #$40BE")
        && !scroll.asm.includes("LD UH,#$40")
        && !scroll.asm.includes("LD UL,#$FE")
        && !scroll.asm.includes("PSH U"));
    check(`page-apart cursor form${tag}`, compact
        ? scroll.asm.includes("INC YH")
            && scroll.asm.includes("LOP counted_body")
        : scroll.asm.includes("LDA (X)+")
            && scroll.asm.includes("LDA (Y)+")
            && scroll.asm.includes("LOP counted_body")
            && !scroll.asm.includes("INC YH"));
}

// LOP guard with an unproven start: the start
// comes from peek/arithmetic, so the guard computes
// trips - 1 into UL (DEA / STA UL) and zero trips
// skip with the counter slot untouched. Affine
// poke is the straight-line resident shape here;
// array change carries a bounds branch in the body.
await runCheck("lop unknown start", `include "lib/std.cazz"
poke 19999 40
'i [peek 19999] !n
while i < 50 [poke 20000 + i 7 i: i + 1]
prin i prin " " prin peek 20049
`);
await runCheck("lop unknown zero trip", `include "lib/std.cazz"
poke 19999 80
'i [peek 19999] !n
while i < 76 [poke 20000 + i 7 i: i + 1]
prin i prin " " prin peek 20000
`);
await runCheck("lop unknown start at limit", `include "lib/std.cazz"
poke 19999 76
'i [peek 19999] !n
while i < 76 [poke 20000 + i 7 i: i + 1]
prin i prin " " prin peek 20000
`);
await runCheck("lop unknown start past 255", `include "lib/std.cazz"
'base 300
'i base + 0
while i < 76 [poke 20000 + i 7 i: i + 1]
prin i prin " " prin peek 20000
`);
await runCheck("lop single trip", `include "lib/std.cazz"
'i 9
while i < 10 [poke 20000 + i 5 i: i + 1]
prin i prin " " prin peek 20009
`);
await runCheck("lop nested in counted loop", `include "lib/std.cazz"
'i 0
loop j 3 [
  i: 0
  while i < 10 [poke 20000 + i j !< i: i + 1]
]
prin peek 20009 prin " " prin i
`);
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const unknown = await compileSharp(`include "lib/std.cazz"
poke 19999 40
'i [peek 19999] !n
while i < 50 [poke 20000 + i 7 i: i + 1]
prin i
`, compact);
    check(`lop unknown guard DEA STA UL${tag}`,
        unknown.asm.includes("DEA")
        && unknown.asm.includes("STA UL")
        && unknown.asm.includes("LOP counted_body")
        && unknown.asm.includes("PSH U")
        && unknown.asm.includes("POP U"));
    // One cursor: Y cursor, UL counter, no X cursor.
    const one = await compileSharp(`include "lib/sharp.cazz"
'i 0
while i < 76 [poke 28749 - i peek 28748 - i i: i + 1]
prin i
`, compact);
    check(`lop one cursor Y${tag}`,
        one.asm.includes("LDA (Y)+")
        && one.asm.includes("LOP counted_body")
        && !one.asm.includes("DEC XL"));
    // Body reads the counter: no LOP, the X counter
    // and the old Y + U cursor allocation stay.
    const reads = await compileSharp(`include "lib/sharp.cazz"
'i 0
while i < 76 [
  poke 28749 - i [peek 28748 - i] + i !<
  poke 29005 - i peek 29004 - i
  i: i + 1
]
prin i
`, compact);
    check(`counter read keeps X counter${tag}`,
        !reads.asm.includes("LOP counted_body"));
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
