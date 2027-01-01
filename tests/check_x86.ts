// Native x86-64 checks (docs/x86-plan.md, stages 1-4):
// compile curated programs for target "linux", assemble
// with GNU as, link with GNU ld, run the static binary
// and compare stdout and exit code with the simulator
// (or with a declared expected output where the 64-bit
// Number width or the simulator's console encoding makes
// the outputs differ by design). Refusals are checked
// too: forms outside the covered set must fail with a
// clear "not yet supported on x86" diagnostic naming
// the stage. Stage-3 coverage recorded here: the
// array/struct/string/foreach examples below run
// native and match the simulator byte for byte; the
// full 186-example sweep is recorded in the stage log
// (157 compile and assemble; 97 match the simulator
// byte for byte, 27 differ only by 64-bit Number width,
// printed addresses or console encoding, 31 trap
// clearly on C64/VCS hardware poke/peek below 64 KiB,
// one runs where the simulator fails, one is the
// non-terminating FreeBSD Game of Life; the 29 refusals
// are pre-existing target-specific forms: 6502
// naked/inline asm, !var/&var interpolation and unknown
// words). Stage 4 adds FreeBSD compile-only checks at
// the end: the variant's asm (brand note, syscall
// numbers, carry-flag error shim) is assembled and
// cross-linked here but never executed -- running it is
// the native test on a FreeBSD machine.
// Run with the test-environment cache:
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/check_x86.ts
import { compileCazzillo } from "../cazz.ts";
import { emittersX86, gasComments } from "../src/x86.ts";
import type { Token } from "../src/ast.ts";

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
const check = (name: string, ok: boolean, detail = "") => {
    checks++;
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

const decoder = new TextDecoder();
const dir = Deno.makeTempDirSync();
let caseIndex = 0;

async function runCommand(cmd: string, args: string[], cwd?: string,
    opts?: { env?: Record<string, string>; stdin?: string }) {
    const command = new Deno.Command(cmd, {
        args, cwd, stdout: "piped", stderr: "piped",
        env: opts?.env, stdin: opts?.stdin === undefined ? undefined : "piped",
    });
    let out;
    if (opts?.stdin === undefined) {
        out = await command.output();
    } else {
        const child = command.spawn();
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(opts.stdin));
        await writer.close();
        out = await child.output();
    }
    return {
        success: out.success,
        code: out.code,
        stdout: out.stdout,
        stderr: decoder.decode(out.stderr),
    };
}

// Compile one program for linux, assemble, link, run.
// Returns stdout bytes, exit code, asm text and binary
// size; throws with the failing step named.
async function compileAndRun(source: string,
    opts?: { args?: string[]; env?: Record<string, string>; stdin?: string; cwd?: string }) {
    const id = caseIndex++;
    const files = { ...libFiles, "/main.cazz": source };
    const { asm } = await compileCazzillo({
        files, entry: "/main.cazz", target: "linux", logLevel: "quiet",
    });
    const asmPath = `${dir}/case${id}.asm`;
    const objPath = `${dir}/case${id}.o`;
    const binPath = `${dir}/case${id}`;
    Deno.writeTextFileSync(asmPath, asm);
    const assembled = await runCommand("as", ["-o", objPath, asmPath]);
    if (!assembled.success) throw new Error(`as failed: ${assembled.stderr}`);
    const linked = await runCommand("ld", ["-o", binPath, objPath]);
    if (!linked.success) throw new Error(`ld failed: ${linked.stderr}`);
    const ran = await runCommand(binPath, opts?.args ?? [], opts?.cwd,
        { env: opts?.env, stdin: opts?.stdin });
    return {
        asm,
        stdout: ran.stdout,
        stderr: ran.stderr,
        code: ran.code,
        size: Deno.statSync(binPath).size,
        binPath,
    };
}

