// Essential BASIC input probe: the simple input
// function returning one line, on every target that
// has it. Input starts at the current text cursor,
// typed characters echo there, backspace erases the
// last one, and only ENTER (next line) or ESC
// (cancel: "", echoed text erased, cursor back at
// the start, no newline) leave it. Sharp keys come
// from the ROM keyboard wait, injected in the
// emulator, ON/BREAK included; x86 reads a pipe;
// the simulator run drives input with a scripted
// input-key, the declared injection point; C64 is
// compiled and its asm checked. DCE: including
// lib/input.cazz unused costs zero bytes.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/input_probe.ts
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const libFiles: Record<string, string> = {};
for (const entry of Deno.readDirSync(root + "lib")) {
    if (entry.name.endsWith(".cazz")) {
        libFiles[`/lib/${entry.name}`] = Deno.readTextFileSync(
            root + "lib/" + entry.name);
    }
}
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};
const decoder = new TextDecoder();

// Simulator, scripted keys: AB, backspace, C, ENTER
// is "AC"; XYZ, CL, Q, ENTER is "Q"; ENTER alone
// is ""; AB, ESC cancels to ""; CD, ENTER is "CD";
// ESC alone is ""; 300 printable keys keep the
// first 255.
{
    const codes = [65, 66, 8, 67, 13, 88, 89, 90, 24, 81, 13, 13,
        65, 66, 27, 67, 68, 13, 27,
        ...Array(300).fill(65), 13];
    const source = `
'keys rom-array Byte [${codes.join(" ")}]
'pos 0
'input-key :[
  'k keys at pos
  inc pos
  k
]
'input-echo? :[false]
'input-eof? :[false]
'input-erase :[]
'input-newline :[]
include "lib/input.cazz"
print input
print input
print [input] #
print [input] #
print input
print [input] #
print [input] #
`;
    const dir = Deno.makeTempDirSync();
    Deno.writeTextFileSync(dir + "/main.cazz", source);
    const child = new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", root + "cazz.ts", "sim",
            dir + "/main.cazz", "--quiet"],
        cwd: root, stdout: "piped", stderr: "piped",
    });
    const out = await child.output();
    const text = decoder.decode(out.stdout).trim();
    check("sim scripted input", out.success &&
        text === "AC\nQ\n0\n0\nCD\n0\n255", JSON.stringify(text));
}

// Simulator, echo cleanup: ABC then ESC echoes ABC,
// erases three cells, emits no newline, returns "";
// D then ENTER echoes D and moves to the next line
// once. Erase and newline are counted by the
// scripted backend.
{
    const codes = [65, 66, 67, 27, 68, 13];
    const source = `
'keys rom-array Byte [${codes.join(" ")}]
'pos 0
'erased 0
'newlines 0
'input-key :[
  'k keys at pos
  inc pos
  k
]
'input-echo? :[true]
'input-eof? :[false]
'input-erase :[inc erased]
'input-newline :[inc newlines]
include "lib/input.cazz"
print [input] #
print input
print erased
print newlines
`;
    const dir = Deno.makeTempDirSync();
    Deno.writeTextFileSync(dir + "/main.cazz", source);
    const child = new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", root + "cazz.ts", "sim",
            dir + "/main.cazz", "--quiet"],
        cwd: root, stdout: "piped", stderr: "piped",
    });
    const out = await child.output();
    const text = decoder.decode(out.stdout).trim();
    check("sim esc echo cleanup", out.success &&
        text === "ABC0\nDD\n3\n1", JSON.stringify(text));
}

