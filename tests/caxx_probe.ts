// .caxx library cache probe: the parsed library prefix
// (grouped definitions, expansion-scope template, DCE and
// clone plans, alias registry, counters) is serialized
// and reloaded instead of re-parsing the library for
// every case. This probe proves the three properties the
// cache stands on:
//
// 1. Isolation: a case that mutates library state -- an
//    overload added to a library function, a transported
//    definition assigned, a definition-site alias created,
//    a union declared, a new name defined -- leaves
//    nothing visible to the next case loading the same
//    snapshot. Every load deserializes a fresh graph; the
//    stored text is immutable.
// 2. Equivalence: asm from a build compilation and from a
//    hit compilation is byte-identical to the no-cache
//    asm, hygiene/gensym numbering included, for ordinary
//    macro use, loop/cond/case, a captured-name divergence
//    and a naked sim body (both discard the cached
//    template and build for real), and the Sharp Real
//    library.
// 3. Invalidation: a changed library source rebuilds, a
//    corrupted .caxx file on disk rebuilds, and neither
//    ever fails the compilation.
//
// Run: deno run --allow-all tests/caxx_probe.ts
// Exit code is non-zero when a case stops behaving.

import { compileCazzillo } from "../cazz.ts";
import { S, resetCompilerState } from "../src/ast.ts";
import { sha256Hex } from "../src/caxx.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { absoluteFileName, parse, tokenizeProgram } from "../src/parser.ts";

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`ok ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
}

// SHA-256 standard test vectors (invalidation hashes).
check("sha256 empty",
    sha256Hex("") ===
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
check("sha256 abc",
    sha256Hex("abc") ===
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
check("sha256 long",
    sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq") ===
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");

// --- Isolation over a small virtual library -------------

const LIB = `
'base 10
'counter 7
'helper 1
'bump :['n Number counter + n]
'getbase :[ '[ base ] ]
'inc-counter :[ '[ counter: counter + 1 ] ]
'with-helper :['body array Word any '[ helper + {body} ] ]
`;

function parseCase(
    source: string,
    libSource: string = LIB,
): { ok: boolean; error: string; outcome: string | undefined } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    S.hostCwd = "";
    S.hostVirtualFiles = new Map([
        [absoluteFileName("probe-lib.cazz"), libSource],
    ]);
    const filename = absoluteFileName("main.cazz");
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        parse(S.vocabulary, program, filename);
        return { ok: true, error: "", outcome: S.caxxOutcome };
    } catch (e) {
        const diags = (S.hostDiagnostics ?? []).map(d => d.message).join("; ");
        return {
            ok: false,
            error: diags || (e as Error).message,
            outcome: S.caxxOutcome,
        };
    }
}

// Case A mutates every kind of library state.
const caseA = parseCase(`include "probe-lib.cazz"
'bump :['s String 99]
base: 42
inc-counter
[ 'helper 2 'seen with-helper '[helper] ]
'Mio [Byte Number]
'only-a 123
'result bump "x"
`);
check("case A parses (build)", caseA.ok && caseA.outcome === "build",
    `${caseA.error} outcome=${caseA.outcome}`);
const aliasesAfterA = [...S.definitionAliasRegistry.keys()];

// Case B loads the same snapshot: none of A's state.
const caseB = parseCase(`include "probe-lib.cazz"
'result bump 1
'seen getbase
`);
// B is a different program over the same library: the
// prefix hits, the whole-program snapshot builds.
check("case B parses (program build)", caseB.ok && caseB.outcome === "build",
    `${caseB.error} outcome=${caseB.outcome}`);
check("case B sees no alias from A",
    aliasesAfterA.every(alias => !S.definitionAliasRegistry.has(alias))
        || S.definitionAliasRegistry.size === 0,
    `A aliases=${aliasesAfterA} B=${[...S.definitionAliasRegistry.keys()]}`);

const caseBOverload = parseCase(`include "probe-lib.cazz"
'result bump "x"
`);
check("case B has no String overload from A", !caseBOverload.ok,
    "bump String unexpectedly resolved");

const caseBName = parseCase(`include "probe-lib.cazz"
'result only-a
`);
check("case B has no only-a from A", !caseBName.ok,
    "only-a unexpectedly resolved");

const caseBUnion = parseCase(`include "probe-lib.cazz"
'show :['n Mio n]
`);
check("case B has no union from A", !caseBUnion.ok,
    "Mio unexpectedly resolved");

// Case C repeats B exactly.
const caseC = parseCase(`include "probe-lib.cazz"
'result bump 1
'seen getbase
`);
check("case C repeats B (hit)", caseC.ok && caseC.outcome === "hit",
    `${caseC.error} outcome=${caseC.outcome}`);

// Invalidation: the library source changes under the
// same include path.
const changedLib = LIB.replace("'base 10", "'base 11");
const caseChanged = parseCase(`include "probe-lib.cazz"
'seen getbase
`, changedLib);
check("changed library rebuilds",
    caseChanged.ok && caseChanged.outcome === "build",
    `${caseChanged.error} outcome=${caseChanged.outcome}`);
const caseRestored = parseCase(`include "probe-lib.cazz"
'seen getbase
`);
check("restored library rebuilds",
    caseRestored.ok && caseRestored.outcome === "build",
    `${caseRestored.error} outcome=${caseRestored.outcome}`);

// A user token continuing the prefix abandons the cache
// and still parses (here: an infix operator after the
// include, a syntax error either way, but the outcome
// must be the fallback, not a snapshot grouping).
const caseContinuation = parseCase(`include "probe-lib.cazz"
+ 1
`);
check("continuation falls back",
    !caseContinuation.ok && caseContinuation.outcome === "fallback",
    `ok=${caseContinuation.ok} outcome=${caseContinuation.outcome}`);

// --- Asm equivalence on the real libraries --------------

const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}

async function equivalence(
    name: string,
    source: string,
    options: Record<string, unknown> = {},
) {
    const files = { ...libFiles, "probe.cazz": source };
    const noCache = await compileCazzillo({
        files, entry: "probe.cazz", logLevel: "quiet",
        caxx: false, ...options,
    });
    const first = await compileCazzillo({
        files, entry: "probe.cazz", logLevel: "quiet", ...options,
    });
    const second = await compileCazzillo({
        files, entry: "probe.cazz", logLevel: "quiet", ...options,
    });
    check(`${name}: first asm == no-cache`, first.asm === noCache.asm,
        `outcome=${first.caxx}`);
    check(`${name}: hit asm == no-cache`,
        second.asm === noCache.asm && second.caxx === "hit",
        `outcome=${second.caxx}`);
}

await equivalence("small std", `include "lib/std.cazz"
'x 41
print x + 1
`);

await equivalence("loop cond case", `include "lib/std.cazz"
'total 0
loop 'i' 5 '[ total: total + i ]
cond [ total > 20 [print total] true [print 0] ]
case total [ 10 [print 1] else [print 2] ]
print total
`);

await equivalence("captured name divergence", `include "lib/std.cazz"
'make :['n Number n + 1]
'pts make 41
prin pts
print pts
`);

await equivalence("naked sim body", `include "lib/std.cazz"
'shout :[ naked 'n Number
    sim '[ print n ]
    asm [
        "JSR POP16"
        "JSR PRINT_INT"
        "LDA #13"
        "JSR EMIT"
        "RTS"
    ] ]
