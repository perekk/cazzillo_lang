// Sharp counted-loop counter in X and hot-local
// in-place operations: the counted shape (loop macro
// and hand-written while) keeps its counter in X with
// an inline test, self bit/shift assignments work in
// the slot, comparisons and bit tests against a
// literal are inline. Every result must match the
// simulator in both modes, zero iterations, a user
// call touching the counter, and the nested-loop
// fallback included.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_counted_register_probe.ts
import { compileCazzillo } from "../cazz.ts";
import { SHARP_FONT_3X5 } from "../src/lh5801.ts";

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
        if (compact) {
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
        } else {
            const rows: string[] = [];
            for (let y = 1; y <= 5; y++) {
                let row = "";
                for (let x = 0; x < 3; x++) {
                    row += px[y * 156 + cell * 6 + 1 + x] ? "#" : ".";
                }
                rows.push(row);
            }
            const match = Object.entries(SHARP_FONT_3X5)
                .find(([, glyph]) => glyph.join("/") === rows.join("/"));
            out += match ? match[0] : "?";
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


await runCheck("counted loop macro", `include "lib/std.cazz"
'sum 0
loop i 100 [sum: sum + i]
prin sum
`);
await runCheck("counted while and exit value", `include "lib/std.cazz"
'i 0
'sum 0
while i < 76 [sum: sum + i i: i + 1]
prin sum prin " " prin i
`);
await runCheck("counted zero iterations", `include "lib/std.cazz"
'i 90
while i < 76 [i: i + 1]
'j 5
loop k 0 [j: k]
prin i prin " " prin j
`);
await runCheck("counted byte counter", `include "lib/std.cazz"
'sum 0
loop i 200 !< [sum: sum + i]
prin sum
`);
await runCheck("user call touches counter", `include "lib/std.cazz"
'i 0
'seen 0
'bump :[ seen: i i: i + 10 ]
while i < 50 [bump i: i + 1]
prin seen prin " " prin i
`);
await runCheck("nested loops fallback", `include "lib/std.cazz"
'sum 0
loop i 20 [loop j 30 [sum: sum + 1]]
'i 0
while i < 10 [
  'j 0
  while j < 10 [sum: sum + 1 j: j + 1]
  i: i + 1
]
prin sum
`);
await runCheck("limit moves in body", `include "lib/std.cazz"
'i 0
'n 10
while i < n [if i = 5 [n: 7] i: i + 1]
prin i
`);
await runCheck("in-place self ops", `include "lib/std.cazz"
'crc 4660
loop bit 16 [
  either [crc band 32768] = 0 [crc: crc shl 1]
    [crc: [crc shl 1] bxor 4129]
]
'b 200 !<
b: b shr 2
b: b band 15
b: b bor 64
b: b bxor 255
prin crc prin " " prin b
`);
await runCheck("inline comparisons", `include "lib/std.cazz"
'x 1000
'acc 0
if x < 1000 [acc: acc + 1]
if x <= 1000 [acc: acc + 2]
if x > 999 [acc: acc + 4]
if x >= 1000 [acc: acc + 8]
if x = 1000 [acc: acc + 16]
if x > 1000 [acc: acc + 32]
if x >= 1001 [acc: acc + 64]
if x <= 999 [acc: acc + 128]
prin acc
`);

await runCheck("byte counter limit 255", `include "lib/std.cazz"
'sum 0
loop i 255 !< [sum: sum + 1]
prin sum
`);
await runCheck("number counter past byte limit", `include "lib/std.cazz"
'i 300
'sum 0
while i < 76 [sum: sum + 1 i: i + 1]
'j 70
while j < 76 [sum: sum + 1 j: j + 1]
prin sum prin " " prin j
`);
await runCheck("byte counter variable limit", `include "lib/std.cazz"
'i 0 !<
'n 200 !<
'sum 0
while i < n [sum: sum + 1 i: i + 1]
prin sum prin " " prin i
`);

// Asm-level: a counted loop alone emits INC X and no
// RT_LT16; the in-place crc form emits no shift/xor
// runtime for its self operations.
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const counted = await compileSharp(`include "lib/std.cazz"
'sum 0
loop i 100 [sum: sum + i]
prin sum
`, compact);
    const asm = counted.asm;
    check(`counted loop INC X${tag}`, asm.includes("INC X"));
    check(`counted loop no RT_LT16${tag}`, !asm.includes("RT_LT16:"));
    // Byte-limit test: no high-byte compare, no jump
    // over the body; fallthrough with BC to end.
    const byteLimit = await compileSharp(`include "lib/std.cazz"
'i 0
'sum 0
while i < 76 [sum: sum + i i: i + 1]
prin sum
`, compact);
    check(`byte-limit test economical${tag}`,
        byteLimit.asm.includes("LDA XH\nBNZ counted_end")
        && byteLimit.asm.includes("CPA #$4C\nBC counted_end")
        && !byteLimit.asm.includes("CPA #$00"));
    const byteCounter = await compileSharp(`include "lib/std.cazz"
'sum 0
loop i 200 !< [sum: sum + i]
prin sum
`, compact);
    check(`byte-counter test low byte only${tag}`,
        /LDA XL\nCPA slot_\d+\+1\nBC counted_end/.test(byteCounter.asm)
        && !byteCounter.asm.includes("LDA XH\nCPA"));
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
