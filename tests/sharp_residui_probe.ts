// Sharp residui probe (fetta 4): print wrap/newline
// order, dead runtime sweep, Byte shifts, literal
// casts, threaded literal prin, naked library words.
// Each case runs in the emulator when present and
// the LCD line must equal the declared text in both
// modes; byte counts are printed, not pinned, so a
// later lever can move them without editing here --
// the checks that pin shape are the asm absences.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_residui_probe.ts
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp",
    "sharp-real", "sharp-font3x5", "trig", "input"]) {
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

function decodeLcdRom(px: Uint8Array): string {
    let out = "";
    for (let cell = 0; cell < 26; cell++) {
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
    return out.trimEnd();
}

function runBinary(binary: Uint8Array): string {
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
        throw new Error(`did not return cleanly: halted=${m.cpu.halted} ` +
            `illegal=${m.cpu.illegalOpcode}`);
    }
    return decodeLcdRom(m.lcdPixels());
}

const S = `include "lib/sharp.cazz"\n`;
const cases: [string, string, string][] = [
    // Wrap and newline at a full line: the clear order
    // must leave exactly the post-wrap text.
    ["prin wrap", S + `prin "ABCDEFGHIJKLMNOPQRSTUVWXYZ" prin "X"`, "X"],
    ["prin newline full", S +
        `prin "ABCDEFGHIJKLMNOPQRSTUVWXYZ" emit 10 !< prin "Y"`, "Y"],
    ["prin long", S + `prin "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"`,
        "0123456789"],
    ["emit wrap", S +
        `loop i 27 [emit 65 !<]`, "A"],
    ["prin num wrap", S +
        `prin "ABCDEFGHIJKLMNOPQRSTUV" prin 12345`, "5"],
    ["prin signed", S + `prin -32768 !sn prin " " prin 42 !sn`,
        "-32768 42"],
    ["prin bool", S + `prin true prin " " prin false`, "TRUE FALSE"],
    ["prin var", S + `'x 42 prin x`, "42"],
    ["shift byte", S +
        `'x 200 !< prin x shr 6 prin " " prin x shl 1 prin " " prin x shr 4`,
        "3 144 12"],
    ["shift sbyte", S +
        `'x -64 !sb prin x shr 2 prin " " prin x shl 1`, "-16 -128"],
    ["shift num", S +
        `'x 40000 prin x shr 3 prin " " prin x shl 2`, "5000 28928"],
    ["cast literal", S + `prin 300 !< prin " " prin -5 !sb`, "44 -5"],
    ["prin literals", S + `prin "A " prin "B " prin "C"`, "A B C"],
    ["sin byte", S + `include "lib/trig.cazz"\nprin sin 32 !<`, "90"],
    ["angle beep", S + `angle_degree beep prin "OK"`, "OK"],
    ["annunciator", S +
        `annunciator 1 !< true annunciator2 2 !< false prin "OK"`, "OK"],
    ["array number", S +
        `'a array 10 Number change a 0 42 prin a at 0`, "42"],
    ["array byte", S +
        `'a array 10 Byte change a 0 42 !< prin a at 0`, "42"],
    ["string length", S + `'s "HELLO" prin s #`, "5"],
    ["beep tone wait", S +
        `beep_tone 10 !< 100 wait_ticks 1 prin "OK"`, "OK"],
];

for (const [name, source, expected] of cases) {
    for (const compact of [false, true]) {
        const tag = `${name}${compact ? " compact" : ""}`;
        try {
            const built = await compileSharp(source, compact);
            if (!canRun) {
                console.log(`ok ${tag} builds (${built.binary!.length} bytes, run skipped)`);
                continue;
            }
            const text = runBinary(built.binary!);
            check(tag, text === expected,
                `(${built.binary!.length} bytes, display ${JSON.stringify(text)})`);
        } catch (e) {
            check(tag, false, String(e).slice(0, 200));
        }
    }
}

// Shape pins: no RT_CH staging in base print, the
// cursor cell is one byte, and a prin-variable
// compact program carries no dead POPTO body.
{
    const built = await compileSharp(S + `prin "HELLO"`, true);
    check("no RT_CH in prin string", !/\bRT_CH\b/.test(built.asm));
    check("cursor one byte", /RT_CURSOR: DS 1/.test(built.asm));
    const beep = await compileSharp(S + `beep`, true);
    check("beep hw-only entry, no LDS", !/^LDS /m.test(beep.asm),
        `(${beep.binary!.length} bytes)`);
    check("prin hw-only entry, no LDS", !/^LDS /m.test(built.asm));
    const own = await compileSharp(S +
        `include "lib/sharp-font3x5.cazz"\nprin-3x5 "HELLO"`, true);
    check("3x5 scratch one byte",
        /RT_COL: DS 1/.test(own.asm) && /RT_ROW: DS 1/.test(own.asm)
        && /RT_XPIX: DS 1/.test(own.asm),
        `(${own.binary!.length} bytes)`);
    const v = await compileSharp(S + `'x 42 prin x`, true);
    check("no dead POPTO in prin var compact",
        !/^RT_POPTO:/m.test(v.asm), `(${v.binary!.length} bytes)`);
}

if (failures > 0) {
    console.log(`${failures} failures`);
    Deno.exit(1);
}
console.log("all ok");
