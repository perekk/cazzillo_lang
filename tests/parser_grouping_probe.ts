// Parser grouping probe / macro-call coercion regression
// suite (study 2026-12-25 Kira+Luca, implemented Marco).
//
// Purpose: see how grouping actually happens before
// implementing macro-call coercion (plain word -> lit-word,
// literal block -> quoted block, only at Word / array Word
// ordinals of a known macro signature). Nothing is compiled:
// each case is tokenized and parsed, and the grouped AST is
// printed next to the AST the coercion should produce and
// the decision the grouping routine would have to make.
//
// Run: deno run --allow-all tests/parser_grouping_probe.ts
// Exit code is non-zero if a case stops behaving as desired
// after coercion (`expect`/`desired`), or if an unquoted
// shape stops grouping to the identical AST as its quoted
// form. `today` fields record pre-coercion behaviour.
//
// Findings (2026-12-25, Kira):
// - Grouping lives in groupByExpectedArityOutZero (statement
//   boundaries by arity counting) + parseBlock (priority
//   passes) + groupFunctionToken (a prefix word slices the
//   next `arity` tokens as children; only the last child is
//   recursively grouped). A macro expands inside
//   groupFunctionToken once its children are sliced.
// - So coercion cannot be a token pre-pass: `loop i n + 2
//   [body]` needs n + 2 grouped by the same recursive routine
//   before the block ordinal is reached. The context (macro
//   definition + ordinal) must be carried by the grouping
//   routine and consulted when each parameter STARTS, after
//   the previous one closed.
// - Surprise: array Word capture of a single word already
//   works unquoted (`prin 1 + twice n` parses today); what
//   fails is the plain-word binder and the literal block.
// - Decisions settled by Perekk in voice: position decides
//   (a plain word at a Word ordinal is always a name, even
//   a known function, shadowing locally); overloads
//   disagreeing on an ordinal refuse an unknown word with
//   a clear ambiguity error instead of silently picking
//   the Word signature.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import type { Token } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

// Compact s-expression of the grouped AST. Only the last
// top-level statement is shown: the prelude definitions are
// the same for every case and would drown the grouping.
function sexpr(t: Token): string {
    const kids = (t.childs ?? []).map(sexpr).join(" ");
    const head = t.type === "literal" ? t.sourceTxt : `${t.type}:${t.txt}`;
    return kids ? `(${head} ${kids})` : head;
}

function probe(source: string): { ok: boolean; ast: string } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    const filename = "probe.cazz";
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        const ast = parse(S.vocabulary, program, filename);
        const last = ast.childs.at(-1);
        return { ok: true, ast: last ? sexpr(last) : "(empty)" };
    } catch (e) {
        const diags = (S.hostDiagnostics ?? []).map(d => d.message).join("; ");
        return { ok: false, ast: `ERROR: ${diags || (e as Error).message}` };
    } finally {
        S.hostDiagnostics = null;
    }
}

// Prelude: loop from lib/std.cazz (Syntax Word binder,
// Syntax Number limit, array Syntax body since the Syntax
// migration), a known function
// returning array Word, a known zero-arity function, an
// overloaded macro whose signatures disagree on ordinal 1,
// and a macro usable inside an expression.
const PRELUDE = `
include "lib/std.cazz"
'body_of '[prin 1]
'seven :[ 7 ]
'pick :['w Word any '[prin 1]]
'pick :['w Number '[prin 2]]
'twice :['e array Word Number '[ {e} + {e} ]]
'n 10
'nums array [10 20 30]
`;

type Case = {
    name: string;
    source: string;
    expect: "ok" | "error";
    desired: string;
    decision: string;
};

