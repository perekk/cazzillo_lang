// Real library probe: Real is derive Real 2Long in
// lib/sharp-real.cazz, naked ROM asm on the Sharp and
// pure Cazzillo BCD arithmetic in the simulator sim
// bodies. Arithmetic and formatting are exact to the
// ten-digit contract; scientific functions use
// seventeen guard digits and round once, trigonometry
// may differ from the ROM in the last digit (the
// declared tolerance in the library header).
//
// Run: deno run --allow-all tests/real_library_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

type Result = { ok: boolean; error: string; output: string };
function probe(source: string, run = false): Result {
    resetCompilerState();
    S.compileTarget = "sim";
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

const HEAD = `include "lib/sharp-real.cazz"\n`;
type Case = { name: string; source: string; error?: string; output?: string };
const cases: Case[] = [
    {
        name: "arithmetic format comparisons case scientific",
        source: `${HEAD}print "1.5" !r + "2.25" !r
print "9.999999999" !r + "1" !r
print "1" !r / "3" !r
print "2" !r / "3" !r
print "123456789" !r * "9" !r
print "1E-99" !r / "10" !r
print neg "1.5" !r
print abs [neg "2.5" !r]
print sgn [neg "7" !r]
print real-to-int "42.9" !r
print "1.5" !r + 2 !sn
print 2 !sn * "1.5" !r
'x "1.5" !r
print x < "2" !r
print x = "1.5" !r
inc x
print x
dec x
print x
case x [ "1.5" !r [print "case-ok"] else [print "case-bad"] ]
'mostra :[ 'e Syntax any 't e -> tipo '[print {t}] !syntax ]
mostra [x]
'arr array 2 Real
zero-array arr
print arr at 1
print sqr "2" !r
print "2" !r pow "10" !r
print "9" !r pow "0.5" !r
print ln "10" !r
print log "1000" !r
print exp "1" !r
print sin "30" !r
print cos "60" !r
print tan "45" !r
print asin "0.5" !r
print acos "0.5" !r
print atan "1" !r
print deg "12.3456" !r
print dms "12.58222222" !r
print pi
`,
        output: [
            "3.75", "11", "3.333333333E-01", "6.666666667E-01",
            "1111111101", "0", "-1.5", "2.5", "-1", "42",
            "3.5", "3", "Y", "Y", "2.5", "1.5", "case-ok",
            "Real", "0", "1.414213562", "1024", "3",
            "2.302585093", "3", "2.718281828", "0.5", "0.5",
            "1", "30", "60", "45", "12.58222222", "12.3456",
            "3.141592654",
        ].join("\n"),
    },
    { name: "overflow 37", source: `${HEAD}print "1E99" !r * "10" !r`, error: "ERR REAL 37" },
    { name: "division by zero 38", source: `${HEAD}print "1" !r / "0" !r`, error: "ERR REAL 38" },
    { name: "domain 39", source: `${HEAD}print sqr [neg "1" !r]`, error: "ERR REAL 39" },
    { name: "literal malformed", source: `${HEAD}print "1.2.3" !r`, error: "malformed" },
    { name: "literal out of range", source: `${HEAD}print "1E100" !r`, error: "out of range" },
    { name: "runtime string literal refused", source: `${HEAD}'f :[ 's String print s !r ]\nf "1.5"`, error: "compile-time" },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source, testCase.output !== undefined || testCase.error?.startsWith("ERR"));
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
    ? `real library probe: ${cases.length}/${cases.length}`
    : `real library probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
