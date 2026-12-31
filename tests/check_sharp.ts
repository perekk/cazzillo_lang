// Sharp PC-1500 target checks: compile programs with the
// LH5801 backend, assemble with the internal assembler,
// inject the flat binary into the PC-1500 emulator
// headless, and compare the 26-character LCD line with
// the simulator output. Also: example 190 inside the
// base machine's honest 1792-byte budget, byte/cycle measures,
// over-budget and unsupported-type refusals, and the
// assembler round-trip over the whole opcode space.
//
// The emulator and the ROM are the owner's, local only:
// the emulator is read from the sibling checkout
// (PC1500_EMULATOR_DIR overrides), the ROM from
// PC1500_ROM or the emulator's private rom/ directory.
// Neither is copied into this repository. If either is
// absent the emulator runs are skipped with a declared
// message and the compile/refusal/round-trip checks
// still run.
//
// Run with the test-environment cache:
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/check_sharp.ts
import { compileCazzillo } from "../cazz.ts";
import { Pc1500 as StudioPc1500 } from "../studio/src/pc1500/machine.ts";
import { Debugger as StudioDebugger } from "../studio/src/pc1500/debug.ts";
import { SHARP_FONT_3X5 } from "../src/lh5801.ts";
import { assemble } from "../src/lh5801asm.ts";
import { disassemble } from "../src/lh5801disasm.ts";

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

async function compileSharp(source: string, ram = 1792, compact = false) {
    return await compileCazzillo({
        files: { ...files, "/main.cazz": source },
        entry: "/main.cazz", target: "sharp", sharpRam: ram,
        sharpRom: "A03", compact,
        logLevel: "quiet",
    });
}

