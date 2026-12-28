// Native Amiga checks (docs/amiga-plan.md, stages
// 1-4): compile curated programs for target "amiga",
// assemble with vasmm68k_mot, wrap the bootable ADF,
// boot FS-UAE headless under Xvfb (A500, 512K chip,
// no slow/fast RAM, built-in AROS ROM -- no Kickstart
// anywhere) and read the printed text back from
// screenshots by glyph-matching: the 40x32 character
// grid is sampled at the calibrated display transform
// and each cell matched against AMIGA_FONT, the same
// table the runtime draws with. That is deterministic
// (no OCR) and verifies the actual pixels. The
// decoded text is compared with the simulator (or a
// declared expected output where the 32-bit Number
// width differs by design). Polling, never a fixed
// sleep: AROS cold boot is slow and variable, so each
// case polls screenshots until the completion signal
// (dark green background, painted at exit-by-halt)
// and the expected text appear, or a generous timeout
// expires and the last screenshot is kept as failure
// evidence. Refusals are checked too: forms outside
// the covered set must fail with a clear "not yet
// supported on amiga" diagnostic naming the stage.
// Run with both environment caches:
//   . ~/workspace/cazzillo-test-env/setup.sh
//   . ~/workspace/cazzillo-amiga-env/setup.sh
//   deno run --allow-all tests/check_amiga.ts
import { compileCazzillo } from "../cazz.ts";
import { AMIGA_FONT, parseAmigaHunk, wrapAmigaAdf, wrapAmigaDosAdf } from "../src/m68k.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => Deno.readTextFileSync(root + path);

const libFiles: Record<string, string> = {};
for (const entry of Deno.readDirSync(root + "lib")) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`/lib/${entry.name}`] = read(`lib/${entry.name}`);
    }
}

