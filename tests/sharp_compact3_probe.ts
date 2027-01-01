// Compact slice 3: single-site runtime routines
// inline at their one call site (the const-op
// residue that made compact larger than speed on
// prin-num/shift), the ROM wrappers stage nothing through
// XL/YL, beep_tone/wait_ticks read their parameters
// at the right stack offsets (both consumed one
// byte too many and read the wrong bytes: beep
// pitch had no effect, periods wrapped), the ROM
// BEEP count is periods+256, and the Real unary/
// binary dispatch counts down with the degree pin
// paid once. Byte wins only, same display either
// mode (check_sharp runs the programs; the beep/
// wait cycle windows run here in the emulator when
// it and the owner's ROM are present).
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_compact3_probe.ts
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp", "sharp-real"]) {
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

// A constant written once: no shared CMUL routine,
// compact below speed (was 252 against 249).
{
    const src = `include "lib/std.cazz"\n'x peek 28748\nprin x * 3 + 1\n`;
    const c = await compileSharp(src, true);
    const s = await compileSharp(src, false);
    check("const mul once inlines, compact wins",
        !/^RT_CMUL/m.test(c.asm)
        && (c.sharpBytes ?? 0) < (s.sharpBytes ?? 0),
        `(compact ${c.sharpBytes}, speed ${s.sharpBytes})`);
    check("single-site PRINT_NUM/POPY inline",
        !/^RT_PRINT_NUM:/m.test(c.asm)
        && !/^RT_POPY:/m.test(c.asm));
}

// Constant shifts written once each: no CSHL/CSHR
// bodies, compact not above speed (was 284/276).
{
    const src = `include "lib/std.cazz"\n'x peek 28748\nprin x shl 3 prin " " prin x shr 2\n`;
    const c = await compileSharp(src, true);
    const s = await compileSharp(src, false);
    check("const shifts once inline, compact not larger",
        !/^RT_CSH[LR]/m.test(c.asm)
        && (c.sharpBytes ?? 0) <= (s.sharpBytes ?? 0),
        `(compact ${c.sharpBytes}, speed ${s.sharpBytes})`);
}

// Literal storage is mutable (poke through !addr),
// so identical literals keep separate copies.
{
    const src = `include "lib/std.cazz"\nprin "hello" prin " " prin "hello"\n`;
    const c = await compileSharp(src, true);
    const copies = c.asm.match(/DB \$68,\$65,\$6C,\$6C,\$6F/g)?.length ?? 0;
    check("duplicate string literal separate copies", copies === 2,
        `(copies ${copies})`);
}

// A recursive function never inlines: its self
// calls sit inside its own span. Since the hot-loop
// register allocation made the two self-call
// sequences identical, compact outlining extracts
// them into one RT_OUTLINE helper that calls fn_0:
// the routine still exists and is reached from the
// entry and from the outline helper, with the two
// body sites calling the helper.
{
    const src = `include "lib/std.cazz"\n'fib :['n Number either n < 2 [n] [ [fib n - 1] + [fib n - 2] ] ]\nprin fib 15\n`;
    const c = await compileSharp(src, true);
    check("recursive fn stays a routine",
        /^fn_0:/m.test(c.asm)
        && (c.asm.match(/SJP fn_0/g)?.length ?? 0) === 2
        && (c.asm.match(/SJP RT_OUTLINE_\d+/g)?.length ?? 0) === 2);
}

// A suffix literal likewise keeps its own copy:
// poking it must not write inside the longer one.
{
    const src = `include "lib/std.cazz"\nprin "ello" prin " " prin "hello"\n`;
    const c = await compileSharp(src, true);
    const copies = c.asm.match(/DB \$65,\$6C,\$6C,\$6F/g)?.length ?? 0;
    check("suffix string separate copy", copies === 1,
        `(copies ${copies})`);
}