// Simulator output for the same source, through the CLI
// (the simulator predicts the C64: Number is 16 bit
// there, so width-dependent cases declare their expected
// output instead of comparing).
async function simulatorOutput(source: string): Promise<Uint8Array> {
    const id = caseIndex++;
    const path = `${dir}/sim${id}.cazz`;
    Deno.writeTextFileSync(path, source);
    const ran = await runCommand(Deno.execPath(),
        ["run", "--allow-all", root + "cazz.ts", "sim", path, "--quiet"], root);
    if (!ran.success) throw new Error(`simulator failed: ${ran.stderr}`);
    return ran.stdout;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
    a.length === b.length && a.every((byte, i) => byte === b[i]);

async function checkAgainstSimulator(name: string, source: string) {
    try {
        const native = await compileAndRun(source);
        const sim = await simulatorOutput(source);
        check(name, native.code === 0 && sameBytes(native.stdout, sim),
            `(exit ${native.code}, native ${JSON.stringify(decoder.decode(native.stdout))}, sim ${JSON.stringify(decoder.decode(sim))})`);
        return native;
    } catch (e) {
        check(name, false, `(${(e as Error).message})`);
        return undefined;
    }
}

async function checkExpected(name: string, source: string, expected: string,
    opts?: { args?: string[]; env?: Record<string, string>; stdin?: string; cwd?: string }) {
    try {
        const native = await compileAndRun(source, opts);
        // Expected is compared as latin-1 bytes, so a raw
        // emit byte like 147 can be written as \x93.
        const expectedBytes = new Uint8Array(
            [...expected].map(c => c.charCodeAt(0) & 255));
        check(name,
            native.code === 0 && sameBytes(native.stdout, expectedBytes),
            `(exit ${native.code}, native ${JSON.stringify(decoder.decode(native.stdout))}, expected ${JSON.stringify(expected)})`);
        return native;
    } catch (e) {
        check(name, false, `(${(e as Error).message})`);
        return undefined;
    }
}

// X11 step 1 (Renato, 2026-12-31): lib/x11.cazz
// against a real server. Xvfb on a private display
// when available; the probe opens DISPLAY, maps a
// window, fills a red rectangle, reads the pixel
// back with GetImage and waits for Expose. Without
// Xvfb the group is a declared skip, never a pass
// by silence. FreeBSD is compile-only, asm
// inspected for the Unix socket foundation.
{
    const probe = read("tests/x11_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "X11 PROBE ALL OK\n";
    // A display number of our own, stale lock and
    // socket removed first: a killed Xvfb leaves
    // both behind and the next server refuses.
    const display = 90 + (Deno.pid % 50);
    for (const stale of [`/tmp/.X${display}-lock`,
        `/tmp/.X11-unix/X${display}`]) {
        try { Deno.removeSync(stale); } catch { /* absent */ }
    }
    let xvfb: Deno.ChildProcess | undefined;
    try {
        xvfb = new Deno.Command("Xvfb", {
            args: [`:${display}`, "-screen", "0", "800x600x24"],
            stdout: "null", stderr: "null",
        }).spawn();
    } catch {
        xvfb = undefined;
    }
    if (xvfb === undefined) {
        check("x11 probe against Xvfb", true,
            "(skipped: no Xvfb on this host)");
    } else {
        // Wait for the server socket to appear.
        for (let i = 0; i < 50; i++) {
            try {
                Deno.statSync(`/tmp/.X11-unix/X${display}`);
                break;
            } catch {
                await new Promise(r => setTimeout(r, 100));
            }
        }
        try {
            // Compile through the CLI in a fresh process:
            // the in-process compiler heap is already
            // carrying a hundred cases by here, and the
            // x11+os+file macro expansion on top of it
            // OOM-killed the probe compile on this host.
            // The CLI also uses the .caxx cache.
            const built = await runCommand(Deno.execPath(),
                ["run", "--allow-all", root + "cazz.ts",
                 "linux", "compile", "tests/x11_probe.cazz"],
                root);
            if (!built.success) {
                check("x11 probe against Xvfb", false,
                    `(CLI compile failed: ${built.stderr})`);
            } else {
                const env: Record<string, string> =
                    { ...Deno.env.toObject(), DISPLAY: `:${display}` };
                delete env.XAUTHORITY;
                const ran = await runCommand(
                    root + "tests/x11_probe", [], undefined, { env });
                check("x11 probe against Xvfb",
                    ran.code === 0
                    && decoder.decode(ran.stdout) === expected,
                    `(exit ${ran.code}, native ${JSON.stringify(decoder.decode(ran.stdout))})`);
                try { Deno.removeSync(root + "tests/x11_probe"); } catch { /* gone */ }
                try { Deno.removeSync(root + "tests/x11_probe.asm"); } catch { /* gone */ }
            }
        } finally {
            try { xvfb.kill(); } catch { /* already gone */ }
            await xvfb.status;
        }
    }
}
{
    const { asm } = await compileFreeBsd(
        read("tests/x11_probe.cazz"));
    check("freebsd x11 unix socket foundation",
        asm.includes("# NUMBER 97") && asm.includes("cmp rax, 103")
        && asm.includes("neg rax"),
        "(socket 97, sun_path capacity 103)");
}

// Retro step (Tommaso, 2026-12-31): lib/retro.cazz
// framebuffer/palette/present against Xvfb, same
// declared-skip shape as the X11 group above.
{
    const probe = read("tests/retro_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "RETRO PROBE ALL OK\n";
    const display = 150 + (Deno.pid % 50);
    for (const stale of [`/tmp/.X${display}-lock`,
        `/tmp/.X11-unix/X${display}`]) {
        try { Deno.removeSync(stale); } catch { /* absent */ }
    }
    let xvfb: Deno.ChildProcess | undefined;
    try {
        xvfb = new Deno.Command("Xvfb", {
            args: [`:${display}`, "-screen", "0", "1400x900x24"],
            stdout: "null", stderr: "null",
        }).spawn();
    } catch {
        xvfb = undefined;
    }
    if (xvfb === undefined) {
        check("retro probe against Xvfb", true,
            "(skipped: no Xvfb on this host)");
    } else {
        for (let i = 0; i < 50; i++) {
            try {
                Deno.statSync(`/tmp/.X11-unix/X${display}`);
                break;
            } catch {
                await new Promise(r => setTimeout(r, 100));
            }
        }
        try {
            const built = await runCommand(Deno.execPath(),
                ["run", "--allow-all", root + "cazz.ts",
                 "linux", "compile", "tests/retro_probe.cazz"],
                root);
            if (!built.success) {
                check("retro probe against Xvfb", false,
                    `(CLI compile failed: ${built.stderr})`);
            } else {
                const env: Record<string, string> = { ...Deno.env.toObject(), DISPLAY: `:${display}` };
                delete env.XAUTHORITY;
                const ran = await runCommand(
                    root + "tests/retro_probe", [], undefined, { env });
                check("retro probe against Xvfb",
                    ran.code === 0
                    && decoder.decode(ran.stdout) === expected,
                    `(exit ${ran.code}, native ${JSON.stringify(decoder.decode(ran.stdout))})`);
                try { Deno.removeSync(root + "tests/retro_probe"); } catch { /* gone */ }
                try { Deno.removeSync(root + "tests/retro_probe.asm"); } catch { /* gone */ }
            }
        } finally {
            try { xvfb.kill(); } catch { /* already gone */ }
            await xvfb.status;
        }
    }
}


// Native step (Zeno/Aldo, 2026-12-31):
// lib/native.cazz system-resolution RGB24,
// immediate and explicit double buffering,
// against Xvfb on its own display, same
// declared-skip shape as the groups above.
{
    const probe = read("tests/native_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "NATIVE PROBE ALL OK\n";
    const display = 210 + (Deno.pid % 30);
    for (const stale of [`/tmp/.X${display}-lock`,
        `/tmp/.X11-unix/X${display}`]) {
        try { Deno.removeSync(stale); } catch { /* absent */ }
    }
    let xvfb: Deno.ChildProcess | undefined;
    try {
        xvfb = new Deno.Command("Xvfb", {
            args: [`:${display}`, "-screen", "0", "1024x768x24"],
            stdout: "null", stderr: "null",
        }).spawn();
    } catch {
        xvfb = undefined;
    }
    if (xvfb === undefined) {
        check("native probe against Xvfb", true,
            "(skipped: no Xvfb on this host)");
    } else {
        for (let i = 0; i < 50; i++) {
            try {
                Deno.statSync(`/tmp/.X11-unix/X${display}`);
                break;
            } catch {
                await new Promise(r => setTimeout(r, 100));
            }
        }
        try {
            const built = await runCommand(Deno.execPath(),
                ["run", "--allow-all", root + "cazz.ts",
                 "linux", "compile", "tests/native_probe.cazz"],
                root);
            if (!built.success) {
                check("native probe against Xvfb", false,
                    `(CLI compile failed: ${built.stderr})`);
            } else {
                const env: Record<string, string> = { ...Deno.env.toObject(), DISPLAY: `:${display}` };
                delete env.XAUTHORITY;
                const ran = await runCommand(
                    root + "tests/native_probe", [], undefined, { env });
                check("native probe against Xvfb",
                    ran.code === 0
                    && decoder.decode(ran.stdout) === expected,
                    `(exit ${ran.code}, native ${JSON.stringify(decoder.decode(ran.stdout))})`);
                try { Deno.removeSync(root + "tests/native_probe"); } catch { /* gone */ }
                try { Deno.removeSync(root + "tests/native_probe.asm"); } catch { /* gone */ }
            }
        } finally {
            try { xvfb.kill(); } catch { /* already gone */ }
            await xvfb.status;
        }
    }
}

// Retro sound (Umberto/Valentina/Zeno,
// 2026-12-31): SID words over the declared
// synthesiser, OSS/ALSA refusal without a real
// device. No server needed; CLI compile for the
// same .caxx reason as the X11 groups.
{
    const probe = read("tests/retro_sound_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "RETRO SOUND PROBE ALL OK\n";
    const built = await runCommand(Deno.execPath(),
        ["run", "--allow-all", root + "cazz.ts",
         "linux", "compile", "tests/retro_sound_probe.cazz"],
        root);
    if (!built.success) {
        check("retro sound probe", false,
            `(CLI compile failed: ${built.stderr})`);
    } else {
        const ran = await runCommand(
            root + "tests/retro_sound_probe", []);
        check("retro sound probe",
            ran.code === 0
            && decoder.decode(ran.stdout) === expected,
            `(exit ${ran.code}, native ${JSON.stringify(decoder.decode(ran.stdout))})`);
        try { Deno.removeSync(root + "tests/retro_sound_probe"); } catch { /* gone */ }
        try { Deno.removeSync(root + "tests/retro_sound_probe.asm"); } catch { /* gone */ }
    }
}

// Curated examples: straight-line (01, 05) and the
// stage-2 set (variables, comparisons, if/either,
// while, contexts, functions).
const hello = await checkAgainstSimulator(
    "example 05_string", read("examples/core/05_string.cazz"));

// Direct recursion (example 189): per-activation frames
// make the self calls reentrant on x86-64.
await checkAgainstSimulator(
    "recursion 189", read("examples/core/189_recursion.cazz"));

// Void and nested recursion (example 192): traversal
// modifying in place, nested self call with capture.
await checkAgainstSimulator(
    "recursion void nested 192",
    read("examples/core/192_recursion_void_nested.cazz"));

// Heap scope release (example 193): values match the
// simulator; address reuse, coalescing and best-fit are
// native-only observables with declared expected output.
// Last line is N since sole-owner release: keep: sep
// releases keep's old 16 block, and best-fit picks that
// exact hole over the 32 hole, so best != small-addr.
const heap193 = await checkAgainstSimulator(
    "heap scope 193", read("examples/core/193_heap_scope.cazz"));
await checkExpected("heap reuse coalesce best-fit", `
include "lib/std.cazz"
'alloc-addr :['n Number
  'a array n Number
  a !addr
]
'first alloc-addr 16
'second alloc-addr 16
print first = second
'pair :[
  'a array 128 Number
  'b array 128 Number
  change b 0 1
  a !addr
]
'pair-addr pair
print pair-addr - first
'merged alloc-addr 200
print [merged = first]
'keep array 16 Number
'holes :[
  'big array 128 Number
  'sep array 16 Number
  keep: sep
  'small array 32 Number
  small !addr
]
'small-addr holes
'best alloc-addr 16
print best = small-addr
`, "Y\n0\nY\nN\n");

// Sole-owner reassignment release (Nadia): a field or
// slot the whole program proves is the only reference
// releases its old block on reassignment, including a
// local moved into the field (source zeroed). Values
// match the simulator; the release call in the asm is
// the native-only observable. An alias copied out
// disqualifies the slot, so the kept block stays
// intact under reassignment pressure.
const soleField = await checkAgainstSimulator("sole-owner field move release", `
include "lib/std.cazz"
struct Holder ['buf array Number 'n Number]
'h new Holder ['buf [array 2 Number] 'n 0]
'i 0
while i < 50 [
    'a array 1000 Number
    change a 0 i
    h -> buf: a
    inc i
]
print h -> buf at 0
print i
`);
check("sole-owner release emitted",
    soleField !== undefined
    && soleField.asm.includes("__cazz_heap_release")
    && soleField.asm.includes("moved-from slot emptied"));
await checkAgainstSimulator("sole-owner alias kept intact", `
include "lib/std.cazz"
'buf array 4 Number
change buf 0 77
'keep buf
'i 0
while i < 50 [
    buf: array 1000 Number
    change buf 0 i
    inc i
]
print keep at 0
print buf at 0
`);
await checkAgainstSimulator("sole-owner string join loop", `
include "lib/std.cazz"
'qq ""
'i 0
while i < 30 [
    qq: qq . "0123456789"
    inc i
]
print qq #
print qq at 299
`);
await checkAgainstSimulator("sole-owner local redefinition", `
include "lib/std.cazz"
'work :[
    'sum 0
    'i 0
    while i < 50 [
        'a array 1000 Number
        change a 0 i
        sum: sum + a at 0
        inc i
    ]
    sum
]
print work
print work
`);

// Change of a pair element by an impure value
// expression escapes the stored block (Tommaso,
// 2026-12-31): the generic change path missed the
// escape the direct path had, so env/args element
// strings were freed at the allocating scope's exit
// while the returned array still pointed at them --
// corrupted get-env values, and on azucena a native
// open segfault after the QueryFont reply.
await checkAgainstSimulator("change pair element impure escape", `
include "lib/std.cazz"
'mkstr :['s String 't String s . t ]
'mk :['s String
  'out array 2 String
  change out 0 mkstr s "-0123456789abcdef"
  change out 1 mkstr s "-fedcba9876543210"
  out
]
'a mk "alpha"
'i 0
while i < 50 [
  'b mk "zzzzzzzzzzzzzzzzzzzz"
  inc i
]
print a at 0
print a at 1
`);

// String equality must not read past the shorter
// string (Umberto, 2026-12-31): streq looped over
// a # regardless of b #, so a long X11 reply compared
// with "" read past the static empty string and
// segfaulted on azucena under the FreeBSD/LLD layout
// (next page unmapped); GNU ld's layout masked it.
await checkAgainstSimulator("streq shorter second string", `
include "lib/std.cazz"
'long ""
'i 0
while i < 200 [
  long: long . "0123456789abcdef"
  inc i
]
print long = ""
print "" = long
print long = "0123"
print long = long
print "abc" = "abcd"
print "abcd" = "abc"
`);

// Sole-owner array elements + interprocedural summaries
// (Nadia heap2): an element slot of a sole container
// releases its old block on change; an element copied
// out disqualifies; passing a sole slot to a parameter
// that only reaches through it keeps sole ownership,
// while a parameter that stores it retains; a container
// passed to a function that writes an untracked alias
// into an element loses element sole ownership.
const soleElem = await checkAgainstSimulator("sole-owner element release", `
include "lib/std.cazz"
'rows array [array [0] array [0]]
'i 0
while i < 50 [
    change rows 0 array 1000 Number
    change [rows at 0] 0 i
    inc i
]
print rows at 0 at 0
print i
`);
check("sole-owner element release emitted",
    soleElem !== undefined
    && soleElem.asm.includes("call __cazz_heap_release"));
await checkAgainstSimulator("sole-owner element alias kept intact", `
include "lib/std.cazz"
'rows array [array [77] array [0]]
'keep rows at 0
'i 0
while i < 50 [
    change rows 0 array 1000 Number
    change [rows at 0] 0 i
    inc i
]
print keep at 0
print rows at 0 at 0
`);
const soleSummary = await checkAgainstSimulator(
    "sole-owner summary non-retaining parameter", `
include "lib/std.cazz"
'show :['a array Number print a at 0]
'buf array [0]
'i 0
while i < 5 [
    buf: array 1000 Number
    change buf 0 i
    show buf
    inc i
]
`);
check("sole-owner summary release emitted",
    soleSummary !== undefined
    && soleSummary.asm.includes("call __cazz_heap_release"));
await checkAgainstSimulator("sole-owner summary retaining parameter", `
include "lib/std.cazz"
'saved array [0]
'stash :['a array Number saved: a]
'buf array [77]
stash buf
'i 0
while i < 50 [
    buf: array 1000 Number
    change buf 0 i
    inc i
]
print saved at 0
print buf at 0
`);
const soleElemMove = await checkAgainstSimulator(
    "sole-owner element move release", `
include "lib/std.cazz"
'rows array 2 array Number
'i 0
while i < 50 [
    'a array 1000 Number
    change a 0 i
    change rows 0 a
    inc i
]
print rows at 0 at 0
`);
check("sole-owner element move emitted",
    soleElemMove !== undefined
    && soleElemMove.asm.includes("call __cazz_heap_release")
    && soleElemMove.asm.includes("moved-from slot emptied"));
await checkAgainstSimulator("sole-owner element poisoned by callee", `
include "lib/std.cazz"
'saved array [77]
'poison :['c array array Number change c 0 saved]
'rows array [array [0] array [0]]
poison rows
'i 0
while i < 50 [
    change rows 0 array 1000 Number
    change [rows at 0] 0 i
    inc i
]
print saved at 0
print rows at 0 at 0
`);

// Heap segments (example 198): growth past the first
// 1 MiB segment, reuse on the second peak. Values match
// the simulator; the operating-system requests are
// observed with strace where available: the first
// 40-level peak maps 1+1+2 MiB, scope exit returns the
// two 1 MiB segments and keeps the 2 MiB one as cache
// (quota is half the 4 MiB peak capacity), so the
// second peak maps only one more 2 MiB segment. A
// program that never allocates maps nothing.
await checkAgainstSimulator(
    "heap segments 198", read("examples/core/198_heap_segments.cazz"));
{
    const peak = await compileAndRun(`
include "lib/std.cazz"
'peak :['n Number
  either n = 0 [0] [
    'a array 10000 Number
    change a 0 1
    change a 9999 [n]
    a at 0 + a at 9999 + [peak n - 1]
  ]
]
print peak 40
print peak 40
`);
    const traced = await runCommand("strace",
        ["-e", "trace=mmap,munmap", peak.binPath]);
    if (traced.success) {
        const sizes = (call: string) =>
            [...traced.stderr.matchAll(new RegExp(`${call}\\(0x[0-9a-f]+, (\\d+)`, "g"))]
                .map(m => Number(m[1]));
        const mapped = [...traced.stderr.matchAll(/mmap\(NULL, (\d+)/g)]
            .map(m => Number(m[1]));
        const unmapped = sizes("munmap");
        const mib = 1024 * 1024;
        check("heap segment growth and return",
            JSON.stringify(mapped) === JSON.stringify([mib, mib, 2 * mib, 2 * mib])
            && JSON.stringify(unmapped) === JSON.stringify([mib, mib, 2 * mib]),
            `(mmap ${mapped.join(",")} munmap ${unmapped.join(",")})`);
    } else {
        check("heap segment growth and return", true,
            "(strace unavailable, skipped)");
    }
    const lazy = await compileAndRun(
        `include "lib/core.cazz"\nprint 42\n`);
    const lazyTraced = await runCommand("strace",
        ["-e", "trace=mmap,munmap", lazy.binPath]);
    if (lazyTraced.success) {
        check("heap lazy, no segment at startup",
            !lazyTraced.stderr.includes("mmap("),
            `(${lazyTraced.stderr.trim().split("\n").pop()})`);
    }
}

// Tail recursion guarantee, stage 1 (example 194):
// value, void, nested, return and cond tail calls
// reuse the activation; fact is not tail and keeps
// its call. Simulator and native agree.
await checkAgainstSimulator(
    "tail recursion 194", read("examples/core/194_tail_recursion.cazz"));
// Native-only depth: five million tail iterations
// complete with constant stack (an ordinary call
// chain this deep exhausts the process stack), and
// the heap scope is recycled every iteration while
// the argument block survives the release.
await checkExpected("tail recursion deep native", `
include "lib/std.cazz"
'countdown :['n Long 'acc Long
  either n = 0 !l [acc]
    [countdown n - 1 !l [acc + n] % 99991 !l]
]
print countdown 5000000 !l 0 !l
'grow :['a array Number 'n Number
  either n = 0 [a at 0] [
    'scratch array 128 Number
    change scratch 0 n
    'b array 64 Number
    change b 0 [a at 0 + 1]
    grow b n - 1
  ]
]
'seed array 64 Number
print grow seed 200000
`, "1484\n200000\n");

// Example 01 emits byte 147 (clear screen) and 13: the
// native binary writes those raw bytes, while the
// simulator console UTF-8-encodes 147 and flushes its
// buffer with an extra newline, so this one declares
// its expected native output.
await checkExpected("example 01_sum (raw emit bytes)",
    read("examples/core/01_sum.cazz"),
    "\x93CLEARED THE SCREEN. THIS IS NOT A BUG!\nCAZZ\rCAZZ\r");

// The hello binary is a pure static executable.
if (hello !== undefined) {
    const headers = await runCommand("readelf", ["-l", hello.binPath]);
    const interp = decoder.decode(headers.stdout).includes("INTERP");
    check("static binary, no INTERP", headers.success && !interp,
        `(${hello.size} bytes)`);
    check("asm is GAS Intel syntax",
        hello.asm.includes(".intel_syntax noprefix")
        && hello.asm.includes("_start:"));
}

// Arithmetic and print of Byte/Number/Long. Constant
// expressions mostly fold at compile time (the folded
// value must still print exactly); the emitter lines
// themselves are executed by the direct checks below.
await checkAgainstSimulator("arithmetic print", `
include "lib/core.cazz"
print 2 + 3 * 4
print 250 - 100
print 1000 / 7
print 1000 % 7
print 200 !< + 100
print 200 !< * 2
print 6 band 3
`);

await checkAgainstSimulator("long arithmetic print", `
include "lib/core.cazz"
print 70000 !l + 1
print -1 !l
print 4000000000 !l / 7
print 4000000000 !l % 7
print 70000 !l * 70000 !l
print 100 !l / 0
print 100 !l % 0
print 0 !l - 1
`);

await checkAgainstSimulator("casts and bool print", `
include "lib/core.cazz"
print 300 !<
print [70000 !l] !<
print true
print false
print 5 !bool
print 0 !bool
print 65 !< !n
`);

await checkAgainstSimulator("prin, nl, empty string", `
include "lib/core.cazz"
prin "A"
prin 1
print "B"
nl
print ""
prin "end"
nl
`);

await checkAgainstSimulator("emit bytes", `
include "lib/core.cazz"
emit 65 !<
emit 66 !<
emit 10 !<
`);

await checkAgainstSimulator("lib/linux.cazz constants", `
include "lib/linux.cazz"
print SYS_write
print SYS_mmap
print SYS_exit
`);

// 64-bit Number width: these differ from the simulator
// (16 bit) by design and declare the linux result.
await checkExpected("number is 64 bit", `
include "lib/core.cazz"
print 65535 + 1
print 0 - 1
print 7 / 0
print 7 % 0
print [70000 !l] !n
`, "65536\n18446744073709551615\n18446744073709551615\n7\n70000\n");


// Stage-2 curated examples, each compared with the
// simulator byte for byte.
for (const example of [
    "core/02_vars", "core/03_compare", "core/04_if", "core/06_while",
    "core/07_context", "core/18_func", "core/19_func2", "core/20_func3",
]) {
    await checkAgainstSimulator(`example ${example}`,
        read(`examples/${example}.cazz`));
}

// Variables: globals, block locals with shadowing,
// string and Byte variables, assignment, inc/dec.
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
`);

// Functions: typed parameters, overloads, infix and
// postfix definitions, early return, void functions,
// string parameter and return, drop of every scalar.
await checkAgainstSimulator("functions and overloads", `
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
drop 42
drop 1 !<
drop true
drop "x"
drop 7 !l
print "done"
`);

// Parameters past the SysV registers go on the stack:
// eight Numbers, and a String pair straddling the
// register/stack boundary (five Numbers, then the pair
// in r9 and on the stack, then one more Number).
await checkAgainstSimulator("stack parameters", `
include "lib/core.cazz"
'many :['a Number 'b Number 'c Number 'd Number 'e Number 'f2 Number 'g2 Number 'h2 Number a + b + c + d + e + f2 + g2 + h2]
print many 1 2 3 4 5 6 7 8
'straddle :['a Number 'b Number 'c Number 'd Number 'e Number 'msg String 'z Number
    prin msg
    print a + b + c + d + e + z]
straddle 1 2 3 4 5 "SUM=" 100
'add2 :['a Number 'b Number a + b]
print add2 [add2 10 20] [add2 1 2]
print many 1 2 3 4 5 6 7 [add2 4 4]
`);

// Nested functions with lexical capture: reading and
// assigning the enclosing activation's variables,
// shadowing, and reentrant activations of the same
// function (the language has no direct self-reference
// yet; frames are per-activation regardless).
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
'mul2 :['a Number 'b Number a * b]
print mul2 2 [mul2 3 [mul2 4 5]]
'outer :['a Number
    'mid :['b Number
        'inner :['c Number a + b + c]
        inner 3]
    mid 20]
print outer 100
`);

// Scalar control flow pulled forward from stage 3:
// if/either/while, short-circuit and/or with an
// observable side effect, Long comparison truncation,
// bitwise words and shifts at the width.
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
print 6 band 3
print 6 bor 3
print 6 bxor 3
print bnot [0 !<]
print 1 shl 8
print 256 shr 8
print 1 shl 64
print 8 shr 100
`);

// Long comparison truncates a Number operand to 32
// bit; 2^32 does not fit the simulator's Number, so
// this declares the linux result.
await checkExpected("long comparison truncation", `
include "lib/core.cazz"
'big 4294967296
print [big = 0 !l]
print [big > 0 !l]
`, "Y\nN\n");

// A recursive naked function: the body calls itself,
// each activation on the hardware stack. The sim
// clause gives the simulator the same definition, so
// the outputs compare directly.
await checkAgainstSimulator("naked recursion (factorial)", `
include "lib/core.cazz"
'fact :[ naked 'n Number
    asm Number [
        "cmp rdi, 1"
        "ja fact_rec_@"
        "mov eax, 1"
        "ret"
        "fact_rec_@:"
        "push rdi"
        "dec rdi"
        "call fact"
        "pop rcx"
        "imul rax, rcx"
        "ret"
    ]
    sim '[ either n <= 1 [1] [n * fact [n - 1]] ] ]
print fact 8
`);

// Stack alignment at call sites is observable: a naked
// body entered by the SysV convention sees rsp % 16
// == 8, at statement level and inside an expression
// with a spilled operand alike.
await checkExpected("call-site stack alignment", `
include "lib/core.cazz"
'aligncheck :[ naked
    asm Number [
        "mov rax, rsp"
        "and rax, 15"
        "ret"
    ]
    sim '[ 8 ] ]
print aligncheck
'f :['n Number n + aligncheck]
print f 100
`, "8\n108\n");

// Inline asm with typed inputs, and the lib/linux.cazz
// syscall words writing through the kernel directly.
await checkExpected("inline asm and syscall write", `
include "lib/linux.cazz"
'msg "CIAO SYSCALL"
drop syscall4 SYS_write 1 [msg !addr] [msg #]
nl
'addasm :['a Number 'b Number
    asm Number [
        "mov rax, rdi"
        "add rax, rsi"
    ] a b]
print addasm 40 2
`, "CIAO SYSCALL\n42\n");

// Refusals: outside the covered set, named with their
// stage. (A bitwise word on constants folds to a
// literal and prints fine, checked above.)
async function checkRefusal(name: string, source: string, needle: string,
    target: "linux" | "freebsd" = "linux") {
    try {
        await compileCazzillo({
            files: { ...libFiles, "/main.cazz": source },
            entry: "/main.cazz", target, logLevel: "quiet",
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

// Stage-3 curated examples, each compared with the
// simulator byte for byte: arrays, structs, nested
// structs, the std stack, string join, foreach/forval
// and the dense struct program.
for (const example of [
    "core/14_string_join", "core/21_func4", "core/25_struct",
    "core/26_struct_accessor", "core/27_struct_in_struct",
    "core/28_array", "core/31_stack",
    "c64/85_C64_zp_foreach", "c64/86_C64_zp_forval",
    "core/98_C64_error_never", "c64/177_C64_struct_dense",
]) {
    await checkAgainstSimulator(`example ${example}`,
        read(`examples/${example}.cazz`));
}

// Arrays of every element class: literal and sized
// creation, at/change, length, nested arrays, passing
// and returning, zero-array, rom-array.
await checkAgainstSimulator("arrays dense", `
include "lib/core.cazz"
'nums array [10 20 30]
print nums at 0 + nums at 2
change nums 1 99
print nums
print nums #
'bytes array [200 !< 100 !< 50 !<]
print bytes
'longs array [70000 !l 5 !l]
print longs at 0 + longs at 1
'strs array ["CAZ" "ILLO"]
print strs
'grid array [array [1 2] array [3 4]]
print grid at 1 at 0
change grid 0 array [9 9]
print grid
'sized array 4 Number
zero-array sized
change sized 3 44
print sized
'rom rom-array Byte [14 46 72]
print rom
print rom at 2
'sumarr :['a array Number
  'total 0
  foreach a '_' 'v' [total: total + v]
  total]
print sumarr nums
'mk :['n Number
  'a array n Number
  'i 0
  while i < n [change a i i * i inc i]
  a]
print mk 5
'empty array 0 Number
print empty
print empty #
`);

// Packed aggregates (Perekk 2026-12-31): Byte/SByte/
// Bool one byte, Long/SLong four, in arrays and
// struct fields, no padding, strides observed
// through !addr. Native only: the simulator layout
// is logical.
await checkExpected("packed byte aggregates",
    read("tests/packed_probe.cazz"),
    "[200 100 50]\n1\n255\n[200 255 7]\n[5 -5 127]\n5,-5,127,\n" +
    "[Y N Y]\n2\n[0 0 0 44]\n[14 46 72]\n1\n" +
    "TAG: 3\nN: 70000\nSB: -9\nBIG: 3000000000\nOK: Y\nSL: -70000\nNAME: MIX\n" +
    "1\n8\n1\n4\n1\n" +
    "TAG: 250\nN: 70000\nSB: 12\nBIG: 5\nOK: Y\nSL: -70000\nNAME: MIX\n" +
    "[70000 5 3000000000]\n4\n4294967295\n[5 -70000]\n4\n" +
    "PACKED PROBE ALL OK\n");

// Structs: nested records, array fields, missing-field
// zero fill, field writes of every class, inc on a
// field, aliasing through assignment and parameters.
await checkAgainstSimulator("structs dense", `
include "lib/core.cazz"
struct Coord [ 'x Number 'y Number ]
struct Bag [
  'tag Byte 'name String 'big Long 'inner Coord
  'items array Number 'ok Bool 'n Number
]
'nums array [10 20 30]
'bag new Bag [
  'n 5 'inner new Coord [ 'y 20 'x 10 ] 'name "LOC"
  'tag 3 !< 'big 3000000000 !l 'items nums 'ok true
]
print bag
bag -> tag: 200 !<
inc bag -> n
bag -> name: "BAG"
change bag -> items 1 99
print nums at 1
print bag -> inner -> x + bag -> n
'bare new Bag [ 'n 9 'inner new Coord [ 'x 0 'y 0 ] ]
print bare
'alias bag
alias -> n: 42
print bag -> n
prin-values bag print ""
print-values bag
`);

// Strings: join chains, casts, at, length, foreach
// over a string, poke/peek through !addr.
await checkAgainstSimulator("strings dense", `
include "lib/core.cazz"
'a "CAZ"
'b a . "IL" . "LO"
print b
print b #
print b at 0 . b at 6
print 42 !str . "!"
print [70000 !l] !str
print 200 !< !str
foreach b 'i' 'c' [prin c]
print ""
poke [b !addr] 88 !<
print b
print peek [b !addr]
`);

// foreach/forval: nested same-name binders, snapshot
// semantics, future-element mutation, return in body,
// empty iterable, array of structs.
await checkAgainstSimulator("foreach dense", `
include "lib/std.cazz"
'arr array [1 2 3 4]
'acc 0
foreach arr 'i' 'v' [
  foreach arr 'i' 'v' [acc: acc + v]
  acc: acc + v
]
print acc
foreach arr 'k' 'v' [
  prin v prin ","
  v: 99
  change arr 2 30
]
print ""
'snap array [5 6 7]
'other array [9 9]
foreach snap '_' 'v' [prin v snap: other]
print ""
'find :['target Number
  foreach arr 'i' 'v' [if v = target [return i]]
  999]
