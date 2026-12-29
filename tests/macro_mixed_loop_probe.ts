// Mixed Syntax/Word parameter probe, and loop on
// Syntax: a macro signature may mix Word, array Word,
// Syntax T, Syntax any and array Syntax any parameters
// in any order -- binder first, middle or last -- with
// known or unknown binder names. Syntax Word captures
// one name as the lit-word node (parola 'i', tipo
// Word); splicing it as '{var} declares the binder and
// {var} references it. loop is one Syntax definition:
// binder Syntax Word, limit Syntax Integer (any integer
// type, cast included) bound once, binder typed as limit
// to a hygienic temporary, body array Syntax any whose
// binder references resolve to the declaration the
// expansion writes around them. Mixed Syntax /
// non-Syntax overloads in unbracketed form are declared
// ambiguous, signatures listed; a bracketed argument
// chooses the Syntax signature. cond/case value form
// without a final else arm is their own error, not
// either's type error; statement form stays valid.
//
// Run: deno run --allow-all tests/macro_mixed_loop_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

type Result = { ok: boolean; error: string; output: string };
function probe(source: string, run = false): Result {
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
        if (run) {
            optimizeSecondPass(ast);
            checkForUnusedCode(ast);
            buildLinks(ast, undefined);
            console.log = (...args: unknown[]) => lines.push(args.join(" "));
            try {
                sim(S.vocabulary, ast, false);
            } finally {
                console.log = originalLog;
            }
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
    // Mixed parameters, every order.
    { name: "syntax then word unknown", source: `${HEAD}'m :['e Syntax any 'w Word any '[print {e}] !syntax]\nm 42 i`, output: "42" },
    { name: "word then syntax unknown", source: `${HEAD}'m :['w Word any 'e Syntax any '[print {e}] !syntax]\nm i 42`, output: "42" },
    { name: "syntax then word known", source: `${HEAD}'i 5\n'm :['e Syntax any 'w Word any '[print {e}] !syntax]\nm 42 i`, output: "42" },
    { name: "syntax then array word", source: `${HEAD}'m :['e Syntax any 'b array Word any '[print {e}] !syntax]\nm 42 [print 7]`, output: "42" },
    { name: "array word then syntax", source: `${HEAD}'m :['b array Word any 'e Syntax any '[print {e}] !syntax]\nm [print 7] 42`, output: "42" },
    { name: "array syntax then word", source: `${HEAD}'m :['a array Syntax any 'w Word any '[print 1] !syntax]\nm [1 2] i`, output: "1" },
    { name: "word then array syntax", source: `${HEAD}'m :['w Word any 'a array Syntax any '[print 1] !syntax]\nm i [1 2]`, output: "1" },
    { name: "syntax bool then word", source: `${HEAD}'m :['e Syntax Bool 'w Word any '[print {e}] !syntax]\nm 1 = 1 i`, output: "Y" },
    { name: "word then syntax bool", source: `${HEAD}'m :['w Word any 'e Syntax Bool '[print {e}] !syntax]\nm i 1 = 1`, output: "Y" },
    { name: "binder first", source: `${HEAD}'m :['w Syntax Word 'n Syntax Number 'b array Syntax any '[ [ '{w} 0 while {w} < {n} [{b} {w}: {w} + 1] ] ] !syntax]\nm i 3 [print i]`, output: "0\n1\n2" },
    { name: "binder middle", source: `${HEAD}'m :['n Syntax Number 'w Syntax Word 'b array Syntax any '[ [ '{w} 0 while {w} < {n} [{b} {w}: {w} + 1] ] ] !syntax]\nm 3 i [print i]`, output: "0\n1\n2" },
    { name: "binder last", source: `${HEAD}'m :['n Syntax Number 'b array Syntax any 'w Syntax Word '[ [ '{w} 0 while {w} < {n} [{b} {w}: {w} + 1] ] ] !syntax]\nm 3 [print i] i`, output: "0\n1\n2" },
    { name: "binder quoted", source: `${HEAD}'m :['w Syntax Word '[ [ '{w} 42 print {w}] ] !syntax]\nm 'i'`, output: "42" },
    { name: "binder known shadows outer", source: `${HEAD}'i 99\n'm :['w Syntax Word '[ [ '{w} 42 print {w}] ] !syntax]\nm i\nprint i`, output: "42\n99" },
    { name: "binder literal error", source: `${HEAD}'m :['w Syntax Word '[print 1] !syntax]\nm 42`, error: "expects a word name" },
    { name: "binder block error", source: `${HEAD}'m :['w Syntax Word '[print 1] !syntax]\nm [print 1]`, error: "expects a word name" },

    // loop on Syntax: limit forms, bound once, hygiene.
    { name: "loop literal limit", source: `${HEAD}loop i 3 [print i]`, output: "0\n1\n2" },
    { name: "loop variable limit", source: `${HEAD}'n 3\nloop i n [print i]`, output: "0\n1\n2" },
    { name: "loop expression limit", source: `${HEAD}'n 2\nloop i n + 1 [print i]`, output: "0\n1\n2" },
    { name: "loop bracketed limit", source: `${HEAD}'n 2\nloop i [n + 1] [print i]`, output: "0\n1\n2" },
    { name: "loop limit bound once", source: `${HEAD}'n 3\nloop i n [print i n: n + 1]\nprint n`, output: "0\n1\n2\n6" },
    { name: "loop limit evaluated once", source: `${HEAD}'c 0\n'conta :[c: c + 1 3]\nloop i conta [print i]\nprint c`, output: "0\n1\n2\n1" },
    { name: "loop binder quoted", source: `${HEAD}loop 'i' 2 [print i]`, output: "0\n1" },
    { name: "loop quoted limit and body", source: `${HEAD}'w 2\nloop 'i' 'w' '[prin i]`, output: "01" },
    { name: "loop quoted body nested block", source: `${HEAD}'x 10\nloop 'i' 2 '[ 'xx [x + i + 1] !< print xx ]`, output: "11\n12" },
    { name: "loop body void statements", source: `${HEAD}loop i 2 [emit 65 !< emit 66 !<]`, output: "ABAB" },
    { name: "loop binder shadows outer", source: `${HEAD}'i 99\nloop i 2 [print i]\nprint i`, output: "0\n1\n99" },
    { name: "loop hygiene tn result", source: `${HEAD}'tn 7\n'result 8\nloop i 2 [print i]\nprint tn\nprint result`, output: "0\n1\n7\n8" },
    { name: "loop nested same binder", source: `${HEAD}loop i 2 [loop i 2 [print i] print i]`, output: "0\n1\n0\n0\n1\n1" },
    { name: "loop body assignment binder", source: `${HEAD}loop i 10 [print i i: i + 4]`, output: "0\n5" },
    { name: "loop in function", source: `${HEAD}'f :['n Number 's 0 loop i n [s: s + i] s]\nprint f 5`, output: "10" },
    { name: "loop zero", source: `${HEAD}loop i 0 [print i]\nprint 9`, output: "9" },
    { name: "loop byte cast limit", source: `${HEAD}'s 0\nloop i 8 !< [s: s + i]\nprint s`, output: "28" },
    { name: "loop sbyte cast limit", source: `${HEAD}loop i 3 !sb [print i]`, output: "0\n1\n2" },
    { name: "loop snumber cast limit", source: `${HEAD}loop i 3 !sn [print i]`, output: "0\n1\n2" },
    { name: "loop long cast limit", source: `${HEAD}loop i 3 !l [print i]`, output: "0\n1\n2" },
    { name: "loop slong cast limit", source: `${HEAD}loop i 3 !sl [print i]`, output: "0\n1\n2" },
    { name: "loop byte variable limit", source: `${HEAD}'b 3 !<\nloop i b [print i]`, output: "0\n1\n2" },
    { name: "loop negative signed limit", source: `${HEAD}loop i 0 - 3 !sn [print i]\nprint 9`, output: "9" },
    { name: "loop long past number", source: `${HEAD}'s 0\nloop i 70000 !l [s: i !n]\nprint s`, output: "4463" },
    { name: "while byte index", source: `${HEAD}'w 0 !<\nwhile w < 3 !< [print w w: w + 1 !<]`, output: "0\n1\n2" },
    { name: "while snumber index", source: `${HEAD}'w 0 !sn\nwhile w < 3 !sn [print w w: w + 1 !sn]`, output: "0\n1\n2" },
    { name: "loop limit type error", source: `${HEAD}loop i "x" [print i]`, error: "loop" },
    { name: "loop binder literal error", source: `${HEAD}loop 42 3 [print 1]`, error: "expects a word name" },

    // Mixed overload ambiguity, unbracketed.
    { name: "syntax number vs number ambiguous", source: `${HEAD}'m :['e Syntax Number '[print 1] !syntax]\n'm :['e Number '[print 2]]\nm 42`, error: "expects one of the following signatures" },
    { name: "syntax number bracketed chooses syntax", source: `${HEAD}'m :['e Syntax Number '[print 1] !syntax]\n'm :['e Number '[print 2]]\nm [42]`, output: "1" },
    { name: "syntax bool vs bool ambiguous", source: `${HEAD}'m :['e Syntax Bool '[print 1] !syntax]\n'm :['e Bool '[print 2]]\nm true`, error: "expects one of the following signatures" },
    { name: "syntax word vs word ambiguous", source: `${HEAD}'m :['w Syntax Word '[print 1] !syntax]\n'm :['w Word any '[print 2]]\nm i`, error: "ambiguous" },
    { name: "syntax any vs word unknown ambiguous", source: `${HEAD}'m :['e Syntax any '[print 1] !syntax]\n'm :['w Word any '[print 2]]\nm i`, error: "ambiguous" },
    { name: "array syntax vs array word ambiguous", source: `${HEAD}'m :['a array Syntax any '[print 1] !syntax]\n'm :['a array Word any '[print 2]]\nm [print 3]`, error: "ambiguous" },

    // cond/case value form without else: own error.
    { name: "cond value no else", source: `${HEAD}print cond [ 1 = 1 [10] 1 = 2 [20] ]`, error: "cond: value form needs a final true arm" },
    { name: "case value no else", source: `${HEAD}print case 1 [ 1 [10] 2 [20] ]`, error: "case: value form needs a final else arm" },
    { name: "cond statement no else", source: `${HEAD}cond [ 1 = 1 [print 10] ]`, output: "10" },
    { name: "case statement no else", source: `${HEAD}case 1 [ 1 [print 10] ]`, output: "10" },
    { name: "cond value with else", source: `${HEAD}print cond [ 1 = 2 [10] true [20] ]`, output: "20" },
    { name: "case value with else", source: `${HEAD}print case 2 [ 1 [10] else [20] ]`, output: "20" },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source, testCase.output !== undefined);
    const pass = testCase.error === undefined
        ? result.ok && (testCase.output === undefined || result.output === testCase.output)
        : !result.ok && result.error.includes(testCase.error);
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? `output ${JSON.stringify(result.output)}` : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `macro mixed/loop probe: ${cases.length}/${cases.length}`
    : `macro mixed/loop probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
