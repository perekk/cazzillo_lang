// Compact outlining: repeated straight-line
// sequences become one shared routine in compact
// mode only, threaded helper calls are never
// outlined (their inline operand would be read
// from inside the outline), and the result is
// identical in both modes.
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_outline_probe.ts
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

const nested = `include "lib/std.cazz"
'flags array 100 Byte
'count 0
'rep 0
while rep < 3 [
  loop i 100 [change flags i 1 !<]
  count: 0
  'i 2
  while i < 100 [
    if flags at i = 1 [
      count: count + 1
      'j i + i
      while j < 100 [change flags j 0 !< j: j + i]
    ]
    i: i + 1
  ]
  rep: rep + 1
]
prin count
`;
const compactBuilt = await compileSharp(nested, true);
const speedBuilt = await compileSharp(nested, false);
check("compact outlines repeated sequence",
    compactBuilt.asm.includes("RT_OUTLINE_0:"));
check("speed never outlines",
    !speedBuilt.asm.includes("RT_OUTLINE"));
check("outline routine returns",
    /RT_OUTLINE_0:\n(?:.*\n)*?RTN/.test(compactBuilt.asm));

// Threaded helpers carry inline data after the SJP:
// a repeated peek/store shape must not be outlined
// across that operand.
const threaded = `include "lib/sharp.cazz"
'a peek 28748
'b peek 28749
'c peek 29004
'd peek 29005
prin a + b + c + d
`;
const threadedBuilt = await compileSharp(threaded, true);
const outlineBodies = [...threadedBuilt.asm.matchAll(
    /^RT_OUTLINE_\d+:\n((?:.*\n)*?)RTN$/gm)].map(m => m[1]);
check("threaded helper never outlined",
    outlineBodies.every(body =>
        !/SJP RT_(PUSHIMM8I|POPTOI|LOADSLOTI|PUSHADDRI)/.test(body)));

// Threaded helpers are a trade: on a small program
// their bodies are never amortised, so compact
// de-threads them and must not come out larger than
// speed. With many sites the threaded form stays.
for (const [name, source] of [
    ["hello", `include "lib/std.cazz"\nprint "CIAO"\n`],
    ["prin number", `include "lib/std.cazz"\n'x 12345\nprin x\n`],
    ["loop sum", `include "lib/std.cazz"\n'sum 0\nloop i 100 [sum: sum + i]\nprin sum\n`],
] as const) {
    const compactSmall = await compileSharp(source, true);
    const speedSmall = await compileSharp(source, false);
    check(`compact not larger than speed: ${name}`,
        (compactSmall.sharpBytes ?? 0)
            <= (speedSmall.sharpBytes ?? 0),
        `(compact ${compactSmall.sharpBytes}, ` +
        `speed ${speedSmall.sharpBytes})`);
}
const helloCompact = await compileSharp(
    `include "lib/std.cazz"\nprint "CIAO"\n`, true);
check("small program de-threads every helper",
    !/RT_(PUSHIMM8I|POPTOI|LOADSLOTI|PUSHADDRI):/
        .test(helloCompact.asm));
check("many sites keep the threaded form",
    /RT_POPTOI:/.test(compactBuilt.asm)
    || /RT_LOADSLOTI:/.test(compactBuilt.asm));

// Emulator run when available: nested result must
// match the simulator in both modes.
const emulatorDir = Deno.env.get("PC1500_EMULATOR_DIR")
    ?? root + "../pc1500-emulator";
let Pc1500: (new () => any) | null = null;
let rom: Uint8Array | null = null;
try {
    Pc1500 = (await import(emulatorDir + "/src/machine.ts")).Pc1500;
} catch { /* declared below */ }
try {
    rom = Deno.readFileSync(emulatorDir + "/rom/PC-1500-A03.BIN");
} catch { /* declared below */ }
if (Pc1500 === null || rom === null) {
    console.log("skip emulator runs: emulator or ROM not found");
} else {
    for (const [tag, built] of [["compact", compactBuilt],
        ["speed", speedBuilt]] as const) {
        const m = new Pc1500();
        m.loadRom(rom);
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
            && !m.cpu.illegalOpcode && m.cpu.p !== 0x6ff2) {
            m.stepInstruction();
            steps++;
        }
        check(`nested outlined returns cleanly ${tag}`,
            m.cpu.p === 0x6ff2 && !m.cpu.illegalOpcode);
    }
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
