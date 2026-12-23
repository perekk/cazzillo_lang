// Native x86-64 checks (docs/x86-plan.md, stage 1):
// compile curated programs for target "linux", assemble
// with GNU as, link with GNU ld, run the static binary
// and compare stdout and exit code with the simulator
// (or with a declared expected output where the 64-bit
// Number width or the simulator's console encoding makes
// the outputs differ by design). Refusals are checked
// too: forms outside stage 1 must fail with a clear
// "not yet supported on x86" diagnostic naming the stage.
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

async function runCommand(cmd: string, args: string[], cwd?: string) {
    const out = await new Deno.Command(cmd, {
        args, cwd, stdout: "piped", stderr: "piped",
    }).output();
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
async function compileAndRun(source: string) {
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
    const ran = await runCommand(binPath, []);
    return {
        asm,
        stdout: ran.stdout,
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

async function checkExpected(name: string, source: string, expected: string) {
    try {
        const native = await compileAndRun(source);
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

// Curated examples that are straight-line already.
const hello = await checkAgainstSimulator(
    "example 05_string", read("examples/05_string.cazz"));

// Example 01 emits byte 147 (clear screen) and 13: the
// native binary writes those raw bytes, while the
// simulator console UTF-8-encodes 147 and flushes its
// buffer with an extra newline, so this one declares
// its expected native output.
await checkExpected("example 01_sum (raw emit bytes)",
    read("examples/01_sum.cazz"),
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

// Refusals: outside stage 1, named with their stage.
// (A bitwise word on constants folds to a literal and
// prints fine, checked above; on variables it is
// refused at the variable until stage 3.)
async function checkRefusal(name: string, source: string, needle: string) {
    try {
        await compileCazzillo({
            files: { ...libFiles, "/main.cazz": source },
            entry: "/main.cazz", target: "linux", logLevel: "quiet",
        });
        check(name, false, "(compiled, expected refusal)");
    } catch (e) {
        const diagnostics = (e as { diagnostics?: { message: string }[] })
            .diagnostics ?? [];
        const text = diagnostics.map(d => d.message).join("\n")
            || (e as Error).message;
        check(name, text.includes("not yet supported on x86")
            && text.includes(needle), `(${text.split("\n")[0]})`);
    }
}

await checkRefusal("variable refused (stage 2)", `
include "lib/core.cazz"
'x 5
print x
`, "stage 2");

await checkRefusal("function refused (stage 2)", `
include "lib/core.cazz"
'f :['v Number v + 1]
print f 41
`, "stage 2");

await checkRefusal("while refused (stage 3)", `
include "lib/core.cazz"
while true [print 1]
`, "stage 3");

await checkRefusal("comparison refused (stage 3)", `
include "lib/core.cazz"
print 1 < 2
`, "stage 3");

await checkRefusal("array refused", `
include "lib/core.cazz"
'arr array [1 2 3]
print arr
`, "not yet supported on x86");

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
    const child = (out: string) =>
        ({ type: "literal", txt: "0", sourceTxt: "0", loc, childs: [], out });
    const token = {
        type, txt: type, sourceTxt: type, loc,
        childs: type === "cast_bool" ? [child(leftType)]
            : [child(leftType), child(rightType)],
        out: outType,
    } as unknown as Token;
    const emitter = emittersX86[type];
    const lines = [
        "\t.intel_syntax noprefix",
        "\t.text",
        "\t.globl _start",
        "_start:",
        `\tmov rax, ${left}`,
        ...(emitter.childEpilogue?.(token, 0, "linux") ?? []),
        ...(type === "cast_bool" ? [] : [`\tmov rax, ${right}`]),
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

console.log(failures === 0
    ? `check_x86: all ${checks} checks passed`
    : `check_x86: ${failures} of ${checks} checks FAILED`);
Deno.exit(failures === 0 ? 0 : 1);
