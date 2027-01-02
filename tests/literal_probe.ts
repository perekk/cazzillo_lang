// Declarative literal probe (fetta 1, the mechanism): a
// literal is a macro inside a single token. An attached
// unknown word is offered to the registered patterns in
// priority-then-registration order before the unknown-word
// error; the first syntactic match wins and its validation
// is definitive. A defined word always wins. Registration
// is sequential, a literal in a macro template resolves
// where the expansion lands, and the expansion is purely
// syntactic: the template is spliced in place of the token
// and parsing resumes from the substitution, so an
// expansion can itself be a literal. Date and Pair here are
// toy library types written as a user would write them.
//
// Run: deno run --allow-all tests/literal_probe.ts

import { compileCazzillo } from "../cazz.ts"; // wires callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { absoluteFileName, analyzeDeadInits, checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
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
            `include "lib/core.cazz"\n${source}\n`,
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

// Toy library: Date and Pair, each with constructor,
// validating macro and literal, all in user code.
const DATE = `
struct Date ['giorno Byte 'mese Byte 'anno Number]
'date :['g Number 'm Number 'a Number
  new Date ['giorno g !< 'mese m !< 'anno a]
]
'date-lit :['g Number 'm Number 'a Number
  if [g < 1 or g > 31 or m < 1 or m > 12 or a < 1 or a > 9999
      or [m = 2 and g > 29]] [
    error "data non valida"
  ]
  '[date {g} {m} {a}]
]
literal ['giorno Number "-" 'mese Number "-" 'anno Number
  '[date-lit {giorno} {mese} {anno}]
]
`;
const PAIR = `
struct Pair ['x SNumber 'y SNumber]
'pair :['x SNumber 'y SNumber
  new Pair ['x x 'y y]
]
literal ['x Number "x" 'y Number '[pair {x} {y}]]
`;

// Match and captures, in initializer, argument and
// expression positions.
expectOut("date match and captures", `${DATE}
'd 25-12-2026
print d/giorno
print d/mese
print d/anno`, "25\n12\n2026");
expectOut("pair signed both ways", `${PAIR}
'p 320x-200
print p/x
print p/y
print -320x200`, "320\n-200\nX: -320\nY: 200");
expectOut("literal as argument and in array", `${PAIR}
'show :['p Pair p/x + p/y]
print show 30x12
'ps array [1x2 3x4]
print [ps at 1]/y`, "42\n4");

// Validation is definitive: the first matching pattern
// refuses with its reason and no later pattern is tried,
// even one that would accept the same form.
expectError("invalid date refused with reason", `${DATE}
'd 31-02-2026
print d/giorno`, "data non valida");
expectError("no fallthrough after validation", `${DATE}
literal [priority 10 'g Number "-" 'm Number "-" 'a Number
  '[date 1 1 2000]
]
'd 31-02-2026
print d/giorno`, "data non valida");
expectError("negative date component refused", `${DATE}
'd 25--12-2026
print d/giorno`, "data non valida");
expectError("no match is unknown word", `${DATE}
print 25/12/2026`, "unknown word '25/12/2026'");

// Priority: the fraction literal (60) is tried before the
// path-shaped literal (10); at equal priority the first
// registered wins.
const FRACTION = `
struct Fraction ['num SNumber 'den SNumber]
'fraction :['n SNumber 'd SNumber
  new Fraction ['num n 'den d]
]
literal [priority 10 'base Word "/" 'campo Word
  '[{base}/{campo}]
]
literal [priority 60 'num Number "/" 'den Number
  '[fraction {num} {den}]
]
`;
expectOut("fraction before path by priority", `${FRACTION}
'f 3/4
print f/num
print f/den`, "3\n4");
expectOut("equal priority: registration order", `
'first :['n Number n + 100]
'second :['n Number n + 200]
literal ['n Number "u" '[first {n}]]
literal [priority 50 'w Word "u" '[second {w}]]
print 5u`, "105");

// Nested path read and assignment. Until the path form
// itself moves into core (fetta 3) the tokenizer still
// splits a/b/c; the declared path literal above is what
// the fraction priority is measured against, and the
// Word-capture form below proves the same template shape
// through the literal mechanism.
expectOut("nested path read and assign", `
struct Coord ['x Number 'y Number]
struct Point ['loc Coord 'n Number]
'p new Point ['loc new Coord ['x 1 'y 2] 'n 10]
p/loc/x: 9
print p/loc/x
print p/n`, "9\n10");
expectOut("word capture splices a path", `
struct Coord ['x Number 'y Number]
'p new Coord ['x 7 'y 8]
literal ['base Word "@" 'campo Word '[{base}/{campo}]]
print p@x
print p@y`, "7\n8");

// A defined word wins over the literal form.
expectOut("defined word wins", `${PAIR}
'320x200 42
print 320x200`, "42");