let failures = 0;
let checks = 0;
// CHECK_AMIGA_ONLY=<substring> re-runs only the named
// cases (each boot is about 14 s); the full gate runs
// without it.
const only = Deno.env.get("CHECK_AMIGA_ONLY") ?? "";
const wanted = (name: string) => only === "" || name.includes(only);
const check = (name: string, ok: boolean, detail = "") => {
    checks++;
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

const decoder = new TextDecoder();
const dir = Deno.makeTempDirSync({ prefix: "check_amiga_" });
let caseIndex = 0;

const VASM = Deno.env.get("VASM") ?? "";
const FS_UAE = Deno.env.get("FS_UAE") ?? "";
if (VASM === "" || FS_UAE === "") {
    console.error(
        "check_amiga: VASM/FS_UAE not set; source " +
        "~/workspace/cazzillo-amiga-env/setup.sh first");
    Deno.exit(1);
}

async function runCommand(
    cmd: string, args: string[], cwd?: string,
    env?: Record<string, string>,
) {
    const out = await new Deno.Command(cmd, {
        args, cwd, env, stdout: "piped", stderr: "piped",
    }).output();
    return {
        success: out.success,
        code: out.code,
        stdout: out.stdout,
        stderr: decoder.decode(out.stderr),
    };
}

// Compile one program for amiga, assemble the image
// with vasm and wrap the ADF. Returns the paths and
// the asm text; throws with the failing step named.
async function compileToAdf(source: string) {
    const id = caseIndex++;
    const files = { ...libFiles, "/main.cazz": source };
    const { asm } = await compileCazzillo({
        files, entry: "/main.cazz", target: "amiga", logLevel: "quiet",
    });
    const asmPath = `${dir}/case${id}.asm`;
    const binPath = `${dir}/case${id}.bin`;
    const adfPath = `${dir}/case${id}.adf`;
    Deno.writeTextFileSync(asmPath, asm);
    const assembled = await runCommand(VASM,
        ["-Fbin", "-m68000", "-o", binPath, asmPath]);
    if (!assembled.success) {
        throw new Error(`vasm failed: ${assembled.stderr}`);
    }
    const image = Deno.readFileSync(binPath);
    Deno.writeFileSync(adfPath, wrapAmigaAdf(image));
    return { asm, asmPath, binPath, adfPath, imageSize: image.length };
}

// Simulator output for the same source, through the
// CLI (the simulator predicts the C64: Number is 16
// bit there, so width-dependent cases declare their
// expected output instead of comparing).
async function simulatorOutput(source: string): Promise<string> {
    const id = caseIndex++;
    const path = `${dir}/sim${id}.cazz`;
    Deno.writeTextFileSync(path, source);
    const ran = await runCommand(Deno.execPath(),
        ["run", "--allow-all", root + "cazz.ts", "sim", path, "--quiet"], root);
    if (!ran.success) throw new Error(`simulator failed: ${ran.stderr}`);
    return decoder.decode(ran.stdout);
}

// The screen a text output produces: 40 columns with
// wrapping, 32 rows with scrolling, LF newline, CR
// carriage return, other control bytes as spaces --
// the runtime's declared screen semantics. Trailing
// blank rows and trailing spaces are dropped, as the
// glyph readout cannot distinguish them from nothing.
function screenOf(text: string): string[] {
    const rows: string[][] = [Array(40).fill(" ")];
    let x = 0;
    let y = 0;
    for (const ch of text) {
        const code = ch.charCodeAt(0);
        if (code === 10) {
            x = 0;
            y++;
        } else if (code === 13) {
            x = 0;
        } else {
            while (rows.length <= y) rows.push(Array(40).fill(" "));
            rows[y][x] = code >= 32 && code <= 126 ? ch : " ";
            x++;
            if (x === 40) {
                x = 0;
                y++;
            }
        }
    }
    // The cursor row after a final newline is a real
    // screen row: with more than 32 lines of output it
    // pushes the oldest line off the top, exactly as
    // the runtime scroll does.
    while (rows.length <= y) rows.push(Array(40).fill(" "));
    const lines = rows.slice(-32).map(row => row.join("").trimEnd());
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
}

// ---------------------------------------------------------------------------
// Emulator: one Xvfb for the whole run, one FS-UAE per
// case, screenshots polled with ffmpeg x11grab.
// ---------------------------------------------------------------------------

const display = `:${100 + (Deno.pid % 50)}`;
const homeDir = `${dir}/home`;
Deno.mkdirSync(homeDir, { recursive: true });
const emuEnv: Record<string, string> = {
    ...Deno.env.toObject(),
    HOME: homeDir,
    DISPLAY: display,
    SDL_AUDIODRIVER: "dummy",
    XDG_RUNTIME_DIR: Deno.env.get("XDG_RUNTIME_DIR") ?? "/tmp",
    // FS-UAE's extracted libmpeg2 sits beside the binary
    // in the cache; make the harness work even when the
    // caller's LD_LIBRARY_PATH did not come from setup.sh.
    LD_LIBRARY_PATH:
        FS_UAE.replace(/\/usr\/bin\/fs-uae$/, "/usr/lib/x86_64-linux-gnu")
        + (Deno.env.get("LD_LIBRARY_PATH")
            ? ":" + Deno.env.get("LD_LIBRARY_PATH") : ""),
};

const xvfb = new Deno.Command("Xvfb", {
    args: [display, "-screen", "0", "1024x768x24"],
    stdout: "null", stderr: "null",
}).spawn();
await new Promise(resolve => setTimeout(resolve, 1000));

// Screenshot geometry, calibrated on the stage-1
// hello screenshot (known text at row 0, zero sampling
// errors): with an 800x600 FS-UAE window at (112,84)
// in a 1024x768 Xvfb, Amiga pixel (x,y) of the
// 320x256 display window lands at screenshot
// (156 + 2.22*(x+0.5), 99 + 2.22*(y+0.5)). The decode
// searches a few pixels around that origin and keeps
// the transform whose cells match the font best, so
// small window-placement differences cannot silently
// garble the readout.
const SCREEN_X0 = 156;
const SCREEN_Y0 = 99;
const SCREEN_SCALE = 2.22;

type Screenshot = { rgb: Uint8Array, width: number, height: number };

async function screenshot(path: string): Promise<Screenshot | undefined> {
    const shot = await runCommand("ffmpeg", [
        "-y", "-loglevel", "error", "-f", "x11grab",
        "-video_size", "1024x768", "-i", display,
        "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", path,
    ], undefined, emuEnv);
    if (!shot.success) return undefined;
    const rgb = Deno.readFileSync(path);
    if (rgb.length < 1024 * 768 * 3) return undefined;
    return { rgb, width: 1024, height: 768 };
}

function luminance(shot: Screenshot, x: number, y: number): number {
    const i = (y * shot.width + x) * 3;
    return (shot.rgb[i] + shot.rgb[i + 1] + shot.rgb[i + 2]) / 3;
}

// The completion signal: exit-by-halt paints the
// background dark green ($020, about RGB 0,34,0). A
// large green area means the program finished (or
// trapped red, which the text comparison then fails).
function finished(shot: Screenshot): boolean {
    let green = 0;
    for (let y = 100; y < 680; y += 4) {
        for (let x = 140; x < 890; x += 4) {
            const i = (y * shot.width + x) * 3;
            if (shot.rgb[i] < 20 && shot.rgb[i + 1] > 20
                && shot.rgb[i + 1] < 80 && shot.rgb[i + 2] < 20) {
                green++;
            }
        }
    }
    return green > 2000;
}

// The trap signal: error/bounds/arena traps paint the
// background red ($F00) and halt, the visible failure
// the plan declares. Same area test, red channel.
function trapped(shot: Screenshot): boolean {
    let red = 0;
    for (let y = 100; y < 680; y += 4) {
        for (let x = 140; x < 890; x += 4) {
            const i = (y * shot.width + x) * 3;
            if (shot.rgb[i] > 150 && shot.rgb[i + 1] < 60
                && shot.rgb[i + 2] < 60) {
                red++;
            }
        }
    }
    return red > 2000;
}

// Font glyphs as two 32-bit masks (rows 0-3, rows
// 4-7) for fast Hamming distance in the decode.
const FONT_MASKS: { hi: number, lo: number }[] = AMIGA_FONT.map(glyph => ({
    hi: (glyph[0] << 24) | (glyph[1] << 16) | (glyph[2] << 8) | glyph[3],
    lo: (glyph[4] << 24) | (glyph[5] << 16) | (glyph[6] << 8) | glyph[7],
}));

function popcount32(value: number): number {
    let v = value >>> 0;
    v = v - ((v >> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >> 2) & 0x33333333);
    return (((v + (v >> 4)) & 0x0f0f0f0f) * 0x01010101) >> 24;
}

// Decode the 40x32 grid at one transform: each cell's
// 64 sampled pixels against every font glyph, nearest
// by Hamming distance. Returns the lines and the
// total distance (0 is a pixel-perfect readout).
function decodeAt(
    shot: Screenshot, x0: number, y0: number,
    scale: number = SCREEN_SCALE,
): { lines: string[], distance: number } {
    const lines: string[] = [];
    let distance = 0;
    for (let row = 0; row < 32; row++) {
        let line = "";
        for (let col = 0; col < 40; col++) {
            let hi = 0;
            let lo = 0;
            for (let gy = 0; gy < 8; gy++) {
                let bits = 0;
                for (let gx = 0; gx < 8; gx++) {
                    const sx = Math.floor(
                        x0 + scale * (col * 8 + gx + 0.5));
                    const sy = Math.floor(
                        y0 + scale * (row * 8 + gy + 0.5));
                    bits = (bits << 1)
                        | (luminance(shot, sx, sy) > 128 ? 1 : 0);
                }
                if (gy < 4) hi = (hi << 8) | bits;
                else lo = (lo << 8) | bits;
            }
            let bestChar = " ";
            let bestDist = 65;
            for (let code = 32; code <= 126; code++) {
                const glyph = FONT_MASKS[code - 32];
                const dist = popcount32(hi ^ glyph.hi)
                    + popcount32(lo ^ glyph.lo);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestChar = String.fromCharCode(code);
                    if (dist === 0) break;
                }
            }
            distance += bestDist;
            line += bestChar;
        }
        lines.push(line.trimEnd());
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return { lines, distance };
}

function decode(shot: Screenshot): { lines: string[], distance: number } {
    let best = decodeAt(shot, SCREEN_X0, SCREEN_Y0);
    if (best.distance === 0) return best;
    for (const scale of [2.20, 2.21, 2.22, 2.2222, 2.23, 2.24]) {
        for (let dy = -3; dy <= 3; dy++) {
            for (let dx = -3; dx <= 3; dx++) {
                const candidate = decodeAt(
                    shot, SCREEN_X0 + dx, SCREEN_Y0 + dy, scale);
                if (candidate.distance < best.distance) best = candidate;
                if (best.distance === 0) return best;
            }
        }
    }
    return best;
}

const sameLines = (a: string[], b: string[]) =>
    a.length === b.length && a.every((line, i) => line === b[i]);

// Boot one ADF and poll until the expected screen is
// decoded exactly (distance 0) after the completion
// signal, or the timeout expires. Returns the last
// decoded lines and how long the boot took.
async function bootAndRead(
    adfPath: string, expected: string[], timeoutMs = 90000,
    signal: "green" | "red" = "green",
): Promise<{ lines: string[], distance: number, seconds: number }> {
    const id = caseIndex++;
    const configPath = `${dir}/case${id}.fs-uae`;
    Deno.writeTextFileSync(configPath, [
        "[fs-uae]",
        "amiga_model = A500",
        "chip_memory = 512",
        "slow_memory = 0",
        "fast_memory = 0",
        `floppy_drive_0 = ${adfPath}`,
        "floppy_drive_speed = 800",
        "video_format = pal",
        "window_width = 800",
        "window_height = 600",
        "window_x = 112",
        "window_y = 84",
        "fullscreen = 0",
        "",
    ].join("\n"));
    const shotPath = `${dir}/case${id}.rgb`;
    const uae = new Deno.Command(FS_UAE, {
        args: [configPath], env: emuEnv,
        stdout: "null", stderr: "null",
    }).spawn();
    const start = Date.now();
    let last = { lines: [] as string[], distance: -1 };
    let stablePolls = 0;
    try {
        while (Date.now() - start < timeoutMs) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            const shot = await screenshot(shotPath);
            if (shot === undefined
                || !(signal === "red" ? trapped(shot) : finished(shot))) {
                continue;
            }
            const decoded = decode(shot);
            // The text is final once the halt signal is
            // up (printing finished before the green),
            // so a readout stable over three polls is
            // the result, right or wrong: do not burn
            // the whole timeout on a wrong screen.
            stablePolls = sameLines(decoded.lines, last.lines)
                && decoded.distance === last.distance
                ? stablePolls + 1 : 0;
            last = decoded;
            if (last.distance === 0 && sameLines(last.lines, expected)) {
                break;
            }
            if (stablePolls >= 2) break;
        }
    } finally {
        try { uae.kill("SIGKILL"); } catch { /* already gone */ }
        await uae.status.catch(() => undefined);
    }
    return { ...last, seconds: (Date.now() - start) / 1000 };
}

