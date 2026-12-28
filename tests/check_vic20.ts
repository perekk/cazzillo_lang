// VIC-20 target checks: compile a program for every RAM
// expansion layout, assemble with dasm, run it in xvic
// headless with the matching -memory profile, and verify
// screen memory. Also: demo 184 on its 3k layout, unknown
// layout refusal, too-big-for-layout refusal, slot
// exhaustion refusal.
//
// xvic needs system ROMs the test cache does not carry
// (only C64 ROMs are cached; Debian VICE ships none), and
// no Commodore ROM is downloaded or committed here: the
// harness generates minimal open stub ROMs itself. That is
// enough because Cazzillo programs depend on neither BASIC
// nor KERNAL services: print is our own screen writer, the
// prelude sets the VIC-I registers, and the only KERNAL
// behaviour used is the jiffy clock ticking at $A0-$A2,
// which the stub IRQ (VIA2 timer 1) provides. The stub
// reset jumps through a mailbox at $02FE the monitor fills
// with the program entry; on a real machine or a full-ROM
// xvic the same .prg loads through its BASIC stub instead.
// The stub charset is a generated 5x7 font, enough to read
// screenshots; screen-memory bytes are what is asserted.
//
// Run with the test-environment cache:
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/check_vic20.ts
// Set CAZZ_VIC20_KEEP_TMP=1 to keep the temp dir (ROMs,
// .prg files, memory dumps, demo screenshot).
import { compileCazzillo } from "../cazz.ts";
import type { Vic20Ram } from "../src/ast.ts";
import { VIC20_LAYOUTS, VIC20_RAM_NAMES } from "../src/ast.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => Deno.readTextFileSync(root + path);
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "vic20"]) {
    files[`/lib/${name}.cazz`] = read(`lib/${name}.cazz`);
}

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

// --- generated stub ROMs -----------------------------------
// Kernal stub at $E000: reset sets the stack, PAL screen
// origin and VIA2 timer 1 (continuous, ~50 Hz), enables
// IRQ and jumps through the $02FE mailbox; IRQ acks the
// timer and increments the jiffy clock $A0-$A2 (high to
// low). Hand-assembled bytes, commented per instruction.
function kernalStub(): Uint8Array {
    const rom = new Uint8Array(8192);
    const code = [
        0x78,                   // SEI
        0xd8,                   // CLD
        0xa2, 0xff,             // LDX #$FF
        0x9a,                   // TXS
        0xa9, 12,               // LDA #12 (PAL h-origin)
        0x8d, 0x00, 0x90,       // STA $9000
        0xa9, 38,               // LDA #38 (PAL v-origin)
        0x8d, 0x01, 0x90,       // STA $9001
        0xa9, 0x40,             // LDA #$40 (T1 continuous)
        0x8d, 0x2b, 0x91,       // STA $912B (VIA2 ACR)
        0xa9, 0x21,             // LDA #<18465
        0x8d, 0x24, 0x91,       // STA $9124 (T1 low)
        0xa9, 0x48,             // LDA #>18465
        0x8d, 0x25, 0x91,       // STA $9125 (T1 high, starts)
        0xa9, 0xc0,             // LDA #$C0 (enable T1 IRQ)
        0x8d, 0x2e, 0x91,       // STA $912E (VIA2 IER)
        0x58,                   // CLI
        0x6c, 0xfe, 0x02,       // JMP ($02FE) mailbox entry
    ];
    const irq = [
        0x48,                   // PHA
        0x8a,                   // TXA
        0x48,                   // PHA
        0xad, 0x24, 0x91,       // LDA $9124 (ack T1)
        0xe6, 0xa2,             // INC $A2 (jiffy low)
        0xd0, 0x06,             // BNE done
        0xe6, 0xa1,             // INC $A1
        0xd0, 0x02,             // BNE done
        0xe6, 0xa0,             // INC $A0 (jiffy high)
        0x68,                   // done: PLA
        0xaa,                   // TAX
        0x68,                   // PLA
        0x40,                   // RTI
    ];
    rom.set(code, 0);
    rom.set(irq, 0x40);
    rom[0x60] = 0x40;           // NMI: RTI
    const vector = (at: number, addr: number) => {
        rom[at] = addr & 0xff;
        rom[at + 1] = addr >> 8;
    };
    vector(0x1ffa, 0xe060);     // NMI
    vector(0x1ffc, 0xe000);     // RESET
    vector(0x1ffe, 0xe040);     // IRQ
    return rom;
}