const CASES: Case[] = [
    {
        name: "loop, current quoted form",
        source: `loop 'i' 10 '[prin i]`,
        expect: "ok",
        desired: "identical AST (coercion is a no-op on quoted forms)",
        decision: "none: lit-word and word_block already arrive typed",
    },
    {
        name: "loop, desired unquoted form",
        source: `loop i 10 [prin i]`,
        expect: "ok",
        desired: "identical AST to the quoted form above",
        decision: "ordinal 0 is Word -> plain word i becomes lit-word; " +
            "ordinal 2 is array Word and next grouped token is a literal " +
            "block -> quoted, body NOT grouped as code",
    },
    {
        name: "loop, expression limit n + 2 before the block",
        source: `loop i n + 2 [prin i]`,
        expect: "ok",
        desired: "(while (set i 0) (< i (+ n 2)) (block (prin i) (inc i)))",
        decision: "the block is the third GROUPED parameter, not the " +
            "third token: n + 2 must group normally (infix priority) " +
            "before the routine may decide on the block; needs macro " +
            "context + ordinal carried through grouping of ordinal 1",
    },
    {
        name: "nested macros",
        source: `loop i 10 [loop j 3 [prin j]]`,
        expect: "ok",
        desired: "outer body quoted raw; inner loop coerced when the " +
            "outer expansion is regrouped",
        decision: "coercion inside a quoted body must NOT fire during " +
            "the outer grouping (body is raw words); it fires later, " +
            "when the expansion is parsed as code",
    },
    {
        name: "overload, signatures disagree on ordinal 0",
        source: `pick x`,
        expect: "error",
        desired: "refused with a clear ambiguity error; quoted form chooses explicitly",
        decision: "pick has Word and Number overloads: coercing x to " +
            "lit-word would silently choose the Word overload; the " +
            "routine must know ALL signatures, not just one",
    },
    {
        name: "array Word ordinal, function returning array Word",
        source: `loop 'i' 10 body_of`,
        expect: "error",
        desired: "signature error: the Syntax loop body is a code " +
            "capture, not an array Word value",
        decision: "recorded when loop took an array Word body; " +
            "since the Syntax migration the body is captured code " +
            "as written, so a variable holding a quoted block is " +
            "not a body -- write the block, quoted or bare",
    },
    {
        name: "Word ordinal, known function name",
        source: `loop seven 10 '[prin 1]`,
        expect: "ok",
        desired: "seven is the binder name: position decides, even " +
            "though seven is a known function (Perekk, 2026-12-25)",
        decision: "ordinal 0 is Word in every signature: a plain " +
            "word is always a name, shadowing locally",
    },
    {
        name: "infix priority crossing the parameter boundary",
        source: `prin 1 + twice n`,
        expect: "ok",
        desired: "(prin (+ 1 (+ n n))) with n captured as Word Number",
        decision: "twice sits inside an infix expression; its Word " +
            "parameter is the following grouped operand, and the " +
            "macro context must survive priority grouping of '+'",
    },
    {
        name: "foreach binders (core construct, for comparison)",
        source: `foreach nums 'i' 'v' [prin v]`,
        expect: "ok",
        desired: "unchanged by macro coercion (foreach is core, " +
            "binders already lit-words by position)",
        decision: "shows the target feel: binders named explicitly, " +
            "body a plain block; macro DSLs should read the same",
    },
    {
        name: "macro inside expression, quoted capture today",
        source: `prin twice '[n]`,
        expect: "ok",
        desired: "identical AST to the unquoted form above",
        decision: "Word Number capture: quoted word is an expression " +
            "fragment, not a binder; coercion must not change " +
            "capture semantics",
    },
    {
        name: "block containing a macro call, quoted today",
        source: `loop 'i' 10 '[prin twice '[n]]`,
        expect: "ok",
        desired: "identical AST; inner twice expands at regrouping",
        decision: "raw body words keep their quotes; coercion of " +
            "the inner call happens only if written unquoted in " +
            "the expansion",
    },
    {
        name: "expected error: missing block",
        source: `loop i 10`,
        expect: "error",
        desired: "clear arity error naming loop and ordinal 2",
        decision: "coercion must not invent a block; error quality " +
            "is part of the design",
    },
    {
        name: "expected error: unbalanced block",
        source: `loop i 10 [prin i`,
        expect: "error",
        desired: "tokenizer error, unchanged",
        decision: "balancing is the tokenizer's job; coercion only " +
            "relabels a block token that already exists",
    },
];

let failures = 0;
for (const c of CASES) {
    const r = probe(PRELUDE + c.source + "\n");
    const pass = (r.ok && c.expect === "ok") || (!r.ok && c.expect === "error");
    if (!pass) failures++;
    console.log(`\n=== ${c.name} [${pass ? "as recorded" : "CHANGED"}]`);
    console.log(`source : ${c.source}`);
    console.log(`today  : ${r.ast}`);
    console.log(`desired: ${c.desired}`);
    console.log(`decide : ${c.decision}`);
}
console.log(`\n${CASES.length - failures}/${CASES.length} cases behave as recorded`);

// ---------------------------------------------------------------------
// Combinatorial map (2026-12-25, Luca, commissioned by Perekk in voice).
//
// About a hundred macro-call cases generated from tables, extending
// Kira's thirteen above. Still study only: coercion is NOT implemented;
// each case records today's behaviour (`today`, asserted by running)
// and the outcome the coercion should produce (`desired`), under the
// rules Perekk settled in voice:
//   - at a Word ordinal a plain word is ALWAYS a name (lit-word),
//     even if already a function or variable: position decides, the
//     macro's block shadows locally;
//   - the quoted form stays valid and unchanged (compatibility);
//   - '[' at an array Word ordinal becomes a quoted block;
//   - everything else groups normally through the recursive routine
//     (the third parameter is the third GROUPED parameter, not the
//     third token: `loop i n + 2 [body]`).
// Cases where the positional rule creates true ambiguity or an
// incomprehensible error carry a `flag`: decisions for Perekk, not
// silently resolved here.
//
// Run with --verbose to also print today's AST/error per case.
//
// Findings (2026-12-25, Luca): the bare literal block ALREADY works
// today in most positions (onlyb [prin 1], wb 'i' [prin 1], condb
// captures, loop with a KNOWN binder word). The real blocker is the
// unknown plain word at a Word ordinal (`loop i 10 [prin i]`:
// unknown word 'i'). A known function/variable name there already
// parses. So coercion's hard core is narrower than feared: make an
// unknown plain word at a Word ordinal a name, without breaking the
// grouping boundaries the cases below pin down.

const PRELUDE2 = PRELUDE + `
'fact :[ 'n Number either n = 0 [1] [n * [fact n - 1]] ]
'name_of :[ 'pippo' ]
'words_of '[prin 9]
'onlyw :['w Word any '[prin 1]]
'onlyb :['b array Word any '[{b}]]
'wb :['w Word any 'b array Word any '[prin 1 {b}]]
'bw :['b array Word any 'w Word any '[{b} prin 2]]
'wnb :['w Word any 'n Number 'b array Word any '[prin {n} {b}]]
'nwb :['n Number 'w Word any 'b array Word any '[prin {n} {b}]]
'nbw :['n Number 'b array Word any 'w Word any '[prin {n} {b}]]
'bnw :['b array Word any 'n Number 'w Word any '[prin {n} {b}]]
'wbn :['w Word any 'b array Word any 'n Number '[prin {n} {b}]]
'wwb :['a Word any 'c Word any 'b array Word any '[prin 1 {b}]]
'wbb :['w Word any 'b array Word any 'd array Word any '[{b} {d}]]
'condb :['c array Word Bool 'b array Word any '[if {c} [{b}]]]
'agree :['w Word any 'n Number '[prin {n}]]
'agree :['w Word any 's String '[prin {s}]]
'gen :['w Word any '[onlyw {w}]]
`;

