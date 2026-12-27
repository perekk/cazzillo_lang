// VCS target checks: compile the banner example through the
// embedding API, assemble the 4 KB ROM with dasm, and verify
// the subset diagnostics. Run with the test-environment cache:
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/check_vcs.ts
// Stella rendering is checked separately (screenshot harness);
// this script proves compile + ROM shape + subset errors.
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => Deno.readTextFileSync(root + path);
const files: Record<string, string> = {};
for (const name of ["core", "runtime", "vcs"]) {
    files[`/lib/${name}.cazz`] = read(`lib/${name}.cazz`);
}
files["/main.cazz"] = read("examples/vcs/178_VCS_hello.cazz");

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

const { asm } = await compileCazzillo({
    files, entry: "/main.cazz", target: "vcs", logLevel: "quiet",
});
check("banner kernel in asm", asm.includes("STA $0D") && asm.includes("ORG $FFFA"));
// The banner macro is declarative Cazzillo, not a built-up asm
// string: no buffer concatenation, no escaped quotes in the
// library source, and the kernel pokes compile to literal
// LDA #value / STA $0D with the repeat counted in X.
const vcsLib = read("lib/vcs.cazz");
check("banner source has no asm string building",
    !vcsLib.includes("buffer") && !vcsLib.includes('\\"'));
check("banner row counted in X", asm.includes("small counted loop, index in X"));
check("poke known address is LDA/STA",
    asm.includes("poke byte through accumulator to known address $0D"));
// Game-specific kernels live in the game file, not the
// library: Breakout's wall/band must not spill back here.
check("lib has no demo spill", !/breakout|snake|plasma|pong|banner/i.test(vcsLib));
const dir = Deno.makeTempDirSync();
Deno.writeTextFileSync(dir + "/hello.asm", asm);
const dasm = Deno.env.get("DASM") ?? "dasm";
const out = await new Deno.Command(dasm, {
    args: [dir + "/hello.asm", "-f3", "-o" + dir + "/hello.bin"],
    stdout: "piped", stderr: "piped",
}).output();
check("dasm assembles ROM", out.success,
    new TextDecoder().decode(out.stderr).trim());
const rom = Deno.readFileSync(dir + "/hello.bin");
check("ROM is 4096 bytes", rom.length === 4096, `(${rom.length})`);
const vector = rom[4092] | (rom[4093] << 8);
check("reset vector is $F000", vector === 0xf000,
    `($${vector.toString(16)})`);

// Snake/plasma demos, asymmetric playfield band and rom-array
// compile to 4 KB ROMs.
for (const [name, source, marker] of [
    ["snake", read("examples/vcs/180_VCS_snake.cazz"), "vcs_snake_inner"],
    ["plasma", read("examples/vcs/181_VCS_plasma.cazz"), "vcs_plasma_loop"],
    ["breakout", read("examples/vcs/182_VCS_breakout.cazz"), "vcs_breakout_brick"],
    ["sound", `include "lib/vcs.cazz"
'snd 0 !<
'snd1 0 !<
sound0 4 12 8
sound1 8 20 12
beep0 snd 12 6
boom1 snd1 18
laser0 snd 20 10
sound0-tick snd
sound1-tick snd1
sound0-off
sound1-off
`, "STA $15"],
    ["rom-array", `include "lib/vcs.cazz"
'colori rom-array Byte [14 46 72 98]
'idx 2 !<
'c colori at idx
bg-color c
playfield-color colori at 1
player0-color 72
player1-color idx + 68
ball-color 14
'last 0 !<
foreach colori 'i' 'v' [last: v]
forval colori 'v' '[last: v]
'len colori #
bg-color last
`, "colori_table"],
    ["dsl", `include "lib/vcs.cazz"
'joy 0 !<
'score 0 !<
'ballx 78 !<
'bally 66 !<
'y0 60 !<
tia-setup '[
  playfield-reflect true
  playfield-priority true
  ball-width 4
  player0-width 2
  missile0-width 8
  player1-width 1
  missile1-width 4
  missile1-hide
  ball-show
]
joy: read-joy0
if [joy0-up? joy] and y0 > 1 [y0: y0 - 2]
if joy0-down [y0: y0 + 2]
if joy0-fire? joy [inc-wrap score 10]
if joy1-fire [inc-wrap score 10]
if overlap ballx bally 4 4 16 y0 4 16 [ball-show]
missile0-show
missile1-show
ball-hide
`, "STA $0A"],
    // SByte/SNumber are accepted on the VCS: they ride the
    // same classic cell as Byte/Number, statements fall back
    // to the classic path; a signed divide by a literal
    // folds or inlines its sign fixup, so no SDIV16 body
    // is pulled in (the marker is the bg-color store).
    // SLong/2Long/S2Long are refused by name below: their
    // values and runtime do not fit the 128-byte RAM budget
    // beside a kernel.
    ["signed-narrow", `include "lib/vcs.cazz"
'x [peek SWCHA] !sn - 7 !sn / 2
'y -5 !sb + 20
if x < 0 [bg-color 14]
bg-color [y + x] !<
'c 0 !<
if -16 !sn shr 2 = -4 !sn [inc c]
bg-color c + 66
`, "STA $09"],
    ["custom-band", `include "lib/vcs.cazz"
'custom-band :['height Number '[ wsync-lines {height} ] ]
game '[ ] '[
  custom-band 100
  blank-band 92 0
]
`, "STA $02"],
    ["playfield-asym", `include "lib/vcs.cazz"
playfield-asym 'maze' '[
  "#......................................#"
  "#..####..####..####..####..####..####..#"
]
game '[ ] '[
  playfield-asym-band 192 'maze' 14
]
`, "maze_l0"],
] as const) {
    const compiled = await compileCazzillo({
        files: { ...files, "/main.cazz": source },
        entry: "/main.cazz", target: "vcs", logLevel: "quiet",
    });
    check(`${name} kernel in asm`, compiled.asm.includes(marker));
    Deno.writeTextFileSync(dir + `/${name}.asm`, compiled.asm);
    const assembled = await new Deno.Command(dasm, {
        args: [dir + `/${name}.asm`, "-f3", "-o" + dir + `/${name}.bin`],
        stdout: "piped", stderr: "piped",
    }).output();
    check(`${name} dasm assembles ROM`, assembled.success,
        new TextDecoder().decode(assembled.stderr).trim());
    const size = Deno.readFileSync(dir + `/${name}.bin`).length;
    check(`${name} ROM is 4096 bytes`, size === 4096, `(${size})`);
}