// Generated 5x7 font for the stub charset ROM: screen
// codes 1-26 are A-Z, 32 space, 33-63 punctuation/digits
// at their ASCII positions. Only glyphs the checks and
// demo print are drawn; the rest stay blank.
const FONT: Record<string, string[]> = {
    A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
    D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
    E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    G: ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
    H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
    J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
    K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
    R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
    X: ["10001", "01010", "00100", "00100", "00100", "01010", "10001"],
    Y: ["10001", "01010", "00100", "00100", "00100", "00100", "00100"],
    Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
    "3": ["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
    "-": ["00000", "00000", "00000", "01110", "00000", "00000", "00000"],
    "*": ["00000", "10101", "01110", "11111", "01110", "10101", "00000"],
    ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
    ",": ["00000", "00000", "00000", "00000", "01100", "00100", "01000"],
    ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
    "?": ["01110", "10001", "00001", "00110", "00100", "00000", "00100"],
    "+": ["00000", "00100", "00100", "01110", "00100", "00100", "00000"],
    "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
    "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
    ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
    "'": ["00100", "00100", "01000", "00000", "00000", "00000", "00000"],
};

function chargenStub(): Uint8Array {
    const rom = new Uint8Array(4096);
    const glyph = (code: number, rows: string[]) => {
        for (let half = 0; half < 2; half++) {
            for (let y = 0; y < 7; y++) {
                let bits = 0;
                for (let x = 0; x < 5; x++) {
                    if (rows[y][x] === "1") bits |= 0x40 >> x;
                }
                rom[half * 2048 + code * 8 + y] = bits;
            }
        }
    };
    for (const [ch, rows] of Object.entries(FONT)) {
        const code = ch >= "A" && ch <= "Z" ? ch.charCodeAt(0) - 64 : ch.charCodeAt(0);
        glyph(code, rows);
    }
    // Screen code 81: ROM solid block (not copied by demo 184).
    glyph(81, ["11111", "11111", "11111", "11111", "11111", "11111", "11111"]);
    return rom;
}

const tmp = Deno.makeTempDirSync({ prefix: "cazz-vic20-" });
const romDir = `${tmp}/roms`;
Deno.mkdirSync(`${romDir}/VIC20`, { recursive: true });
Deno.writeFileSync(`${romDir}/VIC20/kernal.901486-07.bin`, kernalStub());
Deno.writeFileSync(`${romDir}/VIC20/basic-901486-01.bin`, new Uint8Array(8192));
Deno.writeFileSync(`${romDir}/VIC20/chargen-901460-03.bin`, chargenStub());

const dasm = Deno.env.get("DASM") ?? "dasm";
const xvic = Deno.env.get("XVIC") ?? "xvic";
const xvfbRun = Deno.env.get("DISPLAY") ? null : "xvfb-run";

async function run(cmd: string, args: string[], stdin = ""): Promise<{ code: number; out: string }> {
    const child = new Deno.Command(cmd, {
        args, stdin: "piped", stdout: "piped", stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
    const { code, stdout, stderr } = await child.output();
    return { code, out: new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr) };
}

// Compile + assemble one source for one layout; returns
// the .prg path and END_PRG/entry addresses, or the error.
async function build(
    name: string, source: string, ram: Vic20Ram,
): Promise<{ prg: string; endPrg: number; entry: number } | { error: string }> {
    let asm: string;
    try {
        ({ asm } = await compileCazzillo({
            files: { ...files, "/main.cazz": source },
            entry: "/main.cazz", target: "vic20", vic20Ram: ram,
            logLevel: "quiet",
        }));
    } catch (e) {
        return { error: String(e) };
    }
    const asmPath = `${tmp}/${name}.asm`;
    const prgPath = `${tmp}/${name}.prg`;
    const symPath = `${tmp}/${name}.sym`;
    Deno.writeTextFileSync(asmPath, asm);
    const assembled = await run(dasm, [asmPath, `-o${prgPath}`, `-s${symPath}`]);
    if (assembled.code !== 0) return { error: assembled.out };
    const sym = Deno.readTextFileSync(symPath);
    const endPrg = parseInt(sym.match(/^END_PRG\s+([0-9a-fA-F]{4})\b/m)?.[1] ?? "0", 16);
    const prg = Deno.readFileSync(prgPath);
    const origin = prg[0] | (prg[1] << 8);
    // Entry follows the BASIC stub: link(2) line(2) SYS(1)
    // space(1) digits terminator(1) end(2).
    const entry = origin + 9 + String(origin + 13).length;
    return { prg: prgPath, endPrg, entry };
}

// Run a built program in xvic under its layout's -memory
// profile; dump all memory at END_PRG. Returns the dump,
// or null when the program never finished.
async function runInXvic(
    built: { prg: string; endPrg: number; entry: number },
    ram: Vic20Ram, screenshot?: string,
): Promise<Uint8Array | null> {
    const memPath = `${tmp}/memory-${ram}.bin`;
    const monitor = [
        `load "${built.prg}" 0`,
        `> 02fe ${(built.entry & 0xff).toString(16)} ${(built.entry >> 8).toString(16)}`,
        `bk ${built.endPrg.toString(16)}`,
        "del 1",
        "g e000",
        `bsave "${memPath}" 0 $0000 $ffff`,
        // With a screenshot, resume the END_PRG idle loop
        // and let the cycle limit exit: exitscreenshot at
        // the breakpoint would catch the frame before the
        // last prints render.
        ...(screenshot ? ["del 2", "g"] : ["quit"]),
        "",
    ].join("\n");
    const args = [
        "-memory", ram === "unexpanded" ? "none" : ram === "32k" ? "all" : ram,
        "-console", "-nativemonitor", "-warp",
        "-sounddev", "dummy",
        "-directory", romDir,
        "-initbreak", "0xe000",
        "-limitcycles", screenshot ? "30000000" : "100000000",
        ...(screenshot ? ["-exitscreenshot", screenshot] : []),
    ];
    const result = xvfbRun
        ? await run(xvfbRun, ["-a", xvic, ...args], monitor)
        : await run(xvic, args, monitor);
    if (!screenshot && result.out.includes("cycle limit reached")) return null;
    try {
        const memory = Deno.readFileSync(memPath);
        return memory.length === 65536 ? memory : null;
    } catch {
        return null;
    }
}

function screenLines(memory: Uint8Array, screen: number): string[] {
    const lines: string[] = [];
    for (let row = 0; row < 23; row++) {
        let line = "";
        for (let col = 0; col < 22; col++) {
            const code = memory[screen + row * 22 + col];
            line += code >= 1 && code <= 26
                ? String.fromCharCode(code + 64)
                : code >= 32 && code < 64 ? String.fromCharCode(code) : " ";
        }
        lines.push(line.trimEnd());
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
}

// One program, every layout: origin, screen and colour RAM
// move with the expansion, output does not.
const hello = `include "lib/vic20.cazz"
print "HELLO VIC20"
print 12345
print screen_start
`;
for (const ram of VIC20_RAM_NAMES) {
    const layout = VIC20_LAYOUTS[ram];
    const built = await build(`hello-${ram}`, hello, ram);
    if ("error" in built) {
        check(`hello ${ram} builds`, false, built.error.split("\n").slice(-3).join(" "));
        continue;
    }
    const memory = await runInXvic(built, ram);
    if (memory === null) {
        check(`hello ${ram} runs in xvic`, false, "never reached END_PRG");
        continue;
    }
    const lines = screenLines(memory, layout.screen);
    check(`hello ${ram} screen`, JSON.stringify(lines) ===
        JSON.stringify(["HELLO VIC20", "12345", String(layout.screen)]),
        JSON.stringify(lines));
    check(`hello ${ram} colour RAM`,
        (memory[layout.colorRam] & 15) === 6,
        `($${layout.colorRam.toString(16)}=${memory[layout.colorRam] & 15})`);
}

// Direct recursion (example 189) on the default layout:
// slot save/restore around the self call keeps the outer
// activation's parameters alive on the VIC-20 too.
{
    const built = await build("recursion", read("examples/core/189_recursion.cazz"), "16k");
    if ("error" in built) {
        check("recursion 189 builds", false, built.error.split("\n").slice(-3).join(" "));
    } else {
        const memory = await runInXvic(built, "16k");
        if (memory === null) {
            check("recursion 189 runs in xvic", false, "never reached END_PRG");
        } else {
            const lines = screenLines(memory, VIC20_LAYOUTS["16k"].screen);
            check("recursion 189 screen",
                JSON.stringify(lines) === JSON.stringify(["120", "55", "55", "55", "100", "110"]),
                JSON.stringify(lines));
        }
    }
}

// Demo 184 on its declared 3k layout: title, hearts,
// rainbow row, closing line, sound silenced, screenshot.
const demo = await build("demo", read("examples/vic20/184_VIC20_demo.cazz"), "3k");
if ("error" in demo) {
    check("demo 184 builds (3k)", false, demo.error.split("\n").slice(-3).join(" "));
} else {
    const shot = `${tmp}/demo-184.png`;
    const memory = await runInXvic(demo, "3k", shot);
    if (memory === null) {
        check("demo 184 runs in xvic", false, "never reached END_PRG");
    } else {
        const lines = screenLines(memory, 0x1e00);
        check("demo 184 title", lines.some(l => l.includes("CAZZILLO VIC-20")),
            JSON.stringify(lines));
        check("demo 184 closing line", lines.some(l => l.includes("SUONO E CUORI OK")));
        const rainbow = Array.from({ length: 22 }, (_, x) => memory[0x9600 + 198 + x] & 15);
        check("demo 184 rainbow colours",
            rainbow.every((c, x) => c === x % 8), JSON.stringify(rainbow));
        // Full-screen codes: catches glyphs outside the
        // copied charset (ROM code 81 would alias screen RAM
        // and render as coloured garbage), which text-only
        // line checks map to spaces and miss.
        const textRow = (text: string) => Array.from({ length: 22 }, (_, x) => {
            const ch = text[x] ?? " ";
            return ch >= "A" && ch <= "Z" ? ch.charCodeAt(0) - 64 : ch.charCodeAt(0);
        });
        const expectedScreen = [
            textRow(""), textRow("     CAZZILLO VIC-20"), textRow(""),
            textRow("       * * * * *"), textRow(""),
            textRow("   22X23, 16 COLORI"), textRow(""), textRow(""),
            textRow(""), Array(22).fill(63), textRow(""),
            textRow("   SUONO E CUORI OK"),
            ...Array.from({ length: 11 }, () => textRow("")),
        ].flat();
        const actualScreen = Array.from(memory.slice(0x1e00, 0x1e00 + 506));
        check("demo 184 full screen codes",
            JSON.stringify(actualScreen) === JSON.stringify(expectedScreen),
            JSON.stringify(actualScreen));
        check("demo 184 solid block glyph",
            Array.from(memory.slice(7168 + 63 * 8, 7168 + 64 * 8))
                .every(b => b === 255));
        check("demo 184 charset redefined + selected",
            memory[0x9005] === 0xff && memory[7168 + 338] === 255,
            `($9005=$${memory[0x9005].toString(16)})`);
        check("demo 184 sound off at end",
            memory[0x900a] === 0 && memory[0x900c] === 0 && (memory[0x900e] & 15) === 0);
        let shotOk = false;
        try { shotOk = Deno.statSync(shot).size > 0; } catch { /* declared below */ }
        check("demo 184 screenshot", shotOk, shot);
    }
}

// Signed and 64-bit integers on the default 16k layout:
// scalar print at every width, signed division, arithmetic
// shift, and a vertical composite print (descriptor kinds
// 12/13) through the VIC-20 EMIT alias. The 20-digit values
// fit the 22-column screen exactly.
const signed64 = `include "lib/vic20.cazz"
struct Pair [
  's S2Long
  'u 2Long
]
prin -5 !sb prin " " print -12345 !sn
print -70000 !sl
print 18446744073709551615 !2l
print -9223372036854775808 !s2l
prin -7 !s2l / 2 prin " " print -16 !s2l shr 2
'p new Pair ['s -70000 !s2l 'u 18446744073709551615 !2l]
print p
`;
const signedBuilt = await build("signed64", signed64, "16k");
if ("error" in signedBuilt) {
    check("signed/2Long builds (16k)", false,
        signedBuilt.error.split("\n").slice(-3).join(" "));
} else {
    const memory = await runInXvic(signedBuilt, "16k");
    if (memory === null) {
        check("signed/2Long runs in xvic", false, "never reached END_PRG");
    } else {
        const lines = screenLines(memory, VIC20_LAYOUTS["16k"].screen);
        check("signed/2Long screen", JSON.stringify(lines) === JSON.stringify([
            "-5 -12345",
            "-70000",
            "18446744073709551615",
            "-9223372036854775808",
            "-3 -4",
            "S: -70000",
            "U: 1844674407370955161",
            "5",
        ]), JSON.stringify(lines));
    }
}

// Refusals are clear and named, never wrong code.
try {
    await compileCazzillo({
        files: { ...files, "/main.cazz": hello }, entry: "/main.cazz",
        target: "vic20", vic20Ram: "64k" as Vic20Ram, logLevel: "quiet",
    });
    check("unknown layout refused", false, "compiled anyway");
} catch (e) {
    check("unknown layout refused", String(e).includes("unknown VIC-20 RAM layout '64k'"),
        String(e).slice(0, 90));
}

const tooBig = await build("demo-unexpanded", read("examples/vic20/184_VIC20_demo.cazz"), "unexpanded");
check("demo on unexpanded refused by layout guard",
    "error" in tooBig && tooBig.error.includes("static layout exceeds the layout area"),
    "error" in tooBig ? tooBig.error.split("\n").find(l => l.includes("Cazzillo")) ?? "" : "built anyway");

// Slot exhaustion: 400 Number globals need 800 slot bytes,
// the reserved area holds 768.
const manyVars = 'include "lib/core.cazz"\n' + Array.from({ length: 400 }, (_, i) => `'v${i} [peek 162] * 256`).join("\n") +
    "\nprint " + Array.from({ length: 400 }, (_, i) => `v${i}`).join(" + ") + "\n";
const slots = await build("slots", manyVars, "16k");
check("slot exhaustion refused by name",
    "error" in slots && slots.error.includes("absolute slot area"),
    "error" in slots ? slots.error.slice(0, 120) : "built anyway");

if (Deno.env.get("CAZZ_VIC20_KEEP_TMP")) {
    console.log(`kept ${tmp}`);
} else {
    Deno.removeSync(tmp, { recursive: true });
}
console.log(failures === 0 ? "check_vic20: all ok" : `check_vic20: ${failures} failure(s)`);
Deno.exit(failures === 0 ? 0 : 1);