print find 30
print find 77
forval arr 'v' '[prin v]
print ""
struct Point [ 'x Number 'y Number ]
'pts array [new Point [ 'x 7 'y 8 ] new Point [ 'x 9 'y 10 ]]
foreach pts '_' 'p' [print p -> x + p -> y]
print pts
`);

// Native-only: a missing struct field is zero-filled
// (a zero struct address prints zero fields), and
// cast_word, whose simulator form underflows.
await checkExpected("bare struct zero fields", `
include "lib/core.cazz"
struct Coord [ 'x Number 'y Number ]
struct Bag [ 'inner Coord 'n Number ]
'bare new Bag [ 'n 9 ]
print bare
prin bare
print ""
`, "INNER:\n  X: 0\n  Y: 0\nN: 9\n[INNER [X 0 Y 0] N 9]\n");
await checkExpected("scalar addr poke native", `
include "lib/core.cazz"
'n69 69
poke [n69 !addr] 240 !<
print n69
print peek [n69 !addr]
`, "240\n240\n");
await checkExpected("field and element addr native", `
include "lib/core.cazz"
struct Point [ 'x Number 'y Number ]
'p new Point [ 'x 1 'y 2 ]
poke [[p -> x] !addr] 77 !<
print p -> x
'arr array [10 20]
poke [[arr at 1] !addr] 99 !<
print arr
`, "77\n[10 99]\n");
await checkExpected("cast_bool string native", `
include "lib/core.cazz"
print true !str . false !str
`, "YN\n");
await checkExpected("cast_word native", `
include "lib/core.cazz"
'w 123 !word
print w
`, "123\n");

// Runtime traps: clear message on stderr, exit 1.
async function checkTrap(name: string, source: string, needle: string) {
    try {
        const native = await compileAndRun(source);
        check(name, native.code === 1 && (decoder.decode(native.stdout) + native.stderr).includes(needle),
            `(exit ${native.code}, out ${JSON.stringify(decoder.decode(native.stdout) + native.stderr)})`);
    } catch (e) {
        check(name, false, `(${(e as Error).message})`);
    }
}

await checkTrap("change out of range traps", `
include "lib/core.cazz"
'arr array [1 2 3]
change arr 3 99
`, "change index out of range");

// Bounds-check elimination, proof only: a guarded index
// into a known-length array emits no check; assignment
// between guard and change, or in a nested loop body,
// keeps the check and the trap.
{
    const proven = await compileAndRun(`
