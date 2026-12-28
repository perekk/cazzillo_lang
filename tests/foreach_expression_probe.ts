// General foreach probe (2026-12-27, Perekk): the
// iterable is any expression producing an array or a
// string, cut by arity balance and grouped before the
// body so the element binder is typed from it. The
// expression evaluates once and its address+length
// pair is snapshot, so reassigning a variable the
// expression read does not move the scan. A variable
// or string literal keeps the old fast paths. An
// iterable whose type cannot be told, or that is not
// an array or a string, is a clear error on the
// iterable, never a guessed element type. By-reference
// iteration is not part of this: the binder is a copy,
// as before.
//
// Run: deno run --allow-all tests/foreach_expression_probe.ts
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
type Case = { name: string; source: string; error?: string; output?: string };
const cases: Case[] = [
    { name: "call returning array", source: `${HEAD}'nums array [10 20 30]\n'getnums :[nums]\nforeach getnums '_' 'v' [print v]`, output: "10\n20\n30" },
    { name: "call with argument", source: `${HEAD}'rows array [array [1 2] array [3 4]]\n'row :['n Number rows at n]\nforeach row 1 'i' 'v' [prin i prin ":" print v]`, output: "0:3\n1:4" },
    { name: "string concatenation", source: `${HEAD}foreach "ab" . "cd" '_' 'v' [prin v]\nprint ""`, output: "abcd" },
    { name: "conditional expression", source: `${HEAD}'a array [1 2]\n'b array [3 4 5]\n'flag false\nforeach either flag [a] [b] '_' 'v' [prin v]\nprint ""`, output: "345" },
    { name: "evaluated once", source: `${HEAD}'calls 0\n'nums array [7 8 9]\n'get :[calls: calls + 1 nums]\nforeach get '_' 'v' [prin v]\nprint ""\nprint calls`, output: "789\n1" },
    { name: "snapshot pair", source: `${HEAD}'a array [1 2]\n'b array [9 9 9]\n'cur a\n'get :[cur]\nforeach get '_' 'v' [cur: b prin v]\nprint ""`, output: "12" },
    { name: "element expression", source: `${HEAD}'rows array [array [1 2] array [3 4]]\nforeach rows at 1 '_' 'v' [print v]`, output: "3\n4" },
    { name: "array literal", source: `${HEAD}foreach array [9 10] '_' 'v' [print v]`, output: "9\n10" },
    { name: "bracketed expression", source: `${HEAD}'nums array [5 6]\nforeach [nums] '_' 'v' [print v]`, output: "5\n6" },
    { name: "inside loop body", source: `${HEAD}'nums array [1 2]\n'get :[nums]\nloop i 2 [foreach get '_' 'v' [prin v]]\nprint ""`, output: "1212" },
    { name: "variable still", source: `${HEAD}'nums array [4 5]\nforeach nums '_' 'v' [print v]`, output: "4\n5" },
    { name: "not an array or string", source: `${HEAD}foreach 42 '_' 'v' [print v]`, error: "should be an array or a string, it's a number" },
    { name: "void iterable", source: `${HEAD}'bump :[print 1]\nforeach bump '_' 'v' [print v]`, error: "produces no value" },
    { name: "missing binders", source: `${HEAD}'nums array [1]\nforeach nums [print 1]`, error: "index and element binders" },
];

let failures = 0;
for (const c of cases) {
    const r = probe(c.source);
    const pass = c.error !== undefined
        ? !r.ok && r.error.includes(c.error)
        : r.ok && r.output === c.output;
    if (!pass) {
        failures++;
        console.log(`FAIL ${c.name}: ok=${r.ok} output=${JSON.stringify(r.output)} error=${JSON.stringify(r.error)}`);
    } else {
        console.log(`ok ${c.name}`);
    }
}
if (failures > 0) {
    console.log(`${failures} foreach expression case(s) failed`);
    Deno.exit(1);
}
console.log(`foreach expression probe: ${cases.length} cases ok`);
