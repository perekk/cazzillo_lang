// !syntax splice scope probe: a captured Word spliced
// into a !syntax template resolves where it was written,
// and a free template reference resolves where the macro
// is defined -- both regardless of macro expansions that
// happened before the binder was defined. The retro
// probe shape that exposed this: spr expands (string
// built code), then 'raw is defined, then spr-bytes
// splices {data} with data = raw, and raw was unknown
// inside the template. Any earlier expansion (even
// print) froze the template's view of the scope, and a
// caller local was invisible to a Word splice at any
// time, while plain templates and Syntax splices saw
// both. Unknown names stay unknown, macro locals stay
// unreferenceable from a template, and shadowing keeps
// its two directions: a captured name reads the caller's
// binding, a template name reads the definition site's.
//
// Run: deno run --allow-all tests/macro_syntax_splice_scope_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import {
    absoluteFileName, analyzeDeadInits, checkForUnusedCode,
    optimizeSecondPass, parse, tokenizeProgram,
} from "../src/parser.ts";
import { sim as runSim } from "../src/sim.ts";

const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`ok   ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
}

function sim(source: string) {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.compileTarget = "sim";
    S.hostCwd = "";
    S.hostVirtualFiles = new Map(Object.entries(libFiles)
        .map(([path, text]) => [absoluteFileName(path), text]));
    S.vocabulary = createVocabulary();
    const lines: string[] = [];
    const savedLog = console.log;
    console.log = (...args: unknown[]) =>
        lines.push(args.map(a => String(a)).join(" "));
    try {
        const program = tokenizeProgram(
            `include "lib/std.cazz"\n${source}\n`,
            "probe.cazz", S.vocabulary, "sim");
        const prog = parse(S.vocabulary, program, "probe.cazz");
        optimizeSecondPass(prog);
        checkForUnusedCode(prog);
        buildLinks(prog, undefined);
        analyzeDeadInits(prog);
        runSim(S.vocabulary, prog, false);
    } catch {
        // Diagnostics below carry the error.
    } finally {
        console.log = savedLog;
    }
    const errors = (S.hostDiagnostics ?? []).filter(d => !d.warning)
        .map(d => d.message).join("\n");
    S.hostDiagnostics = null;
    S.hostVirtualFiles = null;
    return { out: lines.join("\n"), errors };
}

function expectOut(name: string, source: string, expected: string) {
    const { out, errors } = sim(source);
    check(name, errors === "" && out === expected,
        `out=${JSON.stringify(out)} errors=${errors}`);
}

function expectError(name: string, source: string, needle: string) {
    const { errors } = sim(source);
    check(name, errors.includes(needle), `errors=${errors}`);
}

const BY = `'alloc :['data array Byte data #]
'by :['w Word any 'data Word any '['{w} alloc {data}] !syntax]
`;

// The spr shape: a string-built expansion first, the
// binder after it, then the !syntax splice of its name.
expectOut("binder after string-built expansion",
    `${BY}'gen :['name Word any "'tmp-data array [1 !< 2 !<] 'made alloc tmp-data" !word]
gen block
'raw array [255 !< 0 !<]
by 'box' raw
print box
print made`, "2\n2");

// Any earlier expansion froze the scope, print included.
expectOut("binder after print expansion",
    `${BY}print 9
'raw array [255 !< 0 !<]
by 'box' raw
print box`, "9\n2");

// Control: binder before any expansion, and a second
// binder between two splices.
expectOut("binder before expansion",
    `${BY}'raw array [255 !< 0 !<]
by 'box' raw
print box`, "2");
expectOut("second binder between splices",
    `${BY}'raw array [255 !< 0 !<]
by 'box' raw
'raw2 array [1 !<]
by 'box2' raw2
print box
print box2`, "2\n1");

// A free template reference defined after an expansion
// resolves at the definition site, as in a plain
// template.
expectOut("template helper after expansion",
    `'m :['n Number '[print helper] !syntax]
print 9
'helper 42
m 0`, "9\n42");
expectOut("template function after expansion",
    `'call :['f Word any '[{f}] !syntax]
print 9
'foo :[42]
print call foo`, "9\n42");

// A captured name reads the caller's binding: a local,
// and a local shadowing a global of the same name.
expectOut("caller local splice",
    `${BY}'f :['raw array [1 !< 2 !<] by 'box' raw box]
print f`, "2");
expectOut("caller local shadows global",
    `'raw 1
'by :['data Word any '[print {data}] !syntax]
'f :['raw 2 by raw]
f
print raw`, "2\n1");

// A template name reads the definition site's binding,
// not the caller's local shadow -- also when the
// definition-site binder came after an expansion.
expectOut("template name ignores caller shadow",
    `'helper 1
'm :['n Number '[print helper] !syntax]
'f :['helper 2 m 0]
f`, "1");
expectOut("template name after expansion ignores caller shadow",
    `'m :['n Number '[print helper] !syntax]
print 9
'helper 1
'f :['helper 2 m 0]
f`, "9\n1");

// The assignment form writes the captured name where it
// was written.
expectOut("set-word splice after expansion",
    `'setby :['data Word any '[{data}: 7] !syntax]
print 9
'raw 1
setby raw
print raw`, "9\n7");

// A macro defined inside a function sees the function's
// later binder through its template, expansion or not.
expectOut("macro in function, binder after expansion",
    `'f :['by :['data Word any '[print {data}] !syntax] print 9 'raw 42 by raw]
f`, "9\n42");

// Hygiene unchanged: macro locals are not template
// references, a global shadowed by a macro local still
// reads the global, unknown names stay unknown.
expectError("macro local is not a template reference",
    `'m :['n Number 'tmp 5 '[print tmp] !syntax]
m 0`, "template reference 'tmp' is not defined");
expectOut("macro local does not capture template name",
    `'tmp 99
'm :['n Number 'tmp 5 '[print tmp] !syntax]
m 0
print tmp`, "99\n99");
expectError("unknown captured name",
    `'by :['data Word any '[print {data}] !syntax]
print 9
by nosuch`, "unknown word 'nosuch'");
expectError("unknown template name",
    `'m :['n Number '[print nosuch] !syntax]
print 9
m 0`, "unknown word 'nosuch'");

console.log(failures === 0
    ? "macro syntax splice scope probe: all ok"
    : `macro syntax splice scope probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
