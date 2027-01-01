// Sharp register allocation: known-length bounds
// proof, stride-resident Y cursor, direct cursor
// compare, slot sum from X, crc carry fusion and
// slot +/- literal push. Checksums must match the
// simulator/SDCC panel (sieve 168, crc 30315,
// fib 6765); an unproven length keeps its trap.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_regalloc_probe.ts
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
        entry: "/main.cazz", target: "sharp", sharpRam: 1792,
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

function decodeLcd(px: Uint8Array): string {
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
function run(binary: Uint8Array): { text: string, cycles: number } {
    const m = new Pc1500!();
    m.loadRom(rom!);
    m.reset();
    for (let i = 0; i < 200000 && !m.cpu.halted; i++) {
        m.stepInstruction();
    }
    binary.forEach((b, i) => m.write(0x4100 + i, b));
    m.write(0x6ff2, 0xfd);
    m.write(0x6ff3, 0xb1);
    m.cpu.s = 0x6fef;
    m.write(0x6ff0, 0x6f);
    m.write(0x6ff1, 0xf2);
    m.cpu.p = 0x4100;
    m.cpu.halted = false;
    const start = m.cpu.cycles;
    let steps = 0;
    while (steps < 50000000 && !m.cpu.halted && !m.cpu.illegalOpcode) {
        m.stepInstruction();
        steps++;
    }
    if (!m.cpu.halted || m.cpu.illegalOpcode) {
        throw new Error("did not return cleanly");
    }
    return { text: decodeLcd(m.lcdPixels()),
        cycles: m.cpu.cycles - start };
}

const sieve = `include "lib/std.cazz"
'flags array 500 Byte
'count 0
'i 0
'k 0
'prime 0
i: 0
while i < 500 [ change flags i 1 !< inc i ]
count: 1
i: 0
while i < 500 [
  if [flags at i] = 1 !< [
    prime: [i + i] + 3
    k: i + prime
    while k < 500 [ change flags k 0 !< k: k + prime ]
    inc count
  ]
  inc i
]
prin count
`;
const crc = `include "lib/std.cazz"
'crc 0
'i 0
'j 0 !<
'mix 0
crc: 0
i: 0
while i < 8192 [
  crc: crc bxor [[peek 0xC000 + i] !n shl 8]
  j: 0 !<
  while j < 8 !< [
    mix: crc band 32768
    crc: crc shl 1
    if mix = 32768 [crc: crc bxor 4129]
    inc j
  ]
  inc i
]
prin crc
`;
const fib = `include "lib/std.cazz"
'fib :['n Number either n < 2 [n] [ [fib n - 1] + [fib n - 2] ] ]
prin fib 20
`;
// Sum carry regression: [i+i]+3 at i=499 is 1001,
// an ADC low-byte chain loses the carry (746).
const primeLoop = `include "lib/std.cazz"
'i 0
'prime 0
i: 0
while i < 500 [ prime: [i + i] + 3 inc i ]
prin prime
`;
for (const [name, source, expected] of [
    ["sieve", sieve, "168"],
    ["crc", crc, "30315"],
    ["fib", fib, "6765"],
    ["prime-carry", primeLoop, "1001"],
] as const) {
    for (const compact of [true, false]) {
        const built = await compileSharp(source, compact);
        if (!canRun) {
            check(`${name} builds`, true, `${built.sharpBytes} bytes`);
            continue;
        }
        const ran = run(built.binary!);
        check(`${name} ${compact ? "compact" : "speed"}`,
            ran.text === expected,
            `(${built.sharpBytes} bytes, ${ran.cycles} cycles, ` +
            `display ${JSON.stringify(ran.text)})`);
    }
}
// Unproven length keeps the bounds trap: the array
// is shorter than the counted limit.
{
    const built = await compileSharp(`include "lib/std.cazz"
'flags array 10 Byte
'i 0
i: 0
while i < 20 [ change flags i 1 !< inc i ]
prin i
`, true);
    check("unproven bounds trap kept",
        (built.asm ?? "").includes("HLT"));
}
// Reassigned array: no length proof, trap kept.
{
    const built = await compileSharp(`include "lib/std.cazz"
'flags array 500 Byte
'i 0
flags: array 10 Byte
i: 0
while i < 500 [ change flags i 1 !< inc i ]
prin i
`, true);
    check("reassigned array trap kept",
        (built.asm ?? "").includes("HLT"));
}
console.log(failures === 0
    ? "sharp_regalloc_probe: ALL OK"
    : `sharp_regalloc_probe: ${failures} FAIL`);
if (failures > 0) Deno.exit(1);