for (const [name, source] of [
    ["print rejected", 'include "lib/vcs.cazz"\nprint 42\n'],
    ["Long rejected", "'x 70000 !l\n"],
    ["array rejected", "'a array 4 Byte\n"],
    ["banner too long",
        read("examples/vcs/178_VCS_hello.cazz")
            .replaceAll('banner "CAZZILLO"', 'banner "CAZZILLOCAZZILLO"')],
    ["playfield-asym too wide",
        'include "lib/vcs.cazz"\nplayfield-asym \'maze\' \'[\n  "' +
        "#".repeat(41) + '"\n]\n'],
    ["snake-band height rejected",
        read("examples/vcs/180_VCS_snake.cazz")
            .replace("snake-band 121", "snake-band 120")
            .replace("blank-band 39", "blank-band 40")],
    ["pong-field-band height rejected",
        read("examples/vcs/179_VCS_pong.cazz")
            .replace("pong-field-band 136", "pong-field-band 17")
            .replace("blank-band 24", "blank-band 143")],
    ["breakout-band height rejected",
        read("examples/vcs/182_VCS_breakout.cazz")
            .replace("breakout-band 132", "breakout-band 63")
            .replace("blank-band 24", "blank-band 97")],
    ["score-band height rejected", `include "lib/vcs.cazz"
'score0 0 !<
'score1 0 !<
game '[ ] '[
  score-band 23 score0 score1
  blank-band 169 0
]
`],
    ["band height zero rejected", `include "lib/vcs.cazz"
game '[ ] '[
  blank-band 0 0
  blank-band 192 0
]
`],
    ["band height over 192 rejected", `include "lib/vcs.cazz"
game '[ ] '[
  blank-band 193 0
]
`],
    ["band total not 192 rejected", `include "lib/vcs.cazz"
game '[ ] '[
  blank-band 191 0
]
`],
    ["sprite bad char rejected",
        "include \"lib/vcs.cazz\"\nsprite 's' '[\n  \"#x#\"\n]\n"],
    ["playfield bad char rejected",
        "include \"lib/vcs.cazz\"\nplayfield 'p' '[\n  \"#x#\"\n]\n"],
    ["rom-array empty rejected",
        "include \"lib/vcs.cazz\"\n'colori rom-array Byte []\n"],
    ["rom-array value rejected",
        "include \"lib/vcs.cazz\"\n'colori rom-array Byte [14 256]\n"],
    ["rom-array type rejected",
        "include \"lib/vcs.cazz\"\n'colori rom-array Number [14 46]\n"],
    ["rom-array change rejected",
        "include \"lib/vcs.cazz\"\n'colori rom-array Byte [14 46]\nchange colori 0 9 !<\n"],
    ["foreach heap array rejected",
        "include \"lib/vcs.cazz\"\n'a array 4 Byte\nforeach a 'i' 'v' [bg-color v]\n"],
    ["tia-setup unknown option rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[ball-widt 4]\n"],
    ["tia-setup bad width rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[ball-width 3]\n"],
    ["tia-setup bad player width rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[player0-width 8]\n"],
    ["tia-setup duplicate rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[ball-width 4 ball-width 2]\n"],
    ["tia-setup show/hide duplicate rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[ball-show ball-hide]\n"],
    ["tia-setup missing value rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[ball-width]\n"],
    ["tia-setup bad bool rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[playfield-reflect yes]\n"],
    ["tia-setup empty rejected",
        "include \"lib/vcs.cazz\"\ntia-setup '[]\n"],
] as const) {
    let rejected = false;
    try {
        await compileCazzillo({
            files: { ...files, "/main.cazz": source },
            entry: "/main.cazz", target: "vcs", logLevel: "quiet",
        });
    } catch {
        rejected = true;
    }
    check(name, rejected);
}

// Wide signed/64-bit types are refused by name, with the
// type in the message, never silently miscompiled.
for (const [name, source, named] of [
    ["SLong rejected by name", "'x -70000 !sl\n", "SLong"],
    ["2Long rejected by name", "'x 70000 !2l\n", "2Long"],
    ["S2Long rejected by name", "'x -70000 !s2l\n", "S2Long"],
] as const) {
    let message = "";
    try {
        await compileCazzillo({
            files: { ...files, "/main.cazz": source },
            entry: "/main.cazz", target: "vcs", logLevel: "quiet",
        });
    } catch (e) {
        message = String(e);
    }
    check(name, message.includes(named), message.slice(0, 120));
}

if (failures > 0) {
    console.log(`${failures} VCS check(s) failed`);
    Deno.exit(1);
}
console.log("all VCS checks passed");