type Combo = {
    cat: string;
    source: string;
    today: "ok" | "error";
    desired: "ok" | "error";
    note: string;
    flag?: string;
};

const COMBO: Combo[] = [];
function add(cat: string, source: string, today: Combo["today"],
    desired: Combo["desired"], note: string, flag?: string) {
    COMBO.push({ cat, source, today, desired, note, flag });
}

// A. Forced parameters in every position: each signature shape in
// quoted form (today ok, must stay ok) and unquoted form (today
// error, desired ok with identical AST).
const SHAPES: [string, string, string][] = [
    // [macro, quoted call, unquoted call]
    ["onlyw (word only)", `onlyw 'i'`, `onlyw i`],
    ["onlyb (block only)", `onlyb '[prin 1]`, `onlyb [prin 1]`],
    ["wb (word, block)", `wb 'i' '[prin 1]`, `wb i [prin 1]`],
    ["bw (block, word last)", `bw '[prin 1] 'i'`, `bw [prin 1] i`],
    ["wnb (word, expr, block)", `wnb 'i' 10 '[prin 1]`, `wnb i 10 [prin 1]`],
    ["nwb (expr, word, block)", `nwb 10 'i' '[prin 1]`, `nwb 10 i [prin 1]`],
    ["nbw (expr, block, word last)", `nbw 10 '[prin 1] 'i'`, `nbw 10 [prin 1] i`],
    ["bnw (block, expr, word last)", `bnw '[prin 1] 10 'i'`, `bnw [prin 1] 10 i`],
    ["wbn (word, block, expr)", `wbn 'i' '[prin 1] 10`, `wbn i [prin 1] 10`],
    ["wwb (two words, block)", `wwb 'i' 'j' '[prin 1]`, `wwb i j [prin 1]`],
    ["wbb (word, two blocks)", `wbb 'i' '[prin 1] '[prin 2]`, `wbb i [prin 1] [prin 2]`],
    ["loop (word, expr, block)", `loop 'i' 10 '[prin i]`, `loop i 10 [prin i]`],
];
for (const [shape, quoted, unquoted] of SHAPES) {
    add("A positions", quoted, "ok", "ok",
        `${shape}: quoted form, coercion is a no-op (compatibility)`);
    add("A positions", unquoted, shape.startsWith("onlyb") ? "ok" : "error", "ok",
        `${shape}: unquoted form must give the identical AST`);
}
// Mixed: one forced parameter quoted, the other not.
add("A positions", `wb 'i' [prin 1]`, "ok", "ok", "word quoted, block bare: ALREADY works today");
add("A positions", `wb i '[prin 1]`, "error", "ok", "word bare, block quoted");
add("A positions", `loop 'i' 10 [prin i]`, "error", "ok", "loop: binder quoted, body bare");
add("A positions", `loop i 10 '[prin i]`, "error", "ok", "loop: binder bare, body quoted");

// B. Expressions in the non-forced ordinals: the block ordinal is
// reached only after the expression has grouped normally.
const LIMITS = [
    "10", "n", "n + 2", "n * 2 + 1", "fact 5", "fact n", "seven",
    "seven + 1", "fact n + 1", "n + fact 3",
];
for (const limit of LIMITS) {
    add("B expressions", `loop i ${limit} [prin i]`, "error", "ok",
        `limit expression '${limit}' groups before the block ordinal`);
}
const CONDS = ["n > 5", "n > 5 and n < 20", "n = 10 or n = 20", "[n = 0] !"];
for (const cond of CONDS) {
    add("B expressions", `condb ${cond} [prin 1]`, cond.endsWith("!") ? "error" : "ok", "ok",
        `Bool capture '${cond}' groups before the block ordinal`,
        cond.includes("and") || cond.includes("or")
            ? "infix and/or at priority 60/50: where does the capture " +
              "end and the block begin if the body starts with a word " +
              "that could continue the expression?"
            : undefined);
}
add("B expressions", `wbn i [prin 1] n + 2`, "error", "ok",
    "expression AFTER the block: block closes, then n + 2 groups",
    "trailing expression: nothing after it marks the macro call's " +
    "end; a following statement starting with an operator-like " +
    "word could be swallowed");
add("B expressions", `nbw n + 2 [prin 1] i`, "error", "ok",
    "expression, block, trailing bare word");
add("B expressions", `bnw [prin 1] fact 5 i`, "error", "ok",
    "block, call expression, trailing bare word");

// C. What the plain word at a Word ordinal already is. Positional
// rule: always a name, whatever it resolves to today.
add("C word kinds", `loop i 10 [prin i]`, "error", "ok", "fresh name");
add("C word kinds", `loop n 10 [prin n]`, "ok", "ok",
    "n existing variable: ALREADY parses today (known word + bare block); binder shadows inside");
add("C word kinds", `loop seven 10 [prin seven]`, "error", "ok",
    "seven is a known zero-arity function: binder shadows it",
    "reading 'loop seven 10' a developer may expect seven() as " +
    "something; positional rule makes it the index name");
add("C word kinds", `loop fact 10 [prin fact]`, "error", "ok",
    "fact is a known function WITH parameters: still just a name, " +
    "its arity must not consume the following tokens",
    "grouping must not slice fact's parameter: the ordinal is " +
    "Word, so exactly one token is taken");
add("C word kinds", `loop i 10 [prin i] loop i 3 [prin i]`, "error", "ok",
    "binder reused by a second loop: first block closed, name free");
add("C word kinds", `loop i 10 [loop i 3 [prin i]]`, "error", "ok",
    "nested loops, same binder: inner shadows outer inside its block");
add("C word kinds", `loop name_of 10 [prin name_of]`, "error", "ok",
    "name_of returns a Word: positional rule makes it the binder " +
    "name itself, the function is never called",
    "dynamic binder name is impossible unquoted; is there an " +
    "explicit form left, or is that a feature we drop?");