include "lib/core.cazz"
'arr array 100 Byte
'i 0
while i < 100 [change arr i 7 !< inc i]
print arr at 99
`);
    check("bounds proven change emits no check",
        proven.code === 0
        && decoder.decode(proven.stdout) === "7\n"
        && (proven.asm.includes("bounds proven")
            || proven.asm.includes("derived pointer store"))
        && !proven.asm.includes("index against length"));
}
await checkTrap("bounds guard invalidated by assignment traps", `
include "lib/core.cazz"
'arr array 100 Byte
'i 0
while i < 100 [i: 500 change arr i 7 !<]
`, "change index out of range");
{
    const accumulated = await compileAndRun(`
include "lib/core.cazz"
'a array [3 4 5]
'sum 0
'i 0
while i < 3 [sum: sum + [a at i] * [a at i] inc i]
print sum
`);
    check("promoted accumulator emits no left spill",
        accumulated.code === 0
        && decoder.decode(accumulated.stdout) === "50\n"
        && accumulated.asm.includes("promoted accumulator"));
}
{
    // Derived-pointer strength reduction: affine at
    // accesses in an inc loop become pointer registers
    // advanced at the inc; values identical to the plain
    // index computation, including access after the inc
    // and a packed Byte array.
    const derived = await compileAndRun(`