// Boot a demo ADF (it never exits) and poll
// screenshots until the expected colours are on
// screen: the magenta sprite, saturated rasterbar
// bands and white bitplane stripes. Counts are over
// the display area; thresholds are far below what
// the demo draws, so the animation phase cannot
// flake the check.
async function bootAndCheckDemo(
    adfPath: string, timeoutMs = 90000,
): Promise<{ magenta: number, saturated: number, white: number, seconds: number }> {
    const id = caseIndex++;
    const configPath = `${dir}/case${id}.fs-uae`;
    Deno.writeTextFileSync(configPath, [
        "[fs-uae]",
        "amiga_model = A500",
        "chip_memory = 512",
        "slow_memory = 0",
        "fast_memory = 0",
        `floppy_drive_0 = ${adfPath}`,
        "floppy_drive_speed = 800",
        "video_format = pal",
        "window_width = 800",
        "window_height = 600",
        "window_x = 112",
        "window_y = 84",
        "fullscreen = 0",
        "",
    ].join("\n"));
    const shotPath = `${dir}/case${id}.rgb`;
    const uae = new Deno.Command(FS_UAE, {
        args: [configPath], env: emuEnv,
        stdout: "null", stderr: "null",
    }).spawn();
    const start = Date.now();
    let counts = { magenta: 0, saturated: 0, white: 0 };
    try {
        while (Date.now() - start < timeoutMs) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            const shot = await screenshot(shotPath);
            if (shot === undefined) continue;
            counts = { magenta: 0, saturated: 0, white: 0 };
            for (let y = 100; y < 680; y += 2) {
                for (let x = 140; x < 890; x += 2) {
                    const i = (y * shot.width + x) * 3;
                    const r = shot.rgb[i];
                    const g = shot.rgb[i + 1];
                    const b = shot.rgb[i + 2];
                    if (r > 150 && g < 80 && b > 150) counts.magenta++;
                    if (Math.max(r, g, b) > 150
                        && Math.min(r, g, b) < 80) counts.saturated++;
                    if (r > 200 && g > 200 && b > 200) counts.white++;
                }
            }
            if (counts.magenta > 20 && counts.saturated > 5000
                && counts.white > 1000) {
                break;
            }
        }
    } finally {
        try { uae.kill("SIGKILL"); } catch { /* already gone */ }
        await uae.status.catch(() => undefined);
    }
    return { ...counts, seconds: (Date.now() - start) / 1000 };
}

async function checkAgainstSimulator(name: string, source: string) {
    if (!wanted(name)) return undefined;
    try {
        const built = await compileToAdf(source);
        const expected = screenOf(await simulatorOutput(source));
        const got = await bootAndRead(built.adfPath, expected);
        check(name,
            got.distance === 0 && sameLines(got.lines, expected),
            `(boot ${got.seconds.toFixed(0)}s, image ${built.imageSize}B, distance ${got.distance}, ` +
            `screen ${JSON.stringify(got.lines)}, expected ${JSON.stringify(expected)})`);
        return built;
    } catch (e) {
        check(name, false, `(${(e as Error).message})`);
        return undefined;
    }
}

async function checkExpected(name: string, source: string, expectedText: string) {
    if (!wanted(name)) return undefined;
    try {
        const built = await compileToAdf(source);
        const expected = screenOf(expectedText);
        const got = await bootAndRead(built.adfPath, expected);
        check(name,
            got.distance === 0 && sameLines(got.lines, expected),
            `(boot ${got.seconds.toFixed(0)}s, image ${built.imageSize}B, distance ${got.distance}, ` +
            `screen ${JSON.stringify(got.lines)}, expected ${JSON.stringify(expected)})`);
        return built;
    } catch (e) {
        check(name, false, `(${(e as Error).message})`);
        return undefined;
    }
}

// A program that must trap: red background, message
// on the text screen, halt -- never silent corruption
// and never the green completion signal.
async function checkTrap(name: string, source: string, expectedText: string) {
    if (!wanted(name)) return undefined;
    try {
        const built = await compileToAdf(source);
        const expected = screenOf(expectedText);
        const got = await bootAndRead(built.adfPath, expected, 90000, "red");
        check(name,
            got.distance === 0 && sameLines(got.lines, expected),
            `(boot ${got.seconds.toFixed(0)}s, distance ${got.distance}, ` +
            `screen ${JSON.stringify(got.lines)}, expected ${JSON.stringify(expected)})`);
        return built;
    } catch (e) {
        check(name, false, `(${(e as Error).message})`);
        return undefined;
    }
}

async function checkRefusal(
    name: string, source: string, needle: string,
    amigaDos = false,
) {
    if (!wanted(name)) return;
    try {
        await compileCazzillo({
            files: { ...libFiles, "/main.cazz": source },
            entry: "/main.cazz", target: "amiga", logLevel: "quiet",
            amigaDos,
        });
        check(name, false, "(compiled, expected refusal)");
    } catch (e) {
        const diagnostics = (e as { diagnostics?: { message: string }[] })
            .diagnostics ?? [];
        const text = diagnostics.map(d => d.message).join("\n")
            || (e as Error).message;
        check(name, text.includes(needle), `(${text.split("\n")[0]})`);
    }
}

// ---------------------------------------------------------------------------
// Stage 1: straight-line code, print on the runtime
// text screen, compared with the simulator.
// ---------------------------------------------------------------------------

const hello = await checkAgainstSimulator("hello print", `
include "lib/core.cazz"
print "CIAO AMIGA"
print 2 + 3 * 4
print 200 !<
print 70000 !l
prin "CAZ"
print "ZILLO"
`);

if (hello !== undefined) {
    const adf = Deno.readFileSync(hello.adfPath);
    check("ADF is 901120 bytes with DOS bootblock",
        adf.length === 901120
        && decoder.decode(adf.slice(0, 3)) === "DOS",
        `(${adf.length} bytes)`);
    check("asm is vasm Motorola at $20000",
        hello.asm.includes("org $20000")
        && hello.asm.includes("__cazz_print_value"));
}

// Direct recursion (example 189): per-activation frames
// make the self calls reentrant on the 68000 as on x86.
await checkAgainstSimulator("recursion 189",
    read("examples/core/189_recursion.cazz"));

// Arithmetic that reaches the emitters at runtime
// (a string length divisor does not fold), Byte wrap,
// Long multiply/divide helpers, comparisons, casts.
await checkAgainstSimulator("arithmetic runtime", `
include "lib/core.cazz"
print 60000 / "ABC" #
print 60000 % "ABC" #
print 70000 !l / "ABC" #
print [70000 !l / "ABC" #] * 70000 !l
print [1000 / "ABC" #] * 3
print [1000 / "ABC" #] + 1
print [1000 / "ABC" #] - 300
print [1000 / "ABC" #] < 400
print [1000 / "ABC" #] = 333
print [1000 / "ABC" #] >= 334
print [1000 / "ABC" #] !<
print [1000 / "ABC" #] !< + 100 !<
print [1000 / "ABC" #] !bool
print 100 !l / 0
print 100 !l % 0
`);

// prin/nl/emit/bool/empty string, wrapping past 40
// columns.
await checkAgainstSimulator("prin nl emit wrap", `
include "lib/core.cazz"
prin "A"
prin 1
print "B"
nl
print ""
emit 65 !<
emit 66 !<
emit 10 !<
print true
print false
print "0123456789ABCDEFGHIJ0123456789ABCDEFGHIJXYZ"
`);

// 32-bit Number width: these differ from the
// simulator (16 bit) by design and declare the amiga
// result. Number and Long coincide in width here.
await checkExpected("number is 32 bit", `
include "lib/core.cazz"
print 65535 + 1
print 0 - 1
print 7 / 0
print 7 % 0
print -1
print [70000 !l] !n
print 4000000000 !l + 1000000000 !l
`, "65536\n4294967295\n4294967295\n7\n4294967295\n70000\n705032704\n");

// An empty program: no print code, completion signal
// only, blank screen.
await checkExpected("empty program", `
include "lib/core.cazz"
`, "");