add("C word kinds", `onlyw fact`, "error", "ok",
    "word-only macro, known function name as the name");
add("C word kinds", `onlyw 'fact'`, "ok", "ok",
    "quoted known-function name: unchanged, already a lit-word");
add("C word kinds", `'i 99 loop i 10 [prin i] prin i`, "ok", "ok",
    "binder shadows outer i inside, outer i visible again after");

// D. What sits at an array Word ordinal.
add("D block kinds", `onlyb [prin 1]`, "ok", "ok", "literal block: ALREADY works today");
add("D block kinds", `onlyb '[prin 1]`, "ok", "ok", "quoted block, unchanged");
add("D block kinds", `onlyb []`, "ok", "ok", "empty literal block: already works");
// The Syntax loop body is a code capture, not an array
// Word value: a variable holding a quoted block is not a
// body (write the block, quoted or bare). Recorded as
// desired-ok when loop still took array Word; updated
// with the Syntax migration as the reason.
add("D block kinds", `loop i 10 body_of`, "error", "error",
    "array Word value at Syntax body ordinal: signature error");
add("D block kinds", `loop i 10 words_of`, "error", "error",
    "variable holding array Word at Syntax body ordinal: signature error");
add("D block kinds", `onlyb [loop j 3 [prin j]]`, "error", "ok",
    "literal block containing an unquoted macro call: coerced when " +
    "the expansion regroups, not during outer grouping");
add("D block kinds", `onlyb '[loop j 3 [prin j]]`, "error", "ok",
    "quoted block containing unquoted macro: inner coercion at " +
    "regrouping only");
add("D block kinds", `onlyb [prin "hi"]`, "ok", "ok",
    "string inside literal block stays raw words");
add("D block kinds", `onlyb [[prin 1]]`, "ok", "ok",
    "nested literal blocks: balancing counts brackets");
add("D block kinds", `wb i body_of`, "error", "ok",
    "bare word + array-Word function at block ordinal");

// E. Nesting and expression contexts.
add("E nesting", `loop i 10 [loop j 3 [prin j]]`, "error", "ok",
    "nested loops unquoted");
add("E nesting", `loop i 10 [wb j [prin j]]`, "error", "error",
    "wb does not bind its word: j stays unknown inside, correctly");
add("E nesting", `prin twice n`, "ok", "ok",
    "macro in expression, single-word capture already works today");
add("E nesting", `prin 1 + twice n`, "ok", "ok",
    "macro inside infix expression");
add("E nesting", `prin twice n + 1`, "ok", "ok",
    "capture then infix: where does twice's parameter end?",
    "already parses today; coercion must not move this boundary");
add("E nesting", `gen i`, "error", "ok",
    "macro generating a macro call with the captured name");
add("E nesting", `gen 'i'`, "error", "ok", "macro generating macro call: coercion of the generated call fixes it");
add("E nesting", `[loop i 10 [prin i]]`, "error", "ok",
    "macro call inside a plain code block");
add("E nesting", `loop i fact 3 [prin i]`, "error", "ok",
    "call expression as limit, then block");
add("E nesting", `wb i [loop j 2 [prin j]]`, "error", "ok",
    "macro body is a macro call");

// F. Overloads.
add("F overloads", `pick x`, "error", "error",
    "pick: Word vs Number overloads disagree on ordinal 0",
    "coercing x would silently pick the Word overload; refuse " +
    "with a clear message, or prefer Word? DECISION");
add("F overloads", `pick 'x'`, "ok", "ok",
    "quoted: Word overload chosen explicitly, unchanged");
add("F overloads", `pick 5`, "ok", "ok",
    "number: Number overload, coercion never fires");
add("F overloads", `agree i 10`, "error", "ok",
    "agree: both overloads Word at ordinal 0, coercion safe");
add("F overloads", `agree i "x"`, "error", "error",
    "agree, String overload: splice of a string capture loses its quotes (pre-existing, macro template must requote as def does), declared out of scope");
add("F overloads", `agree 'i' 10`, "ok", "ok",
    "agree quoted: unchanged");
add("F overloads", `loop i n [prin i]`, "error", "ok",
    "loop overloads: Word Number capture vs Number limit; n is " +
    "the capture form today");
add("F overloads", `loop i 10 [prin i]`, "error", "ok",
    "loop overloads: numeric limit picks Number signature");

// G. Errors: must stay errors, with a message a developer understands.
add("G errors", `loop i 10`, "error", "error", "missing block: arity error");
add("G errors", `onlyw`, "error", "error", "missing word");
add("G errors", `onlyb`, "error", "error", "missing block");
add("G errors", `loop i 10 [prin i`, "error", "error",
    "unbalanced block: tokenizer error, unchanged");
add("G errors", `loop i "dieci" [prin i]`, "error", "error",
    "string where Number limit belongs: type error downstream");
add("G errors", `loop i [prin 1] [prin i]`, "error", "error",
    "block where limit belongs",
    "two blocks in a row: message must say ordinal 1 wants a " +
    "Number, not just fail grouping");
add("G errors", `wb i 10`, "error", "error",
    "number where block belongs: not '[', not array Word");
add("G errors", `onlyw 10`, "ok", "error",
    "number at Word ordinal: accepted TODAY as a word token",
    "onlyw 10 parses today: keep (Word is any token) or refuse " +
    "under coercion? DECISION");
add("G errors", `onlyw [prin 1]`, "error", "error",
    "block at Word ordinal");
add("G errors", `loop i 10 [prin i] 99`, "error", "ok",
    "extra token after macro call is a new statement, not an error",
    "arity is fixed, so 99 starts a statement; a developer who " +
    "meant a 4th parameter gets no warning");
add("G errors", `condb n > 5`, "error", "error", "missing block after capture");
add("G errors", `nosuchmacro i [prin 1]`, "error", "error",
    "unknown word: coercion needs a known macro signature");

