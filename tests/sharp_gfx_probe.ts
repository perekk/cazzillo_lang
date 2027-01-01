// Sharp graphic columns probe: gcursor/gprint/point
// through the ROM calls (GPRINT_OUT, MTRX_INC,
// XREG_2_MATRIX_COL_1), simulator agreement, bounds
// and DCE. Emulator runs are skipped with a declared
// message when the owner's emulator/ROM are absent,
// as in tests/check_sharp.ts.
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => Deno.readTextFileSync(root + path);
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp", "decimal", "sharp-real"]) {
    files[`/lib/${name}.cazz`] = read(`lib/${name}.cazz`);
}
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};
async function compileSharp(source: string, compact = false) {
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
                "--quiet", "--no-caxx"], cwd: root,
                stdout: "piped", stderr: "piped" },
        ).output();
        if (code !== 0) throw new Error(new TextDecoder().decode(stderr));
        return new TextDecoder().decode(stdout).trim();
    } finally { Deno.removeSync(tmp); }
}

interface Machine {
    loadRom(rom: Uint8Array): void; reset(): void;
    write(addr: number, value: number): void;
    stepInstruction(): number; lcdPixels(): Uint8Array;
    cpu: { p: number; s: number; halted: boolean;
        illegalOpcode: string | null; cycles: number };
}
const emulatorDir = Deno.env.get("PC1500_EMULATOR_DIR")
    ?? root + "../pc1500-emulator";
let Pc1500: (new () => Machine) | null = null;
let rom: Uint8Array | null = null;
try {
    Pc1500 = (await import(emulatorDir + "/src/machine.ts")).Pc1500;
} catch { /* declared below */ }
for (const c of [Deno.env.get("PC1500_ROM"),
    emulatorDir + "/rom/PC-1500-A03.BIN",
    root + "../user/files/PC-1500-A03.BIN"]) {
    if (!c) continue;
    try { rom = Deno.readFileSync(c); break; } catch { /* next */ }
}
const canRun = Pc1500 !== null && rom !== null;
if (!canRun) console.log("skip emulator runs: emulator or ROM absent");

function runBinary(binary: Uint8Array) {
    const m = new Pc1500!();
    m.loadRom(rom!); m.reset();
    for (let i = 0; i < 200000 && !m.cpu.halted; i++) m.stepInstruction();
    binary.forEach((b, i) => m.write(0x4100 + i, b));
    m.write(0x6ff2, 0xfd); m.write(0x6ff3, 0xb1);
    m.cpu.s = 0x6fef; m.write(0x6ff0, 0x6f); m.write(0x6ff1, 0xf2);
    m.cpu.p = 0x4100; m.cpu.halted = false;
    const start = m.cpu.cycles;
    let steps = 0;
    while (steps < 5000000 && !m.cpu.halted && !m.cpu.illegalOpcode) {
        m.stepInstruction(); steps++;
    }
    if (!m.cpu.halted || m.cpu.illegalOpcode) {
        throw new Error(`no clean return p=$${m.cpu.p.toString(16)} ` +
            `illegal=${m.cpu.illegalOpcode}`);
    }
    // Column patterns straight off the LCD pixels:
    // bit 0 top dot .. bit 6 bottom dot.
    const px = m.lcdPixels();
    const cols: number[] = [];
    for (let x = 0; x < 156; x++) {
        let bits = 0;
        for (let y = 0; y < 7; y++) if (px[y * 156 + x]) bits |= 1 << y;
        cols.push(bits);
    }
    return { cols, cycles: m.cpu.cycles - start };
}

// Quarters, sequential advance, MSB lost, overwrite
// keeps the paired column (x and x+78 share bytes),
// clamp at 155, gprint past the end is a no-op.
const source = `include "lib/sharp.cazz"
cls
gcursor 0
gprint 127
gprint 65
gcursor 38
gprint 255
gcursor 39
gprint 21
gcursor 77
gprint 42
gcursor 78
gprint 85
gcursor 116
gprint 106
gcursor 117
gprint 127
gcursor 200
gprint 99
gprint 1
`;
const readback = `include "lib/sharp.cazz"
cls
gcursor 0
gprint 127
gprint 65
gcursor 38
gprint 255
gcursor 39
gprint 21
gcursor 77
gprint 42
gcursor 78
gprint 85
gcursor 116
gprint 106
gcursor 117
gprint 127
gcursor 200
gprint 99
gprint 1
prin point 0 prin " " prin point 1 prin " " prin point 38
prin " " prin point 39 prin " " prin point 77 prin " "
prin point 78 prin " " prin point 116 prin " "
prin point 117 prin " " prin point 155 prin " " prin point 200
`;
const expectedCols: Record<number, number> = {
    0: 127, 1: 65, 38: 127, 39: 21, 77: 42,
    78: 85, 116: 106, 117: 127, 155: 99,
};
const sim = await simOutput(readback);
check("sim point readback",
    sim === "127 65 127 21 42 85 106 127 99 99", sim);
for (const compact of [false, true]) {
    const tag = compact ? " compact" : "";
    const built = await compileSharp(source, compact);
    check(`gfx builds${tag}`, (built.sharpBytes ?? 0) > 0,
        `${built.sharpBytes} bytes`);
    // The ROM calls are in the emitted assembly, no
    // nibble reimplementation on the target.
    const asm = built.asm ?? "";
    const pointAsm = (await compileSharp(
        `include "lib/sharp.cazz"\nprin point 10\n`, compact)).asm ?? "";
    check(`gfx ROM calls${tag}`,
        asm.includes("SJP $EDEF") && asm.includes("SJP $EDB1") &&
        pointAsm.includes("SJP $EE22"), "");
    if (canRun) {
        const ran = runBinary(built.binary!);
        const bad = Object.entries(expectedCols)
            .filter(([x, v]) => ran.cols[Number(x)] !== v);
        const stray = ran.cols.filter((v, x) =>
            v !== 0 && !(x in expectedCols));
        check(`gfx display columns${tag}`,
            bad.length === 0 && stray.length === 0,
            `bad=${JSON.stringify(bad)} stray=${stray.length} ` +
            `cycles=${ran.cycles}`);
    }
}

// DCE: including the library unused costs zero bytes;
// each word alone pays only its own staging + calls.
for (const compact of [false, true]) {
    const tag = compact ? " compact" : "";
    const base = await compileSharp(
        `include "lib/std.cazz"\nprin 1\n`, compact);
    const unused = await compileSharp(
        `include "lib/sharp.cazz"\nprin 1\n`, compact);
    check(`gfx DCE unused${tag}`,
        unused.sharpBytes === base.sharpBytes,
        `base ${base.sharpBytes} unused ${unused.sharpBytes}`);
    for (const [name, src] of [
        ["gcursor", `include "lib/sharp.cazz"\ngcursor 10\nprin 1\n`],
        ["gprint", `include "lib/sharp.cazz"\ngprint 85\nprin 1\n`],
        ["point", `include "lib/sharp.cazz"\nprin point 10\n`],
    ] as const) {
        const one = await compileSharp(src, compact);
        console.log(`info ${name}${tag} ${one.sharpBytes} bytes ` +
            `(base ${base.sharpBytes})`);
    }
}
console.log(failures === 0
    ? "sharp_gfx_probe: ALL OK"
    : `sharp_gfx_probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
