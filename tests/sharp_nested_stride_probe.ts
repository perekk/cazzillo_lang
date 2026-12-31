// Sharp nested counted loops and variable-stride
// cursors: an inner counted loop syncs/saves/reloads
// the outer register counter, outer reads inside go
// through the slot, and `j: j + step` carries a
// derived cursor advanced by the step slot with the
// plain bounds trap (register counter vs length).
// Results must match the simulator in both modes.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_nested_stride_probe.ts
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



await runCheck("nested counted outer read inner", `include "lib/std.cazz"
'sum 0
'i 0
while i < 20 [
  'j 0
  while j < 30 [sum: sum + i + j j: j + 1]
  i: i + 1
]
prin sum prin " " prin i
`);
await runCheck("nested macro loops", `include "lib/std.cazz"
'sum 0
loop i 20 [loop j 30 [sum: sum + i * j]]
prin sum
`);
await runCheck("inner limit is outer counter", `include "lib/std.cazz"
'sum 0
'i 1
while i < 50 [
  'j 0
  while j < i [sum: sum + 1 j: j + 1]
  i: i + 1
]
prin sum prin " " prin i
`);
await runCheck("foreach inside counted", `include "lib/std.cazz"
'data array 10 Byte
loop i 10 [change data i [i + 1] !<]
'sum 0
loop i 5 [foreach data '_' 'v' [sum: sum + v + i]]
prin sum
`);
await runCheck("plain while inside counted", `include "lib/std.cazz"
'sum 0
loop i 10 [
  'j 0
  while j < i * 2 [sum: sum + 1 j: j + 3]
]
prin sum
`);
await runCheck("user call in inner touches outer", `include "lib/std.cazz"
'i 0
'seen 0
'bump :[ seen: i i: i + 10 ]
while i < 50 [
  'j 0
  while j < 3 [if j = 1 [bump] j: j + 1]
  i: i + 1
]
prin seen prin " " prin i
`);
await runCheck("stride variable sieve shape", `include "lib/std.cazz"
'flags array 200 Byte
loop i 200 [change flags i 1]
'count 1
'i 1
while i < 200 [
  if flags at i = 1 [
    inc count
    'step i * 2 + 1
    'j i + step
    while j < 200 [change flags j 0 j: j + step]
  ]
  inc i
]
prin count
`);
await runCheck("stride immediate change and at", `include "lib/std.cazz"
'data array 100 Byte
'j 0
while j < 100 [change data j [j + 1] !< j: j + 3]
'sum 0
j: 1
while j < 100 [sum: sum + data at j j: j + 3]
prin sum prin " " prin j
`);
await runCheck("stride number elements", `include "lib/std.cazz"
'data array 60 Number
'step 7
'j 0
while j < 60 [change data j j * 10 j: j + step]
'sum 0
j: 0
while j < 60 [sum: sum + data at j j: j + step]
prin sum
`);
await runCheck("step moves in body", `include "lib/std.cazz"
'data array 100 Byte
loop i 100 [change data i 1]
'step 2
'j 0
'sum 0
while j < 100 [
  sum: sum + data at j
  if j > 50 [step: 5]
  j: j + step
]
prin sum prin " " prin j
`);
await runCheck("stride zero iterations and exit", `include "lib/std.cazz"
'j 90
'step 7
while j < 76 [j: j + step]
prin j
`);

// Asm-level: the sieve shape emits the nested save
// markers and no CHANGE_BYTE/LT16 runtime at the
// strided site; scroll/calls shapes are untouched
// by construction (no nested loop, no stride).
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const built = await compileSharp(`include "lib/std.cazz"
'flags array 200 Byte
loop i 200 [change flags i 1]
'i 1
while i < 200 [
  if flags at i = 1 [
    'step i * 2 + 1
    'j i + step
    while j < 200 [change flags j 0 j: j + step]
  ]
  inc i
]
prin i
`, compact);
    check(`sieve shape nested markers${tag}`,
        built.asm.includes("nested-counted-begin"));
    check(`sieve shape no RT_CHANGE_BYTE${tag}`,
        !built.asm.includes("RT_CHANGE_BYTE:"));
    check(`sieve shape no RT_LT16${tag}`,
        !built.asm.includes("RT_LT16:"));
}

// Stride bounds trap: a step jumping past the end
// must trap at the first out-of-range store, never
// wrap the remaining count into a wild write.
if (canRun) {
    for (const compact of [false, true]) {
        const built = await compileSharp(`include "lib/std.cazz"
'data array 10 Byte
'step 40000
'j 0
while j < 60000 [change data j 1 !< j: j + step]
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
        check(`stride bounds traps${tag}`,
            m.cpu.halted && m.cpu.p !== 0x6ff2,
            `(p=$${m.cpu.p.toString(16)})`);
    }
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