include "lib/core.cazz"
'a array 1000 Number
'b array 100 Byte
'i 0
'j 0
'k 0
'sum 0
while i < 1000 [change a i i % 97 inc i]
i: 0
while i < 100 [change b i [[[i * 3] % 251] !<] inc i]
j: 5
k: 0
while k < 10 [
  sum: sum + [[a at [[3 * 96] + k]] * [a at [[k * 96] + j]]]
  inc k
]
print sum
sum: 0
k: 0
while k < 40 [sum: sum + [b at [[k * 2] + 10]] inc k]
print sum
sum: 0
k: 0
while k < 10 [inc k sum: sum + [a at k]]
print sum
sum: 0
k: 0
while k < 100 [change b k 7 !< inc k]
print b at 99
`);
    check("derived pointer accesses keep values",
        derived.code === 0
        && decoder.decode(derived.stdout) === "2835\n5127\n55\n7\n"
        && derived.asm.includes("derived pointer advance")
        && derived.asm.includes("add r10, 768")
        && derived.asm.includes("add r11, 8")
        && derived.asm.includes("derived combine, no spill")
        && derived.asm.includes("derived pointer store"));
}
{
    // Branchless conditional xor: if/either assigning
    // x: x bxor K on a promoted global becomes cmov,
    // values identical in both branch directions.
    const branchless = await compileAndRun(`