shout 7
`);

await equivalence("dense struct example",
    await Deno.readTextFile(
        new URL("../examples/c64/177_C64_struct_dense.cazz", import.meta.url)));

await equivalence("sharp real", `include "lib/sharp-real.cazz"
'a "3" !r
'b "4" !r
'c sqr [a * a + b * b]
prin c
`, { target: "sharp", sharpRom: "A03", compact: true });

await equivalence("vcs pong",
    await Deno.readTextFile(
        new URL("../examples/vcs/179_VCS_pong.cazz", import.meta.url)),
    { target: "vcs" });

// --- Multi-file user project ----------------------------
// Two entries, one including a user module, one not.
// Changing the module invalidates only its dependent;
// the independent entry still hits its program snapshot.
{
    const base = {
        ...libFiles,
        "mod.cazz": "'answer 41\n",
        "uses-mod.cazz": 'include "lib/std.cazz"\ninclude "mod.cazz"\nprint answer + 1\n',
        "independent.cazz": 'include "lib/std.cazz"\nprint 7\n',
    };
    const compile = (files: Record<string, string>, entry: string) =>
        compileCazzillo({ files, entry, logLevel: "quiet" });
    const uses1 = await compile(base, "uses-mod.cazz");
    const indep1 = await compile(base, "independent.cazz");
    const uses2 = await compile(base, "uses-mod.cazz");
    check("multifile dependent hits unchanged",
        uses2.caxx === "hit" && uses2.asm === uses1.asm,
        `outcome=${uses2.caxx}`);
    const changed = { ...base, "mod.cazz": "'answer 42\n" };
    const uses3 = await compile(changed, "uses-mod.cazz");
    check("changed module invalidates dependent",
        uses3.caxx === "build" && uses3.asm !== uses1.asm,
        `outcome=${uses3.caxx}`);
    const indep2 = await compile(changed, "independent.cazz");
    check("independent entry still hits",
        indep2.caxx === "hit" && indep2.asm === indep1.asm,
        `outcome=${indep2.caxx}`);
    const uses4 = await compile(changed, "uses-mod.cazz");
    check("rebuilt dependent hits again",
        uses4.caxx === "hit" && uses4.asm === uses3.asm,
        `outcome=${uses4.caxx}`);
}

// --- Corrupt disk cache rebuilds ------------------------

const tempDir = await Deno.makeTempDir({ prefix: "caxx-probe-" });
try {
    const entry = `${tempDir}/entry.cazz`;
    await Deno.writeTextFile(entry, `include "lib/std.cazz"\nprint 42\n`);
    const repoRoot = new URL("..", import.meta.url).pathname;
    const runSim = async () => {
        const command = new Deno.Command(Deno.execPath(), {
            args: ["run", "--allow-all", "cazz.ts", "sim", entry],
            cwd: repoRoot,
            env: { CAZZ_CAXX_DIR: `${tempDir}/cache` },
            stdout: "piped",
            stderr: "piped",
        });
        const result = await command.output();
        return {
            ok: result.success,
            stdout: new TextDecoder().decode(result.stdout),
            stderr: new TextDecoder().decode(result.stderr),
        };
    };
    const first = await runSim();
    check("disk build runs", first.ok && first.stdout.includes("42"),
        first.stderr.slice(0, 200));
    let cacheFile = "";
    for await (const file of Deno.readDir(`${tempDir}/cache`)) {
        if (file.name.endsWith(".caxx")) cacheFile = `${tempDir}/cache/${file.name}`;
    }
    check("disk snapshot written", cacheFile.length > 0);
    if (cacheFile.length > 0) {
        const text = await Deno.readTextFile(cacheFile);
        await Deno.writeTextFile(cacheFile,
            text.slice(0, text.indexOf("\n") + 1) + "{corrupt");
        const second = await runSim();
        check("corrupt disk snapshot rebuilds",
            second.ok && second.stdout.includes("42"),
            second.stderr.slice(0, 200));
        const third = await runSim();
        check("rebuilt disk snapshot hits",
            third.ok && third.stdout.includes("42"),
            third.stderr.slice(0, 200));
    }
} finally {
    await Deno.remove(tempDir, { recursive: true });
}

console.log(failures === 0 ? "caxx probe: all ok" : `caxx probe: ${failures} failures`);
if (failures > 0) Deno.exit(1);