// ---------------------------------------------------------------------------
// Stage 2: variables, frames, functions, capture,
// scalar control flow, logic, bitwise, naked and
// inline asm, compared with the simulator.
// ---------------------------------------------------------------------------

// Variables: globals, block locals with shadowing,
// string and Byte variables, assignment, inc/dec,
// drop of every scalar class.
await checkAgainstSimulator("variables and shadowing", `
include "lib/core.cazz"
'x 5
's "CAZZ"
'b 250 !<
x: x + 1
inc x
dec x
inc b
print x
print s
print b
s: "ILLO"
print s
[
    'x 99
    print x
    x: x + 1
    print x
]
print x
drop 42
drop 1 !<
drop true
drop "x"
drop 7 !l
print "done"
`);

// Functions: typed parameters, overloads, infix and
// postfix definitions, early return, void functions,
// string parameter and return, parameters past d0-d3
// on the stack, a String pair straddling the
// register/stack boundary, nested calls in arguments.
await checkAgainstSimulator("functions and stack parameters", `
include "lib/core.cazz"
'f :['v Number 'w Byte v + w]
print f 41 1 !<
'ov :['v Number v + 1]
'ov :['v Byte v + 2 !<]
print ov 10
print ov 10 !<
'neg :[postfix 'n Number 100 - n]
print [5 neg]
'dbl :[infix priority 70 'a Number 'b Number a * b]
print [6 dbl 7]
'early :['n Number if n < 100 [return n + 1] 999]
print early 41
print early 200
'echo :['msg String msg]
print echo "CAZZILLO"
'many :['a Number 'b Number 'c Number 'd Number 'e Number 'f2 Number a + b + c + d + e + f2]
print many 1 2 3 4 5 6
'straddle :['a Number 'b Number 'c Number 'msg String 'z Number
    prin msg
    print a + b + c + z]
straddle 1 2 3 "SUM=" 100
'add2 :['a Number 'b Number a + b]
print add2 [add2 10 20] [add2 1 2]
`);

// Nested functions with lexical capture: reading and
// assigning the enclosing activation's variables,
// shadowing, reentrant activations of the same
// function (direct self-reference is not in the
// language; frames are per-activation regardless).
await checkAgainstSimulator("capture and reentrancy", `
include "lib/core.cazz"
'x 7
'h :['n Number
    'inner :['m Number m + n + x]
    inner 10]
print h 100
'counter 0
'bump :[counter: counter + 1 counter]
print bump
print bump
print counter
'make :['base Number
    'add :['v Number base: base + v base]
    print add 1
    print add 2]
make 100
make 200
'inc1 :['n Number n + 1]
print inc1 [inc1 [inc1 10]]
'outer :['a Number
    'mid :['b Number
        'inner :['c Number a + b + c]
        inner 3]
    mid 20]
print outer 100
`);

// Scalar control flow: if/either/while, short-circuit
// and/or with an observable side effect, not, bitwise
// words and shifts inside the simulator's width.
await checkAgainstSimulator("scalar control flow", `
include "lib/core.cazz"
'i 0
'sum 0
while i < 10 [
    inc i
    sum: sum + i
]
print sum
print either sum = 55 [111] [222]
if sum > 100 [print "big"]
'side :[print "side" true]
print [false and side]
print [true or side]
print [true and side]
print [false or side]
print true !
print 6 band 3
print 6 bor 3
print 6 bxor 3
print bnot [0 !<]
print 1 shl 8
print 256 shr 8
print 200 !< band 15 !<
`);

// Shifts at the 32-bit width differ from the
// simulator (16 bit) by design.
await checkExpected("shifts at 32-bit width", `
include "lib/core.cazz"
'x 1
print x shl 31
print x shl 32
print 8 shr 100
'y 0 - 1
print y shr 1
`, "2147483648\n0\n0\n2147483647\n");

// A recursive naked function (the body calls itself,
// each activation on the hardware stack; the sim
// clause gives the simulator the same definition), a
// naked stack parameter at 4(sp), stack alignment at
// call sites, and inline asm with typed inputs.
await checkAgainstSimulator("naked recursion and stack parameter", `
include "lib/core.cazz"
'fact :[ naked 'n Number
    asm Number [
        "cmpi.l #1,d0"
        "bhi fact_rec_@"
        "moveq #1,d0"
        "rts"
        "fact_rec_@:"
        "move.l d0,-(sp)"
        "subq.l #1,d0"
        "JSR fact"
        "move.l (sp)+,d1"
        "mulu.w d1,d0"
        "rts"
    ]
    sim '[ either n <= 1 [1] [n * fact [n - 1]] ] ]
print fact 8
'sum5 :[ naked 'a Number 'b Number 'c Number 'd Number 'e Number
    asm Number [
        "add.l d1,d0"
        "add.l d2,d0"
        "add.l d3,d0"
        "add.l 4(sp),d0"
        "rts"
    ]
    sim '[ a + b + c + d + e ] ]
print sum5 1 2 3 4 100
'aligncheck :[ naked
    asm Number [
        "move.l sp,d0"
        "andi.l #3,d0"
        "rts"
    ]
    sim '[ 0 ] ]
print aligncheck
'f :['n Number n + aligncheck]
print f 100
`);

await checkExpected("inline asm with inputs", `
include "lib/core.cazz"
'addasm :['a Number 'b Number
    asm Number [
        "add.l d1,d0"
    ] a b]
print addasm 40 2
'chipbase :[asm Number [
        "move.l a6,d0"
    ]]
print chipbase
`, "42\n14675968\n"); // $dff000, the a6 custom-chip base

// Curated examples the backend now covers, each
// compared with the simulator.
for (const example of [
    "core/02_vars", "core/04_if", "core/06_while", "core/07_context",
    "core/18_func", "core/38_logical_operators",
]) {
    await checkAgainstSimulator(`example ${example}`,
        read(`examples/${example}.cazz`));
}

// ---------------------------------------------------------------------------
// Stage 3: arrays, structs, strings, foreach,
// composite print, poke/peek, error, profile/time,
// compared with the simulator where the output is
// deterministic and width-independent.
// ---------------------------------------------------------------------------

await checkAgainstSimulator("arrays foreach rom-array", `
include "lib/core.cazz"
'nums array [10 20 30]
print nums
print nums #
print nums at 1
change nums 1 99
print nums
'sized array 3 Number
print sized
change sized 2 7
foreach sized 'i' 'v' [
    prin i
    prin ":"
    print v
]
'total 0
'v 0
forval nums 'v' '[total: total + v]
print total
'rom rom-array Byte [14 46 72]
print rom
print rom at 2
print rom #
foreach rom '_' 'b' [
    prin b
    prin " "
]
print ""
'rows array [array [1 2] array [3 4]]
print rows
print [rows at 1] at 0
change rows 0 array [9 9]
print rows
'bytes array [200 !< 100 !<]
print bytes
print [bytes at 0] + 100 !<
'empty array 0 Number
print empty
print empty #
zero-array nums
print nums
'big array 300 Number
'i 0
while i < 300 [
    change big i 1
    inc i
]
'sum 0
foreach big '_' 'v' [
    sum: sum + v
]
print sum
`);

await checkAgainstSimulator("structs and composite print", `
include "lib/core.cazz"
struct Coord [
    'x Number
    'y Byte
]
struct Point [
    'label String
    'loc Coord
    'tags array Number
]
'p new Point [
    'label "P1"
    'loc new Coord [
        'x 1
        'y 2 !<
    ]
    'tags array [7 8]
]
print p
prin p -> label
prin " "
print [p -> loc] -> x
p -> label: "P2"
'c p -> loc
inc c -> x
print c
'missing new Coord [
    'x 5
]
print missing
'pts array [p new Point [
    'label "P3"
    'loc new Coord [
        'x 3
        'y 4 !<
    ]
    'tags array [9]
]]
print pts
print-values pts
prin-values p
print ""
foreach pts '_' 'pt' [
    print pt -> label
]
`);