// x86: lines from a pipe, empty line, CRLF, an ESC
// cancelling a line to "" (the LF after it is
// swallowed, no phantom empty line), a line after
// the cancel, last line without newline at EOF,
// then EOF empty.
{
    const source = `
include "lib/std.cazz"
include "lib/linux.cazz"
include "lib/os.cazz"
include "lib/input.cazz"
'a input print a print input-eof?
'b input print [b] # print input-eof?
'c input print c print input-eof?
'd input print [d] # print input-eof?
'e input print e print input-eof?
'f input print f print input-eof?
'g input print [g] # print input-eof?
`;
    const { asm } = await compileCazzillo({
        files: { ...libFiles, "/main.cazz": source },
        entry: "/main.cazz", target: "linux", logLevel: "quiet",
    });
    const dir = Deno.makeTempDirSync();
    Deno.writeTextFileSync(dir + "/case.asm", asm);
    const as = await new Deno.Command("as",
        { args: ["-o", dir + "/case.o", dir + "/case.asm"] }).output();
    const ld = await new Deno.Command("ld",
        { args: ["-o", dir + "/case", dir + "/case.o"] }).output();
    if (!as.success || !ld.success) {
        check("x86 input builds", false);
    } else {
        const child = new Deno.Command(dir + "/case", {
            stdin: "piped", stdout: "piped", stderr: "piped",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(
            "prima\n\nseconda\r\nAB\x1b\nCD\nX"));
        await writer.close();
        const out = await child.output();
        const text = decoder.decode(out.stdout).trim();
        check("x86 input pipe", out.success && text ===
            "prima\nN\n0\nN\nseconda\nN\n0\nN\nCD\nN\nX\nY\n0\nY",
            JSON.stringify(text));
    }
}

// C64: compiles, asm carries the matrix scan and
// the cursor erase core (CURX/CURSOR state, never
// EMIT 20, which writes a glyph); unused include
// is zero bytes.
{
    const used = await compileCazzillo({
        files: { ...libFiles, "/main.cazz": `
include "lib/c64.cazz"
include "lib/input.cazz"
prin "NOME? "
'nome input
prin "CIAO " print nome
` },
        entry: "/main.cazz", target: "c64", logLevel: "quiet",
    });
    const errors = used.diagnostics.filter(d => !d.warning);
    check("c64 input compiles", errors.length === 0 &&
        (used.asm.includes("DC00") || used.asm.includes("dc00")) &&
        used.asm.includes("CURX") &&
        used.asm.includes("input_erase"),
        errors.map(d => d.message).join("; "));
    const plain = await compileCazzillo({
        files: { ...libFiles, "/main.cazz":
            `include "lib/c64.cazz"\nprin 1\n` },
        entry: "/main.cazz", target: "c64", logLevel: "quiet",
    });
    const unused = await compileCazzillo({
        files: { ...libFiles, "/main.cazz":
            `include "lib/c64.cazz"\ninclude "lib/input.cazz"\nprin 1\n` },
        entry: "/main.cazz", target: "c64", logLevel: "quiet",
    });
    check("c64 input unused DCE zero", plain.asm === unused.asm);
}

// Sharp: ROM keyboard wait in the emulator. Type
// AB, LEFT (backspace), C, ENTER: the line is AC,
// echoed, then printed after the prompt clears.
// Type AB, ON/BREAK: the ROM cancel key erases the
// echoed AB, the prompt stays, no line clear, and
// the value is "". Unused include is zero bytes in
// both modes.
{
    const compileSharp = async (source: string, compact: boolean) =>
        await compileCazzillo({
            files: { ...libFiles, "/main.cazz": source },
            entry: "/main.cazz", target: "sharp", sharpRam: 10000,
            sharpRom: "A03", compact, logLevel: "quiet",
        });
    for (const compact of [true, false]) {
        const plain = await compileSharp(
            `include "lib/sharp.cazz"\nprin 1\n`, compact);
        const unused = await compileSharp(
            `include "lib/sharp.cazz"\ninclude "lib/input.cazz"\nprin 1\n`,
            compact);
        check(`sharp input unused DCE zero${compact ? " compact" : ""}`,
            plain.sharpBytes === unused.sharpBytes,
            `${plain.sharpBytes} vs ${unused.sharpBytes}`);
    }
    const emulatorDir = Deno.env.get("PC1500_EMULATOR_DIR")
        ?? root + "../pc1500-emulator";
    let Pc1500: (new () => any) | null = null;
    let rom: Uint8Array | null = null;
    try {
        Pc1500 = (await import(emulatorDir + "/src/machine.ts")).Pc1500;
        rom = Deno.readFileSync(emulatorDir + "/rom/PC-1500-A03.BIN");
    } catch { /* declared below */ }
    if (Pc1500 === null || rom === null) {
        console.log("skip sharp emulator run: emulator or ROM not found");
    } else {
        const decode = (px: Uint8Array): string => {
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
        };
        const runs = [
            { keys: ["A", "B", "LEFT", "C", "ENTER"],
                want: "CIAO AC", name: "ROM keys" },
            { keys: ["A", "B", "ON"],
                want: "NOME? CIAO", name: "ROM ON/BREAK cancel" },
        ];
        for (const compact of [true, false]) {
          for (const run of runs) {
            const built = await compileSharp(`
include "lib/sharp.cazz"
include "lib/input.cazz"
prin "NOME? "
'nome input
prin "CIAO " prin nome
`, compact);
            const m = new Pc1500();
            m.loadRom(rom);
            m.reset();
            for (let i = 0; i < 200000 && !m.cpu.halted; i++) {
                m.stepInstruction();
            }
            built.binary!.forEach((b, i) => m.write(0x4100 + i, b));
            m.write(0x6ff2, 0xfd); m.write(0x6ff3, 0xb1);
            m.cpu.s = 0x6fef;
            m.write(0x6ff0, 0x6f); m.write(0x6ff1, 0xf2);
            m.cpu.p = 0x4100; m.cpu.halted = false;
            // One key at a time, solid hold and release
            // gap, first press after the program is
            // already waiting in the ROM routine.
            const keys = run.keys;
            let ki = 0, phase = 0, until = m.cpu.cycles + 600000;
            for (let steps = 0; steps < 30000000 &&
                m.cpu.p !== 0x6ff2 && !m.cpu.illegalOpcode; steps++) {
                const now = m.cpu.cycles;
                if (ki < keys.length && now >= until) {
                    if (phase === 0) {
                        m.press(keys[ki]); phase = 1;
                        until = now + 300000;
                    } else {
                        m.release(keys[ki]); ki++; phase = 0;
                        until = now + 250000;
                    }
                }
                m.stepInstruction();
            }
            const text = decode(m.lcdPixels());
            check(`sharp input ${run.name}${compact ? " compact" : ""}`,
                text === run.want && !m.cpu.illegalOpcode,
                `(display ${JSON.stringify(text)}, ${built.sharpBytes} bytes)`);
          }
        }
    }
}

console.log(failures === 0 ? "INPUT PROBE ALL OK"
    : `INPUT PROBE ${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
