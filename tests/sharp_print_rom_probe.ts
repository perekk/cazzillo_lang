// Sharp base print is ROM CHAR_OUT in both modes;
// the 3x5 font is the explicit opt-in library
// lib/sharp-font3x5.cazz, DCE'd when unused.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_print_rom_probe.ts
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp", "sharp-font3x5"]) {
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

function decodeRom(px: Uint8Array): string {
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
function runBinary(binary: Uint8Array) {
    const m = new Pc1500!();
    m.loadRom(rom!);
    m.reset();
    for (let i = 0; i < 200000 && !m.cpu.halted; i++) m.stepInstruction();
    binary.forEach((b, i) => m.write(0x4100 + i, b));
    m.write(0x6ff2, 0xfd); m.write(0x6ff3, 0xb1);
    m.cpu.s = 0x6fef;
    m.write(0x6ff0, 0x6f); m.write(0x6ff1, 0xf2);
    m.cpu.p = 0x4100; m.cpu.halted = false;
    const start = m.cpu.cycles;
    let steps = 0;
    while (steps < 5000000 && !m.cpu.halted && !m.cpu.illegalOpcode) {
        m.stepInstruction(); steps++;
    }
    if (!m.cpu.halted || m.cpu.illegalOpcode) {
        throw new Error(`did not return cleanly p=$${m.cpu.p.toString(16)}`);
    }
    return {
        text: decodeRom(m.lcdPixels()), cycles: m.cpu.cycles - start,
        annunciators: m.annunciators(), pixels: m.lcdPixels(),
    };
}
async function runCheck(name: string, source: string, expected: string) {
    for (const compact of [false, true]) {
        const built = await compileSharp(source, compact);
        const tag = compact ? " compact" : " speed";
        check(`${name}${tag} no 3x5 font`, !built.asm.includes("RT_FONT:"));
        if (!canRun) continue;
        const ran = runBinary(built.binary!);
        check(`${name}${tag} display`, ran.text === expected,
            `(display ${JSON.stringify(ran.text)}, ` +
            `expected ${JSON.stringify(expected)}, ${built.sharpBytes} B, ` +
            `${ran.cycles} cycles)`);
    }
}

// True lowercase, numbers, wrap clears at 26 cells,
// newline clears, codes >= $80 become space: identical
// in both modes, as the simulator prints.
await runCheck("hello", `include "lib/std.cazz"\nprin 1\n`, "1");
await runCheck("lowercase", `include "lib/std.cazz"\nprin "abc xyz"\n`,
    "abc xyz");
await runCheck("numbers",
    `include "lib/std.cazz"\nprin 12345 prin " " prin 65535\n`,
    "12345 65535");
await runCheck("wrap",
    `include "lib/std.cazz"\nprin "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"\n`,
    "0123456789");
await runCheck("newline and high code",
    `include "lib/std.cazz"\nprin "ab" emit 10 prin "cd" emit 200 prin "e"\n`,
    "cd e");
await runCheck("number-only wrap",
    `include "lib/std.cazz"\nloop i 6 [prin 12345]\n`, "2345");
await runCheck("signed ROM",
    `include "lib/std.cazz"\nprin -32768 !sn prin " " prin -7 !sn\n`,
    "-32768 -7");
// Compact literal print trades: a dirty literal keeps
// the newline/high-code checks in the byte core, a
// variable string keeps the generic 16-bit core, and
// prin "A" pays neither the threaded helper, the
// generic core boilerplate, nor the entry stack
// relocation (no data-stack traffic at all).
await runCheck("dirty literal high code",
    `include "lib/std.cazz"\nprin "café x"\n`, "caf  x");
await runCheck("bool literal",
    `include "lib/std.cazz"\nprin true prin " " prin false\n`,
    "TRUE FALSE");
await runCheck("variable string",
    `include "lib/std.cazz"\n's "hello world" prin s\n`,
    "hello world");
// Mixed literal and variable: the direct literal
// entry must not clobber the variable length that
// PRINT_STR falls through with.
await runCheck("mixed literal variable",
    `include "lib/std.cazz"\n's "world" prin "hello " prin s\n`,
    "hello world");
{
    const prinA = await compileSharp(
        `include "lib/std.cazz"\nprin "A"\n`, true);
    check("prinA compact direct byte core",
        prinA.asm.includes("SJP RT_PRINT_CORE_B")
        && !prinA.asm.includes("RT_PRINT_STRI")
        && !/\bRT_LEN\b/.test(prinA.asm)
        && !prinA.asm.includes("LDS #"),
        `(${prinA.sharpBytes} B)`);
    const varStr = await compileSharp(
        `include "lib/std.cazz"\n's "hello world" prin s\n`, true);
    check("variable string generic core",
        varStr.asm.includes("RT_PRINT_STR:")
        && /\bRT_LEN\b/.test(varStr.asm),
        `(${varStr.sharpBytes} B)`);
}
// Including the 3x5 library unused is DCE'd to the
// exact base-print image.
for (const compact of [false, true]) {
    const base = await compileSharp(
        `include "lib/std.cazz"\nprin 1\n`, compact);
    const unused = await compileSharp(
        `include "lib/sharp-font3x5.cazz"\nprin 1\n`, compact);
    check(`3x5 unused DCE${compact ? " compact" : " speed"}`,
        unused.sharpBytes === base.sharpBytes &&
        !unused.asm.includes("RT_FONT:"),
        `(${unused.sharpBytes} B vs base ${base.sharpBytes} B)`);
}
// Opt-in 3x5 draws, shares the cursor with ROM print.
for (const compact of [false, true]) {
    const built = await compileSharp(
        `include "lib/sharp-font3x5.cazz"\n` +
        `prin "ab" prin-3x5 "cd" prin "ef"\n`, compact);
    const tag = compact ? " compact" : " speed";
    check(`3x5 opt-in font emitted${tag}`,
        built.asm.includes("RT_FONT:"));
    if (canRun) {
        const ran = runBinary(built.binary!);
        check(`mix ROM 3x5 ROM cursor${tag}`,
            ran.text.startsWith("ab") && ran.text.slice(4, 6) === "ef",
            `(display ${JSON.stringify(ran.text)})`);
    }
}
// Annunciators survive ROM clear and print.
for (const compact of [false, true]) {
    const built = await compileSharp(
        `include "lib/sharp.cazz"\n` +
        `annunciator ANN_I !< true\nprin "hi"\n`, compact);
    if (canRun) {
        const ran = runBinary(built.binary!);
        check(`annunciator preserved${compact ? " compact" : " speed"}`,
            ran.annunciators.I === true && ran.text === "hi");
    }
}
console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
Deno.exit(failures === 0 ? 0 : 1);