add("A positions", `wwb i 'j' [prin 1]`, "error", "ok",
    "two words, one bare one quoted, block bare");
add("B expressions", `loop i [n + 2] [prin i]`, "error", "ok",
    "bracketed expression as limit, then body block: the Syntax " +
    "Number limit capture tells the two blocks apart by ordinal");
add("C word kinds", `onlyw seven`, "ok", "ok",
    "word-only macro, known function name: ALREADY accepted today");
add("D block kinds", `onlyb body_of`, "ok", "ok",
    "block-only macro, array-Word function untouched");
add("E nesting", `loop i 10 '[loop j 3 [prin j]]`, "error", "ok",
    "outer body quoted, inner macro unquoted inside raw words");
add("G errors", `wb i [prin 1] extra`, "error", "error",
    "trailing unknown word after complete macro call");

// Regression identity (Marco, 2026-12-25): every unquoted
// shape must group to the identical AST as its quoted form,
// so generated code is unchanged.
let identityFailures = 0;
for (const [shape, quoted, unquoted] of SHAPES) {
    const a = probe(PRELUDE2 + quoted + "\n");
    const b = probe(PRELUDE2 + unquoted + "\n");
    const same = a.ok && b.ok && a.ast === b.ast;
    if (!same) identityFailures++;
    console.log(`${same ? "  " : "!!"} AST identity ${shape}: ` +
        (same ? "identical" : `\n     quoted  : ${a.ast}\n     unquoted: ${b.ast}`));
}

const verbose = Deno.args.includes("--verbose");
const byCat = new Map<string, { n: number; changed: number }>();
let comboFailures = 0;
let flagged = 0;
for (const c of COMBO) {
    const r = probe(PRELUDE2 + c.source + "\n");
    const asRecorded = r.ok === (c.desired === "ok");
    if (!asRecorded) comboFailures++;
    const bucket = byCat.get(c.cat) ?? { n: 0, changed: 0 };
    bucket.n++;
    if (!asRecorded) bucket.changed++;
    byCat.set(c.cat, bucket);
    if (c.flag) flagged++;
    console.log(
        `${asRecorded ? "  " : "!!"} ${c.cat} | ${c.source} | ` +
        `was ${c.today} -> now ${c.desired} | ${c.note}` +
        (c.flag ? `\n     FLAG: ${c.flag}` : ""));
    if (verbose) console.log(`     ast: ${r.ast}`);
}
console.log("\nCombinatorial map by category:");
for (const [cat, b] of byCat) {
    console.log(`  ${cat}: ${b.n} cases` +
        (b.changed ? `, ${b.changed} CHANGED` : ""));
}
console.log(`  total: ${COMBO.length} cases, ${flagged} flagged ` +
    `for Perekk, ${comboFailures} changed from recorded behaviour`);
console.log(`  AST identity: ${SHAPES.length - identityFailures}/${SHAPES.length} shapes identical quoted/unquoted`);

// ---------------------------------------------------------------------
// Multi-parameter postfix operators (2026-12-26, Perekk).
//
// A postfix operator with more than one parameter claims
// values that precede it (`2 1 somma-post`), which the
// arity-balance segmentation used to cut away before
// parseBlock could group by priority: `print 2 1
// somma-post` segmented as [print 2] + [1 somma-post] and
// failed with a misleading "got only 0". Perekk recognised
// the form as a language feature worth having (a DSL can
// read `10 1 5 clamp`), with priority-coherent semantics:
// print is priority 10, a postfix at priority 100 binds
// tighter and claims its operands first. Segmentation now
// looks ahead, gated on a multi-parameter postfix being
// defined, simulating the values available from a
// candidate cut; parseBlock does the grouping as before.
//
// Only the produced AST is asserted here, nothing is
// compiled. The prelude includes lib/core.cazz only (print
// lives there), to keep these cases lean.

const POSTFIX_PRELUDE = `
include "lib/core.cazz"
'somma-post :[postfix priority 100 'a Number 'b Number a + b]
'codice-post :[postfix priority 100 'a Number 'b Number 'c Number a * 100 + b * 10 + c]
'diff-post :[postfix priority 50 'a Number 'b Number a - b]
'diff100-post :[postfix priority 100 'a Number 'b Number a - b]
'clamp :[postfix priority 100 'v Number 'lo Number 'hi Number either v < lo [lo] [either v > hi [hi] [v]]]
'somma-m :[postfix priority 100 'a array Word Number 'b array Word Number '[{a} + {b}]]
'doppio :['n Number n * 2]
'id :['n Number n]
'x 10
'y 3
'z 4
'w 1
`;

type PostfixCase = {
    name: string;
    source: string;
    expect: "ok" | "error";
    // Substring the grouped AST (or the error) must carry.
    includes: string;
    note: string;
    prelude?: string;
};

