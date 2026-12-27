// asm inside a Syntax capture probe: an asm statement
// written in a captured body (loop, cond, case, a user
// macro taking array Syntax any) is grouped at capture
// and spliced into the expansion already carrying its
// code array as a child. Regrouping must not look for
// the code in the token after the asm -- that token is
// the next statement (the loop increment, say), and
// reading it as the code array was the pre-push gate
// regression on example 43. The old quoted loop form
// and the asm literal-string form are covered too.
//
// Run: deno run --allow-all tests/macro_asm_capture_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

type Result = { ok: boolean; error: string; output: string };
function probe(source: string): Result {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    const filename = "probe.cazz";
    const lines: string[] = [];
    const originalLog = console.log;
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        const ast = parse(S.vocabulary, program, filename);
        optimizeSecondPass(ast);
        checkForUnusedCode(ast);
        buildLinks(ast, undefined);
        console.log = (...args: unknown[]) => lines.push(args.join(" "));
        try {
            sim(S.vocabulary, ast, false);
        } finally {
            console.log = originalLog;
        }
        return { ok: true, error: "", output: lines.join("\n") };
    } catch (e) {
        console.log = originalLog;
        const diag = (S.hostDiagnostics ?? [])[0];
        return {
            ok: false,
            error: diag?.message ?? (e as Error).message,
            output: lines.join("\n"),
        };
    } finally {
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"\n`;
type Case = { name: string; source: string; output: string };
const cases: Case[] = [
    { name: "asm in loop body", source: `${HEAD}loop i 3 [ asm ["NOP"] ]\nprint 1`, output: "1" },
    { name: "asm in loop body, statement after", source: `${HEAD}'x 0\nloop i 3 [ asm ["NOP"] x: x + 1 ]\nprint x`, output: "3" },
    { name: "asm in old quoted loop body", source: `${HEAD}'N 3\nloop 'i' 'N' '[ asm ["NOP"] ]\nprint 4`, output: "4" },
    { name: "asm two lines in loop body", source: `${HEAD}loop i 2 [ asm ["NOP" "NOP"] ]\nprint 5`, output: "5" },
    { name: "asm literal string in loop body", source: `${HEAD}loop i 2 [ asm "NOP" ]\nprint 6`, output: "6" },
    { name: "asm in cond arm", source: `${HEAD}cond [ true [ asm ["NOP"] print 7 ] ]`, output: "7" },
    { name: "asm in case arm", source: `${HEAD}case 1 [ 1 [ asm ["NOP"] print 8 ] else [print 0] ]`, output: "8" },
    { name: "asm in user syntax capture, last", source: `${HEAD}'m :['body array Syntax any '[ {body} ]!syntax]\nm [ asm ["NOP"] ]\nprint 9`, output: "9" },
    { name: "asm in user syntax capture, followed", source: `${HEAD}'m :['body array Syntax any '[ {body} print 10 ]!syntax]\nm [ asm ["NOP"] ]`, output: "10" },
    { name: "asm at top level unchanged", source: `${HEAD}asm ["NOP"]\nprint 11`, output: "11" },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = result.ok && result.output === testCase.output;
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? `output ${JSON.stringify(result.output)}` : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `macro asm capture probe: ${cases.length}/${cases.length}`
    : `macro asm capture probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