await checkAgainstSimulator("strings join cast at", `
include "lib/core.cazz"
'a "CAZ"
'b a . "ZILLO"
print b
print b #
print 42 !str . "!"
'casted 70000 !l !str
print casted
casted: 200 !< !str
print casted
'w 123 !word
print w
's "ABC"
'ch s at 1
print ch
poke ch !addr 90 !<
print ch
print s
foreach s '_' 'letter' [
    prin letter
]
print ""
print "XY" at 0
'joined ""
'i 0
while i < 5 [
    joined: joined . "X"
    inc i
]
print joined
`);

await checkExpected("poke peek real addresses", `
include "lib/core.cazz"
'buf array 4 Number
poke [buf !addr + 3] 65 !<
print buf at 0
print peek [buf !addr + 3] !n
'str "ABC"
poke str !addr 90 !<
print str
poke 0xdff180 0x0f !<
poke 0xdff181 0x00 !<
print [[peek 0xdff006] !n >= 0]
'x 69
'addr x !addr
prin "MSB "
print peek addr !n
prin "LSB "
print peek [addr + 3] !n
poke [addr + 3] 240 !<
print x
'casted true !str
print casted
casted: false !str
print casted
`, "65\n65\nZBC\nY\nMSB 0\nLSB 69\n240\nY\nN\n");

// error, bounds and arena traps: red screen, message,
// halt. The error location is this source's own.
await checkTrap("error trap",
    'include "lib/core.cazz"\nprint "BEFORE"\nerror "BOOM"\n',
    "BEFORE\nBOOM\n/main.cazz:3:1\n");
await checkTrap("change bounds trap", `
include "lib/core.cazz"
'nums array [1 2 3]
print "BEFORE"
change nums 5 99
print "AFTER"
`, "BEFORE\nCAZZILLO: CHANGE INDEX OUT OF RANGE\n");
await checkTrap("arena ceiling trap", `
include "lib/core.cazz"
'big array 100000 Number
print big #
`, "CAZZILLO: ARENA EXHAUSTED\n");

// profile/time on the CIA-A TOD clock: only the
// deterministic relations are asserted (the simulator
// reads 0 by its sim clause and agrees on those).
await checkAgainstSimulator("profile and time", `
include "lib/amiga.cazz"
't1 time
'i 0
while i < 50000 [
    inc i
]
't2 time
print t2 >= t1
'elapsed profile [
    'j 0
    while j < 50000 [
        inc j
    ]
]
print elapsed >= 0 !l
print time >= t1
`);

// Curated stage-3 examples, each compared with the
// simulator.
for (const example of [
    "core/10_heap", "core/14_string_join", "core/25_struct",
    "core/26_struct_accessor", "core/27_struct_in_struct",
    "core/28_array", "c64/85_C64_zp_foreach", "c64/86_C64_zp_forval",
    "core/98_C64_error_never", "amiga/196_tail_recursion_amiga",
]) {
    await checkAgainstSimulator(`example ${example}`,
        read(`examples/${example}.cazz`));
}

// ---------------------------------------------------------------------------
// Stage 4: lib/amiga.cazz chipset words and the demo.
// The lib case asserts declared values (the simulator
// has no chipset); the handoff case proves print
// takes the display back after a takeover; the demo
// is checked by its colours, since it never exits.
// ---------------------------------------------------------------------------

await checkExpected("amiga lib words", `
include "lib/amiga.cazz"
'buf array [0x11223344 0x55667788]
poke16 [[buf !addr + 2] !l] 0x99aa
print peek16 [[buf !addr + 2] !l]
print peek32 [buf !addr !l]
poke32 [[buf !addr + 4] !l] 0xdeadbeef
print peek32 [[buf !addr + 4] !l]
'cop copperlist '[
    move COLOR00 0x123
    wait 100
    move COLOR01 0xfff
    wait 300
    move COLOR00 0x002
    end
]
print cop at 0
print cop at 1
print cop at 3
print cop at 4
print sprite-pos-value 0 44 16
'src array 100 Number
change src 0 0x0aabbccd
'dst array 100 Number
blitter-copy src !addr dst !addr 40 10 0 0
print dst at 0
blitter-clear dst !addr 40 10
print dst at 0
'sample array [0x7f7f7f7f 0x80808080]
audio-play 0 sample !addr 2 200 10
audio-period 0 180
audio-volume 0 20
audio-stop 0
print "AUDIO"
amiga-palette 1 0xfff
amiga-dma DMAF_SPRITE
amiga-dma-off DMAF_SPRITE
print joy-right? 2
print joy-left? 512
print joy-down? 1
print joy-down? 3
print joy-up? 256
print joy-up? 768
print mouse-x >= 0
print raster-line >= 0
`, "39338\n287480234\n3735928559\n25166115\n1677852670\n" +
    "4292870142\n738328574\n742407168\n179027149\n0\nAUDIO\n" +
    "Y\nY\nY\nN\nY\nN\nY\nY\n");

// Display hand-off: after amiga-screen/copper-start
// the demo owns the display; the next print
// re-initialises the runtime text screen (erasing
// BEFORE) and the program ends on the green signal.
await checkExpected("display handoff", `
include "lib/amiga.cazz"
print "BEFORE"
'screen array 2560 Number
amiga-screen 1
'cop array 16 Number
'n amiga-bitplanes cop 0 screen !addr 1 10240
n: copper-move cop n COLOR00 0x00f
n: copper-move cop n COLOR01 0xfff
n: copper-end cop n
copper-start cop
wait-vblank
wait-vblank
print "AFTER"
`, "AFTER\n");

// The demo example: rasterbars, striped bitplane,
// bouncing sprite, Paula square wave, joystick
// steering. It loops forever by design, so the check
// is its colours on screen.
if (wanted("demo 183")) {
    try {
        const built = await compileToAdf(
            read("examples/amiga/183_AMIGA_raster.cazz"));
        const got = await bootAndCheckDemo(built.adfPath);
        check("demo 183 raster colours",
            got.magenta > 20 && got.saturated > 5000
                && got.white > 1000,
            `(boot ${got.seconds.toFixed(0)}s, image ${built.imageSize}B, ` +
            `magenta ${got.magenta}, saturated ${got.saturated}, ` +
            `white ${got.white})`);
    } catch (e) {
        check("demo 183 raster colours", false,
            `(${(e as Error).message})`);
    }
}

// Refusals: outside the covered set, named with
// their stage.
await checkRefusal("empty array block refused", `
include "lib/core.cazz"
'nums array []
print nums
`, "Cannot infer its type");
await checkRefusal("error Word form refused at runtime", `
include "lib/core.cazz"
'w "x" !word
error w "boom"
`, "error with a Word argument can only be used inside a macro");
await checkRefusal("addr of scalar expression refused", `
include "lib/core.cazz"
print [40 + 2] !addr
`, "!addr of a number expression is not supported on amiga");
await checkRefusal("6502 asm body refused", `
include "lib/core.cazz"
'f :[ naked 'n Number
    asm Number [
        "lda #1"
        "rts"
    ]
    sim '[ n ] ]
print f 1
`, "is not m68k assembly");
await checkRefusal("naked interpolation refused", `
include "lib/core.cazz"
'x 5
'f :[ naked 'n Number
    asm Number [
        "move.l !x,d0"
        "rts"
    ]
    sim '[ n ] ]
print f 1
`, "interpolation is not supported on amiga");
await checkRefusal("gensym refused (compile-time)", `
include "lib/core.cazz"
'x gensym
print x
`, "compile-time");

