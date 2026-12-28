// def/define merge probe: one def on Syntax in
// lib/core.cazz, single-expression and block-sequence
// overloads, plain or quoted name. The defined name
// is a macro expanding where used; its body may refer
// to a name defined after the def but before the use.
// Local def shadows an outer name, a generated name
// (gensym or a Syntax Word parameter) registers for
// real, and free names in the body resolve at the use
// site, as the old quoted define form did.
//
// Run: deno run --allow-all tests/def_syntax_probe.ts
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

const HEAD = `include "lib/core.cazz"\n`;
type Case = { name: string; source: string; error?: string; output?: string };
const cases: Case[] = [
    { name: "constant", source: `${HEAD}def VSYNC 0\nprint VSYNC`, output: "0" },
    { name: "string", source: `${HEAD}def TITOLO "Cazzillo"\nprint TITOLO`, output: "Cazzillo" },
    { name: "expression", source: `${HEAD}def LIMITE 10 + 5\nprint LIMITE`, output: "15" },
    { name: "quoted name", source: `${HEAD}def 'X' 42\nprint X`, output: "42" },
    { name: "block one statement", source: `${HEAD}def cls [emit 65 !<]\ncls`, output: "A" },
    { name: "block sequence", source: `${HEAD}def saluta [prin "ciao " print "mondo"]\nsaluta`, output: "ciao mondo" },
    { name: "nested bracket expression", source: `${HEAD}'b 200\ndef rand_byte [[b]]\nprint rand_byte`, output: "200" },
    { name: "block value", source: `${HEAD}def X [10 + 5]\nprint X`, output: "15" },
    { name: "forward reference", source: `${HEAD}def A B + 1\ndef B 10\nprint A`, output: "11" },
    { name: "forward reference in block", source: `${HEAD}def saluta [print B]\ndef B 10\nsaluta`, output: "10" },
    { name: "unknown at use", source: `${HEAD}def A B + 1\nprint A`, error: "unknown word 'B'" },
    { name: "forward global read", source: `${HEAD}def LIMITE n + 1\n'n 41\nprint LIMITE`, output: "42" },
    { name: "forward global inc", source: `${HEAD}def bump [inc n]\n'n 41 !<\nbump\nprint n`, output: "42" },
    { name: "forward global assign", source: `${HEAD}def bump [n: 42]\n'n 41\nbump\nprint n`, output: "42" },
    { name: "never global inc", source: `${HEAD}def bump [inc nn]\n'n 41 !<\nbump\nprint n`, error: "unknown word 'nn'" },
    { name: "never global assign", source: `${HEAD}def bump [nn: 42]\n'n 41\nbump\nprint n`, error: "unknown word 'nn'" },
    { name: "local", source: `${HEAD}'f :[def X 7 print X]\nf`, output: "7" },
    { name: "local shadow", source: `${HEAD}def X 1\n'f :[def X 2 print X]\nf\nprint X`, output: "2\n1" },
    { name: "local reference", source: `${HEAD}'f :['x 5 def A x print A]\nf`, output: "5" },
    { name: "generated gensym name", source: `${HEAD}'mk :['nm gensym '[def {nm} 9 print {nm}] !syntax]\nmk`, output: "9" },
    { name: "generated parameter name", source: `${HEAD}'mk :['nm Syntax Word '[def {nm} 9 print {nm}] !syntax]\nmk X`, output: "9" },
    { name: "free name at use site", source: `${HEAD}'x 1\ndef A x\n'f :['x 100 print A]\nf`, output: "100" },
    { name: "define removed", source: `${HEAD}define 'X' '[10]\nprint X`, error: "unknown word 'define'" },
];

let failures = 0;
for (const c of cases) {
    const r = probe(c.source);
    const pass = c.error !== undefined
        ? !r.ok && r.error.includes(c.error)
        : r.ok && r.output === c.output;
    if (!pass) failures++;
    console.log(`${pass ? "ok" : "FAIL"} ${c.name}${pass ? "" : ` -- ok=${r.ok} error=${JSON.stringify(r.error)} output=${JSON.stringify(r.output)}`}`);
}
console.log(`${cases.length - failures}/${cases.length} def cases passed`);
if (failures > 0) Deno.exit(1);