include "lib/core.cazz"
'crc 0
'mix 0
'i 0
'flag true
while i < 16 [
  mix: crc band 32768
  crc: crc shl 1
  crc: crc band 65535
  if mix = 32768 [crc: crc bxor 4129]
  crc: crc bxor [i * 257]
  inc i
]
print crc
crc: either flag [crc bxor 255] [crc]
print crc
flag: false
crc: either flag [crc] [crc bxor 255]
print crc
if i < 100 [crc: crc bxor 1]
print crc
if i > 100 [crc: crc bxor 1]
print crc
`);
    check("branchless conditional xor keeps values",
        branchless.code === 0
        && decoder.decode(branchless.stdout)
            === "32511\n32256\n32511\n32510\n32510\n"
        && branchless.asm.includes("branchless conditional xor")
        && branchless.asm.includes("cmove")
        && branchless.asm.includes("cmovne")
        && branchless.asm.includes("cmovb")
        && branchless.asm.includes("cmova"));
}
{
    // Derived pointer with a variable step: the sieve
    // inner shape k: k + prime, nested inside a loop
    // whose own derived pointer holds r11, so the inner
    // pointer takes r10 once every change is covered.
    const stepped = await compileAndRun(`
include "lib/core.cazz"
'flags array 50000 Byte
'count 0
'i 0
'k 0
'prime 0
while i < 50000 [change flags i 1 !< inc i]
count: 1
i: 0
while i < 50000 [
  if [flags at i] = 1 !< [
    prime: [i + i] + 3
    k: i + prime
    while k < 50000 [
      change flags k 0 !<
      k: k + prime
    ]
    inc count
  ]
  inc i
]
print count
`);
    check("derived pointer variable step keeps values",
        stepped.code === 0
        && decoder.decode(stepped.stdout) === "9592\n"
        && stepped.asm.includes("derived pointer advance by step"));
}
await checkTrap("bounds guard invalidated by nested loop traps", `
include "lib/core.cazz"
'arr array 100 Byte
'i 0
'j 0
while i < 100 [
  j: 0
  while j < 2 [i: 500 inc j]
  change arr i 7 !<
]
`, "change index out of range");

await checkTrap("poke below 64 KiB traps", `
include "lib/core.cazz"
poke 1024 65 !<
`, "below 64 KiB");

await checkTrap("peek below 64 KiB traps", `
include "lib/core.cazz"
print peek 160
`, "below 64 KiB");

await checkTrap("out of memory traps", `
include "lib/core.cazz"
'big array 1000000000000 Number
print big #
`, "out of memory");

await checkTrap("error traps with position", `
include "lib/core.cazz"
print "before"
error "boom"
`, "boom");

// profile/time on clock_gettime: monotonic readings
// and a profiled busy loop in plausible milliseconds;
// absolute values are not asserted.
await checkExpected("time and profile", `
include "lib/linux.cazz"
't1 time
't2 time
print [t2 >= t1]
'ms profile [
  'i 0
  'sum 0
  while i < 200000 [sum: sum + i inc i]
  print sum
]
print [ms >= 0 !l]
print [ms < 10000 !l]
`, "Y\n19999900000\nY\nY\n");

// Stage 5 hot-global promotion: the most-referenced
// scalar globals live in callee-saved registers across
// calls and print runtime; a global whose address is
// taken stays in memory, so poking it writes the
// variable the program then reads.
await checkExpected("promoted globals across calls and print", `
include "lib/core.cazz"
'counter 0
'total 0
'poked 7
'bump :[inc counter total: total + counter]
'i 0
while i < 1000 [bump inc i]
print counter
print total
poke poked !addr 99
print poked
print counter + total
`, "1000\n500500\n99\n501500\n");

// Refusals that remain: compile-time forms and the
// scalar-expression address, named clearly.
await checkRefusal("gensym refused (compile-time)", `
include "lib/core.cazz"
'x gensym
print x
`, "compile-time");

await checkRefusal("addr of scalar expression refused", `
include "lib/core.cazz"
print [40 + 2] !addr
`, "assign it to a variable");

// Direct emitter execution: constant folding means a
// stage-1 program rarely reaches the arithmetic
// emitters, so drive their emitted lines in a hand
// harness and read the result back as the exit code
// (low byte). The push between operands is the
// emitter's own child epilogue, included verbatim.
async function checkEmitter(
    name: string,
    type: "plus" | "minus" | "mult" | "div" | "mod" | "cast_bool",
    left: number, right: number,
    leftType: string, rightType: string, outType: string,
    expectedExit: number,
) {
    const loc = { row: 1, col: 1, filename: "check_x86" };
    const child = (out: string, value: number) =>
        ({ type: "literal", txt: `${value}`, sourceTxt: `${value}`, loc, childs: [], out });
    const token = {
        type, txt: type, sourceTxt: type, loc,
        childs: type === "cast_bool" ? [child(leftType, left)]
            : [child(leftType, left), child(rightType, right)],
        out: outType,
    } as unknown as Token;
    const emitter = emittersX86[type];
    // Stage 5: a simple right operand (here a literal) is
    // not compiled at all -- the child prelude says so --
    // and the operator takes it as an immediate instead
    // of reading it from rax.
    const rightCompiled = type === "cast_bool"
        || emitter.childPrelude?.(token, 1, "linux") !== undefined;
    const lines = [
        "\t.intel_syntax noprefix",
        "\t.text",
        "\t.globl _start",
        "_start:",
        `\tmov rax, ${left}`,
        ...(emitter.childEpilogue?.(token, 0, "linux") ?? []),
        ...(rightCompiled && type !== "cast_bool" ? [`\tmov rax, ${right}`] : []),
        ...emitter.emit(token, "linux"),
        "\tmov rdi, rax",
        "\tmov eax, 60",
        "\tsyscall",
        "",
    ].join("\n").replaceAll("@", "_direct");
    const gas = gasComments(lines.split("\n")).join("\n");
    const id = caseIndex++;
    const asmPath = `${dir}/direct${id}.asm`;
    const objPath = `${dir}/direct${id}.o`;
    const binPath = `${dir}/direct${id}`;
    Deno.writeTextFileSync(asmPath, gas);
    const assembled = await runCommand("as", ["-o", objPath, asmPath]);
    const linked = assembled.success
        && await runCommand("ld", ["-o", binPath, objPath]);
    const ran = linked && await runCommand(binPath, []);
    check(name, ran !== false && ran.code === expectedExit,
        `(exit ${ran === false ? "build failed" : ran.code}, expected ${expectedExit})`);
}

await checkEmitter("emitter plus byte wraps", "plus",
    200, 100, "byte", "byte", "byte", 44);
await checkEmitter("emitter minus long wraps", "minus",
    0, 1, "long", "long", "long", 255);
await checkEmitter("emitter mult long masks", "mult",
    70001, 70000, "long", "long", "long",
    Number((70001n * 70000n) & 255n));
await checkEmitter("emitter div", "div",
    100, 7, "number", "number", "number", 14);
await checkEmitter("emitter div by zero long", "div",
    100, 0, "long", "long", "long", 255);
await checkEmitter("emitter mod by zero", "mod",
    100, 0, "long", "long", "long", 100);
await checkEmitter("emitter cast_bool", "cast_bool",
    5, 0, "number", "number", "bool", 1);

await checkExpected("empty program", `
include "lib/core.cazz"
`, "");

// The CLI path: linux run compiles, assembles, links
// and executes, showing the program output.
{
    const path = `${dir}/cli.cazz`;
    Deno.writeTextFileSync(path, `