// A routine ending in a tail JMP before its RTN
// (PRINT_W2S into PRINT_CORE) inlines with the JMP
// turned into a call, so the continuation runs. The
// literal prin " " rides the threaded PRINT_STRI
// helper, whose own tail JMP RT_PRINT_CORE becomes
// a fallthrough once the sweep removes the orphaned
// PRINT_STR prologue between them: no JMP to
// PRINT_CORE survives either way.
{
    const src = `include "lib/std.cazz"\n'c 40\nprin -12345 !sn shr c prin " " prin 70000 !l shl c\n`;
    const c = await compileSharp(src, true);
    check("tail JMP inlines as a call",
        c.asm.includes("SJP RT_PRINT_CORE")
        && !c.asm.includes("JMP RT_PRINT_CORE"));
    // Tommaso compact print: the literal site now
    // loads Y/length directly and calls the byte core;
    // no threaded PRINT_STRI helper is paid for it.
    check("literal prin direct byte core, no PRINT_STRI",
        c.asm.includes("SJP RT_PRINT_CORE_B")
        && !c.asm.includes("RT_PRINT_STRI:"));
}

// ROM wrappers: no XL/YL staging, beep count is
// periods+256 (INA on the high byte).
{
    const src = `include "lib/sharp.cazz"\nbeep_tone 10 !< 100\nwait_ticks 4\nprin key_ascii\n`;
    const c = await compileSharp(src, true);
    check("beep_tone INA count, pitch in A to UL",
        c.asm.includes("INA\nSTA XH")
        && c.asm.includes("PSH U\nSTA UL\nSJP $E66F"));
    check("wait_ticks X copy, key_ascii A across POP U",
        c.asm.includes("LDX U\nLDA (X)+\nSTA UH")
        && c.asm.includes("SJP $E42C\nPOP U\nDEC U\nSTA (U)"));
}

// Real dispatch: countdown, one degree pin.
{
    const src = `include "lib/sharp-real.cazz"\nprin sin "30" !r prin " " prin cos "60" !r\n`;
    const c = await compileSharp(src, true);
    const s = await compileSharp(src, false);
    const pins = c.asm.match(/STA \$764F/g)?.length ?? 0;
    check("real_un countdown dispatch, one pin",
        !c.asm.includes("real_un_next")
        && !c.asm.includes("real_bin_next") && pins === 1,
        `(pins ${pins}, compact ${c.sharpBytes}, speed ${s.sharpBytes})`);
}

// Emulator cycle windows for the parameter-offset
// fix: 100 periods at pitch 10 is about 38k cycles
// of tone (the old wrapper ran millions), 4 ticks
// about 83k. Skipped, declared, without the
// emulator checkout or the owner's ROM.
{
    const emulatorDir = Deno.env.get("PC1500_EMULATOR_DIR")
        ?? root + "../pc1500-emulator";
    let Pc1500: (new () => any) | null = null;
    let rom: Uint8Array | null = null;
    try {
        Pc1500 = (await import(emulatorDir + "/src/machine.ts")).Pc1500;
        rom = Deno.readFileSync(
            Deno.env.get("PC1500_ROM")
            ?? emulatorDir + "/rom/PC-1500-A03.BIN");
    } catch { /* declared below */ }
    if (Pc1500 === null || rom === null) {
        console.log("skip beep/wait cycle windows: emulator or ROM absent");
    } else {
        const run = async (src: string) => {
            const built = await compileSharp(src, true);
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
            const start = m.cpu.cycles;
            let steps = 0;
            while (steps < 5000000 && !m.cpu.halted
                && !m.cpu.illegalOpcode) {
                m.stepInstruction();
                steps++;
            }
            if (!m.cpu.halted) throw new Error("did not return");
            return m.cpu.cycles - start;
        };
        const beep = await run(
            `include "lib/sharp.cazz"\nbeep_tone 10 !< 100\nprin "B"\n`);
        check("beep_tone 10/100 cycle window",
            beep > 30000 && beep < 60000, `(${beep} cycles)`);
        const wait = await run(
            `include "lib/sharp.cazz"\nwait_ticks 4\nprin "W"\n`);
        check("wait_ticks 4 cycle window",
            wait > 60000 && wait < 110000, `(${wait} cycles)`);
    }
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