// Sequential registration: use before the declaration is
// an unknown word, and a macro template resolves where it
// lands -- defined before the literal, called after, it
// works; called before, the call site errors.
expectError("use before declaration", `
print 25-12-2026
${DATE}`, "unknown word '25-12-2026'");
expectOut("macro template lands after declaration", `
'make-date :[ '[25-12-2026] ]
${DATE}
'd make-date
print d/anno`, "2026");
expectError("macro template lands before declaration", `
'make-date :[ '[25-12-2026] ]
'd make-date
print d
${DATE}`, "unknown word '25-12-2026'");

// The expansion is syntactic and reprocessed: a dotted
// date rewrites to the dashed token, which the date
// literal then expands.
expectOut("expansion reprocessed as literal", `${DATE}
literal ['g Number "." 'm Number "." 'a Number
  '[{g}-{m}-{a}]
]
'd 25.12.2026
print d/giorno
print d/anno`, "25\n2026");

// # counts the written characters of a capture: 12,5 and
// 12,50 are the same Decimal, and the sign is checked in
// the validating macro.
const DECIMAL = `
struct Dec ['scaled SNumber]
'make-dec :['s SNumber new Dec ['scaled s]]
'dec-lit :['intero SNumber 'frazione SNumber 'larghezza Number
  'f either larghezza = 1 [frazione * 10] [frazione]
  if [larghezza > 2] [ error "troppe cifre decimali" ]
  's either intero < 0 [intero * 100 - f] [intero * 100 + f]
  '[make-dec {s}]
]
literal ['intero Number "," 'frazione Number
  '[dec-lit {intero} {frazione} {frazione #}]
]
`;
expectOut("decimal width with #", `${DECIMAL}
'a 12,5
'b 12,50
'c 12,05
'd -3,25
print a/scaled
print b/scaled
print c/scaled
print d/scaled`, "1250\n1250\n1205\n-325");
expectError("decimal too many digits", `${DECIMAL}
'a 12,500
print a/scaled`, "troppe cifre decimali");

// A Money-shaped literal at higher priority shadows the
// same form and its two-digit validation is definitive.
expectError("money width validation definitive", `${DECIMAL}
'money-lit :['intero SNumber 'frazione SNumber 'larghezza Number
  if [larghezza < 2 or larghezza > 2] [ error "centesimi: due cifre" ]
  '[dec-lit {intero} {frazione} {larghezza}]
]
literal [priority 60 'intero Number "," 'frazione Number
  '[money-lit {intero} {frazione} {frazione #}]
]
'a 12,5
print a/scaled`, "centesimi: due cifre");

// Same pattern, same priority: declaration error naming
// the first declaration. Different priority: explicit
// shadowing, allowed above.
expectError("duplicate pattern same priority", `${PAIR}
literal ['a Number "x" 'b Number '[pair {a} {b}]]
print 1`, "is already declared at");

// Word capture stops at the first delimiter occurrence
// and an empty capture does not match.
expectOut("word capture to first delimiter", `
literal ['a Word ":" 'b Word '[print {a #}]]
foo:bar:baz`, "3");
expectError("empty word capture does not match", `
literal ['a Word ":" 'b Word '[print {a}]]
print :bar`, "unknown word");

// Rewrite cycles are a clear error, never a hang: a
// literal rewriting itself, and two chasing each other.
expectError("self rewrite cycle", `
literal ['n Number "!" '[{n}!]]
print 5!`, "literal expansion cycle");
expectError("mutual rewrite cycle", `
literal ['n Number "a" '[{n}b]]
literal ['n Number "b" '[{n}a]]
print 5a`, "literal expansion cycle");

