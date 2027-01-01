// Sharp peephole + init/tail: tail calls, branch to
// next label, dead half loads, literal slot stores,
// byte-limit condition forms, literal peek/poke.
// Results must match the simulator in both modes.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_peephole_probe.ts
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
        if (code !== 0) throw new Error("simulator failed: " +
            new TextDecoder().decode(stderr).slice(0, 200));
        return new TextDecoder().decode(stdout).trim();
    } finally { Deno.removeSync(tmp); }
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

function decodeLcd(px: Uint8Array, compact: boolean): string {
    let out = "";
    for (let cell = 0; cell < 26; cell++) {
        {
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
    }
    return out.trimEnd();
}
function runBinary(binary: Uint8Array, compact: boolean): string {
    const m = new Pc1500!();
    m.loadRom(rom!);
    m.reset();
    for (let i = 0; i < 200000 && !m.cpu.halted; i++) m.stepInstruction();
    binary.forEach((b, i) => m.write(0x4100 + i, b));
    m.write(0x6ff2, 0xfd); m.write(0x6ff3, 0xb1);
    m.cpu.s = 0x6fef;
    m.write(0x6ff0, 0x6f); m.write(0x6ff1, 0xf2);
    m.cpu.p = 0x4100; m.cpu.halted = false;
    let steps = 0;
    while (steps < 5000000 && !m.cpu.halted && !m.cpu.illegalOpcode) {
        m.stepInstruction(); steps++;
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

// Byte-limit conditions on Byte and Number variables,
// every operator, boundaries 0/255/256 and past-255.
await runCheck("byte cond forms", `include "lib/std.cazz"
'b 200 !<
'n 300
's 0
if b < 201 [s: s + 1]
if b <= 200 [s: s + 2]
if b > 199 [s: s + 4]
if b >= 200 [s: s + 8]
if b = 200 [s: s + 16]
if n < 200 [s: s + 128]
if n > 200 [s: s + 256]
if n >= 200 [s: s + 512]
if n = 200 [s: s + 1024]
n: 200
if n <= 255 [s: s + 2048]
if n = 200 [s: s + 4096]
prin s
`);
await runCheck("byte while cond", `include "lib/std.cazz"
'b 0 !<
's 0
while b < 10 [s: s + b b: [b + 1] !<]
prin s prin " " prin b
`);
// Literal peek/poke, fused and value forms.
await runCheck("literal peek poke", `include "lib/sharp.cazz"
poke 24576 65
poke 24577 peek 24576
'x 66
poke 24578 x !<
prin peek 24576 prin " " prin peek 24577 prin " " prin peek 24578
`);
// Tail call shape: function ending in a call.
await runCheck("tail call", `include "lib/std.cazz"
'inner :['x Number x * 2 + 1]
'outer :['x Number inner x]
prin outer 20
`);

// Asm-level: no SJP immediately before RTN survives
// outside threaded helpers; literal slot store in
// speed mode writes direct and DCEs the store helper
// when it was the only user.
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const built = await compileSharp(`include "lib/std.cazz"
'x 7
prin x
`, compact);
    const lines = built.asm.split("\n").map((l) => l.trim());
    const tail = lines.some((l, i) => l.startsWith("SJP ")
        && lines[i + 1] === "RTN"
        && !/^SJP RT_(PUSHIMM8I|POPTOI|LOADSLOTI|PUSHADDRI)/.test(l));
    check(`no SJP+RTN survives${tag}`, !tail);
    if (!compact) {
        check("literal slot store direct speed",
            /STA slot_\d+\+1/.test(built.asm));
    }
}
// Consecutive literal-peek slot inits coalesce the
// high-byte zeroing to one LDA #$00, and a following
// literal zero store reuses A (compact: the threaded
// push/pop helpers DCE away when nothing else uses
// them).
await runCheck("peek slot inits coalesced", `include "lib/sharp.cazz"
poke 24576 65
poke 24577 66
'a peek 24576
'b peek 24577
'c 0
prin a + b + c
`);
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const built = await compileSharp(`include "lib/sharp.cazz"
'a peek 28748
'b peek 28749
'c peek 29004
'd peek 29005
'i 0
while i < 76 [
  poke 28749 - i peek 28748 - i
  poke 29005 - i peek 29004 - i
  i: i + 1
]
poke 28672 a
poke 28673 b
poke 28928 c
poke 28929 d
`, compact);
    const userCode = built.asm.split("; --- runtime")[0];
    // One zero load total: peek inits coalesce, the
    // counter zero store reuses A, and the proven
    // down-count completion needs no high-byte zero.
    check(`peek inits coalesced zero load${tag}`,
        (userCode.match(/LDA #\$00/g) ?? []).length === 1,
        `(${(userCode.match(/LDA #\$00/g) ?? []).length})`);
    if (compact) {
        check("threaded literal store A-known DCEs helpers",
            !built.asm.includes("RT_PUSHIMM8I:")
            && !built.asm.includes("RT_POPTOI:"));
    }
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