const POSTFIX_CASES: PostfixCase[] = [
    {
        name: "postfix-2 as print argument",
        source: `print 2 1 somma-post`,
        expect: "ok",
        includes: "(__prin:__prin (group:2 1 somma-post (word:somma-post 2 1)) 2)",
        note: "the original failing case: somma-post at priority 100 " +
            "groups before print (priority 10) captures its result",
    },
    {
        name: "postfix-2 as definition initializer",
        source: `'r 2 1 somma-post`,
        expect: "ok",
        includes: "(lit_word:r (word:somma-post 2 1))",
        note: "the cut after the initializer's first value is held open",
    },
    {
        name: "postfix-2 right of an infix",
        source: `id 10 + 2 1 somma-post`,
        expect: "ok",
        includes: "(word:id (plus:+ 10 (word:somma-post 2 1)))",
        note: "priority 100 binds tighter than + at 80",
    },
    {
        name: "postfix-2 left of an infix",
        source: `id 2 1 somma-post + 10`,
        expect: "ok",
        includes: "(word:id (plus:+ (word:somma-post 2 1) 10))",
        note: "the infix after the postfix applies to its result",
    },
    {
        name: "postfix-3 as print argument",
        source: `print 1 2 3 codice-post`,
        expect: "ok",
        includes: "(word:codice-post 1 2 3)",
        note: "arity 3 claims two values across candidate cuts",
    },
    {
        name: "postfix-3 bracketed",
        source: `id [1 2 3 codice-post]`,
        expect: "ok",
        includes: "(word:codice-post 1 2 3)",
        note: "arity 3 failed even between brackets before the lookahead",
    },
    {
        name: "chained postfix-2",
        source: `id 2 1 somma-post 3 somma-post`,
        expect: "ok",
        includes: "(word:id (word:somma-post (word:somma-post 2 1) 3))",
        note: "the second somma-post claims the first result and the 3; " +
            "parseBlock rewinds to the grouped result to reach it",
    },
    {
        name: "macro postfix-2 in normal context",
        source: `print x y somma-m`,
        expect: "ok",
        includes: "(plus:+ (block:[x] word:x) (block:[y] word:y))",
        note: "capture operands x and y, in order, expanded by the macro",
    },
    {
        name: "postfix-2 inside a prefix call argument",
        source: `id doppio 3 2 somma-post`,
        expect: "ok",
        includes: "(word:id (word:doppio (word:somma-post 3 2)))",
        note: "doppio at priority 10 captures the postfix result, " +
            "as with a one-parameter postfix",
    },
    {
        name: "low-priority postfix, expression operands",
        source: `id x + y z + w diff-post`,
        expect: "ok",
        includes: "(word:diff-post (plus:+ word:x word:y) (plus:+ word:z word:w))",
        note: "diff-post at priority 50 lets the + expressions group first",
    },
    {
        name: "low-priority postfix, infix after it",
        source: `id 10 3 diff-post + 1`,
        expect: "ok",
        includes: "(word:id (plus:+ (word:diff-post 10 3) 1))",
        note: "the operands precede the operator, so a following infix " +
            "applies to the whole postfix result: (10 3 diff-post) + 1",
    },
    {
        name: "mini DSL: clamp",
        source: `print 10 1 5 clamp`,
        expect: "ok",
        includes: "(word:clamp 10 1 5)",
        note: "value, low, high before the word: the DSL reading Perekk wanted",
    },
    {
        name: "statement after a postfix statement",
        source: `print 2 1 somma-post print 3`,
        expect: "ok",
        includes: "(__prin:__prin 3 2)",
        note: "the lookahead holds one cut open, it does not merge statements",
    },
    {
        name: "postfix in the second statement",
        source: `print 2 print 3 4 somma-post`,
        expect: "ok",
        includes: "(word:somma-post 3 4)",
        note: "the first print keeps its 2; the second claims 3 and 4",
    },
    {
        name: "expected error: insufficient operands",
        source: `print 1 somma-post`,
        expect: "error",
        includes: "expects 2 parameters, but got only 1",
        note: "true count, not the old slice artefact 'got only 0'",
    },
    {
        name: "expected error: expression operands at high priority",
        source: `id 2 + 3 10 - 4 diff100-post`,
        expect: "error",
        includes: "expects 2 parameters, but got only 1",
        note: "diff100-post at priority 100 cannot take unbracketed " +
            "expression operands; clear error suggesting brackets, " +
            "where the parser used to crash with a TypeError",
    },
    {
        name: "expected error: use before definition",
        source: `print 2 1 somma-post`,
        expect: "error",
        includes: "unknown word 'somma-post'",
        note: "the gate only recognises definitions already registered " +
            "at the cut point",
        prelude: `include "lib/core.cazz"\n`,
    },
];

let postfixFailures = 0;
for (const c of POSTFIX_CASES) {
    const r = probe((c.prelude ?? POSTFIX_PRELUDE) + c.source + "\n");
    const pass = r.ok === (c.expect === "ok") && r.ast.includes(c.includes);
    if (!pass) postfixFailures++;
    console.log(`${pass ? "  " : "!!"} postfix | ${c.name} | ${c.source} | ${c.note}`);
    if (!pass || verbose) console.log(`     ast: ${r.ast}`);
}
console.log(`  postfix: ${POSTFIX_CASES.length} cases, ` +
    `${POSTFIX_CASES.length - postfixFailures}/${POSTFIX_CASES.length} as recorded`);

// ---------------------------------------------------------------------
// Multi-parameter infix operators (2026-12-26, Perekk).
//
// The parameters on the right of an infix behave like the
// parameters of a prefix function and the operands left of
// a postfix: how much of an argument belongs to the
// operator is governed by relative priority, the same rule
// in all three positions. Segmentation was already fine
// (the infix sits immediately after its left operand, like
// a one-parameter postfix after its operand); what was
// missing is that a middle parameter which did not group
// before the operator -- `1 codice 2 + 100 3` with codice
// at priority 80, or `1 codice doppio 3 4` -- silently
// mis-grouped or gave a misleading signature error on the
// inner call. It is now a clear error pointing at brackets
// or a lower priority, as the postfix already did.
//
// Only the produced AST is asserted here, nothing is
// compiled.

const INFIX_PRELUDE = `
include "lib/core.cazz"
'codice :[infix priority 80 'a Number 'b Number 'c Number a * 10000 + b * 100 + c]
'codice-bassa :[infix priority 70 'a Number 'b Number 'c Number a * 10000 + b * 100 + c]
'codice4 :[infix priority 80 'a Number 'b Number 'c Number 'd Number a * 1000 + b * 100 + c * 10 + d]
'codice-m :[infix priority 80 'a Number 'b array Word Number 'c Number '[{a} * 10000 + {b} * 100 + {c}]]
'tra :[infix priority 60 'v Number 'lo Number 'hi Number either v < lo [0] [either v > hi [0] [1]]]
'doppio :['n Number n * 2]
'id :['n Number n]
'x 10
'y 3
`;

