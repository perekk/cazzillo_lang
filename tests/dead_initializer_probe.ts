// Dead-initializer semantics probe: a value definition
// nobody reads is dead only when its initializer is
// pure. A pure initializer has no side effect, so its
// value can be discarded with the definition; an
// initializer that is not proven pure must still be
// evaluated, result discarded, exactly like an explicit
// drop (Perekk, 2027-01-01: "Occorre valutarla se non
// è una funzione pura"). Before the fix the counter
// example below printed 0, 1, 2, 2 in the simulator:
// 'x avanza never ran, because the unused-definition
// removal spliced the call away with the definition.
//
// Purity is conservative and shared by every backend
// and the simulator: literals, variable reads, pure
// operations, reads through pointers, either/if/while
// over pure parts, an allocation nobody can reach, and
// a call to a function proven pure on its body as
// written (writes to its own locals only; recursion,
// asm, naked and macro signatures answer impure). In
// doubt the initializer evaluates.
//
// In a macro expansion program the rule applies only
// inside a definition body: the template's top-level
// definitions are transported scope, and evaluating
// their initializers again at expansion time would
// repeat effects that belong to the real execution.
//
// Run: deno run --allow-all tests/dead_initializer_probe.ts
// Exit code is non-zero when a case stops behaving.

import { compileCazzillo } from "../cazz.ts";
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`ok ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
}

function runSim(source: string): string {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    const filename = "probe.cazz";
    const lines: string[] = [];
    const originalLog = console.log;
    // Capture from parse on: a macro body runs at
    // expansion time, and its prints are part of the
    // observable behaviour under test.
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        const ast = parse(S.vocabulary, program, filename);
        optimizeSecondPass(ast);
        checkForUnusedCode(ast);
        buildLinks(ast, undefined);
        sim(S.vocabulary, ast, false);
        return lines.join("\n");
    } finally {
        console.log = originalLog;
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"\n`;
const COUNTER = `${HEAD}'contatore 0\n'avanza :[\n  contatore: contatore + 1\n  contatore\n]\n`;

// The repro, as a user writes it: the never-read 'x
// still runs avanza, drop runs it again, the read 'y
// is ordinary. 1, 2, 3, 3 -- each line advances once.
check("never-read impure initializer evaluates",
    runSim(`${COUNTER}'x avanza\nprint contatore\ndrop avanza\nprint contatore\n'y avanza\nprint y\nprint contatore\n`)
        === "1\n2\n3\n3");

// The same inside a function body: the dead local's
// initializer runs on every call.
check("dead local in a function evaluates",
    runSim(`${COUNTER}'f :[\n  'locale avanza\n  42\n]\nprint f\nprint f\nprint contatore\n`)
        === "42\n42\n2");

// Impure call nested in a larger expression: the whole
// initializer evaluates, not just a bare call shape.
check("impure call nested in an expression evaluates",
    runSim(`${COUNTER}'x avanza + 100\nprint contatore\n`)
        === "1");

// A macro expanding to a definition with an impure
// initializer: the spliced definition is never read,
// and still evaluates in the final program.
check("macro-spliced dead definition evaluates",
    runSim(`${COUNTER}'con-avanza :[ '[ 'z avanza ] ]\ncon-avanza\nprint contatore\n`)
        === "1");

// A dead local inside a macro body evaluates when the
// macro expands, once per expansion. The effect here
// is a compile-time print: a macro body cannot call a
// runtime function over runtime-assigned state, and the
// unknown guard refuses that shape before DCE matters.
check("dead local in a macro body evaluates at expansion",
    runSim(`${HEAD}'m :[\n  'locale either true [print "espando" 7] [0]\n  '[ 7 ]\n]\nprint m\nprint m\n`)
        === "espando\nespando\n7\n7");

// Pure dead initializer: eliminated, asm byte-identical
// to the program without the definition. The variable
// read keeps the expression from constant-folding away
// before the unused pass, so this really exercises the
// removal.
const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`/lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}
async function compileAsm(source: string): Promise<string> {
    const result = await compileCazzillo({
        files: { ...libFiles, "/main.cazz": source },
        entry: "/main.cazz",
        logLevel: "quiet",
    });
    return result.asm;
}
const pureWith = await compileAsm(
    `${HEAD}'base 40\n'morto base + 2\nprint base\n`);
const pureWithout = await compileAsm(
    `${HEAD}'base 40\nprint base\n`);
check("pure dead initializer is eliminated from asm",
    pureWith === pureWithout);

// A call to a function proven pure on its body is a
// pure initializer too: discarded with the definition.
const pureCallWith = await compileAsm(
    `${HEAD}'somma :['a Number 'b Number a + b]\n'base 40\n'morto somma base 2\nprint base\n`);
const pureCallWithout = await compileAsm(
    `${HEAD}'somma :['a Number 'b Number a + b]\n'base 40\nprint base\n`);
check("pure call dead initializer is eliminated from asm",
    pureCallWith === pureCallWithout);

// Impure dead initializer on a real target: the call
// stays in the asm, so the program differs from the
// one without the definition.
const impureWith = await compileAsm(
    `${COUNTER}'x avanza\nprint contatore\n`);
const impureWithout = await compileAsm(
    `${COUNTER}print contatore\n`);
check("impure dead initializer stays in asm",
    impureWith !== impureWithout);

// A function that builds a fresh buffer and pokes
// only into its own fresh local allocation is pure:
// an unreachable result can be discarded with the
// definition (the x11-zeros shape). A poke into a
// global, or into a local aliasing a global, is an
// observable effect and keeps the initializer.
const freshWith = await compileAsm(
    `${HEAD}'zeri :['n Number\n  'chunk " "\n  poke chunk !addr 0 !<\n  's ""\n  'm n\n  while m > 0 [\n    if m % 2 = 1 [ s: s . chunk ]\n    m: m / 2\n    chunk: chunk . chunk\n  ]\n  s\n]\n'morto zeri 64\nprint 42\n`);
const freshWithout = await compileAsm(
    `${HEAD}print 42\n`);
check("fresh-buffer dead initializer is eliminated from asm",
    freshWith === freshWithout);
const pokeGlobalWith = await compileAsm(
    `${HEAD}'buf "    "\n'riempi :[ poke buf !addr 65 !< 7 ]\n'morto riempi\nprint buf\n`);
const pokeGlobalWithout = await compileAsm(
    `${HEAD}'buf "    "\nprint buf\n`);
check("poke into a global keeps the dead initializer",
    pokeGlobalWith !== pokeGlobalWithout);
const aliasWith = await compileAsm(
    `${HEAD}'buf "    "\n'riempi :[ 'alias buf\n  poke alias !addr 65 !< 7 ]\n'morto riempi\nprint buf\n`);
check("poke into a global alias keeps the dead initializer",
    aliasWith !== pokeGlobalWithout);

// A function definition executes nothing: a never
// called function is DCE-eliminated even when its
// body contains impure assembly. Purity governs
// evaluating a call in a dead initializer, not
// keeping a dead definition alive.
const neverCalledWith = await compileAsm(
    `${HEAD}'n 0 !<\n'mai-chiamata :[\n  asm [ "INC !n" ]\n  n\n]\nprint 42\n`);
const neverCalledWithout = await compileAsm(
    `${HEAD}'n 0 !<\nprint 42\n`);
check("never-called asm function is eliminated from asm",
    neverCalledWith === neverCalledWithout);

if (failures > 0) {
    console.log(`${failures} failure(s)`);
    Deno.exit(1);
}
console.log("all dead-initializer checks passed");
