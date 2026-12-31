// Sharp constant-count shifts and self-add fusion:
// a literal shift count must not drag in the generic
// SATCOUNT + WSHL/WSHR machinery, `a: a + 1` must
// fuse to the in-memory ADM form (so RT_ADD16 leaves
// the image by DCE when it was the only use), and
// every result must match the simulator, signed and
// past-width counts included (shift at/past the
// width is 0, signed shr too, dynamic counts too).
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_const_shift_probe.ts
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

// Constant shifts across types and counts, folded
// into one checksum. Counts cover 0, nibble, byte
// boundaries, width-1, width, past width.
const exprs: string[] = [];
for (const [value, counts] of [
    ["200 !<", [0, 1, 4, 7, 8, 100]],
    ["-100 !sb", [0, 1, 4, 7, 8, 100]],
    ["4660", [0, 4, 8, 12, 15, 16, 100]],
    ["-12345 !sn", [0, 4, 8, 15, 16, 100]],
    ["70000 !l", [0, 8, 16, 24, 31, 32, 100]],
    ["-70000 !sl", [0, 8, 16, 31, 32, 100]],
    ["1234567890123 !2l", [0, 8, 32, 56, 63, 64, 100]],
    ["-1234567890123 !s2l", [0, 8, 32, 63, 64, 100]],
] as [string, number[]][]) {
    for (const count of counts) {
        exprs.push(`[[${value}] shl ${count}] !n`);
        exprs.push(`[[${value}] shr ${count}] !n`);
    }
}
await runCheck("constant shifts checksum", `include "lib/std.cazz"
'acc 0
${exprs.map((e) => `acc: acc + ${e}`).join("\n")}
prin acc
`);

// Wide bnot walks the stack bytes in place.
await runCheck("wide bnot", `include "lib/std.cazz"
'l 70000 !l
'w -5 !s2l
prin [bnot l] !n prin " " prin [bnot w] !n
`);

// Dynamic counts past the width, signed included.
await runCheck("dynamic shift past width", `include "lib/std.cazz"
'c 40
prin -70000 !sl shr c prin " " prin -12345 !sn shr c prin " "
prin 70000 !l shl c
`);

// Self-add fusion across types and constants,
// carry chains and wrap included.
await runCheck("self-add fusion", `include "lib/std.cazz"
'b 250 !<
b: b + 10
'sb 120 !sb
sb: sb + 10
'n 65530
n: n + 10
n: n - 20
'sn -5 !sn
sn: sn - 32760
'l 4294967290 !l
l: l + 10
'sl -5 !sl
sl: sl - 1000
'w 18446744073709551610 !2l
w: w + 10
'sw -5 !s2l
sw: sw + 12345
'i 0
while i < 76 [ i: i + 1 ]
prin b prin " " prin sb prin " " prin n prin " " prin i
`);

// Asm-level DCE: constant shift alone emits no
// generic shift machinery; a: a + 1 alone emits no
// RT_ADD16; no allocation emits no heap init/cell.
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const shiftOnly = await compileSharp(`include "lib/std.cazz"
'x 4660
prin [[x shl 4] bor [x shr 4]] !<
`, compact);
    check(`constant shift no generic machinery${tag}`,
        !/SATCOUNT|RT_WSHL|RT_WSHR|RT_SHL16|RT_SHR16/.test(shiftOnly.asm));
    // Speed-mode print allocates its conversion string,
    // so heap DCE is checked on a print-free program.
    const noAlloc = await compileSharp(`include "lib/std.cazz"
'x 4660
poke 16384 [[x shl 4] bor [x shr 4]] !<
`, compact);
    check(`no heap init/cell without allocation${tag}`,
        !/\bRT_HEAP\b/.test(noAlloc.asm));
    const selfAdd = await compileSharp(`include "lib/std.cazz"
'i 0
while i < 76 [ i: i + 1 ]
prin i
`, compact);
    // The counted-loop form increments in X; the
    // fused ADM slot form covers non-loop self-adds.
    // Either way RT_ADD16 must leave the image.
    check(`a: a + 1 fuses, RT_ADD16 DCE'd${tag}`,
        !/RT_ADD16/.test(selfAdd.asm)
            && (/ADM slot_\d+\+1,#\$01/.test(selfAdd.asm)
                || /INC X/.test(selfAdd.asm)));
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