include "lib/linux.cazz"
print "CLI"
print SYS_write + 41
`);
    const ran = await runCommand(Deno.execPath(),
        ["run", "--allow-all", root + "cazz.ts", "linux", "run", path, "--quiet"],
        root);
    check("CLI linux run", ran.success
        && decoder.decode(ran.stdout) === "CLI\n42\n",
        `(exit ${ran.code}, stdout ${JSON.stringify(decoder.decode(ran.stdout))})`);
}


// Stage 4: the FreeBSD variant, compile-only. The asm
// is assembled and cross-linked with the local GNU
// as/ld (generic ELF emulation; the brand note is in
// the generated source), inspected with readelf, and
// never run here.
async function compileFreeBsd(source: string) {
    const id = caseIndex++;
    const files = { ...libFiles, "/main.cazz": source };
    const { asm } = await compileCazzillo({
        files, entry: "/main.cazz", target: "freebsd", logLevel: "quiet",
    });
    const asmPath = `${dir}/fbsd${id}.asm`;
    const objPath = `${dir}/fbsd${id}.o`;
    const binPath = `${dir}/fbsd${id}`;
    Deno.writeTextFileSync(asmPath, asm);
    const assembled = await runCommand("as", ["-o", objPath, asmPath]);
    if (!assembled.success) throw new Error(`as failed: ${assembled.stderr}`);
    const linked = await runCommand("ld", ["-o", binPath, objPath]);
    if (!linked.success) throw new Error(`ld failed: ${linked.stderr}`);
    const notes = await runCommand("readelf", ["-h", "-l", "-n", binPath]);
    return {
        asm,
        size: Deno.statSync(binPath).size,
        readelf: decoder.decode(notes.stdout),
    };
}

{
    // Representative program: print, a direct syscall
    // write twice (the shim label must not collide),
    // time/profile, arena allocation.
    const probe = await compileFreeBsd(`
include "lib/freebsd.cazz"
print "CIAO FREEBSD"
'msg "VIA SYSCALL"
drop syscall4 SYS_write 1 [msg !addr] [msg #]
nl
drop syscall4 SYS_write 1 [msg !addr] [msg #]
nl
'arr array [10 20 30]
print arr
't1 time
print [t1 >= 0 !l]
'ms profile [print "PROFILED"]
print [ms >= 0 !l]
`);
    const asm = probe.asm;
    check("freebsd brand note in asm",
        asm.includes('.section .note.tag,"a",%note')
        && asm.includes('.asciz "FreeBSD"')
        && asm.includes(".4byte 1000000")
        && asm.includes("NT_FREEBSD_ABI_TAG"));
    check("freebsd syscall numbers in asm",
        asm.includes("mov eax, 477")          // mmap
        && asm.includes("mov eax, 73")        // munmap
        && asm.includes("mov r10d, 0x1002")   // MAP_PRIVATE|MAP_ANON
        && asm.includes("mov eax, 232")       // clock_gettime
        && asm.includes("mov edi, 4")         // CLOCK_MONOTONIC
        && asm.includes("mov eax, 1"));       // exit
    check("freebsd carry error shim in asm",
        asm.includes("jc .Lgrow_fail")
        && asm.includes("jc .Lwrite_done")
        && (asm.match(/neg rax/g) ?? []).length >= 2);
    check("freebsd cross-linked ELF has PT_NOTE, no INTERP",
        probe.readelf.includes("NOTE")
        && probe.readelf.includes("FreeBSD")
        && !probe.readelf.includes("INTERP"),
        `(${probe.size} bytes)`);
}

// The SYS_* constants of lib/freebsd.cazz fold to the
// verified FreeBSD numbers.
{
    const { asm } = await compileFreeBsd(`
include "lib/freebsd.cazz"
print SYS_exit
print SYS_read
print SYS_write
print SYS_open
print SYS_close
print SYS_break
print SYS_ioctl
print SYS_clock_gettime
print SYS_nanosleep
print SYS_mmap
print SYS_openat
`);
    const numbers = [1, 3, 4, 5, 6, 17, 54, 232, 240, 477, 499];
    check("freebsd SYS_* constants",
        numbers.every(n => asm.includes(`# NUMBER ${n}`)),
        `(${numbers.join(" ")})`);
}

// nanosleep and the Termios surface kept from the old
// lib file still compile on the variant. The
// nanosecond scale folds to one imul by 1000000
// after the modulo, in the asm.
{
    const { asm } = await compileFreeBsd(`
include "lib/freebsd.cazz"
nanosleep 1100
'tio new Termios []
'r syscall4 SYS_ioctl 0 9999 [tio !addr]
print r
`);
    check("freebsd nanosleep and Termios compile",
        asm.includes("# NUMBER 240")
        && asm.includes("imul rax, rax, 1000000"));
}

// nanosleep is the same word in both twin
// libraries (Ottavio, 2027-01-01): it existed
// only on FreeBSD, so a program including only
// lib/{target}.cazz and calling it (the Game of
// Life example) did not port. And the old body
// folded msec into the timespec nanosecond
// field, EINVAL at msec >= 1000 on both kernels:
// 1100 ms must really elapse on Linux here; the
// FreeBSD form is the same split, compile-only
// above, run natively only on azucena.
await checkExpected("linux nanosleep over one second", `
include "lib/std.cazz"
include "lib/{target}.cazz"
include "lib/os.cazz"
't0 now-ms
nanosleep 1100
print [now-ms - t0 >= 1000]
`, "Y\n");

// Refusals name the same reasons on freebsd.
await checkRefusal("freebsd gensym refused (compile-time)", `
include "lib/core.cazz"
'x gensym
print x
`, "compile-time", "freebsd");

// Linux regression: no brand note, Linux numbers. The
// hello program never allocates, so its asm carries no
// mmap at all (lazy segments); the heap program carries
// the Linux mmap/munmap numbers and flags.
if (hello !== undefined && heap193 !== undefined) {
    check("linux asm has no brand note, Linux numbers",
        !hello.asm.includes(".note.tag")
        && !hello.asm.includes("mov eax, 9")
        && heap193.asm.includes("mov eax, 9")
        && heap193.asm.includes("mov eax, 11")
        && heap193.asm.includes("mov r10d, 0x22")
        && heap193.asm.includes("mov eax, 60"));
}


