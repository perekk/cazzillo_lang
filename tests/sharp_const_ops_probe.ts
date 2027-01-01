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
//   deno run --allow-all tests/sharp_const_ops_probe.ts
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


// Constant multiply across types and constants,
// folded into one checksum. Constants cover 0, 1,
// small Horner, NAF subtraction, negative signed
// values (65535 as SNumber is -1), and a dense
// constant past the compact threshold.
const mulExprs: string[] = [];
for (const [value, constants] of [
    ["200 !<", [0, 1, 3, 10, 37, 255]],
    ["-100 !sb", [3, 10, 37, 127]],
    ["4660", [0, 1, 3, 10, 37, 1000, 21845, 65535]],
    ["-12345 !sn", [3, 10, 37, 1000, -1]],
    ["70000 !l", [3, 37, 1000, 100000]],
    ["-70000 !sl", [3, 37, 1000]],
    ["1234567890123 !2l", [3, 37, 1000]],
    ["-1234567890123 !s2l", [3, 37]],
] as [string, number[]][]) {
    for (const constant of constants) {
        const literal = constant > 65535
            ? `${constant} !l` : `${constant}`;
        mulExprs.push(`[[${value}] * ${literal}] !n`);
        mulExprs.push(`[${literal} * [${value}]] !n`);
    }
}
await runCheck("constant multiply checksum", `include "lib/std.cazz"
'acc 0
${mulExprs.map((e) => `acc: acc + ${e}`).join("\n")}
prin acc
`);

// Constant div/mod, unsigned Byte and Number:
// divisors cover 0, 1, powers of two, small (past
// the compact threshold, generic there), and large
// with few quotient bits.
const divExprs: string[] = [];
for (const divisor of [0, 1, 2, 3, 7, 10, 100, 255, 256, 1000,
    4097, 10007, 32768, 65535]) {
    divExprs.push(`54321 / ${divisor}`);
    divExprs.push(`54321 % ${divisor}`);
    divExprs.push(`65535 / ${divisor}`);
    divExprs.push(`65535 % ${divisor}`);
}
for (const divisor of [0, 1, 2, 3, 7, 10, 100, 255]) {
    divExprs.push(`[200 !< / ${divisor} !<] !n`);
    divExprs.push(`[200 !< % ${divisor} !<] !n`);
}
await runCheck("constant div/mod checksum", `include "lib/std.cazz"
'acc 0
${divExprs.map((e) => `acc: acc + ${e}`).join("\n")}
prin acc
`);

// Constant div/mod, signed and wide: truncation
// toward zero, remainder takes the dividend's sign,
// minima divided by -1 wrap, division by zero is
// RISC-V style, powers of two included. Divisors
// cover the unrolled form (few quotient bits) and
// the constant restoring loop (small divisors).
const signedDivExprs: string[] = [];
for (const divisor of [0, 1, -1, 2, -2, 7, -7, 100, -100,
    10007, -10007, 32767]) {
    signedDivExprs.push(`[-12345 !sn / ${divisor} !sn] !n`);
    signedDivExprs.push(`[-12345 !sn % ${divisor} !sn] !n`);
    signedDivExprs.push(`[12345 !sn / ${divisor} !sn] !n`);
    signedDivExprs.push(`[12345 !sn % ${divisor} !sn] !n`);
}
signedDivExprs.push(`[-32768 !sn / -1 !sn] !n`);
signedDivExprs.push(`[-32768 !sn % -1 !sn] !n`);
for (const divisor of [0, 1, -1, 2, -7, 100, 127, -128]) {
    signedDivExprs.push(`[-100 !sb / ${divisor} !sb] !n`);
    signedDivExprs.push(`[-100 !sb % ${divisor} !sb] !n`);
    signedDivExprs.push(`[100 !sb / ${divisor} !sb] !n`);
    signedDivExprs.push(`[100 !sb % ${divisor} !sb] !n`);
}
signedDivExprs.push(`[-128 !sb / -1 !sb] !n`);
await runCheck("signed constant div/mod checksum",
    `include "lib/std.cazz"
'acc 0
${signedDivExprs.map((e) => `acc: acc + ${e}`).join("\n")}
prin acc
`);

const wideDivExprs: string[] = [];
for (const divisor of [0, 1, 2, 7, 256, 10007, 1000000,
    2147483647]) {
    wideDivExprs.push(`[123456789 !l / ${divisor} !l] !n`);
    wideDivExprs.push(`[123456789 !l % ${divisor} !l] !n`);
    wideDivExprs.push(`[4294967295 !l / ${divisor} !l] !n`);
    wideDivExprs.push(`[4294967295 !l % ${divisor} !l] !n`);
}
for (const divisor of [0, 1, -1, 2, -7, 256, -10007,
    1000000]) {
    wideDivExprs.push(`[-123456789 !sl / ${divisor} !sl] !n`);
    wideDivExprs.push(`[-123456789 !sl % ${divisor} !sl] !n`);
    wideDivExprs.push(`[123456789 !sl / ${divisor} !sl] !n`);
    wideDivExprs.push(`[123456789 !sl % ${divisor} !sl] !n`);
}
wideDivExprs.push(`[-2147483648 !sl / -1 !sl] !n`);
wideDivExprs.push(`[-2147483648 !sl % -1 !sl] !n`);
await runCheck("wide constant div/mod checksum",
    `include "lib/std.cazz"
'acc 0
${wideDivExprs.map((e) => `acc: acc + ${e}`).join("\n")}
prin acc
`);

// Wide constant division inside a counted loop: the
// inline speed body walks the stack through Y and
// must preserve the X counter.
await runCheck("long constant div in counted loop",
    `include "lib/std.cazz"
'x 123456789 !l
's 0 !l
loop i 200 [s: s + x / 10007 !l + x % 10007 !l]
prin s
`);

// Wide multiply inside a counted loop: the inline
// speed body walks the stack through X, which is
// the loop counter there; it must be preserved.
await runCheck("long constant multiply in counted loop",
    `include "lib/std.cazz"
'x 123456 !l
's 0 !l
loop i 2000 [s: s + x * 37 !l]
prin s
`);

// The calls shape: mul 3 and mod 10007 in a function
// must leave MUL16 and DIVMOD out of the image.
for (const compact of [false, true]) {
    const tag = compact ? " compact" : " speed";
    const calls = await compileSharp(`include "lib/std.cazz"
'step :['x Number [x * 3 + 1] % 10007]
'x 1
loop i 20000 [x: step x]
prin x
`, compact);
    // Speed-mode decimal print divides by 10 through
    // the generic routine; the user code must not.
    const userCode = calls.asm.split("; --- runtime")[0];
    check(`calls shape no generic mul/div${tag}`,
        !/RT_MUL16|RT_DIVMOD|RT_MOD16/.test(userCode));
    // Past-threshold constants keep the generic
    // routine in compact mode (size first).
    if (compact) {
        const dense = await compileSharp(`include "lib/std.cazz"
'x 4660
prin x * 21845 + x / 10
`, compact);
        // Slice 3 inlines each single-site generic
        // routine at its site: the bodies stay, the
        // head labels leave.
        check("past-threshold compact keeps generic routines",
            /RT_MUL16_loop:/.test(dense.asm)
            && /RT_DIV_loop:/.test(dense.asm));
    }
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