// The CLI path: amiga compile assembles with vasm
// and wraps the ADF beside the source.
if (wanted("CLI")) {
    const path = `${dir}/cli.cazz`;
    Deno.writeTextFileSync(path, `
include "lib/core.cazz"
print "CLI AMIGA"
print 40 + 2
`);
    const ran = await runCommand(Deno.execPath(), [
        "run", "--allow-all", root + "cazz.ts",
        "amiga", "compile", path, "--quiet",
    ], root, { ...Deno.env.toObject(), VASM, FS_UAE });
    const adfPath = `${dir}/cli.adf`;
    const adfSize = ran.success
        ? Deno.statSync(adfPath).size : -1;
    check("CLI amiga compile writes ADF",
        ran.success && adfSize === 901120,
        `(exit ${ran.code}, adf ${adfSize} bytes, ${ran.stderr.split("\n")[0]})`);
    if (ran.success) {
        const got = await bootAndRead(adfPath, ["CLI AMIGA", "42"]);
        check("CLI ADF boots and prints",
            got.distance === 0 && sameLines(got.lines, ["CLI AMIGA", "42"]),
            `(boot ${got.seconds.toFixed(0)}s, screen ${JSON.stringify(got.lines)})`);
    }
}


// ---------------------------------------------------------------------------
// AmigaDOS mode (--amiga-dos): HUNK executable for
// the Shell. Compile to a HUNK, validate its
// structure and RELOC32 groups with the parser, boot
// a DOS ADF (command in C:, startup-sequence) under
// AROS and capture the Shell session through a host
// directory hard drive (DH0:): the startup-sequence
// redirects each command to DH0:result.txt and echoes
// $RC after it, the harness polls that host file
// until DONE, then screenshots the Shell as evidence.
// Writing to the boot ADF itself is not used: AFFS
// under this AROS raises a read error on it (declared
// in wrapAmigaDosAdf), DH0: is the capture channel.
// ---------------------------------------------------------------------------

async function compileToHunk(source: string) {
    const id = caseIndex++;
    const files = { ...libFiles, "/main.cazz": source };
    const { asm } = await compileCazzillo({
        files, entry: "/main.cazz", target: "amiga",
        logLevel: "quiet", amigaDos: true,
    });
    const asmPath = `${dir}/dos${id}.asm`;
    const exePath = `${dir}/dos${id}`;
    Deno.writeTextFileSync(asmPath, asm);
    const assembled = await runCommand(VASM,
        ["-Fhunkexe", "-kick1hunks", "-nosym", "-m68000",
            "-o", exePath, asmPath]);
    if (!assembled.success) {
        throw new Error(`vasm hunkexe failed: ${assembled.stderr}`);
    }
    const executable = Deno.readFileSync(exePath);
    return { asm, exePath, executable, hunks: parseAmigaHunk(executable) };
}

async function bootDosAndCapture(
    adfPath: string, hostDir: string, timeoutMs = 90000,
): Promise<{ result: string, seconds: number, screenshot: string }> {
    const id = caseIndex++;
    const configPath = `${dir}/dos${id}.fs-uae`;
    Deno.writeTextFileSync(configPath, [
        "[fs-uae]",
        "amiga_model = A500",
        "chip_memory = 512",
        "slow_memory = 512",
        "fast_memory = 0",
        `floppy_drive_0 = ${adfPath}`,
        `hard_drive_0 = ${hostDir}`,
        "floppy_drive_speed = 800",
        "video_format = pal",
        "window_width = 800",
        "window_height = 600",
        "window_x = 112",
        "window_y = 84",
        "fullscreen = 0",
        "",
    ].join("\n"));
    const resultPath = `${hostDir}/result.txt`;
    const screenshotPath = `${dir}/dos${id}-shell.png`;
    const uae = new Deno.Command(FS_UAE, {
        args: [configPath], env: emuEnv,
        stdout: "null", stderr: "null",
    }).spawn();
    const start = Date.now();
    let result = "";
    try {
        while (Date.now() - start < timeoutMs) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            try {
                result = Deno.readTextFileSync(resultPath);
            } catch { /* not written yet */ }
            if (result.split("\n").includes("DONE")) break;
        }
        // Shell screenshot as evidence, whatever the
        // captured result says.
        await runCommand("ffmpeg", [
            "-y", "-loglevel", "error", "-f", "x11grab",
            "-video_size", "1024x768", "-i", display,
            "-frames:v", "1", screenshotPath,
        ], undefined, emuEnv);
    } finally {
        try { uae.kill("SIGKILL"); } catch { /* already gone */ }
        await uae.status.catch(() => undefined);
    }
    return {
        result,
        seconds: (Date.now() - start) / 1000,
        screenshot: screenshotPath,
    };
}

const dosCheckSource = `
include "lib/amiga-dos.cazz"
print dos-argline
print dos-args
print dos-arg
'nums array [10 20 30]
print nums
struct Coord [
    'x Number
    'y Byte
]
'p new Coord [
    'x 1
    'y 2 !<
]
print p
print dos-write-file "DH0:from-cazz.txt" "scritto da cazzillo"
print dos-read-file "DH0:from-cazz.txt"
'big dos-read-file "DF0:big.txt"
print big #
print peek big !addr !n
print peek [big !addr + 39999] !n
'sum 0
'i 0
while i < big # [
    sum: sum + [peek [big !addr + i] !n]
    inc i
]
print sum
'fh dos-open-read "DF0:big.txt"
'buf "0123456789"
print dos-read fh buf
print buf
print dos-close fh
'missing dos-read-file "DF0:non-esiste.txt"
print missing #
print dos-io-err > 0
print time >= 0 !l
dos-set-exit-code RETURN_ERROR
print dos-exit-code
`;