const INFIX_CASES: PostfixCase[] = [
    {
        name: "infix-3 simple operands as print argument",
        source: `print 1 codice 2 3`,
        expect: "ok",
        includes: "(word:codice 1 2 3)",
        note: "simple operands already worked; segmentation keeps " +
            "the sequence open after the left operand",
    },
    {
        name: "infix-3 as definition initializer",
        source: `'r 1 codice 2 3`,
        expect: "ok",
        includes: "(lit_word:r (word:codice 1 2 3))",
        note: "assignment context unchanged",
    },
    {
        name: "infix-3 low priority, expression in middle parameter",
        source: `id 1 codice-bassa x + y 3`,
        expect: "ok",
        includes: "(word:codice-bassa 1 (plus:+ word:x word:y) 3)",
        note: "codice-bassa at priority 70 lets the + at 80 group " +
            "first, as a prefix function's parameter would",
    },
    {
        name: "infix-3 brackets at high priority",
        source: `id 1 codice [2 + 100] 3`,
        expect: "ok",
        includes: "(word:codice 1 (block:[2 + 100] 102) 3)",
        note: "brackets make the middle parameter a grouped value " +
            "at any priority",
    },
    {
        name: "infix-3 macro with capture parameter",
        source: `id 1 codice-m 2 3`,
        expect: "ok",
        includes: "(word:id 10203)",
        note: "the array Word capture in the middle is not an " +
            "ordinary grouped value and keeps its coercion; the " +
            "expansion folds to 10203",
    },
    {
        name: "infix-4 simple operands",
        source: `print 1 codice4 2 3 4`,
        expect: "ok",
        includes: "(word:codice4 1 2 3 4)",
        note: "arity 4 claims three parameters on the right",
    },
    {
        name: "mini DSL: valore tra min max",
        source: `id 5 tra 1 + 2 10`,
        expect: "ok",
        includes: "(word:tra 5 3 10)",
        note: "tra at priority 60 reads as a range check with a " +
            "computed low bound, no brackets needed",
    },
    {
        name: "infix-3 prefix call in final parameter",
        source: `id 1 codice 2 doppio 3`,
        expect: "ok",
        includes: "(word:codice 1 2 (word:doppio 3))",
        note: "the final parameter groups with what follows, as a " +
            "prefix function's last parameter does",
    },
    {
        name: "expected error: expression in middle parameter at priority 80",
        source: `print 1 codice 2 + 100 3`,
        expect: "error",
        includes: "cannot take '+' as parameter 3",
        note: "codice at priority 80 groups before the +; clear " +
            "error suggesting brackets or a lower priority, where " +
            "it used to mis-group silently as b=2, c=102",
    },
    {
        name: "expected error: prefix call in middle parameter",
        source: `print 1 codice doppio 3 4`,
        expect: "error",
        includes: "cannot take 'doppio' as parameter 2",
        note: "doppio at priority 10 does not group before codice " +
            "at 80; clear error instead of the misleading " +
            "doppio() signature error",
    },
    {
        name: "expected error: macro capture, expression without brackets",
        source: `print 1 codice-m 2 + 100 3`,
        expect: "error",
        includes: "cannot take '+' as parameter 3",
        note: "the capture parameter itself is left to coercion, " +
            "but the + landing in the final parameter is refused",
    },
];

let infixFailures = 0;
for (const c of INFIX_CASES) {
    const r = probe(INFIX_PRELUDE + c.source + "\n");
    const pass = r.ok === (c.expect === "ok") && r.ast.includes(c.includes);
    if (!pass) infixFailures++;
    console.log(`${pass ? "  " : "!!"} infix | ${c.name} | ${c.source} | ${c.note}`);
    if (!pass || verbose) console.log(`     ast: ${r.ast}`);
}
console.log(`  infix: ${INFIX_CASES.length} cases, ` +
    `${INFIX_CASES.length - infixFailures}/${INFIX_CASES.length} as recorded`);

// ---------------------------------------------------------------------
// Prefix call as a non-final parameter (2026-12-27, Nicola).
//
// A parameter is a grouped expression, cut by arity
// balance, in every position: `either x < "2" !r [1] [0]`
// failed when Real became a library type, because the
// comparison macro expands to a plain call at the same
// priority as either and either claimed its head token
// alone as the condition (`__d1_real_cmp` undefined, its
// arguments still ungrouped beside it). The same shape
// failed for a plain function call, a prefix macro call
// and an ordinary function's first parameter. Name and
// block captures stay exactly one token, as before.
//
// Only the produced AST is asserted here, nothing is
// compiled.

const PREFIX_PRELUDE = `
include "lib/core.cazz"
'helper :['n Number 'm Number n < m]
'lt10 :['a array Word Number '[helper {a} 10]]
'lt :[infix priority 70 'a array Word Number 'b array Word Number '[helper {a} {b}]]
'f :['b Bool 'n Number either b [n] [0]]
'm :['a array Word Bool 'b Number '[either {a} [{b}] [0]]]
'doppio :['n Number n * 2]
'm3 :['e array Word Number 'b Number '[{e} + {b}]]
'x 5
`;