// Adjacent captures (Perekk, 2027-01-02): the number
// is greedy, the word is the fallback. Number then
// Word is a measure, Word then Number a name with its
// index, and the minus belongs to the greedy number.
const MISURA = `
struct Misura ['n SNumber 'unita String]
'misura :['n SNumber 'u String new Misura ['n n 'unita u]]
literal ['n Number 'unita Word '[misura {n} "{unita}"]]
`;
expectOut("number word adjacent: measures", `${MISURA}
'a 12km
'b 90deg
'c -5sb
print a/n
print a/unita
print b/n
print b/unita
print c/n
print c/unita`, "12\nkm\n90\ndeg\n-5\nsb");
const SPRITE = `
struct Sprite ['nome String 'indice SNumber]
'sprite :['nome String 'i SNumber
  new Sprite ['nome nome 'indice i]
]
literal ['nome Word 'indice Number '[sprite "{nome}" {indice}]]
`;
expectOut("word number adjacent: greedy number", `${SPRITE}
'a sprite12
'b a1b2
'c abc-5
print a/nome
print a/indice
print b/nome
print b/indice
print c/nome
print c/indice`, "sprite\n12\na1b\n2\nabc\n-5");
// A token of digits alone leaves the word empty and
// does not match, on either side of the number; the
// trailing separator makes the token an unknown word
// instead of a native number, so the no-match shows.
expectError("digits alone: word number no match", `
literal ['w Word 'n Number "!" '[print {n}]]
print 123!`, "unknown word '123!'");
expectError("digits alone: number word no match", `
literal ['n Number 'w Word "!" '[print {n}]]
print 123!`, "unknown word '123!'");
expectOut("word number word adjacent", `
struct Tre ['a String 'n Number 'b String]
'tre :['a String 'n Number 'b String
  new Tre ['a a 'n n 'b b]
]
literal ['a Word 'n Number 'b Word '[tre "{a}" {n} "{b}"]]
'x abc12km
'y a1b2c3d
print x/a
print x/n
print x/b
print y/a
print y/n
print y/b`, "abc\n12\nkm\na\n1\nb2c3d");
expectOut("number word number adjacent", `
struct Quattro ['n Number 'u String 'm Number]
'quattro :['n Number 'u String 'm Number
  new Quattro ['n n 'u u 'm m]
]
literal ['n Number 'u Word 'm Number '[quattro {n} "{u}" {m}]]
'x 12km34
print x/n
print x/u
print x/m`, "12\nkm\n34");
// A separator after adjacent captures still separates,
// and a declared "-" separator wins over the sign: the
// same token abc-5 is abc + -5 above and abc, 5 here.
expectOut("separator after adjacent captures", `
literal ['w Word 'n Number "-" 'u Word '[print {n}]]
abc12-km
literal ['m Number 'v Word "-" 'k Number '[print {k}]]
12km-3`, "12\n3");
expectOut("declared minus separator wins over sign", `
struct Sprite ['nome String 'indice SNumber]
'sprite :['nome String 'i SNumber
  new Sprite ['nome nome 'indice i]
]
literal ['nome Word "-" 'indice Number '[sprite "{nome}" {indice}]]
'a abc-5
print a/nome
print a/indice`, "abc\n5");
// Same kind twice is a dead pattern, refused at
// declaration with the reason.
expectError("number number is a dead pattern", `
literal ['a Number 'b Number '[print {a}]]
print 1`, "Number followed by Number can never match");
expectError("word word is a dead pattern", `
literal ['a Word 'b Word '[print {a}]]
print 1`, "Word followed by Word can never match");

// A separator-only pattern (the shape true/false will
// take in core) works through the same mechanism.
expectOut("separator-only pattern", `
literal ["vero" '[1]]
literal ["falso" '[0]]
print vero + falso`, "1");

// Zero runtime cost and DCE: the literal form generates
// byte-identical C64 asm to the constructor written by
// hand, and an unused literal keeps nothing alive.
async function c64Asm(source: string): Promise<string> {
    const result = await compileCazzillo({
        files: { ...libFiles, "probe.cazz": `include "lib/c64.cazz"\n${source}\n` },
        entry: "probe.cazz", target: "c64", logLevel: "quiet",
        caxx: false,
    });
    const errors = result.diagnostics.filter(d => !d.warning);
    if (errors.length > 0) {
        throw new Error(errors.map(d => d.message).join("\n"));
    }
    return result.asm;
}
const literalAsm = await c64Asm(`${DATE}
'd 25-12-2026
print d/giorno + d/mese`);
const handAsm = await c64Asm(`${DATE}
'd date 25 12 2026
print d/giorno + d/mese`);
const instructions = (asm: string) => asm.split("\n")
    .map(line => line.replace(/;.*$/, "").trim())
    .filter(line => line !== "")
    .join("\n").replace(/__d\d+_/g, "__d_");
check("literal asm identical to hand constructor",
    instructions(literalAsm) === instructions(handAsm));
const unusedAsm = await c64Asm(`${DATE}
print 1`);
const bareAsm = await c64Asm(`print 1`);
check("unused literal DCE: asm identical to bare",
    instructions(unusedAsm) === instructions(bareAsm),
    `unused=${unusedAsm.length} bare=${bareAsm.length}`);

// .caxx: a library carrying a literal in the include
// prefix is snapshotted and the literal still expands on
// the cache hit, asm identical to no-cache.
const toyLib = `${DATE}\n`;
async function caxxCase() {
    const files = {
        ...libFiles,
        "lib/toydate.cazz": toyLib,
        "probe.cazz": `include "lib/c64.cazz"\ninclude "lib/toydate.cazz"\n'd 25-12-2026\nprint d/anno\n`,
    };
    const noCache = await compileCazzillo({
        files, entry: "probe.cazz", target: "c64",
        logLevel: "quiet", caxx: false,
    });
    const first = await compileCazzillo({
        files, entry: "probe.cazz", target: "c64", logLevel: "quiet",
    });
    const second = await compileCazzillo({
        files, entry: "probe.cazz", target: "c64", logLevel: "quiet",
    });
    check("caxx first asm == no-cache",
        first.asm === noCache.asm, `outcome=${first.caxx}`);
    check("caxx hit keeps the literal",
        second.asm === noCache.asm && second.caxx === "hit",
        `outcome=${second.caxx}`);
}
await caxxCase();

if (failures > 0) {
    console.log(`literal_probe: ${failures} failure(s)`);
    Deno.exit(1);
}
console.log("literal_probe: all ok");