if (wanted("DOS")) {
    try {
        const hello = await compileToHunk(
            read("examples/amiga/185_AMIGA_dos_hello.cazz"));
        const relocTotal = hello.hunks.reduce(
            (sum, hunk) => sum + hunk.relocations.reduce(
                (inner, group) => inner + group.offsets.length, 0), 0);
        check("DOS HUNK structure (demo 185)",
            hello.hunks.map(hunk => hunk.type).join(",")
                === "CODE,DATA,BSS"
            && relocTotal > 0
            && hello.asm.includes("section __cazz_code,CODE")
            && hello.asm.includes("section __cazz_data,DATA")
            && hello.asm.includes("section __cazz_bss,BSS"),
            `(${hello.executable.length} bytes, ` +
            hello.hunks.map(hunk => `${hunk.type} ${hunk.size}`).join(", ") +
            `, ${relocTotal} RELOC32)`);

        // Heap segments: a recursive peak of ordinary
        // blocks growing past the first 16 KiB segment
        // (16, 16, 32, 64, 128 KiB segments), twice
        // (the second peak reuses the retained cache),
        // a small allocation, then a dedicated
        // exact-size segment for one large array.
        const dosHeap = await compileToHunk(`
include "lib/std.cazz"
'peak :['n Number
    either n = 0 [0] [
        'a array 2000 Number
        change a 0 1
        change a 1999 [n]
        a at 0 + a at 1999 + [peak n - 1]
    ]
]
print peak 16
print peak 16
'small :[
    'a array 16 Number
    change a 0 7
    a at 0
]
print small
'huge :[
    'a array 50000 Number
    change a 49999 9
    a at 49999
]
print huge
`);
        check("DOS heap segment runtime in asm",
            dosHeap.asm.includes("__cazz_alloc_grow:")
            && dosHeap.asm.includes("__cazz_heap_trim:")
            && !dosHeap.asm.includes("__cazz_arena_base"),
            `(${dosHeap.executable.length} bytes)`);

        const dosCheck = await compileToHunk(dosCheckSource);
        const relocPairs = new Set<string>();
        dosCheck.hunks.forEach((hunk, index) => {
            for (const group of hunk.relocations) {
                relocPairs.add(
                    `${hunk.type}->${dosCheck.hunks[group.hunk].type}`);
                void index;
            }
        });
        check("DOS RELOC32 across hunks",
            relocPairs.has("CODE->DATA")
            && relocPairs.has("CODE->BSS")
            && relocPairs.has("DATA->DATA"),
            `(${[...relocPairs].sort().join(", ")})`);

        // A 40000-byte file on the boot disk: past 72
        // OFS data blocks, so its header extension
        // chain is exercised by dos-read-file.
        const big = new Uint8Array(40000);
        let bigSum = 0;
        for (let i = 0; i < big.length; i++) {
            big[i] = 65 + (i % 26);
            bigSum += big[i];
        }
        // failat 21: RC=10 (RETURN_ERROR) would
        // otherwise stop the script at the default
        // fail level 10, before the DONE echo.
        const startup = new TextEncoder().encode([
            "failat 21",
            "cazzhello Perekk >DH0:result.txt",
            'echo "RC=$RC" >>DH0:result.txt',
            "cazzhello >>DH0:result.txt",
            'echo "RC=$RC" >>DH0:result.txt',
            'cazzcheck uno "due tre" >>DH0:result.txt',
            'echo "RC=$RC" >>DH0:result.txt',
            "cazzheap >>DH0:result.txt",
            'echo "RC=$RC" >>DH0:result.txt',
            "echo DONE >>DH0:result.txt",
            "",
        ].join("\n"));
        const adfPath = `${dir}/dos-boot.adf`;
        Deno.writeFileSync(adfPath, wrapAmigaDosAdf([
            { path: "C/cazzhello", data: hello.executable },
            { path: "C/cazzcheck", data: dosCheck.executable },
            { path: "C/cazzheap", data: dosHeap.executable },
            { path: "S/startup-sequence", data: startup },
            { path: "big.txt", data: big },
        ]));
        const hostDir = `${dir}/dos-host`;
        Deno.mkdirSync(hostDir, { recursive: true });
        const got = await bootDosAndCapture(adfPath, hostDir);
        const expected = [
            "Ciao, Perekk!",
            "RC=0",
            "Usage: cazzhello NAME",
            "RC=5",
            'uno "due tre"',
            "[uno due tre]",
            "uno",
            "[10 20 30]",
            "X: 1",
            "Y: 2",
            "Y",
            "scritto da cazzillo",
            "40000",
            "65",
            `${65 + (39999 % 26)}`,
            `${bigSum}`,
            "10",
            "ABCDEFGHIJ",
            "Y",
            "0",
            "Y",
            "Y",
            "10",
            "RC=10",
            "152",
            "152",
            "7",
            "9",
            "RC=0",
            "DONE",
            "",
        ].join("\n");
        check("DOS Shell boot, args, files, return codes",
            got.result === expected,
            `(boot ${got.seconds.toFixed(0)}s, screenshot ${got.screenshot}, ` +
            `result ${JSON.stringify(got.result)})`);
        let fromCazz = "";
        try {
            fromCazz = Deno.readTextFileSync(`${hostDir}/from-cazz.txt`);
        } catch { /* checked below */ }
        check("DOS dos-write-file reached the host",
            fromCazz === "scritto da cazzillo",
            `(${JSON.stringify(fromCazz)})`);
    } catch (e) {
        check("DOS Shell boot", false, `(${(e as Error).message})`);
    }
}


// Hot-swap workflow (Perekk, 2026-12-24): the
// emulator stays up, the test command is swapped
// through the shared DH0: directory without a
// reboot. A resident runner command (source below,
// test-harness code, not library surface) polls
// DH0:trigger.txt with dos.library Delay; the host
// writes the compiled HUNK to DH0:cazztest and the
// argument line to DH0:trigger.txt, the runner
// LoadSeg/RunCommands it, writes the return code to
// DH0:rc.txt and loops. Changing test is overwriting
// cazztest and writing a new trigger: measured here
// with two different binaries in one boot. Print
// goes to the Shell console (AROS RunCommand resets
// the output handle to the console whatever pr_COS
// says, measured), so the harness asserts on rc.txt
// and on files the command itself writes.
const dosRunnerSource = `
include "lib/amiga-dos.cazz"
'runner_loadseg :[ naked 'name String
  asm Number [
    "movem.l d4/a2/a6,-(sp)"
    "movea.l d0,a0"
    "move.l d1,d0"
    "jsr __cazz_dos_cstr"
    "move.l d0,d1"
    "movea.l __cazz_dosbase,a6"
    "jsr -150(a6)"
    "movem.l (sp)+,d4/a2/a6"
    "rts"
  ]
  sim '[ 0 ] ]
'runner_unloadseg :[ naked 'seg Number
  asm [
    "move.l a6,-(sp)"
    "move.l d0,d1"
    "movea.l __cazz_dosbase,a6"
    "jsr -156(a6)"
    "movea.l (sp)+,a6"
    "rts"
  ]
  sim '[ ] ]
'runner_run :[ naked 'seg Number 'args String
  asm Number [
    "movem.l d4/a6,-(sp)"
    "move.l d2,d4"
    "move.l d1,d3"
    "move.l #32768,d2"
    "move.l d0,d1"
    "movea.l __cazz_dosbase,a6"
    "jsr -504(a6)"
    "movem.l (sp)+,d4/a6"
    "rts"
  ]
  sim '[ 0 ] ]
'runner_delay :[ naked 'ticks Number
  asm [
    "move.l a6,-(sp)"
    "move.l d0,d1"
    "movea.l __cazz_dosbase,a6"
    "jsr -198(a6)"
    "movea.l (sp)+,a6"
    "rts"
  ]
  sim '[ ] ]
'runner_delete :[ naked 'name String
  asm Bool [
    "movem.l d4/a2/a6,-(sp)"
    "movea.l d0,a0"
    "move.l d1,d0"
    "jsr __cazz_dos_cstr"
    "move.l d0,d1"
    "movea.l __cazz_dosbase,a6"
    "jsr -72(a6)"
    "movem.l (sp)+,d4/a2/a6"
    "rts"
  ]
  sim '[ false ] ]
print "CAZZRUNNER READY"
'quit false
while quit ! [
    'trigger dos-read-file "DH0:trigger.txt"
    either trigger # > 0 [
        drop runner_delete "DH0:trigger.txt"
        'seg runner_loadseg "DH0:cazztest"
        either seg = 0 [
            drop dos-write-file "DH0:rc.txt" "LOADFAIL"
        ] [
            'rc runner_run seg trigger
            runner_unloadseg seg
            drop dos-write-file "DH0:rc.txt" rc !str
        ]
    ] [
        runner_delay 25
    ]
    'q dos-read-file "DH0:quit.txt"
    either q # > 0 [quit: true] []
]
print "CAZZRUNNER DONE"
`;