// OS base library (Teresa, 2026-12-30), group 1:
// args/env over the _start vector. Linux runs with
// real argv/env; FreeBSD is compile-only, asm
// inspected for the rdi vector store.
await checkExpected("os args and env", `
include "lib/std.cazz"
include "lib/linux.cazz"
include "lib/os.cazz"
'a args
print a #
print a at 0
print a at 1
print program-name # > 0
print get-env "CAZZILLO_PROBE"
print get-env "CAZZILLO_PROBE_LONG"
print [get-env "CAZZILLO_PROBE_ABSENT_XYZ"] = ""
print env # > 0
`, "2\nuno\ndue tre\nY\nvalore\n/tmp/tommaso_Xauthority\nY\nY\n",
    { args: ["uno", "due tre"],
      env: { CAZZILLO_PROBE: "valore",
             CAZZILLO_PROBE_LONG: "/tmp/tommaso_Xauthority" } });
{
    const { asm } = await compileFreeBsd(`
include "lib/std.cazz"
include "lib/freebsd.cazz"
include "lib/os.cazz"
print args #
print get-env "HOME"
`);
    check("freebsd os vector from rdi",
        asm.includes("mov QWORD PTR [rip + __cazz_os_vector], rdi")
        && asm.includes("__cazz_os_vector:"));
}


// OS base group 2: stdin line/key, declared EOF.
await checkExpected("os stdin line and key", `
include "lib/std.cazz"
include "lib/linux.cazz"
include "lib/os.cazz"
print read-line
print read-line
print [stdin-eof?] !
print read-key
drop read-key
print stdin-eof?
`, "prima\n\nY\n88\nY\n", { stdin: "prima\n\nX" });
{
    const { asm } = await compileFreeBsd(`
include "lib/std.cazz"
include "lib/freebsd.cazz"
include "lib/os.cazz"
print read-line
print read-key
`);
    check("freebsd os stdin read number and shim",
        asm.includes("# NUMBER 3") && asm.includes("neg rax"));
}

// OS base group 3: filesystem. Linux runs the probe
// source itself in a fresh temporary directory (it
// creates and removes its own files and prints one
// ok line per comparison); FreeBSD is compile-only,
// asm inspected for the syscall numbers and the
// stat/dirent offsets of the ino64 layout.
{
    const fsDir = `${dir}/fsprobe`;
    Deno.mkdirSync(fsDir);
    const probe = read("tests/os_fs_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "OS FS PROBE ALL OK\n";
    await checkExpected("os filesystem probe", probe, expected,
        { cwd: fsDir });
    check("os filesystem probe cleans up",
        [...Deno.readDirSync(fsDir)].length === 0);
}
{
    const { asm } = await compileFreeBsd(
        read("tests/os_fs_probe.cazz"));
    const numbers = [552, 554, 136, 137, 10, 128, 326, 12];
    check("freebsd os filesystem syscall numbers",
        numbers.every(n => asm.includes(`# NUMBER ${n}`)),
        `(${numbers.join(" ")})`);
    check("freebsd os filesystem stat/dirent offsets",
        asm.includes("# NUMBER 112") && asm.includes("# NUMBER 24")
        && asm.includes("neg rax"));
}

// OS base group 4: exit code, sleep, civil
// date/time (UTC declared). Linux runs both probes;
// the exit probe must stop at code 7. FreeBSD is
// compile-only, asm inspected for exit 1,
// clock_gettime 232, nanosleep 240.
{
    const probe = read("tests/os_time_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "OS TIME PROBE ALL OK\n";
    await checkExpected("os time probe", probe, expected);
    const exitRun = await compileAndRun(read("tests/os_exit_probe.cazz"));
    check("os exit code 7",
        exitRun.code === 7
        && decoder.decode(exitRun.stdout) === "before exit\n",
        `(exit ${exitRun.code})`);
}
{
    const { asm } = await compileFreeBsd(
        read("tests/os_time_probe.cazz"));
    check("freebsd os time syscall numbers",
        asm.includes("# NUMBER 232") && asm.includes("# NUMBER 240")
        && asm.includes("neg rax"));
    const exitAsm = (await compileFreeBsd(
        read("tests/os_exit_probe.cazz"))).asm;
    check("freebsd os exit syscall number",
        exitAsm.includes("# NUMBER 1"));
}

// OS base group 5: TCP sockets and poll, loopback
// client/server in one process on an ephemeral
// port. FreeBSD is compile-only, asm inspected for
// the socket syscall numbers and SOL_SOCKET.
{
    const probe = read("tests/os_socket_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "OS SOCKET PROBE ALL OK\n";
    await checkExpected("os socket probe", probe, expected);
}
{
    const { asm } = await compileFreeBsd(
        read("tests/os_socket_probe.cazz"));
    const numbers = [30, 32, 97, 98, 104, 105, 106, 209, 65535];
    check("freebsd os socket syscall numbers",
        numbers.every(n => asm.includes(`# NUMBER ${n}`))
        && asm.includes("neg rax"),
        `(${numbers.join(" ")})`);
}

// OS base group 6: Unix-domain sockets, loopback
// client/server in one process over a filesystem
// socket in a temp directory (Renato, 2026-12-31,
// the X11 foundation). FreeBSD is compile-only, asm
// inspected for AF_UNIX and the path capacity.
{
    const unixDir = `${dir}/unixprobe`;
    Deno.mkdirSync(unixDir);
    const probe = read("tests/os_unix_probe.cazz");
    const expected = probe.split("\n")
        .filter(line => line.startsWith('check "'))
        .map(line => `ok ${line.split('"')[1]}\n`).join("")
        + "OS UNIX PROBE ALL OK\n";
    await checkExpected("os unix socket probe", probe, expected,
        { cwd: unixDir });
    check("os unix socket probe cleans up",
        [...Deno.readDirSync(unixDir)].length === 0);
}
{
    const { asm } = await compileFreeBsd(
        read("tests/os_unix_probe.cazz"));
    check("freebsd os unix socket numbers",
        asm.includes("# NUMBER 97") && asm.includes("cmp rax, 103")
        && asm.includes("neg rax"),
        "(socket 97, sun_path capacity 103)");
}

// Same source, both systems (Carlo, 2027-01-01):
// portable programs write include "lib/{target}.cazz"
// once and the compiler picks the linux or freebsd
// twin library, so there is no include to change on
// azucena and no twin copy to drift (the old
// bench/os-lib/*_freebsd.cazz copies had fallen
// behind: retro 62 lines, x11 40). The small program
// proves the substitution picks different syscall
// numbers from one text; the graphics probes and
// demos 219-223 then cross-compile for freebsd
// through the CLI, exactly the command AZUCENA.md
// gives Perekk, in a fresh process for the same
// .caxx/OOM reason as the Xvfb groups. Running them
// is the native test on azucena, never claimed here.
{
    const source = `
include "lib/{target}.cazz"
print SYS_write
`;
    const linux = await compileCazzillo({
        files: { ...libFiles, "/main.cazz": source },
        entry: "/main.cazz", target: "linux", logLevel: "quiet",
    });
    const freebsd = await compileFreeBsd(source);
    check("{target} include picks the twin library",
        linux.asm.includes("# NUMBER 1")
        && freebsd.asm.includes("# NUMBER 4")
        && freebsd.asm.includes('.asciz "FreeBSD"'),
        "(SYS_write 1 on linux, 4 on freebsd, same source)");
}
for (const program of [
    "tests/x11_probe.cazz",
    "tests/retro_probe.cazz",
    "tests/native_probe.cazz",
    "tests/retro_sound_probe.cazz",
    "examples/x86/219_X11_window.cazz",
    "examples/x86/220_retro_balls.cazz",
    "examples/x86/221_retro_sprites.cazz",
    "examples/x86/222_retro_patterns.cazz",
    "examples/x86/223_native_interface.cazz",
]) {
    const built = await runCommand(Deno.execPath(),
        ["run", "--allow-all", root + "cazz.ts",
         "freebsd", "compile", program], root);
    const binary = root + program.replace(/\.cazz$/, "");
    let branded = false;
    try {
        branded = Deno.readTextFileSync(binary + ".asm")
            .includes('.asciz "FreeBSD"');
    } catch { /* compile failed, reported below */ }
    check(`freebsd same-source compile ${program}`,
        built.success && branded,
        built.success ? "" : `(CLI compile failed: ${built.stderr})`);
    try { Deno.removeSync(binary); } catch { /* gone */ }
    try { Deno.removeSync(binary + ".asm"); } catch { /* gone */ }
}

console.log(failures === 0
    ? `check_x86: all ${checks} checks passed`
    : `check_x86: ${failures} of ${checks} checks FAILED`);
Deno.exit(failures === 0 ? 0 : 1);
