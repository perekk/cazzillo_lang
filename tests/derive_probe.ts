// derive probe: a generic nominal type over a core
// scalar, proved with the toy Soldi over Long in
// tests/derive_soldi_lib.cazz (construction and
// unwrapping casts live in that file only) plus local
// 2Long/Byte derived types. Identity is nominal
// everywhere a type shows; representation and value
// semantics are the base's; operations and print are
// not inherited, they come from library overloads or
// are a clear error.
//
// Run: deno run --allow-all tests/derive_probe.ts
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

const HEAD = `include "tests/derive_soldi_lib.cazz"\n`;
type Case = { name: string; source: string; error?: string; output?: string };
const cases: Case[] = [
    // Construction in the library, print via as-string.
    { name: "construct and print", source: `${HEAD}print soldi 42 !l`, output: "42 soldi" },
    { name: "library plus overload", source: `${HEAD}print [soldi 40 !l] + [soldi 2 !l]`, output: "42 soldi" },
    { name: "library equality", source: `${HEAD}'a soldi 42 !l\n'b soldi 42 !l\nprint a = b`, output: "Y" },
    { name: "unwrap through library word", source: `${HEAD}print soldi-raw soldi 42 !l`, output: "42" },

    // Value semantics: copy, assignment, parameter, return.
    { name: "copy assignment", source: `${HEAD}'a soldi 1 !l\n'b a\nb: soldi 2 !l\nprint a\nprint b`, output: "1 soldi\n2 soldi" },
    { name: "parameter and return", source: `${HEAD}'doppio :[ 's Soldi   s + s ]\nprint doppio soldi 21 !l`, output: "42 soldi" },
    { name: "array element", source: `${HEAD}'arr array 2 Soldi\nchange arr 0 soldi 7 !l\nchange arr 1 soldi 8 !l\nprint arr at 0 + arr at 1`, output: "15 soldi" },
    { name: "array zero default", source: `${HEAD}'arr array 2 Soldi\nprint arr at 1`, output: "0 soldi" },
    { name: "struct field", source: `${HEAD}struct Conto [ 'saldo Soldi 'nome String ]\n'c new Conto [ 'saldo soldi 9 !l 'nome "x" ]\nprint c -> saldo`, output: "9 soldi" },
    { name: "foreach element", source: `${HEAD}'arr array 2 Soldi\nchange arr 0 soldi 3 !l\nchange arr 1 soldi 4 !l\nforeach arr 'i' 'v' [print v]`, output: "3 soldi\n4 soldi" },

    // Nominal identity: base and derived never mix.
    { name: "base to derived parameter", source: `${HEAD}'f :[ 's Soldi   s ]\nprint f 42 !l`, error: "Soldi" },
    { name: "derived to base parameter", source: `${HEAD}'f :[ 'n Long   n ]\nprint f soldi 42 !l`, error: "f(Soldi)" },
    { name: "plus base no overload", source: `${HEAD}print [soldi 42 !l] + 1 !l`, error: "Soldi" },
    { name: "times no overload", source: `${HEAD}print [soldi 42 !l] * [soldi 2 !l]`, error: "Soldi" },
    { name: "bitwise not inherited", source: `${HEAD}print [soldi 42 !l] band [soldi 2 !l]`, error: "Soldi" },
    { name: "assign base to derived", source: `${HEAD}'a soldi 1 !l\na: 2 !l`, error: "Soldi" },
    { name: "field access refused", source: `${HEAD}'a soldi 1 !l\nprint a -> raw`, error: "derived type, not a struct" },
    { name: "string cast refused", source: `${HEAD}print [soldi 42 !l] !str`, error: "cannot covert" },

    // Representation casts are the declaring file's privilege.
    { name: "wrap outside declaring file", source: `${HEAD}'a 42 !l !Soldi`, error: "only be written in the file that declares derive Soldi" },
    { name: "unwrap outside declaring file", source: `${HEAD}print [soldi 42 !l] !Long`, error: "only be written in the file that declares derive Soldi" },
    { name: "unwrap abbreviation outside", source: `${HEAD}print [soldi 42 !l] !l`, error: "only be written in the file that declares derive Soldi" },
    { name: "unknown derived cast", source: `${HEAD}print 42 !l !Pesi`, error: "is not a derived type" },

    // Syntax identity: tipo, captures.
    { name: "elemento tipo", source: `${HEAD}'mostra :[ 'e Syntax any   't e -> tipo   '[print {t}] !syntax ]\n'a soldi 1 !l\nmostra [a]`, output: "Soldi" },
    { name: "array word capture", source: `${HEAD}'m :[ 'e array Word Soldi   '[print {e}] ]\nm soldi 5 !l`, output: "5 soldi" },
    { name: "syntax capture", source: `${HEAD}'m :[ 'e Syntax Soldi   '[print {e}] !syntax ]\nm soldi 5 !l`, output: "5 soldi" },
    { name: "syntax capture base refused", source: `${HEAD}'m :[ 'e Syntax Soldi   '[print {e}] !syntax ]\nm 5 !l`, error: "Soldi" },

    // Declaration errors.
    { name: "derive Bool refused", source: `${HEAD}derive Peso Bool`, error: "Bool has logical semantics" },
    { name: "derive Addr refused", source: `${HEAD}derive Peso Addr`, error: "Addr is an address" },
    { name: "derive String refused", source: `${HEAD}derive Peso String`, error: "not a core scalar" },
    { name: "derive array refused", source: `${HEAD}derive Peso array`, error: "not a core scalar" },
    { name: "derive derived refused", source: `${HEAD}derive Peso Soldi`, error: "not a core scalar" },
    { name: "derive lowercase refused", source: `${HEAD}derive peso Long`, error: "capitalised type name" },
    { name: "derive quoted refused", source: `${HEAD}derive 'Peso' Long`, error: "capitalised type name" },
    { name: "derive redeclare refused", source: `${HEAD}derive Soldi Long`, error: "already defined" },
    { name: "derive missing base", source: `${HEAD}derive Peso`, error: "derive" },

    // Other bases, declared and used in one file.
    { name: "2long base pair copy", source: `${HEAD}derive Pesi 2Long\n'p 5 !2l !Pesi\n'q p\n'as-string :[ 'x Pesi   x !2Long !str ]\nprint q`, output: "5" },
    { name: "2long base parameter", source: `${HEAD}derive Pesi 2Long\n'f :[ 'x Pesi   x ]\n'as-string :[ 'x Pesi   x !2Long !str ]\nprint f 7 !2l !Pesi`, output: "7" },
    { name: "byte base", source: `${HEAD}derive Piccoli Byte\n'as-string :[ 'x Piccoli   x !Byte !str ]\nprint 200 !< !Piccoli`, output: "200" },
    { name: "print without as-string", source: `${HEAD}derive Peso Long\nprint 3 !l !Peso`, error: "no inherited print" },
    { name: "array print without as-string", source: `${HEAD}derive Peso Long\n'arr array 1 Peso\nprint arr`, error: "no inherited print" },
    { name: "naked asm derived result sim body", source: `${HEAD}'inc_soldi :[ naked 's Soldi asm Soldi [ "nop" ] sim '[ soldi [[soldi-raw s] + 1 !l] ] ]\nprint inc_soldi soldi 41 !l`, output: "42 soldi" },
    { name: "recursive derived parameter", source: `${HEAD}'conta :[ 's Soldi 'n Number either n = 0 [s] [conta [s + [soldi 1 !l]] n - 1] ]\nprint conta [soldi 40 !l] 2`, output: "42 soldi" },
    { name: "macro scalar derived unknown", source: `${HEAD}'m :[ 's Soldi '[print {s}] ]\n'f :[ 'x Soldi m x ]\nprint f soldi 1 !l`, error: "compile-time known" },
    { name: "array print with as-string", source: `${HEAD}'arr array 2 Soldi\nchange arr 0 soldi 3 !l\nchange arr 1 soldi 4 !l\nprint arr`, output: "[3 soldi 4 soldi]" },
    // A derive declared after a naked definition whose
    // sim body expands a macro: the declaration
    // registers early, so the expansion scope built
    // from the registry transports it before its token
    // has grouped with its name and base operands.
    // This is lib/sharp.cazz before lib/sharp-real.cazz
    // and its derive Real.
    {
        name: "derive after naked sim macro",
        source: `${HEAD}'foo :[ naked asm [ "nop" ] sim '[ print 1 ] ]\nderive Peso Long\n'as-string :[ 'x Peso   x !Long !str ]\nprint 5 !l !Peso`,
        output: "5",
    },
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
    ? `derive probe: ${cases.length}/${cases.length}`
    : `derive probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