if (wanted("DOS hot-swap")) {
    try {
        const runner = await compileToHunk(dosRunnerSource);
        const first = await compileToHunk(
            read("examples/amiga/185_AMIGA_dos_hello.cazz"));
        const second = await compileToHunk(`
include "lib/amiga-dos.cazz"
print "Hola, " . dos-arg . "!"
drop dos-write-file "DH0:result.txt" "hola-result"
dos-set-exit-code RETURN_WARN
`);
        const startup = new TextEncoder().encode(
            "failat 21\ncazzrunner\necho RUNNER-EXITED\n");
        const adfPath = `${dir}/dos-hotswap.adf`;
        Deno.writeFileSync(adfPath, wrapAmigaDosAdf([
            { path: "C/cazzrunner", data: runner.executable },
            { path: "S/startup-sequence", data: startup },
        ]));
        const hostDir = `${dir}/dos-hotswap-host`;
        Deno.mkdirSync(hostDir, { recursive: true });
        const configPath = `${dir}/dos-hotswap.fs-uae`;
        Deno.writeTextFileSync(configPath, [
            "[fs-uae]",
            "amiga_model = A500",
            "chip_memory = 512",
            "slow_memory = 512",
            "fast_memory = 0",
            `floppy_drive_0 = ${adfPath}`,
            `hard_drive_0 = ${hostDir}`,
            "floppy_drive_speed = 800",
            "video_format = pal",
            "window_width = 800",
            "window_height = 600",
            "window_x = 112",
            "window_y = 84",
            "fullscreen = 0",
            "",
        ].join("\n"));
        const uae = new Deno.Command(FS_UAE, {
            args: [configPath], env: emuEnv,
            stdout: "null", stderr: "null",
        }).spawn();
        const waitRc = async (timeoutMs: number) => {
            const start = Date.now();
            while (Date.now() - start < timeoutMs) {
                try {
                    const rc = Deno.readTextFileSync(
                        `${hostDir}/rc.txt`);
                    if (rc.length > 0) {
                        return {
                            rc,
                            seconds: (Date.now() - start) / 1000,
                        };
                    }
                } catch { /* not run yet */ }
                await new Promise(resolve => setTimeout(resolve, 500));
            }
            return { rc: "", seconds: timeoutMs / 1000 };
        };
        let firstRun = { rc: "", seconds: 0 };
        let secondRun = { rc: "", seconds: 0 };
        let result = "";
        const bootStart = Date.now();
        try {
            // First test: written before the runner is
            // even up; its poll picks it up after boot.
            Deno.writeFileSync(`${hostDir}/cazztest`, first.executable);
            Deno.writeTextFileSync(`${hostDir}/trigger.txt`, "Perekk\n");
            firstRun = await waitRc(90000);
            Deno.removeSync(`${hostDir}/rc.txt`);
            // Second test, different binary, same boot:
            // overwrite the HUNK, write a new trigger.
            Deno.writeFileSync(`${hostDir}/cazztest`, second.executable);
            Deno.writeTextFileSync(`${hostDir}/trigger.txt`, "Marti\n");
            secondRun = await waitRc(30000);
            try {
                result = Deno.readTextFileSync(`${hostDir}/result.txt`);
            } catch { /* asserted below */ }
            await runCommand("ffmpeg", [
                "-y", "-loglevel", "error", "-f", "x11grab",
                "-video_size", "1024x768", "-i", display,
                "-frames:v", "1", `${dir}/dos-hotswap-shell.png`,
            ], undefined, emuEnv);
            Deno.writeTextFileSync(`${hostDir}/quit.txt`, "quit\n");
            await new Promise(resolve => setTimeout(resolve, 2000));
        } finally {
            try { uae.kill("SIGKILL"); } catch { /* already gone */ }
            await uae.status.catch(() => undefined);
        }
        check("DOS hot-swap two binaries one boot",
            firstRun.rc === "0" && secondRun.rc === "5"
            && result === "hola-result",
            `(boot+first ${firstRun.seconds.toFixed(0)}s, ` +
            `swap+second ${secondRun.seconds.toFixed(1)}s, ` +
            `total ${((Date.now() - bootStart) / 1000).toFixed(0)}s, ` +
            `rc ${firstRun.rc}/${secondRun.rc}, result ${JSON.stringify(result)}, ` +
            `screenshot ${dir}/dos-hotswap-shell.png)`);
    } catch (e) {
        check("DOS hot-swap two binaries one boot", false,
            `(${(e as Error).message})`);
    }
}

// Cross-mode refusals, each named.
await checkRefusal("DOS refuses bare-metal library word", `
include "lib/amiga.cazz"
print time
`, "lib/amiga.cazz is for target amiga, but the current target is amiga-dos", true);
await checkRefusal("bare-metal refuses DOS library word", `
include "lib/amiga-dos.cazz"
print dos-arg
`, "lib/amiga-dos.cazz is for target amiga-dos, but the current target is amiga");
await checkRefusal("DOS refuses chipset asm", `
include "lib/core.cazz"
'chip :[asm Number [
        "move.w $dff180,d0"
    ]]
print chip
`, "bare-metal Amiga hardware access", true);
await checkRefusal("bare-metal refuses DOS asm form", `
include "lib/core.cazz"
'base :[asm Number [
        "move.l __cazz_dosbase,d0"
    ]]
print base
`, "AmigaDOS form");

// Curated examples compile and assemble as DOS
// commands too (compile-only sweep of the set the
// bare-metal checks boot).
if (wanted("DOS sweep")) {
    let swept = 0;
    const refused: string[] = [];
    for (const example of [
        "core/02_vars", "core/04_if", "core/06_while", "core/07_context",
        "core/10_heap", "core/14_string_join", "core/18_func",
        "core/25_struct", "core/26_struct_accessor",
        "core/27_struct_in_struct", "core/28_array",
        "core/38_logical_operators", "c64/85_C64_zp_foreach",
        "c64/86_C64_zp_forval", "core/98_C64_error_never",
        "amiga/185_AMIGA_dos_hello",
    ]) {
        try {
            await compileToHunk(read(`examples/${example}.cazz`));
            swept++;
        } catch (e) {
            refused.push(`${example}: ${(e as Error).message.split("\n")[0]}`);
        }
    }
    check("DOS sweep curated examples compile to HUNK",
        refused.length === 0,
        `(${swept} compiled${refused.length ? ", refused " + refused.join("; ") : ""})`);
}

// The CLI path: --amiga-dos writes the HUNK command
// beside the source, and is refused off-target.
if (wanted("DOS CLI")) {
    const path = `${dir}/cli-dos.cazz`;
    Deno.writeTextFileSync(path,
        read("examples/amiga/185_AMIGA_dos_hello.cazz"));
    const ran = await runCommand(Deno.execPath(), [
        "run", "--allow-all", root + "cazz.ts",
        "amiga", "compile", path, "--amiga-dos", "--quiet",
    ], root, { ...Deno.env.toObject(), VASM, FS_UAE });
    let hunks = "";
    if (ran.success) {
        hunks = parseAmigaHunk(Deno.readFileSync(`${dir}/cli-dos`))
            .map(hunk => hunk.type).join(",");
    }
    check("CLI --amiga-dos writes HUNK command",
        ran.success && hunks === "CODE,DATA,BSS",
        `(exit ${ran.code}, hunks ${hunks}, ${ran.stderr.split("\n")[0]})`);
    const wrong = await runCommand(Deno.execPath(), [
        "run", "--allow-all", root + "cazz.ts",
        "c64", "compile", path, "--amiga-dos", "--quiet",
    ], root, { ...Deno.env.toObject(), VASM, FS_UAE });
    check("CLI --amiga-dos refused off-target",
        !wrong.success
        && (wrong.stderr + decoder.decode(wrong.stdout))
            .includes("'--amiga-dos' is an amiga option"),
        `(exit ${wrong.code})`);
}

try { xvfb.kill("SIGKILL"); } catch { /* already gone */ }
// Each case leaves a 900 KB ADF and screenshots in
// the temp dir; remove them on a green run (a red run
// keeps them as evidence), or repeated runs fill /tmp.
if (failures === 0) {
    try { Deno.removeSync(dir, { recursive: true }); } catch { /* keep */ }
}
console.log(`check_amiga: ${checks - failures}/${checks} checks passed`);
if (failures > 0) Deno.exit(1);