async function simOutput(source: string): Promise<string> {
    // The simulator is a CLI target, not a compileCazzillo
    // target: run it as a subprocess from the repo root so
    // include "lib/..." resolves as it does for a user.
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

// --- emulator, if present ----------------------------------

interface Machine {
    loadRom(rom: Uint8Array): void;
    reset(): void;
    write(addr: number, value: number): void;
    press(id: string): void;
    stepInstruction(): number;
    lcdPixels(): Uint8Array;
    annunciators(): Record<string, boolean>;
    cpu: {
        p: number; s: number; halted: boolean;
        illegalOpcode: string | null; cycles: number;
    };
}

const emulatorDir = Deno.env.get("PC1500_EMULATOR_DIR")
    ?? root + "../pc1500-emulator";
let Pc1500: (new () => Machine) | null = null;
let rom: Uint8Array | null = null;
try {
    const mod = await import(emulatorDir + "/src/machine.ts");
    Pc1500 = mod.Pc1500;
} catch { /* declared below */ }
const romCandidates = [
    Deno.env.get("PC1500_ROM"),
    emulatorDir + "/rom/PC-1500-A03.BIN",
    root + "../user/files/PC-1500-A03.BIN",
].filter((p): p is string => p !== undefined);
for (const candidate of romCandidates) {
    try {
        rom = Deno.readFileSync(candidate);
        break;
    } catch { /* try the next */ }
}
const canRun = Pc1500 !== null && rom !== null;
if (!canRun) {
    console.log("skip emulator runs: " +
        (Pc1500 === null ? "emulator checkout not found"
            : "ROM not found") +
        " (compile, refusal and round-trip checks still run)");
}

function runBinary(binary: Uint8Array, press?: string, compact = false):
    { text: string; cycles: number; annunciators: Record<string, boolean> } {
    const m = new Pc1500!();
    m.loadRom(rom!);
    m.reset();
    for (let i = 0; i < 200000 && !m.cpu.halted; i++) m.stepInstruction();
    binary.forEach((b, i) => m.write(0x4100 + i, b));
    if (press !== undefined) m.press(press);
    // Return sentinel: HLT at $6FF2 in expansion RAM, the
    // entry RTNs to it through the caller's stack.
    m.write(0x6ff2, 0xfd);
    m.write(0x6ff3, 0xb1);
    m.cpu.s = 0x6fef;
    m.write(0x6ff0, 0x6f);
    m.write(0x6ff1, 0xf2);
    m.cpu.p = 0x4100;
    m.cpu.halted = false;
    const start = m.cpu.cycles;
    let steps = 0;
    while (steps < 5000000 && !m.cpu.halted && !m.cpu.illegalOpcode) {
        m.stepInstruction();
        steps++;
    }
    if (!m.cpu.halted || m.cpu.illegalOpcode) {
        throw new Error(`did not return cleanly: halted=${m.cpu.halted} ` +
            `p=$${m.cpu.p.toString(16)} illegal=${m.cpu.illegalOpcode}`);
    }
    return {
        text: compact ? decodeLcdRom(m.lcdPixels())
            : decodeLcd(m.lcdPixels()),
        cycles: m.cpu.cycles - start,
        annunciators: m.annunciators(),
    };
}

// Compact mode draws with the ROM 5x7 font. Decode
// against glyph templates read from the owner's ROM
// itself (font base $FCA0, 5 column bytes per character
// from $20, verified by the ROM investigation): an
// oracle independent of the backend's own font.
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

// The runtime draws each character as a 3x5 glyph at
// pixel x = cursor*6+1, LCD rows 1-5. Decode by template
// against the same font table the backend embeds; this
// verifies placement and text, not the font design.
function decodeLcd(px: Uint8Array): string {
    let out = "";
    for (let cell = 0; cell < 26; cell++) {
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
    return out.trimEnd();
}

async function runCheck(
    name: string, source: string, ram = 1792, press?: string,
    compact = false,
): Promise<{ bytes: number; cycles: number } | null> {
    let built;
    try {
        built = await compileSharp(source, ram, compact);
    } catch (e) {
        check(`${name} builds`, false, String(e).slice(0, 160));
        return null;
    }
    const bytes = built.sharpBytes ?? 0;
    if (!canRun) {
        console.log(`ok ${name} builds (${bytes} bytes, run skipped)`);
        return { bytes, cycles: 0 };
    }
    try {
        const ran = runBinary(built.binary!, press, compact);
        const sim = await simOutput(source);
        check(`${name} display = simulator`, ran.text === sim,
            `(${bytes} bytes, ${ram - bytes} free of ${ram}, ` +
            `${ran.cycles} cycles, display ${JSON.stringify(ran.text)}, ` +
            `simulator ${JSON.stringify(sim)})`);
        return { bytes, cycles: ran.cycles };
    } catch (e) {
        check(`${name} runs`, false, String(e).slice(0, 160));
        return null;
    }
}

// Example 190 inside the base machine's budget.
const example = read("examples/sharp/190_sharp_pc1500.cazz");
const ex = await runCheck("example 190", example);
if (ex !== null) {
    check("example 190 fits 1792", ex.bytes <= 1792,
        `(${ex.bytes} bytes, ${1792 - ex.bytes} free)`);
}
await runCheck("example 190 compact", example, 1792, undefined, true);

// Tail recursion guarantee, stage 4: example 197 in
// compact inside the honest 1792-byte budget, and
// non-compact on an expanded machine (declared: the
// same program is past the base budget uncompacted).
// Thousands of tail iterations prove constant stack;
// fact inside it is not tail and still recurses.
const tailExample = read("examples/sharp/197_tail_recursion_sharp.cazz");
const tailCompact = await runCheck("example 197 tail compact",
    tailExample, 1792, undefined, true);
if (tailCompact !== null) {
    check("example 197 tail compact fits 1792",
        tailCompact.bytes <= 1792,
        `(${tailCompact.bytes} bytes, ${1792 - tailCompact.bytes} free)`);
}
await runCheck("example 197 tail (expanded RAM)", tailExample, 10000);
// Tail through cond on the Sharp too, both modes: the
// cond macro arm body is the last token of its branch.
for (const compact of [false, true]) {
    await runCheck(`tail through cond${compact ? " compact" : ""}`,
        `include "lib/std.cazz"
'cond-result 0
'via-cond :['n Number
    cond [ n = 0 [cond-result: 7] true [via-cond n - 1] ]
]
via-cond 1000
prin cond-result
`, 10000, undefined, compact);
}

// Minimal print program: the runtime floor for print.
await runCheck("minimal prin \"A\"", `include "lib/std.cazz"
prin "A"
`);
await runCheck("minimal prin \"A\" compact", `include "lib/std.cazz"
prin "A"
`, 1792, undefined, true);

// One LCD line: wrap past 26 characters and newline
// both clear the line and keep printing from home.
for (const compact of [false, true]) {
    const source = `include "lib/std.cazz"
prin "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
`;
    const built = await compileSharp(source, 10000, compact)
        .catch(() => null);
    if (built === null) {
        check(`print wrap${compact ? " compact" : ""} builds`, false);
    } else if (!canRun) {
        console.log(`ok print wrap builds (${built.sharpBytes} bytes, run skipped)`);
    } else {
        const ran = runBinary(built.binary!, undefined, compact);
        check(`print wrap${compact ? " compact" : ""}`,
            ran.text === "0123456789",
            `(display ${JSON.stringify(ran.text)}, ${built.sharpBytes} bytes)`);
    }
}

// Functions, string print, array + foreach. This one is
// past the base budget at stage 1, so it is compiled
// for an expanded machine and declared as such.
await runCheck("array/foreach (expanded RAM)", `include "lib/std.cazz"
'x 40
'add2 :['a Number 'b Number a + b]
prin add2 x 2
prin " HI "
'nums array [10 20 30]
foreach nums 'i' 'v' [prin v prin " "]
`, 10000);
// The stage-2 measurable goal: the same reference
// program in compact mode, inside the honest budget.
const refCompact = await runCheck("array/foreach compact", `include "lib/std.cazz"
'x 40
'add2 :['a Number 'b Number a + b]
prin add2 x 2
prin " HI "
'nums array [10 20 30]
foreach nums 'i' 'v' [prin v prin " "]
`, 1792, undefined, true);
if (refCompact !== null) {
    check("reference program compact fits 1792",
        refCompact.bytes <= 1792,
        `(${refCompact.bytes} bytes, ${1792 - refCompact.bytes} free)`);
}

// Reference loop: sum 1..100, cycles measured.
await runCheck("loop sum 1..100", `include "lib/std.cazz"
'sum 0
'i 1
while i <= 100 [
  sum: sum + i
  inc i
]
prin sum
`, 10000);
await runCheck("loop sum 1..100 compact", `include "lib/std.cazz"
'sum 0
'i 1
while i <= 100 [
  sum: sum + i
  inc i
]
prin sum
`, 10000, undefined, true);

// Byte/SByte/Bool arrays: packed bytes in both modes;
// same display either way, SByte sign-extends on load.
for (const compact of [false, true]) {
    await runCheck(`byte array${compact ? " compact" : ""}`,
        `include "lib/std.cazz"
'arr byte-array '[10 20 30 255]
change arr 0 200 !<
prin arr at 0
prin " "
'sum 0
foreach arr 'i' 'v' [sum: sum + v !n]
prin sum
`, 10000, undefined, compact);
}

for (const compact of [false, true]) {
    await runCheck(`sbyte/bool packed${compact ? " compact" : ""}`,
        `include "lib/std.cazz"
'sb array [5 !sb [0 - 5] !sb 127 !sb [0 - 128] !sb]
change sb 0 [0 - 1] !sb
prin sb at 0
prin " "
'sum 0 !sn
foreach sb 'i' 'v' [sum: sum + v !sn]
prin sum
prin " "
'bools array [true false true]
change bools 1 true
'count 0
foreach bools 'i' 'v' [if v [inc count]]
prin count
prin " "
'sized array 4 Byte
zero-array sized
change sized 3 200 !<
prin sized at 3
`, 10000, undefined, compact);
}

// Library: annunciator + keyboard matrix polling with
// the "2" key held (PA0 column, IN0 sense bit: 254).
{
    const source = `include "lib/sharp.cazz"
prin "HI "
annunciator ANN_I !< true
prin key_scan 254 !<
`;
    const built = await compileSharp(source, 10000).catch(() => null);
    if (built === null) {
        check("lib sharp builds", false);
    } else if (!canRun) {
        console.log(`ok lib sharp builds (${built.sharpBytes} bytes, run skipped)`);
    } else {
        const ran = runBinary(built.binary!, "2");
        check("lib sharp display + key scan", ran.text === "HI 254",
            `(display ${JSON.stringify(ran.text)})`);
        check("lib sharp annunciator I", ran.annunciators.I === true);
    }
}

// ROM library words: key_ascii with "2" held reads
// its code, beep returns. Both modes.
for (const compact of [false, true]) {
    const source = `include "lib/sharp.cazz"
beep
prin key_ascii
`;
    const built = await compileSharp(source, 10000, compact)
        .catch(() => null);
    if (built === null) {
        check(`lib key_ascii/beep${compact ? " compact" : ""} builds`,
            false);
    } else if (!canRun) {
        console.log(`ok lib key_ascii/beep builds (${built.sharpBytes} bytes, run skipped)`);
    } else {
        const ran = runBinary(built.binary!, "2", compact);
        check(`lib key_ascii/beep${compact ? " compact" : ""}`,
            ran.text === "50",
            `(display ${JSON.stringify(ran.text)}, ${built.sharpBytes} bytes)`);
    }
}

// Studio sentinel regression: the beep-only compact
// program (139 bytes) died in Studio with an illegal
// opcode at end of program, while beep + prin finished.
// The compiled program itself returns cleanly (the
// key_ascii/beep check above, whose harness stops the
// moment the CPU halts); Studio instead runs in frame
// slices and only looked at halted between slices, so
// the timer interrupt woke the CPU from the HLT
// sentinel at $4000 inside the slice, the ROM handler
// RTIed past the sentinel and execution hit garbage.
// The print variant reached the HLT at a timer phase
// where the slice ended first. Reproduce Studio's exact
// conditions here -- BASIC already running, sentinel at
// $4000, caller stack at $47FE, 16384-cycle slices --
// for both programs; both must finish at the sentinel.
for (const [name, source] of [
    ["beep only compact (Studio sentinel)",
        `include "lib/sharp.cazz"\n'a 90\nbeep\n`],
    ["beep + prin compact (Studio sentinel)",
        `include "lib/sharp.cazz"\n'a 90\nbeep\nprin a\n`],
] as const) {
    const built = await compileSharp(source, 1792, true)
        .catch(() => null);
    if (built === null) {
        check(`${name} builds`, false);
    } else if (!canRun) {
        console.log(`ok ${name} builds (${built.sharpBytes} bytes, run skipped)`);
    } else {
        const m = new StudioPc1500();
        m.loadRom(rom!);
        m.reset();
        m.runCycles(100000); // BASIC running before Run
        const dbg = new StudioDebugger(m);
        built.binary!.forEach((b, i) => m.write(0x4100 + i, b));
        m.write(0x4000, 0xfd);
        m.write(0x4001, 0xb1);
        m.cpu.s = 0x47fe;
        m.write(0x47ff, 0x40);
        m.write(0x4800, 0x00);
        m.cpu.p = 0x4100;
        m.cpu.halted = false;
        m.cpu.illegalOpcode = null;
        let outcome = "budget exhausted";
        for (let frame = 0; frame < 600; frame++) {
            let budget = Math.floor(16 * 1300);
            let result = dbg.run(0);
            while (budget > 0) {
                const slice = Math.min(budget, 16384);
                result = dbg.run(slice, 0x4002);
                budget -= slice;
                if (result.stop === "illegal" || m.cpu.halted) break;
            }
            if (result.stop === "illegal") {
                outcome = `illegal: ${m.cpu.illegalOpcode}`;
                break;
            }
            if (m.cpu.halted) {
                outcome = `finished at $${m.cpu.p.toString(16)}`;
                break;
            }
        }
        check(name, outcome === "finished at $4002",
            `(${built.sharpBytes} bytes, ${outcome})`);
    }
}

// Library weight: including lib/sharp.cazz unused, and
// using its constants, costs zero bytes in both modes
// (DCE); the words are ROM calls or a few naked bytes.
for (const compact of [false, true]) {
    const base = await compileSharp(
        `include "lib/std.cazz"\nprin 1\n`, 10000, compact);
    const unused = await compileSharp(
        `include "lib/sharp.cazz"\nprin 1\n`, 10000, compact);
    const constant = await compileSharp(
        `include "lib/sharp.cazz"\nprin LCD_COLS + ANN_I\n`,
        10000, compact);
    const literal = await compileSharp(
        `include "lib/std.cazz"\nprin 26 + 64\n`, 10000, compact);
    check(`lib sharp DCE zero bytes${compact ? " compact" : ""}`,
        unused.sharpBytes === base.sharpBytes &&
        constant.sharpBytes === literal.sharpBytes,
        `(base ${base.sharpBytes}, unused include ${unused.sharpBytes}, ` +
        `constants ${constant.sharpBytes} vs literals ${literal.sharpBytes})`);
}

// Signed and wide types, both modes, display checked
// against the simulator (kept inside the 26-character
// line). Programs that use them pay for the wide
// runtime; programs that do not pay zero (the
// reference/minimal sizes above are the proof).
for (const compact of [false, true]) {
    const tag = compact ? " compact" : "";
    await runCheck(`signed types${tag}`, `include "lib/std.cazz"
'sb -128 !sb
prin sb prin " " prin -32768 !sn prin " "
prin -7 !sn / 2 prin " " prin -7 !sn % 2
`, 10000, undefined, compact);
    await runCheck(`signed shift/inc${tag}`, `include "lib/std.cazz"
'sb -128 !sb
prin -16 !sn shr 2 prin " "
inc sb prin sb prin " " either -5 !sb < 3 [prin "Y"] [prin "N"]
`, 10000, undefined, compact);
    await runCheck(`long types${tag}`, `include "lib/std.cazz"
'l 70000 !l
prin l prin " " prin l * 3 !l
`, 10000, undefined, compact);
    await runCheck(`long div0/shift${tag}`, `include "lib/std.cazz"
prin -7 !sl / 0 prin " " prin -7 !sl % 0 prin " "
prin 1 !l shl 31
`, 10000, undefined, compact);
    await runCheck(`2long types${tag}`, `include "lib/std.cazz"
'u 18446744073709551615 !2l
prin u + 1 !2l prin " " prin u shr 63 prin " "
prin -5 !s2l * 3 !s2l
`, 10000, undefined, compact);
    await runCheck(`s2long min${tag}`, `include "lib/std.cazz"
prin -9223372036854775808 !s2l
`, 10000, undefined, compact);
    await runCheck(`wide array/struct${tag}`, `include "lib/std.cazz"
struct Rec [ 'v S2Long 'n Number ]
'r new Rec ['v -5 !s2l 'n 7]
'arr array [10 !2l 20 !2l]
change arr 1 70000 !2l
prin r -> v prin " " prin arr at 1
`, 10000, undefined, compact);
    // Decimal is not offered on the Sharp (exact S2Long
    // arithmetic does not fit the budget; Real ROM BCD
    // is the fractional type here). Including it is a
    // clear compile-time error, probed in
    // tests/targets_header_probe.ts; the real checks
    // below are the Sharp fractional path.
    // String equality past the ROM one-byte length:
    // compact compares in chunks, no language limit.
    const longA = "a".repeat(300);
    await runCheck(`real${tag}`, `include "lib/sharp-real.cazz"
'a "3" !r
'b "4" !r
'c sqr [a * a + b * b]
prin c prin " " prin sin "30" !r prin " "
prin "2" !r / "3" !r prin " " prin atan "1" !r
`, 10000, undefined, compact);
    await runCheck(`real ops${tag}`, `include "lib/sharp-real.cazz"
prin "9.999999999" !r + "1" !r prin " "
prin neg "1.5" !r prin " " prin abs [neg "2.5" !r]
`, 10000, undefined, compact);
    await runCheck(`real ops2${tag}`, `include "lib/sharp-real.cazz"
prin real-to-int "42.9" !r prin " " prin sgn [neg "7" !r] prin " "
'x "1.5" !r
prin either x < "2" !r [1] [0] prin " "
prin deg "12.3456" !r
`, 10000, undefined, compact);
    await runCheck(`streq long${tag}`, `include "lib/std.cazz"
prin either "${longA}" = "${longA}" [1] [0] prin " "
prin either "${longA}" = "${longA.slice(0, 299)}b" [1] [0] prin " "
prin either "ciao" = "ciax" [1] [0]
`, 10000, undefined, compact);
    // String ordering: lexicographic unsigned byte,
    // shorter prefix smaller; > <= >= reduce to <.
    await runCheck(`strlt${tag}`, `include "lib/std.cazz"
prin either "abc" < "abd" [1] [0] prin " "
prin either "abd" < "abc" [1] [0] prin " "
prin either "abc" <= "abc" [1] [0] prin " "
prin either "abc" < "abcd" [1] [0] prin " "
prin either "" < "a" [1] [0] prin " "
prin either "b" > "abc" [1] [0] prin " "
prin either "abc" >= "abd" [1] [0]
`, 10000, undefined, compact);
    // Ordering past the ROM one-byte length, and a
    // high byte (200) sorts after "z" unsigned.
    await runCheck(`strlt long${tag}`, `include "lib/std.cazz"
's "a"
poke s !addr 200
prin either "${longA}" < "${longA.slice(0, 299)}b" [1] [0] prin " "
prin either "${longA}b" < "${longA}" [1] [0] prin " "
prin either "z" < s [1] [0]
`, 10000, undefined, compact);
}

// Guards: heap exhaustion and deep recursion trap
// visibly (ERR HEAP / ERR STACK on the LCD, then HLT)
// instead of corrupting memory silently. Both modes.
for (const compact of [false, true]) {
    const heapSrc = `include "lib/std.cazz"
's "x"
while true [s: s . "0123456789"]
`;
    // Not tail (the addition waits), so this still
    // grows the stack and must trap; the tail form
    // down n - 1 is a loop now and completes.
    const stackSrc = `include "lib/std.cazz"
'down :['n Number either n = 0 [0] [1 + [down n - 1]]]
prin down 500
`;
    for (const [name, src, want] of [
        ["heap guard", heapSrc, "ERR HEAP"],
        ["stack guard", stackSrc, "ERR STACK"],
        ["real div0", `include "lib/sharp-real.cazz"\nprin "1" !r / "0" !r\n`, "ERR REAL 38"],
    ] as const) {
        const built = await compileSharp(src, 1792, compact)
            .catch(() => null);
        if (built === null) {
            check(`${name}${compact ? " compact" : ""} builds`, false);
        } else if (!canRun) {
            console.log(`ok ${name} builds (${built.sharpBytes} bytes, run skipped)`);
        } else {
            // Trap text is drawn with the ROM font in both
            // modes, so decode with the ROM templates.
            const ran = runBinary(built.binary!, undefined, true);
            check(`${name}${compact ? " compact" : ""} traps visibly`,
                ran.text === want,
                `(display ${JSON.stringify(ran.text)}, ${built.sharpBytes} bytes)`);
        }
    }
}

// Refusals are clear and named, never wrong code.
try {
    await compileCazzillo({
        files: { ...files, "/main.cazz": example },
        entry: "/main.cazz", target: "sharp", logLevel: "quiet",
    });
    check("missing ROM revision refused", false, "compiled anyway");
} catch (e) {
    check("missing ROM revision refused",
        String(e).includes("--sharp-rom"),
        String(e).slice(0, 120));
}
try {
    await compileCazzillo({
        files: { ...files, "/main.cazz": example },
        entry: "/main.cazz", target: "sharp", sharpRom: "ZZ9",
        logLevel: "quiet",
    });
    check("unknown ROM revision refused", false, "compiled anyway");
} catch (e) {
    check("unknown ROM revision refused",
        String(e).includes("unknown Sharp PC-1500 ROM revision"),
        String(e).slice(0, 120));
}
try {
    await compileSharp(example, 100);
    check("over-budget refused", false, "compiled anyway");
} catch (e) {
    check("over-budget refused",
        String(e).includes("past the Sharp PC-1500 RAM budget"),
        String(e).slice(0, 120));
}
// Assembler round-trip: disassemble every opcode encoding
// and assemble the text back to the same bytes. Branch
// offset zero and the VEJ even-vector short form are the
// documented exceptions, avoided in the corpus exactly
// as in the emulator's own test.
{
    let checked = 0;
    let mismatch = "";
    const roundTrip = (bytes: number[]) => {
        const mem = new Uint8Array(0x10000);
        mem.set(bytes, 0x4100);
        const d = disassemble(0x4100, (a) => mem[a]);
        const original = bytes.slice(0, d.length);
        try {
            const r = assemble(`ORG $4100\n${d.text}\n`);
            if (JSON.stringify([...r.bytes]) !== JSON.stringify(original)) {
                mismatch = `${d.text}: ${[...r.bytes]} != ${original}`;
            }
        } catch (e) {
            mismatch = `${d.text}: ${String(e)}`;
        }
        checked++;
    };
    for (let op = 0; op < 256; op++) roundTrip([op, 0x42, 0x24, 0x99, 0x77]);
    for (let op = 0; op < 256; op++) roundTrip([0xfd, op, 0x42, 0x24, 0x99]);
    for (const imm of [0x00, 0x01, 0xfe, 0xff]) {
        roundTrip([0xb5, imm]);
        roundTrip([0x8b, imm === 0 ? 1 : imm]);
        roundTrip([0x9b, imm === 0 ? 1 : imm]);
        if (!(imm >= 0xc0 && imm % 2 === 0)) roundTrip([0xcd, imm]);
        roundTrip([0xe9, 0x40, 0x00, imm]);
    }
    check("assembler round-trip 512 encodings",
        mismatch === "" && checked === 512 + 19,
        mismatch || `(${checked} encodings)`);
}

console.log(failures === 0
    ? "check_sharp: all ok"
    : `check_sharp: ${failures} failure(s)`);
Deno.exit(failures === 0 ? 0 : 1);