const PREFIX_CASES: PostfixCase[] = [
    {
        name: "either, infix macro condition unbracketed",
        source: `print either x lt 10 [1] [0]`,
        expect: "ok",
        includes: "word:__d1_helper word:x 10",
        note: "the comparison expansion groups whole as the " +
            "condition, the Real regression in miniature",
    },
    {
        name: "either, plain call condition unbracketed",
        source: `print either helper x 10 [1] [0]`,
        expect: "ok",
        includes: "word:helper word:x 10",
        note: "a function call at the same priority as either " +
            "is the condition, not its head token alone",
    },
    {
        name: "either, prefix macro condition unbracketed",
        source: `print either lt10 x [1] [0]`,
        expect: "ok",
        includes: "word:__d1_helper word:x 10",
        note: "the macro slice expands and regroups before " +
            "either captures it",
    },
    {
        name: "ordinary function, call in first parameter",
        source: `print f helper x 10 7`,
        expect: "ok",
        includes: "(word:helper word:x 10)",
        note: "arity balance cuts helper x 10 as the first " +
            "parameter and 7 as the second",
    },
    {
        name: "typed capture macro, call in capture parameter",
        source: `print m helper x 10 7`,
        expect: "ok",
        includes: "word:helper word:x 10",
        note: "array Word Bool captures the whole expression",
    },
    {
        name: "array Word Number capture, call in capture parameter",
        source: `print m3 doppio x 7`,
        expect: "ok",
        includes: "word:doppio word:x",
        note: "a typed capture is an expression, not a name: " +
            "only Word any is a name by position",
    },
];

let prefixFailures = 0;
for (const c of PREFIX_CASES) {
    const r = probe(PREFIX_PRELUDE + c.source + "\n");
    const pass = r.ok === (c.expect === "ok") && r.ast.includes(c.includes);
    if (!pass) prefixFailures++;
    console.log(`${pass ? "  " : "!!"} prefix | ${c.name} | ${c.source} | ${c.note}`);
    if (!pass || verbose) console.log(`     ast: ${r.ast}`);
}
console.log(`  prefix: ${PREFIX_CASES.length} cases, ` +
    `${PREFIX_CASES.length - prefixFailures}/${PREFIX_CASES.length} as recorded`);

// ---------------------------------------------------------------------
// Signature error message (2026-12-27, Quirino) and
// Word T / folded literal semantics (2026-12-27,
// Perekk: accept and declare).
//
// Word T is exactly one word by design, so an expression
// given to it is refused -- correctly. The defect was the
// message: it named the given signature Array of Word of
// any type, leaking the placeholder, where the produced
// type of the captured expression is known. The message
// now names it; a quoted block, never grouped or typed,
// stays any honestly. Diagnostic only: matching is
// unchanged, the same calls are accepted and refused.
//
// The one apparent exception is declared semantics, not
// an accident: a constant expression folds to a single
// literal while its slice groups (optimize() runs as
// each node is grouped, before the enclosing call's
// signature matching), so shout "a" . "b" reaches the
// Word String parameter as the one literal "ab", exactly
// as [10] is 10. Word T therefore captures one word or a
// literal obtained by compile-time folding; an expression
// with runtime parts is array Word T or Syntax T, and the
// signature error says so naming the produced type.

const SIGNATURE_PRELUDE = PREFIX_PRELUDE + `
'twice :['e Word Number '[ {e} + {e} ]]
'check :['e Word Bool '[either {e} [1] [0]]]
'shout :['s Word String '[print {s} . {s}]]
's "x"
`;

const SIGNATURE_CASES: PostfixCase[] = [
    {
        name: "Word Number given a Number expression",
        source: `print twice doppio x`,
        expect: "error",
        includes: "twice(Array of Word of type number)",
        note: "the produced type is known, the message names it",
    },
    {
        name: "Word Bool given a Bool expression",
        source: `print check x > 1`,
        expect: "error",
        includes: "check(Array of Word of type boolean)",
        note: "generic: not a Number special case",
    },
    {
        name: "Word Number given a quoted block",
        source: `print twice '[doppio x]`,
        expect: "error",
        includes: "twice(Array of Word of any type)",
        note: "quoted elements were never grouped or typed: " +
            "any is honest here",
    },
    {
        name: "Word String given a folded literal",
        source: `shout "a" . "b"`,
        expect: "ok",
        includes: `"abab"`,
        note: "declared: \"a\" . \"b\" folds to the one " +
            "literal \"ab\" before signature matching",
    },
    {
        name: "Word String given a runtime expression",
        source: `shout s . "b"`,
        expect: "error",
        includes: "shout(Array of Word of type string)",
        note: "a variable part does not fold: array Word " +
            "String or Syntax String is the capture",
    },
    {
        name: "Word Number given a folded literal",
        source: `'r twice 1 + 2`,
        expect: "ok",
        includes: "(lit_word:r 6)",
        note: "declared: 1 + 2 folds to 3, one word, " +
            "as [10] is 10",
    },
    {
        name: "Word Bool given a folded literal",
        source: `'r check 1 < 2`,
        expect: "ok",
        includes: "(group:true true)",
        note: "declared: the comparison folds to true " +
            "before matching",
    },
    {
        name: "Word Number given a single word",
        source: `'r twice x`,
        expect: "ok",
        includes: "(plus:+ word:x word:x)",
        note: "the plain one-word capture is unchanged",
    },
];

let signatureFailures = 0;
for (const c of SIGNATURE_CASES) {
    const r = probe(SIGNATURE_PRELUDE + c.source + "\n");
    const pass = r.ok === (c.expect === "ok") && r.ast.includes(c.includes);
    if (!pass) signatureFailures++;
    console.log(`${pass ? "  " : "!!"} signature | ${c.name} | ${c.source} | ${c.note}`);
    if (!pass || verbose) console.log(`     ast: ${r.ast}`);
}
console.log(`  signature: ${SIGNATURE_CASES.length} cases, ` +
    `${SIGNATURE_CASES.length - signatureFailures}/${SIGNATURE_CASES.length} as recorded`);

if (failures + comboFailures + identityFailures + postfixFailures + infixFailures + prefixFailures + signatureFailures > 0) Deno.exit(1);
