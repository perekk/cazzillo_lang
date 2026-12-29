// Zero-page register backend (C64/VCS) and its analyses:
// expression/statement lowering, range analysis, LICM,
// inlining, hot-variable allocation. Imports ./ast.ts
// (shared leaf helpers redistributed there in stage 4)
// and the classic emitter table from ./backend6502.ts
// for classic-entry generation; the classic dispatch is
// reached through the compileNode callback registered
// by the facade, never by importing ../cazz.ts.
// See docs/refactor-plan.md, stages 3, 4 and 5.

import {
    S, areTypesEqual, exit, findSuitableSignature, foreachBinderDef, getLongFromLiteral,
    getNumberFromLiteral, getReturnTypeOfAWord, getWordDefinition, humanReadableType,
    is6502Target, isArrayLikeType, isDefinitionAlias, isMacroSignature, isParameter, isRomArrayType, logError,
    printDescriptorFor, printModeOf, romArrayBytes, romArrayTableFor, sizeOfContextWithMetadata,
    sizeOfValueType,
} from "./ast.ts";
import type {
    ArrayType, Assembly, Context, ForeachInfo, FunctionSignature, Target, Token, TokenType,
    UserType, ValueType, VarDefinitionFunction, VarDefinitionStruct, VarDefinitionValue,
    Vocabulary, ZpInlinePlan, ZpInlineRedirect, ZpInterval, ZpPoolInterval, ZpSeqArray, ZpSeqPtr,
    ZpStaticArray,
} from "./ast.ts";
import { CTX_PAGE, emitters6502, isNewIntegerType, typeContainsNewInteger } from "./backend6502.ts";

// The classic dispatch, registered once by the facade
// (cazz.ts) at module load. The zp backend calls it for
// fallback subtrees and inlined bodies, exactly where it
// used to call compile() directly; threading it as a
// parameter would touch 35 signatures and 175 call
// sites, the same churn the CompilerState object exists
// to avoid. Unregistered use is a programming error.
export type CompileNode = (vocabulary: Vocabulary, ast: Token, target: Target) => Assembly;

let compileNodeImpl: CompileNode | undefined;

export function setCompileNode(fn: CompileNode) {
    compileNodeImpl = fn;
}

function compileNode(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    if (compileNodeImpl === undefined) throw new Error("compileNode not registered");
    return compileNodeImpl(vocabulary, ast, target);
}

// A runtime call for the zp analyses: the signature
// this call selected is a function signature. A mixed
// name's macro signatures expanded away at parse time
// and never reach here as calls, but its function
// signatures are ordinary calls with ordinary
// clobbers, so the name-level isMacro flag (some
// signature expands) must not hide them. With no
// signature selected, a name with any function
// signature counts as a call: conservative for every
// analysis that forbids or falls back on calls.
function zpIsFunctionCall(token: Token): boolean {
    if (token.type !== "word") return false;
    const def = getWordDefinition(token.context, token.txt);
    if (def?.type !== "function") return false;
    const signature = token.functionSignature !== undefined
        && def.signatures.includes(token.functionSignature)
        ? token.functionSignature
        : findSuitableSignature(token.childs, def.signatures);
    return signature === undefined
        ? def.signatures.some(sig => !isMacroSignature(sig))
        : !isMacroSignature(signature);
}


export const ZP_REGISTER_COUNT = 7; // expression temporaries R0..R6
// R6 sits at $92-$93, skipping $90-$91: $91 is STKEY, which
// the KERNAL IRQ writes ($FF when no STOP key) on every jiffy
// tick, so a value held across $91 (the Long division
// remainder pair in R6/R7 did, for ~3000 cycles) is corrupted
// whenever a tick lands inside the loop. Seven temporaries
// instead of eight: an expression needing the eighth register
// falls back to the classic path, correct as before.
export const ZP_HOT_POOL_START = 0x94; // R8
export const ZP_HOT_POOL_SIZE = 12; // R8..R13, $94..$9F
// Second hot-pool interval past the ZPC cache: $AB..$B1 are
// KERNAL tape/RS232 pointers, unused unless tape or serial I/O
// runs (the $94..$9F serial bytes and $A3..$AA tape pointers
// above are already used on the same basis). Function
// parameter slots compete for the same pool: a parameter is
// written at every call and read in the body, so a function
// called from a loop makes its parameters hot even though the
// body itself is not lexically inside the loop (see the call
// score propagation in analyzeAllocation). The second
// interval is reserved for slots containing a parameter, so
// widening the pool for parameters never moves a hot local
// or global that the first interval already placed: programs
// without hot parameters generate the same code as before,
// and parameter slots that overflow the second interval
// compete for the first like any other candidate. The default
// pool since the tape/serial expansion (see zpPoolIntervals)
// adds the pure tape/RS232 intervals $B2-$B6, $BD-$BF and
// $F7-$FA as parameter-only space: parameter priority is the
// point of the expansion. Non-parameter candidates overflow
// into it only in a second pass, into bytes no parameter
// candidate claimed, so no first-pass placement ever moves:
// an earlier overflow that competed in the first pass moved
// placements and regressed plasma200 (+2/+3 jiffy) and
// sort100 (+13/+15) by layout, while the leftover-only pass
// keeps every control at baseline and still places AES's
// four unplaced hot globals (pool 14 -> 22 of 31 bytes,
// .prg -160, AES +3 jiffy by code-layout shift). $B7-$BC
// (filename/device) and $C1-$C4 (I/O start) stay out of the
// default by decision, $C0 is maintained by the keyboard IRQ,
// $C5-$F6 is keyboard/screen-editor state the IRQ writes, and
// $FB-$FE stays free user space; --zp-pool can claim any of
// them explicitly. Total default budget is 12 + 7 + 5 + 3 + 4
// = 31 bytes; candidates that do not fit keep their fixed
// absolute slot, exactly as before.
export const ZP_HOT_POOL2_START = 0xab;
export const ZP_HOT_POOL2_SIZE = 7; // $AB..$B1
export const ZP_HOT_SCORE_THRESHOLD = 10; // at least one access inside a loop
export function zpPoolIntervals(): ZpPoolInterval[] {
    if (S.zpPoolConfigured !== undefined) return S.zpPoolConfigured;
    if (S.compileTarget === "vcs") return [
        // VCS RAM map ($80-$FF): $80-$93 TOS/NOS/R0-R6/AUX,
        // $94-$9F general hot pool, $A0-$B1 scratch/ZPC,
        // $B2-$C1 parameter pool, $C2-$D1 absolute slots,
        // $D2-$DD BSS spill/static, $DE-$E7 classic data
        // stack, $E8-$FF hardware stack.
        { start: 0x94, end: 0xa0, kind: "general" },
        { start: 0xb2, end: 0xc2, kind: "parameterOnly" },
    ];
    return [
        { start: ZP_HOT_POOL_START, end: ZP_HOT_POOL_START + ZP_HOT_POOL_SIZE, kind: "general" },
        { start: ZP_HOT_POOL2_START, end: ZP_HOT_POOL2_START + ZP_HOT_POOL2_SIZE, kind: "parameterOnly" },
        // Pure tape/RS232 intervals: $B2-$B3 datasette buffer
        // pointer, $B4-$B6 RS232-out/tape counters, $BD-$BF
        // RS232 parity/tape block/serial word buffer, $F7-$FA
        // RS232 buffer pointers. Occupying them breaks tape and
        // RS232 I/O, which Cazzillo does not use; nothing here is
        // touched by the KERNAL IRQ (unlike $C0 and $C5-$F6).
        { start: 0xb2, end: 0xb7, kind: "parameterOnly" },
        { start: 0xbd, end: 0xc0, kind: "parameterOnly" },
        { start: 0xf7, end: 0xfb, kind: "parameterOnly" },
    ];
}
export function zpPoolBytes(): number {
    return zpPoolIntervals().reduce((sum, i) => sum + (i.end - i.start), 0);
}
export function zpPoolDescribe(): string {
    const hex = (n: number) => "$" + n.toString(16).toUpperCase().padStart(2, "0");
    return zpPoolIntervals()
        .map(i => `${hex(i.start)}-${hex(i.end - 1)}${i.kind === "general" ? "" : i.kind === "parameterOnly" ? " (parameters only)" : " (parameters preferred)"}`)
        .join(" plus ");
}
// Zero page the pool may never claim: $00-$01 processor port,
// $70-$93 runtime scratch/TOS/NOS/R0-R6, $A0-$AA jiffy clock and
// ZPC pointer cache. Everything else is the user's responsibility:
// declaring an interval over BASIC/KERNAL workspace is exactly the
// point of the flag, and the compiler cannot know what else the
// program coexists with.
export const ZP_POOL_RESERVED: Array<[number, number, string]> = [
    [0x00, 0x02, "processor port"],
    [0x70, 0x94, "runtime scratch/TOS/NOS/R0-R6"],
    [0xa0, 0xab, "jiffy clock/ZPC pointer cache"],
];
export function parseZpPoolAddress(txt: string): number | undefined {
    let value: number;
    if (/^\$[0-9a-fA-F]+$/.test(txt)) value = parseInt(txt.slice(1), 16);
    else if (/^0[xX][0-9a-fA-F]+$/.test(txt)) value = parseInt(txt.slice(2), 16);
    else if (/^[0-9]+$/.test(txt)) value = parseInt(txt, 10);
    else return undefined;
    return value;
}
// Parse and validate --zp-pool/--zp-pool-param specs ("START-END",
// both inclusive, $hex, 0xhex or decimal). Throws Error with a clear
// message on any invalid input; callers turn it into their error form.
export function configureZpPool(generalSpecs: string[], parameterSpecs: string[]): void {
    if (generalSpecs.length === 0 && parameterSpecs.length === 0) {
        S.zpPoolConfigured = undefined;
        return;
    }
    const hex = (n: number) => "$" + n.toString(16).toUpperCase().padStart(2, "0");
    const parse = (spec: string, kind: ZpPoolInterval["kind"]): ZpPoolInterval => {
        const parts = spec.split("-");
        const start = parts.length === 2 ? parseZpPoolAddress(parts[0].trim()) : undefined;
        const endIncl = parts.length === 2 ? parseZpPoolAddress(parts[1].trim()) : undefined;
        if (start === undefined || endIncl === undefined) {
            throw new Error(`invalid zero-page pool interval '${spec}': expected START-END with $hex, 0xhex or decimal addresses, e.g. --zp-pool=$B2-$C1`);
        }
        if (start > 0xff || endIncl > 0xff) {
            throw new Error(`zero-page pool interval '${spec}' is outside zero page ($00-$FF)`);
        }
        if (endIncl < start) {
            throw new Error(`zero-page pool interval '${spec}' ends before it starts`);
        }
        const reserved = S.compileTarget === "vcs"
            ? [[0x00, 0x94, "TIA registers/TOS/NOS/R0-R6/AUX"], [0xa0, 0xb2, "runtime scratch/ZPC cache"], [0xc2, 0x100, "absolute slots/BSS/stacks"]] as Array<[number, number, string]>
            : ZP_POOL_RESERVED;
        for (const [rStart, rEnd, what] of reserved) {
            if (start < rEnd && endIncl + 1 > rStart) {
                throw new Error(`zero-page pool interval '${spec}' overlaps ${hex(rStart)}-${hex(rEnd - 1)} (${what}), which the compiler reserves`);
            }
        }
        return { start, end: endIncl + 1, kind };
    };
    const intervals = [
        ...generalSpecs.map(spec => parse(spec, "general")),
        ...parameterSpecs.map(spec => parse(spec, "parameterPreferred")),
    ];
    for (let i = 0; i < intervals.length; i++) {
        for (let j = i + 1; j < intervals.length; j++) {
            const a = intervals[i], b = intervals[j];
            if (a.start < b.end && b.start < a.end) {
                throw new Error(`zero-page pool intervals ${hex(a.start)}-${hex(a.end - 1)} and ${hex(b.start)}-${hex(b.end - 1)} overlap`);
            }
        }
    }
    const total = intervals.reduce((sum, i) => sum + (i.end - i.start), 0);
    if (total < 2) {
        throw new Error(`zero-page pool of ${total} byte(s) is too small: declare at least 2 bytes (one Number slot)`);
    }
    S.zpPoolConfigured = intervals;
}

// Stage-1 integers: SNumber is a 16-bit register value
// exactly like Number -- the same bits in the same slot --
// with signed lowering where the interpretation differs
// (relational comparisons, arithmetic shr, truncating
// div/mod, sign extension to Long, signed print). SByte
// rides the same register sign-extended from its one-byte
// slot, wrapping at eight bits; SLong rides the Long
// register pair with signed compare/shift/div/print. The
// 64-bit types (2Long/S2Long) ride four registers
// R<reg>..R<reg+3>: variables, constants, casts,
// binary helpers, comparisons, shift/bnot/not, inc/dec,
// assignment, print and the whole call boundary.
// Composites (arrays, struct fields, foreach) still
// fall back whole under the declared category. A form
// not cover (a wider signed promotion, a composite the
// register path cannot take) likewise falls back whole
// through its own register-need proof, never partially.
// Does this type mention a stage-1 integer other than
// SNumber anywhere inside it (array element, struct
// field, word/addr payload)? Struct fields are walked
// with a visited set, as in typeContainsNewInteger.
export function zpTypeContainsUnsupportedNewInteger(
    context: Context | undefined, type: ValueType | undefined,
    seen: Set<string> = new Set(),
): boolean {
    if (type === undefined || type === "snumber" || type === "sbyte" || type === "slong") return false;
    if (isNewIntegerType(type)) return true;
    if (typeof type === "string") return false;
    if (type[0] === "array" || type[0] === "romarray"
        || type[0] === "addr" || type[0] === "word") {
        return zpTypeContainsUnsupportedNewInteger(
            context, type[1] as ValueType, seen);
    }
    if (type[0] === "usertype") {
        if (seen.has(type[1]) || context === undefined) return false;
        seen.add(type[1]);
        const def = getWordDefinition(context, type[1]);
        if (def?.type !== "struct") return false;
        return def.elements.some(element =>
            zpTypeContainsUnsupportedNewInteger(context, element.type, seen));
    }
    return false;
}

// A comparison whose promoted type is SNumber: one side
// is SNumber and the other is at most rank 2 (Byte zero
// extends, Number reinterprets, a literal adapts). A
// wider operand promotes to SLong/S2Long instead, which
// has no zp form; zpExprRegistersNeeded refuses those.
export function zpIsSignedType(type: ValueType | undefined): boolean {
    return type === "sbyte" || type === "snumber" || type === "slong";
}
export function zpIsWide32Type(type: ValueType | undefined): boolean {
    return type === "long" || type === "slong";
}
export function zpIsSignedCompare(ast: Token): boolean {
    if (ast.childs.length !== 2) return false;
    const rank = (t: ValueType | undefined) =>
        t === "byte" || t === "sbyte" || t === "bool" ? 1
        : t === "number" || t === "snumber" ? 2
        : t === "long" || t === "slong" ? 3 : 4;
    return (zpIsSignedType(ast.childs[0].out)
            || zpIsSignedType(ast.childs[1].out))
        && rank(ast.childs[0].out) <= 3
        && rank(ast.childs[1].out) <= 3;
}
const zpNewIntegerCache = new WeakMap<Token, boolean>();
export function zpTokenContainsNewInteger(ast: Token): boolean {
    const cached = zpNewIntegerCache.get(ast);
    if (cached !== undefined) return cached;
    // Provisional false breaks any token cycle; the real
    // answer replaces it below.
    zpNewIntegerCache.set(ast, false);
    let found = false;
    if (ast.type !== "ref_block" && ast.type !== "word_block") {
        if ((isNewIntegerType(ast.out) && ast.out !== "snumber" && ast.out !== "sbyte" && ast.out !== "slong")
            || (isNewIntegerType(ast.internalValueType)
                && ast.internalValueType !== "snumber" && ast.internalValueType !== "sbyte" && ast.internalValueType !== "slong")
            || zpTypeContainsUnsupportedNewInteger(ast.context, ast.out)
            || zpTypeContainsUnsupportedNewInteger(
                ast.context, ast.internalValueType)
            || ast.type === "2long"
            || ast.type === "s2long"
            || ast.type === "cast_2long"
            || ast.type === "cast_s2long") {
            found = true;
        } else if (ast.type === "word" || ast.type === "set_word"
            || ast.type === "lit_word" || ast.type === "inc"
            || ast.type === "dec") {
            const nameToken = ast.type === "inc" || ast.type === "dec"
                ? ast.childs[0] : ast;
            if (nameToken !== undefined) {
                const def = getWordDefinition(nameToken.context, nameToken.txt);
                if (def?.type === "value"
                    && zpTypeContainsUnsupportedNewInteger(nameToken.context, def.internalType)) {
                    found = true;
                } else if (def?.type === "function"
                    && ast.functionSignature !== undefined
                    && (zpTypeContainsUnsupportedNewInteger(ast.context, ast.functionSignature.out)
                        || ast.functionSignature.ins.some(t =>
                            zpTypeContainsUnsupportedNewInteger(ast.context, t)))) {
                    found = true;
                }
            }
        }
        if (!found && ast.type === "foreach" && ast.foreachInfo !== undefined
            && (zpTypeContainsUnsupportedNewInteger(ast.context, ast.foreachInfo.elementType)
                || zpTypeContainsUnsupportedNewInteger(ast.context, ast.foreachInfo.iterableType))) {
            found = true;
        }
        if (!found) {
            found = ast.childs.some(child => zpTokenContainsNewInteger(child));
        }
    }
    zpNewIntegerCache.set(ast, found);
    return found;
}

export function zpFallbackCategory(ast: Token): string | undefined {
    const statementTypes = new Set([
        "set_word", "lit_word", "change", "poke", "inc", "dec", "__prin",
        "set_arrow", "if", "while", "either", "foreach", "return",
        "emit",
    ]);
    const isVoidCall = ast.type === "word" && ast.out === "void";
    // A function body's final expression is a fallback site
    // too when it reaches compile() classic (pair/record
    // results the register path cannot take yet).
    const isFinalExpr = ast.parent?.type === "ref_block"
        && ast.out !== undefined && ast.out !== "void"
        && !isParameter(ast);
    if (!statementTypes.has(ast.type) && !isVoidCall && !isFinalExpr) {
        return undefined;
    }
    if (ast.type === "lit_word"
        && (isParameter(ast) || ast.childs[0]?.type === "ref_block")) {
        return undefined;
    }
    if (zpTokenContainsNewInteger(ast)) {
        return "signed-or-2long-classic-fallback";
    }
    // A statement calling a recursive function falls back
    // to the classic path, where the self call saves and
    // restores the function's fixed slots.
    let hasRecursiveCall = false;
    const scanRecursive = (token: Token) => {
        if (token.type === "ref_block" || token.type === "word_block") return;
        if (token.type === "word"
            && token.functionSignature?.recursive === true
            && !S.zpRecursiveFrameSignatures.has(token.functionSignature)) {
            hasRecursiveCall = true;
        }
        for (const child of token.childs) scanRecursive(child);
    };
    scanRecursive(ast);
    if (hasRecursiveCall) return "recursive-call";
    let hasRecord = false;
    let hasArrayStruct = false;
    let hasPair = false;
    const scan = (token: Token) => {
        if (token.type === "ref_block" || token.type === "word_block") return;
        if (token.type === "new" || token.type === "record") hasRecord = true;
        if (token.type === "array_block" || token.type === "str_join"
            || (token.type === "array" && token.childs.length === 2)) {
            hasPair = true;
        }
        if ((token.type === "at" || token.type === "change")
            && token.childs[0] !== undefined) {
            const arrayType = getReturnTypeOfAWord(token.childs[0]);
            if (Array.isArray(arrayType) && arrayType[0] === "array"
                && zpIsStructType(arrayType[1])) hasArrayStruct = true;
        }
        if (token.type === "foreach"
            && zpIsStructType(token.foreachInfo?.elementType)) {
            hasArrayStruct = true;
        }
        for (const child of token.childs) scan(child);
    };
    scan(ast);
    if (hasRecord) return "record-construction";
    if (ast.type === "__prin") {
        const valueType = getReturnTypeOfAWord(ast.childs[0]);
        return valueType === "string" || Array.isArray(valueType)
            ? "print-composite-or-string"
            : "unsupported-or-register-pressure";
    }
    if (hasArrayStruct) return "array-struct";
    if (ast.type === "return") {
        return hasPair || zpIsPairType(ast.childs[0]?.out)
            ? "pair-return" : "early-return";
    }
    if (hasPair) return "pair-expression";
    if (ast.type === "if" || ast.type === "while" || ast.type === "either") {
        const condition = ast.childs[0];
        return condition !== undefined && !zpIsPureExpr(condition)
            ? "impure-condition" : "branch-or-loop-fallback";
    }
    if (ast.type === "foreach") return "foreach-fallback";
    return "unsupported-or-register-pressure";
}

export function recordZpFallback(ast: Token) {
    if (!S.zpFallbackReportEnabled) return;
    const category = zpFallbackCategory(ast);
    if (category === undefined) return;
    const form = `${ast.type} ${ast.txt}`.trim().replace(/\s+/g, " ");
    const key = `${category}|${ast.loc.filename}|${ast.loc.row}|${ast.loc.col}|${form}`;
    const existing = S.zpFallbackEntries.get(key);
    if (existing !== undefined) {
        existing.count++;
        return;
    }
    S.zpFallbackEntries.set(key, {
        category, filename: ast.loc.filename, row: ast.loc.row,
        col: ast.loc.col, form, count: 1,
    });
}

export function zpFallbackReportText(): string {
    const entries = [...S.zpFallbackEntries.values()].sort((a, b) =>
        a.filename.localeCompare(b.filename) || a.row - b.row
        || a.col - b.col || a.category.localeCompare(b.category));
    const byCategory = new Map<string, number>();
    let total = 0;
    for (const entry of entries) {
        byCategory.set(entry.category,
            (byCategory.get(entry.category) ?? 0) + entry.count);
        total += entry.count;
    }
    const lines = [
        `zp fallback report: ${total} emitted fallback occurrence(s), ${entries.length} site(s)`,
    ];
    for (const [category, count] of [...byCategory.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
        lines.push(`  ${category}: ${count}`);
    }
    for (const entry of entries) {
        lines.push(`${entry.filename}:${entry.row}:${entry.col} ${entry.category} ${entry.form}`
            + (entry.count > 1 ? ` x${entry.count}` : ""));
    }
    return lines.join("\n");
}

export function foreachHiddenDef(token: Token, name: string): VarDefinitionValue {
    const def = token.context?.varsDefinition[name];
    if (def === undefined || def.type !== "value") {
        logError(token.loc, `foreach hidden variable '${name}' is not defined, compiler error`);
        exit();
    }
    return def;
}

// Element size in bytes on the c64. Every element type is a power
// of two (byte/bool 1, number/addr/struct-as-address 2,
// string/array/word pair 4), so length scaling is a shift.
export function foreachElementSize(token: Token, info: ForeachInfo): number {
    if (info.iterableType === "string") return 1;
    return sizeOfValueType(token.context!, info.elementType, "c64", true, 1);
}

export function labelNumbering(code: Assembly) {
    // LABEL NUMBERING, EACH @ found in instructions is changed to labelIndex
    for (let i = 0; i < code.length; i++) {
        code[i] = code[i].replace("@", String(S.labelIndex));
    }
    S.labelIndex++;
}

// --- Zero-page register expression path (experimental) ---
// Supported so far: numeric/byte literals, scalar variables at a
// fixed address (the WORD_ADDRESSING_SCHEME = "FIXED" allocation),
// plus, minus, division/modulo by a power-of-two literal and
// comparisons of supported sub-expressions, at/change on
// fixed-address arrays of number/byte and poke/peek, consumed by
// print/prin, by assignment to a fixed-address scalar variable and
// as if/while conditions, where a comparison condition branches
// straight from the three-way compare without materialising the
// boolean. Loop bodies compile through the same machinery, so
// nested loops, assignments, if and inc (already a direct INC in
// memory in the classic code) stay off the data stack. The result
// of an expression compiled with compileExprToZpRegister ends up in
// the given virtual register; sub-expressions use the following
// ones, so the number of registers needed is known at compile time.
//
// Byte arithmetic: byte op byte is a byte, wrapping modulo 256,
// with no promotion to number (that is what the !n cast is for).
// When both operands are byte, plus/minus/comparisons and div/mod
// by a power of two are generated on the low byte alone; the high
// byte of the register is kept zero, so every register result is
// zero-extended and consumers (print, a number context through !n,
// an at index) never need to know. Byte with number promotes to
// number and uses the 16-bit forms; comparisons byte/number
// promote likewise. Assigning a byte expression to a number
// variable still needs the explicit !n cast, as in the classic
// path; assigning a number to a byte variable truncates. An at/
// change index may be byte: it fits in Y by construction, so the
// access is LDA/STA (base),Y with no element-address computation
// (for number elements the doubled offset carries into the base
// page from index 128 on).

// A scalar variable the register path can load and store directly:
// a value (not a function or struct) of type number or byte, whose
// fixed address is already assigned. Returns undefined for anything
// else, so the caller falls back to the stack based generation.
// The active inline parameter redirect for a word read, if
// any: the parameter definition the word resolves to is
// mapped by an enclosing inline frame to the argument
// variable definition or literal it was called with. A
// variable redirect may itself name a parameter of an outer
// inline frame (chain f -> g -> h, each level forwarding its
// own parameter), so resolution walks the frame stack until
// it reaches a plain variable or a literal. Only reads
// redirect: a set_word/lit_word token naming the parameter
// still addresses the parameter slot itself.
export function zpInlineRedirectFor(ast: Token): ZpInlineRedirect | undefined {
    if (ast.type !== "word" || ast.childs.length !== 0) return undefined;
    let def = getWordDefinition(ast.context, ast.txt);
    if (def?.type !== "value") return undefined;
    for (let depth = 0; depth < 32; depth++) {
        let redirect: ZpInlineRedirect | undefined;
        for (let i = S.zpInlineStack.length - 1; i >= 0; i--) {
            redirect = S.zpInlineStack[i].redirects.get(def);
            if (redirect !== undefined) break;
        }
        if (redirect === undefined) {
            return depth === 0 ? undefined : { kind: "var", def };
        }
        if (redirect.kind === "literal") return redirect;
        def = redirect.def;
    }
    return undefined;
}

export function zpScalarVariable(ast: Token): { address: number, size: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (varDef.internalType !== "number" && varDef.internalType !== "snumber" && varDef.internalType !== "byte" && varDef.internalType !== "sbyte" && varDef.internalType !== "bool") return undefined;
    // For a read, the token type must match the stored type, so the
    // load below mirrors getAsmForGetWordFixed exactly.
    if (ast.type === "word" && ast.out !== varDef.internalType) return undefined;
    const redirect = zpInlineRedirectFor(ast);
    if (redirect !== undefined) {
        return redirect.kind === "var"
            ? { address: redirect.def.address, size: varDef.internalType === "number" || varDef.internalType === "snumber" ? 2 : 1 }
            : undefined;
    }
    return { address: varDef.address, size: varDef.internalType === "number" || varDef.internalType === "snumber" ? 2 : 1 };
}

// A scalar variable already living in zero page (a hot-pool
// slot): it can be used directly as a 6502 zero-page operand
// (ADC/CMP/LDY address, STA (address),Y for a number pointer)
// instead of being copied into an expression register first.
// The read still happens at the same point in evaluation order:
// the direct operand is only used where the copy into R<reg+1>
// would have happened, after the left operand is evaluated.
export function zpDirectScalar(ast: Token): { address: number, size: number } | undefined {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    if (token.type !== "word") return undefined;
    if (zpIsXIndex(token)) return undefined;
    const variable = zpScalarVariable(token);
    if (variable === undefined || variable.address >= 256) return undefined;
    // An SByte slot is one byte but its register value is
    // sign-extended: a direct operand would zero-extend.
    if (token.out === "sbyte") return undefined;
    return variable;
}

// A hot Number pointer plus a literal byte offset,
// `poke ptr + 8 value` / `peek ptr + 8`: the offset is
// exactly the 6502 indirect-indexed Y, so the address
// needs no 16-bit add and no TOS pointer copy, just
// LDY #k / STA (ptr),Y. The literal side has no
// evaluation to preserve; the pointer variable is read
// by the indirect instruction itself, after the value
// expression, matching the general poke order.
export function zpPointerOffset(
    ast: Token,
): { address: number, offset: number } | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "plus" || token.childs.length !== 2) return undefined;
    if (token.out !== "number") return undefined;
    for (const side of [0, 1]) {
        const direct = zpDirectScalar(token.childs[side]);
        const offset = zpConstantLiteral(token.childs[1 - side]);
        if (direct !== undefined && direct.size === 2
            && offset !== undefined && offset <= 255) {
            return { address: direct.address, offset };
        }
    }
    return undefined;
}

// A Long variable the register path can load and store
// directly: a value of type Long at a fixed address, four
// contiguous little-endian bytes. In expression registers a
// Long occupies a register pair: low 16 bits in R<reg>, high
// 16 bits in R<reg+1> (each register is itself two zero-page
// bytes), so a Long result at the top level lands in R0/R1.
// zpScalarVariable is deliberately not widened to Long: its
// many call sites read size 2 as Number and size 1 as Byte,
// so Long gets these explicit helpers and every form that
// cannot take a 4-byte operand gates on them and falls back
// to the classic stack path instead of reading a Long slot
// as a narrow scalar.
export function zpLongVariable(ast: Token): { address: number, size: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (!zpIsWide32Type(varDef.internalType)) return undefined;
    if (ast.type === "word" && !zpIsWide32Type(ast.out)) return undefined;
    const redirect = zpInlineRedirectFor(ast);
    if (redirect !== undefined) {
        return redirect.kind === "var"
            ? { address: redirect.def.address, size: 4 }
            : undefined;
    }
    return { address: varDef.address, size: 4 };
}

// A Long variable already living in zero page (a hot-pool
// slot): its four bytes can be direct 6502 zero-page
// operands (ADC/CMP/EOR address+k) instead of a copy into a
// register pair first, read at the same point in evaluation
// order as the copy would happen.
export function zpDirectLong(ast: Token): { address: number, size: number } | undefined {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    if (token.type !== "word") return undefined;
    if (zpIsXIndex(token)) return undefined;
    const variable = zpLongVariable(token);
    if (variable === undefined || variable.address >= 256) return undefined;
    return variable;
}

// Any scalar variable slot with its true byte size (Byte or
// Bool 1, Number 2, Long 4), for range/overlap analysis: a
// write to a Long slot must invalidate a cached narrow
// operand it overlaps by slot sharing, and vice versa.
export function zpWideScalarVariable(ast: Token): { address: number, size: number } | undefined {
    return zpScalarVariable(ast) ?? zpLongVariable(ast);
}

// The exact compile-time value of a Long-typed constant
// expression, or of a narrow constant widened to Long, as a
// JS number in 0..4294967295 (exact in a double). Covers a
// folded Long literal, a literal under !l (70000 !l,
// -1 !l), a narrow literal widened by a mixed operation, a
// cast down from a Long constant, and an inlined Long
// parameter redirected to the literal argument it was called
// with. Anything else is not a constant here.
export function zpLongConstant(ast: Token): number | undefined {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    const redirect = zpInlineRedirectFor(token);
    if (redirect?.kind === "literal") return redirect.value >>> 0;
    if (token.type === "cast_long" && token.childs.length === 1) {
        const child = zpUnwrapExpr(token.childs[0]);
        if (child.type === "literal"
            && (child.out === "number" || child.out === "byte" || child.out === "bool")) {
            return child.out === "bool"
                ? (child.txt === "true" ? 1 : 0)
                : getLongFromLiteral(child.txt);
        }
        return zpLongConstant(token.childs[0]);
    }
    if (token.type === "cast_sbyte" && token.childs.length === 1) {
        const inner = zpLongConstant(token.childs[0]);
        if (inner === undefined) return undefined;
        const bits = inner & 255;
        return bits >= 128 ? bits + 0xFFFFFF00 : bits;
    }
    if (token.type === "cast_slong" && token.childs.length === 1) {
        return zpLongConstant(token.childs[0]);
    }
    if (token.type === "cast_snumber" && token.childs.length === 1) {
        // Truncate to 16 bits, then sign-extend: the Long
        // reading of an SNumber constant.
        const inner = zpLongConstant(token.childs[0]);
        if (inner === undefined) return undefined;
        const bits = inner & 65535;
        return bits >= 32768 ? bits + 0xFFFF0000 : bits;
    }
    if (token.type === "cast_byte" && token.childs.length === 1) {
        const inner = zpLongConstant(token.childs[0]);
        return inner === undefined ? undefined : inner & 255;
    }
    if (token.type === "cast_number" && token.childs.length === 1) {
        const inner = zpLongConstant(token.childs[0]);
        return inner === undefined ? undefined : inner & 65535;
    }
    if (token.type !== "literal") return undefined;
    if (token.out === "long") return getLongFromLiteral(token.txt);
    if (token.out === "bool") return token.txt === "true" ? 1 : 0;
    if (token.out === "byte") return getNumberFromLiteral(token.txt) & 255;
    if (token.out === "number") return getNumberFromLiteral(token.txt) & 65535;
    if (token.out === "snumber") {
        const bits = getNumberFromLiteral(token.txt) & 65535;
        return bits >= 32768 ? bits + 0xFFFF0000 : bits;
    }
    if (token.out === "sbyte") {
        const bits = getNumberFromLiteral(token.txt) & 255;
        return bits >= 128 ? bits + 0xFFFFFF00 : bits;
    }
    if (token.out === "slong") return getLongFromLiteral(token.txt);
    return undefined;
}

// The four little-endian bytes of a Long value.
export function zpLongBytes(value: number): number[] {
    return [value & 255, (value >>> 8) & 255,
        (value >>> 16) & 255, (value >>> 24) & 255];
}

// The four byte references of the Long register pair at
// R<reg>/R<reg+1>, little-endian.
export function zpLongRegBytes(reg: number): string[] {
    return [`R${reg}`, `R${reg}+1`, `R${reg + 1}`, `R${reg + 1}+1`];
}

// An array variable the register path can index directly: a value
// of type array of number/byte/long at a fixed address. A Long
// element is four bytes; the generic at/change forms and the
// byte-index page-advance form take it, while the sequential,
// strided, derived, compare-swap and foreach-fast forms gate
// element size 4 out explicitly and keep the plain form. The fixed slot
// holds the data pointer at address, address+1 and the length at
// address+2, address+3 (see getAsmForGetWordFixed, size 4 case:
// length pushed first, then address). A consumer that wants only
// an element never materialises the length+address pair: it loads
// the data pointer alone. Anything else falls back to the stack.
export function zpArrayVariable(ast: Token): { address: number, elementSize: number, defToken: Token } | undefined {
    if (ast.type !== "word" || ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    const internalType = varDef.internalType;
    if (!isArrayLikeType(internalType)) return undefined;
    const elementType = internalType[1];
    if (elementType !== "number" && elementType !== "byte" && elementType !== "sbyte"
        && elementType !== "long" && elementType !== "slong"
        && elementType !== "snumber") return undefined;
    const redirect = zpInlineRedirectFor(ast);
    const address = redirect?.kind === "var" ? redirect.def.address : varDef.address;
    return { address, elementSize: zpIsWide32Type(elementType) ? 4 : elementType === "byte" || elementType === "sbyte" ? 1 : 2, defToken: varDef.token };
}

// An array variable whose elements are struct record
// addresses (two bytes each, like a number element). Kept
// separate from zpArrayVariable: its many callers assume a
// scalar element they can load/store/truncate, while a struct
// element is an address that only struct consumers may take.
export function zpStructArrayVariable(ast: Token):
    { address: number, elementType: ValueType, defToken: Token } | undefined {
    if (ast.type !== "word" || ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    const internalType = varDef.internalType;
    if (typeof internalType === "string" || internalType[0] !== "array") return undefined;
    const elementType = internalType[1];
    if (!zpIsStructType(elementType)) return undefined;
    const redirect = zpInlineRedirectFor(ast);
    const address = redirect?.kind === "var" ? redirect.def.address : varDef.address;
    return { address, elementType, defToken: varDef.token };
}

// An array variable whose elements are pairs (strings or
// nested arrays, four bytes each): element access loads the
// address+length pair straight into two registers.
export function zpPairArrayVariable(ast: Token):
    { address: number, elementType: ValueType, defToken: Token } | undefined {
    if (ast.type !== "word" || ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    const internalType = varDef.internalType;
    if (typeof internalType === "string" || internalType[0] !== "array") return undefined;
    const elementType = internalType[1];
    if (!zpIsPairType(elementType)) return undefined;
    const redirect = zpInlineRedirectFor(ast);
    const address = redirect?.kind === "var" ? redirect.def.address : varDef.address;
    return { address, elementType, defToken: varDef.token };
}

// String and array values are address+length pairs. The fixed
// slot layout is the same for both: data address at address,
// address+1, length at address+2, address+3 (the classic stack
// convention pushes length first, then address, so popping stores
// address first). String space is allocated and never returned
// and a function result is stored in a variable and stays there,
// so there is no ownership or lifetime to negotiate: the pair is
// only transport. In registers a pair occupies two consecutive
// virtual registers, address in R<reg>, length in R<reg+1>.
export function zpIsPairType(t: ValueType | undefined): boolean {
    return t === "string" || isArrayLikeType(t);
}

export function zpPairVariable(ast: Token): { address: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (!zpIsPairType(varDef.internalType)) return undefined;
    if (ast.type === "word" && (ast.out === undefined || !areTypesEqual(ast.out, varDef.internalType))) return undefined;
    const redirect = zpInlineRedirectFor(ast);
    return { address: redirect?.kind === "var" ? redirect.def.address : varDef.address };
}

// A struct value is the address of its record: one 16-bit word,
// in a fixed slot like a number. In registers it occupies one
// virtual register, exactly like a scalar, so struct parameters
// and results travel the same path as numbers; field access
// dereferences the address in the register through TOS.
export function zpIsStructType(t: ValueType | undefined): boolean {
    return Array.isArray(t) && t[0] === "usertype";
}

export function zpStructVariable(ast: Token): { address: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (!zpIsStructType(varDef.internalType)) return undefined;
    if (ast.type === "word" && (ast.out === undefined || !areTypesEqual(ast.out, varDef.internalType))) return undefined;
    const redirect = zpInlineRedirectFor(ast);
    return { address: redirect?.kind === "var" ? redirect.def.address : varDef.address };
}

// Field of a struct expression: p -> x. Returns the byte offset
// of the field in the record and its type, mirroring the classic
// arrow layout (sizeOfValueType with struct-as-address). Fields
// past the 6502 indirect-index range add the offset to the
// record address in TOS instead (zpFieldPointerAsm).
export function zpStructField(ast: Token): { offset: number, type: ValueType } | undefined {
    if (ast.type !== "arrow" && ast.type !== "set_arrow") return undefined;
    const structChild = ast.childs[0];
    if (!zpIsStructType(structChild.out)) return undefined;
    const structName = (structChild.out as UserType)[1];
    const structDef = getWordDefinition(structChild.context, structName);
    if (structDef?.type !== "struct") return undefined;
    const componentName = ast.childs[1].txt;
    let offset = 0;
    for (const element of structDef.elements) {
        if (element.name === componentName) {
            const type = element.def.internalType;
            return { offset, type };
        }
        offset += sizeOfValueType(ast.context!, element.type, "c64", true, 1);
    }
    return undefined;
}

// TOS = record address (low/high byte references) plus the
// field offset, Y ready for the first field byte: a plain
// LDY #offset while offset+size fits the indirect-index
// range, else the offset folds into TOS and Y starts at 0.
export function zpFieldPointerAsm(low: string, high: string, offset: number, size: number): Assembly {
    if (offset + size <= 256) {
        return [`LDA ${low}`, "STA TOS", `LDA ${high}`, "STA TOS+1",
            `LDY #${offset}`];
    }
    return [
        "CLC", `LDA ${low}`, `ADC #<${offset}`, "STA TOS",
        `LDA ${high}`, `ADC #>${offset}`, "STA TOS+1",
        "LDY #0",
    ];
}

// Scale the index in R<reg> by the element size, in place. Same
// specialisation as the classic path (c64IndexTimesElementSizeAsm):
// size 1 is the identity, 2/4/8/16 are left shifts. The register
// path only supports element sizes 1 and 2, so no generic
// multiplication is ever needed here.
export function zpScaleIndexAsm(reg: number, elementSize: number): Assembly {
    if (elementSize === 1) return [];
    const asm: Assembly = [];
    for (let i = 0; i < Math.log2(elementSize); i++) {
        asm.push(`ASL R${reg}`);
        asm.push(`ROL R${reg}+1`);
    }
    return asm;
}

// Turn the scaled index in R<reg> into the element pointer in TOS:
// TOS = data pointer stored at the array slot + scaled index.
// TOS doubles as the indirect pointer because no virtual register
// value lives in TOS across a sub-expression: it is only the
// delivery slot for print, so clobbering it inside at/change/poke/
// peek is safe, and nested accesses use it strictly in sequence.
export function zpElementPointerAsm(reg: number, arrayAddress: number): Assembly {
    const cached = S.zpBaseCache.get(arrayAddress);
    return [
        "CLC",
        cached !== undefined ? `LDA ${cached}` : `LDA ${arrayAddress}`,
        `ADC R${reg}`,
        "STA TOS",
        cached !== undefined ? `LDA ${cached}+1` : `LDA ${arrayAddress + 1}`,
        `ADC R${reg}+1`,
        "STA TOS+1",
    ];
}

// Slot-direct element pointer for a number index that is a
// plain scalar variable: TOS = base + index summed straight
// from the index slot, with no copy of the index into an
// expression register first. A byte variable reached through
// a cast contributes its zero-extended value. Element size 2
// scales through the accumulator into TOS, never in place, so
// the index slot keeps its value. Returns undefined when the
// index slot overlaps the TOS/NOS/R0-R6 scratch area or the
// ZPC cache slots or the array descriptor itself, where the
// TOS stores could clobber the index before its high byte is
// read.
export function zpElementPointerSlotIndexAsm(
    index: { address: number, size: number },
    array: { address: number, elementSize: number },
): Assembly | undefined {
    // Long elements take the generic register index form
    // (scale by four in the register pair); no slot-direct
    // scaled pointer is generated for element size 4.
    if (array.elementSize !== 1 && array.elementSize !== 2) return undefined;
    if ((index.address + index.size > 0x80 && index.address < 0x94)
        || (index.address + index.size > 0xa3 && index.address <= 0xaa)) return undefined;
    if (index.address < array.address + 4
        && array.address < index.address + index.size) return undefined;
    const cached = S.zpBaseCache.get(array.address);
    const baseLo = cached ?? `${array.address}`;
    const baseHi = cached !== undefined ? `${cached}+1` : `${array.address + 1}`;
    if (array.elementSize === 2) {
        return [
            `LDA ${index.address}`,
            "ASL",
            "STA TOS",
            index.size === 2 ? `LDA ${index.address + 1}` : "LDA #0",
            "ROL",
            "STA TOS+1",
            "CLC",
            "LDA TOS",
            `ADC ${baseLo}`,
            "STA TOS",
            "LDA TOS+1",
            `ADC ${baseHi}`,
            "STA TOS+1",
        ];
    }
    if (index.size === 1) {
        const done = `zp_slot_index_${S.zpLabelIndex++}`;
        return [
            "CLC",
            `LDA ${baseLo}`,
            `ADC ${index.address}`,
            "STA TOS",
            `LDA ${baseHi}`,
            "STA TOS+1",
            `BCC ${done}`,
            "INC TOS+1",
            `${done}:`,
        ];
    }
    return [
        "CLC",
        `LDA ${baseLo}`,
        `ADC ${index.address}`,
        "STA TOS",
        `LDA ${baseHi}`,
        `ADC ${index.address + 1}`,
        "STA TOS+1",
    ];
}

// Slot-direct element pointer for a literal number index:
// TOS = base + literal*elementSize, no index materialisation
// in a register at all.
export function zpElementPointerLiteralIndexAsm(
    literal: number,
    array: { address: number, elementSize: number },
): Assembly {
    const scaled = (literal * array.elementSize) % 65536;
    const cached = S.zpBaseCache.get(array.address);
    const baseLo = cached ?? `${array.address}`;
    const baseHi = cached !== undefined ? `${cached}+1` : `${array.address + 1}`;
    return [
        "CLC",
        `LDA ${baseLo}`,
        `ADC #${scaled & 255}`,
        "STA TOS",
        `LDA ${baseHi}`,
        `ADC #${(scaled >> 8) & 255}`,
        "STA TOS+1",
    ];
}

// Byte index, general case: the index fits in Y by construction,
// so the access is LDA (base),Y / STA (base),Y with the data
// pointer in TOS and no element-address computation at all.
// Element size 1: Y is the index itself. Element size 2: the
// byte offset is 2*index, which passes 255 from index 128 on, so
// the index is doubled in the accumulator, Y takes the low byte
// of the offset and the carry (the index high bit) advances the
// base by one page. Correct for every index 0..255: index 127
// reads offsets 254/255, index 128 reads 256/257 as base+256
// offsets 0/1, index 255 reads 510/511 as base+256 offsets
// 254/255. Y and TOS are set up only after the index (and, for
// change, the value) have been evaluated, so nested accesses in
// those sub-expressions, which use Y and TOS themselves, cannot
// clobber them.
//
// With the base in the LICM cache the cached pointer must never
// be advanced in place. When the loop also cached base+256 in a
// second slot (pagePointer), the caller branches on the carry
// left by ASL to a duplicated access through that slot; when
// the index is proven <= 127 the offset cannot carry and the
// cached base is used directly; otherwise the cached base is
// copied to TOS and the page advance happens there, still
// saving the absolute reload from the array slot.
export function zpByteIndexBaseAsm(reg: number, array: { address: number, elementSize: number }, directIndexAddress?: number, indexInX = false, indexToken?: Token):
    { asm: Assembly, pointer: string, pagePointer?: string } {
    const cached = S.zpBaseCache.get(array.address);
    if (array.elementSize === 1) {
        const pointer = cached ?? "TOS";
        return {
            pointer,
            asm: [
                ...(cached !== undefined ? [] : [
                    `LDA ${array.address}`,
                    "STA TOS",
                    `LDA ${array.address + 1}`,
                    "STA TOS+1",
                ]),
                ...(indexInX ? ["TXA", "TAY"]
                    : [directIndexAddress !== undefined ? `LDY ${directIndexAddress}` : `LDY R${reg}`]),
            ],
        };
    }
    const loadIndex = indexInX ? "TXA"
        : directIndexAddress !== undefined ? `LDA ${directIndexAddress}` : `LDA R${reg}`;
    const pagePointer = cached !== undefined ? S.zpBaseCachePage.get(array.address) : undefined;
    if (cached !== undefined && pagePointer !== undefined
        && !(indexToken !== undefined && zpByteMaxOf(indexToken) <= 127)) {
        // Carry from ASL selects base vs base+256 at the caller.
        return { pointer: cached, pagePointer, asm: [loadIndex, "ASL", "TAY"] };
    }
    if (cached !== undefined && indexToken !== undefined && zpByteMaxOf(indexToken) <= 127) {
        return { pointer: cached, asm: [loadIndex, "ASL", "TAY"] };
    }
    const id = S.zpLabelIndex++;
    const done = `zp_byte_index_${id}`;
    return {
        pointer: "TOS",
        asm: [
            ...(cached !== undefined ? [
                `LDA ${cached}`,
                "STA TOS",
                `LDA ${cached}+1`,
                "STA TOS+1",
            ] : [
                `LDA ${array.address}`,
                "STA TOS",
                `LDA ${array.address + 1}`,
                "STA TOS+1",
            ]),
            loadIndex,
            "ASL",
            "TAY",
            `BCC ${done}`,
            "INC TOS+1",
            `${done}:`,
        ],
    };
}

// --- Comparison primitive ---
// The language does not need six comparison primitives. One
// unsigned three-way comparison of two 16-bit values, with three
// outcomes (less, equal, greater), is enough: every relational
// operator is a selection over those outcomes, and "not equal" is
// the negation of equal. This table is that selection, and it is
// the shape a future macro definition would take: the compiler
// provides the three-way compare, the operators are derived.
//
//   operator   less   equal   greater
//   <          true   false   false
//   <=         true   true    false
//   =          false  true    false
//   >          false  false   true
//   >=         false  true    true
//
// Semantics match the classic c64 stack path exactly: unsigned
// 16-bit comparison (the classic code branches on carry), byte
// operands zero-extended, like every target since the numeric
// semantics alignment (unsigned everywhere).
export function zpComparisonTruth(type: TokenType): { less: boolean, equal: boolean, greater: boolean } | undefined {
    switch (type) {
        case "lt": return { less: true, equal: false, greater: false };
        case "lteq": return { less: true, equal: true, greater: false };
        case "eq": return { less: false, equal: true, greater: false };
        case "gt": return { less: false, equal: false, greater: true };
        case "gteq": return { less: false, equal: true, greater: true };
        default: return undefined;
    }
}

export const ZP_BASE_CACHE_SLOTS = 4;

export function zpSeqPoke(ast: Token): ZpSeqPtr | undefined {
    if (S.zpSeqCopyOffset === undefined || S.zpSeqRemainder) return undefined;
    return S.zpSeqPtrs.find((seq) => seq.pokeTokens.has(ast));
}

export function zpSeqPeek(ast: Token): ZpSeqPtr | undefined {
    if (S.zpSeqCopyOffset === undefined || S.zpSeqRemainder) return undefined;
    return S.zpSeqPtrs.find((seq) => seq.peekTokens.has(ast));
}

export function zpIsForeachValue(ast: Token): boolean {
    if (S.zpForeachValue === undefined || S.zpSeqCopyOffset === undefined) return false;
    const token = zpUnwrapExpr(ast);
    return token.type === "word" && token.childs.length === 0
        && token.txt === S.zpForeachValue.name
        && zpScalarVariable(token)?.address === S.zpForeachValue.address;
}

export function zpSeqArrayAccess(ast: Token):
    { seq: ZpSeqArray, offset: number } | undefined {
    if (S.zpSeqCopyOffset === undefined) return undefined;
    for (const seq of S.zpSeqArrays) {
        const constant = seq.accesses.get(ast);
        if (constant !== undefined) {
            return { seq, offset: (S.zpSeqCopyOffset * seq.coeff + constant) * seq.elementSize };
        }
    }
    return undefined;
}

export function zpIsXIndex(ast: Token): boolean {
    if (S.zpXIndex === undefined) return false;
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    return token.type === "word" && token.childs.length === 0
        && token.txt === S.zpXIndex.name
        && zpScalarVariable(token)?.address === S.zpXIndex.address;
}

export function zpCachedBasePointer(array: { address: number, elementSize: number }): string {
    return S.zpBaseCache.get(array.address) ?? "TOS";
}

// The body a call site expands in place, when the inline plan
// inlines it. Loop analyses that scan a body for accesses,
// assignments and forbidden shapes scan an inlined body as
// loop code through this, with an expanding set against a
// body that transitively contains its own call site; a call
// site not in the plan keeps whatever restriction the
// analysis puts on calls.
export function zpInlineBodyOf(token: Token): Token | undefined {
    return token.type === "word" ? S.zpInlineSites.get(token)?.body : undefined;
}

// Arrays whose base can be hoisted out of this loop, as
// slot address -> { name, page }, where page asks for a second
// slot holding base+256 (element size 2 reached through a byte
// index). Byte elements reached through a number index qualify
// too: the element pointer sum reloads the descriptor base on
// every access, and the cached copy in a ZPC slot turns those
// absolute loads into zero-page ones. The condition is scanned
// with the body: it runs inside the loop, so its accesses use
// the cache and anything in it that could clobber a ZPC slot
// or reassign an array forbids the plan. Accesses inside a
// foreach do not make candidates here: the foreach cursor
// never reloads the descriptor, and hoisting at this level
// would only consume ZPC slots the foreach sequential plan
// needs. Accesses in a nested while do qualify, since the
// inner loop reuses this cache instead of hoisting again
// every outer iteration. Forbidden shapes are still scanned
// at every depth. Empty when the loop may invalidate a
// cached base.
export function zpLoopBaseCachePlan(condition: Token, body: Token):
    Map<number, { name: string, page: boolean }> {
    const candidates = new Map<number, { name: string, page: boolean }>();
    let forbidden = false;
    // A call site the inline plan expands in place is not a
    // call for this analysis: its arguments and its body are
    // scanned as loop code, so array accesses inside the body
    // become candidates and a non-inlined call, inline asm or
    // a poke to a cache slot inside the body still forbids the
    // cache. The expanding set guards against a body that
    // (transitively) contains its own call site.
    const scan = (token: Token, inForeach: boolean, expanding: Set<Token>) => {
        if (token.type === "asm" || token.type === "ref_block") forbidden = true;
        if (token.type === "word") {
            if (zpIsFunctionCall(token)) {
                const plan = S.zpInlineSites.get(token);
                if (plan === undefined || expanding.has(plan.body)) {
                    forbidden = true;
                } else {
                    for (const child of token.childs) scan(child, inForeach, expanding);
                    const inner = new Set(expanding);
                    inner.add(plan.body);
                    for (const child of plan.body.childs) scan(child, inForeach, inner);
                    return;
                }
            }
        }
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined && address >= 0xa3 && address <= 0xaa) {
                forbidden = true;
            }
        }
        if (!inForeach && (token.type === "at" || token.type === "change") && token.childs.length >= 2) {
            const array = zpArrayVariable(token.childs[0]);
            const byteIndex = zpIsByteExpr(token.childs[1])
                || zpExprProvablyByteRange(token.childs[1]);
            if (array !== undefined && !S.zpBaseCache.has(array.address)) {
                // Long elements never cache a page pointer:
                // the byte-index form advances a TOS copy by
                // 0..3 pages instead (see compileAtZpLong).
                // A page slot is only worth its ZPC slot when
                // some access index can pass 127, where the
                // doubled offset carries into the next page;
                // an index proven <= 127 (a guarded counter
                // under a small bound) never carries, and
                // caching base+256 anyway would starve nested
                // loops of the slots their counted forms need.
                const page = array.elementSize === 2 && byteIndex
                    && zpByteMaxOf(token.childs[1]) > 127;
                const existing = candidates.get(array.address);
                if (existing === undefined) {
                    candidates.set(array.address, { name: token.childs[0].txt, page });
                } else if (page) {
                    existing.page = true;
                }
            }
        }
        const childInForeach = inForeach || token.type === "foreach";
        for (const child of token.childs) scan(child, childInForeach, expanding);
    };
    scan(condition, false, new Set());
    scan(body, false, new Set());
    if (forbidden || candidates.size === 0) return new Map();
    let reassigned = false;
    const scanAssign = (token: Token, expanding: Set<Token>) => {
        if (token.type === "set_word" || token.type === "lit_word") {
            const pair = zpPairVariable(token);
            if (pair !== undefined && candidates.has(pair.address)) {
                reassigned = true;
            }
            // A Long (or narrow) slot sharing bytes with the
            // array descriptor, assigned in the body, would
            // clobber the cached base just the same.
            const wide = zpWideScalarVariable(token);
            if (wide !== undefined) {
                for (const address of candidates.keys()) {
                    if (wide.address < address + 4 && address < wide.address + wide.size) {
                        reassigned = true;
                    }
                }
            }
        }
        if (token.type === "word") {
            const plan = S.zpInlineSites.get(token);
            if (plan !== undefined && !expanding.has(plan.body)) {
                const inner = new Set(expanding);
                inner.add(plan.body);
                for (const child of plan.body.childs) scanAssign(child, inner);
            }
        }
        for (const child of token.childs) scanAssign(child, expanding);
    };
    scanAssign(condition, new Set());
    scanAssign(body, new Set());
    return reassigned ? new Map() : candidates;
}

export function zpKnownLengthOf(ast: Token): number | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "lenght" || token.childs.length !== 1) return undefined;
    const child = zpUnwrapExpr(token.childs[0]);
    if (child.type === "literal" && child.out === "string") return child.txt.length;
    const def = child.type === "word" ? zpValueDef(child) : undefined;
    if (def === undefined || S.zpUnknownLengths.has(def.token)) return undefined;
    return S.zpKnownLengths.get(def.token);
}

export function zpValueDef(ast: Token): VarDefinitionValue | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    const def = getWordDefinition(ast.context, ast.txt);
    return def?.type === "value" ? def : undefined;
}

export function zpIsByteArrayDef(def: VarDefinitionValue): boolean {
    return isArrayLikeType(def.internalType)
        && def.internalType[1] === "byte";
}

// Sound upper bound (0..255) on a byte expression's value. For a
// plus whose operands may sum past 255 this returns 255, which
// is a valid bound on the wrapped result and, used as
// exprMax + invariantMax <= 255, exactly the no-wrap proof the
// derived pointer needs.
export function zpByteMaxOf(ast: Token): number {
    // A signed result's bits can be large however small
    // its operands look (a negative remainder, an
    // arithmetic shift filling from the sign): only a
    // band mask bounds it, through the interval below.
    if ((ast.out === "snumber" || ast.out === "sbyte")
        && zpUnwrapExpr(ast).type !== "band") return 255;
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    if (token.type === "literal") {
        if (token.out === "bool") return 1;
        const value = getNumberFromLiteral(token.txt);
        return value >= 0 && value <= 255 ? value : 255;
    }
    if (token.type === "word" && token.childs.length === 0) {
        const def = zpValueDef(token);
        if (def !== undefined && (def.internalType === "byte" || def.internalType === "bool")) {
            if (S.zpRangeUnknownDefs.has(def.token)) return 255;
            // The guard stamp on this read can bound tighter
            // than the whole-program byte maximum.
            return Math.min(S.zpByteScalarMax.get(def.token) ?? 255,
                token.zpRangeHi ?? 255);
        }
        // A number read with a proven interval (a guarded
        // loop counter above all) bounds by that interval,
        // guard stamp included, not by the byte cap.
        const interval = zpIntervalOf(token);
        return interval.hi < 255 ? interval.hi : 255;
    }
    if (token.type === "lenght") {
        const length = zpKnownLengthOf(token);
        return length === undefined ? 255 : Math.min(length, 255);
    }
    if (token.type === "at" && token.childs.length === 2) {
        const def = token.childs[0].type === "word" ? zpValueDef(token.childs[0]) : undefined;
        if (def !== undefined && zpIsByteArrayDef(def) && !S.zpByteArraysPoisoned
            && !S.zpRangeUnknownDefs.has(def.token)) {
            return S.zpByteArrayElemMax.get(def.token) ?? 255;
        }
        return 255;
    }
    if (token.childs.length === 2
        && (token.type === "plus" || token.type === "minus" || token.type === "mult"
            || token.type === "div" || token.type === "mod")) {
        const left = zpByteMaxOf(token.childs[0]);
        const rightLiteral = zpConstantLiteral(token.childs[1]);
        if (token.type === "plus") {
            const sum = left + zpByteMaxOf(token.childs[1]);
            return sum <= 255 ? sum : 255;
        }
        if (token.type === "minus") return rightLiteral === 0 ? left : 255;
        if (token.type === "mult") {
            const product = left * zpByteMaxOf(token.childs[1]);
            return product <= 255 ? product : 255;
        }
        if (rightLiteral === undefined || rightLiteral <= 0) return 255;
        return token.type === "mod"
            ? Math.min(left, rightLiteral - 1)
            : Math.floor(left / rightLiteral);
    }
    if (token.type === "cast_byte" || token.type === "cast_number") {
        return token.childs.length === 1 ? zpByteMaxOf(token.childs[0]) : 255;
    }
    if (token.childs.length === 2
        && (token.type === "band" || token.type === "bor" || token.type === "bxor")) {
        const left = zpByteMaxOf(token.childs[0]);
        const right = zpByteMaxOf(token.childs[1]);
        // band never exceeds either operand; bor/bxor of two
        // values below 128 stay below 128, and of two byte-range
        // values stay in byte range.
        if (token.type === "band") return Math.min(left, right);
        if (left <= 127 && right <= 127) return 127;
        return 255;
    }
    if (token.type === "shr" && token.childs.length === 2) {
        const count = zpConstantLiteral(token.childs[1]);
        if (count === undefined) return 255;
        if (count >= 8) return 255;
        // Below eight places only a byte-range operand bounds
        // the result tighter than 255.
        return zpExprProvablyByteRange(token.childs[0])
            ? zpByteMaxOf(token.childs[0]) >> count : 255;
    }
    if (token.out === "bool") return 1;
    // A number expression with a proven interval below the
    // byte cap bounds tighter than the structural forms above
    // (a tracked loop counter, a guarded read, a product of
    // two small intervals).
    const interval = zpIntervalOf(token);
    return interval.hi < 255 ? interval.hi : 255;
}

// Sound interval [lo, hi] on an integer expression's value,
// capped at the number range. Byte typing is the free starting
// interval [0, 255]; literals, tracked scalar intervals, known
// lengths, byte array elements and the arithmetic/bitwise
// transfer functions narrow it from there. Anything unproven
// is the full range for the expression type, so every consumer
// can fall back to the general form. Wrapping is respected: a
// sum or product past 65535, or a subtraction that can borrow,
// widens to the full range instead of claiming the unwrapped
// interval.
export function zpIntervalOf(ast: Token): ZpInterval {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    const full: ZpInterval = { lo: 0, hi: token.out === "byte" || token.out === "bool" ? 255 : 65535 };
    if (token.out === "bool") return { lo: 0, hi: 1 };
    if (token.type === "literal") {
        const value = zpConstantLiteral(token);
        return value === undefined ? full : { lo: value, hi: value };
    }
    if (token.type === "word" && token.childs.length === 0) {
        const def = zpValueDef(token);
        if (def !== undefined && !S.zpRangeUnknownDefs.has(def.token)) {
            const interval = S.zpScalarInterval.get(def.token);
            if (interval !== undefined) {
                const hi = token.zpRangeHi === undefined
                    ? interval.hi : Math.min(interval.hi, token.zpRangeHi);
                return { lo: Math.min(interval.lo, hi), hi };
            }
            if (def.internalType === "byte" || def.internalType === "bool") {
                return { lo: 0, hi: S.zpByteScalarMax.get(def.token) ?? 255 };
            }
        }
        return full;
    }
    if (token.type === "lenght") {
        const length = zpKnownLengthOf(token);
        return length === undefined ? full : { lo: length, hi: length };
    }
    if (token.type === "at" && token.childs.length === 2 && token.out === "byte") {
        return { lo: 0, hi: zpByteMaxOf(token) };
    }
    if (token.type === "peek") return { lo: 0, hi: 255 };
    if ((token.type === "cast_byte" || token.type === "cast_number"
        || token.type === "cast_bool") && token.childs.length === 1) {
        const inner = zpIntervalOf(token.childs[0]);
        if (token.type === "cast_bool") return { lo: 0, hi: 1 };
        if (token.type === "cast_byte") {
            return inner.hi <= 255 ? inner : { lo: 0, hi: 255 };
        }
        return inner;
    }
    if (token.type === "either" && token.childs.length === 3) {
        const then = zpIntervalOf(token.childs[1]);
        const otherwise = zpIntervalOf(token.childs[2]);
        return {
            lo: Math.min(then.lo, otherwise.lo),
            hi: Math.max(then.hi, otherwise.hi),
        };
    }
    if (token.childs.length === 2) {
        const left = zpIntervalOf(token.childs[0]);
        const right = zpIntervalOf(token.childs[1]);
        const rightLiteral = zpConstantLiteral(token.childs[1]);
        switch (token.type) {
            case "plus": {
                const hi = left.hi + right.hi;
                return hi <= 65535
                    ? { lo: left.lo + right.lo, hi } : full;
            }
            case "minus":
                return left.lo >= right.hi
                    ? { lo: left.lo - right.hi, hi: left.hi - right.lo } : full;
            case "mult": {
                const hi = left.hi * right.hi;
                return hi <= 65535
                    ? { lo: left.lo * right.lo, hi } : full;
            }
            case "div":
                // Signed division truncates toward zero:
                // the unsigned interval transfer would
                // claim a small quotient for a negative
                // dividend whose bits are large.
                if (token.out === "snumber" || token.out === "sbyte") return full;
                if (rightLiteral !== undefined && rightLiteral > 0) {
                    return {
                        lo: Math.floor(left.lo / rightLiteral),
                        hi: Math.floor(left.hi / rightLiteral),
                    };
                }
                return right.lo > 0
                    ? { lo: Math.floor(left.lo / right.hi), hi: Math.floor(left.hi / right.lo) }
                    : full;
            case "mod":
                if (token.out === "snumber" || token.out === "sbyte") return full;
                if (rightLiteral !== undefined && rightLiteral > 0) {
                    return { lo: 0, hi: Math.min(left.hi, rightLiteral - 1) };
                }
                return right.hi > 0
                    ? { lo: 0, hi: Math.min(left.hi, right.hi - 1) } : full;
            case "band":
                return { lo: 0, hi: Math.min(left.hi, right.hi) };
            case "bor":
            case "bxor": {
                // Bits above the wider operand's highest set
                // bit stay zero in the result.
                const widest = Math.max(left.hi, right.hi);
                let hi = 1;
                while (hi <= widest) hi <<= 1;
                return { lo: 0, hi: Math.min(hi - 1, full.hi) };
            }
            case "shr": {
                // Arithmetic shift: a negative operand
                // keeps its high bits set.
                if (token.out === "snumber" || token.out === "sbyte") return full;
                if (rightLiteral === undefined) return full;
                if (rightLiteral >= 16) return { lo: 0, hi: 0 };
                return { lo: left.lo >> rightLiteral, hi: left.hi >> rightLiteral };
            }
            case "shl": {
                if (rightLiteral === undefined || rightLiteral >= 16) {
                    return rightLiteral !== undefined && rightLiteral >= 16
                        ? { lo: 0, hi: 0 } : full;
                }
                const hi = left.hi << rightLiteral;
                return hi <= 65535
                    ? { lo: left.lo << rightLiteral, hi } : full;
            }
            case "bnot":
                return full;
        }
    }
    if (token.type === "bnot" && token.childs.length === 1) return full;
    return full;
}

export function zpExprReferencesDef(ast: Token, defToken: Token): boolean {
    if (ast.type === "word" && ast.childs.length === 0
        && zpValueDef(ast)?.token === defToken) return true;
    return ast.childs.some(child => zpExprReferencesDef(child, defToken));
}

export function analyzeZpByteRanges(ast: Token) {
    S.zpByteScalarMax = new Map();
    S.zpByteArrayElemMax = new Map();
    S.zpScalarInterval = new Map();
    S.zpExactConstants = new Map();
    S.zpScalarReads = new Map();
    S.zpByteArraysPoisoned = false;
    S.zpRangeUnknownDefs = new Set();
    S.zpKnownLengths = new Map();
    S.zpUnknownLengths = new Set();
    type RangeEvent = {
        map: Map<Token, number>, key: Token,
        expr?: Token, constant?: number, arrayKey?: Token,
    };
    const events: RangeEvent[] = [];
    // Interval events join into zpScalarInterval. An event is
    // an assignment expression, a constant cap (unguarded inc,
    // self-referential widening), a guarded induction step
    // (bound expression plus a small addend: while i < bound
    // with inc i proves i <= bound after the step), or a
    // foreach index over an array of known length.
    type IntervalEvent = {
        key: Token, cap: number, expr?: Token,
        boundExpr?: Token, add?: number, lengthKey?: Token,
        arrayKey?: Token,
    };
    const intervalEvents: IntervalEvent[] = [];
    const writeCounts = new Map<Token, number>();
    const exactCandidates = new Map<Token, Token>();
    const noteWrite = (key: Token) =>
        writeCounts.set(key, (writeCounts.get(key) ?? 0) + 1);
    const isTopLevel = (token: Token): boolean => {
        for (let parent = token.parent; parent !== undefined; parent = parent.parent) {
            if (parent.type === "ref_block" || parent.type === "while"
                || parent.type === "if" || parent.type === "either"
                || parent.type === "foreach") return false;
        }
        return true;
    };
    const seedInterval = (key: Token) => {
        if (!S.zpScalarInterval.has(key)) {
            S.zpScalarInterval.set(key, { lo: 65536, hi: -1 });
        }
    };
    const seed = (map: Map<Token, number>, key: Token) => {
        if (!map.has(key)) map.set(key, 0);
    };
    // Enclosing while guards by definition token, for guarded
    // induction steps. Each entry is the bound expression and
    // whether the comparison is strict (i < bound) or not
    // (i <= bound, one more after the step).
    type Guard = { boundExpr: Token, strict: boolean };
    const guardOf = (cond: Token): { def: VarDefinitionValue, guard: Guard } | undefined => {
        const token = zpUnwrapExpr(cond);
        if (token.childs.length !== 2) return undefined;
        const wordSide = (side: Token) => {
            const inner = zpUnwrapExpr(side);
            return inner.type === "word" && inner.childs.length === 0
                ? zpValueDef(inner) : undefined;
        };
        if (token.type === "lt" || token.type === "lteq") {
            const def = wordSide(token.childs[0]);
            if (def !== undefined) {
                return { def, guard: { boundExpr: token.childs[1], strict: token.type === "lt" } };
            }
        }
        if (token.type === "gt" || token.type === "gteq") {
            const def = wordSide(token.childs[1]);
            if (def !== undefined) {
                return { def, guard: { boundExpr: token.childs[0], strict: token.type === "gt" } };
            }
        }
        return undefined;
    };
    const scan = (token: Token, guards: Map<Token, Guard[]> = new Map()) => {
        // Macro definitions run at compile time; quoted code is
        // data. Neither writes runtime storage in a way this
        // analysis can or needs to track. A naked sim body
        // is simulator-only code, likewise untracked.
        if (token.type === "word_block" || token.simBody) return;
        if (token.type === "lit_word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function"
                && (token.functionSignature !== undefined
                    ? isMacroSignature(token.functionSignature)
                    : def.signatures.every(sig => isMacroSignature(sig)))) return;
        }
        if (token.type === "word" && token.childs.length === 0) {
            const def = zpValueDef(token);
            if (def !== undefined && (def.internalType === "byte" || def.internalType === "bool"
                || def.internalType === "number")) {
                const reads = S.zpScalarReads.get(def.token) ?? [];
                reads.push(token);
                S.zpScalarReads.set(def.token, reads);
            }
            if (def !== undefined && zpIsByteArrayDef(def)
                && token.parent?.type === "word" && token.parent.childs.includes(token)) {
                // Byte array passed to a function: the callee may
                // change its elements through the parameter.
                S.zpByteArraysPoisoned = true;
            }
            if (def !== undefined && token.parent?.type === "addr") {
                S.zpRangeUnknownDefs.add(def.token);
                if (zpIsByteArrayDef(def)) S.zpByteArraysPoisoned = true;
            }
        }
        if ((token.type === "set_word" || token.type === "lit_word") && token.childs.length === 1) {
            const def = zpValueDef(token);
            const child = token.childs[0];
            if (def !== undefined && child.type !== "ref_block") {
                if (def.internalType === "byte" || def.internalType === "bool"
                    || def.internalType === "number") {
                    noteWrite(def.token);
                    if (token.type === "lit_word" && isTopLevel(token)
                        && !child.grabFromStack) {
                        exactCandidates.set(def.token, child);
                    }
                }
                if (zpIsPairType(def.internalType)) {
                    let length: number | undefined;
                    if (child.type === "rom_array") {
                        length = romArrayBytes(child).length;
                    } else if (child.type === "array" && child.childs.length === 1
                        && child.childs[0].type === "array_block") {
                        length = child.childs[0].childs.length;
                    } else if (child.type === "literal" && child.out === "string") {
                        length = child.txt.length;
                    }
                    if (length === undefined
                        || (S.zpKnownLengths.has(def.token)
                            && S.zpKnownLengths.get(def.token) !== length)) {
                        S.zpUnknownLengths.add(def.token);
                        S.zpKnownLengths.delete(def.token);
                    } else if (!S.zpUnknownLengths.has(def.token)) {
                        S.zpKnownLengths.set(def.token, length);
                    }
                }
                if (child.grabFromStack || child.type.endsWith("_type")) {
                    // Function parameter: initial value unknown.
                    S.zpRangeUnknownDefs.add(def.token);
                } else if (def.internalType === "byte" || def.internalType === "bool"
                    || def.internalType === "number") {
                    const cap = def.internalType === "number" ? 65535 : 255;
                    if (def.internalType !== "number") {
                        seed(S.zpByteScalarMax, def.token);
                        events.push({ map: S.zpByteScalarMax, key: def.token, expr: child });
                    }
                    seedInterval(def.token);
                    // A guarded self-step i: i + k under while
                    // i < bound proves i <= bound - 1 + k, the
                    // assignment form of inc. Any other
                    // self-reference widens in the fixpoint.
                    const inner = zpUnwrapExpr(child);
                    const isSelf = (side: Token) => {
                        const word = zpUnwrapExpr(side);
                        return word.type === "word" && word.childs.length === 0
                            && zpValueDef(word)?.token === def.token;
                    };
                    const step = inner.type === "plus" && inner.childs.length === 2
                        ? isSelf(inner.childs[0])
                            ? zpConstantLiteral(inner.childs[1])
                            : isSelf(inner.childs[1])
                                ? zpConstantLiteral(inner.childs[0]) : undefined
                        : undefined;
                    const guard = guards.get(def.token)?.[0];
                    if (step !== undefined && guard !== undefined
                        && zpExprReferencesDef(inner, def.token)) {
                        intervalEvents.push({
                            key: def.token, cap, boundExpr: guard.boundExpr,
                            add: step - (guard.strict ? 1 : 0),
                        });
                    } else {
                        intervalEvents.push({ key: def.token, cap, expr: child });
                    }
                } else if (zpIsByteArrayDef(def)) {
                    seed(S.zpByteArrayElemMax, def.token);
                    if (child.type === "rom_array") {
                        events.push({
                            map: S.zpByteArrayElemMax, key: def.token,
                            constant: Math.max(...romArrayBytes(child)),
                        });
                    } else if (child.type === "array" && child.childs.length === 1
                        && child.childs[0].type === "array_block") {
                        for (const element of child.childs[0].childs) {
                            events.push({ map: S.zpByteArrayElemMax, key: def.token, expr: element });
                        }
                    } else if (child.type === "word" && zpValueDef(child) !== undefined
                        && zpIsByteArrayDef(zpValueDef(child)!)) {
                        // Alias: writes through either name must
                        // bound both, which this analysis does not
                        // track. Poison rather than guess.
                        S.zpByteArraysPoisoned = true;
                        events.push({ map: S.zpByteArrayElemMax, key: def.token, constant: 255 });
                    } else {
                        events.push({ map: S.zpByteArrayElemMax, key: def.token, constant: 255 });
                    }
                }
            }
        }
        if (token.type === "inc" && token.childs.length === 1) {
            const def = zpValueDef(token.childs[0]);
            if (def !== undefined && (def.internalType === "byte"
                || def.internalType === "number")) {
                noteWrite(def.token);
                const cap = def.internalType === "number" ? 65535 : 255;
                const guard = guards.get(def.token)?.[0];
                seedInterval(def.token);
                if (guard !== undefined) {
                    // while i < bound, inc i: afterwards
                    // i <= bound. The byte maximum gets the
                    // same bound through the interval.
                    intervalEvents.push({
                        key: def.token, cap, boundExpr: guard.boundExpr,
                        add: guard.strict ? 0 : 1,
                    });
                    if (def.internalType === "byte") {
                        seed(S.zpByteScalarMax, def.token);
                        events.push(guard.strict
                            ? {
                                map: S.zpByteScalarMax, key: def.token,
                                expr: guard.boundExpr,
                            }
                            : { map: S.zpByteScalarMax, key: def.token, constant: 255 });
                    }
                } else {
                    // Unguarded repeated inc reaches the cap.
                    intervalEvents.push({ key: def.token, cap });
                    if (def.internalType === "byte") {
                        seed(S.zpByteScalarMax, def.token);
                        events.push({ map: S.zpByteScalarMax, key: def.token, constant: 255 });
                    }
                }
            }
        }
        if (token.type === "dec" && token.childs.length === 1) {
            const def = zpValueDef(token.childs[0]);
            if (def !== undefined && (def.internalType === "byte"
                || def.internalType === "number")) {
                noteWrite(def.token);
                // Dec wraps from zero to the cap, and the
                // tracked guards are upper bounds only, so
                // nothing here proves the value stays small:
                // the interval reaches the cap. A countdown
                // loop keeps correctness, not the byte-range
                // proof an inc loop gets from its guard.
                const cap = def.internalType === "number" ? 65535 : 255;
                seedInterval(def.token);
                intervalEvents.push({ key: def.token, cap });
                if (def.internalType === "byte") {
                    seed(S.zpByteScalarMax, def.token);
                    events.push({ map: S.zpByteScalarMax, key: def.token, constant: 255 });
                }
            }
        }
        if (token.type === "change" && token.childs.length === 3) {
            const target = token.childs[0];
            const def = target.type === "word" ? zpValueDef(target) : undefined;
            if (def !== undefined && zpIsByteArrayDef(def)) {
                if (def.global) {
                    seed(S.zpByteArrayElemMax, def.token);
                    events.push({ map: S.zpByteArrayElemMax, key: def.token, expr: token.childs[2] });
                } else {
                    S.zpByteArraysPoisoned = true;
                }
            } else if (target.type === "arrow" || target.type === "set_arrow") {
                const field = zpStructField(target);
                if (field !== undefined && Array.isArray(field.type)
                    && field.type[0] === "array" && field.type[1] === "byte") {
                    S.zpByteArraysPoisoned = true;
                }
            } else if (Array.isArray(target.out) && target.out[0] === "array"
                && target.out[1] === "byte") {
                S.zpByteArraysPoisoned = true;
            }
        }
        if (token.type === "foreach" && token.foreachInfo !== undefined) {
            const valueDef = foreachBinderDef(token, token.foreachInfo.valueName);
            const iterable = token.childs[0];
            const iterableDef = iterable?.type === "word" ? zpValueDef(iterable) : undefined;
            if (valueDef !== undefined && valueDef.internalType === "byte") {
                if (iterableDef !== undefined && zpIsByteArrayDef(iterableDef)) {
                    seed(S.zpByteScalarMax, valueDef.token);
                    seed(S.zpByteArrayElemMax, iterableDef.token);
                    events.push({
                        map: S.zpByteScalarMax, key: valueDef.token, arrayKey: iterableDef.token,
                    });
                    seedInterval(valueDef.token);
                    intervalEvents.push({
                        key: valueDef.token, cap: 255,
                        arrayKey: iterableDef.token,
                    });
                } else {
                    S.zpRangeUnknownDefs.add(valueDef.token);
                }
            } else if (valueDef !== undefined && valueDef.internalType === "number") {
                // Number elements are not tracked; the binder
                // reads as the full range.
                S.zpRangeUnknownDefs.add(valueDef.token);
            }
            if (valueDef !== undefined) noteWrite(valueDef.token);
            const indexDef = foreachBinderDef(token, token.foreachInfo.indexName);
            if (indexDef !== undefined) noteWrite(indexDef.token);
            if (indexDef !== undefined && iterableDef !== undefined) {
                seedInterval(indexDef.token);
                intervalEvents.push({
                    key: indexDef.token, cap: 65535,
                    lengthKey: iterableDef.token,
                });
            } else if (indexDef !== undefined) {
                S.zpRangeUnknownDefs.add(indexDef.token);
            }
        }
        if (token.type === "while" && token.childs.length === 2) {
            scan(token.childs[0], guards);
            const found = guardOf(token.childs[0]);
            if (found === undefined) {
                scan(token.childs[1], guards);
            } else {
                const inner = new Map(guards);
                inner.set(found.def.token, [
                    found.guard, ...(guards.get(found.def.token) ?? []),
                ]);
                scan(token.childs[1], inner);
            }
            return;
        }
        if (token.type === "ref_block") {
            // A nested definition body runs when called, not
            // under the enclosing loop guard.
            for (const child of token.childs) scan(child, new Map());
            return;
        }
        for (const child of token.childs) scan(child, guards);
    };
    scan(ast);
    // Least fixpoint: bounds only grow, capped at 255. A
    // self-referential assignment not capped by mod/div would
    // climb one step per round, so it jumps straight to 255.
    for (let round = 0; round < 300; round++) {
        let changed = false;
        for (const event of events) {
            if (S.zpRangeUnknownDefs.has(event.key)) continue;
            let value: number;
            if (event.constant !== undefined) value = event.constant;
            else if (event.arrayKey !== undefined) {
                value = S.zpByteArraysPoisoned ? 255
                    : S.zpByteArrayElemMax.get(event.arrayKey) ?? 255;
            } else if (event.expr !== undefined
                && zpExprReferencesDef(event.expr, event.key)
                && event.expr.type !== "mod" && event.expr.type !== "div") {
                value = 255;
            } else {
                value = zpByteMaxOf(event.expr!);
            }
            if (value > (event.map.get(event.key) ?? 0)) {
                event.map.set(event.key, value);
                changed = true;
            }
        }
        for (const event of intervalEvents) {
            if (S.zpRangeUnknownDefs.has(event.key)) continue;
            let interval: ZpInterval;
            if (event.boundExpr !== undefined) {
                const bound = zpIntervalOf(event.boundExpr);
                interval = bound.hi >= 65535
                    ? { lo: 0, hi: event.cap }
                    : { lo: 0, hi: Math.min(event.cap, bound.hi + (event.add ?? 0)) };
            } else if (event.lengthKey !== undefined) {
                const length = S.zpUnknownLengths.has(event.lengthKey)
                    ? undefined : S.zpKnownLengths.get(event.lengthKey);
                interval = length === undefined
                    ? { lo: 0, hi: event.cap }
                    : { lo: 0, hi: Math.max(0, length - 1) };
            } else if (event.arrayKey !== undefined) {
                interval = {
                    lo: 0,
                    hi: S.zpByteArraysPoisoned ? 255
                        : S.zpByteArrayElemMax.get(event.arrayKey) ?? 255,
                };
            } else if (event.expr !== undefined) {
                const inner = zpUnwrapExpr(event.expr);
                const cappedSelf = inner.type === "mod" || inner.type === "div"
                    || inner.type === "band" || inner.type === "shr";
                interval = zpExprReferencesDef(event.expr, event.key) && !cappedSelf
                    ? { lo: 0, hi: event.cap }
                    : zpIntervalOf(event.expr);
                if (interval.hi > event.cap) interval = { lo: 0, hi: event.cap };
            } else {
                interval = { lo: 0, hi: event.cap };
            }
            const current = S.zpScalarInterval.get(event.key)!;
            const lo = Math.min(current.lo, interval.lo);
            const hi = Math.max(current.hi, interval.hi);
            if (lo !== current.lo || hi !== current.hi) {
                S.zpScalarInterval.set(event.key, { lo, hi });
                changed = true;
            }
        }
        if (!changed) break;
    }
    for (const [key, expr] of exactCandidates) {
        if (writeCounts.get(key) !== 1 || S.zpRangeUnknownDefs.has(key)) continue;
        const value = zpConstantLiteral(expr);
        if (value !== undefined) S.zpExactConstants.set(key, value);
    }
    // Guard refinement: stamp reads under a while/if/either
    // condition that proves the variable below a bound. The
    // stamp holds in traversal order until the variable is
    // assigned or incremented; a nested definition body runs
    // at call time, outside the guard, and gets no stamp.
    const stamp = (token: Token, guards: Map<Token, number>) => {
        if (token.type === "word_block" || token.simBody) return;
        if (token.type === "word" && token.childs.length === 0) {
            const def = zpValueDef(token);
            const hi = def === undefined ? undefined : guards.get(def.token);
            if (hi !== undefined) {
                token.zpRangeHi = token.zpRangeHi === undefined
                    ? hi : Math.min(token.zpRangeHi, hi);
            }
        }
        const withGuard = (cond: Token): Map<Token, number> => {
            const found = guardOf(cond);
            if (found === undefined) return guards;
            const bound = zpIntervalOf(found.guard.boundExpr);
            if (bound.hi >= 65535) return guards;
            const hi = bound.hi - (found.guard.strict ? 1 : 0);
            if (hi < 0) return guards;
            const inner = new Map(guards);
            const existing = inner.get(found.def.token);
            inner.set(found.def.token,
                existing === undefined ? hi : Math.min(existing, hi));
            return inner;
        };
        if (token.type === "while" && token.childs.length === 2) {
            stamp(token.childs[0], guards);
            stamp(token.childs[1], withGuard(token.childs[0]));
            return;
        }
        if (token.type === "if" && token.childs.length === 2) {
            stamp(token.childs[0], guards);
            stamp(token.childs[1], withGuard(token.childs[0]));
            return;
        }
        if (token.type === "either" && token.childs.length === 3) {
            stamp(token.childs[0], guards);
            stamp(token.childs[1], withGuard(token.childs[0]));
            stamp(token.childs[2], guards);
            return;
        }
        if (token.type === "ref_block") {
            for (const child of token.childs) stamp(child, new Map());
            return;
        }
        const assigned = (token.type === "set_word" || token.type === "lit_word")
            ? zpValueDef(token)
            : (token.type === "inc" || token.type === "dec") && token.childs.length === 1
                ? zpValueDef(token.childs[0]) : undefined;
        for (const child of token.childs) stamp(child, guards);
        if (assigned !== undefined) guards.delete(assigned.token);
    };
    stamp(ast, new Map());
}

export const ZP_STATIC_MAX_BYTES = 4096;
export const ZP_STATIC_MAX_TOTAL = 16384;

export function analyzeZpStaticArrays(ast: Token) {
    S.zpStaticArrays = [];
    S.zpStaticByAssignment = new Map();
    S.zpStaticByDef = new Map();
    type Candidate = {
        def: VarDefinitionValue, name: string,
        assignments: Token[], length?: number,
        initBytes?: number[], romLabel?: string, ok: boolean,
    };
    const candidates = new Map<Token, Candidate>();
    const candidateFor = (def: VarDefinitionValue, name: string): Candidate => {
        let candidate = candidates.get(def.token);
        if (candidate === undefined) {
            candidate = { def, name, assignments: [], ok: true };
            candidates.set(def.token, candidate);
        }
        return candidate;
    };
    const isArrayDef = (def: VarDefinitionValue | undefined): def is VarDefinitionValue =>
        def !== undefined && isArrayLikeType(def.internalType)
        && (def.internalType[1] === "byte" || def.internalType[1] === "number"
            || def.internalType[1] === "snumber");
    const scan = (token: Token) => {
        if (token.type === "word_block" || token.simBody) return;
        if ((token.type === "set_word" || token.type === "lit_word")
            && token.childs.length === 1) {
            const def = zpValueDef(token);
            if (isArrayDef(def)) {
                const candidate = candidateFor(def, token.txt);
                candidate.assignments.push(token);
                const elementSize = def.internalType[1] === "byte" ? 1 : 2;
                const child = zpUnwrapExpr(token.childs[0]);
                let length: number | undefined;
                let initBytes: number[] | undefined;
                if (child.type === "rom_array") {
                    const table = romArrayTableFor(child);
                    length = table.bytes.length;
                    initBytes = table.bytes;
                    candidate.romLabel = table.label;
                } else if (child.type === "array" && child.childs.length === 2) {
                    const size = zpConstantLiteral(child.childs[0]);
                    const elementType = getReturnTypeOfAWord(child.childs[1]);
                    if (size !== undefined && size > 0
                        && elementType === def.internalType[1]) {
                        length = size;
                    }
                } else if (child.type === "array" && child.childs.length === 1
                    && child.childs[0].type === "array_block") {
                    const elements = child.childs[0].childs;
                    const bytes: number[] = [];
                    let constant = elements.length > 0;
                    for (const element of elements) {
                        const value = zpConstantLiteral(element);
                        if (value === undefined
                            || (elementSize === 1 && value > 255)) {
                            constant = false;
                            break;
                        }
                        bytes.push(value & 255);
                        if (elementSize === 2) bytes.push((value >> 8) & 255);
                    }
                    if (constant) {
                        length = elements.length;
                        initBytes = bytes;
                    }
                }
                if (length === undefined
                    || length * elementSize > ZP_STATIC_MAX_BYTES
                    || (candidate.length !== undefined
                        && candidate.length !== length)
                    || (candidate.assignments.length > 1
                        && (candidate.initBytes === undefined) !== (initBytes === undefined))) {
                    candidate.ok = false;
                } else {
                    candidate.length = length;
                    if (initBytes !== undefined) {
                        if (candidate.initBytes !== undefined
                            && candidate.initBytes.some((b, i) => b !== initBytes![i])) {
                            candidate.ok = false;
                        }
                        candidate.initBytes = initBytes;
                    }
                }
            }
        }
        if (token.type === "word" && token.childs.length === 0) {
            const def = zpValueDef(token);
            if (isArrayDef(def)) {
                const parent = token.parent;
                const allowed = parent !== undefined && (
                    ((parent.type === "at" || parent.type === "change")
                        && parent.childs[0] === token)
                    || (parent.type === "foreach" && parent.childs[0] === token)
                    || (parent.type === "lenght" && parent.childs[0] === token));
                if (!allowed) candidateFor(def, token.txt).ok = false;
            }
        }
        for (const child of token.childs) scan(child);
    };
    scan(ast);
    let total = 0;
    for (const candidate of candidates.values()) {
        if (!candidate.ok || candidate.length === undefined
            || candidate.assignments.length === 0) continue;
        const elementSize = candidate.def.internalType[1] === "byte" ? 1 : 2;
        const bytes = candidate.length * elementSize;
        const rom = candidate.romLabel !== undefined;
        if (!rom && total + bytes > ZP_STATIC_MAX_TOTAL) continue;
        if (!rom) total += bytes;
        const index = S.zpStaticArrays.length;
        const entry: ZpStaticArray = {
            defToken: candidate.def.token,
            name: candidate.name,
            slotAddress: candidate.def.address,
            label: candidate.romLabel ?? `ZPSTATIC_${index}`,
            initLabel: !rom && candidate.initBytes !== undefined
                ? `ZPSTATIC_INIT_${index}` : undefined,
            length: candidate.length,
            elementSize,
            initBytes: candidate.initBytes,
            rom,
        };
        S.zpStaticArrays.push(entry);
        S.zpStaticByDef.set(entry.defToken, entry);
        for (const assignment of candidate.assignments) {
            S.zpStaticByAssignment.set(assignment, entry);
        }
    }
}

// Derived-pointer strength reduction (LICM for the index). In a
// while body with no call and no inline asm, an access
// arr at [expr + invariant] -- invariant a byte variable not
// assigned in the body, or a literal -- becomes
// LDA (derived),Y with Y = expr and derived = arr base +
// invariant computed once before the loop, provided the range
// analysis proves exprMax + invariantMax <= 255: the byte
// addition in the source wraps modulo 256, the pointer addition
// does not, so without that proof the transformation would read
// 256 bytes past the wrapped element. The plasma shape is the
// cross-statement form idx: [col at x] + rowval followed by
// fold at idx; that fuses only when idx is a byte variable whose
// every read in the whole program is such an access in this
// loop, the assignment immediately precedes the use statement,
// expr is pure, and the use statement compiles in the register
// path -- then the assignment itself is dead and is skipped,
// which is where the ADC/STA/TAY saving comes from. The derived
// pointer lives in a ZPC slot: a free slot if one remains, else
// the array's own base-cache slot when every access to that
// array in the body is a derived one (the base is restored
// after the loop). Change through a derived pointer is the
// same proof in the store direction.
export type ZpDerivedCandidate = {
    key: string,
    arrayAddress: number,
    arrayName: string,
    invAddress?: number,
    invName?: string,
    invLiteral?: number,
    uses: Token[],
    fusedAssignments: Token[],
};
export function zpUnwrapExpr(ast: Token): Token {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    return token;
}

export function zpEitherBranchParts(token: Token): { statements: Token[], expr: Token } | undefined {
    let branch = token;
    while ((branch.type === "block" || branch.type === "group") && branch.childs.length === 1
        && (branch.childs[0].type === "block" || branch.childs[0].type === "group")) {
        branch = branch.childs[0];
    }
    if ((branch.type === "block" || branch.type === "group") && branch.childs.length > 1) {
        const statements = branch.childs.slice(0, -1);
        const expr = zpUnwrapExpr(branch.childs[branch.childs.length - 1]);
        let bad = false;
        const scan = (t: Token) => {
            // A local value definition is an ordinary
            // statement (the profile macro's 'start time);
            // a function/struct definition, return or
            // foreach keeps the classic path.
            if (["ref_block","struct","return","foreach"].includes(t.type)) bad = true;
            if (t.type === "lit_word" && t.childs[0]?.type === "ref_block") bad = true;
            for (const c of t.childs) scan(c);
        };
        statements.forEach(scan);
        if (bad) return undefined;
        return { statements, expr };
    }
    return { statements: [], expr: zpUnwrapExpr(token) };
}

// Statements of a block value expression ([ 'start time
// ... [end - start] * 16 ], the profile shape, and the
// ['ok streq a b ok] string-compare template): compiled
// as ordinary statements, then the final expression
// lands in the destination register. The register-need
// proofs report the full register file for such a block,
// so it is only admitted at R0 where the statements
// clobbering temporaries harms nothing live.
export function zpBlockValueParts(ast: Token):
    { statements: Token[], expr: Token } | undefined {
    if ((ast.type !== "block" && ast.type !== "group")
        || ast.childs.length <= 1) return undefined;
    const parts = zpEitherBranchParts(ast);
    return parts !== undefined && parts.statements.length > 0
        ? parts : undefined;
}
export function zpBlockStatementsAsm(statements: Token[]): Assembly {
    return statements.flatMap(statement =>
        compileNode(S.vocabulary, statement, S.compileTarget as Target));
}

// Split a byte plus into (expr, invariant) when one operand is
// a byte variable or a literal and the range analysis proves
// the sum cannot wrap. Either operand order qualifies.
export function zpDerivedPlusParts(ast: Token): {
    expr: Token, invAddress?: number, invName?: string,
    invLiteral?: number, invKey: string,
} | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "plus" || token.out !== "byte" || token.childs.length !== 2) {
        return undefined;
    }
    for (const [exprSide, invSide] of [[0, 1], [1, 0]] as const) {
        const expr = token.childs[exprSide];
        const inv = zpUnwrapExpr(token.childs[invSide]);
        if (!zpIsByteExpr(expr) || !zpIsPureExpr(expr)) continue;
        const literal = zpConstantLiteral(inv);
        if (literal !== undefined && literal >= 0 && literal <= 255) {
            if (zpByteMaxOf(expr) + literal <= 255) {
                return { expr, invLiteral: literal, invKey: `lit${literal}` };
            }
            continue;
        }
        if (inv.type === "word" && inv.childs.length === 0 && inv.out === "byte") {
            const variable = zpScalarVariable(inv);
            if (variable !== undefined && variable.size === 1
                && zpByteMaxOf(expr) + zpByteMaxOf(inv) <= 255) {
                return {
                    expr, invAddress: variable.address, invName: inv.txt,
                    invKey: `var${variable.address}`,
                };
            }
        }
    }
    return undefined;
}

export function zpStatementZpCompilable(ast: Token): boolean {
    if (zpTokenContainsNewInteger(ast)) return false;
    // A splice group/block around statements is transparent:
    // either branches arrive as block[group[statement]],
    // and compile() already walks through the group.
    if ((ast.type === "group" || ast.type === "block")
        && ast.childs.length >= 1) {
        return ast.childs.every((statement) =>
            (statement.type === "inc" || statement.type === "dec")
            || zpStatementZpCompilable(statement));
    }
    if (ast.type === "either" && ast.childs.length === 3 && ast.out === "void") {
        if (ast.childs[0].out !== "bool" || !zpIsPureExpr(ast.childs[0])) return false;
        const needed = zpBoolBranchRegistersNeeded(ast.childs[0]);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return false;
        return [ast.childs[1], ast.childs[2]].every((branch) =>
            branch.type === "block" && branch.childs.every((statement) =>
                statement.type === "inc" || statement.type === "dec" || zpStatementZpCompilable(statement)));
    }
    if (ast.type === "if" && ast.childs.length === 2) {
        // A data-dependent branch inside a counted loop: pure
        // condition (no call can clobber X or the cache slots)
        // and a body of register statements. The unroll plan
        // already excludes nested loops, returns, definitions
        // and assignments to the index/bound anywhere inside.
        if (ast.childs[0].out !== "bool" || !zpIsPureExpr(ast.childs[0])) return false;
        const needed = zpBoolBranchRegistersNeeded(ast.childs[0]);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return false;
        const body = ast.childs[1];
        if (body.type !== "block") return false;
        return body.childs.every((statement) =>
            statement.type === "inc" || statement.type === "dec" || zpStatementZpCompilable(statement));
    }
    if (ast.type === "poke" && ast.childs.length === 2) {
        const value = zpExprRegistersNeeded(ast.childs[1]);
        const address = zpExprRegistersNeeded(ast.childs[0]);
        return value !== undefined && address !== undefined
            && Math.max(value, 1 + address) <= ZP_REGISTER_COUNT;
    }
    if (ast.type === "set_word" || ast.type === "lit_word") {
        if (ast.childs.length !== 1
            || (zpScalarVariable(ast) === undefined
                && zpLongVariable(ast) === undefined)) return false;
        const needed = zpExprRegistersNeeded(ast.childs[0]);
        return needed !== undefined && needed <= ZP_REGISTER_COUNT;
    }
    if (ast.type === "__prin" && ast.childs.length === 2) {
        const expr = ast.childs[0];
        const needed = zpIsWide64Type(expr.out)
            ? zp64RegistersNeeded(expr)
            : zpIsPairType(expr.out)
            ? zpPairExprRegistersNeeded(expr)
            : zpIsStructType(expr.out)
                ? zpStructExprRegistersNeeded(expr)
                : zpExprRegistersNeeded(expr);
        return needed !== undefined && needed <= ZP_REGISTER_COUNT;
    }
    if (ast.type === "set_arrow" && ast.childs.length === 3) {
        return zpSetArrowZpNeeded(ast) !== undefined;
    }
    if (ast.type === "change" && ast.childs.length === 3) {
        if (zpStructArrayVariable(ast.childs[0]) !== undefined) {
            const value = zpStructExprRegistersNeeded(ast.childs[2]);
            const index = zpExprRegistersNeeded(ast.childs[1]);
            return value !== undefined && index !== undefined
                && Math.max(value, index) <= ZP_REGISTER_COUNT;
        }
        const array = zpArrayVariable(ast.childs[0]);
        if (array === undefined) return false;
        const value = zpExprRegistersNeeded(ast.childs[2]);
        const index = zpExprRegistersNeeded(ast.childs[1]);
        // A Long value occupies R0/R1, so the index evaluates
        // at R2; a narrow value leaves the index at R1.
        const valueWidth = array.elementSize === 4 ? 2 : 1;
        return value !== undefined && index !== undefined
            && Math.max(value, valueWidth + index) <= ZP_REGISTER_COUNT;
    }
    return false;
}

export function zpLoopDerivedPlan(body: Token): {
    candidates: ZpDerivedCandidate[], plainArrayUses: Set<number>,
} {
    const candidates = new Map<string, ZpDerivedCandidate>();
    const plainArrayUses = new Set<number>();
    let forbidden = false;
    const reassignedArrays = new Set<number>();
    const scanAssigned = (token: Token) => {
        if (token.type === "asm" || token.type === "ref_block") forbidden = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)) forbidden = true;
        }
        if (token.type === "set_word" || token.type === "lit_word") {
            const array = zpArrayVariable(token);
            if (array !== undefined) reassignedArrays.add(array.address);
        }
        for (const child of token.childs) scanAssigned(child);
    };
    scanAssigned(body);
    if (forbidden) return { candidates: [], plainArrayUses };

    const addCandidate = (
        arrayAddress: number, arrayName: string,
        parts: NonNullable<ReturnType<typeof zpDerivedPlusParts>>,
        use: Token, fusedAssignment?: Token,
    ) => {
        const key = `${arrayAddress}:${parts.invKey}`;
        let candidate = candidates.get(key);
        if (candidate === undefined) {
            candidate = {
                key, arrayAddress, arrayName,
                invAddress: parts.invAddress, invName: parts.invName,
                invLiteral: parts.invLiteral, uses: [], fusedAssignments: [],
            };
            candidates.set(key, candidate);
        }
        candidate.uses.push(use);
        if (fusedAssignment !== undefined
            && !candidate.fusedAssignments.includes(fusedAssignment)) {
            candidate.fusedAssignments.push(fusedAssignment);
        }
        return candidate;
    };
    const invariantOk = (parts: NonNullable<ReturnType<typeof zpDerivedPlusParts>>): boolean => {
        if (parts.invAddress === undefined) return true;
        // The invariant variable must not be assigned in the
        // body; its value at loop entry is the hoisted offset.
        let ok = true;
        const scan = (token: Token) => {
            if ((token.type === "set_word" || token.type === "lit_word")
                && zpWideScalarVariable(token) !== undefined
                && zpWideScalarVariable(token)!.address <= parts.invAddress!
                && parts.invAddress! < zpWideScalarVariable(token)!.address
                    + zpWideScalarVariable(token)!.size) ok = false;
            if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1
                && zpWideScalarVariable(token.childs[0]) !== undefined
                && zpWideScalarVariable(token.childs[0])!.address <= parts.invAddress!
                && parts.invAddress! < zpWideScalarVariable(token.childs[0])!.address
                    + zpWideScalarVariable(token.childs[0])!.size) ok = false;
            for (const child of token.childs) scan(child);
        };
        scan(body);
        return ok;
    };

    // Cross-statement form first: assignment immediately followed
    // by a register-path statement whose only reads of the index
    // variable are derived accesses. Every read of the variable
    // in the whole program must be one of those accesses in this
    // body, or skipping the assignment would be observable.
    const fusedUseTokens = new Set<Token>();
    const fusedInfo = new Map<Token, { expr: Token, key: string }>();
    const scanSequences = (token: Token) => {
        if (token.type === "block" || token.type === "prog") {
            for (let i = 0; i + 1 < token.childs.length; i++) {
                const assignment = token.childs[i];
                const useStatement = token.childs[i + 1];
                if (assignment.type !== "set_word" || assignment.childs.length !== 1) continue;
                const indexVariable = zpScalarVariable(assignment);
                if (indexVariable === undefined || indexVariable.size !== 1) continue;
                const indexDef = zpValueDef(assignment);
                if (indexDef === undefined) continue;
                const parts = zpDerivedPlusParts(assignment.childs[0]);
                if (parts === undefined || !invariantOk(parts)) continue;
                if (zpExprReferencesDef(parts.expr, indexDef.token)) continue;
                if (!zpStatementZpCompilable(useStatement)) continue;
                // Derived accesses of the index variable inside
                // the use statement, in value position only.
                const uses: { at: Token, arrayAddress: number, arrayName: string }[] = [];
                let otherReads = 0;
                const scanUse = (node: Token, inValue: boolean) => {
                    if (node.type === "word" && node.childs.length === 0
                        && zpValueDef(node)?.token === indexDef.token) {
                        otherReads++;
                        return;
                    }
                    if ((node.type === "at" || node.type === "change")
                        && node.childs.length >= 2 && inValue) {
                        const array = zpArrayVariable(node.childs[0]);
                        const index = zpUnwrapExpr(node.childs[1]);
                        if (array !== undefined && array.elementSize === 1
                            && index.type === "word" && index.childs.length === 0
                            && zpValueDef(index)?.token === indexDef.token
                            && !reassignedArrays.has(array.address)) {
                            uses.push({
                                at: node, arrayAddress: array.address,
                                arrayName: node.childs[0].txt,
                            });
                            return;
                        }
                    }
                    node.childs.forEach((child, childIndex) => {
                        const childInValue = inValue
                            && !(node.type === "poke" && childIndex === 0)
                            && !(node.type === "change" && childIndex !== 2);
                        scanUse(child, childInValue);
                    });
                };
                scanUse(useStatement, true);
                if (uses.length === 0 || otherReads > 0) continue;
                // All reads in the program are these accesses.
                const allReads = S.zpScalarReads.get(indexDef.token) ?? [];
                const useIndexTokens = new Set(uses.map(u => zpUnwrapExpr(u.at.childs[1])));
                if (!allReads.every(read => useIndexTokens.has(read))) continue;
                for (const use of uses) {
                    const candidate = addCandidate(
                        use.arrayAddress, use.arrayName, parts, use.at, assignment);
                    fusedUseTokens.add(use.at);
                    fusedInfo.set(use.at, { expr: parts.expr, key: candidate.key });
                }
            }
        }
        for (const child of token.childs) scanSequences(child);
    };
    scanSequences(body);

    // Direct form, and plain-use accounting for slot reuse.
    const scanAccesses = (token: Token) => {
        if ((token.type === "at" || token.type === "change") && token.childs.length >= 2) {
            const array = zpArrayVariable(token.childs[0]);
            if (array !== undefined && array.elementSize === 1
                && zpIsByteExpr(token.childs[1])) {
                if (fusedUseTokens.has(token)) {
                    // Already a derived candidate above.
                } else {
                    const parts = reassignedArrays.has(array.address)
                        ? undefined : zpDerivedPlusParts(token.childs[1]);
                    if (parts !== undefined && invariantOk(parts)) {
                        addCandidate(array.address, token.childs[0].txt, parts, token);
                    } else {
                        plainArrayUses.add(array.address);
                    }
                }
            } else if (array !== undefined && !fusedUseTokens.has(token)) {
                // Any other access shape (number index, number
                // elements) reads the cached base as-is, so the
                // base slot must not be reused for a derived
                // pointer in this loop.
                plainArrayUses.add(array.address);
            }
        }
        for (const child of token.childs) scanAccesses(child);
    };
    scanAccesses(body);
    // Stash fused info on the candidates for the allocator.
    for (const candidate of candidates.values()) {
        for (const use of candidate.uses) {
            const info = fusedInfo.get(use);
            if (info !== undefined) S.zpFusedIndexExpr.set(use, info);
        }
    }
    return { candidates: [...candidates.values()], plainArrayUses };
}

// The derived pointer and residual index expression for an
// at/change access, when this loop allocated one.
export function zpDerivedIndex(atToken: Token, array: { address: number, elementSize: number }):
    { pointer: string, expr: Token } | undefined {
    if (array.elementSize !== 1) return undefined;
    const fused = S.zpFusedIndexExpr.get(atToken);
    if (fused !== undefined) {
        const pointer = S.zpDerivedCache.get(fused.key);
        return pointer === undefined ? undefined : { pointer, expr: fused.expr };
    }
    const parts = zpDerivedPlusParts(atToken.childs[1]);
    if (parts === undefined) return undefined;
    const pointer = S.zpDerivedCache.get(`${array.address}:${parts.invKey}`);
    return pointer === undefined ? undefined : { pointer, expr: parts.expr };
}

// The one primitive: three-way compare of R<reg> against
// R<reg+1>, materialising the selected boolean (0 or 1) in R<reg>.
// High byte first, like the classic stack code, so the common
// case where the high bytes differ decides in a few cycles.
// Signed (SNumber promotion): biasing both high bytes by
// XOR $80 turns the signed order into the unsigned one.
// An immediate right high byte biases at compile time;
// otherwise the left register's high byte biases in place
// (dead after the compare) and the right high byte biases
// in the accumulator against it, swapping the less and
// greater branches -- a direct slot on the right is read,
// never written. Equality is the same bits either way.
export function zpCompareToBoolAsm(reg: number, type: TokenType, byteOperands = false, needHigh = true, rightRef?: string, rightHighRef?: string, signed = false): Assembly {
    const truth = zpComparisonTruth(type)!;
    const id = S.zpLabelIndex++;
    const less = `zp_cmp_less_${id}`;
    const equal = `zp_cmp_equal_${id}`;
    const greater = `zp_cmp_greater_${id}`;
    const done = `zp_cmp_done_${id}`;
    const outcome = (label: string, value: boolean) => [
        `${label}:`,
        `LDA #${value ? 1 : 0}`,
        `JMP ${done}`,
    ];
    const signedHigh: Assembly = !signed || type === "eq" ? [] :
        rightHighRef !== undefined && rightHighRef.startsWith("#")
            ? [`LDA R${reg}+1`, "EOR #$80",
                `CMP #${Number(rightHighRef.slice(1)) ^ 128}`,
                `BCC ${less}`, `BNE ${greater}`]
            : [`LDA R${reg}+1`, "EOR #$80", `STA R${reg}+1`,
                `LDA ${rightHighRef ?? `R${reg + 1}+1`}`, "EOR #$80",
                `CMP R${reg}+1`, `BCC ${greater}`, `BNE ${less}`];
    return [
        `; zp: ${signed ? "signed" : "unsigned"} three-way compare R${reg} against ${rightRef ?? `R${reg + 1}`}${byteOperands ? " (byte operands)" : ""}, select ${type}`,
        ...(byteOperands ? [] : signedHigh.length > 0 ? signedHigh : [
            `LDA R${reg}+1`,
            `CMP ${rightHighRef ?? `R${reg + 1}+1`}`,
            `BCC ${less}`,
            `BNE ${greater}`,
        ]),
        `LDA R${reg}`,
        `CMP ${rightRef ?? `R${reg + 1}`}`,
        `BCC ${less}`,
        `BNE ${greater}`,
        ...outcome(equal, truth.equal),
        ...outcome(less, truth.less),
        // Greater outcome last: it falls through to done, so
        // it needs no JMP.
        `${greater}:`,
        `LDA #${truth.greater ? 1 : 0}`,
        `${done}:`,
        `STA R${reg}`,
        ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
    ];
}

// The same comparison consumed by a branch instead of a boolean
// value, so if/while never materialise 0/1 just to test it.
// Equality (and byte operands) keep the three-way primitive:
// each outcome jumps straight to the body or to the end,
// selected by the truth table, through short trampolines
// because the body can exceed the 6502 branch range.
//
// A relational Number comparison needs no three-way split: one
// unsigned 16-bit subtraction decides it on the carry alone.
// Subtracting in the direction whose borrow is the relation
// (left-right for < and >=, right-left for > and <=) makes a
// single BCC/BCS the whole test, equality included: left<right
// borrows, left>=right does not, and symmetrically for the
// swapped direction. The caller says which label physically
// follows the emitted code (the body in an if/while, the mid
// label in and/or), so that outcome falls through and only the
// other pays a trampoline JMP.
export function zpCompareBranchAsm(reg: number, type: TokenType, negate: boolean, body: string, end: string, byteOperands = false, rightRef?: string, rightHighRef?: string, leftRef?: string, leftHighRef?: string, fallthrough: "body" | "end" = "body", signed = false): Assembly {
    // Slot against an immediate bound, the loop-guard shape
    // i < 8191: compare high bytes first, so the common
    // less-than outcome is LDA/CMP/BCC instead of a 16-bit
    // subtraction. Less falls through last; equal and
    // greater take JMP trampolines to their far labels.
    if (!byteOperands && type !== "eq" && leftRef !== undefined
        && rightRef !== undefined && rightRef.startsWith("#")
        && rightHighRef !== undefined && rightHighRef.startsWith("#")) {
        const truth = zpComparisonTruth(type)!;
        const id = S.zpLabelIndex++;
        const less = `zp_br_less_${id}`;
        const greater = `zp_br_greater_${id}`;
        const target = (value: boolean) => (value !== negate) ? body : end;
        const fallthroughLabel = fallthrough === "body" ? body : end;
        const lessFallsThrough = target(truth.less) === fallthroughLabel;
        const outcome = (label: string, value: boolean) => [
            `${label}:`,
            `JMP ${target(value)}`,
        ];
        return [
            `; zp: ${signed ? "signed" : "unsigned"} high-first compare ${leftRef} against ${rightRef}, branch on ${negate ? "not " : ""}${type}`,
            `LDA ${leftHighRef ?? `R${reg}+1`}`,
            ...(signed ? ["EOR #$80"] : []),
            `CMP ${signed ? `#${Number(rightHighRef.slice(1)) ^ 128}` : rightHighRef}`,
            `BCC ${less}`,
            `BNE ${greater}`,
            `LDA ${leftRef}`,
            `CMP ${rightRef}`,
            `BCC ${less}`,
            `BNE ${greater}`,
            `JMP ${target(truth.equal)}`,
            ...(lessFallsThrough
                ? [...outcome(greater, truth.greater), `${less}:`]
                : [...outcome(less, truth.less), `${greater}:`,
                    `JMP ${target(truth.greater)}`]),
        ];
    }
    if (!byteOperands && type !== "eq") {
        const left = leftRef ?? `R${reg}`;
        const leftHigh = leftHighRef ?? `R${reg}+1`;
        const right = rightRef ?? `R${reg + 1}`;
        const rightHigh = rightHighRef ?? `R${reg + 1}+1`;
        // minuend - subtrahend; carry set means minuend >=
        // subtrahend. For < and >= that is left-right with the
        // relation true on carry clear/set respectively; for
        // > and <= the swapped subtraction flips both.
        const swap = type === "gt" || type === "lteq";
        const minuend = swap ? right : left;
        const minuendHigh = swap ? rightHigh : leftHigh;
        const subtrahend = swap ? left : right;
        const subtrahendHigh = swap ? leftHigh : rightHigh;
        let trueOnCarrySet = type === "gteq" || type === "lteq";
        if (negate) trueOnCarrySet = !trueOnCarrySet;
        const id = S.zpLabelIndex++;
        const skip = `zp_br_sub_${id}`;
        if (signed) {
            // Signed less of minuend against subtrahend is
            // N xor V after the high subtraction; EOR #$80
            // on overflow folds it into N alone. The
            // relation is true on signed-less for < and >
            // (the swapped subtraction), false on it for
            // >= and <=, exactly the carry table inverted
            // in the other flag.
            let trueOnSignedLess = type === "lt" || type === "gt";
            if (negate) trueOnSignedLess = !trueOnSignedLess;
            const branchOnLess = fallthrough === "body"
                ? trueOnSignedLess : !trueOnSignedLess;
            const noFlip = `zp_br_sflip_${id}`;
            return [
                `; zp: signed subtraction compare ${left} against ${right}, branch on ${negate ? "not " : ""}${type}`,
                "SEC",
                `LDA ${minuend}`,
                `SBC ${subtrahend}`,
                `LDA ${minuendHigh}`,
                `SBC ${subtrahendHigh}`,
                `BVC ${noFlip}`,
                "EOR #$80",
                `${noFlip}:`,
                `${branchOnLess ? "BMI" : "BPL"} ${skip}`,
                `JMP ${fallthrough === "body" ? end : body}`,
                `${skip}:`,
            ];
        }
        // Branch over the JMP on the outcome that falls
        // through to the label the caller emits next; the
        // other outcome takes the JMP, which reaches as far
        // as the body or end can be.
        const branchCarrySet = fallthrough === "body"
            ? trueOnCarrySet : !trueOnCarrySet;
        return [
            `; zp: unsigned subtraction compare ${left} against ${right}, branch on ${negate ? "not " : ""}${type}`,
            "SEC",
            `LDA ${minuend}`,
            `SBC ${subtrahend}`,
            `LDA ${minuendHigh}`,
            `SBC ${subtrahendHigh}`,
            `${branchCarrySet ? "BCS" : "BCC"} ${skip}`,
            `JMP ${fallthrough === "body" ? end : body}`,
            `${skip}:`,
        ];
    }
    const truth = zpComparisonTruth(type)!;
    const id = S.zpLabelIndex++;
    const left = leftRef ?? `R${reg}`;
    const right = rightRef ?? `R${reg + 1}`;
    const comment = `; zp: unsigned three-way compare ${left} against ${right}${byteOperands ? " (byte operands)" : ""}, branch on ${negate ? "not " : ""}${type}`;
    if (type === "eq") {
        // Equality needs only the zero flag: one CMP per byte
        // and a branch over the JMP to the far label, with
        // the outcome matching the caller's fallthrough label
        // falling through. No three-way split, no trampoline
        // per outcome.
        const trueLabel = negate ? end : body;
        const falseLabel = negate ? body : end;
        const skip = `zp_br_eq_skip_${id}`;
        const unequal = `zp_br_eq_unequal_${id}`;
        if (fallthrough === (negate ? "end" : "body")) {
            return [
                comment,
                ...(byteOperands ? [] : [
                    `LDA ${leftHighRef ?? `R${reg}+1`}`,
                    `CMP ${rightHighRef ?? `R${reg + 1}+1`}`,
                    `BNE ${unequal}`,
                ]),
                `LDA ${left}`,
                `CMP ${right}`,
                `BEQ ${skip}`,
                `${unequal}:`,
                `JMP ${falseLabel}`,
                `${skip}:`,
            ];
        }
        return [
            comment,
            ...(byteOperands ? [] : [
                `LDA ${leftHighRef ?? `R${reg}+1`}`,
                `CMP ${rightHighRef ?? `R${reg + 1}+1`}`,
                `BNE ${skip}`,
            ]),
            `LDA ${left}`,
            `CMP ${right}`,
            `BNE ${skip}`,
            `JMP ${trueLabel}`,
            `${skip}:`,
        ];
    }
    const less = `zp_br_less_${id}`;
    const equal = `zp_br_equal_${id}`;
    const greater = `zp_br_greater_${id}`;
    const target = (value: boolean) => (value !== negate) ? body : end;
    const outcome = (label: string, value: boolean) => [
        `${label}:`,
        `JMP ${target(value)}`,
    ];
    // One of less/greater always targets the label the caller
    // emits next (relational truth tables here are byte
    // operands; Number relational took the subtraction path
    // above). Put that outcome last with no JMP: it falls
    // through to its target. Equal keeps its trampoline: it
    // is reached by falling through the second BNE, so moving
    // it last would cost a JMP over the others.
    const fallthroughLabel = fallthrough === "body" ? body : end;
    const lessFallsThrough = target(truth.less) === fallthroughLabel;
    return [
        comment,
        ...(byteOperands ? [] : [
            `LDA ${leftHighRef ?? `R${reg}+1`}`,
            `CMP ${rightHighRef ?? `R${reg + 1}+1`}`,
            `BCC ${less}`,
            `BNE ${greater}`,
        ]),
        `LDA ${left}`,
        `CMP ${right}`,
        `BCC ${less}`,
        `BNE ${greater}`,
        ...outcome(equal, truth.equal),
        ...(lessFallsThrough
            ? [...outcome(greater, truth.greater), `${less}:`]
            : [...outcome(less, truth.less), `${greater}:`]),
    ];
}

// Long comparison to a boolean: the three-way primitive at
// four bytes. The left operand is the register pair at
// R<reg>/R<reg+1>; the right operand is four byte references
// (a direct zero-page Long slot, immediates, or the pair at
// R<reg+2>/R<reg+3>), compared most significant byte first.
export function zpLongCompareToBoolAsm(reg: number, type: TokenType, rightRefs: string[], signed = false): Assembly {
    const truth = zpComparisonTruth(type)!;
    const id = S.zpLabelIndex++;
    const less = `zp_lcmp_less_${id}`;
    const equal = `zp_lcmp_equal_${id}`;
    const greater = `zp_lcmp_greater_${id}`;
    const done = `zp_lcmp_done_${id}`;
    const left = zpLongRegBytes(reg);
    const outcome = (label: string, value: boolean) => [
        `${label}:`,
        `LDA #${value ? 1 : 0}`,
        `JMP ${done}`,
    ];
    const compare: Assembly = [];
    for (let k = 3; k >= 0; k--) {
        if (signed && k === 3 && type !== "eq") {
            const right = rightRefs[k];
            if (right.startsWith("#")) {
                compare.push(`LDA ${left[k]}`, "EOR #$80",
                    `CMP #${Number(right.slice(1)) ^ 128}`,
                    `BCC ${less}`, `BNE ${greater}`);
            } else {
                compare.push(`LDA ${right}`, "EOR #$80", "PHA",
                    `LDA ${left[k]}`, "EOR #$80", "STA TOS",
                    "PLA", "CMP TOS", `BCC ${greater}`, `BNE ${less}`);
            }
        } else {
            compare.push(`LDA ${left[k]}`, `CMP ${rightRefs[k]}`,
                `BCC ${less}`, `BNE ${greater}`);
        }
    }
    return [
        `; zp: ${signed ? "signed" : "unsigned"} 32-bit three-way compare R${reg}/R${reg + 1} against ${rightRefs[0]}.., select ${type}`,
        ...compare,
        ...outcome(equal, truth.equal),
        ...outcome(less, truth.less),
        `${greater}:`,
        `LDA #${truth.greater ? 1 : 0}`,
        `${done}:`,
        `STA R${reg}`,
        "LDA #0",
        `STA R${reg}+1`,
    ];
}

// Long comparison consumed by a branch: a relational test is
// one 32-bit subtraction decided on the final carry, exactly
// as the 16-bit form; equality is a CMP per byte. Left and
// right are four byte references each (register pair, direct
// slot or immediates).
export function zpLongCompareBranchAsm(type: TokenType, negate: boolean, body: string, end: string,
    leftRefs: string[], rightRefs: string[], fallthrough: "body" | "end" = "body", signed = false): Assembly {
    const id = S.zpLabelIndex++;
    if (type !== "eq") {
        const swap = type === "gt" || type === "lteq";
        const minuend = swap ? rightRefs : leftRefs;
        const subtrahend = swap ? leftRefs : rightRefs;
        let trueOnCarrySet = type === "gteq" || type === "lteq";
        if (negate) trueOnCarrySet = !trueOnCarrySet;
        const skip = `zp_lbr_sub_${id}`;
        const branchCarrySet = fallthrough === "body"
            ? trueOnCarrySet : !trueOnCarrySet;
        const subtract: Assembly = ["SEC"];
        for (let k = 0; k < 4; k++) {
            subtract.push(`LDA ${minuend[k]}`, `SBC ${subtrahend[k]}`);
        }
        if (signed) {
            let trueOnSignedLess = type === "lt" || type === "gt";
            if (negate) trueOnSignedLess = !trueOnSignedLess;
            const branchOnLess = fallthrough === "body"
                ? trueOnSignedLess : !trueOnSignedLess;
            const noFlip = `zp_lbr_sflip_${id}`;
            return [
                `; zp: signed 32-bit subtraction compare ${leftRefs[0]}.. against ${rightRefs[0]}.., branch on ${negate ? "not " : ""}${type}`,
                ...subtract,
                `BVC ${noFlip}`, "EOR #$80", `${noFlip}:`,
                `${branchOnLess ? "BMI" : "BPL"} ${skip}`,
                `JMP ${fallthrough === "body" ? end : body}`,
                `${skip}:`,
            ];
        }
        return [
            `; zp: unsigned 32-bit subtraction compare ${leftRefs[0]}.. against ${rightRefs[0]}.., branch on ${negate ? "not " : ""}${type}`,
            ...subtract,
            `${branchCarrySet ? "BCS" : "BCC"} ${skip}`,
            `JMP ${fallthrough === "body" ? end : body}`,
            `${skip}:`,
        ];
    }
    const trueLabel = negate ? end : body;
    const falseLabel = negate ? body : end;
    const skip = `zp_lbr_eq_skip_${id}`;
    const unequal = `zp_lbr_eq_unequal_${id}`;
    const compare: Assembly = [];
    if (fallthrough === (negate ? "end" : "body")) {
        for (let k = 3; k >= 1; k--) {
            compare.push(`LDA ${leftRefs[k]}`, `CMP ${rightRefs[k]}`, `BNE ${unequal}`);
        }
        compare.push(`LDA ${leftRefs[0]}`, `CMP ${rightRefs[0]}`,
            `BEQ ${skip}`, `${unequal}:`, `JMP ${falseLabel}`, `${skip}:`);
    } else {
        for (let k = 3; k >= 0; k--) {
            compare.push(`LDA ${leftRefs[k]}`, `CMP ${rightRefs[k]}`, `BNE ${skip}`);
        }
        compare.push(`JMP ${trueLabel}`, `${skip}:`);
    }
    return [
        `; zp: unsigned 32-bit equality compare ${leftRefs[0]}.. against ${rightRefs[0]}.., branch on ${negate ? "not " : ""}eq`,
        ...compare,
    ];
}

// Shift a Long in place by a literal count, on four byte
// references (register pair or variable slot): a bit shift
// by count%8 through the carry chain, then a byte move by
// count/8. Count 8 is the pure byte move the CRC form
// x: x shr 8 wants; count >= 32 is the defined 0.
export function zpLongShiftAsm(bytes: string[], type: "shl" | "shr", count: number, signed = false): Assembly {
    if (count >= 32) return ["LDA #0", ...bytes.map(b => `STA ${b}`)];
    if (count === 0) return [];
    const byteShift = Math.floor(count / 8);
    const bitShift = count % 8;
    const asm: Assembly = [];
    for (let i = 0; i < bitShift; i++) {
        if (type === "shl") {
            asm.push(`ASL ${bytes[0]}`, `ROL ${bytes[1]}`,
                `ROL ${bytes[2]}`, `ROL ${bytes[3]}`);
        } else if (signed) {
            asm.push(`LDA ${bytes[3]}`, "CMP #$80",
                `ROR ${bytes[3]}`, `ROR ${bytes[2]}`,
                `ROR ${bytes[1]}`, `ROR ${bytes[0]}`);
        } else {
            asm.push(`LSR ${bytes[3]}`, `ROR ${bytes[2]}`,
                `ROR ${bytes[1]}`, `ROR ${bytes[0]}`);
        }
    }
    if (byteShift > 0) {
        if (type === "shl") {
            for (let k = 3; k >= byteShift; k--) {
                asm.push(`LDA ${bytes[k - byteShift]}`, `STA ${bytes[k]}`);
            }
            asm.push("LDA #0");
            for (let k = 0; k < byteShift; k++) asm.push(`STA ${bytes[k]}`);
        } else {
            for (let k = 0; k + byteShift < 4; k++) {
                asm.push(`LDA ${bytes[k + byteShift]}`, `STA ${bytes[k]}`);
            }
            if (signed) {
                asm.push(`LDA ${bytes[3]}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF");
            } else asm.push("LDA #0");
            for (let k = 4 - byteShift; k < 4; k++) asm.push(`STA ${bytes[k]}`);
        }
    }
    return asm;
}

// --- Division and modulo by a constant ---
// Constant specialisation, the same principle as the element-size
// scaling in at/change: when the divisor is a literal power of
// two, division is a logical shift right and modulo is a mask,
// so no DIV16/MOD16 routine is needed at all. Any other divisor
// falls back to the classic stack path; no generic register
// division is introduced. Semantics match the classic c64 path:
// unsigned 16-bit (DIV16WITHMOD is an unsigned shift/subtract
// loop, and the classic div already shifts for powers of two up
// to 256), unsigned like every target. Returns the
// shift count log2(K) for K = 1, 2, 4, ..., 32768, else undefined.
export function zpPow2DivisorShift(ast: Token): number | undefined {
    if (ast.type !== "literal" || (ast.out !== "number" && ast.out !== "byte")) return undefined;
    const k = getNumberFromLiteral(ast.txt);
    if (k < 1 || k > 32768 || (k & (k - 1)) !== 0) return undefined;
    return Math.log2(k);
}

// Power-of-two divisor magnitude for a signed division:
// the literal may be negative (-2, -4, ..., -32768) or
// SNumber-typed; the quotient sign flips for a negative
// divisor, the remainder ignores its sign. Returns the
// shift and whether the divisor is negative.
export function zpSignedPow2Divisor(ast: Token):
    { shift: number, negative: boolean } | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "literal"
        || (token.out !== "number" && token.out !== "byte"
            && token.out !== "sbyte" && token.out !== "snumber"
            && token.out !== "slong")) return undefined;
    const k = getNumberFromLiteral(token.txt);
    const magnitude = Math.abs(k);
    if (magnitude < 1 || magnitude > 32768
        || (magnitude & (magnitude - 1)) !== 0) return undefined;
    return { shift: Math.log2(magnitude), negative: k < 0 };
}

// Power-of-two divisor for a Long dividend: a narrow literal
// widened, or a Long literal (256 !l, 65536 !l, up to
// 2147483648 !l), by exact constant value.
export function zpLongPow2DivisorShift(ast: Token): number | undefined {
    const k = zpLongConstant(ast);
    if (k === undefined || k < 1 || k > 2147483648) return undefined;
    const shift = Math.log2(k);
    return Number.isInteger(shift) ? shift : undefined;
}

// R<reg> = R<reg> / 2^shift, unsigned: logical shift right of
// the 16-bit pair. Shift 8 or more just moves the high byte down.
export function zpShiftRightAsm(reg: number, shift: number): Assembly {
    if (shift === 0) return [];
    if (shift === 15) {
        // Only bit 15 survives, into bit 0: through the carry
        // instead of seven accumulator shifts.
        return [`LDA R${reg}+1`, "ASL", "LDA #0", "ROL",
            `STA R${reg}`, "LDA #0", `STA R${reg}+1`];
    }
    if (shift === 8) {
        return [`LDA R${reg}+1`, `STA R${reg}`, "LDA #0", `STA R${reg}+1`];
    }
    if (shift > 8) {
        const asm: Assembly = [`LDA R${reg}+1`];
        for (let i = 8; i < shift; i++) asm.push("LSR");
        asm.push(`STA R${reg}`, "LDA #0", `STA R${reg}+1`);
        return asm;
    }
    if (shift >= 3) {
        // High byte rides in the accumulator: LSR A is two
        // cycles against five for LSR zp, ROR zp stays.
        const asm: Assembly = [`LDA R${reg}+1`];
        for (let i = 0; i < shift; i++) {
            asm.push("LSR");
            asm.push(`ROR R${reg}`);
        }
        asm.push(`STA R${reg}+1`);
        return asm;
    }
    const asm: Assembly = [];
    for (let i = 0; i < shift; i++) {
        asm.push(`LSR R${reg}+1`);
        asm.push(`ROR R${reg}`);
    }
    return asm;
}

// R<reg> = R<reg> % 2^shift: mask off everything above the low
// shift bits. For shift <= 8 the high byte is cleared; above
// that only the high byte needs masking, the low byte stays.
// Two's-complement negation of the 16-bit value in
// R<reg>, in place: 0 - x through the borrow chain.
export function zpNegate16Asm(reg: number, needHigh = true): Assembly {
    return [
        "SEC", "LDA #0", `SBC R${reg}`, `STA R${reg}`,
        ...(needHigh
            ? ["LDA #0", `SBC R${reg}+1`, `STA R${reg}+1`] : []),
    ];
}

export function zpMaskAsm(reg: number, shift: number): Assembly {
    if (shift === 0) return ["LDA #0", `STA R${reg}`, `STA R${reg}+1`];
    if (shift < 8) {
        return [`LDA R${reg}`, `AND #${(1 << shift) - 1}`, `STA R${reg}`, "LDA #0", `STA R${reg}+1`];
    }
    if (shift === 8) return ["LDA #0", `STA R${reg}+1`];
    return [`LDA R${reg}+1`, `AND #${(1 << (shift - 8)) - 1}`, `STA R${reg}+1`];
}

// A byte-typed sub-expression: its register result is a byte in
// the low half, zero-extended. Blocks are transparent.
// A comparison is a byte comparison when both sides are
// byte expressions, or one side is and the other is a
// literal that fits in a byte (the while c < 4 loop guard
// with a Byte counter): no high byte is ever compared.
export function zpByteCompareOperands(left: Token, right: Token): boolean {
    const smallLiteral = (token: Token): boolean => {
        const literal = zpConstantLiteral(token);
        return literal !== undefined && literal >= 0 && literal <= 255;
    };
    if (zpIntervalOf(left).hi <= 255 && zpIntervalOf(right).hi <= 255) return true;
    return (zpIsByteExpr(left) && (zpIsByteExpr(right) || smallLiteral(right)))
        || (zpIsByteExpr(right) && smallLiteral(left));
}

export function zpIsByteExpr(ast: Token): boolean {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) return zpIsByteExpr(ast.childs[0]);
    return ast.out === "byte";
}

// --- Multiplication by a constant ---
// The other constant specialisation, next to div/mod by a power
// of two: expr * K with K a literal is a shift/add/subtract
// chain on the register, no MUL16 routine and no data stack.
// K is factored as odd * 2^t: the odd part is built from signed
// digits (binary digits or non-adjacent form, whichever the cost
// model estimates cheaper: a shifted copy of the operand in the
// next register, added to or subtracted from the accumulator),
// then the result is shifted left t places. Semantics match the
// classic path exactly: the result type is number (mult always
// returns number, even for a byte operand, which is therefore
// zero-extended first) and the product wraps modulo 65536, the
// low 16 bits MUL16 returns. A constant whose chain is estimated
// too expensive, and any non-literal multiplier, fall back to
// the classic stack path; generic variable * variable is not
// introduced. The cost model counts roughly 10 cycles per
// 16-bit shift step, 22 per add/subtract term and 24 to copy the
// operand and clear the accumulator, against a MUL16 call plus
// two pushes at several hundred cycles; chains estimated above
// 340 cycles stay classic.
export type ZpMultTerm = { shift: number, sign: 1 | -1 };
export type ZpMultPlan = {
    k: number,
    // In-place forms need no scratch register: multiply by 0, 1
    // or a power of two is a clear, the identity or a shift.
    inPlaceShift?: number,
    terms: ZpMultTerm[],
    finalShift: number,
    estimatedCycles: number,
};

export function zpConstantLiteral(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpConstantLiteral(ast.childs[0]);
    }
    if (ast.type === "cast_byte" && ast.childs.length === 1) {
        const inner = zpConstantLiteral(ast.childs[0]);
        return inner === undefined ? undefined : inner & 255;
    }
    if (ast.type === "cast_number" && ast.childs.length === 1) {
        return zpConstantLiteral(ast.childs[0]);
    }
    if (ast.type === "cast_sbyte" && ast.childs.length === 1) {
        const inner = zpConstantLiteral(ast.childs[0]);
        if (inner === undefined) return undefined;
        const bits = inner & 255;
        return bits >= 128 ? bits + 0xFF00 : bits;
    }
    if (ast.type === "cast_snumber" && ast.childs.length === 1) {
        // Same bits, or the low 16 of a wider constant:
        // a Long literal truncates, a Byte zero-extends,
        // both already the constant's low bits here. A
        // wider signed constant has no narrow form and
        // its own literal check below refuses it.
        const child = zpUnwrapExpr(ast.childs[0]);
        if (child.type === "literal" && child.out === "long") {
            return getLongFromLiteral(child.txt) & 65535;
        }
        return zpConstantLiteral(ast.childs[0]);
    }
    const redirect = zpInlineRedirectFor(ast);
    // A redirected Long literal past 16 bits is not a narrow
    // constant: narrow consumers must not read it truncated.
    if (redirect?.kind === "literal") {
        return redirect.value <= 65535 ? redirect.value : undefined;
    }
    // A scalar whose interval collapsed to one value is a
    // compile-time constant for every narrow consumer: a
    // variable bound in a counted loop, a variable multiplier,
    // a shift count. The interval joins every assignment in
    // the program, so an exact interval means every write
    // stores that value; parameters and address-taken
    // variables are unknown and never collapse.
    const word = zpUnwrapExpr(ast);
    if (word.type === "word" && word.childs.length === 0) {
        const def = zpValueDef(word);
        if (def !== undefined && !S.zpRangeUnknownDefs.has(def.token)) {
            return S.zpExactConstants.get(def.token);
        }
    }
    if (ast.type !== "literal" || (ast.out !== "number" && ast.out !== "byte"
        && ast.out !== "sbyte" && ast.out !== "snumber")) return undefined;
    const value = getNumberFromLiteral(ast.txt);
    if (!Number.isFinite(value)) return undefined;
    return ((value % 65536) + 65536) % 65536;
}

export function zpMultPlan(k: number): ZpMultPlan | undefined {
    if (k === 0 || k === 1) {
        return { k, inPlaceShift: 0, terms: [], finalShift: 0, estimatedCycles: 0 };
    }
    if ((k & (k - 1)) === 0) {
        const shift = Math.log2(k);
        return { k, inPlaceShift: shift, terms: [], finalShift: 0, estimatedCycles: 10 * Math.min(shift, 8) };
    }
    let odd = k;
    let finalShift = 0;
    while ((odd & 1) === 0) {
        odd >>= 1;
        finalShift++;
    }
    const binaryTerms: ZpMultTerm[] = [];
    for (let shift = 0; (odd >> shift) > 0; shift++) {
        if ((odd >> shift) & 1) binaryTerms.push({ shift, sign: 1 });
    }
    const nafTerms: ZpMultTerm[] = [];
    let rest = odd;
    for (let shift = 0; rest > 0; shift++) {
        if (rest & 1) {
            const sign = (rest % 4 === 1) ? 1 : -1;
            nafTerms.push({ shift, sign: sign as 1 | -1 });
            rest = (rest - sign) / 2;
        } else {
            rest >>= 1;
        }
    }
    const estimate = (terms: ZpMultTerm[]) =>
        24 + 10 * terms[terms.length - 1].shift + 22 * terms.length + 10 * finalShift;
    const binaryCost = estimate(binaryTerms);
    const nafCost = estimate(nafTerms);
    const terms = nafCost < binaryCost ? nafTerms : binaryTerms;
    const estimatedCycles = Math.min(binaryCost, nafCost);
    if (estimatedCycles > 340) return undefined;
    return { k, terms, finalShift, estimatedCycles };
}

export function zpMultConstant(ast: Token): { plan: ZpMultPlan, operand: Token } | undefined {
    if (ast.type !== "mult" || ast.childs.length !== 2
        || (ast.out !== "number" && ast.out !== "snumber")) return undefined;
    const leftK = zpConstantLiteral(ast.childs[0]);
    const rightK = zpConstantLiteral(ast.childs[1]);
    // Exactly one side constant: both literal is constant folded
    // by the parser, neither is generic multiplication.
    if ((leftK === undefined) === (rightK === undefined)) return undefined;
    const plan = zpMultPlan((leftK ?? rightK)!);
    if (plan === undefined) return undefined;
    return { plan, operand: leftK === undefined ? ast.childs[0] : ast.childs[1] };
}

// A number expression whose value provably fits a byte (high
// byte zero in its register when compiled with needHigh): a
// byte-typed expression promoted to number, a cast from byte, a
// known length of at most 255, a remainder modulo at most 256,
// a literal below 256, a band with a mask below 256 or with a
// byte-range operand (the result never exceeds either operand),
// a bor/bxor of two byte-range operands, or a shr by a literal
// count of eight or more. The generic multiplication uses this
// to pick its eight-iteration form without a runtime test, and
// at/change use it to take the byte-index form for a number
// index whose value fits a byte; the result type stays number
// either way.
export function zpExprProvablyByteRange(ast: Token): boolean {
    if (zpIsByteExpr(ast)) return true;
    if (zpIntervalOf(ast).hi <= 255) return true;
    let token = ast;
    while ((token.type === "block" || token.type === "group" || token.type === "cast_number")
        && token.childs.length === 1) {
        token = token.childs[0];
    }
    if (zpIsByteExpr(token)) return true;
    const literal = zpConstantLiteral(token);
    if (literal !== undefined) return literal < 256;
    if (token.type === "lenght") {
        const length = zpKnownLengthOf(token);
        return length !== undefined && length <= 255;
    }
    if (token.type === "mod" && token.childs.length === 2
        && token.out !== "snumber") {
        const divisor = zpConstantLiteral(token.childs[1]);
        return divisor !== undefined && divisor >= 1 && divisor <= 256;
    }
    if (token.childs.length === 2
        && (token.type === "band" || token.type === "bor" || token.type === "bxor")) {
        if (token.type === "band") {
            const mask = zpConstantLiteral(token.childs[0])
                ?? zpConstantLiteral(token.childs[1]);
            if (mask !== undefined && mask < 256) return true;
            return zpExprProvablyByteRange(token.childs[0])
                || zpExprProvablyByteRange(token.childs[1]);
        }
        return zpExprProvablyByteRange(token.childs[0])
            && zpExprProvablyByteRange(token.childs[1]);
    }
    if (token.type === "shr" && token.childs.length === 2
        && token.out !== "snumber") {
        const count = zpConstantLiteral(token.childs[1]);
        return count !== undefined && count >= 8;
    }
    return false;
}

// --- Multiplication CSE ---
// A generic multiplication of two scalar variables (the shape
// the sieve's p*p has, but nothing here matches on names or on
// that shape) whose result is recomputed later with the
// operands provably unchanged: the first evaluation also
// stores the product to a static slot, the reuse sites load
// it. Two scopes are analysed, one CSE per scope: an if/while
// condition into its body (the condition store is refreshed
// every iteration, so the back-edge is safe), and a statement
// block (first occurrence into later statements of the same
// block). Only the analysed tokens transform, by identity.
//
// Invalidation is conservative: assignment or inc overlapping
// an operand slot (by address, so slot sharing is covered),
// an assignment whose target cannot be proven disjoint, a
// call, poke, inline asm, a nested loop or a return all end
// the available range; reuse inside a nested loop is never
// collected, because a later iteration could see changed
// operands. A nested if/either may contain reuse sites, but
// anything after it is available only when neither branch can
// invalidate. Constant-chain multiplications are already
// cheap and never candidates.
export type ZpMultCseRange = { address: number, size: number };
export type ZpMultCsePlan = {
    store: Token,
    reuses: Token[],
    slot: string,
    ranges: ZpMultCseRange[],
};

export function zpMultCseKey(ast: Token): { key: string, ranges: ZpMultCseRange[] } | undefined {
    if (ast.type !== "mult" || ast.childs.length !== 2
        || (ast.out !== "number" && ast.out !== "sbyte" && ast.out !== "snumber")) return undefined;
    if (zpMultConstant(ast) !== undefined) return undefined;
    const ranges: ZpMultCseRange[] = [];
    for (const child of ast.childs) {
        const token = zpUnwrapExpr(child);
        if (token.type !== "word" || zpIsXIndex(token)) return undefined;
        const variable = zpScalarVariable(token);
        if (variable === undefined) return undefined;
        ranges.push(variable);
    }
    const addresses = ranges.map((range) => range.address).sort((a, b) => a - b);
    return { key: addresses.join("*"), ranges };
}

export function zpMultCseOverlaps(ranges: ZpMultCseRange[], target: ZpMultCseRange): boolean {
    return ranges.some((range) =>
        target.address < range.address + range.size
        && range.address < target.address + target.size);
}

// Could executing this subtree change an operand (or leave the
// straight-line path)? Used after a nested if/either, where a
// conditional write still poisons what follows.
export function zpMultCseMayInvalidate(ast: Token, ranges: ZpMultCseRange[], pureCall: (ast: Token) => boolean = () => false): boolean {
    if (ast.type === "ref_block") return false;
    if (ast.type === "set_word" || ast.type === "lit_word") {
        const target = zpWideScalarVariable(ast);
        if (target === undefined || zpMultCseOverlaps(ranges, target)) return true;
    }
    if (ast.type === "inc" || ast.type === "dec") {
        const target = ast.childs.length === 1
            ? zpWideScalarVariable(zpUnwrapExpr(ast.childs[0])) : undefined;
        if (target === undefined || zpMultCseOverlaps(ranges, target)) return true;
    }
    if (ast.type === "poke" || ast.type === "asm"
        || ast.type === "while" || ast.type === "foreach"
        || ast.type === "return") {
        return true;
    }
    if (ast.type === "word" && ast.childs.length > 0 && !pureCall(ast)) return true;
    return ast.childs.some((child) => zpMultCseMayInvalidate(child, ranges, pureCall));
}

// Walk a subtree in evaluation order collecting reuse sites
// for key while the stored product is still available.
export function zpMultCseScan(ast: Token, key: string, ranges: ZpMultCseRange[],
    store: Token, reuses: Token[], state: { valid: boolean },
    keyOf: (ast: Token) => { key: string } | undefined = zpMultCseKey,
    pureCall: (ast: Token) => boolean = () => false): void {
    if (!state.valid) return;
    if (ast !== store && keyOf(ast)?.key === key) {
        reuses.push(ast);
        return;
    }
    if (ast.type === "while" || ast.type === "foreach" || ast.type === "ref_block") {
        state.valid = false;
        return;
    }
    if (ast.type === "if" || ast.type === "either") {
        for (const child of ast.childs) zpMultCseScan(child, key, ranges, store, reuses, state, keyOf, pureCall);
        if (zpMultCseMayInvalidate(ast, ranges, pureCall)) state.valid = false;
        return;
    }
    if (ast.type === "set_word" || ast.type === "lit_word") {
        for (const child of ast.childs) zpMultCseScan(child, key, ranges, store, reuses, state, keyOf, pureCall);
        const target = zpWideScalarVariable(ast);
        if (target === undefined || zpMultCseOverlaps(ranges, target)) state.valid = false;
        return;
    }
    if (ast.type === "inc" || ast.type === "dec") {
        const target = ast.childs.length === 1
            ? zpWideScalarVariable(zpUnwrapExpr(ast.childs[0])) : undefined;
        if (target === undefined || zpMultCseOverlaps(ranges, target)) state.valid = false;
        return;
    }
    if (ast.type === "poke" || ast.type === "asm"
        || ast.type === "return") {
        for (const child of ast.childs) zpMultCseScan(child, key, ranges, store, reuses, state, keyOf, pureCall);
        state.valid = false;
        return;
    }
    if (ast.type === "word" && ast.childs.length > 0) {
        // A call: arguments are evaluated first and may reuse,
        // the call itself may write anything.
        for (const child of ast.childs) zpMultCseScan(child, key, ranges, store, reuses, state, keyOf, pureCall);
        if (!pureCall(ast)) state.valid = false;
        return;
    }
    for (const child of ast.childs) zpMultCseScan(child, key, ranges, store, reuses, state, keyOf, pureCall);
}

export function zpMultCseFindMults(ast: Token, out: Token[]): void {
    if (zpMultCseKey(ast) !== undefined) {
        out.push(ast);
        return;
    }
    if (ast.type === "while" || ast.type === "foreach" || ast.type === "ref_block"
        || ast.type === "if" || ast.type === "either"
        || (ast.type === "word" && ast.childs.length > 0)) {
        return;
    }
    for (const child of ast.childs) zpMultCseFindMults(child, out);
}

export function zpMultCseMakePlan(store: Token, ranges: ZpMultCseRange[],
    reuses: Token[]): ZpMultCsePlan | undefined {
    if (reuses.length === 0) return undefined;
    if (S.zpMultCseStores.has(store) || S.zpMultCseReuses.has(store)) return undefined;
    const slot = `ZP_CSE_${S.zpLabelIndex++}`;
    S.zpSpillSlotDefinitions.push(`${slot} DS 2`);
    return { store, reuses, slot, ranges };
}

export function zpMultCseRegister(plan: ZpMultCsePlan): void {
    S.zpMultCseStores.set(plan.store, plan.slot);
    for (const reuse of plan.reuses) S.zpMultCseReuses.set(reuse, plan.slot);
}

export function zpMultCseUnregister(plan: ZpMultCsePlan): void {
    S.zpMultCseStores.delete(plan.store);
    for (const reuse of plan.reuses) S.zpMultCseReuses.delete(reuse);
}

// Condition into body: candidates are generic multiplications
// in positions guaranteed evaluated when the condition holds
// (a comparison operand, or under `and`; never under `or` or
// `not`, where short-circuit could skip the store), in a pure
// condition so nothing between the store and the body entry
// can write an operand.
export function zpMultCseAnalyseConditionBody(condition: Token, body: Token): ZpMultCsePlan | undefined {
    if (!zpIsPureExpr(condition)) return undefined;
    const candidates: Token[] = [];
    const collect = (ast: Token): void => {
        const token = zpUnwrapExpr(ast);
        if (token.type === "and" && token.childs.length === 2) {
            collect(token.childs[0]);
            collect(token.childs[1]);
            return;
        }
        if (zpComparisonTruth(token.type) !== undefined && token.childs.length === 2) {
            zpMultCseFindMults(token.childs[0], candidates);
            zpMultCseFindMults(token.childs[1], candidates);
        }
    };
    collect(condition);
    for (const store of candidates) {
        const found = zpMultCseKey(store)!;
        const reuses: Token[] = [];
        zpMultCseScan(body, found.key, found.ranges, store, reuses, { valid: true });
        const plan = zpMultCseMakePlan(store, found.ranges, reuses);
        if (plan !== undefined) return plan;
    }
    return undefined;
}

// Statement block: the first generic multiplication in a
// statement (not inside a nested loop, branch or call) into
// identical multiplications in later statements, until an
// invalidation. The store re-executes before every reuse
// whenever the block itself re-executes, so loops around the
// block are safe.
export function zpMultCseAnalyseBlock(statements: Token[]): ZpMultCsePlan | undefined {
    for (let i = 0; i < statements.length; i++) {
        const candidates: Token[] = [];
        zpMultCseFindMults(statements[i], candidates);
        for (const store of candidates) {
            if (S.zpMultCseStores.has(store) || S.zpMultCseReuses.has(store)) continue;
            const found = zpMultCseKey(store)!;
            const reuses: Token[] = [];
            const state = { valid: true };
            for (let j = i + 1; j < statements.length && state.valid; j++) {
                zpMultCseScan(statements[j], found.key, found.ranges, store, reuses, state);
            }
            const plan = zpMultCseMakePlan(store, found.ranges, reuses);
            if (plan !== undefined) return plan;
        }
    }
    return undefined;
}

// --- Generic CSE ---
// Identical pure subtrees (scalar arithmetic over scalar
// variables/literals, or a call to a signature proven pure)
// in one statement or later statements of a block: first
// evaluation stores the 16-bit result, reuses load it while
// every scalar read is provably unchanged. Peek/at are not
// pure here: a hardware read may clear state and an array
// element may alias a write the scan cannot bound.
export type ZpGenericCsePlan = { store: Token, reuses: Token[], slot: string };
export function zpGenericCseKey(ast: Token):
    { key: string, ranges: ZpMultCseRange[], cost: number } | undefined {
    const node = zpUnwrapExpr(ast);
    if (!(node.out === "number" || node.out === "byte" || node.out === "sbyte" || node.out === "bool"
        || node.out === "snumber")) return undefined;
    const ranges: ZpMultCseRange[] = [];
    const keyOf = (token: Token): { key: string, cost: number } | undefined => {
        const expr = zpUnwrapExpr(token);
        if (expr.type === "literal") return { key: `#${expr.txt}:${expr.out}`, cost: 0 };
        if (expr.type === "word") {
            if (expr.childs.length === 0) {
                if (zpIsXIndex(expr)) return undefined;
                const variable = zpWideScalarVariable(expr);
                if (variable === undefined) return undefined;
                ranges.push(variable);
                return { key: `@${variable.address}:${variable.size}:${expr.out}`, cost: 1 };
            }
            if (expr.functionSignature?.pure !== true) return undefined;
            const args: string[] = [];
            let cost = 12;
            for (const child of expr.childs) {
                const arg = keyOf(child);
                if (arg === undefined) return undefined;
                args.push(arg.key); cost += arg.cost;
            }
            return { key: `call:${expr.txt}:${expr.functionSignature.index}(${args.join(",")})`, cost };
        }
        const binary = ["plus", "minus", "mult", "div", "mod", "band", "bor",
            "bxor", "shl", "shr", "and", "or"];
        if (binary.includes(expr.type) && expr.childs.length === 2) {
            const left = keyOf(expr.childs[0]);
            const right = keyOf(expr.childs[1]);
            if (left === undefined || right === undefined) return undefined;
            const weight = expr.type === "mult" || expr.type === "div" || expr.type === "mod" ? 10
                : expr.type === "shl" || expr.type === "shr" ? 4 : 2;
            return { key: `${expr.type}:${expr.out}(${left.key},${right.key})`,
                cost: weight + left.cost + right.cost };
        }
        if ((expr.type === "bnot" || expr.type === "not"
            || expr.type.startsWith("cast_")) && expr.childs.length === 1) {
            const child = keyOf(expr.childs[0]);
            return child === undefined ? undefined
                : { key: `${expr.type}:${expr.out}(${child.key})`, cost: 1 + child.cost };
        }
        return undefined;
    };
    const found = keyOf(node);
    if (found === undefined || found.cost < 6) return undefined;
    const needed = zpExprRegistersNeeded(node);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    return { key: found.key, ranges, cost: found.cost };
}
function zpGenericCseFind(ast: Token, out: Token[]): void {
    if (zpGenericCseKey(ast) !== undefined) out.push(zpUnwrapExpr(ast));
    if (ast.type === "while" || ast.type === "foreach" || ast.type === "ref_block"
        || ast.type === "if" || ast.type === "either" || ast.type === "and"
        || ast.type === "or" || (ast.type === "word" && ast.childs.length > 0)) return;
    for (const child of ast.childs) zpGenericCseFind(child, out);
}
export function zpGenericCseAnalyseBlock(statements: Token[]): ZpGenericCsePlan[] {
    const plans: ZpGenericCsePlan[] = [];
    const claimed = new Set<Token>();
    const claimTree = (token: Token) => {
        claimed.add(token);
        for (const child of token.childs) claimTree(child);
    };
    for (let i = 0; i < statements.length; i++) {
        const candidates: Token[] = [];
        zpGenericCseFind(statements[i], candidates);
        candidates.sort((a, b) =>
            (zpGenericCseKey(b)?.cost ?? 0) - (zpGenericCseKey(a)?.cost ?? 0));
        for (const store of candidates) {
            if (claimed.has(store) || S.zpGenericCseStores.has(store)
                || S.zpGenericCseReuses.has(store)) continue;
            const found = zpGenericCseKey(store)!;
            const reuses: Token[] = [];
            const state = { valid: true };
            const keyOf = (token: Token) => {
                if (token.type === "block" || token.type === "group") return undefined;
                const key = zpGenericCseKey(token);
                return key === undefined ? undefined : { key: key.key };
            };
            for (let j = i; j < statements.length && state.valid; j++) {
                zpMultCseScan(statements[j], found.key, found.ranges,
                    store, reuses, state, keyOf,
                    token => token.functionSignature?.pure === true);
            }
            const fresh = reuses.filter(reuse => !claimed.has(reuse)
                && !S.zpGenericCseStores.has(reuse)
                && !S.zpGenericCseReuses.has(reuse));
            if (fresh.length === 0) continue;
            const slot = `ZP_GCSE_${S.zpLabelIndex++}`;
            S.zpSpillSlotDefinitions.push(`${slot} DS 2`);
            plans.push({ store, reuses: fresh, slot });
            claimTree(store);
            for (const reuse of fresh) claimTree(reuse);
        }
    }
    return plans;
}
export function zpGenericCseRegister(plans: ZpGenericCsePlan[]): void {
    for (const plan of plans) {
        S.zpGenericCseEmitted.delete(plan.store);
        S.zpGenericCseStores.set(plan.store, plan.slot);
        for (const reuse of plan.reuses) {
            S.zpGenericCseReuses.set(reuse, { slot: plan.slot, store: plan.store });
        }
    }
}
export function zpGenericCseUnregister(plans: ZpGenericCsePlan[]): void {
    for (const plan of plans) {
        S.zpGenericCseStores.delete(plan.store);
        for (const reuse of plan.reuses) S.zpGenericCseReuses.delete(reuse);
    }
}

// --- Generic LICM ---
// Maximal pure subtrees in a while body whose scalar reads
// are never written by condition/body and with no unknown
// write anywhere in the loop: evaluate once before the loop
// into a static slot, every occurrence loads it. Pure calls
// qualify through the signature descriptor; peek/at do not.
export function zpGenericLicmAnalyse(ast: Token): ZpGenericCsePlan[] {
    if (ast.type !== "while" || ast.childs.length !== 2) return [];
    const written: ZpMultCseRange[] = [];
    let unknownWrite = false;
    const scanWrites = (token: Token, root = false) => {
        if (token.simBody) return;
        if (!root && (token.type === "while" || token.type === "foreach")) {
            // Nested loop writes still count.
        }
        if (token.type === "poke" || token.type === "change"
            || token.type === "set_arrow" || token.type === "asm") unknownWrite = true;
        if (token.type === "word" && token.childs.length > 0
            && token.functionSignature?.pure !== true) unknownWrite = true;
        if (token.type === "set_word" || token.type === "lit_word") {
            const target = zpWideScalarVariable(token);
            if (target === undefined) {
                if (token.childs[0]?.type !== "ref_block" && !isParameter(token)) unknownWrite = true;
            } else written.push(target);
        }
        if ((token.type === "inc" || token.type === "dec") && token.childs[0] !== undefined) {
            const target = zpWideScalarVariable(zpUnwrapExpr(token.childs[0]));
            if (target === undefined) unknownWrite = true;
            else written.push(target);
        }
        for (const child of token.childs) scanWrites(child);
    };
    scanWrites(ast.childs[0]);
    scanWrites(ast.childs[1]);
    if (unknownWrite) return [];
    const invariant = (token: Token) => {
        const found = zpGenericCseKey(token);
        if (found === undefined) return undefined;
        return found.ranges.some(range => zpMultCseOverlaps(written, range))
            ? undefined : found;
    };
    const candidates: Token[] = [];
    const collect = (token: Token, parentInvariant: boolean) => {
        if (token.type === "while" || token.type === "foreach"
            || token.type === "ref_block") return;
        const node = zpUnwrapExpr(token);
        const found = invariant(node);
        if (found !== undefined && !parentInvariant
            && !S.zpGenericCseReuses.has(node)
            && !S.zpGenericCseStores.has(node)) candidates.push(node);
        for (const child of token.childs) collect(child, found !== undefined);
    };
    collect(ast.childs[1], false);
    candidates.sort((a, b) =>
        (zpGenericCseKey(b)?.cost ?? 0) - (zpGenericCseKey(a)?.cost ?? 0));
    const plans: ZpGenericCsePlan[] = [];
    const claimedKeys = new Set<string>();
    for (const store of candidates) {
        if (plans.length >= 4) break;
        const found = invariant(store)!;
        if (claimedKeys.has(found.key)) continue;
        const reuses: Token[] = [];
        const findReuses = (token: Token) => {
            if (token.type === "while" || token.type === "foreach"
                || token.type === "ref_block") return;
            if (token.type !== "block" && token.type !== "group"
                && zpGenericCseKey(token)?.key === found.key) {
                reuses.push(token);
                return;
            }
            for (const child of token.childs) findReuses(child);
        };
        findReuses(ast.childs[1]);
        if (reuses.length === 0) continue;
        const slot = `ZP_LICM_${S.zpLabelIndex++}`;
        S.zpSpillSlotDefinitions.push(`${slot} DS 2`);
        plans.push({ store, reuses, slot });
        claimedKeys.add(found.key);
    }
    return plans;
}

// --- Divmod CSE ---
// The generic division loop computes quotient and remainder in
// one pass, so q: x / d followed later in the block by
// r: x % d (or the other way round) should divide once: the
// first evaluation stores the other result to a static slot,
// the matching operation loads it. Same invalidation discipline
// as multiplication CSE, shared through zpMultCseScan; unlike
// it, every pair in the block gets a plan, because divmod
// pairs naturally come in runs (a multiword division is a
// sequence of them). Candidates are number/long div/mod with
// a scalar dividend and a scalar, literal or pure-arithmetic
// divisor (the Pi shape x % [j * 2 - 1] then x / [j * 2 - 1]),
// excluding power-of-two divisors, which already lower to
// shift/mask. A pure divisor keys structurally and contributes
// the ranges of the scalar variables it reads, so the shared
// invalidation scan still ends the plan when one is written.
// A reuse must be the opposite operation on the same operands:
// an identical div after a div still divides, it would load
// the remainder otherwise.
export type ZpDivModCsePlan = {
    store: Token,
    reuses: Token[],
    slot: string,
};

export function zpDivModCseKey(ast: Token): { key: string, ranges: ZpMultCseRange[] } | undefined {
    if ((ast.type !== "div" && ast.type !== "mod")
        || ast.childs.length !== 2
        || (ast.out !== "number" && ast.out !== "long" && ast.out !== "slong"
            && ast.out !== "sbyte" && ast.out !== "snumber")) return undefined;
    if (zpIsWide32Type(ast.out)
        ? zpSignedPow2Divisor(ast.childs[1]) !== undefined
            || zpLongPow2DivisorShift(ast.childs[1]) !== undefined
        : ast.out === "snumber" || ast.out === "sbyte"
            ? zpSignedPow2Divisor(ast.childs[1]) !== undefined
            : zpPow2DivisorShift(ast.childs[1]) !== undefined) return undefined;
    const dividend = zpUnwrapExpr(ast.childs[0]);
    if (dividend.type !== "word" || zpIsXIndex(dividend)) return undefined;
    const dividendVar = zpWideScalarVariable(dividend);
    if (dividendVar === undefined) return undefined;
    const ranges = [dividendVar];
    const literal = zpIsWide32Type(ast.out)
        ? zpLongConstant(ast.childs[1])
        : zpConstantLiteral(ast.childs[1]);
    if (literal !== undefined) {
        return {
            key: `${ast.out}:${dividendVar.address}:${dividendVar.size}/#${literal}`,
            ranges,
        };
    }
    const divisor = zpUnwrapExpr(ast.childs[1]);
    if (divisor.type === "word" && !zpIsXIndex(divisor)) {
        const divisorVar = zpWideScalarVariable(divisor);
        if (divisorVar === undefined) return undefined;
        ranges.push(divisorVar);
        return {
            key: `${ast.out}:${dividendVar.address}:${dividendVar.size}/${divisorVar.address}:${divisorVar.size}`,
            ranges,
        };
    }
    const pure = zpDivModCsePureKey(divisor, ranges);
    if (pure === undefined) return undefined;
    return {
        key: `${ast.out}:${dividendVar.address}:${dividendVar.size}/(${pure})`,
        ranges,
    };
}

// Structural key for a pure arithmetic divisor expression:
// literals, scalar variables (recorded in ranges for
// invalidation) and arithmetic/bitwise operators over them.
// Anything with a call, a memory read or a side effect has no
// key, so the pair simply divides twice as before.
export function zpDivModCsePureKey(ast: Token, ranges: ZpMultCseRange[]): string | undefined {
    const node = zpUnwrapExpr(ast);
    if (node.type === "literal") return `#${node.txt}:${node.out}`;
    if (node.type === "word") {
        if (node.childs.length > 0 || zpIsXIndex(node)) return undefined;
        const variable = zpWideScalarVariable(node);
        if (variable === undefined) return undefined;
        ranges.push(variable);
        return `@${variable.address}:${variable.size}`;
    }
    const binary = ["plus", "minus", "mult", "div", "mod",
        "band", "bor", "bxor", "shl", "shr"];
    if (binary.includes(node.type) && node.childs.length === 2) {
        const left = zpDivModCsePureKey(node.childs[0], ranges);
        const right = zpDivModCsePureKey(node.childs[1], ranges);
        if (left === undefined || right === undefined) return undefined;
        return `${node.type}:${node.out}(${left},${right})`;
    }
    if ((node.type === "bnot" || node.type === "not")
        && node.childs.length === 1) {
        const child = zpDivModCsePureKey(node.childs[0], ranges);
        return child === undefined ? undefined
            : `${node.type}:${node.out}(${child})`;
    }
    return undefined;
}

export function zpDivModCseFindCandidates(ast: Token, out: Token[]): void {
    if (zpDivModCseKey(ast) !== undefined) {
        out.push(ast);
        return;
    }
    if (ast.type === "while" || ast.type === "foreach" || ast.type === "ref_block"
        || ast.type === "if" || ast.type === "either"
        || (ast.type === "word" && ast.childs.length > 0)) {
        return;
    }
    for (const child of ast.childs) zpDivModCseFindCandidates(child, out);
}

export function zpDivModCseAnalyseBlock(statements: Token[]): ZpDivModCsePlan[] {
    const plans: ZpDivModCsePlan[] = [];
    const claimed = new Set<Token>();
    for (let i = 0; i < statements.length; i++) {
        const candidates: Token[] = [];
        zpDivModCseFindCandidates(statements[i], candidates);
        for (const store of candidates) {
            if (claimed.has(store)
                || S.zpDivModCseStores.has(store) || S.zpDivModCseReuses.has(store)) continue;
            const found = zpDivModCseKey(store)!;
            const reuses: Token[] = [];
            const state = { valid: true };
            const keyOf = (ast: Token) =>
                ast.type !== store.type ? zpDivModCseKey(ast) : undefined;
            for (let j = i + 1; j < statements.length && state.valid; j++) {
                zpMultCseScan(statements[j], found.key, found.ranges,
                    store, reuses, state, keyOf);
            }
            const fresh = reuses.filter((reuse) => !claimed.has(reuse)
                && !S.zpDivModCseStores.has(reuse) && !S.zpDivModCseReuses.has(reuse));
            if (fresh.length === 0) continue;
            const slot = `ZP_DIVMOD_${S.zpLabelIndex++}`;
            S.zpSpillSlotDefinitions.push(
                `${slot} DS ${store.out === "long" ? 4 : 2}`);
            plans.push({ store, reuses: fresh, slot });
            claimed.add(store);
            for (const reuse of fresh) claimed.add(reuse);
        }
    }
    return plans;
}

export function zpDivModCseRegister(plans: ZpDivModCsePlan[]): void {
    for (const plan of plans) {
        // A fresh registration is a fresh compilation instance
        // of the store (an unrolled copy, an inline expansion):
        // whether an earlier instance took the register path
        // says nothing about this one.
        S.zpDivModCseEmitted.delete(plan.store);
        S.zpDivModCseStores.set(plan.store, plan.slot);
        for (const reuse of plan.reuses) {
            S.zpDivModCseReuses.set(reuse, { slot: plan.slot, store: plan.store });
        }
    }
}

export function zpDivModCseUnregister(plans: ZpDivModCsePlan[]): void {
    for (const plan of plans) {
        S.zpDivModCseStores.delete(plan.store);
        for (const reuse of plan.reuses) S.zpDivModCseReuses.delete(reuse);
    }
}

// R<reg> = R<reg> << shift, modulo 65536. Eight or more places
// only move the low byte up, shifted, and clear the low byte.
// Arithmetic shift right of the SNumber in R<reg> by a
// literal count: the sign bit replicates. CMP #$80 puts
// the sign in the carry for ROR to rotate in; at 8 or
// more the high byte becomes the sign fill ($FF or $00,
// through ASL/SBC/EOR) and the low byte is the old high
// byte shifted the rest. Count 0..15; a count at or past
// the width is the defined 0 at the call site, never the
// sign fill.
export function zpArithShiftRightAsm(reg: number, shift: number, needHigh = true): Assembly {
    if (shift === 0) return [];
    if (shift < 8) {
        const asm: Assembly = [`LDA R${reg}+1`];
        for (let i = 0; i < shift; i++) {
            asm.push("CMP #$80", "ROR", `ROR R${reg}`);
        }
        if (needHigh) asm.push(`STA R${reg}+1`);
        return asm;
    }
    const asm: Assembly = [`LDA R${reg}+1`];
    for (let i = 8; i < shift; i++) asm.push("CMP #$80", "ROR");
    asm.push(`STA R${reg}`);
    if (needHigh) {
        asm.push("ASL", "LDA #0", "SBC #0", "EOR #$FF", `STA R${reg}+1`);
    }
    return asm;
}

export function zpShiftLeftAsm(reg: number, shift: number): Assembly {
    if (shift === 0) return [];
    if (shift >= 16) return ["LDA #0", `STA R${reg}`, `STA R${reg}+1`];
    if (shift === 15) {
        // Only bit 0 survives, into bit 15: through the carry
        // instead of seven accumulator shifts.
        return [`LDA R${reg}`, "LSR", "LDA #0", "ROR",
            `STA R${reg}+1`, "LDA #0", `STA R${reg}`];
    }
    if (shift >= 8) {
        const asm: Assembly = [`LDA R${reg}`];
        for (let i = 8; i < shift; i++) asm.push("ASL");
        asm.push(`STA R${reg}+1`, "LDA #0", `STA R${reg}`);
        return asm;
    }
    if (shift >= 3) {
        // Low byte rides in the accumulator: ASL A is two
        // cycles against five for ASL zp, ROL zp stays.
        // Callers are expression contexts where A is
        // scratch (shl, constant-multiply chains).
        const asm: Assembly = [`LDA R${reg}`];
        for (let i = 0; i < shift; i++) {
            asm.push("ASL");
            asm.push(`ROL R${reg}+1`);
        }
        asm.push(`STA R${reg}`);
        return asm;
    }
    const asm: Assembly = [];
    for (let i = 0; i < shift; i++) {
        asm.push(`ASL R${reg}`);
        asm.push(`ROL R${reg}+1`);
    }
    return asm;
}

// --- Logical operators ---
// The language has and, or and the postfix ! (not). There is no
// xor, shift or negation word, so none is invented here. and/or
// take bool operands and normalise the result to 0/1, exactly
// like the classic stack code (AND/ORA then test for zero). !
// takes bool, byte or number and returns the same type; the
// classic code computes ~x + 2, which is 1 - x modulo the type
// width: for a bool that is the negation, for a byte/number the
// same arithmetic the classic path performs, reproduced here
// with one subtraction instead of complement-and-add.
//
// In an if/while condition, a pure boolean expression (no calls,
// no side effects: comparisons, and/or/not over them, bool
// variables and literals) branches directly with short-circuit
// evaluation, each comparison going through the three-way
// primitive. Short-circuit is only safe when pure: the classic
// path always evaluates both operands of and/or, so an operand
// with a call in it must still run, and such conditions keep
// the materialised form.
export function zpIsPureExpr(ast: Token): boolean {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) return zpIsPureExpr(ast.childs[0]);
    if (ast.type === "literal") return true;
    if (zpInlineRedirectFor(ast)?.kind === "literal") return true;
    // An inlined call whose body is a single pure final
    // expression, with pure arguments, is pure: a condition
    // on it branches directly instead of materialising the
    // comparison result first.
    const inlinePlan = ast.type === "word" ? S.zpInlineSites.get(ast) : undefined;
    if (inlinePlan !== undefined && inlinePlan.finalExpr !== undefined) {
        const statements = inlinePlan.body.childs.filter(child =>
            !isParameter(child) && child.type !== "inline"
            && child.type !== "noinline");
        if (statements.length === 1
            && statements[0] === inlinePlan.finalExpr
            && ast.childs.every(zpIsPureExpr)
            && zpIsPureExpr(inlinePlan.finalExpr)) return true;
    }
    // A pure signature may still write its parameter/local
    // slots, so it is not zpIsPureExpr: callers of this
    // predicate assume no writes at all (argument staging,
    // short-circuit). CSE/LICM use signature.pure directly.
    if (zpScalarVariable(ast) !== undefined) return true;
    if (zpLongVariable(ast) !== undefined) return true;
    if (zp64Variable(ast) !== undefined) return true;
    if (ast.type === "addr") {
        // Slot/load forms read at most the variable's own
        // address word; pair/struct forms are as pure as
        // the expression producing the value.
        const plan = zpAddrPlan(ast);
        if (plan === undefined) return false;
        return plan.form === "slot" || plan.form === "load"
            || zpIsPureExpr(ast.childs[0])
            || zpPairVariable(ast.childs[0]) !== undefined
            || zpStructVariable(ast.childs[0]) !== undefined;
    }
    if (ast.type === "at" || ast.type === "peek" || ast.type === "lenght"
        || ast.type === "cast_byte" || ast.type === "cast_number" || ast.type === "cast_long"
        || ast.type === "cast_snumber" || ast.type === "cast_sbyte"
        || ast.type === "cast_slong" || ast.type === "cast_2long"
        || ast.type === "cast_s2long"
        || ast.type === "cast_bool" || ast.type === "not"
        || ast.type === "bnot") {
        return ast.childs.every(child => zpIsPureExpr(child)
            || (ast.type === "at" && zpArrayVariable(child) !== undefined)
            || (ast.type === "lenght" && zpPairVariable(child) !== undefined));
    }
    if (ast.type === "either" && ast.childs.length === 3) {
        // A value either is pure when its condition and
        // both single-expression branches are.
        return ast.childs.every(child => zpIsPureExpr(child));
    }
    if (ast.type === "plus" || ast.type === "minus" || ast.type === "mult"
        || ast.type === "div" || ast.type === "mod"
        || ast.type === "band" || ast.type === "bor" || ast.type === "bxor"
        || ast.type === "shl" || ast.type === "shr"
        || ast.type === "and" || ast.type === "or"
        || zpComparisonTruth(ast.type) !== undefined) {
        return ast.childs.length === 2 && ast.childs.every(zpIsPureExpr);
    }
    return false;
}


// --- Function calls in register expressions ---
// Conservative convention, no full register argument passing:
// arguments are evaluated in registers and written straight into
// the callee parameter slots (fixed addresses, known at compile
// time, possibly zero-page hot slots), then the callee is entered
// at a second entry point, ZPCALL_<n>, placed after the classic
// parameter pops, so the classic entry (arguments on the data
// stack, popped into the same slots) keeps working unchanged for
// classic callers. When the body's final expression is supported
// by the register path, ZPCALL enters a duplicated body whose
// final expression is compiled into R0, so the caller takes the
// result straight from the register with no POP16; otherwise the
// body leaves its scalar result on the data stack as today and
// the caller pops it into the destination register. Caller temporaries live in R0..R<reg-1>
// across the call are spilled to a static slot private to this
// call site (safe without sharing analysis: distinct sites get
// distinct slots, and recursion/indirect calls fall back, so a
// site can never be re-entered while its spill is live) and
// restored afterwards. TOS/NOS hold no live value across a
// sub-expression, and expression temporaries never touch the
// R8..R13 hot pool, so neither needs spilling; a hot local of the
// caller cannot share a slot with a callee local, because the
// allocation analysis sees the caller -> callee edge.
// Signatures unsafe only because the body contains inline
// asm (gotoxy): no recursion cycle, address never taken,
// never reassigned. A register caller may still stage the
// arguments into the parameter slots and enter at ZPCALL,
// spilling live temporaries around the JSR exactly as for
// an ordinary zp call whose result stays on the data
// stack; the asm clobbering the hot pool would break a
// classic caller with a live hot variable just the same,
// so that stays the asm author's contract. Inlining and
// register-result duplication still refuse these.
export let zpAsmCallSignatures = new Set<FunctionSignature>();
export function prepareZpFunctionCalls(ast: Token): void {
    zpAsmCallSignatures = new Set();
    S.zpUnsafeSignatures = new Set();
    S.zpRecursiveFrameSignatures = new Set();
    S.zpRecursiveSelfCalls = new Map();
    S.zpSpillSlotDefinitions = [];
    S.zpRegisterResultBodies = new Map();
    S.zpRegisterVoidBodies = new Set();
    S.zpInlineSites = new Map();
    S.zpInlineSuppressedSignatures = new Set();
    S.zpClassicDeadSignatures = new Set();
    S.zpClassicEntryDeadSignatures = new Set();
    S.zpInlineStack = [];
    S.zpReturnStack = [];
    // Preassign function indices so a call site compiled before
    // the callee definition (a function calling a later-defined
    // one) already knows its ZPCALL label.
    let nextIndex = 0;
    const assignIndices = (token: Token) => {
        if (token.type === "ref_block") token.functionIndex = nextIndex++;
        for (const child of token.childs) assignIndices(child);
    };
    assignIndices(ast);
    S.functionIndex = nextIndex;

    const signatureOf = (token: Token): FunctionSignature | undefined => {
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type !== "function") return undefined;
        const signature = token.functionSignature !== undefined
            && def.signatures.includes(token.functionSignature)
            ? token.functionSignature
            : findSuitableSignature(token.childs, def.signatures);
        return isMacroSignature(signature) ? undefined : signature;
    };
    const asmMarked = new Set<FunctionSignature>();
    const otherMarked = new Set<FunctionSignature>();
    const markUnsafeByName = (context: Context | undefined, name: string) => {
        const def = getWordDefinition(context, name);
        if (def?.type === "function") {
            for (const signature of def.signatures) {
                S.zpUnsafeSignatures.add(signature);
                otherMarked.add(signature);
            }
        }
    };

    // Call graph between signatures, for cycle (recursion)
    // detection, plus the unsafe markings.
    const edges = new Map<FunctionSignature, Set<FunctionSignature>>();
    const allSignatures = new Set<FunctionSignature>();
    // Call sites with lexical loop depth and enclosing
    // signature, for the inlining heuristic and the
    // standalone-body suppression analysis below.
    type InlineCallSite = {
        token: Token,
        callee: FunctionSignature,
        enclosing: FunctionSignature | undefined,
        depth: number,
    };
    const inlineCallSites: InlineCallSite[] = [];
    // Direct variable writes per signature, plus a poison
    // flag for writes the analysis cannot bound (poke,
    // change, struct field store, asm): together
    // they decide whether an inlined parameter may read the
    // argument variable directly instead of a slot snapshot.
    const directWrites = new Map<FunctionSignature, Set<VarDefinitionValue>>();
    const poisonedWrites = new Set<FunctionSignature>();
    const noteWrite = (signature: FunctionSignature | undefined, token: Token) => {
        if (signature === undefined) return;
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type !== "value") return;
        if (!directWrites.has(signature)) directWrites.set(signature, new Set());
        directWrites.get(signature)!.add(def);
    };
    const scan = (token: Token, enclosing: FunctionSignature | undefined, loopDepth = 0) => {
        // A sim body never reaches code generation: its
        // calls and assignments must not mark signatures
        // unsafe or add call-graph edges.
        if (token.simBody) return;
        let current = enclosing;
        if (token.type === "ref_block") {
            // The signature owning this body, if any.
            for (const def of Object.values(token.context?.parent?.varsDefinition ?? {})) {
                if (def.type !== "function") continue;
                for (const signature of def.signatures) {
                    if (signature.token.childs[0] === token) {
                        current = signature;
                        allSignatures.add(signature);
                    }
                }
            }
            // Inline asm anywhere in the body can clobber
            // registers invisibly: no inlining, no register
            // result, but a staged ZPCALL entry remains
            // sound (see zpAsmCallSignatures).
            const hasAsm = (t: Token): boolean =>
                t.type === "asm"
                || t.childs.some(hasAsm);
            if (current !== undefined && hasAsm(token)) {
                S.zpUnsafeSignatures.add(current);
                asmMarked.add(current);
            }
        }
        if (token.type === "word_block") {
            for (const child of token.childs) markUnsafeByName(token.context, child.txt);
        }
        if (token.type === "asm") {
            const text = token.childs.map(c => c.txt).join(" ");
            for (const match of text.matchAll(/[&!](\w+)\b/g)) {
                markUnsafeByName(token.context, match[1]);
            }
        }
        if (token.type === "set_word") markUnsafeByName(token.context, token.txt);
        if (token.type === "addr" && token.childs[0]?.type === "word") {
            markUnsafeByName(token.childs[0].context, token.childs[0].txt);
        }
        if (token.type === "word") {
            const callee = signatureOf(token);
            if (callee !== undefined) {
                inlineCallSites.push({ token, callee, enclosing: current, depth: loopDepth });
                if (current !== undefined) {
                    if (!edges.has(current)) edges.set(current, new Set());
                    edges.get(current)!.add(callee);
                }
            }
        }
        if (current !== undefined) {
            if (token.type === "set_word") noteWrite(current, token);
            else if ((token.type === "inc" || token.type === "dec") && token.childs[0] !== undefined) {
                noteWrite(current, token.childs[0]);
            } else if (token.type === "lit_word" && token.childs[0]?.type !== "ref_block"
                && !isParameter(token)) {
                noteWrite(current, token);
            } else if (token.type === "poke" || token.type === "change"
                || token.type === "set_arrow" || token.type === "asm"
                ) {
                poisonedWrites.add(current);
            }
        }
        if (token.type === "foreach") {
            token.childs.forEach((child, index) => {
                scan(child, current, index === 3 ? loopDepth + 1 : loopDepth);
            });
        } else {
            const depth = token.type === "while" ? loopDepth + 1 : loopDepth;
            for (const child of token.childs) scan(child, current, depth);
        }
    };
    scan(ast, undefined);

    // Whole-function purity, stored on the signature
    // descriptor. Strict and conservative: parameters and
    // locals only; global reads are impure here (the result
    // would depend on mutable state), as are array/struct
    // reads, peek (a hardware register may clear on read),
    // poke/change/field stores, print/emit, asm/naked and
    // unknown words. Local writes and control flow are fine.
    // Callees are resolved by fixed point, so a pure
    // recursive function stays pure.
    for (const signature of allSignatures) signature.pure = true;
    const signatureLocal = (signature: FunctionSignature, token: Token): boolean => {
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type !== "value" || def.global) return false;
        let context = token.context;
        while (context !== undefined) {
            if (Object.values(context.varsDefinition).includes(def)) {
                return context.element?.type === "ref_block"
                    || context.parent?.element?.type === "ref_block"
                    || signature.token.childs[0]?.context === context;
            }
            context = context.parent;
        }
        return false;
    };
    const bodyImpure = (signature: FunctionSignature, token: Token): boolean => {
        if (token.simBody) return false;
        if (["poke", "peek", "change", "set_arrow", "asm", "emit", "__prin",
            "at", "arrow", "record", "new", "word_block", "syntax_block"].includes(token.type)) return true;
        if (token.type === "ref_block" && token !== signature.token.childs[0]) return true;
        if (token.type === "set_word" || token.type === "lit_word") {
            if (!isParameter(token) && token.childs[0]?.type !== "ref_block"
                && !signatureLocal(signature, token)) return true;
        }
        if ((token.type === "inc" || token.type === "dec")
            && (token.childs[0] === undefined
                || !signatureLocal(signature, zpUnwrapExpr(token.childs[0])))) return true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            const callee = signatureOf(token);
            if (callee !== undefined) {
                if (def?.type === "function" && def.naked) return true;
                if (callee.pure !== true) return true;
            } else if (def?.type === "value") {
                if (!signatureLocal(signature, token)) return true;
            } else if (def?.type === "function") {
                // Macro signatures expand before codegen; a
                // remaining unresolved function word is not
                // provably pure.
                if (!def.signatures.every(sig => isMacroSignature(sig))) return true;
            } else if (token.childs.length > 0) return true;
        }
        return token.childs.some(child => bodyImpure(signature, child));
    };
    for (let changed = true; changed;) {
        changed = false;
        for (const signature of allSignatures) {
            if (signature.pure !== true) continue;
            const def = getWordDefinition(signature.token.context, signature.token.txt);
            const body = signature.token.childs[0];
            if ((def?.type === "function" && def.naked) || isMacroSignature(signature)
                || body === undefined || bodyImpure(signature, body)) {
                signature.pure = false;
                changed = true;
            }
        }
    }

    const unsafeBeforeCycle = new Set(S.zpUnsafeSignatures);
    const cycleMarked = new Set<FunctionSignature>();
    // A signature that can reach itself is recursive (directly or
    // mutually): parameter slots and spill slots would be
    // overwritten by the inner activation, so it falls back.
    for (const start of edges.keys()) {
        const seen = new Set<FunctionSignature>();
        const stack = [...(edges.get(start) ?? [])];
        while (stack.length > 0) {
            const node = stack.pop()!;
            if (node === start) {
                S.zpUnsafeSignatures.add(start);
                cycleMarked.add(start);
                break;
            }
            if (seen.has(node)) continue;
            seen.add(node);
            for (const next of edges.get(node) ?? []) stack.push(next);
        }
    }

    zpAsmCallSignatures = new Set([...asmMarked].filter(signature =>
        !otherMarked.has(signature) && !cycleMarked.has(signature)));

    // Direct scalar recursion gets a zp frame: self-call sites
    // save live own slots on hardware stack after arguments are
    // staged, tail self-calls jump to ZPCALL. Other unsafe causes
    // (asm/address-taken), nested definitions, foreach and wide
    // pair/struct signatures stay classic in this phase; a
    // 2Long parameter/result/local rides the frame as its
    // full 8 slot bytes, saved/restored like any scalar.
    {
        const scalarFrame = (t: ValueType) => t === "number" || t === "snumber" || t === "byte" || t === "sbyte" || t === "bool" || t === "long" || t === "slong" || zpIsWide64Type(t);
        for (const signature of allSignatures) {
            if (signature.recursive !== true || unsafeBeforeCycle.has(signature)) continue;
            if (!(scalarFrame(signature.out) || signature.out === "void")) continue;
            if (!signature.ins.every(scalarFrame)) continue;
            const body = signature.token.childs[0];
            if (body?.type !== "ref_block" || body.context === undefined) continue;
            let bad = false;
            const scanBad = (t: Token) => {
                if (t.simBody) return;
                if (t !== body && (t.type === "ref_block" || t.type === "foreach" || t.type === "asm")) bad = true;
                for (const c of t.childs) scanBad(c);
            };
            scanBad(body);
            if (bad) continue;
            S.zpRecursiveFrameSignatures.add(signature);
            // Own slots read somewhere in body: dead locals/params
            // are not saved (selective frame).
            const readDefs = new Set<VarDefinitionValue>();
            const scanReads = (t: Token) => {
                if (t.type === "word" && t.childs.length === 0) {
                    const d = getWordDefinition(t.context, t.txt);
                    if (d?.type === "value") readDefs.add(d);
                }
                for (const c of t.childs) scanReads(c);
            };
            scanReads(body);
            const slots = new Map<number, number>();
            const seenContexts = new Set<Context>();
            const collect = (t: Token) => {
                if (t.simBody) return;
                const context = t.context;
                if (context !== undefined && !seenContexts.has(context)
                    && (t.type === "ref_block" || t.type === "block" || t.type === "array_block")) {
                    seenContexts.add(context);
                    for (const [name, varDef] of Object.entries(context.varsDefinition)) {
                        if (isDefinitionAlias(context, name)) continue;
                        if (varDef.type !== "value" || varDef.simOnly || varDef.address === -1) continue;
                        if (!readDefs.has(varDef)) continue;
                        const size = zpIsWide64Type(varDef.internalType) ? 8
                            : varDef.internalType === "long" || varDef.internalType === "slong" ? 4
                            : varDef.internalType === "number" || varDef.internalType === "snumber" ? 2 : 1;
                        if (!scalarFrame(varDef.internalType)) { bad = true; continue; }
                        slots.set(varDef.address, Math.max(slots.get(varDef.address) ?? 0, size));
                    }
                }
                for (const c of t.childs) collect(c);
            };
            collect(body);
            if (bad) { S.zpRecursiveFrameSignatures.delete(signature); continue; }
            const bytes: number[] = [];
            for (const [address, size] of [...slots.entries()].sort((a,b)=>a[0]-b[0]))
                for (let i=0;i<size;i++) bytes.push(address+i);
            for (const site of inlineCallSites)
                if (site.callee === signature && site.enclosing === signature)
                    S.zpRecursiveSelfCalls.set(site.token, bytes);
        }
    }

    // A body can return its result in registers to a register-path
    // caller when the function is otherwise call-eligible (scalar,
    // string/array pair or struct parameters and result, not
    // unsafe) and its final non-parameter child is an expression
    // the register path supports within R0..R6: a scalar or struct
    // address into R0, a pair with address in R0 and length in R1.
    // A void body is duplicated as plain statements plus RTS, so
    // a void call as a statement also stays off the data stack.
    // Statements before the final expression are compiled normally
    // in the duplicated zp body (see compileRefBlockZpRegister);
    // anything else keeps the result on the data stack exactly as
    // before.
    const scalar = (t: ValueType) => t === "number" || t === "snumber" || t === "byte" || t === "sbyte" || t === "bool"
        || t === "long" || t === "slong";
    const eligible = (t: ValueType, context: Context | undefined) =>
        zpIsWide64Type(t)
        || ((scalar(t) || zpIsPairType(t) || zpIsStructType(t))
            && !zpTypeContainsUnsupportedNewInteger(context, t));
    for (const signature of allSignatures) {
        if (S.zpUnsafeSignatures.has(signature)
            && !S.zpRecursiveFrameSignatures.has(signature)) continue;
        if (!(eligible(signature.out, signature.token.context)
            || signature.out === "void")) continue;
        if (!signature.ins.every(t => eligible(t, signature.token.context))) continue;
        const body = signature.token.childs[0];
        if (body?.type !== "ref_block" || body.context === undefined) continue;
        const nonParams = body.childs.filter(child => !isParameter(child)
            && child.type !== "inline" && child.type !== "noinline");
        const last = nonParams[nonParams.length - 1];
        let finalExpr: Token | undefined;
        const neededFor = (expr: Token): number | undefined =>
            zpIsWide64Type(signature.out)
                ? zp64RegistersNeeded(expr)
                : zpIsPairType(signature.out)
                ? zpPairExprRegistersNeeded(expr)
                : zpIsStructType(signature.out)
                    ? zpStructExprRegistersNeeded(expr)
                    : zpExprRegistersNeeded(expr);
        if (signature.out !== "void" && last !== undefined
            && last.type !== "return") {
            if (last.out === undefined
                || !areTypesEqual(last.out, signature.out)) continue;
            const needed = neededFor(last);
            if (needed === undefined || needed > ZP_REGISTER_COUNT) continue;
            finalExpr = last;
        }
        // Early returns jump to the duplicated body's end
        // label with the value in R0/R1, so every return
        // expression must reach the registers too. A return
        // inside a nested function belongs to that function,
        // so the scan does not descend into ref_blocks.
        const returns: Token[] = [];
        const collectReturns = (t: Token) => {
            if (t.type === "return") returns.push(t);
            if (t.type === "ref_block" || t.type === "word_block") return;
            for (const child of t.childs) collectReturns(child);
        };
        nonParams.forEach(collectReturns);
        let returnsOk = true;
        for (const ret of returns) {
            if (signature.out === "void") {
                if (ret.childs.length > 0 && ret.childs[0].out !== "void") {
                    returnsOk = false;
                }
            } else {
                const expr = ret.childs[0];
                if (expr === undefined || expr.out === undefined
                    || !areTypesEqual(expr.out, signature.out)) {
                    returnsOk = false;
                } else {
                    const needed = neededFor(expr);
                    if (needed === undefined || needed > ZP_REGISTER_COUNT) {
                        returnsOk = false;
                    }
                }
            }
        }
        if (!returnsOk) continue;
        if (signature.out !== "void" && finalExpr === undefined
            && returns.length === 0) continue;
        if (signature.out === "void") S.zpRegisterVoidBodies.add(body);
        else S.zpRegisterResultBodies.set(body, finalExpr);
    }
    // --- Function inlining analysis ---
    // A signature can inline when it is an ordinary zp-callable
    // function (not unsafe: no recursion cycle, no address
    // taken or word-block mention, no inline asm), its
    // parameter/result types are register-eligible, its body
    // holds no nested function definition or quoted block
    // (duplicating those would duplicate labels), and its
    // result reaches R0/R1 through the register path: final
    // expression register-supported, early returns likewise.
    // Statements before the final expression compile normally
    // at the site, exactly as in the duplicated zp body.
    const isInlineDirective = (t: Token) => t.type === "inline" || t.type === "noinline";
    type InlineBodyInfo = {
        body: Token,
        finalExpr: Token | undefined,
        // Estimated generated-code bytes of the body, the
        // duplication cost of inlining it at a site. A raw
        // token count prices a loop statement like a literal;
        // the weights below price what each shape roughly
        // emits (loop scaffolding and calls dear, casts and
        // grouping free), calibrated so the bodies the old
        // token heuristic inlined stay inlined and the large
        // hot bodies it refused (AES sub_bytes/mix_columns,
        // ~250-350 emitted bytes each) stay refused: forcing
        // those inline measured -48 jiffy for +3766 .prg
        // bytes, a trade the cost model must not make.
        estBytes: number,
        expressionOnly: boolean,
    };
    const inlineBodyInfo = new Map<FunctionSignature, InlineBodyInfo>();
    const estimateBodyBytes = (t: Token): number => {
        const weight =
            t.type === "while" || t.type === "foreach" ? 10
            : t.type === "if" || t.type === "either" ? 6
            : t.type === "change" || t.type === "poke"
                || t.type === "set_word" || t.type === "lit_word"
                || t.type === "at" ? 4
            : t.type === "word" && t.childs.length > 0 ? 6
            : t.type === "word" || t.type === "literal" ? 2
            : t.type === "block" || t.type === "group"
                || t.type === "ref_block" || t.type.startsWith("cast") ? 0
            : 3;
        return weight + t.childs.reduce(
            (sum, child) => sum + estimateBodyBytes(child), 0);
    };
    const exprNeededFor = (out: ValueType, expr: Token): number | undefined =>
        zpIsWide64Type(out) ? zp64RegistersNeeded(expr)
        : zpIsPairType(out) ? zpPairExprRegistersNeeded(expr)
        : zpIsStructType(out) ? zpStructExprRegistersNeeded(expr)
        : zpExprRegistersNeeded(expr);
    for (const signature of allSignatures) {
        if (S.zpUnsafeSignatures.has(signature)) continue;
        const def = getWordDefinition(signature.token.context, signature.token.txt);
        if (def?.type !== "function" || isMacroSignature(signature) || def.naked) continue;
        if (!(eligible(signature.out, signature.token.context)
            || signature.out === "void")) continue;
        if (!signature.ins.every(t => eligible(t, signature.token.context))) continue;
        const body = signature.token.childs[0];
        if (body?.type !== "ref_block" || body.context === undefined) continue;
        const hasForbidden = (t: Token): boolean =>
            t.type === "ref_block" || t.type === "word_block"
            || t.type === "asm"
            || t.childs.some(hasForbidden);
        if (body.childs.some(child => !isParameter(child) && hasForbidden(child))) continue;
        const statements = body.childs.filter(child =>
            !isParameter(child) && !isInlineDirective(child));
        let finalExpr: Token | undefined;
        if (signature.out !== "void") {
            const last = statements[statements.length - 1];
            if (last !== undefined && last.type !== "return") {
                if (last.out === undefined || !areTypesEqual(last.out, signature.out)) continue;
                const needed = exprNeededFor(signature.out, last);
                if (needed === undefined || needed > ZP_REGISTER_COUNT) continue;
                finalExpr = last;
            }
        }
        // Early returns jump to the end of the inline expansion
        // with the value in R0/R1, so each return expression
        // must reach the registers too.
        const returns: Token[] = [];
        const collectReturns = (t: Token) => {
            if (t.type === "return") returns.push(t);
            for (const child of t.childs) collectReturns(child);
        };
        statements.forEach(collectReturns);
        let returnsOk = true;
        for (const ret of returns) {
            if (signature.out === "void") {
                if (ret.childs.length > 0 && ret.childs[0].out !== "void") returnsOk = false;
            } else {
                const expr = ret.childs[0];
                if (expr === undefined || expr.out === undefined
                    || !areTypesEqual(expr.out, signature.out)) returnsOk = false;
                else {
                    const needed = exprNeededFor(signature.out, expr);
                    if (needed === undefined || needed > ZP_REGISTER_COUNT) returnsOk = false;
                }
            }
        }
        if (!returnsOk) continue;
        if (signature.out !== "void" && finalExpr === undefined && returns.length === 0) continue;
        inlineBodyInfo.set(signature, {
            body,
            finalExpr,
            estBytes: statements.reduce((sum, child) => sum + estimateBodyBytes(child), 0),
            expressionOnly: statements.length === (finalExpr !== undefined ? 1 : 0),
        });
    }

    // Transitive write sets: what a signature may write when
    // it runs, through the functions it calls. A callee that
    // is unsafe (naked, asm, indirect, recursive) or poisoned
    // poisons the caller: its writes cannot be bounded.
    const writeSets = new Map<FunctionSignature, Set<VarDefinitionValue>>();
    const writePoisoned = new Set<FunctionSignature>(poisonedWrites);
    for (const signature of allSignatures) {
        writeSets.set(signature, new Set(directWrites.get(signature) ?? []));
        if (S.zpUnsafeSignatures.has(signature)) writePoisoned.add(signature);
    }
    for (let changed = true; changed;) {
        changed = false;
        for (const [caller, callees] of edges) {
            const writes = writeSets.get(caller);
            if (writes === undefined) continue;
            for (const callee of callees) {
                if (writePoisoned.has(callee) && !writePoisoned.has(caller)) {
                    writePoisoned.add(caller);
                    changed = true;
                }
                for (const def of writeSets.get(callee) ?? []) {
                    if (!writes.has(def)) {
                        writes.add(def);
                        changed = true;
                    }
                }
            }
        }
    }
    const defSize = (def: VarDefinitionValue): number =>
        def.internalType === "2long" || def.internalType === "s2long" ? 8
        : zpIsPairType(def.internalType) || def.internalType === "long"
            || def.internalType === "slong" ? 4
        : zpIsStructType(def.internalType) || def.internalType === "number"
            || def.internalType === "snumber" ? 2 : 1;
    const writesOverlap = (signature: FunctionSignature,
        address: number, size: number): boolean => {
        if (writePoisoned.has(signature)) return true;
        for (const def of writeSets.get(signature) ?? []) {
            if (def.address < address + size && address < def.address + defSize(def)) {
                return true;
            }
        }
        return false;
    };

    // Hotness per signature, propagated from call sites like
    // the parameter-slot analysis: a call in a loop makes the
    // callee hot, a hot caller makes its callees hot.
    const signatureHotScore = new Map<FunctionSignature, number>();
    for (let changed = true; changed;) {
        changed = false;
        for (const site of inlineCallSites) {
            const candidate = Math.max(
                Math.pow(10, Math.min(site.depth, 3)),
                site.enclosing !== undefined
                    ? (signatureHotScore.get(site.enclosing) ?? 0) : 0);
            if (candidate > (signatureHotScore.get(site.callee) ?? 0)) {
                signatureHotScore.set(site.callee, candidate);
                changed = true;
            }
        }
    }
    const siteCounts = new Map<FunctionSignature, number>();
    for (const site of inlineCallSites) {
        siteCounts.set(site.callee, (siteCounts.get(site.callee) ?? 0) + 1);
    }

    // Forced inline on a signature that can never inline is a
    // clear error in the zp backend, where inlining would
    // happen; --no-inline switches the forcing off too, so
    // the same source still compiles for debug/benchmarks.
    if (!S.zpNoInline) {
        for (const signature of allSignatures) {
            if (signature.inlineDirective !== "inline") continue;
            if (inlineBodyInfo.has(signature)) continue;
            const reason = S.zpUnsafeSignatures.has(signature)
                ? "it is recursive, referenced as a value, or its body contains inline asm"
                : "its body or result is not supported by the zp register path";
            logError(signature.token.loc,
                `'inline' cannot be honoured for '${signature.token.txt}': ${reason}`);
            exit();
        }
    }

    // Parameter read redirects: a plain variable or literal
    // argument is read directly by the inlined body and the
    // parameter-slot write is skipped, which is what makes an
    // inlined small function cost the same as the expression
    // written out. Expression-only bodies always qualify; a
    // body with statements qualifies when every statement
    // compiles in the register path (the redirect is only
    // consulted there: a statement falling back to the classic
    // code would read the unwritten parameter slot). Safe only
    // when nothing between the argument's evaluation point
    // and the body reads can change the variable: later
    // arguments and the callee's transitive writes must not
    // touch its slot, and the parameter is never assigned.
    const redirectsFor = (site: InlineCallSite, info: InlineBodyInfo):
        Array<ZpInlineRedirect | undefined> => {
        const signature = site.callee;
        const none = signature.ins.map(() => undefined);
        if (!info.expressionOnly) {
            const statements = info.body.childs.filter(child =>
                !isParameter(child) && child !== info.finalExpr
                && child.type !== "inline" && child.type !== "noinline");
            const statementOk = (statement: Token): boolean =>
                zpStatementZpCompilable(statement)
                || ((statement.type === "inc" || statement.type === "dec") && statement.childs.length === 1
                    && zpWideScalarVariable(zpUnwrapExpr(statement.childs[0])) !== undefined);
            if (!statements.every(statementOk)) return none;
        }
        const paramTokens = info.body.childs.filter(isParameter).reverse();
        const paramDefs = paramTokens.map(t =>
            info.body.context!.varsDefinition[t.txt] as VarDefinitionValue);
        const paramAssigned = new Set<VarDefinitionValue>();
        const scanAssigned = (t: Token) => {
            if ((t.type === "set_word" || (t.type === "lit_word" && !isParameter(t)))
                && paramDefs.includes(getWordDefinition(t.context, t.txt) as VarDefinitionValue)) {
                paramAssigned.add(getWordDefinition(t.context, t.txt) as VarDefinitionValue);
            }
            if ((t.type === "inc" || t.type === "dec") && t.childs[0] !== undefined) {
                const def = getWordDefinition(t.childs[0].context, t.childs[0].txt);
                if (def?.type === "value" && paramDefs.includes(def)) paramAssigned.add(def);
            }
            for (const child of t.childs) scanAssigned(child);
        };
        info.body.childs.forEach(scanAssigned);
        const argWritesOverlap = (arg: Token, address: number, size: number): boolean => {
            if (zpIsPureExpr(arg)) return false;
            let overlap = true;
            const visit = (t: Token) => {
                if (t.type === "word") {
                    const callee = signatureOf(t);
                    if (callee !== undefined && !writesOverlap(callee, address, size)) {
                        overlap = false;
                        return;
                    }
                }
                for (const child of t.childs) visit(child);
            };
            // Only a plain call whose write set is bounded and
            // disjoint proves the later argument harmless;
            // anything else impure is assumed to write.
            const unwrapped = zpUnwrapExpr(arg);
            if (unwrapped.type === "word" && signatureOf(unwrapped) !== undefined) {
                overlap = writesOverlap(signatureOf(unwrapped)!, address, size);
            } else {
                visit(arg);
                overlap = true;
            }
            return overlap;
        };
        return signature.ins.map((paramType, i) => {
            // No quad redirect: compile64Expr reads the
            // parameter slot, so the slot write must happen.
            if (zpIsWide64Type(paramType)) return undefined;
            if (paramAssigned.has(paramDefs[i])) return undefined;
            let arg = site.token.childs[i];
            while ((arg.type === "block" || arg.type === "group") && arg.childs.length === 1) {
                arg = arg.childs[0];
            }
            if (paramType === "long" && zpLongConstant(arg) !== undefined
                && (arg.type === "literal" || arg.type === "cast_long")) {
                // Exact 32-bit literal redirect: the body
                // reads the value as a Long constant and the
                // parameter slot write is skipped.
                return {
                    kind: "literal", value: zpLongConstant(arg)!,
                } as ZpInlineRedirect;
            }
            if (arg.type === "literal"
                && (arg.out === "number" || arg.out === "byte" || arg.out === "bool"
                    || arg.out === "snumber")
                && areTypesEqual(arg.out, paramType)) {
                const value = arg.out === "bool"
                    ? (arg.txt === "true" ? 1 : 0)
                    : getNumberFromLiteral(arg.txt)
                        & (paramType === "number" || paramType === "snumber"
                            ? 65535 : 255);
                return { kind: "literal", value } as ZpInlineRedirect;
            }
            if (arg.type !== "word" || arg.childs.length !== 0) return undefined;
            if (zpIsXIndex(arg)) return undefined;
            const argDef = getWordDefinition(arg.context, arg.txt);
            if (argDef?.type !== "value" || argDef.address < 0) return undefined;
            if (!areTypesEqual(argDef.internalType, paramType)) return undefined;
            const size = defSize(argDef);
            if (writesOverlap(signature, argDef.address, size)) return undefined;
            for (let j = i + 1; j < site.token.childs.length; j++) {
                if (argWritesOverlap(site.token.childs[j], argDef.address, size)) {
                    return undefined;
                }
            }
            return { kind: "var", def: argDef } as ZpInlineRedirect;
        });
    };

    // Per-site decision: directives bypass the heuristic in
    // both directions, --no-inline switches everything off.
    // Automatic heuristic on estimated body bytes: a hot
    // site (lexically in a loop, or in a caller the
    // call-score propagation made hot) inlines bodies up to
    // ~48 estimated bytes with at most 8 hot call sites in
    // the program, or up to ~64 at a single hot site, where
    // the standalone body is suppressed and duplication is
    // bounded by the caller's own unrolling (cold sites of
    // the same function keep the shared body); a cold site
    // inlines only tiny bodies, up to ~24 estimated bytes,
    // called from at most 2 sites, where removing the call
    // and the standalone body pays for the duplication.
    // The call saved is ~12 cycles plus parameter writes;
    // a body far above these budgets spends hundreds of
    // duplicated bytes for that, which the AES forcing
    // experiment priced at +3766 .prg bytes for 48 jiffy.
    const isHotSite = (site: InlineCallSite): boolean =>
        site.depth >= 1
        || (site.enclosing !== undefined
            && (signatureHotScore.get(site.enclosing) ?? 0) >= 10);
    const hotSiteCounts = new Map<FunctionSignature, number>();
    for (const site of inlineCallSites) {
        if (isHotSite(site)) {
            hotSiteCounts.set(site.callee,
                (hotSiteCounts.get(site.callee) ?? 0) + 1);
        }
    }
    const autoInline = (site: InlineCallSite, info: InlineBodyInfo): boolean => {
        const sites = siteCounts.get(site.callee) ?? 0;
        if (isHotSite(site)) {
            const hotSites = hotSiteCounts.get(site.callee) ?? 0;
            return (info.estBytes <= 48 && hotSites <= 8)
                || (info.estBytes <= 64 && hotSites === 1);
        }
        return info.estBytes <= 24 && sites <= 2;
    };
    for (const site of inlineCallSites) {
        const signature = site.callee;
        if (S.zpNoInline || signature.inlineDirective === "noinline") continue;
        const info0 = inlineBodyInfo.get(signature);
        if (signature.inlineDirective !== "inline"
            && (info0 === undefined || !autoInline(site, info0))) continue;
        const info = inlineBodyInfo.get(signature);
        if (info === undefined) continue;
        const call = zpFunctionCall(site.token);
        if (call === undefined) continue;
        const needed = zpCallRegistersNeeded(site.token, call);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) continue;
        S.zpInlineSites.set(site.token, {
            signature,
            body: info.body,
            finalExpr: info.finalExpr,
            redirects: redirectsFor(site, info),
        });
    }

    // Standalone-body suppression: a signature whose every
    // call site inlines in a position the zp code generation
    // provably reaches as a register call needs no classic or
    // ZPCALL body. Conservative: a site in a classic-reachable
    // position (definition initializer, unsupported statement
    // shape, a caller whose own body is still emitted) keeps
    // the body. Fixpoint, because a site inside a suppressed
    // caller only ever runs as inline expansion.
    const siteZpReachable = (site: InlineCallSite): boolean => {
        if (!S.zpInlineSites.has(site.token)) return false;
        let root = site.token;
        while (root.parent !== undefined
            && root.parent.type !== "prog"
            && root.parent.type !== "ref_block"
            && !(root.parent.type === "block"
                && !(root.parent.childs.length === 1
                    && root.parent.out !== "void" && root.parent.out !== undefined))) {
            root = root.parent;
        }
        const container = root.parent;
        if (container?.type === "ref_block"
            && (site.enclosing === undefined
                || !S.zpInlineSuppressedSignatures.has(site.enclosing))) {
            return false;
        }
        const exprFits = (expr: Token | undefined): boolean => {
            if (expr === undefined) return false;
            expr = zpUnwrapExpr(expr);
            const needed = zpIsWide64Type(expr.out)
                ? zp64RegistersNeeded(expr)
                : zpIsPairType(expr.out)
                ? zpPairExprRegistersNeeded(expr)
                : zpIsStructType(expr.out)
                    ? zpStructExprRegistersNeeded(expr)
                    : zpExprRegistersNeeded(expr);
            return needed !== undefined && needed <= ZP_REGISTER_COUNT;
        };
        switch (root.type) {
            case "word":
                return root === site.token && root.out === "void";
            case "set_word":
                return (zpScalarVariable(root) !== undefined
                    || zpLongVariable(root) !== undefined
                    || zp64Variable(root) !== undefined)
                    && exprFits(root.childs[0]);
            case "__prin":
                return exprFits(root.childs[0]);
            case "change": {
                const array = zpArrayVariable(root.childs[0]);
                if (array === undefined) return false;
                const value = zpExprRegistersNeeded(root.childs[2]);
                const index = zpExprRegistersNeeded(root.childs[1]);
                const valueWidth = array.elementSize === 4 ? 2 : 1;
                return value !== undefined && index !== undefined
                    && Math.max(value, valueWidth + index) <= ZP_REGISTER_COUNT;
            }
            case "poke":
                return exprFits(root.childs[0]) && exprFits(root.childs[1]);
            case "set_arrow":
                return exprFits(root.childs[2]);
            case "if":
            case "while":
            case "either": {
                const condition = root.childs[0];
                if (condition === undefined) return false;
                let inside = site.token;
                while (inside.parent !== undefined && inside.parent !== root) {
                    inside = inside.parent;
                }
                if (inside !== condition) return false;
                const needed = zpBoolBranchRegistersNeeded(condition);
                return needed !== undefined && needed <= ZP_REGISTER_COUNT;
            }
            case "return":
                return container?.type === "ref_block";
            default: {
                // A call inside the final expression of a
                // suppressed caller only runs as inline
                // expansion, where the final expression
                // compiles through the register path.
                if (container?.type !== "ref_block") return false;
                const statements = container.childs.filter(child =>
                    !isParameter(child) && !isInlineDirective(child));
                return root === statements[statements.length - 1] && exprFits(root);
            }
        }
    };
    for (let changed = true; changed;) {
        changed = false;
        for (const signature of allSignatures) {
            if (S.zpInlineSuppressedSignatures.has(signature)) continue;
            const sites = inlineCallSites.filter(site => site.callee === signature);
            if (sites.length === 0) continue;
            if (sites.every(siteZpReachable)) {
                S.zpInlineSuppressedSignatures.add(signature);
                changed = true;
            }
        }
    }

    // Dead classic entry: a signature with a duplicated
    // ZPCALL body whose every call site provably compiles as
    // a zp call or an inline expansion needs no classic
    // copy at all. The classic entry is only reachable
    // through the function slot, and the slot address is
    // only read by a classic-compiled call or an
    // address-taken use; the latter marks the signature
    // unsafe, so the site proof is the whole question.
    // Statements dispatch through the zp compilers in both
    // emitted copies of a caller, so a site in a zp-shaped
    // statement is safe whatever the caller; a site in a
    // caller's final expression compiles classic in the
    // caller's classic copy, so it is safe only once the
    // caller is itself classic-dead or inline-suppressed
    // (fixpoint). A definition nested inside a duplicated
    // caller body would be emitted once per copy with the
    // same labels, so such a candidate also waits for the
    // enclosing signature to become classic-dead; a shared
    // (non-duplicated) enclosing body emits it once.
    const exprFitsZp = (expr: Token | undefined): boolean => {
        if (expr === undefined) return false;
        expr = zpUnwrapExpr(expr);
        const needed = zpIsWide64Type(expr.out)
            ? zp64RegistersNeeded(expr)
            : zpIsPairType(expr.out)
            ? zpPairExprRegistersNeeded(expr)
            : zpIsStructType(expr.out)
                ? zpStructExprRegistersNeeded(expr)
                : zpExprRegistersNeeded(expr);
        return needed !== undefined && needed <= ZP_REGISTER_COUNT;
    };
    const conditionFitsZp = (condition: Token): boolean => {
        if (condition.out !== "bool") return false;
        const needed = zpBoolBranchRegistersNeeded(condition);
        return needed !== undefined && needed <= ZP_REGISTER_COUNT;
    };
    const siteZpCompiled = (site: InlineCallSite, candidate?: FunctionSignature): boolean => {
        // A call inside a record field initializer is a zp
        // call only when the whole enclosing construction and
        // statement compile in registers: the climb below
        // passes through the field definition and the new
        // expression, and the enclosing statement shape
        // decides (struct assignment, change on an array of
        // structs, a call argument, a final expression).
        // Declaring such a callee classic-dead without that
        // proof left the function slot unwritten (rnd inside
        // new Entity in entities_in_progress jumped through
        // it to READY), so no shortcut may skip the climb
        // for a record site.
        let inRecord = false;
        for (let parent = site.token.parent; parent !== undefined;
            parent = parent.parent) {
            if (parent.type === "record") inRecord = true;
        }
        if (!inRecord && S.zpInlineSites.has(site.token)
            && siteZpReachable(site)) return true;
        if (!S.zpInlineSites.has(site.token)
            && zpFunctionCall(site.token) === undefined) return false;
        let child = site.token;
        for (let parent = child.parent; parent !== undefined;
            child = parent, parent = parent.parent) {
            switch (parent.type) {
                case "block":
                case "group": {
                    // A void call as a statement of the block.
                    if (child.type === "word" && child.out === "void") {
                        const call = zpFunctionCall(child);
                        if (call === undefined || !call.resultIsVoid) return false;
                        const needed = zpCallRegistersNeeded(child, call);
                        return needed !== undefined
                            && needed <= ZP_REGISTER_COUNT;
                    }
                    continue;
                }
                case "foreach":
                    if (child === parent.childs[3]) continue;
                    return false;
                case "while":
                case "if":
                    if (child === parent.childs[1]) continue;
                    if (child === parent.childs[0]) {
                        return conditionFitsZp(parent.childs[0]);
                    }
                    return false;
                case "either": {
                    if (child === parent.childs[1]
                        || child === parent.childs[2]) continue;
                    if (child !== parent.childs[0]
                        || parent.out !== "void") return false;
                    let hasDefinition = false;
                    const scanDef = (t: Token) => {
                        if (t.type === "lit_word" || t.type === "ref_block"
                            || t.type === "struct") hasDefinition = true;
                        for (const c of t.childs) scanDef(c);
                    };
                    scanDef(parent.childs[1]);
                    scanDef(parent.childs[2]);
                    return !hasDefinition
                        && conditionFitsZp(parent.childs[0]);
                }
                case "record":
                case "new":
                    continue;
                case "set_word":
                case "lit_word": {
                    // A record field definition is not an
                    // assignment statement: keep climbing to
                    // the construction's enclosing statement.
                    if (parent.parent?.type === "record") continue;
                    if (parent.childs.length !== 1) return false;
                    if (zpStatementZpCompilable(parent)) return true;
                    // Pair, struct and 2Long assignments take
                    // the register path too
                    // (compileSetWordZpRegister).
                    return (zpPairVariable(parent) !== undefined
                        || zpStructVariable(parent) !== undefined
                        || zp64Variable(parent) !== undefined)
                        && exprFitsZp(parent.childs[0]);
                }
                case "__prin":
                    // Quad print takes the register path
                    // (compilePrintZpRegister) even though
                    // zpStatementZpCompilable refuses it for
                    // the loop plans.
                    return zpStatementZpCompilable(parent)
                        || (zpIsWide64Type(zpUnwrapExpr(parent.childs[0]).out)
                            && exprFitsZp(parent.childs[0]));
                case "change":
                case "poke":
                    return zpStatementZpCompilable(parent);
                case "set_arrow":
                    return zpSetArrowZpNeeded(parent) !== undefined;
                case "return": {
                    if (site.enclosing === undefined) return false;
                    if (S.zpInlineSuppressedSignatures.has(site.enclosing)) {
                        return true;
                    }
                    const enclosingBody = site.enclosing.token.childs[0];
                    return S.zpRegisterResultBodies.has(enclosingBody)
                        || S.zpRegisterVoidBodies.has(enclosingBody);
                }
                case "ref_block": {
                    // A void call statement directly in the
                    // body dispatches through the zp call
                    // compiler in both copies.
                    if (child.type === "word" && child.out === "void") {
                        const call = zpFunctionCall(child);
                        if (call === undefined || !call.resultIsVoid) return false;
                        const needed = zpCallRegistersNeeded(child, call);
                        return needed !== undefined
                            && needed <= ZP_REGISTER_COUNT;
                    }
                    // The caller's final expression: classic
                    // in its classic copy, registers in its
                    // ZPCALL copy or inline expansion.
                    // A self-call in the candidate's own
                    // final expression compiles in registers
                    // in the ZPCALL copy that remains once
                    // the classic copy is dead: the proof is
                    // circular only in appearance, since the
                    // classic copy is exactly what is being
                    // removed (recursive either fact).
                    if (site.enclosing === undefined
                        || (!S.zpClassicDeadSignatures.has(site.enclosing)
                            && site.enclosing !== candidate
                            && !S.zpInlineSuppressedSignatures.has(site.enclosing))) {
                        return false;
                    }
                    const statements = parent.childs.filter(c =>
                        !isParameter(c) && !isInlineDirective(c));
                    return child === statements[statements.length - 1]
                        && exprFitsZp(child);
                }
                case "prog":
                    // A void call statement at top level.
                    if (child.type === "word" && child.out === "void") {
                        const call = zpFunctionCall(child);
                        if (call === undefined || !call.resultIsVoid) return false;
                        const needed = zpCallRegistersNeeded(child, call);
                        return needed !== undefined
                            && needed <= ZP_REGISTER_COUNT;
                    }
                    return false;
                case "array_block":
                case "word_block":
                case "struct":
                case "asm":
                    return false;
                default:
                    // An expression operator, cast, at, arrow
                    // or outer call argument: keep climbing
                    // to the enclosing statement, whose shape
                    // decides. The register-need proof there
                    // accounts for this call.
                    continue;
            }
        }
        return false;
    };
    const definitionEmittedOnce = (signature: FunctionSignature): boolean => {
        // Ancestor function bodies: a duplicated body emits
        // the definition once per copy unless that ancestor
        // is classic-dead (one copy) -- inline-suppressed
        // ancestors cannot contain a nested definition.
        for (let parent = signature.token.parent; parent !== undefined;
            parent = parent.parent) {
            if (parent.type !== "ref_block") continue;
            const ancestor = parent.parent?.functionSignature;
            if (ancestor === undefined) return false;
            const ancestorBody = ancestor.token.childs[0];
            const duplicated = S.zpRegisterResultBodies.has(ancestorBody)
                || S.zpRegisterVoidBodies.has(ancestorBody);
            if (duplicated && !S.zpClassicDeadSignatures.has(ancestor)) {
                return false;
            }
        }
        return true;
    };
    for (let changed = true; changed;) {
        changed = false;
        for (const signature of allSignatures) {
            if (S.zpClassicDeadSignatures.has(signature)) continue;
            if (S.zpUnsafeSignatures.has(signature)
                && (otherMarked.has(signature)
                    || (!S.zpRecursiveFrameSignatures.has(signature)
                        && !zpAsmCallSignatures.has(signature)))) continue;
            if (S.zpInlineSuppressedSignatures.has(signature)) continue;
            const def = getWordDefinition(signature.token.context,
                signature.token.txt);
            if (def?.type !== "function" || isMacroSignature(signature) || def.naked) continue;
            const body = signature.token.childs[0];
            if (!S.zpRegisterResultBodies.has(body)
                && !S.zpRegisterVoidBodies.has(body)) continue;
            if (!definitionEmittedOnce(signature)) continue;
            const sites = inlineCallSites.filter(site => site.callee === signature);
            if (!sites.every(site => siteZpCompiled(site, signature))) continue;
            S.zpClassicDeadSignatures.add(signature);
            changed = true;
        }
    }

    // Quad register-result duplication is pruned when the
    // classic copy stays alive anyway (not classic-dead),
    // the function is not recursive (frame/tail want the
    // register result), and a body statement still falls
    // back classic: duplicating a body of classic quad
    // statements buys only the result pop at the caller
    // and measured +2852 .prg bytes on 188_decimal. The
    // shared body keeps the whole boundary -- parameter
    // slots written by the caller, ZPCALL entry, result
    // popped as four cells -- with one copy. A body whose
    // statements all take the register path (or only a
    // final expression) keeps its duplicated register
    // body, as does every classic-dead signature.
    for (const signature of allSignatures) {
        if (!zpIsWide64Type(signature.out)) continue;
        if (S.zpClassicDeadSignatures.has(signature)) continue;
        if (S.zpRecursiveFrameSignatures.has(signature)) continue;
        const body = signature.token.childs[0];
        if (!S.zpRegisterResultBodies.has(body)) continue;
        const finalExpr = S.zpRegisterResultBodies.get(body);
        const statementZp = (statement: Token): boolean => {
            if (zpStatementZpCompilable(statement)) return true;
            if ((statement.type === "set_word" || statement.type === "lit_word")
                && zp64Variable(statement) !== undefined) {
                const needed = zp64RegistersNeeded(statement.childs[0]);
                return needed !== undefined && needed <= ZP_REGISTER_COUNT;
            }
            if (statement.type === "__prin"
                && zpIsWide64Type(zpUnwrapExpr(statement.childs[0]).out)) {
                const needed = zp64RegistersNeeded(statement.childs[0]);
                return needed !== undefined && needed <= ZP_REGISTER_COUNT;
            }
            if (statement.type === "word" && statement.out === "void") {
                const call = zpFunctionCall(statement);
                if (call === undefined) return false;
                const needed = zpCallRegistersNeeded(statement, call);
                return needed !== undefined && needed <= ZP_REGISTER_COUNT;
            }
            return false;
        };
        const statements = body.childs.filter(child =>
            !isParameter(child) && child !== finalExpr
            && child.type !== "inline" && child.type !== "noinline");
        if (statements.some(statement => !statementZp(statement))) {
            S.zpRegisterResultBodies.delete(body);
        }
    }

    // Shared bodies (no duplicated ZPCALL copy: early
    // return, or a final expression the register path does
    // not support) keep their one body, but the same site
    // proof kills the classic entry around it: parameter
    // pops, CALL_<n> label and the definition-point address
    // push/store. An entry-dead caller still compiles its
    // final expression classic, so it does not help its
    // callees become classic-dead; no fixpoint needed here.
    for (const signature of allSignatures) {
        if (S.zpUnsafeSignatures.has(signature)
            && (otherMarked.has(signature)
                || (!S.zpRecursiveFrameSignatures.has(signature)
                    && !zpAsmCallSignatures.has(signature)))) continue;
        if (S.zpInlineSuppressedSignatures.has(signature)) continue;
        if (S.zpClassicDeadSignatures.has(signature)) continue;
        const def = getWordDefinition(signature.token.context,
            signature.token.txt);
        if (def?.type !== "function" || isMacroSignature(signature) || def.naked) continue;
        const body = signature.token.childs[0];
        if (S.zpRegisterResultBodies.has(body)
            || S.zpRegisterVoidBodies.has(body)) continue;
        if (!definitionEmittedOnce(signature)) continue;
        const sites = inlineCallSites.filter(site => site.callee === signature);
        if (!sites.every(site => siteZpCompiled(site, signature))) continue;
        S.zpClassicEntryDeadSignatures.add(signature);
    }

    zpMarkDeadMixStores(ast);
}

export type ZpFunctionCall = {
    entryLabel: string,
    // size is the slot size in bytes: 1 byte/bool, 2 number or
    // struct address, 4 string/array pair (address then length)
    // or Long (little-endian). kind says how the argument
    // expression is evaluated: a pair and a Long take two
    // registers, scalar and struct one each.
    params: Array<{ name: string, address: number, size: number, kind: "scalar" | "pair" | "struct" | "long" | "quad" }>,
    // True when the callee body leaves its result in registers
    // (R0, plus R1 for a pair) instead of on the data stack
    // (see zpRegisterResultBodies). Always false for void, where
    // there is no result to leave anywhere.
    resultInRegister: boolean,
    resultIsPair: boolean,
    resultIsStruct: boolean,
    resultIsLong: boolean,
    resultIsQuad: boolean,
    resultIsVoid: boolean,
};

// A direct call the register path can emit: a non-macro user
// function with scalar (number/byte/bool), string/array pair or
// struct parameters and scalar, pair, struct or void result, not
// marked unsafe. Anything else returns undefined and the whole
// expression falls back to the classic stack path.
export function zpFunctionCall(ast: Token): ZpFunctionCall | undefined {
    if (ast.type !== "word") return undefined;
    const def = getWordDefinition(ast.context, ast.txt);
    if (def?.type !== "function") return undefined;
    const signature = ast.functionSignature !== undefined
        && def.signatures.includes(ast.functionSignature)
        ? ast.functionSignature
        : findSuitableSignature(ast.childs, def.signatures);
    if (signature === undefined || isMacroSignature(signature)
        || def.naked
        || (S.zpUnsafeSignatures.has(signature)
            && !S.zpRecursiveFrameSignatures.has(signature)
            && !zpAsmCallSignatures.has(signature))) return undefined;
    const scalar = (t: ValueType) => t === "number" || t === "snumber" || t === "byte" || t === "sbyte" || t === "bool";
    const eligible = (t: ValueType) => zpIsWide64Type(t)
        || ((scalar(t) || zpIsWide32Type(t)
            || zpIsPairType(t) || zpIsStructType(t))
            && !zpTypeContainsUnsupportedNewInteger(ast.context, t));
    if (!(eligible(signature.out) || signature.out === "void")) return undefined;
    if (!signature.ins.every(eligible)) return undefined;
    if (ast.childs.length !== signature.ins.length) return undefined;
    const body = signature.token.childs[0];
    if (body?.type !== "ref_block" || body.functionIndex === undefined
        || body.context === undefined) return undefined;
    // Parameter tokens sit first in the body, reversed by
    // buildLinks for the classic stack pops; reverse back to the
    // declared order, matching signature.ins.
    const paramTokens = body.childs.filter(isParameter).reverse();
    if (paramTokens.length !== signature.ins.length) return undefined;
    const params: ZpFunctionCall["params"] = [];
    for (let i = 0; i < paramTokens.length; i++) {
        const paramDef = body.context.varsDefinition[paramTokens[i].txt];
        if (paramDef?.type !== "value") return undefined;
        if (!areTypesEqual(paramDef.internalType, signature.ins[i])) return undefined;
        if (zpIsPairType(paramDef.internalType)) {
            params.push({ name: paramTokens[i].txt, address: paramDef.address, size: 4, kind: "pair" });
        } else if (zpIsStructType(paramDef.internalType)) {
            params.push({ name: paramTokens[i].txt, address: paramDef.address, size: 2, kind: "struct" });
        } else if (zpIsWide64Type(paramDef.internalType)) {
            params.push({ name: paramTokens[i].txt, address: paramDef.address, size: 8, kind: "quad" });
        } else if (zpIsWide32Type(paramDef.internalType)) {
            params.push({ name: paramTokens[i].txt, address: paramDef.address, size: 4, kind: "long" });
        } else if (scalar(paramDef.internalType)) {
            params.push({
                name: paramTokens[i].txt,
                address: paramDef.address,
                size: paramDef.internalType === "number" || paramDef.internalType === "snumber" ? 2 : 1,
                kind: "scalar",
            });
        } else return undefined;
    }
    return {
        entryLabel: `ZPCALL_${body.functionIndex}`,
        params,
        resultInRegister: S.zpRegisterResultBodies.has(body),
        resultIsPair: zpIsPairType(signature.out),
        resultIsStruct: zpIsStructType(signature.out),
        resultIsLong: zpIsWide32Type(signature.out),
        resultIsQuad: zpIsWide64Type(signature.out),
        resultIsVoid: signature.out === "void",
    };
}

// Registers needed to evaluate a zp call whose result lands at
// the destination register: arguments are staged before any
// parameter slot is written, in consecutive registers when the
// total argument width (1 per scalar, 2 per pair) fits, else in
// static slots with each argument evaluated at the destination
// register. The result itself needs 1 register, 2 for a pair.
// Live caller temporaries below the destination are spilled
// around the call itself, not counted here.
export function zpCallRegistersNeeded(ast: Token, call: ZpFunctionCall): number | undefined {
    const widths = call.params.map(p => p.size === 8 ? 4 : p.size === 4 ? 2 : 1);
    const totalWidth = widths.reduce((a, b) => a + b, 0);
    let offset = 0;
    let stagedNeeded = call.resultIsQuad ? 4 : call.resultIsPair || call.resultIsLong ? 2 : 1;
    let staticNeeded = call.resultIsQuad ? 4 : call.resultIsPair || call.resultIsLong ? 2 : 1;
    for (let i = 0; i < ast.childs.length; i++) {
        const childNeeded = call.params[i].kind === "quad"
            ? zp64RegistersNeeded(ast.childs[i])
            : call.params[i].kind === "pair"
            ? zpPairExprRegistersNeeded(ast.childs[i])
            : call.params[i].kind === "struct"
                ? zpStructExprRegistersNeeded(ast.childs[i])
                : zpExprRegistersNeeded(ast.childs[i]);
        if (childNeeded === undefined) return undefined;
        stagedNeeded = Math.max(stagedNeeded, offset + childNeeded);
        staticNeeded = Math.max(staticNeeded, childNeeded);
        offset += widths[i];
    }
    // Register staging is used when it fits within R0..R6 from a
    // zero base; at a nonzero destination the emitter may still
    // choose static staging, whose need is the smaller bound
    // already accounted by the caller's register arithmetic.
    return stagedNeeded <= ZP_REGISTER_COUNT ? stagedNeeded : staticNeeded;
}

// Naked asm call staging: the body expects its arguments
// on the classic data stack and leaves its result there,
// entered by a plain JSR to the definition name. A
// register caller evaluates each argument in registers
// and pushes it in classic order (pair: length below
// address; Long: high cell below low), so argument
// expressions stay in registers instead of dragging the
// whole statement classic. Live temporaries below the
// destination spill on the hardware stack around the
// whole sequence, which is re-entrant (a naked call in a
// recursive body, or in its own argument, restores its
// own spill). The result pops into the destination
// register(s) before the spill restore.
export type ZpNakedCall = {
    label: string,
    ins: ValueType[],
    out: ValueType,
};
export function zpNakedCall(ast: Token): ZpNakedCall | undefined {
    if (ast.type !== "word") return undefined;
    const def = getWordDefinition(ast.context, ast.txt);
    if (def?.type !== "function" || !def.naked) return undefined;
    const signature = ast.functionSignature !== undefined
        && def.signatures.includes(ast.functionSignature)
        ? ast.functionSignature
        : findSuitableSignature(ast.childs, def.signatures);
    if (signature === undefined || isMacroSignature(signature)) {
        return undefined;
    }
    if (ast.childs.length !== signature.ins.length) return undefined;
    const eligible = (t: ValueType) =>
        t === "number" || t === "snumber" || t === "byte"
        || t === "sbyte" || t === "bool" || zpIsWide32Type(t)
        || zpIsPairType(t) || zpIsStructType(t);
    if (!signature.ins.every(eligible)) return undefined;
    if (!(eligible(signature.out) || signature.out === "void")) {
        return undefined;
    }
    if (zpTypeContainsUnsupportedNewInteger(ast.context, signature.out)
        || signature.ins.some(t =>
            zpTypeContainsUnsupportedNewInteger(ast.context, t))) {
        return undefined;
    }
    return { label: ast.txt, ins: signature.ins, out: signature.out };
}
export function zpNakedCallRegistersNeeded(
    ast: Token, call: ZpNakedCall,
): number | undefined {
    let needed = zpIsPairType(call.out) || zpIsWide32Type(call.out)
        ? 2 : 1;
    for (let i = 0; i < ast.childs.length; i++) {
        const type = call.ins[i];
        const childNeeded = zpIsPairType(type)
            ? zpPairExprRegistersNeeded(ast.childs[i])
            : zpIsStructType(type)
                ? zpStructExprRegistersNeeded(ast.childs[i])
                : zpExprRegistersNeeded(ast.childs[i]);
        if (childNeeded === undefined) return undefined;
        needed = Math.max(needed, childNeeded);
    }
    return needed;
}
export function compileZpNakedCall(
    ast: Token, call: ZpNakedCall, reg: number, needHigh = true,
): Assembly {
    const asm: Assembly = [
        `; zp: naked call ${call.label}, arguments staged in registers and pushed in classic order`,
    ];
    for (let r = 0; r < reg; r++) {
        asm.push(`LDA R${r}+1`, "PHA", `LDA R${r}`, "PHA");
    }
    const pushCell = (lo: string, hi: string | undefined): Assembly => [
        `LDA ${lo}`, "STA STACKACCESS",
        hi !== undefined ? `LDA ${hi}` : "LDA #0",
        "STA STACKACCESS+1",
        "JSR PUSH16",
    ];
    for (let i = 0; i < ast.childs.length; i++) {
        const type = call.ins[i];
        if (zpIsPairType(type)) {
            asm.push(...compilePairExprToZpRegisters(ast.childs[i], reg));
            asm.push(...pushCell(`R${reg + 1}`, `R${reg + 1}+1`));
            asm.push(...pushCell(`R${reg}`, `R${reg}+1`));
        } else if (zpIsWide32Type(type)) {
            asm.push(...compileLongOperand(ast.childs[i], reg));
            asm.push(...pushCell(`R${reg + 1}`, `R${reg + 1}+1`));
            asm.push(...pushCell(`R${reg}`, `R${reg}+1`));
        } else if (zpIsStructType(type)) {
            asm.push(...compileStructExprToZpRegister(ast.childs[i], reg));
            asm.push(...pushCell(`R${reg}`, `R${reg}+1`));
        } else {
            const wide = type === "number" || type === "snumber";
            asm.push(...compileExprToZpRegister(ast.childs[i], reg, wide));
            asm.push(...pushCell(`R${reg}`, wide ? `R${reg}+1` : undefined));
        }
    }
    asm.push(`JSR ${call.label}`);
    const popCell = (dest: string, high: boolean): Assembly => [
        "JSR POP16",
        "LDA STACKACCESS", `STA ${dest}`,
        ...(high ? ["LDA STACKACCESS+1", `STA ${dest}+1`] : []),
    ];
    if (zpIsPairType(call.out)) {
        asm.push(...popCell(`R${reg}`, true));
        asm.push(...popCell(`R${reg + 1}`, true));
    } else if (zpIsWide32Type(call.out)) {
        asm.push(...popCell(`R${reg}`, true));
        asm.push(...popCell(`R${reg + 1}`, true));
    } else if (call.out !== "void") {
        asm.push(...popCell(`R${reg}`, needHigh));
    }
    for (let r = reg - 1; r >= 0; r--) {
        asm.push("PLA", `STA R${r}`, "PLA", `STA R${r}+1`);
    }
    return asm;
}

// Registers needed for a string/array pair expression, address
// and length landing in two consecutive registers: a pair
// variable, a string literal, or a call returning a pair.
export function zpPairExprRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpPairExprRegistersNeeded(ast.childs[0]);
    }
    const blockParts = zpBlockValueParts(ast);
    if (blockParts !== undefined) {
        return zpPairExprRegistersNeeded(blockParts.expr) === undefined
            ? undefined : ZP_REGISTER_COUNT;
    }
    if (ast.type === "either" && ast.childs.length === 3
        && zpIsPairType(ast.out)) {
        const thenParts = zpEitherBranchParts(ast.childs[1]);
        const elseParts = zpEitherBranchParts(ast.childs[2]);
        if (thenParts === undefined || elseParts === undefined) return undefined;
        const condition = zpBoolBranchRegistersNeeded(ast.childs[0]);
        const thenNeeded = zpPairExprRegistersNeeded(thenParts.expr);
        const elseNeeded = zpPairExprRegistersNeeded(elseParts.expr);
        if (condition === undefined || thenNeeded === undefined
            || elseNeeded === undefined) return undefined;
        if (thenParts.statements.length > 0
            || elseParts.statements.length > 0) return ZP_REGISTER_COUNT;
        return Math.max(condition, thenNeeded, elseNeeded);
    }
    if (!zpIsPairType(ast.out)) return undefined;
    if (zpTypeContainsUnsupportedNewInteger(ast.context, ast.out)) return undefined;
    if (zpPairVariable(ast) !== undefined) return 2;
    if (ast.type === "literal" && ast.out === "string") return 2;
    if (ast.type === "arrow") {
        const field = zpStructField(ast);
        if (field === undefined || !zpIsPairType(field.type)) return undefined;
        const base = zpStructExprRegistersNeeded(ast.childs[0]);
        return base === undefined ? undefined : Math.max(2, base);
    }
    if (ast.type === "rom_array") {
        // Rom-array: the pair is the table label and its
        // compile-time length, two immediates.
        return 2;
    }
    if (ast.type === "array" && ast.childs.length === 1
        && ast.childs[0].type === "array_block"
        && Array.isArray(ast.out) && ast.out[0] === "array") {
        // Array literal: elements evaluate one at a time at
        // the destination register into the heap block, like
        // record fields; the pair is address + literal length.
        const elementType = ast.out[1];
        let needed = 2;
        for (const element of ast.childs[0].childs) {
            const elementNeeded = zpRecordFieldRegistersNeeded(elementType, element);
            if (elementNeeded === undefined) return undefined;
            needed = Math.max(needed, elementNeeded);
        }
        return needed;
    }
    if (ast.type === "array" && ast.childs.length === 2
        && Array.isArray(ast.out) && ast.out[0] === "array") {
        // Sized array: count into the length register, heap
        // address into the address register, HEAPTOP advanced
        // by count * element size (a shift: every element
        // size here is a power of two).
        const count = zpExprRegistersNeeded(ast.childs[0]);
        return count === undefined ? undefined : Math.max(2, count);
    }
    if (ast.type === "at" && ast.childs.length === 2) {
        const array = zpPairArrayVariable(ast.childs[0]);
        if (array === undefined || ast.out === undefined
            || !areTypesEqual(array.elementType, ast.out)) return undefined;
        const index = zpExprRegistersNeeded(ast.childs[1]);
        return index === undefined ? undefined : Math.max(2, index);
    }
    if (ast.type === "cast_string" && ast.childs.length === 1) {
        const child = ast.childs[0];
        if (child.out === "string") return zpPairExprRegistersNeeded(child);
        const needed = zpIsWide64Type(child.out)
            ? zp64RegistersNeeded(child)
            : zpIsWide32Type(child.out)
            ? zpLongRegistersNeeded(child)
            : zpExprRegistersNeeded(child);
        return needed === undefined ? undefined : Math.max(2, needed);
    }
    if (ast.type === "str_join" && ast.childs.length === 2) {
        const left = zpPairExprRegistersNeeded(ast.childs[0]);
        const right = zpPairExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 2 + right);
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsPair) {
        return zpCallRegistersNeeded(ast, call);
    }
    const naked = zpNakedCall(ast);
    if (naked !== undefined && zpIsPairType(naked.out)) {
        return zpNakedCallRegistersNeeded(ast, naked);
    }
    return undefined;
}

// Registers needed for one record field initializer, by the
// field's declared type: scalar/Long/pair/struct expressions
// each through their own register path, a nested new through
// this same proof recursively.
export function zpRecordFieldRegistersNeeded(type: ValueType, expr: Token): number | undefined {
    if (!areTypesEqual(type, getReturnTypeOfAWord(expr))) return undefined;
    if (zpIsPairType(type)) return zpPairExprRegistersNeeded(expr);
    if (zpIsStructType(type)) return zpStructExprRegistersNeeded(expr);
    if (zpIsWide32Type(type)) return zpLongRegistersNeeded(expr);
    if (type === "number" || type === "byte" || type === "sbyte" || type === "bool"
        || type === "snumber") {
        return zpExprRegistersNeeded(expr);
    }
    return undefined;
}

// The struct definition and record token of a new expression,
// when the shape is the ordinary constructor form.
export function zpRecordDefinition(ast: Token):
    { structDef: VarDefinitionStruct, record: Token } | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "new" || token.childs.length !== 2) return undefined;
    const record = token.childs[1];
    if (record.type !== "record" || !zpIsStructType(token.out)) return undefined;
    const structDef = getWordDefinition(token.context, (token.out as UserType)[1]);
    if (structDef?.type !== "struct") return undefined;
    return { structDef, record };
}

// Registers needed for a struct expression, the record address
// landing in one register: a struct variable, a call returning a
// struct, a struct-typed field of another struct expression, or
// a new record whose every field initializer is register
// supported (all-or-nothing: one unsupported field keeps the
// whole construction classic, with its classic diagnostics).
// Field values evaluate at the destination register itself --
// the record base waits on the hardware stack meanwhile -- so
// the need is the widest field, not one plus the widest.
export function zpStructExprRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpStructExprRegistersNeeded(ast.childs[0]);
    }
    const blockParts = zpBlockValueParts(ast);
    if (blockParts !== undefined) {
        return zpStructExprRegistersNeeded(blockParts.expr) === undefined
            ? undefined : ZP_REGISTER_COUNT;
    }
    if (ast.type === "either" && ast.childs.length === 3
        && zpIsStructType(ast.out)) {
        const thenParts = zpEitherBranchParts(ast.childs[1]);
        const elseParts = zpEitherBranchParts(ast.childs[2]);
        if (thenParts === undefined || elseParts === undefined) return undefined;
        const condition = zpBoolBranchRegistersNeeded(ast.childs[0]);
        const thenNeeded = zpStructExprRegistersNeeded(thenParts.expr);
        const elseNeeded = zpStructExprRegistersNeeded(elseParts.expr);
        if (condition === undefined || thenNeeded === undefined
            || elseNeeded === undefined) return undefined;
        if (thenParts.statements.length > 0
            || elseParts.statements.length > 0) return ZP_REGISTER_COUNT;
        return Math.max(condition, thenNeeded, elseNeeded);
    }
    if (!zpIsStructType(ast.out)) return undefined;
    if (zpTypeContainsUnsupportedNewInteger(ast.context, ast.out)) return undefined;
    if (zpStructVariable(ast) !== undefined) return 1;
    if (ast.type === "arrow") {
        const field = zpStructField(ast);
        if (field === undefined || !zpIsStructType(field.type)) return undefined;
        return zpStructExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "at" && ast.childs.length === 2) {
        // Element of an array of structs: the record address
        // stored at base + index * 2.
        const array = zpStructArrayVariable(ast.childs[0]);
        if (array === undefined
            || ast.out === undefined || !areTypesEqual(array.elementType, ast.out)) return undefined;
        const index = zpExprRegistersNeeded(ast.childs[1]);
        return index === undefined ? undefined : Math.max(1, index);
    }
    const record = zpRecordDefinition(ast);
    if (record !== undefined) {
        let needed = 1;
        for (const child of record.record.childs) {
            const component = record.structDef.elements
                .find(element => element.name === child.txt);
            if (component === undefined || child.childs.length !== 1) {
                return undefined;
            }
            const fieldNeeded = zpRecordFieldRegistersNeeded(
                component.def.out, child.childs[0]);
            if (fieldNeeded === undefined) return undefined;
            needed = Math.max(needed, fieldNeeded);
        }
        return needed;
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsStruct) {
        return zpCallRegistersNeeded(ast, call);
    }
    const naked = zpNakedCall(ast);
    if (naked !== undefined && zpIsStructType(naked.out)) {
        return zpNakedCallRegistersNeeded(ast, naked);
    }
    return undefined;
}

// Registers needed for a Long expression, result in the pair
// R<reg>/R<reg+1>: a binary Long operation evaluates its left
// operand into the pair and its right operand into the next
// pair R<reg+2>/R<reg+3> (a constant or a zero-page slot
// operand is a direct 4-byte operand instead and needs no
// registers), so nesting costs two registers per level and a
// statement whose need passes R6 falls back to the classic
// stack path whole. A narrow operand widened to Long
// evaluates into one register and zeroes the pair's high
// register. Forms with no Long lowering return undefined:
// a struct field of type Long, and (until their own steps)
// Long multiplication/division and Long calls.
export function zpLongOperandNeeded(ast: Token): number | undefined {
    return zpIsWide64Type(ast.out) ? zp64RegistersNeeded(ast)
        : zpIsWide32Type(ast.out)
        ? zpLongRegistersNeeded(ast)
        : zpExprRegistersNeeded(ast);
}

export function zpLongRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpLongRegistersNeeded(ast.childs[0]);
    }
    const blockParts = zpBlockValueParts(ast);
    if (blockParts !== undefined) {
        return zpLongOperandNeeded(blockParts.expr) === undefined
            ? undefined : ZP_REGISTER_COUNT;
    }
    if (!zpIsWide32Type(ast.out)) return undefined;
    if (zpLongConstant(ast) !== undefined) return 2;
    if (zpLongVariable(ast) !== undefined) return 2;
    if (ast.type === "arrow") {
        const field = zpStructField(ast);
        if (field === undefined || !zpIsWide32Type(field.type)) return undefined;
        const base = zpStructExprRegistersNeeded(ast.childs[0]);
        return base === undefined ? undefined : Math.max(2, base);
    }
    if (ast.type === "at" && ast.childs.length === 2) {
        const array = zpArrayVariable(ast.childs[0]);
        if (array === undefined || array.elementSize !== 4) return undefined;
        const index = zpExprRegistersNeeded(ast.childs[1]);
        return index === undefined ? undefined : Math.max(2, index);
    }
    if ((ast.type === "cast_long" || ast.type === "cast_slong") && ast.childs.length === 1) {
        const child = zpLongOperandNeeded(ast.childs[0]);
        return child === undefined ? undefined : Math.max(2, child);
    }
    if ((ast.type === "plus" || ast.type === "minus"
        || ast.type === "band" || ast.type === "bor" || ast.type === "bxor")
        && ast.childs.length === 2) {
        if (zpLongConstant(ast.childs[1]) !== undefined
            || zpDirectLong(ast.childs[1]) !== undefined
            || zpLongDirectRefs(ast.childs[1]) !== undefined) {
            const left = zpLongOperandNeeded(ast.childs[0]);
            return left === undefined ? undefined : Math.max(2, left);
        }
        if (zpLongConstant(ast.childs[0]) !== undefined) {
            const right = zpLongOperandNeeded(ast.childs[1]);
            return right === undefined ? undefined : Math.max(2, right);
        }
        const left = zpLongOperandNeeded(ast.childs[0]);
        const right = zpLongOperandNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 2 + right);
    }
    if ((ast.type === "bnot" || ast.type === "not") && ast.childs.length === 1) {
        const child = zpLongOperandNeeded(ast.childs[0]);
        return child === undefined ? undefined : Math.max(2, child);
    }
    if ((ast.type === "shl" || ast.type === "shr") && ast.childs.length === 2) {
        const left = zpLongOperandNeeded(ast.childs[0]);
        if (left === undefined) return undefined;
        if (zpLongConstant(ast.childs[1]) !== undefined
            || zpDirectLong(ast.childs[1]) !== undefined
            || zpLongDirectRefs(ast.childs[1]) !== undefined) {
            return Math.max(2, left);
        }
        const count = zpLongOperandNeeded(ast.childs[1]);
        if (count === undefined) return undefined;
        return Math.max(left, 2 + count);
    }
    if (ast.type === "either" && ast.childs.length === 3) {
        const thenParts = zpEitherBranchParts(ast.childs[1]);
        const elseParts = zpEitherBranchParts(ast.childs[2]);
        if (thenParts === undefined || elseParts === undefined) return undefined;
        const condition = zpBoolBranchRegistersNeeded(ast.childs[0]);
        const thenNeeded = zpLongOperandNeeded(thenParts.expr);
        const elseNeeded = zpLongOperandNeeded(elseParts.expr);
        if (condition === undefined || thenNeeded === undefined
            || elseNeeded === undefined) return undefined;
        if (thenParts.statements.length > 0
            || elseParts.statements.length > 0) return ZP_REGISTER_COUNT;
        return Math.max(2, condition, thenNeeded, elseNeeded);
    }
    if (ast.type === "mult" && ast.childs.length === 2) {
        // Constant multiplier: a power of two shifts in
        // place, a cheap 16-bit chain uses one scratch pair,
        // anything else takes the generic form below.
        const leftConstant = zpLongConstant(ast.childs[0]);
        const rightConstant = zpLongConstant(ast.childs[1]);
        const constant = leftConstant ?? rightConstant;
        if (constant !== undefined) {
            const operand = zpLongOperandNeeded(
                leftConstant !== undefined ? ast.childs[1] : ast.childs[0]);
            if (operand === undefined) return undefined;
            if (constant === 0 || constant === 1
                || Number.isInteger(Math.log2(constant))) {
                return Math.max(2, operand);
            }
            if (constant <= 65535 && zpMultPlan(constant) !== undefined) {
                return Math.max(4, operand);
            }
            return leftConstant !== undefined
                ? Math.max(2 + operand, 6)
                : Math.max(operand, 6);
        }
        // Generic 32x32 (or Long by Byte/Number, the narrow
        // side widened): multiplicand pair, multiplier pair
        // at +2, accumulator pair at +4. Six registers, so a
        // multiply nested past R2 falls back whole.
        const left = zpLongOperandNeeded(ast.childs[0]);
        const right = zpLongOperandNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 2 + right, 6);
    }
    if (ast.type === "word" && ast.childs.length >= 0) {
        const call = zpFunctionCall(ast);
        if (call !== undefined && call.resultIsLong) {
            return zpCallRegistersNeeded(ast, call);
        }
        const naked = zpNakedCall(ast);
        if (naked !== undefined && zpIsWide32Type(naked.out)) {
            return zpNakedCallRegistersNeeded(ast, naked);
        }
    }
    if ((ast.type === "div" || ast.type === "mod") && ast.childs.length === 2) {
        if (S.zpDivModCseReuses.has(ast)) return 2;
        if (zpLongPow2DivisorShift(ast.childs[1]) !== undefined) {
            const dividend = zpLongOperandNeeded(ast.childs[0]);
            return dividend === undefined ? undefined : Math.max(2, dividend);
        }
        // Generic division: dividend pair becomes the
        // quotient, divisor pair at +2, remainder pair at
        // +4, compare-then-subtract so no trial register.
        const left = zpLongOperandNeeded(ast.childs[0]);
        if (left === undefined) return undefined;
        if (zpLongConstant(ast.childs[1]) !== undefined) {
            return Math.max(left, 6);
        }
        const right = zpLongOperandNeeded(ast.childs[1]);
        if (right === undefined) return undefined;
        return Math.max(left, 2 + right, 6);
    }
    return undefined;
}

// !addr in registers, mirroring getAsmAddressOfWord /
// getAsmAddressOfLiteral exactly: a plain variable of
// scalar/Long/addr type yields its slot address as an
// immediate (poke through it writes the variable); a
// pair or struct variable yields the address word stored
// in its slot (the data/record address); any other pair
// expression evaluates into R<reg>/R<reg+1> and the
// address half is the result, a struct expression into
// R<reg>. A scalar non-variable expression keeps the
// classic path: its classic address is a data-stack
// artefact with no register meaning. This is what lets
// peek [s !addr + i] -- the streq/strlt inner loop --
// stay in registers.
export type ZpAddrPlan =
    | { form: "slot" | "load", address: number }
    | { form: "pair" | "struct" };
export function zpAddrPlan(ast: Token): ZpAddrPlan | undefined {
    if (ast.type !== "addr" || ast.childs.length !== 1) return undefined;
    const child = ast.childs[0];
    if (child.type === "word" && child.childs.length === 0) {
        const def = getWordDefinition(child.context, child.txt);
        if (def?.type === "value" && def.address >= 0) {
            const redirect = zpInlineRedirectFor(child);
            if (redirect?.kind === "literal") return undefined;
            const address = redirect?.kind === "var"
                ? redirect.def.address : def.address;
            if (address < 0) return undefined;
            if (zpIsPairType(def.internalType)
                || zpIsStructType(def.internalType)) {
                return { form: "load", address };
            }
            if (["number", "byte", "bool", "snumber", "sbyte",
                "long", "slong", "addr"].includes(def.internalType as string)) {
                return { form: "slot", address };
            }
            return undefined;
        }
    }
    if (zpIsPairType(child.out)) return { form: "pair" };
    if (zpIsStructType(child.out)) return { form: "struct" };
    return undefined;
}
export function zpAddrRegistersNeeded(ast: Token): number | undefined {
    const plan = zpAddrPlan(ast);
    if (plan === undefined) return undefined;
    if (plan.form === "slot" || plan.form === "load") return 1;
    if (plan.form === "pair") {
        const needed = zpPairExprRegistersNeeded(ast.childs[0]);
        return needed === undefined ? undefined : Math.max(2, needed);
    }
    return zpStructExprRegistersNeeded(ast.childs[0]);
}

export function zpExprRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        // A bracketed sub-expression, [tab at j]: transparent.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "word") {
        const call = zpFunctionCall(ast);
        if (call !== undefined && !call.resultIsPair && !call.resultIsStruct
            && !call.resultIsVoid && !call.resultIsQuad) {
            return zpCallRegistersNeeded(ast, call);
        }
    }
    if (ast.type === "addr" && ast.out === "number") {
        return zpAddrRegistersNeeded(ast);
    }
    const blockParts = zpBlockValueParts(ast);
    if (blockParts !== undefined) {
        return zpExprRegistersNeeded(blockParts.expr) === undefined
            ? undefined : ZP_REGISTER_COUNT;
    }
    if (isNewIntegerType(ast.out) && ast.out !== "snumber" && ast.out !== "sbyte" && ast.out !== "slong") {
        return undefined;
    }
    // A quad sub-expression inside a narrow/bool result
    // (comparison, cast down, either condition) proves
    // itself through the quad register need below; every
    // other form recurses into these same proofs, and a
    // quad-typed result already returned above.
    if (zpIsWide32Type(ast.out)) {
        return zpLongRegistersNeeded(ast);
    }
    if (ast.type === "literal" && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "bool" || ast.out === "snumber")) {
        return 1;
    }
    if (zpScalarVariable(ast) !== undefined) {
        return 1;
    }
    if (zpInlineRedirectFor(ast)?.kind === "literal") {
        return 1;
    }
    if (ast.type === "at" && ast.childs.length === 2
        && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "snumber")
        && zpArrayVariable(ast.childs[0]) !== undefined) {
        // Index evaluated into the result register itself.
        return zpExprRegistersNeeded(ast.childs[1]);
    }
    if (ast.type === "peek" && ast.childs.length === 1 && ast.out === "byte") {
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "cast_byte" || ast.type === "cast_sbyte"
        || ast.type === "cast_number" || ast.type === "cast_snumber"
        || ast.type === "cast_bool") && ast.childs.length === 1) {
        // Cast down from a quad: the quad evaluates into
        // R<reg>..R<reg+3> and only the low bytes (or any
        // nonzero byte, for Bool) survive, exactly the
        // classic truncation.
        if (zpIsWide64Type(ast.childs[0].out)) {
            return zp64RegistersNeeded(ast.childs[0]);
        }
        if (ast.type === "cast_bool") {
            // Any nonzero byte is true, at the operand's width.
            return zpIsWide32Type(ast.childs[0].out)
                ? zpLongRegistersNeeded(ast.childs[0])
                : zpExprRegistersNeeded(ast.childs[0]);
        }
        // Byte zero-extended, Number reinterpreted, Long
        // truncated to its low register: transparent.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "div" || ast.type === "mod") && ast.childs.length === 2
        && ((ast.out === "number" || ast.out === "byte")
            && zpPow2DivisorShift(ast.childs[1]) !== undefined
            || (ast.out === "snumber" || ast.out === "sbyte")
            && zpSignedPow2Divisor(ast.childs[1]) !== undefined)) {
        // The divisor is a compile-time constant: only the
        // dividend needs registers, the shift/mask is in place.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "plus" || ast.type === "minus") && ast.childs.length === 2 && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "snumber")) {
        // A literal operand is an immediate ADC/SBC in place:
        // only the other operand needs registers.
        if (zpConstantLiteral(ast.childs[1]) !== undefined) {
            return zpExprRegistersNeeded(ast.childs[0]);
        }
        if (zpConstantLiteral(ast.childs[0]) !== undefined) {
            return zpExprRegistersNeeded(ast.childs[1]);
        }
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right);
    }
    if (zpComparisonTruth(ast.type) !== undefined && ast.childs.length === 2 && ast.out === "bool") {
        if (zpIsWide64Type(ast.childs[0].out)
            || zpIsWide64Type(ast.childs[1].out)) {
            return zp64CompareRegistersNeeded(ast);
        }
        // A wider operand against SNumber promotes to
        // SLong/S2Long: no zp form, classic whole.
        if ((zpIsSignedType(ast.childs[0].out)
                || zpIsSignedType(ast.childs[1].out))
            && !zpIsSignedCompare(ast)) return undefined;
        if (zpIsWide32Type(ast.childs[0].out) || zpIsWide32Type(ast.childs[1].out)) {
            // 32-bit compare: left pair, right pair at +2,
            // unless the right side is a constant or a
            // zero-page slot read directly as four bytes.
            const left = zpLongOperandNeeded(ast.childs[0]);
            if (left === undefined) return undefined;
            if (zpLongConstant(ast.childs[1]) !== undefined
                || zpDirectLong(ast.childs[1]) !== undefined
                || zpLongDirectRefs(ast.childs[1]) !== undefined) {
                return Math.max(2, left);
            }
            const right = zpLongOperandNeeded(ast.childs[1]);
            if (right === undefined) return undefined;
            return Math.max(left, 2 + right);
        }
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right);
    }
    if (ast.type === "not" && ast.childs.length === 1
        && (ast.out === "bool" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "number" || ast.out === "snumber")) {
        // Postfix ! on bool, byte, number or snumber, in place: 1 - x
        // modulo the type width, as the classic path computes.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "and" || ast.type === "or") && ast.childs.length === 2 && ast.out === "bool") {
        // Short-circuit: the right side reuses the left
        // register once the left value has decided to run it.
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, right);
    }
    if (ast.type === "bnot" && ast.childs.length === 1
        && (ast.out === "byte" || ast.out === "sbyte" || ast.out === "number" || ast.out === "snumber")) {
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "band" || ast.type === "bor" || ast.type === "bxor")
        && ast.childs.length === 2 && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "snumber")) {
        // A literal operand is an immediate AND/ORA/EOR in
        // place and a zero-page scalar is a direct operand:
        // only the other side needs registers.
        if (zpConstantLiteral(ast.childs[1]) !== undefined
            || zpDirectScalar(ast.childs[1]) !== undefined) {
            return zpExprRegistersNeeded(ast.childs[0]);
        }
        if (zpConstantLiteral(ast.childs[0]) !== undefined) {
            return zpExprRegistersNeeded(ast.childs[1]);
        }
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right);
    }
    if ((ast.type === "shl" || ast.type === "shr") && ast.childs.length === 2
        && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "snumber")) {
        // Literal count shifts in place; a zero-page scalar
        // or Long count loads straight into Y after its high
        // bytes prove it below the width. Otherwise the count
        // evaluates into the next register (a Long count into
        // the next pair).
        if (zpLongConstant(ast.childs[1]) !== undefined
            || zpDirectScalar(ast.childs[1]) !== undefined
            || zpDirectLong(ast.childs[1]) !== undefined) {
            return zpExprRegistersNeeded(ast.childs[0]);
        }
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right);
    }
    const mult = zpMultConstant(ast);
    if (mult !== undefined) {
        // Only the non-constant operand needs registers, plus
        // one scratch register for the shifted copy unless the
        // chain is an in-place clear, identity or shift.
        const operand = zpExprRegistersNeeded(mult.operand);
        if (operand === undefined) return undefined;
        return mult.plan.inPlaceShift !== undefined ? operand : Math.max(operand, 2);
    }
    if (ast.type === "mult" && ast.childs.length === 2
        && (ast.out === "number" || ast.out === "sbyte" || ast.out === "snumber")) {
        // A CSE reuse site loads the stored product instead.
        if (S.zpMultCseReuses.has(ast)) return 1;
        // Generic multiplication: both operands, plus one
        // scratch register for the accumulator.
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right, 3);
    }
    if ((ast.type === "div" || ast.type === "mod") && ast.childs.length === 2
        && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "snumber")) {
        // Generic division: both operands, plus remainder and
        // trial-subtraction scratch registers. The power-of-two
        // divisor case above needs neither.
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        // Signed division keeps the packed operand signs in
        // one byte past the trial register.
        return Math.max(left, 1 + right, ast.out === "snumber" || ast.out === "sbyte" ? 5 : 4);
    }
    if (ast.type === "lenght" && ast.childs.length === 1 && ast.out === "number") {
        // Length of a pair expression: the pair lands in the
        // destination and the next register, length is the second.
        return zpPairExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "arrow" && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte" || ast.out === "bool" || ast.out === "snumber")) {
        // Scalar field of a struct expression: the record address
        // lands in the destination register and is dereferenced
        // in place through TOS.
        const field = zpStructField(ast);
        if (field === undefined) return undefined;
        return zpStructExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "either" && ast.childs.length === 3
        && (ast.out === "number" || ast.out === "byte" || ast.out === "sbyte"
            || ast.out === "bool" || ast.out === "snumber")) {
        // Value either with single-expression branches:
        // the condition branches at the destination
        // register and each branch evaluates into it, so
        // the need is the widest of the three. A branch
        // with statements keeps the classic path (its
        // statements would clobber live registers below
        // a nonzero destination).
        const thenParts = zpEitherBranchParts(ast.childs[1]);
        const elseParts = zpEitherBranchParts(ast.childs[2]);
        if (thenParts === undefined || elseParts === undefined) return undefined;
        const condition = zpBoolBranchRegistersNeeded(ast.childs[0]);
        const thenNeeded = zpExprRegistersNeeded(thenParts.expr);
        const elseNeeded = zpExprRegistersNeeded(elseParts.expr);
        if (condition === undefined || thenNeeded === undefined
            || elseNeeded === undefined) return undefined;
        // Statement branches compile through compileNode and may
        // clobber temporaries: admit only at R0 by reporting the
        // full register file as needed.
        if (thenParts.statements.length > 0 || elseParts.statements.length > 0)
            return ZP_REGISTER_COUNT;
        return Math.max(condition, thenNeeded, elseNeeded);
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && !call.resultIsPair && !call.resultIsStruct && !call.resultIsVoid) {
        return zpCallRegistersNeeded(ast, call);
    }
    const naked = zpNakedCall(ast);
    if (naked !== undefined && naked.out !== "void"
        && !zpIsPairType(naked.out) && !zpIsStructType(naked.out)
        && !zpIsWide32Type(naked.out)) {
        return zpNakedCallRegistersNeeded(ast, naked);
    }
    return undefined;
}

// Emit a zp call with result at R<reg> (scalar) or R<reg>/R<reg+1>
// (string/array pair, address then length). Plain variable and
// literal arguments copy directly into the parameter slot when
// the aliasing checks in the body prove no later argument can
// observe the early write; otherwise arguments, scalar or pair
// in any order, are staged before any parameter slot is
// written: evaluating a later argument may call the same function
// (add2 [add2 x x] [add2 x x], echo [echo s] style), which would
// overwrite a parameter slot written too early. Staging uses
// consecutive registers when the whole evaluation fits, else
// static slots private to this call site, each argument evaluated
// at the destination register and copied out. Live caller
// temporaries R0..R<reg-1> are spilled around the JSR; the result
// is copied out of R0/R1 before the spill restore, which writes
// R0..R<reg-1> and would overwrite it. A body that does not
// return in registers leaves the result on the data stack as in
// the classic convention (pair: address on top, length below,
// popped in that order).
// Single-use local element load: the last statement before a
// body's final expression assigns a scalar local from an at
// expression, and the local's only read in the whole program
// is the left operand of that final expression (a band/bor/
// bxor/plus/minus, whose lowering evaluates the left operand
// into the result register first). The assignment store and
// the reload are both dead: the element load compiles
// straight into the result register at the read, in the same
// evaluation order (the access still runs before the right
// operand). Anything else -- a second read, a read elsewhere,
// a statement between assignment and use -- keeps the plain
// store and reload.
export function zpSingleUseAtSubstitution(bodyChilds: Token[], finalExpr: Token | undefined):
    { assignment: Token, read: Token, expr: Token } | undefined {
    if (finalExpr === undefined) return undefined;
    if (finalExpr.childs.length !== 2
        || !["band", "bor", "bxor", "plus", "minus"].includes(finalExpr.type)) {
        return undefined;
    }
    const read = zpUnwrapExpr(finalExpr.childs[0]);
    if (read.type !== "word" || read.childs.length !== 0) return undefined;
    const def = zpValueDef(read);
    if (def === undefined
        || (def.internalType !== "number" && def.internalType !== "byte")) {
        return undefined;
    }
    const reads = S.zpScalarReads.get(def.token) ?? [];
    if (reads.length !== 1 || reads[0] !== read) return undefined;
    const statements = bodyChilds.filter(child =>
        !isParameter(child) && child !== finalExpr
        && child.type !== "inline" && child.type !== "noinline");
    const assignment = statements[statements.length - 1];
    if (assignment === undefined
        || (assignment.type !== "set_word" && assignment.type !== "lit_word")
        || assignment.childs.length !== 1
        || zpValueDef(assignment)?.token !== def.token) {
        return undefined;
    }
    const expr = zpUnwrapExpr(assignment.childs[0]);
    if (expr.type !== "at" || expr.childs.length !== 2
        || zpArrayVariable(expr.childs[0]) === undefined
        || zpArrayVariable(expr.childs[0])!.elementSize === 4) {
        return undefined;
    }
    const needed = zpExprRegistersNeeded(expr);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    return { assignment, read, expr };
}

// Emit an inlined function body at the call site: statements
// compiled normally (zp where supported, classic fallback per
// statement, exactly as in the duplicated zp body), final
// expression into R0/R1, early returns jumping to the end
// label with the value in R0/R1 (see the return intercept in
// compile()). Parameter redirects of this expansion are
// active while the body compiles, so a redirected parameter
// read addresses the argument variable or literal directly.
// Labels stay unique per expansion: zp labels come from
// zpLabelIndex, classic @ labels are numbered by compile()
// per node emission, string literals and spill slots append
// fresh entries. Nested inline expansions push their own
// frame; recursion never reaches here (unsafe signatures do
// not inline).
export function compileZpInlineBody(ast: Token, plan: ZpInlinePlan, needHigh = true): Assembly {
    const endLabel = `ZP_INLINE_END_${S.zpLabelIndex++}`;
    const paramTokens = plan.body.childs.filter(isParameter).reverse();
    const redirects = new Map<VarDefinitionValue, ZpInlineRedirect>();
    plan.redirects.forEach((redirect, i) => {
        if (redirect === undefined) return;
        const paramDef = plan.body.context!.varsDefinition[paramTokens[i].txt];
        if (paramDef?.type === "value") redirects.set(paramDef, redirect);
    });
    const asm: Assembly = [
        `; zp: inline ${ast.txt} body at call site, result in R0${zpIsPairType(plan.signature.out) || plan.signature.out === "long" ? "/R1" : ""}`,
    ];
    const substitution = zpSingleUseAtSubstitution(plan.body.childs, plan.finalExpr);
    S.zpInlineStack.push({ endLabel, out: plan.signature.out, redirects, needHigh });
    // Divmod pairs in the body divide once per expansion. The
    // analysis runs with this expansion's redirects active, so
    // operand addresses are the ones this copy reads; the plan
    // registration is saved and restored around the expansion
    // because the same tokens compile again at other sites.
    const divModPlans = zpDivModCseAnalyseBlock(plan.body.childs.filter((child) =>
        !isParameter(child) && child.type !== "inline" && child.type !== "noinline"));
    const savedDivMod = divModPlans.flatMap((divModPlan) => [
        { token: divModPlan.store, store: S.zpDivModCseStores.get(divModPlan.store),
            reuse: S.zpDivModCseReuses.get(divModPlan.store),
            emitted: S.zpDivModCseEmitted.has(divModPlan.store) },
        ...divModPlan.reuses.map((token) => ({
            token, store: S.zpDivModCseStores.get(token),
            reuse: S.zpDivModCseReuses.get(token),
            emitted: S.zpDivModCseEmitted.has(token),
        })),
    ]);
    if (divModPlans.length > 0) zpDivModCseRegister(divModPlans);
    const genericPlans = zpGenericCseAnalyseBlock(plan.body.childs.filter((child) =>
        !isParameter(child) && child.type !== "inline" && child.type !== "noinline"));
    if (genericPlans.length > 0) zpGenericCseRegister(genericPlans);
    try {
        for (const child of plan.body.childs) {
            if (isParameter(child) || child === plan.finalExpr
                || child.type === "inline" || child.type === "noinline") continue;
            if (child === substitution?.assignment) {
                asm.push(`; zp: single-use local ${child.txt} element load deferred to its only read, store skipped`);
                continue;
            }
            asm.push(...compileNode(S.vocabulary, child, "c64"));
        }
        if (plan.finalExpr !== undefined) {
            if (substitution !== undefined) {
                S.zpSingleUseSubstitutions.set(substitution.read, substitution.expr);
            }
            try {
                if (zpIsWide64Type(plan.signature.out)) {
                    asm.push(...compile64Expr(plan.finalExpr, 0));
                } else if (zpIsPairType(plan.signature.out)) {
                    asm.push(...compilePairExprToZpRegisters(plan.finalExpr, 0));
                } else if (zpIsStructType(plan.signature.out)) {
                    asm.push(...compileStructExprToZpRegister(plan.finalExpr, 0));
                } else {
                    asm.push(...compileExprToZpRegister(plan.finalExpr, 0, needHigh));
                }
            } finally {
                if (substitution !== undefined) {
                    S.zpSingleUseSubstitutions.delete(substitution.read);
                }
            }
        }
    } finally {
        if (divModPlans.length > 0) zpDivModCseUnregister(divModPlans);
        if (genericPlans.length > 0) zpGenericCseUnregister(genericPlans);
        for (const saved of savedDivMod) {
            if (saved.store !== undefined) S.zpDivModCseStores.set(saved.token, saved.store);
            if (saved.reuse !== undefined) S.zpDivModCseReuses.set(saved.token, saved.reuse);
            if (saved.emitted) S.zpDivModCseEmitted.add(saved.token);
            else S.zpDivModCseEmitted.delete(saved.token);
        }
        S.zpInlineStack.pop();
    }
    asm.push(`${endLabel}:`);
    return asm;
}

export function compileZpCall(ast: Token, call: ZpFunctionCall, reg: number, needHigh = true): Assembly {
    const widths = call.params.map(p => p.size === 8 ? 4 : p.size === 4 ? 2 : 1);
    const offsets: number[] = [];
    let totalWidth = 0;
    for (const w of widths) { offsets.push(totalWidth); totalWidth += w; }
    const needed = zpCallRegistersNeeded(ast, call)!;
    const stageInRegisters = ast.childs.length > 1
        && reg + needed <= ZP_REGISTER_COUNT
        && reg + totalWidth <= ZP_REGISTER_COUNT;
    const inlinePlan = S.zpInlineSites.get(ast);
    const recursiveFrame = S.zpRecursiveSelfCalls.get(ast);
    const recursiveTail = recursiveFrame !== undefined && ast.tailCall && reg === 0;
    const resultInRegister = inlinePlan !== undefined || call.resultInRegister;
    const asm: Assembly = [
        inlinePlan !== undefined
            ? `; zp: inline call ${ast.txt}, arguments into parameter slots or redirected, ${call.resultIsVoid ? "void result" : call.resultIsPair ? `pair result into R${reg}/R${reg + 1}` : `result into R${reg}`}`
            : `; zp: call ${ast.txt}, arguments into parameter slots, ${call.resultIsVoid ? "void result" : call.resultIsPair ? `pair result into R${reg}/R${reg + 1}` : `result into R${reg}`}`,
    ];
    let argsLabel = "";
    if (ast.childs.length > 1 && !stageInRegisters && recursiveFrame === undefined) {
        argsLabel = `ZP_ARGS_${S.zpLabelIndex++}`;
        S.zpSpillSlotDefinitions.push(`${argsLabel} DS ${2 * totalWidth}`);
    }
    // Direct argument copies: a plain variable, a literal, a
    // pair/struct variable or a string literal copies straight
    // into the parameter slot, with no staging register round
    // trip. This is only emitted when it cannot change what a
    // later argument reads, which is the aliasing hazard the
    // staging form exists for:
    //   - the direct source must be disjoint from every
    //     parameter slot of this call (an exact identity copy
    //     is a no-op), so writing it early clobbers no source
    //     a later direct copy still has to read -- the swap
    //     shape f(b, a) inside g, where a/b are g's parameters
    //     in slots disjoint from f's by the interference
    //     analysis, copies directly in order;
    //   - every non-direct argument must be a pure expression
    //     (no call, no side effect: f(f(x), 1) keeps the full
    //     staging form, because the inner call writes f's
    //     parameter slots), and it must not read a parameter
    //     slot an earlier argument of this same call already
    //     wrote.
    // Anything else keeps the staging form below unchanged:
    // all arguments evaluated first, then all parameter slots
    // written, in the original order.
    const overlaps = (a: number, aSize: number, b: number, bSize: number) =>
        a < b + bSize && b < a + aSize;
    // Read count of each parameter in the callee body, for
    // the single-use direct-cell forms below: a parameter
    // read at most once never needs a staging temporary, the
    // argument value can land straight in its cell.
    const paramUseCounts: number[] = (() => {
        const def = getWordDefinition(ast.context, ast.txt);
        if (def?.type !== "function") return call.params.map(() => 2);
        const signature = ast.functionSignature !== undefined
            && def.signatures.includes(ast.functionSignature)
            ? ast.functionSignature
            : findSuitableSignature(ast.childs, def.signatures);
        const body = signature?.token.childs[0];
        if (body?.type !== "ref_block" || body.context === undefined) {
            return call.params.map(() => 2);
        }
        const paramTokens = body.childs.filter(isParameter).reverse();
        return paramTokens.map(paramToken => {
            const paramDef = body.context!.varsDefinition[paramToken.txt];
            let count = 0;
            const visit = (token: Token, inQuote = false) => {
                if (token.type === "word" && token.childs.length === 0
                    && getWordDefinition(token.context, token.txt) === paramDef) {
                    count++;
                }
                for (const child of token.childs) visit(child);
            };
            for (const child of body.childs) {
                if (!isParameter(child)) visit(child);
            }
            return count;
        });
    })();
    const directArgAsm = (i: number): Assembly | undefined => {
        const param = call.params[i];
        let token = zpUnwrapExpr(ast.childs[i]);
        while ((token.type === "cast_byte" || token.type === "cast_number")
            && token.childs.length === 1) {
            token = zpUnwrapExpr(token.childs[0]);
        }
        const sourceDisjoint = (address: number, size: number) =>
            call.params.every((other, j) =>
                !overlaps(address, size, other.address, other.size)
                || (j === i && address === other.address && size === other.size));
        const copyBytes = (address: number, size: number): Assembly => {
            if (address === param.address && size === param.size) {
                return [`; zp: argument ${i} already in parameter ${param.name} slot at ${param.address}`];
            }
            const out: Assembly = [
                `; zp: argument ${i} copied directly into parameter ${param.name} at ${param.address}`,
            ];
            for (let k = 0; k < Math.min(size, param.size); k++) {
                out.push(`LDA ${address + k}`, `STA ${param.address + k}`);
            }
            if (param.size > size) {
                // Widening copy: every high byte is zeroed,
                // not just the first (a Byte into a Long
                // parameter zeroes three bytes).
                out.push("LDA #0");
                for (let k = size; k < param.size; k++) {
                    out.push(`STA ${param.address + k}`);
                }
            }
            return out;
        };
        if (param.kind === "quad") {
            const constant = zp64Constant(ast.childs[i]);
            if (constant !== undefined) {
                const asm: Assembly = [
                    `; zp: argument ${i} 2Long literal directly into parameter ${param.name} at ${param.address}`,
                ];
                let loaded: number | undefined;
                for (let k = 0; k < 8; k++) {
                    const byte = Number((constant >> BigInt(8 * k)) & 255n);
                    if (byte !== loaded) { asm.push(`LDA #${byte}`); loaded = byte; }
                    asm.push(`STA ${param.address + k}`);
                }
                return asm;
            }
            const variable = zp64Variable(token);
            if (variable !== undefined) {
                return sourceDisjoint(variable.address, 8)
                    ? copyBytes(variable.address, 8) : undefined;
            }
            return undefined;
        }
        if (param.kind === "long") {
            const constant = zpLongConstant(ast.childs[i]);
            if (constant !== undefined) {
                const asm: Assembly = [
                    `; zp: argument ${i} Long literal ${constant} directly into parameter ${param.name} at ${param.address}`,
                ];
                let loaded: number | undefined;
                zpLongBytes(constant).forEach((byte, k) => {
                    if (byte !== loaded) {
                        asm.push(`LDA #${byte}`);
                        loaded = byte;
                    }
                    asm.push(`STA ${param.address + k}`);
                });
                return asm;
            }
            const variable = zpLongVariable(token)
                ?? (token.type === "cast_long" && token.childs.length === 1
                    ? zpLongVariable(zpUnwrapExpr(token.childs[0]))
                    : undefined);
            if (variable !== undefined) {
                return sourceDisjoint(variable.address, 4)
                    ? copyBytes(variable.address, 4) : undefined;
            }
            return undefined;
        }
        if (param.kind === "pair") {
            const variable = zpPairVariable(token);
            if (variable !== undefined) {
                return sourceDisjoint(variable.address, 4)
                    ? copyBytes(variable.address, 4) : undefined;
            }
            if (token.type === "literal" && token.out === "string") {
                const labelIndex = S.stringTable.length;
                S.stringTable.push(token.txt);
                return [
                    `; zp: argument ${i} string literal directly into parameter ${param.name} at ${param.address}`,
                    `LDA #<str${labelIndex}`, `STA ${param.address}`,
                    `LDA #>str${labelIndex}`, `STA ${param.address + 1}`,
                    `LDA #<${token.txt.length}`, `STA ${param.address + 2}`,
                    `LDA #>${token.txt.length}`, `STA ${param.address + 3}`,
                ];
            }
            return undefined;
        }
        if (param.kind === "struct") {
            const variable = zpStructVariable(token);
            if (variable === undefined || !sourceDisjoint(variable.address, 2)) {
                return undefined;
            }
            return copyBytes(variable.address, 2);
        }
        if (token.type === "literal"
            && (token.out === "number" || token.out === "byte" || token.out === "bool"
                || token.out === "snumber")) {
            const value = token.out === "bool"
                ? (token.txt === "true" ? 1 : 0)
                : getNumberFromLiteral(token.txt) & 65535;
            return [
                `; zp: argument ${i} literal directly into parameter ${param.name} at ${param.address}`,
                `LDA #${value & 255}`, `STA ${param.address}`,
                ...(param.size === 2
                    ? [`LDA #${(value >> 8) & 255}`, `STA ${param.address + 1}`]
                    : []),
            ];
        }
        // Computed argument straight into the parameter slot:
        // a plus/minus of scalar variables and literals, the
        // chain shape h a [b + 1], computed byte by byte into
        // the slot instead of into a staging register copied
        // out afterwards. Operands must be disjoint from every
        // parameter slot of this call, except an operand that
        // is exactly this parameter's own slot, which the
        // byte-by-byte form updates in place correctly (the
        // high byte is read before it is written). Byte
        // semantics wrap modulo 256 with a zero high byte even
        // into a number parameter (cast from byte); number
        // semantics carry into the high byte.
        if ((token.type === "plus" || token.type === "minus")
            && token.childs.length === 2) {
            const raw = zpUnwrapExpr(ast.childs[i]);
            const byteSemantics = raw.out === "byte";
            if (param.size === 2 && !byteSemantics && token.out !== "number") {
                return undefined;
            }
            if (param.size === 1 && token.out !== "byte" && raw.type !== "cast_byte") {
                return undefined;
            }
            const operand = (child: Token): { lo: string, hi: string } | undefined => {
                const literal = zpConstantLiteral(child);
                if (literal !== undefined) {
                    return { lo: `#${literal & 255}`, hi: `#${(literal >> 8) & 255}` };
                }
                const unwrapped = zpUnwrapExpr(child);
                if (zpIsXIndex(unwrapped)) return undefined;
                const scalar = zpScalarVariable(unwrapped);
                if (scalar === undefined) return undefined;
                const disjoint = call.params.every((other, j) =>
                    !overlaps(scalar.address, scalar.size, other.address, other.size)
                    || (j === i && scalar.address === other.address
                        && scalar.size === other.size));
                if (!disjoint) return undefined;
                return {
                    lo: `${scalar.address}`,
                    hi: scalar.size === 2 ? `${scalar.address + 1}` : "#0",
                };
            };
            const left = operand(token.childs[0]);
            const right = operand(token.childs[1]);
            if (left !== undefined && right !== undefined) {
            const op = token.type === "plus" ? "ADC" : "SBC";
            return [
                `; zp: argument ${i} computed directly into parameter ${param.name} at ${param.address}`,
                token.type === "plus" ? "CLC" : "SEC",
                `LDA ${left.lo}`,
                `${op} ${right.lo}`,
                `STA ${param.address}`,
                ...(param.size === 2
                    ? byteSemantics
                        ? ["LDA #0", `STA ${param.address + 1}`]
                        : [`LDA ${left.hi}`, `${op} ${right.hi}`, `STA ${param.address + 1}`]
                    : []),
            ];
            }
        }
        // Single-use parameter, argument forms the earlier
        // direct copies do not cover, written straight into
        // the parameter cell with no staging temporary: an
        // add chain of three or more scalar/literal leaves
        // summed byte by byte into the cell, an array element
        // loaded straight into the cell, and a peek through a
        // plain address slot. The argument is pure and reads
        // no parameter slot an earlier argument already wrote
        // (its own cell is written only after every read), so
        // evaluation order and aliasing match the staging
        // form. A parameter read more than once, assigned, or
        // reached through an impure argument keeps staging.
        if (param.kind === "scalar" && (paramUseCounts[i] ?? 2) <= 1
            && zpIsPureExpr(ast.childs[i])) {
            const readsEarlierParam = (token: Token): boolean => {
                let bad = false;
                const visit = (t: Token) => {
                    if (t.type === "word" && t.childs.length === 0) {
                        const scalar = zpWideScalarVariable(t);
                        if (scalar !== undefined && call.params.some((other, j) =>
                            j < i && overlaps(scalar.address, scalar.size,
                                other.address, other.size))) {
                            bad = true;
                        }
                    }
                    for (const child of t.childs) visit(child);
                };
                visit(token);
                return bad;
            };
            if (!readsEarlierParam(token)) {
                if (token.type === "plus" && token.childs.length === 2) {
                    const leaves: Token[] = [];
                    const flatten = (t: Token) => {
                        const unwrapped = zpUnwrapExpr(t);
                        if (unwrapped.type === "plus"
                            && unwrapped.childs.length === 2
                            && unwrapped.out === token.out) {
                            flatten(unwrapped.childs[0]);
                            flatten(unwrapped.childs[1]);
                        } else {
                            leaves.push(unwrapped);
                        }
                    };
                    flatten(token);
                    const raw = zpUnwrapExpr(ast.childs[i]);
                    const byteSemantics = raw.out === "byte";
                    if (leaves.length >= 3
                        && (param.size === 1
                            ? token.out === "byte" || raw.type === "cast_byte"
                            : token.out === "number" || token.out === "snumber"
                                || byteSemantics)) {
                        const operands = leaves.map(leaf => {
                            const literal = zpConstantLiteral(leaf);
                            if (literal !== undefined) {
                                return {
                                    lo: `#${literal & 255}`,
                                    hi: `#${(literal >> 8) & 255}`,
                                };
                            }
                            if (zpIsXIndex(leaf)) return undefined;
                            const scalar = zpScalarVariable(leaf);
                            if (scalar === undefined
                                || !sourceDisjoint(scalar.address, scalar.size)) {
                                return undefined;
                            }
                            return {
                                lo: `${scalar.address}`,
                                hi: scalar.size === 2
                                    ? `${scalar.address + 1}` : "#0",
                            };
                        });
                        if (operands.every(o => o !== undefined)) {
                            const ops = operands as Array<{ lo: string, hi: string }>;
                            const out: Assembly = [
                                `; zp: argument ${i} add chain directly into single-use parameter ${param.name} at ${param.address}`,
                                "CLC",
                                `LDA ${ops[0].lo}`,
                            ];
                            for (let k = 1; k < ops.length; k++) {
                                out.push(`ADC ${ops[k].lo}`);
                            }
                            out.push(`STA ${param.address}`);
                            if (param.size === 2) {
                                if (byteSemantics) {
                                    out.push("LDA #0", `STA ${param.address + 1}`);
                                } else {
                                    out.push(`LDA ${ops[0].hi}`);
                                    for (let k = 1; k < ops.length; k++) {
                                        out.push(`ADC ${ops[k].hi}`);
                                    }
                                    out.push(`STA ${param.address + 1}`);
                                }
                            }
                            return out;
                        }
                    }
                }
                if (token.type === "at" && token.childs.length === 2
                    && zpArrayVariable(token.childs[0]) !== undefined) {
                    const stageReg = stageInRegisters ? reg + offsets[i] : reg;
                    const indexNeeded = zpExprRegistersNeeded(token.childs[1]);
                    if (indexNeeded !== undefined
                        && stageReg + indexNeeded <= ZP_REGISTER_COUNT) {
                        return [
                            `; zp: argument ${i} element directly into single-use parameter ${param.name} at ${param.address}`,
                            ...compileAtZp(token, stageReg,
                                `${param.address}`, `${param.address + 1}`,
                                param.size === 2),
                        ];
                    }
                }
                if (token.type === "peek" && token.childs.length === 1) {
                    const literalAddress = zpConstantLiteral(token.childs[0]);
                    if (literalAddress !== undefined) {
                        return [
                            `; zp: argument ${i} peek directly into single-use parameter ${param.name} at ${param.address}`,
                            `LDA ${literalAddress & 65535}`,
                            `STA ${param.address}`,
                            ...(param.size === 2
                                ? ["LDA #0", `STA ${param.address + 1}`] : []),
                        ];
                    }
                    const address = zpDirectScalar(token.childs[0]);
                    if (address !== undefined && address.size === 2) {
                        return [
                            `; zp: argument ${i} peek directly into single-use parameter ${param.name} at ${param.address}`,
                            "LDY #0",
                            `LDA (${address.address}),Y`,
                            `STA ${param.address}`,
                            ...(param.size === 2
                                ? ["LDA #0", `STA ${param.address + 1}`] : []),
                        ];
                    }
                }
            }
        }
        if (zpIsXIndex(token)) return undefined;
        const variable = zpScalarVariable(token);
        if (variable === undefined || !sourceDisjoint(variable.address, variable.size)) {
            return undefined;
        }
        return copyBytes(variable.address, variable.size);
    };
    // A string-literal direct copy registers its string; if
    // the staging form wins below, that registration is rolled
    // back so the string is not emitted twice.
    const stringTableBefore = S.stringTable.length;
    const directArgs = ast.childs.map((_, i) =>
        inlinePlan?.redirects[i] !== undefined
            ? [`; zp: argument ${i} redirected, parameter ${call.params[i].name} reads it directly, no slot write`]
            : directArgAsm(i));
    // Variable slot ranges a pure argument expression reads.
    const readRanges = (token: Token, out: Array<{ address: number, size: number }>) => {
        if (token.type === "word" && token.childs.length === 0) {
            const scalar = zpWideScalarVariable(token);
            if (scalar !== undefined) out.push(scalar);
            else {
                const pair = zpPairVariable(token);
                const struct = zpStructVariable(token);
                if (pair !== undefined) out.push({ address: pair.address, size: 4 });
                else if (struct !== undefined) out.push({ address: struct.address, size: 2 });
            }
        }
        for (const child of token.childs) readRanges(child, out);
    };
    const directSafe = recursiveFrame === undefined && argsLabel === "" && ast.childs.every((child, j) => {
        if (directArgs[j] !== undefined) return true;
        if (!zpIsPureExpr(child)) return false;
        const reads: Array<{ address: number, size: number }> = [];
        readRanges(child, reads);
        return reads.every(read => call.params.every((param, i) =>
            i >= j || !overlaps(read.address, read.size, param.address, param.size)));
    });
    // Forwarding a single impure argument past literal
    // arguments: f(1, g(x)) and f(g(x), 1) evaluate the impure
    // argument first into the destination register, copy its
    // result straight into its parameter slot, and only then
    // write the literal arguments. Literals read nothing, so
    // deferring their slot writes past the impure evaluation
    // is unobservable even when that evaluation calls this
    // same function and overwrites the parameter slots: the
    // deferred writes restore the outer values, exactly as
    // the staging form's write-after-evaluate does. This
    // removes the staged literal register and the spill of
    // the staged arguments around the inner call. Variable
    // arguments are not deferred: the impure evaluation may
    // change what they read.
    const impureIndices = ast.childs
        .map((child, j) => directArgs[j] === undefined && !zpIsPureExpr(child) ? j : -1)
        .filter(j => j >= 0);
    const forwardIndex = recursiveFrame === undefined && argsLabel === "" && ast.childs.length > 1
        && impureIndices.length === 1
        && call.params[impureIndices[0]].kind === "scalar"
        && ast.childs.every((child, j) => j === impureIndices[0]
            || (directArgs[j] !== undefined
                && zpUnwrapExpr(child).type === "literal"))
        && reg + (zpExprRegistersNeeded(ast.childs[impureIndices[0]]) ?? Infinity)
            <= ZP_REGISTER_COUNT
        ? impureIndices[0] : -1;
    if (forwardIndex >= 0) {
        const param = call.params[forwardIndex];
        asm.push(
            `; zp: argument ${forwardIndex} forwarded past literal arguments, result copied into parameter ${param.name} at ${param.address}`,
            ...compileExprToZpRegister(ast.childs[forwardIndex], reg, param.size === 2),
            `LDA R${reg}`,
            `STA ${param.address}`,
            ...(param.size === 2 ? [`LDA R${reg}+1`, `STA ${param.address + 1}`] : []),
        );
        for (let i = 0; i < ast.childs.length; i++) {
            if (i !== forwardIndex) asm.push(...directArgs[i]!);
        }
    } else if (directSafe && directArgs.some(a => a !== undefined)) {
        // Interleaved in argument order: direct copies at their
        // position, pure expressions evaluated into their
        // staging register and copied out at theirs. Evaluation
        // order is the original one; no parameter slot is
        // written before an argument that reads it, by the
        // checks above.
        for (let i = 0; i < ast.childs.length; i++) {
            if (directArgs[i] !== undefined) {
                asm.push(...directArgs[i]!);
                continue;
            }
            const param = call.params[i];
            const stageReg = stageInRegisters ? reg + offsets[i] : reg;
            asm.push(...(param.kind === "quad"
                ? compile64Expr(ast.childs[i], stageReg)
                : param.kind === "pair"
                ? compilePairExprToZpRegisters(ast.childs[i], stageReg)
                : param.kind === "struct"
                    ? compileStructExprToZpRegister(ast.childs[i], stageReg)
                    : param.kind === "long"
                        ? compileLongExpr(ast.childs[i], stageReg)
                        : compileExprToZpRegister(ast.childs[i], stageReg, param.size === 2)));
            asm.push(`; zp: argument ${i} into parameter ${param.name} at ${param.address}`);
            for (let k = 0; k < widths[i]; k++) {
                asm.push(`LDA R${stageReg + k}`, `STA ${param.address + 2 * k}`);
                if (param.size >= 2) {
                    asm.push(`LDA R${stageReg + k}+1`, `STA ${param.address + 2 * k + 1}`);
                }
            }
        }
    } else {
        S.stringTable.length = stringTableBefore;
        for (let i = 0; i < ast.childs.length; i++) {
            if (inlinePlan?.redirects[i] !== undefined) continue;
            const stageReg = stageInRegisters ? reg + offsets[i] : reg;
            asm.push(...(call.params[i].kind === "quad"
                ? compile64Expr(ast.childs[i], stageReg)
                : call.params[i].kind === "pair"
                ? compilePairExprToZpRegisters(ast.childs[i], stageReg)
                : call.params[i].kind === "struct"
                    ? compileStructExprToZpRegister(ast.childs[i], stageReg)
                    : call.params[i].kind === "long"
                        ? compileLongExpr(ast.childs[i], stageReg)
                        : compileExprToZpRegister(ast.childs[i], stageReg, call.params[i].size === 2)));
            if (recursiveFrame !== undefined && !stageInRegisters && ast.childs.length > 1) {
                asm.push(`; zp: recursive argument ${i} staged on hardware stack`);
                for (let k = 0; k < widths[i]; k++) {
                    asm.push(`LDA R${reg + k}+1`, "PHA", `LDA R${reg + k}`, "PHA");
                }
            } else if (argsLabel !== "") {
                asm.push(`; zp: stage argument ${i} in ${argsLabel}`);
                for (let k = 0; k < widths[i]; k++) {
                    asm.push(
                        `LDA R${reg + k}`,
                        `STA ${argsLabel} + ${2 * (offsets[i] + k)}`,
                        `LDA R${reg + k}+1`,
                        `STA ${argsLabel} + ${2 * (offsets[i] + k) + 1}`,
                    );
                }
            }
        }
        if (recursiveFrame !== undefined && !recursiveTail) {
            asm.push(`; zp: recursive frame save ${recursiveFrame.length} live own slot bytes`);
            for (const address of recursiveFrame) asm.push(`LDA ${address}`, "PHA");
        }
        if (recursiveFrame !== undefined && !stageInRegisters && ast.childs.length > 1) {
            for (let i = ast.childs.length - 1; i >= 0; i--) {
                const param = call.params[i];
                asm.push(`; zp: recursive argument ${i} from hardware stack into parameter ${param.name}`);
                // Staging pushed registers ascending (high
                // byte then low), so the stack top is the
                // last register's low byte: pop descending.
                // Ascending pop reversed a Long/2Long
                // argument's registers.
                for (let k = widths[i] - 1; k >= 0; k--) {
                    asm.push("PLA", `STA ${param.address + 2 * k}`);
                    if (param.size >= 2)
                        asm.push("PLA", `STA ${param.address + 2 * k + 1}`);
                    else asm.push("PLA");
                }
            }
        } else for (let i = 0; i < ast.childs.length; i++) {
            if (inlinePlan?.redirects[i] !== undefined) continue;
            const param = call.params[i];
            asm.push(`; zp: argument ${i} into parameter ${param.name} at ${param.address}`);
            for (let k = 0; k < widths[i]; k++) {
                const sourceReg = stageInRegisters ? reg + offsets[i] + k : reg + k;
                const load = argsLabel !== ""
                    ? [`LDA ${argsLabel} + ${2 * (offsets[i] + k)}`, `LDA ${argsLabel} + ${2 * (offsets[i] + k) + 1}`]
                    : [`LDA R${sourceReg}`, `LDA R${sourceReg}+1`];
                asm.push(
                    load[0],
                    `STA ${param.address + 2 * k}`,
                );
                if (param.size >= 2) {
                    asm.push(load[1], `STA ${param.address + 2 * k + 1}`);
                }
            }
        }
    }
    let spillLabel = "";
    if (reg > 0 && recursiveFrame !== undefined) {
        asm.push(`; zp: recursive spill live temporaries R0..R${reg - 1} on hardware stack`);
        for (let r = 0; r < reg; r++) asm.push(`LDA R${r}+1`, "PHA", `LDA R${r}`, "PHA");
    } else if (reg > 0) {
        spillLabel = `ZP_SPILL_${S.zpLabelIndex++}`;
        S.zpSpillSlotDefinitions.push(`${spillLabel} DS ${2 * reg}`);
        asm.push(`; zp: spill live temporaries R0..R${reg - 1} to ${spillLabel}`);
        for (let r = 0; r < reg; r++) {
            asm.push(
                `LDA R${r}`,
                `STA ${spillLabel} + ${2 * r}`,
                `LDA R${r}+1`,
                `STA ${spillLabel} + ${2 * r + 1}`,
            );
        }
    }
    if (inlinePlan !== undefined) {
        asm.push(...compileZpInlineBody(ast, inlinePlan, needHigh));
    } else if (recursiveTail) {
        asm.push(`; zp: tail recursive jump, constant stack`, `JMP ${call.entryLabel}`);
        return asm;
    } else {
        asm.push(`JSR ${call.entryLabel}`);
    }
    if (call.resultIsVoid) {
        // Nothing to collect: the callee left no result on the
        // data stack and none in registers.
    } else if (resultInRegister) {
        if (call.resultIsQuad) {
            if (reg !== 0) {
                // Descending: destination R<reg>..R<reg+3>
                // overlaps the R0..R3 source when reg <= 3.
                asm.push("; zp: 2Long result in R0..R3, copy to destination registers");
                for (let k = 3; k >= 0; k--) {
                    asm.push(`LDA R${k}`, `STA R${reg + k}`,
                        `LDA R${k}+1`, `STA R${reg + k}+1`);
                }
            }
        } else if (call.resultIsPair || call.resultIsLong) {
            if (reg !== 0) {
                // Copy length first when the destination overlaps
                // R1 (reg === 1), so it is not overwritten by the
                // address copy.
                asm.push(
                    `; zp: ${call.resultIsLong ? "Long" : "pair"} result in R0/R1, copy to destination registers`,
                    "LDA R1",
                    `STA R${reg + 1}`,
                    "LDA R1+1",
                    `STA R${reg + 1}+1`,
                    "LDA R0",
                    `STA R${reg}`,
                    "LDA R0+1",
                    `STA R${reg}+1`,
                );
            }
        } else if (reg !== 0) {
            asm.push(
                "; zp: result in R0, copy to destination register",
                "LDA R0",
                `STA R${reg}`,
                ...(needHigh ? ["LDA R0+1", `STA R${reg}+1`] : []),
            );
        }
    } else if (call.resultIsQuad) {
        // Shared classic body: four cells, lowest on top
        // (the order zp64PushAsm/zp64PopAsm use).
        asm.push("; zp: 2Long result on data stack, pop four cells into R0..R3 offset");
        for (let k = 0; k < 4; k++) {
            asm.push("JSR POP16", "LDA TOS", `STA R${reg + k}`,
                "LDA TOS+1", `STA R${reg + k}+1`);
        }
    } else if (call.resultIsLong) {
        // Classic Long stack convention: low cell on top,
        // high cell below it, popped in that order into
        // the destination pair.
        asm.push(
            "; zp: Long result on data stack, pop low cell then high cell",
            "JSR POP16",
            "LDA TOS",
            `STA R${reg}`,
            "LDA TOS+1",
            `STA R${reg}+1`,
            "JSR POP16",
            "LDA TOS",
            `STA R${reg + 1}`,
            "LDA TOS+1",
            `STA R${reg + 1}+1`,
        );
    } else if (call.resultIsPair) {
        asm.push(
            "; zp: pair result on data stack, pop address then length",
            "JSR POP16",
            "LDA TOS",
            `STA R${reg}`,
            "LDA TOS+1",
            `STA R${reg}+1`,
            "JSR POP16",
            "LDA TOS",
            `STA R${reg + 1}`,
            "LDA TOS+1",
            `STA R${reg + 1}+1`,
        );
    } else {
        asm.push("JSR POP16");
    }
    if (reg > 0 && recursiveFrame !== undefined) {
        asm.push(`; zp: recursive restore live temporaries R0..R${reg - 1} from hardware stack`);
        for (let r = reg - 1; r >= 0; r--) asm.push("PLA", `STA R${r}`, "PLA", `STA R${r}+1`);
    }
    if (recursiveFrame !== undefined && !recursiveTail) {
        asm.push(`; zp: recursive frame restore ${recursiveFrame.length} live own slot bytes`);
        for (const address of [...recursiveFrame].reverse()) asm.push("PLA", `STA ${address}`);
    }
    if (reg > 0 && recursiveFrame === undefined) {
        asm.push(`; zp: restore live temporaries R0..R${reg - 1} from ${spillLabel}`);
        for (let r = 0; r < reg; r++) {
            asm.push(
                `LDA ${spillLabel} + ${2 * r}`,
                `STA R${r}`,
                `LDA ${spillLabel} + ${2 * r + 1}`,
                `STA R${r}+1`,
            );
        }
    }
    if (!resultInRegister && !call.resultIsPair && !call.resultIsLong
        && !call.resultIsQuad && !call.resultIsVoid && needHigh) {
        asm.push(
            "LDA TOS",
            `STA R${reg}`,
            ...(ast.out === "byte" || ast.out === "bool"
                ? ["LDA #0"]
                : ["LDA TOS+1"]),
            `STA R${reg}+1`,
        );
    } else if (!resultInRegister && !call.resultIsPair && !call.resultIsLong
        && !call.resultIsQuad && !call.resultIsVoid) {
        asm.push("LDA TOS", `STA R${reg}`);
    }
    return asm;
}

// Evaluate a struct expression into R<reg>: the record address
// from a struct variable slot, a call returning a struct, or a
// struct-typed field dereferenced through TOS.
export function compileStructExprToZpRegister(ast: Token, reg: number): Assembly {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compileStructExprToZpRegister(ast.childs[0], reg);
    }
    const structBlock = zpBlockValueParts(ast);
    if (structBlock !== undefined) {
        return [
            `; zp: block value statements, struct result into R${reg}`,
            ...zpBlockStatementsAsm(structBlock.statements),
            ...compileStructExprToZpRegister(structBlock.expr, reg),
        ];
    }
    if (ast.type === "either" && ast.childs.length === 3) {
        const id = S.zpLabelIndex++;
        const thenLabel = `zp_seither_then_${id}`;
        const elseLabel = `zp_seither_else_${id}`;
        const doneLabel = `zp_seither_done_${id}`;
        const branchAsm = (token: Token): Assembly => {
            const parts = zpEitherBranchParts(token)!;
            return [
                ...zpBlockStatementsAsm(parts.statements),
                ...compileStructExprToZpRegister(parts.expr, reg),
            ];
        };
        return [
            `; zp: value either into R${reg}`,
            ...compileZpBoolBranch(ast.childs[0], thenLabel, elseLabel,
                "body", reg),
            `${thenLabel}:`,
            ...branchAsm(ast.childs[1]),
            `JMP ${doneLabel}`,
            `${elseLabel}:`,
            ...branchAsm(ast.childs[2]),
            `${doneLabel}:`,
        ];
    }
    const variable = zpStructVariable(ast);
    if (variable !== undefined) {
        return [
            `; zp: load struct ${ast.txt} address at ${variable.address} into R${reg}`,
            `LDA ${variable.address}`,
            `STA R${reg}`,
            `LDA ${variable.address + 1}`,
            `STA R${reg}+1`,
        ];
    }
    if (ast.type === "arrow") {
        const field = zpStructField(ast)!;
        return [
            ...compileStructExprToZpRegister(ast.childs[0], reg),
            `; zp: struct field ${ast.childs[1].txt} at offset ${field.offset} through TOS into R${reg}`,
            ...zpFieldPointerAsm(`R${reg}`, `R${reg}+1`, field.offset, 2),
            "LDA (TOS),Y",
            `STA R${reg}`,
            "INY",
            "LDA (TOS),Y",
            `STA R${reg}+1`,
        ];
    }
    if (ast.type === "at" && ast.childs.length === 2) {
        const array = zpStructArrayVariable(ast.childs[0])!;
        return [
            `; zp: ${ast.childs[0].txt} struct element address into R${reg}`,
            ...compileExprToZpRegister(ast.childs[1], reg),
            ...zpScaleIndexAsm(reg, 2),
            ...zpElementPointerAsm(reg, array.address),
            "LDY #0",
            "LDA (TOS),Y",
            `STA R${reg}`,
            "INY",
            "LDA (TOS),Y",
            `STA R${reg}+1`,
        ];
    }
    const record = zpRecordDefinition(ast);
    if (record !== undefined) {
        return compileRecordZpRegister(ast, record, reg);
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsStruct) {
        return compileZpCall(ast, call, reg);
    }
    const naked = zpNakedCall(ast);
    if (naked !== undefined && zpIsStructType(naked.out)) {
        return compileZpNakedCall(ast, naked, reg);
    }
    // Unreachable when zpStructExprRegistersNeeded accepted the
    // expression; keep a loud marker instead of silent bad code.
    return [`; zp: unsupported struct expression ${ast.txt}`];
}

// Record construction in registers, mirroring the classic
// record layout exactly: parent-context byte on CTX_SP16,
// HEAPADD = HEAPTOP as the field cursor, HEAPTOP advanced by
// the whole struct size before any field evaluates (nested
// allocations cannot overlap the record), fields in declaration
// order, missing fields zero-filled, cursor advancing so
// fields past offset 255 work. The record base waits on the
// hardware stack while each field evaluates at R<reg> itself;
// HEAPADD is saved/restored around every field evaluation
// because a nested construction or call overwrites it. Field
// bytes store straight from the registers: one byte scalar,
// two number/struct address, four pair (address then length)
// or Long little-endian -- the classic heap layout.
export function compileRecordZpRegister(
    ast: Token,
    record: { structDef: VarDefinitionStruct, record: Token },
    reg: number,
): Assembly {
    const token = zpUnwrapExpr(ast);
    const context = record.record.context!;
    const structSize = sizeOfValueType(context, token.out!, "c64", true);
    const asm: Assembly = [`; zp: new ${(token.out as UserType)[1]} record into R${reg}`];
    if (context.parent !== undefined) {
        const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, "c64");
        asm.push("; this is a record, one byte for the parent context");
        if (sizeOfParentContext > 0) {
            asm.push(
                "LDA CTX_SP16", "TAY", "CLC",
                `ADC #${sizeOfParentContext}`,
                `STA ${CTX_PAGE * 256},Y`,
                "DEY", "STY CTX_SP16",
            );
        } else {
            asm.push(
                "LDY CTX_SP16", "LDA #0",
                `STA ${CTX_PAGE * 256},Y`,
                "DEY", "STY CTX_SP16",
            );
        }
    }
    asm.push(
        "LDA HEAPTOP", "STA HEAPADD", `STA R${reg}`, "CLC",
        `ADC #<${structSize}`, "STA HEAPTOP",
        "LDA HEAPTOP + 1", "STA HEAPADD + 1", `STA R${reg}+1`,
        `ADC #>${structSize}`, "STA HEAPTOP + 1",
        `LDA R${reg}`, "PHA", `LDA R${reg}+1`, "PHA",
    );
    const advanceCursor = (size: number): Assembly => size === 1
        ? ["INC HEAPADD", `BNE zp_record_cursor_${S.zpLabelIndex}`,
            "INC HEAPADD+1", `zp_record_cursor_${S.zpLabelIndex++}:`]
        : [
            "LDA HEAPADD", "CLC", `ADC #${size}`, "STA HEAPADD",
            "LDA HEAPADD + 1", "ADC #0", "STA HEAPADD + 1",
        ];
    for (const component of record.structDef.elements) {
        const type = component.def.out;
        const size = zpIsStructType(type) ? 2
            : sizeOfValueType(context, type, "c64");
        const child = record.record.childs
            .find(candidate => candidate.txt === component.name);
        if (child === undefined) {
            asm.push("LDY #0", "LDA #0");
            for (let i = 0; i < size; i++) {
                if (i > 0) asm.push("INY");
                asm.push("STA (HEAPADD),Y");
            }
            asm.push(...advanceCursor(size));
            continue;
        }
        const expr = child.childs[0];
        asm.push(
            `; zp: record field ${component.name}`,
            "LDA HEAPADD", "PHA", "LDA HEAPADD + 1", "PHA",
        );
        if (zpIsPairType(type)) {
            asm.push(...compilePairExprToZpRegisters(expr, reg));
        } else if (zpIsStructType(type)) {
            asm.push(...compileStructExprToZpRegister(expr, reg));
        } else if (zpIsWide32Type(type)) {
            asm.push(...compileLongExpr(expr, reg));
        } else {
            asm.push(...compileExprToZpRegister(expr, reg));
        }
        asm.push("PLA", "STA HEAPADD + 1", "PLA", "STA HEAPADD", "LDY #0");
        const bytes = size === 1 ? [`R${reg}`]
            : size === 2 ? [`R${reg}`, `R${reg}+1`]
            : [`R${reg}`, `R${reg}+1`, `R${reg + 1}`, `R${reg + 1}+1`];
        bytes.forEach((byte, i) => {
            if (i > 0) asm.push("INY");
            asm.push(`LDA ${byte}`, "STA (HEAPADD),Y");
        });
        asm.push(...advanceCursor(size));
    }
    asm.push(
        "PLA", `STA R${reg}+1`, "PLA", `STA R${reg}`,
        "; this is a record, release one byte on the stack",
        "INC CTX_SP16",
    );
    return asm;
}

// Evaluate a string/array pair expression into R<reg> (address)
// and R<reg+1> (length): a pair variable loaded from its fixed
// slot, a string literal, or a call returning a pair.
export function compilePairExprToZpRegisters(ast: Token, reg: number): Assembly {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compilePairExprToZpRegisters(ast.childs[0], reg);
    }
    const pairBlock = zpBlockValueParts(ast);
    if (pairBlock !== undefined) {
        return [
            `; zp: block value statements, pair result into R${reg}/R${reg + 1}`,
            ...zpBlockStatementsAsm(pairBlock.statements),
            ...compilePairExprToZpRegisters(pairBlock.expr, reg),
        ];
    }
    if (ast.type === "either" && ast.childs.length === 3) {
        const id = S.zpLabelIndex++;
        const thenLabel = `zp_peither_then_${id}`;
        const elseLabel = `zp_peither_else_${id}`;
        const doneLabel = `zp_peither_done_${id}`;
        const branchAsm = (token: Token): Assembly => {
            const parts = zpEitherBranchParts(token)!;
            return [
                ...zpBlockStatementsAsm(parts.statements),
                ...compilePairExprToZpRegisters(parts.expr, reg),
            ];
        };
        return [
            `; zp: value either into R${reg}/R${reg + 1}`,
            ...compileZpBoolBranch(ast.childs[0], thenLabel, elseLabel,
                "body", reg),
            `${thenLabel}:`,
            ...branchAsm(ast.childs[1]),
            `JMP ${doneLabel}`,
            `${elseLabel}:`,
            ...branchAsm(ast.childs[2]),
            `${doneLabel}:`,
        ];
    }
    const variable = zpPairVariable(ast);
    if (variable !== undefined) {
        return [
            `; zp: load pair ${ast.txt} at ${variable.address} into R${reg}/R${reg + 1}`,
            `LDA ${variable.address}`,
            `STA R${reg}`,
            `LDA ${variable.address + 1}`,
            `STA R${reg}+1`,
            `LDA ${variable.address + 2}`,
            `STA R${reg + 1}`,
            `LDA ${variable.address + 3}`,
            `STA R${reg + 1}+1`,
        ];
    }
    if (ast.type === "literal" && ast.out === "string") {
        const labelIndex = S.stringTable.length;
        S.stringTable.push(ast.txt);
        return [
            `; zp: load string literal "${ast.txt}" pair into R${reg}/R${reg + 1}`,
            `LDA #<str${labelIndex}`,
            `STA R${reg}`,
            `LDA #>str${labelIndex}`,
            `STA R${reg}+1`,
            `LDA #<${ast.txt.length}`,
            `STA R${reg + 1}`,
            `LDA #>${ast.txt.length}`,
            `STA R${reg + 1}+1`,
        ];
    }
    if (ast.type === "arrow") {
        const field = zpStructField(ast)!;
        return [
            ...compileStructExprToZpRegister(ast.childs[0], reg),
            `; zp: pair field ${ast.childs[1].txt} at offset ${field.offset} into R${reg}/R${reg + 1}`,
            ...zpFieldPointerAsm(`R${reg}`, `R${reg}+1`, field.offset, 4),
            "LDA (TOS),Y", `STA R${reg}`,
            "INY", "LDA (TOS),Y", `STA R${reg}+1`,
            "INY", "LDA (TOS),Y", `STA R${reg + 1}`,
            "INY", "LDA (TOS),Y", `STA R${reg + 1}+1`,
        ];
    }
    if (ast.type === "rom_array") {
        const table = romArrayTableFor(ast);
        return [
            `; zp: load rom-array ${table.label} pair into R${reg}/R${reg + 1}`,
            `LDA #<${table.label}`,
            `STA R${reg}`,
            `LDA #>${table.label}`,
            `STA R${reg}+1`,
            `LDA #<${table.bytes.length}`,
            `STA R${reg + 1}`,
            `LDA #>${table.bytes.length}`,
            `STA R${reg + 1}+1`,
        ];
    }
    if (ast.type === "array" && ast.childs.length === 1
        && ast.childs[0].type === "array_block"
        && Array.isArray(ast.out) && ast.out[0] === "array") {
        return compileArrayLiteralZpRegisters(ast, reg);
    }
    if (ast.type === "array" && ast.childs.length === 2
        && Array.isArray(ast.out) && ast.out[0] === "array") {
        // Sized array allocation in registers: count into
        // R<reg+1> (the length), HEAPTOP into R<reg> (the
        // address), HEAPTOP advanced by count * element size
        // through TOS so the length register survives. The
        // allocation amount mirrors the classic path exactly,
        // including its struct element accounting.
        const elementType = getReturnTypeOfAWord(ast.childs[1]);
        const elementSize = sizeOfValueType(ast.context!, elementType, "c64");
        const shifts = Math.log2(elementSize);
        return [
            `; zp: array of ${humanReadableType(elementType)} allocation into R${reg}/R${reg + 1}`,
            ...compileExprToZpRegister(ast.childs[0], reg + 1),
            "LDA HEAPTOP", `STA R${reg}`,
            "LDA HEAPTOP+1", `STA R${reg}+1`,
            `LDA R${reg + 1}`, "STA TOS",
            `LDA R${reg + 1}+1`, "STA TOS+1",
            ...Array.from({ length: shifts }, () => ["ASL TOS", "ROL TOS+1"]).flat(),
            "CLC",
            `LDA R${reg}`, "ADC TOS", "STA HEAPTOP",
            `LDA R${reg}+1`, "ADC TOS+1", "STA HEAPTOP+1",
        ];
    }
    if (ast.type === "at" && ast.childs.length === 2) {
        const array = zpPairArrayVariable(ast.childs[0])!;
        return [
            `; zp: ${ast.childs[0].txt} pair element into R${reg}/R${reg + 1}`,
            ...compileExprToZpRegister(ast.childs[1], reg),
            ...zpScaleIndexAsm(reg, 4),
            ...zpElementPointerAsm(reg, array.address),
            "LDY #0",
            "LDA (TOS),Y", `STA R${reg}`,
            "INY", "LDA (TOS),Y", `STA R${reg}+1`,
            "INY", "LDA (TOS),Y", `STA R${reg + 1}`,
            "INY", "LDA (TOS),Y", `STA R${reg + 1}+1`,
        ];
    }
    if (ast.type === "cast_string" && ast.childs.length === 1) {
        const child = ast.childs[0];
        if (child.out === "string") {
            return compilePairExprToZpRegisters(child, reg);
        }
        // !str through the register entry of the conversion
        // routine; the pair it pushes pops straight into
        // R<reg>/R<reg+1>.
        const entry = child.out === "2long" ? "NUM2STR_U64"
            : child.out === "s2long" ? "NUM2STR_S64"
            : child.out === "long" ? "NUM2STR32_REG"
            : child.out === "slong" ? "NUM2STR_S32"
            : child.out === "bool" ? "BOOL2STR_REG"
            : child.out === "snumber" || child.out === "sbyte" ? "NUM2STR_S16" : "NUM2STR_REG";
        const setup = zpIsWide64Type(child.out)
            ? [...compile64Expr(child, reg), ...zp64PushAsm(reg)]
            : child.out === "snumber" || child.out === "sbyte"
            ? [...compileExprToZpRegister(child, reg),
                `LDA R${reg}`, "STA TOS",
                `LDA R${reg}+1`, "STA TOS+1",
                "JSR PUSH16"]
            : child.out === "slong"
            ? [...compileLongExpr(child, reg),
                `LDA R${reg + 1}`, "STA TOS", `LDA R${reg + 1}+1`, "STA TOS+1", "JSR PUSH16",
                `LDA R${reg}`, "STA TOS", `LDA R${reg}+1`, "STA TOS+1", "JSR PUSH16"]
            : child.out === "long"
            ? [...compileLongExpr(child, reg),
                `LDA R${reg}`, "STA LONGVAL32",
                `LDA R${reg}+1`, "STA LONGVAL32+1",
                `LDA R${reg + 1}`, "STA LONGVAL32+2",
                `LDA R${reg + 1}+1`, "STA LONGVAL32+3"]
            : [...compileExprToZpRegister(child, reg),
                `LDA R${reg}`, "STA STACKACCESS",
                `LDA R${reg}+1`, "STA STACKACCESS+1"];
        return [
            `; zp: !str conversion into R${reg}/R${reg + 1} via ${entry}`,
            ...setup,
            `JSR ${entry}`,
            "JSR POP16",
            "LDA STACKACCESS", `STA R${reg}`,
            "LDA STACKACCESS+1", `STA R${reg}+1`,
            "JSR POP16",
            "LDA STACKACCESS", `STA R${reg + 1}`,
            "LDA STACKACCESS+1", `STA R${reg + 1}+1`,
        ];
    }
    if (ast.type === "str_join" && ast.childs.length === 2) {
        // String join in registers: left pair in
        // R<reg>/R<reg+1>, right pair above it, both copied
        // to the heap top through COPYMEM2 (AUX source,
        // STACKACCESS destination, LEN count), HEAPTOP
        // advanced past the joined string, pair returned in
        // R<reg>/R<reg+1>. The destination waits on the
        // hardware stack across the copies.
        return [
            `; zp: string join into R${reg}/R${reg + 1}`,
            ...compilePairExprToZpRegisters(ast.childs[0], reg),
            ...compilePairExprToZpRegisters(ast.childs[1], reg + 2),
            "LDA HEAPTOP", "PHA",
            "LDA HEAPTOP+1", "PHA",
            `LDA R${reg}`, "STA AUX",
            `LDA R${reg}+1`, "STA AUX+1",
            "LDA HEAPTOP", "STA STACKACCESS",
            "LDA HEAPTOP+1", "STA STACKACCESS+1",
            `LDA R${reg + 1}`, "STA LEN",
            `LDA R${reg + 1}+1`, "STA LEN+1",
            "JSR COPYMEM2",
            `LDA R${reg + 2}`, "STA AUX",
            `LDA R${reg + 2}+1`, "STA AUX+1",
            // TOS is STACKACCESS itself ($80): the destination
            // must be pushed back before STACKACCESS is loaded
            // with destination+left-length, or the pushed low
            // byte is already the advanced one and the returned
            // pair points into the middle of the joined string.
            "PLA", "STA TOS+1", "PLA", "STA TOS",
            "LDA TOS", "PHA", "LDA TOS+1", "PHA",
            "CLC",
            "LDA TOS", `ADC R${reg + 1}`, "STA STACKACCESS",
            "LDA TOS+1", `ADC R${reg + 1}+1`, "STA STACKACCESS+1",
            `LDA R${reg + 3}`, "STA LEN",
            `LDA R${reg + 3}+1`, "STA LEN+1",
            "JSR COPYMEM2",
            "CLC",
            `LDA R${reg + 1}`, `ADC R${reg + 3}`, `STA R${reg + 1}`,
            `LDA R${reg + 1}+1`, `ADC R${reg + 3}+1`, `STA R${reg + 1}+1`,
            "PLA", `STA R${reg}+1`, "PLA", `STA R${reg}`,
            "CLC",
            `LDA R${reg}`, `ADC R${reg + 1}`, "STA HEAPTOP",
            `LDA R${reg}+1`, `ADC R${reg + 1}+1`, "STA HEAPTOP+1",
        ];
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsPair) {
        return compileZpCall(ast, call, reg);
    }
    const naked = zpNakedCall(ast);
    if (naked !== undefined && zpIsPairType(naked.out)) {
        return compileZpNakedCall(ast, naked, reg);
    }
    // Unreachable when zpPairExprRegistersNeeded accepted the
    // expression; keep a loud marker instead of silent bad code.
    return [`; zp: unsupported pair expression ${ast.txt}`];
}

// Array literal in registers, mirroring the classic heap
// layout: HEAPADD cursor over a block reserved by advancing
// HEAPTOP before any element evaluates, elements in source
// order at R<reg> itself (the base waits on the hardware
// stack), HEAPADD saved/restored around each element, pair
// returned as address in R<reg>, literal length in R<reg+1>.
export function compileArrayLiteralZpRegisters(ast: Token, reg: number): Assembly {
    const elementType = (ast.out as ArrayType)[1];
    const elements = ast.childs[0].childs;
    const elementSize = sizeOfValueType(ast.context!, elementType, "c64", true, 1);
    const arraySize = elements.length * elementSize;
    const asm: Assembly = [
        `; zp: array literal of ${elements.length} ${humanReadableType(elementType)} into R${reg}/R${reg + 1}`,
        "LDA HEAPTOP", "STA HEAPADD", `STA R${reg}`, "CLC",
        `ADC #<${arraySize}`, "STA HEAPTOP",
        "LDA HEAPTOP + 1", "STA HEAPADD + 1", `STA R${reg}+1`,
        `ADC #>${arraySize}`, "STA HEAPTOP + 1",
        `LDA R${reg}`, "PHA", `LDA R${reg}+1`, "PHA",
    ];
    for (const element of elements) {
        asm.push(
            "LDA HEAPADD", "PHA", "LDA HEAPADD + 1", "PHA",
        );
        if (zpIsPairType(elementType)) {
            asm.push(...compilePairExprToZpRegisters(element, reg));
        } else if (zpIsStructType(elementType)) {
            asm.push(...compileStructExprToZpRegister(element, reg));
        } else if (zpIsWide32Type(elementType)) {
            asm.push(...compileLongExpr(element, reg));
        } else {
            asm.push(...compileExprToZpRegister(element, reg));
        }
        asm.push("PLA", "STA HEAPADD + 1", "PLA", "STA HEAPADD", "LDY #0");
        const bytes = elementSize === 1 ? [`R${reg}`]
            : elementSize === 2 ? [`R${reg}`, `R${reg}+1`]
            : [`R${reg}`, `R${reg}+1`, `R${reg + 1}`, `R${reg + 1}+1`];
        bytes.forEach((byte, i) => {
            if (i > 0) asm.push("INY");
            asm.push(`LDA ${byte}`, "STA (HEAPADD),Y");
        });
        if (elementSize === 1) {
            const done = `zp_array_cursor_${S.zpLabelIndex++}`;
            asm.push("INC HEAPADD", `BNE ${done}`,
                "INC HEAPADD+1", `${done}:`);
        } else {
            asm.push(
                "LDA HEAPADD", "CLC", `ADC #${elementSize}`, "STA HEAPADD",
                "LDA HEAPADD + 1", "ADC #0", "STA HEAPADD + 1",
            );
        }
    }
    asm.push(
        "PLA", `STA R${reg}+1`, "PLA", `STA R${reg}`,
        `LDA #<${elements.length}`, `STA R${reg + 1}`,
        `LDA #>${elements.length}`, `STA R${reg + 1}+1`,
    );
    return asm;
}

// needHigh=false means the consumer only reads the low byte of
// the result (a byte variable store, a byte index, a poke value,
// a byte operand): the high byte of R<reg> may be left garbage,
// so byte loads and byte arithmetic skip the LDA #0 / STA R+1
// zero extension, and the demand propagates into sub-expressions
// whose low byte is all that matters. With needHigh=true the
// register always holds the full zero-extended value.
// at with a destination: the element lands straight in
// destLow/destHigh, which is an expression register for a
// general consumer or the assigned variable's own slot for
// x: tab at j, skipping the register round trip either way.
// destHigh is only written when needHigh, and zeroed for a
// byte element.
export function compileAtZp(ast: Token, reg: number, destLow: string, destHigh: string, needHigh = true): Assembly {
    const array = zpArrayVariable(ast.childs[0])!;
    const stridedAccess = S.zpStridedAccesses?.get(ast);
    if (stridedAccess !== undefined) {
        const stridedPointer = stridedAccess.pointer;
        return [
            `; zp: ${ast.childs[0].txt} strided element at (${stridedPointer}),Y, LDA (${stridedPointer}),Y`,
            ...(S.zpStridedYZero ? [] : ["LDY #0"]),
            `LDA (${stridedPointer}),Y`,
            `STA ${destLow}`,
            ...(needHigh
                ? stridedAccess.elementSize === 2
                    ? ["INY", `LDA (${stridedPointer}),Y`, `STA ${destHigh}`]
                    : ["LDA #0", `STA ${destHigh}`]
                : []),
        ];
    }
    const scanAccess = S.zpSeqCopyOffset === undefined ? S.zpScanAccesses?.get(ast) : undefined;
    if (scanAccess !== undefined) {
        return [
            `; zp: ${ast.childs[0].txt} scan element at (${scanAccess.pointer}),Y, LDA (${scanAccess.pointer}),Y`,
            "LDY #0",
            `LDA (${scanAccess.pointer}),Y`,
            `STA ${destLow}`,
            ...(needHigh
                ? scanAccess.elementSize === 2
                    ? ["INY", `LDA (${scanAccess.pointer}),Y`, `STA ${destHigh}`]
                    : ["LDA #0", `STA ${destHigh}`]
                : []),
        ];
    }
    const seqAccess = zpSeqArrayAccess(ast);
    if (seqAccess !== undefined) {
        const { seq, offset } = seqAccess;
        if (S.zpSeqPageY) {
            return [
                `; zp: ${seq.name} page sequential element at (${seq.pointer}),Y, LDA (${seq.pointer}),Y`,
                `LDA (${seq.pointer}),Y`,
                `STA ${destLow}`,
                ...(needHigh ? ["LDA #0", `STA ${destHigh}`] : []),
            ];
        }
        if (S.zpSeqAbsoluteY && seq.staticLabel !== undefined) {
            return [
                `; zp: ${seq.name} static sequential element at ${seq.staticLabel}+${offset},Y, LDA absolute,Y`,
                `LDA ${seq.staticLabel}+${offset},Y`,
                `STA ${destLow}`,
                ...(seq.elementSize === 2
                    ? (needHigh ? [`LDA ${seq.staticLabel}+${offset + 1},Y`, `STA ${destHigh}`] : [])
                    : (needHigh ? ["LDA #0", `STA ${destHigh}`] : [])),
            ];
        }
        return [
            `; zp: ${seq.name} sequential element at (${seq.pointer})+${offset}, LDA (${seq.pointer}),Y`,
            `LDY #${offset}`,
            `LDA (${seq.pointer}),Y`,
            `STA ${destLow}`,
            ...(seq.elementSize === 2
                ? (needHigh ? ["INY", `LDA (${seq.pointer}),Y`, `STA ${destHigh}`] : [])
                : (needHigh ? ["LDA #0", `STA ${destHigh}`] : [])),
        ];
    }
    // A static byte array has a compile-time base: literal,
    // direct byte, X and computed byte indices all address it
    // absolute instead of reloading the descriptor pair into
    // TOS per access (the ShiftRows literal-index shape).
    // Sequential/strided/derived plans above already claimed
    // their accesses; this is the plain form.
    const staticEntry = array.elementSize === 1
        && zpDerivedIndex(ast, array) === undefined
        ? S.zpStaticByDef.get(array.defToken) : undefined;
    if (staticEntry !== undefined && staticEntry.slotAddress === array.address) {
        const label = staticEntry.label;
        const literalIndex = zpConstantLiteral(ast.childs[1]);
        const directIndex = zpIsByteExpr(ast.childs[1])
            ? zpDirectScalar(ast.childs[1]) : undefined;
        const indexInX = zpIsXIndex(ast.childs[1]);
        const loadAbsolute = (addressing: string): Assembly => [
            `LDA ${addressing}`,
            `STA ${destLow}`,
            ...(needHigh ? ["LDA #0", `STA ${destHigh}`] : []),
        ];
        if (literalIndex !== undefined && literalIndex < staticEntry.length) {
            return [
                `; zp: ${ast.childs[0].txt} static element at literal index ${literalIndex}, LDA absolute`,
                ...loadAbsolute(`${label}+${literalIndex}`),
            ];
        }
        if (directIndex !== undefined) {
            return [
                `; zp: ${ast.childs[0].txt} static element at byte index zp ${directIndex.address}, LDA absolute,Y`,
                `LDY ${directIndex.address}`,
                ...loadAbsolute(`${label},Y`),
            ];
        }
        if (indexInX) {
            return [
                `; zp: ${ast.childs[0].txt} static element at X index, LDA absolute,X`,
                ...loadAbsolute(`${label},X`),
            ];
        }
        if (zpIsByteExpr(ast.childs[1]) || zpExprProvablyByteRange(ast.childs[1])) {
            const indexAccumulator = compileByteExprToAccumulator(ast.childs[1]);
            if (indexAccumulator !== undefined) {
                return [
                    `; zp: ${ast.childs[0].txt} static element at computed byte index, LDA absolute,Y`,
                    ...indexAccumulator,
                    "TAY",
                    ...loadAbsolute(`${label},Y`),
                ];
            }
        }
    }
    const derived = zpDerivedIndex(ast, array);
    if (derived !== undefined) {
        // Strength-reduced index: Y is the residual
        // expression, the invariant offset is already in
        // the derived pointer (no-wrap proven by range
        // analysis at plan time).
        const accumulator = compileByteExprToAccumulator(derived.expr);
        return [
            ...(accumulator !== undefined
                ? [...accumulator, "TAY"]
                : [...compileExprToZpRegister(derived.expr, reg, false), `LDY R${reg}`]),
            `; zp: ${ast.childs[0].txt} at derived pointer (${derived.pointer}),Y, invariant offset hoisted`,
            `LDA (${derived.pointer}),Y`,
            `STA ${destLow}`,
            ...(needHigh ? ["LDA #0", `STA ${destHigh}`] : []),
        ];
    }
    if (zpIsByteExpr(ast.childs[1]) || zpExprProvablyByteRange(ast.childs[1])) {
        // Byte index, or a number index provably in byte range
        // (band mask, shr 8, ...): LDA (base),Y with the index
        // in Y, no scaling and no element-address addition; a
        // number index expression evaluates its low byte only.
        // A hot index variable loads Y directly from zero page.
        const directIndex = zpIsByteExpr(ast.childs[1])
            ? zpDirectScalar(ast.childs[1]) : undefined;
        const indexInX = zpIsXIndex(ast.childs[1]);
        // A computed byte index (base + 1, i band 7, ...) that
        // evaluates into the accumulator transfers straight to
        // Y through a cached base, instead of materialising in
        // R<reg> with load/add/store per access. Only a cached
        // base qualifies: loading TOS would clobber A.
        if (array.elementSize === 1 && directIndex === undefined && !indexInX) {
            const pointer = zpCachedBasePointer(array);
            const indexAccumulator = pointer !== "TOS"
                ? compileByteExprToAccumulator(ast.childs[1]) : undefined;
            if (indexAccumulator !== undefined) {
                return [
                    `; zp: ${ast.childs[0].txt} at computed byte index, element size 1, LDA (${pointer}),Y`,
                    ...indexAccumulator,
                    "TAY",
                    `LDA (${pointer}),Y`,
                    `STA ${destLow}`,
                    ...(needHigh ? ["LDA #0", `STA ${destHigh}`] : []),
                ];
            }
        }
        const base = zpByteIndexBaseAsm(reg, array, directIndex?.address, indexInX, ast.childs[1]);
        const load = (pointer: string): Assembly => [
            `LDA (${pointer}),Y`,
            `STA ${destLow}`,
            ...(array.elementSize === 2
                ? (needHigh ? ["INY", `LDA (${pointer}),Y`, `STA ${destHigh}`] : [])
                : (needHigh ? ["LDA #0", `STA ${destHigh}`] : [])),
        ];
        if (base.pagePointer !== undefined) {
            const id = S.zpLabelIndex++;
            return [
                ...(directIndex !== undefined || indexInX ? [] : compileExprToZpRegister(ast.childs[1], reg, false)),
                `; zp: ${ast.childs[0].txt} at byte index, element size 2, LDA (${base.pointer}),Y or (${base.pagePointer}),Y on offset carry`,
                ...base.asm,
                `BCS zp_at_page_${id}`,
                ...load(base.pointer),
                `JMP zp_at_done_${id}`,
                `zp_at_page_${id}:`,
                ...load(base.pagePointer),
                `zp_at_done_${id}:`,
            ];
        }
        return [
            ...(directIndex !== undefined || indexInX ? [] : compileExprToZpRegister(ast.childs[1], reg, false)),
            `; zp: ${ast.childs[0].txt} at byte index ${indexInX ? "in X" : directIndex !== undefined ? `zp ${directIndex.address}` : `in R${reg}`}, element size ${array.elementSize}, LDA (${base.pointer}),Y`,
            ...base.asm,
            ...load(base.pointer),
        ];
    }
    const load = [
        "LDY #0",
        "LDA (TOS),Y",
        `STA ${destLow}`,
        ...(array.elementSize === 2
            ? (needHigh ? ["INY", "LDA (TOS),Y", `STA ${destHigh}`] : [])
            : (needHigh ? ["LDA #0", `STA ${destHigh}`] : [])),
    ];
    const indexToken = zpUnwrapExpr(ast.childs[1]);
    const indexScalar = zpScalarVariable(indexToken);
    const slotPointer = indexScalar !== undefined && !zpIsXIndex(indexToken)
        ? zpElementPointerSlotIndexAsm(indexScalar, array) : undefined;
    if (slotPointer !== undefined) {
        return [
            `; zp: ${ast.childs[0].txt} at slot-direct index ${indexToken.txt} at ${indexScalar!.address}, element size ${array.elementSize}, no len+address pair`,
            ...slotPointer,
            ...load,
        ];
    }
    const literalIndex = zpConstantLiteral(ast.childs[1]);
    if (literalIndex !== undefined) {
        return [
            `; zp: ${ast.childs[0].txt} at literal index ${literalIndex}, element size ${array.elementSize}, no len+address pair`,
            ...zpElementPointerLiteralIndexAsm(literalIndex, array),
            ...load,
        ];
    }
    return [
        ...compileExprToZpRegister(ast.childs[1], reg),
        `; zp: ${ast.childs[0].txt} at index in R${reg}, element size ${array.elementSize}, no len+address pair`,
        ...zpScaleIndexAsm(reg, array.elementSize),
        ...zpElementPointerAsm(reg, array.address),
        ...load,
    ];
}

// Immediate add/subtract of a literal in place on R<reg>, the
// form the slot-direct self assignment already uses on variable
// slots: ADC/SBC #lo, and for a byte-range literal the carry or
// borrow branch into INC/DEC of the high byte instead of a full
// high-byte ADC/SBC #0. A zero literal is a no-op. Byte results
// wrap modulo 256 and clear the high byte when wanted; number
// results wrap modulo 65536. The caller has already evaluated
// the non-literal operand into R<reg> (with needHigh as passed
// here for number results, low byte only for byte results).
export function zpImmediateAddAsm(reg: number, literal: number, needHigh: boolean, byteOut: boolean): Assembly {
    if (byteOut) {
        const lo = literal & 255;
        return [
            `; zp byte add immediate ${lo} to R${reg} into R${reg}, wrap modulo 256`,
            ...(lo === 0 ? [] : ["CLC", `LDA R${reg}`, `ADC #${lo}`, `STA R${reg}`]),
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    const lo = literal & 255;
    const hi = (literal >> 8) & 255;
    if (literal === 0) return [`; zp add immediate 0 to R${reg}, no-op`];
    if (!needHigh) {
        return [
            `; zp add immediate ${literal} to R${reg} low byte into R${reg}`,
            "CLC",
            `LDA R${reg}`,
            `ADC #${lo}`,
            `STA R${reg}`,
        ];
    }
    if (hi === 0) {
        const done = `zp_imm_add_${S.zpLabelIndex++}`;
        return [
            `; zp add immediate ${literal} to R${reg} into R${reg}, carry branch to high byte`,
            "CLC",
            `LDA R${reg}`,
            `ADC #${lo}`,
            `STA R${reg}`,
            `BCC ${done}`,
            `INC R${reg}+1`,
            `${done}:`,
        ];
    }
    if (lo === 0) {
        // Page-aligned immediate: low byte unchanged, no
        // carry out of it, high byte adds alone.
        return [
            `; zp add immediate ${literal} to R${reg} into R${reg}, low byte unchanged`,
            "CLC",
            `LDA R${reg}+1`,
            `ADC #${hi}`,
            `STA R${reg}+1`,
        ];
    }
    return [
        `; zp add immediate ${literal} to R${reg} into R${reg}`,
        "CLC",
        `LDA R${reg}`,
        `ADC #${lo}`,
        `STA R${reg}`,
        `LDA R${reg}+1`,
        `ADC #${hi}`,
        `STA R${reg}+1`,
    ];
}

export function zpImmediateSubAsm(reg: number, literal: number, needHigh: boolean, byteOut: boolean): Assembly {
    if (byteOut) {
        const lo = literal & 255;
        return [
            `; zp byte subtract immediate ${lo} from R${reg} into R${reg}, wrap modulo 256`,
            ...(lo === 0 ? [] : ["SEC", `LDA R${reg}`, `SBC #${lo}`, `STA R${reg}`]),
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    const lo = literal & 255;
    const hi = (literal >> 8) & 255;
    if (literal === 0) return [`; zp subtract immediate 0 from R${reg}, no-op`];
    if (!needHigh) {
        return [
            `; zp subtract immediate ${literal} from R${reg} low byte into R${reg}`,
            "SEC",
            `LDA R${reg}`,
            `SBC #${lo}`,
            `STA R${reg}`,
        ];
    }
    if (hi === 0) {
        const done = `zp_imm_sub_${S.zpLabelIndex++}`;
        return [
            `; zp subtract immediate ${literal} from R${reg} into R${reg}, borrow branch to high byte`,
            "SEC",
            `LDA R${reg}`,
            `SBC #${lo}`,
            `STA R${reg}`,
            `BCS ${done}`,
            `DEC R${reg}+1`,
            `${done}:`,
        ];
    }
    if (lo === 0) {
        return [
            `; zp subtract immediate ${literal} from R${reg} into R${reg}, low byte unchanged`,
            "SEC",
            `LDA R${reg}+1`,
            `SBC #${hi}`,
            `STA R${reg}+1`,
        ];
    }
    return [
        `; zp subtract immediate ${literal} from R${reg} into R${reg}`,
        "SEC",
        `LDA R${reg}`,
        `SBC #${lo}`,
        `STA R${reg}`,
        `LDA R${reg}+1`,
        `SBC #${hi}`,
        `STA R${reg}+1`,
    ];
}

// Multiply-accumulate destination: how to capture the
// accumulator's initial value into Y/acch after the multiply
// operands evaluate, and how to store the finished sum from
// Y/acch (storeAcc) or as the final add of the multiplicand
// (storeFinal). A plain slot and a sequential array element
// are the two destinations.
export type ZpMacDest = {
    init: (acch: string) => Assembly,
    storeAcc: (acch: string) => Assembly,
    storeFinal: (m: string, mh: string, acch: string) => Assembly,
};

// Load a Long array element into four destination byte
// references (a register pair or a variable slot). A byte
// index takes the page-advance form: Y is the low byte of
// index*4 and the base copy in TOS advances by index/64
// pages (0..3), so no element-address addition is needed;
// a Number index scales by four in the register and adds
// the base, exactly the narrow generic form at size 4. The
// sequential/strided/derived forms never claim a Long
// element (their plans gate element size 4 out), so this
// generic form is the only Long element load.
export function compileAtZpLong(ast: Token, reg: number, dest: string[]): Assembly {
    const array = zpArrayVariable(ast.childs[0])!;
    const load4 = (pointer: string): Assembly => {
        const asm: Assembly = [`LDA (${pointer}),Y`, `STA ${dest[0]}`];
        for (let k = 1; k < 4; k++) {
            asm.push("INY", `LDA (${pointer}),Y`, `STA ${dest[k]}`);
        }
        return asm;
    };
    if (zpIsByteExpr(ast.childs[1]) || zpExprProvablyByteRange(ast.childs[1])) {
        const directIndex = zpIsByteExpr(ast.childs[1])
            ? zpDirectScalar(ast.childs[1]) : undefined;
        const indexInX = zpIsXIndex(ast.childs[1]);
        const cached = S.zpBaseCache.get(array.address);
        const baseLo = cached ?? `${array.address}`;
        const baseHi = cached !== undefined ? `${cached}+1` : `${array.address + 1}`;
        const loadIndex = directIndex !== undefined
            ? [`LDA ${directIndex.address}`]
            : indexInX ? ["TXA"] : [`LDA R${reg}`];
        return [
            ...(directIndex !== undefined || indexInX
                ? [] : compileExprToZpRegister(ast.childs[1], reg, false)),
            `; zp: ${ast.childs[0].txt} at byte index, Long element, Y=(index*4)&255 and TOS base advanced index/64 pages, LDA (TOS),Y`,
            ...loadIndex,
            "ASL",
            "ASL",
            "TAY",
            ...loadIndex,
            "LSR", "LSR", "LSR", "LSR", "LSR", "LSR",
            "CLC",
            `ADC ${baseHi}`,
            "STA TOS+1",
            `LDA ${baseLo}`,
            "STA TOS",
            ...load4("TOS"),
        ];
    }
    const literalIndex = zpConstantLiteral(ast.childs[1]);
    if (literalIndex !== undefined) {
        return [
            `; zp: ${ast.childs[0].txt} at literal index ${literalIndex}, Long element, no len+address pair`,
            ...zpElementPointerLiteralIndexAsm(literalIndex, array),
            "LDY #0",
            ...load4("TOS"),
        ];
    }
    return [
        ...compileExprToZpRegister(ast.childs[1], reg),
        `; zp: ${ast.childs[0].txt} at index in R${reg}, Long element scaled by four, no len+address pair`,
        ...zpScaleIndexAsm(reg, 4),
        ...zpElementPointerAsm(reg, array.address),
        "LDY #0",
        ...load4("TOS"),
    ];
}

// Evaluate an operand of a Long operation into the pair at
// R<reg>/R<reg+1>: a Long operand as itself, a Byte/Number
// operand widened (narrow value in R<reg>, high register
// zeroed), which is the mixed-operation semantics.
export function compileLongOperand(ast: Token, reg: number): Assembly {
    if (zpIsWide64Type(ast.out)) {
        // Truncate to the low 32 bits: they are already
        // the whole of R<reg>/R<reg+1> after the quad.
        return [...compile64Expr(ast, reg),
            `; zp: 2Long R${reg}..R${reg + 3} truncated to Long in R${reg}/R${reg + 1}`];
    }
    if (zpIsWide32Type(ast.out)) return compileLongExpr(ast, reg);
    if (ast.out === "snumber" || ast.out === "sbyte") {
        // Sign extension: the high register is the sign
        // fill of the SNumber high byte.
        return [
            ...compileExprToZpRegister(ast, reg, true),
            `; zp: widen ${ast.out} operand to Long, sign-extended`,
            `LDA R${reg}+1`, "ASL", "LDA #0", "SBC #0", "EOR #$FF",
            `STA R${reg + 1}`,
            `STA R${reg + 1}+1`,
        ];
    }
    return [
        ...compileExprToZpRegister(ast, reg, true),
        `; zp: widen ${ast.out} operand to Long, high register zeroed`,
        "LDA #0",
        `STA R${reg + 1}`,
        `STA R${reg + 1}+1`,
    ];
}

// Four byte references for a direct right operand of a Long
// operation: a constant as immediates, a zero-page Long
// slot as its four bytes, a zero-page narrow slot widened
// with zero high bytes. Undefined when the operand must
// evaluate into the next register pair instead.
export function zpLongDirectRefs(ast: Token): string[] | undefined {
    const constant = zpLongConstant(ast);
    if (constant !== undefined) {
        return zpLongBytes(constant).map(b => `#${b}`);
    }
    const directLong = zpDirectLong(ast);
    if (directLong !== undefined) {
        return [0, 1, 2, 3].map(k => `${directLong.address + k}`);
    }
    const direct = zpDirectScalar(ast);
    if (direct !== undefined) {
        // An SNumber slot sign-extends to Long, it does not
        // zero-extend: no direct four-byte form.
        if (zpUnwrapExpr(ast).out === "snumber" || zpUnwrapExpr(ast).out === "sbyte") return undefined;
        return [`${direct.address}`,
            direct.size === 2 ? `${direct.address + 1}` : "#0",
            "#0", "#0"];
    }
    return undefined;
}

// A 32-bit binary operation in place on four byte
// references against four operand references: plus/minus
// through the carry chain (a zero high operand takes the
// carry/borrow branch into INC/DEC of the high bytes
// instead of ADC/SBC #0 through them), band/bor/bxor per
// byte with literal identity/annihilator bytes skipped.
export function zpLongBinaryAsm(type: TokenType, bytes: string[], refs: string[]): Assembly {
    if (type === "band" || type === "bor" || type === "bxor") {
        const op = type === "band" ? "AND" : type === "bor" ? "ORA" : "EOR";
        const asm: Assembly = [];
        for (let k = 0; k < 4; k++) {
            const literal = refs[k].startsWith("#")
                ? Number(refs[k].slice(1)) : undefined;
            if (literal !== undefined) {
                const identity = type === "band" ? literal === 255 : literal === 0;
                if (identity) continue;
                const annihilator = type === "band"
                    ? literal === 0 : type === "bor" && literal === 255;
                if (annihilator) {
                    asm.push(`LDA #${type === "bor" ? 255 : 0}`, `STA ${bytes[k]}`);
                    continue;
                }
            }
            asm.push(`LDA ${bytes[k]}`, `${op} ${refs[k]}`, `STA ${bytes[k]}`);
        }
        return asm;
    }
    const op = type === "plus" ? "ADC" : "SBC";
    const asm: Assembly = [type === "plus" ? "CLC" : "SEC"];
    // First byte above which the operand is all zero
    // immediates: the carry/borrow branch form applies.
    let zeroFrom = 4;
    while (zeroFrom > 0 && refs[zeroFrom - 1] === "#0") zeroFrom--;
    const full = zeroFrom === 4 ? 4 : Math.max(zeroFrom, 1);
    for (let k = 0; k < full; k++) {
        asm.push(`LDA ${bytes[k]}`, `${op} ${refs[k]}`, `STA ${bytes[k]}`);
    }
    if (full < 4) {
        const done = `zp_long_carry_${S.zpLabelIndex++}`;
        asm.push(`${type === "plus" ? "BCC" : "BCS"} ${done}`);
        for (let k = full; k < 4; k++) {
            asm.push(`${type === "plus" ? "INC" : "DEC"} ${bytes[k]}`);
            if (k < 3) {
                // INC carries on exactly when the byte wraps
                // to zero; DEC borrows on exactly when it
                // wraps to $FF (a byte going 1 -> 0 borrows
                // no further).
                if (type === "plus") asm.push(`BNE ${done}`);
                else asm.push(`LDA ${bytes[k]}`, "CMP #$FF", `BNE ${done}`);
            }
        }
        asm.push(`${done}:`);
    }
    return asm;
}

export function zpNegate32Asm(bytes: string[]): Assembly {
    const asm: Assembly = ["SEC", "LDA #0", `SBC ${bytes[0]}`, `STA ${bytes[0]}`];
    for (let k = 1; k < 4; k++) asm.push("LDA #0", `SBC ${bytes[k]}`, `STA ${bytes[k]}`);
    return asm;
}

// Evaluate a Long expression into the register pair at
// R<reg>/R<reg+1>, wrapping modulo 2^32. Only called when
// zpLongRegistersNeeded accepted the expression; the
// fallthrough marker is unreachable then and stays loud
// instead of emitting silent bad code.
export function compileLongExpr(ast: Token, reg: number): Assembly {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compileLongExpr(ast.childs[0], reg);
    }
    const longBlock = zpBlockValueParts(ast);
    if (longBlock !== undefined) {
        return [
            `; zp: block value statements, Long result into R${reg}/R${reg + 1}`,
            ...zpBlockStatementsAsm(longBlock.statements),
            ...compileLongOperand(longBlock.expr, reg),
        ];
    }
    const bytes = zpLongRegBytes(reg);
    const constant = zpLongConstant(ast);
    if (constant !== undefined) {
        const asm: Assembly = [
            `; zp: load Long literal ${constant} into R${reg}/R${reg + 1}`,
        ];
        let loaded: number | undefined;
        zpLongBytes(constant).forEach((byte, k) => {
            if (byte !== loaded) {
                asm.push(`LDA #${byte}`);
                loaded = byte;
            }
            asm.push(`STA ${bytes[k]}`);
        });
        return asm;
    }
    const variable = zpLongVariable(ast);
    if (variable !== undefined) {
        return [
            `; zp: load Long variable ${ast.txt} at ${variable.address} into R${reg}/R${reg + 1}`,
            ...[0, 1, 2, 3].flatMap(k => [
                `LDA ${variable.address + k}`, `STA ${bytes[k]}`,
            ]),
        ];
    }
    if ((ast.type === "cast_long" || ast.type === "cast_slong") && ast.childs.length === 1) {
        return compileLongOperand(ast.childs[0], reg);
    }
    if (ast.type === "either" && ast.childs.length === 3) {
        const id = S.zpLabelIndex++;
        const thenLabel = `zp_leither_then_${id}`;
        const elseLabel = `zp_leither_else_${id}`;
        const doneLabel = `zp_leither_done_${id}`;
        return [
            `; zp: value either into R${reg}/R${reg + 1}`,
            ...compileZpBoolBranch(ast.childs[0], thenLabel, elseLabel, "body", reg),
            `${thenLabel}:`,
            ...zpBlockStatementsAsm(zpEitherBranchParts(ast.childs[1])!.statements),
            ...compileLongOperand(zpEitherBranchParts(ast.childs[1])!.expr, reg),
            `JMP ${doneLabel}`,
            `${elseLabel}:`,
            ...zpBlockStatementsAsm(zpEitherBranchParts(ast.childs[2])!.statements),
            ...compileLongOperand(zpEitherBranchParts(ast.childs[2])!.expr, reg),
            `${doneLabel}:`,
        ];
    }
    if (ast.type === "arrow") {
        const field = zpStructField(ast)!;
        return [
            ...compileStructExprToZpRegister(ast.childs[0], reg),
            `; zp: Long field ${ast.childs[1].txt} at offset ${field.offset} into R${reg}/R${reg + 1}`,
            ...zpFieldPointerAsm(`R${reg}`, `R${reg}+1`, field.offset, 4),
            ...bytes.flatMap((byte, k) => [
                ...(k > 0 ? ["INY"] : []),
                "LDA (TOS),Y", `STA ${byte}`,
            ]),
        ];
    }
    if (ast.type === "at" && ast.childs.length === 2) {
        return compileAtZpLong(ast, reg, bytes);
    }
    if (ast.type === "word") {
        const call = zpFunctionCall(ast);
        if (call !== undefined && call.resultIsLong) {
            return compileZpCall(ast, call, reg);
        }
        const naked = zpNakedCall(ast);
        if (naked !== undefined && zpIsWide32Type(naked.out)) {
            return compileZpNakedCall(ast, naked, reg);
        }
    }
    if ((ast.type === "plus" || ast.type === "minus"
        || ast.type === "band" || ast.type === "bor" || ast.type === "bxor")
        && ast.childs.length === 2) {
        const rightRefs = zpLongDirectRefs(ast.childs[1]);
        if (rightRefs !== undefined) {
            return [
                ...compileLongOperand(ast.childs[0], reg),
                `; zp: Long R${reg}/R${reg + 1} ${ast.txt} direct operand ${rightRefs[0]}.. in place, wrap modulo 2^32`,
                ...zpLongBinaryAsm(ast.type, bytes, rightRefs),
            ];
        }
        const leftConstant = zpLongConstant(ast.childs[0]);
        if (leftConstant !== undefined) {
            const refs = zpLongBytes(leftConstant).map(b => `#${b}`);
            if (ast.type === "minus") {
                const asm: Assembly = [
                    ...compileLongOperand(ast.childs[1], reg),
                    `; zp: Long immediate ${leftConstant} minus R${reg}/R${reg + 1} in place, wrap modulo 2^32`,
                    "SEC",
                ];
                for (let k = 0; k < 4; k++) {
                    asm.push(`LDA ${refs[k]}`, `SBC ${bytes[k]}`, `STA ${bytes[k]}`);
                }
                return asm;
            }
            return [
                ...compileLongOperand(ast.childs[1], reg),
                `; zp: Long immediate ${leftConstant} ${ast.txt} R${reg}/R${reg + 1} in place, wrap modulo 2^32`,
                ...zpLongBinaryAsm(ast.type, bytes, refs),
            ];
        }
        return [
            ...compileLongOperand(ast.childs[0], reg),
            ...compileLongOperand(ast.childs[1], reg + 2),
            `; zp: Long R${reg}/R${reg + 1} ${ast.txt} R${reg + 2}/R${reg + 3} in place, wrap modulo 2^32`,
            ...zpLongBinaryAsm(ast.type, bytes, zpLongRegBytes(reg + 2)),
        ];
    }
    if (ast.type === "bnot" && ast.childs.length === 1) {
        return [
            ...compileLongOperand(ast.childs[0], reg),
            `; zp: bnot Long R${reg}/R${reg + 1} at 32-bit width`,
            ...bytes.flatMap(byte => [`LDA ${byte}`, "EOR #$FF", `STA ${byte}`]),
        ];
    }
    if (ast.type === "not" && ast.childs.length === 1) {
        const asm: Assembly = [
            ...compileLongOperand(ast.childs[0], reg),
            `; zp: not Long R${reg}/R${reg + 1} as 1 - value, wrap modulo 2^32`,
            "SEC",
            "LDA #1",
            `SBC ${bytes[0]}`,
            `STA ${bytes[0]}`,
        ];
        for (let k = 1; k < 4; k++) {
            asm.push("LDA #0", `SBC ${bytes[k]}`, `STA ${bytes[k]}`);
        }
        return asm;
    }
    if ((ast.type === "shl" || ast.type === "shr") && ast.childs.length === 2) {
        const head = compileLongOperand(ast.childs[0], reg);
        const countConstant = zpLongConstant(ast.childs[1]);
        if (countConstant !== undefined) {
            return [
                ...head,
                `; zp: Long R${reg}/R${reg + 1} ${ast.txt} ${countConstant} in place${countConstant >= 32 ? ", the defined 0 at 32-bit width" : ""}`,
                ...zpLongShiftAsm(bytes, ast.type, countConstant, ast.out === "slong"),
            ];
        }
        // Variable count, Byte/Number/Long: high bytes prove
        // it below 32 or the result is the defined 0, then a
        // carry-chain shift loop counted in Y.
        const directLong = zpDirectLong(ast.childs[1]);
        const direct = zpDirectScalar(ast.childs[1]);
        let evalAsm: Assembly = [];
        let countBytes: string[];
        if (directLong !== undefined) {
            countBytes = [0, 1, 2, 3].map(k => `${directLong.address + k}`);
        } else if (direct !== undefined) {
            countBytes = [`${direct.address}`,
                direct.size === 2 ? `${direct.address + 1}` : "#0", "#0", "#0"];
        } else if (zpIsWide32Type(ast.childs[1].out)) {
            evalAsm = compileLongExpr(ast.childs[1], reg + 2);
            countBytes = zpLongRegBytes(reg + 2);
        } else {
            evalAsm = compileExprToZpRegister(ast.childs[1], reg + 2, true);
            countBytes = [`R${reg + 2}`, `R${reg + 2}+1`, "#0", "#0"];
        }
        const id = S.zpLabelIndex++;
        const loop = `zp_long_shift_loop_${id}`;
        const done = `zp_long_shift_done_${id}`;
        const zero = `zp_long_shift_zero_${id}`;
        const oneShift = ast.type === "shl"
            ? [`ASL ${bytes[0]}`, `ROL ${bytes[1]}`, `ROL ${bytes[2]}`, `ROL ${bytes[3]}`]
            : ast.out === "slong"
            ? [`LDA ${bytes[3]}`, "CMP #$80", `ROR ${bytes[3]}`, `ROR ${bytes[2]}`, `ROR ${bytes[1]}`, `ROR ${bytes[0]}`]
            : [`LSR ${bytes[3]}`, `ROR ${bytes[2]}`, `ROR ${bytes[1]}`, `ROR ${bytes[0]}`];
        const highCheck: Assembly = [];
        const highBytes = countBytes.slice(1).filter(b => b !== "#0");
        if (highBytes.length > 0) {
            highCheck.push(`LDA ${highBytes[0]}`);
            for (const byte of highBytes.slice(1)) highCheck.push(`ORA ${byte}`);
            highCheck.push(`BNE ${zero}`);
        }
        return [
            ...head,
            ...evalAsm,
            `; zp: Long R${reg}/R${reg + 1} ${ast.txt} by variable count, count >= 32 yields 0`,
            ...highCheck,
            `LDA ${countBytes[0]}`,
            "CMP #32",
            `BCS ${zero}`,
            "TAY",
            `BEQ ${done}`,
            `${loop}:`,
            ...oneShift,
            "DEY",
            `BNE ${loop}`,
            `JMP ${done}`,
            `${zero}:`,
            "LDA #0",
            ...bytes.map(byte => `STA ${byte}`),
            `${done}:`,
        ];
    }
    if (ast.type === "mult" && ast.childs.length === 2) {
        const leftConstant = zpLongConstant(ast.childs[0]);
        const rightConstant = zpLongConstant(ast.childs[1]);
        const constant = leftConstant ?? rightConstant;
        if (constant !== undefined
            && (constant === 0 || constant === 1
                || Number.isInteger(Math.log2(constant))
                || (constant <= 65535 && zpMultPlan(constant) !== undefined))) {
            const operand = leftConstant !== undefined
                ? ast.childs[1] : ast.childs[0];
            const head = compileLongOperand(operand, reg);
            if (constant === 0) {
                return [
                    ...head,
                    `; zp: Long R${reg}/R${reg + 1} * 0 into R${reg}/R${reg + 1}`,
                    "LDA #0",
                    ...bytes.map(byte => `STA ${byte}`),
                ];
            }
            if (constant === 1) return head;
            if (Number.isInteger(Math.log2(constant))) {
                const shift = Math.log2(constant);
                return [
                    ...head,
                    `; zp: Long R${reg}/R${reg + 1} * ${constant} by shift left ${shift}, wrap modulo 2^32`,
                    ...zpLongShiftAsm(bytes, "shl", shift),
                ];
            }
            // Shift/add/subtract chain at 32 bits, the
            // constant-multiplication plan of the narrow
            // form widened: shifted copy in the next pair,
            // accumulator in the result pair.
            const plan = zpMultPlan(constant)!;
            const copy = zpLongRegBytes(reg + 2);
            const asm: Assembly = [
                ...head,
                `; zp: Long R${reg}/R${reg + 1} * ${constant} by shift/add/subtract chain, wrap modulo 2^32`,
                ...bytes.flatMap((byte, k) => [`LDA ${byte}`, `STA ${copy[k]}`]),
                "LDA #0",
                ...bytes.map(byte => `STA ${byte}`),
            ];
            let currentShift = 0;
            for (const term of plan.terms) {
                asm.push(...zpLongShiftAsm(copy, "shl", term.shift - currentShift));
                currentShift = term.shift;
                asm.push(...zpLongBinaryAsm(
                    term.sign === 1 ? "plus" : "minus", bytes, copy));
            }
            asm.push(...zpLongShiftAsm(bytes, "shl", plan.finalShift));
            return asm;
        }
        // Generic multiply, shift/add with early termination
        // on the multiplier reaching zero: a Byte/Number
        // multiplier therefore costs in proportion to its
        // highest set bit (the Pi shape, Long by a small
        // Number), a full 32-bit multiplier at most 32
        // iterations. The accumulator pair at +4 keeps the
        // multiplicand and multiplier pairs intact while
        // they shift; no MUL32 stack routine is called.
        const narrowLeft = !zpIsWide32Type(ast.childs[0].out);
        const narrowRight = !zpIsWide32Type(ast.childs[1].out);
        const multiplicand = narrowLeft && !narrowRight
            ? zpLongRegBytes(reg + 2) : bytes;
        const multiplier = narrowLeft && !narrowRight
            ? bytes : zpLongRegBytes(reg + 2);
        const multiplierBytes = narrowLeft || narrowRight
            ? multiplier.slice(0, 2) : multiplier;
        const acc = zpLongRegBytes(reg + 4);
        const id = S.zpLabelIndex++;
        const loop = `zp_long_mul_loop_${id}`;
        const skip = `zp_long_mul_skip_${id}`;
        const shiftMultiplier: Assembly = [];
        for (let k = multiplierBytes.length - 1; k >= 0; k--) {
            shiftMultiplier.push(
                `${k === multiplierBytes.length - 1 ? "LSR" : "ROR"} ${multiplierBytes[k]}`);
        }
        const testMultiplier: Assembly = [`LDA ${multiplierBytes[0]}`];
        for (const byte of multiplierBytes.slice(1)) {
            testMultiplier.push(`ORA ${byte}`);
        }
        return [
            ...compileLongOperand(ast.childs[0], reg),
            ...compileLongOperand(ast.childs[1], reg + 2),
            `; zp: Long multiply ${multiplicand[0]}.. by ${multiplier[0]}.. shift/add into R${reg}/R${reg + 1}, early termination, wrap modulo 2^32, no MUL32`,
            "LDA #0",
            ...acc.map(byte => `STA ${byte}`),
            `${loop}:`,
            ...shiftMultiplier,
            `BCC ${skip}`,
            ...zpLongBinaryAsm("plus", acc, multiplicand),
            `${skip}:`,
            `ASL ${multiplicand[0]}`,
            `ROL ${multiplicand[1]}`,
            `ROL ${multiplicand[2]}`,
            `ROL ${multiplicand[3]}`,
            ...testMultiplier,
            `BNE ${loop}`,
            ...acc.flatMap((byte, k) => [`LDA ${byte}`, `STA ${bytes[k]}`]),
        ];
    }
    if ((ast.type === "div" || ast.type === "mod") && ast.childs.length === 2) {
        const reuse = S.zpDivModCseReuses.get(ast);
        if (reuse !== undefined && S.zpDivModCseEmitted.has(reuse.store)) {
            return [
                `; zp: Long divmod CSE reuse of ${ast.childs[0].txt} ${ast.type === "div" ? "/" : "%"} ${ast.childs[1].txt} from ${reuse.slot} into R${reg}/R${reg + 1}`,
                ...bytes.flatMap((byte, k) => [
                    `LDA ${reuse.slot} + ${k}`, `STA ${byte}`,
                ]),
            ];
        }
        const signedPow2 = ast.out === "slong"
            ? zpSignedPow2Divisor(ast.childs[1]) : undefined;
        if (signedPow2 !== undefined && signedPow2.shift <= 31) {
            const head = compileLongOperand(ast.childs[0], reg);
            const id = S.zpLabelIndex++;
            if (ast.type === "mod") {
                if (signedPow2.shift === 0) return [...head,
                    "LDA #0", ...bytes.map(b => `STA ${b}`)];
                const positive = `zp_lsmod_pos_${id}`;
                const done = `zp_lsmod_done_${id}`;
                const mask: Assembly = [];
                for (let k = 0; k < 4; k++) {
                    const keep = signedPow2.shift - 8 * k;
                    if (keep >= 8) continue;
                    if (keep <= 0) mask.push("LDA #0", `STA ${bytes[k]}`);
                    else mask.push(`LDA ${bytes[k]}`, `AND #${(1 << keep) - 1}`, `STA ${bytes[k]}`);
                }
                return [...head,
                    `; zp: signed 32-bit remainder by mask and dividend sign`,
                    `LDA ${bytes[3]}`, `BPL ${positive}`,
                    ...mask, ...zpNegate32Asm(bytes), `JMP ${done}`,
                    `${positive}:`, ...mask, `${done}:`];
            }
            if (signedPow2.shift === 0) return [...head,
                ...(signedPow2.negative ? zpNegate32Asm(bytes) : [])];
            const bias = (1 << signedPow2.shift) - 1;
            const biasBytes = zpLongBytes(bias);
            const noBias = `zp_lsdiv_nobias_${id}`;
            return [...head,
                `; zp: signed 32-bit division by bias and arithmetic shift`,
                `LDA ${bytes[3]}`, `BPL ${noBias}`,
                ...zpLongBinaryAsm("plus", bytes, biasBytes.map(b => `#${b}`)),
                `${noBias}:`,
                ...zpLongShiftAsm(bytes, "shr", signedPow2.shift, true),
                ...(signedPow2.negative ? zpNegate32Asm(bytes) : [])];
        }
        const shift = zpLongPow2DivisorShift(ast.childs[1]);
        if (shift !== undefined) {
            const head = compileLongOperand(ast.childs[0], reg);
            if (ast.type === "div") {
                return [
                    ...head,
                    `; zp: Long R${reg}/R${reg + 1} / ${2 ** shift} by shift right ${shift}, no DIV32`,
                    ...zpLongShiftAsm(bytes, "shr", shift),
                ];
            }
            const asm: Assembly = [
                ...head,
                `; zp: Long R${reg}/R${reg + 1} % ${2 ** shift} by mask, no MOD32`,
            ];
            for (let k = 0; k < 4; k++) {
                const keep = shift - 8 * k;
                if (keep >= 8) continue;
                if (keep <= 0) {
                    asm.push("LDA #0", `STA ${bytes[k]}`);
                } else {
                    asm.push(`LDA ${bytes[k]}`,
                        `AND #${(1 << keep) - 1}`, `STA ${bytes[k]}`);
                }
            }
            return asm;
        }
        // Generic unsigned division, compare-then-subtract:
        // the dividend pair becomes the quotient, the
        // divisor pair sits at +2 (a Byte/Number divisor
        // widened, the Pi shape), the remainder pair at +4.
        // Division by zero is the defined RISC-V result:
        // every compare passes, the quotient fills with
        // ones and the remainder keeps the dividend.
        const divisor = zpLongRegBytes(reg + 2);
        const remainder = zpLongRegBytes(reg + 4);
        const id = S.zpLabelIndex++;
        const loop = `zp_long_div_loop_${id}`;
        const skip = `zp_long_div_skip_${id}`;
        const subtract = `zp_long_div_subtract_${id}`;
        const divModSlot = S.zpDivModCseStores.get(ast);
        if (divModSlot !== undefined) S.zpDivModCseEmitted.add(ast);
        // A Byte/Number divisor keeps the remainder below
        // 2*divisor after each shift, inside 17 bits: byte 3
        // of the remainder stays zero and the compare and
        // subtract shorten to the low bytes plus the borrow
        // into byte 2. Division by zero still fills the
        // quotient with ones through the same path.
        const narrowDivisor = !zpIsWide32Type(ast.childs[1].out);
        const compare: Assembly = [];
        if (narrowDivisor) {
            compare.push(
                `LDA ${remainder[2]}`,
                `BNE ${subtract}`,
                `LDA ${remainder[1]}`,
                `CMP ${divisor[1]}`,
                `BCC ${skip}`,
                `BNE ${subtract}`,
                `LDA ${remainder[0]}`,
                `CMP ${divisor[0]}`,
                `BCC ${skip}`,
            );
        } else {
            for (let k = 3; k >= 0; k--) {
                compare.push(`LDA ${remainder[k]}`, `CMP ${divisor[k]}`,
                    `BCC ${skip}`);
                if (k > 0) compare.push(`BNE ${subtract}`);
            }
        }
        const subtractAsm = narrowDivisor
            ? [
                "SEC",
                `LDA ${remainder[0]}`,
                `SBC ${divisor[0]}`,
                `STA ${remainder[0]}`,
                `LDA ${remainder[1]}`,
                `SBC ${divisor[1]}`,
                `STA ${remainder[1]}`,
                `LDA ${remainder[2]}`,
                "SBC #0",
                `STA ${remainder[2]}`,
            ]
            : zpLongBinaryAsm("minus", remainder, divisor);
        const signedDiv = ast.out === "slong";
        const signId = S.zpLabelIndex++;
        const dividendPositive = `zp_lsdiv_dpos_${signId}`;
        const divisorPositive = `zp_lsdiv_vpos_${signId}`;
        const divisorNonzero = `zp_lsdiv_vnz_${signId}`;
        const quotientDone = `zp_lsdiv_qdone_${signId}`;
        const remainderDone = `zp_lsdiv_rdone_${signId}`;
        const signPrelude: Assembly = !signedDiv ? [] : [
            `; zp: signed 32-bit division signs packed on hardware stack, absolute operands`,
            `LDA ${bytes[3]}`, "AND #$80", "STA TOS",
            `LDA ${divisor[3]}`, "AND #$80", "LSR", "ORA TOS", "STA TOS",
            `LDA ${divisor[0]}`, `ORA ${divisor[1]}`, `ORA ${divisor[2]}`, `ORA ${divisor[3]}`,
            `BNE ${divisorNonzero}`,
            "LDA TOS", "ORA #$20", "STA TOS",
            `${divisorNonzero}:`,
            "LDA TOS", "PHA",
            `LDA ${bytes[3]}`, `BPL ${dividendPositive}`,
            ...zpNegate32Asm(bytes),
            `${dividendPositive}:`,
            `LDA ${divisor[3]}`, `BPL ${divisorPositive}`,
            ...zpNegate32Asm(divisor),
            `${divisorPositive}:`,
        ];
        const signPostlude: Assembly = !signedDiv ? [] : [
            "PLA", "STA TOS",
            "AND #$20", `BNE ${quotientDone}`,
            "LDA TOS", "AND #$C0", "CMP #$40", `BEQ zp_lsdiv_qneg_${signId}`,
            "CMP #$80", `BNE ${quotientDone}`,
            `zp_lsdiv_qneg_${signId}:`,
            ...zpNegate32Asm(bytes),
            `${quotientDone}:`,
            "LDA TOS", "BPL " + remainderDone,
            ...zpNegate32Asm(remainder),
            `${remainderDone}:`,
        ];
        return [
            ...compileLongOperand(ast.childs[0], reg),
            ...compileLongOperand(ast.childs[1], reg + 2),
            ...signPrelude,
            `; zp: Long R${reg}/R${reg + 1} ${ast.type === "div" ? "/" : "%"} R${reg + 2}/R${reg + 3} by shift/compare/subtract, ${signedDiv ? "signed via absolute values" : "unsigned"}, no DIV32/MOD32`,
            "LDA #0",
            ...remainder.map(byte => `STA ${byte}`),
            "LDY #32",
            `${loop}:`,
            `ASL ${bytes[0]}`,
            `ROL ${bytes[1]}`,
            `ROL ${bytes[2]}`,
            `ROL ${bytes[3]}`,
            `ROL ${remainder[0]}`,
            `ROL ${remainder[1]}`,
            `ROL ${remainder[2]}`,
            ...(narrowDivisor ? [] : [`ROL ${remainder[3]}`]),
            ...compare,
            `${subtract}:`,
            ...subtractAsm,
            `INC ${bytes[0]}`,
            `${skip}:`,
            "DEY",
            `BNE ${loop}`,
            ...signPostlude,
            ...(divModSlot !== undefined ? [
                `; zp: Long divmod CSE store of the ${ast.type === "div" ? "remainder" : "quotient"} into ${divModSlot}`,
                ...(ast.type === "div" ? remainder : bytes)
                    .flatMap((byte, k) => [
                        `LDA ${byte}`, `STA ${divModSlot} + ${k}`,
                    ]),
            ] : []),
            ...(ast.type === "mod" ? [
                `; zp: Long remainder in R${reg + 4}/R${reg + 5} is the result`,
                ...remainder.flatMap((byte, k) => [
                    `LDA ${byte}`, `STA ${bytes[k]}`,
                ]),
            ] : []),
        ];
    }
    return [`; zp: unsupported Long expression ${ast.txt}`];
}

export function compileExprToZpRegister(ast: Token, reg: number, needHigh = true,
    macTarget?: ZpMacDest, normalizeSByte = true): Assembly {
    const genericReuse = S.zpGenericCseReuses.get(ast);
    if (genericReuse !== undefined && macTarget === undefined
        && S.zpGenericCseEmitted.has(genericReuse.store)) {
        return [
            `; zp: generic CSE reuse from ${genericReuse.slot} into R${reg}`,
            `LDA ${genericReuse.slot}`, `STA R${reg}`,
            ...(needHigh ? [`LDA ${genericReuse.slot}+1`, `STA R${reg}+1`] : []),
        ];
    }
    const genericStore = S.zpGenericCseStores.get(ast);
    if (genericStore !== undefined && macTarget === undefined
        && !S.zpGenericCseCompiling.has(ast)) {
        S.zpGenericCseCompiling.add(ast);
        try {
            const inner = compileExprToZpRegister(ast, reg, true);
            S.zpGenericCseEmitted.add(ast);
            return [...inner,
                `; zp: generic CSE store into ${genericStore}`,
                `LDA R${reg}`, `STA ${genericStore}`,
                `LDA R${reg}+1`, `STA ${genericStore}+1`];
        } finally {
            S.zpGenericCseCompiling.delete(ast);
        }
    }
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compileExprToZpRegister(ast.childs[0], reg, needHigh, macTarget);
    }
    const scalarBlock = zpBlockValueParts(ast);
    if (scalarBlock !== undefined) {
        return [
            `; zp: block value statements, result into R${reg}`,
            ...zpBlockStatementsAsm(scalarBlock.statements),
            ...(zpIsWide32Type(scalarBlock.expr.out)
                ? compileLongOperand(scalarBlock.expr, reg)
                : compileExprToZpRegister(scalarBlock.expr, reg, needHigh)),
        ];
    }
    if (zpIsWide32Type(ast.out)) {
        return compileLongExpr(ast, reg);
    }
    if ((ast.type === "cast_byte" || ast.type === "cast_sbyte"
        || ast.type === "cast_number" || ast.type === "cast_snumber"
        || ast.type === "cast_bool") && ast.childs.length === 1
        && zpIsWide64Type(ast.childs[0].out)) {
        const bytes = zp64RegBytes(reg);
        const head = compile64Expr(ast.childs[0], reg);
        if (ast.type === "cast_bool") {
            const id = S.zpLabelIndex++;
            return [...head,
                `; zp: 2Long R${reg}..R${reg + 3} to bool, any nonzero byte`,
                `LDA ${bytes[0]}`,
                ...bytes.slice(1).map(b => `ORA ${b}`),
                `BEQ zp64_bool_zero_${id}`,
                "LDA #1",
                `zp64_bool_zero_${id}:`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : [])];
        }
        if (ast.type === "cast_byte" || ast.type === "cast_sbyte") {
            return [...head,
                `; zp: 2Long R${reg}..R${reg + 3} truncated to ${ast.out} in R${reg}`,
                ...(needHigh
                    ? ast.type === "cast_sbyte"
                        ? [`LDA R${reg}`, "ASL", "LDA #0", "SBC #0",
                            "EOR #$FF", `STA R${reg}+1`]
                        : ["LDA #0", `STA R${reg}+1`]
                    : [])];
        }
        return [...head,
            `; zp: 2Long R${reg}..R${reg + 3} truncated to ${ast.out} in R${reg}`];
    }
    if (zpComparisonTruth(ast.type) !== undefined && ast.childs.length === 2
        && (zpIsWide64Type(ast.childs[0].out)
            || zpIsWide64Type(ast.childs[1].out))) {
        return compile64CompareToBool(ast, reg, needHigh);
    }
    if (normalizeSByte && needHigh && ast.out === "sbyte"
        && ast.type !== "literal" && ast.type !== "word"
        && ast.type !== "at" && ast.type !== "arrow"
        && ast.type !== "cast_sbyte" && ast.type !== "either") {
        // SByte arithmetic wraps at eight bits: compute in
        // the 16-bit register, then sign-extend the low
        // byte, discarding the unwrapped high byte.
        return [
            ...compileExprToZpRegister(ast, reg, true, macTarget, false),
            `LDA R${reg}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF", `STA R${reg}+1`,
        ];
    }
    const substituted = S.zpSingleUseSubstitutions.get(ast);
    if (substituted !== undefined) {
        return [
            `; zp: single-use local ${ast.txt} substituted by its element load into R${reg}`,
            ...compileExprToZpRegister(substituted, reg, needHigh),
        ];
    }
    const variable = zpScalarVariable(ast);
    if (variable !== undefined && zpIsXIndex(ast)) {
        return [
            `; zp: load loop index ${ast.txt} from X into R${reg}`,
            "TXA",
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (variable !== undefined) {
        // Direct load from the fixed address into the register,
        // zero extending byte variables when the high byte is
        // wanted. No data stack involved.
        return [
            `; zp: load variable ${ast.txt} at ${variable.address} into R${reg}`,
            `LDA ${variable.address}`,
            `STA R${reg}`,
            ...(variable.size === 2
                ? (needHigh ? [`LDA ${variable.address + 1}`, `STA R${reg}+1`] : [])
                : needHigh && ast.out === "sbyte"
                ? [`LDA R${reg}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF", `STA R${reg}+1`]
                : (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])),
        ];
    }
    const literalRedirect = zpInlineRedirectFor(ast);
    if (literalRedirect?.kind === "literal") {
        return [
            `; zp: load inlined parameter ${ast.txt} literal ${literalRedirect.value} into R${reg}`,
            `LDA #${literalRedirect.value & 255}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA #${(literalRedirect.value >> 8) & 255}`, `STA R${reg}+1`] : []),
        ];
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && !call.resultIsPair) {
        return compileZpCall(ast, call, reg, needHigh);
    }
    const naked = zpNakedCall(ast);
    if (naked !== undefined && naked.out !== "void"
        && !zpIsPairType(naked.out)) {
        return compileZpNakedCall(ast, naked, reg, needHigh);
    }
    if (ast.type === "arrow") {
        const field = zpStructField(ast)!;
        const size = ast.out === "number" || ast.out === "snumber" ? 2 : 1;
        return [
            ...compileStructExprToZpRegister(ast.childs[0], reg),
            `; zp: struct field ${ast.childs[1].txt} at offset ${field.offset} through TOS into R${reg}`,
            ...zpFieldPointerAsm(`R${reg}`, `R${reg}+1`, field.offset, size),
            "LDA (TOS),Y",
            `STA R${reg}`,
            ...(size === 2
                ? (needHigh ? ["INY", "LDA (TOS),Y", `STA R${reg}+1`] : [])
                : needHigh && ast.out === "sbyte"
                ? [`LDA R${reg}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF", `STA R${reg}+1`]
                : (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])),
        ];
    }
    if (ast.type === "lenght") {
        return [
            ...compilePairExprToZpRegisters(ast.childs[0], reg),
            `; zp: length is the second half of the pair in R${reg + 1}`,
            `LDA R${reg + 1}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA R${reg + 1}+1`, `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "addr") {
        const plan = zpAddrPlan(ast)!;
        if (plan.form === "slot") {
            return [
                `; zp: address of variable ${ast.childs[0].txt} slot ${plan.address} into R${reg}`,
                `LDA #<${plan.address}`,
                `STA R${reg}`,
                ...(needHigh ? [`LDA #>${plan.address}`, `STA R${reg}+1`] : []),
            ];
        }
        if (plan.form === "load") {
            return [
                `; zp: data address stored in ${ast.childs[0].txt} slot ${plan.address} into R${reg}`,
                `LDA ${plan.address}`,
                `STA R${reg}`,
                ...(needHigh ? [`LDA ${plan.address + 1}`, `STA R${reg}+1`] : []),
            ];
        }
        if (plan.form === "pair") {
            // Address half already lands in R<reg>; the
            // length half in R<reg+1> is discarded.
            return [
                ...compilePairExprToZpRegisters(ast.childs[0], reg),
                `; zp: !addr of a pair expression is its address half in R${reg}`,
            ];
        }
        return [
            ...compileStructExprToZpRegister(ast.childs[0], reg),
            `; zp: !addr of a struct expression is its record address in R${reg}`,
        ];
    }
    if (ast.type === "cast_sbyte" && ast.childs.length === 1) {
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            ...(needHigh ? [`LDA R${reg}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "cast_snumber" && ast.childs.length === 1) {
        return compileExprToZpRegister(ast.childs[0], reg, needHigh, macTarget);
    }
    if (ast.type === "literal") {
        const number = ast.out === "bool" ? (ast.txt === "true" ? 1 : 0) : getNumberFromLiteral(ast.txt);
        const lsb = number & 255;
        const msb = ast.out === "number" || ast.out === "snumber" ? (number >> 8) & 255 : ast.out === "sbyte" && (number & 128) ? 255 : 0;
        return [
            `; zp: load literal ${ast.txt} into R${reg}`,
            `LDA #${lsb}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA #${msb}`, `STA R${reg}+1`] : []),
        ];
    }
    // A byte expression with an accumulator form evaluates
    // straight through A into R0: table lookups, element
    // bitwise ops and the xtime carry form all land here when
    // a consumer wants the value in a register (an inlined
    // function result, an assignment's register path). Only
    // R0: accumulator forms may use R0 as scratch for a
    // derived index, so a higher target register could
    // clobber a live R0 operand.
    if (reg === 0 && macTarget === undefined
        && (ast.out === "byte" || ast.out === "bool")) {
        const accumulator = compileByteExprToAccumulator(ast);
        if (accumulator !== undefined) {
            return [
                `; zp: byte expression through the accumulator into R0`,
                ...accumulator,
                "STA R0",
                ...(needHigh ? ["LDA #0", "STA R0+1"] : []),
            ];
        }
    }
    if (zpComparisonTruth(ast.type) !== undefined) {
        if (zpIsWide32Type(ast.childs[0].out) || zpIsWide32Type(ast.childs[1].out)) {
            const signed = zpIsSignedCompare(ast);
            const rightRefs = zpLongDirectRefs(ast.childs[1]);
            if (rightRefs !== undefined) {
                return [
                    ...compileLongOperand(ast.childs[0], reg),
                    ...zpLongCompareToBoolAsm(reg, ast.type, rightRefs, signed),
                ];
            }
            return [
                ...compileLongOperand(ast.childs[0], reg),
                ...compileLongOperand(ast.childs[1], reg + 2),
                ...zpLongCompareToBoolAsm(reg, ast.type, zpLongRegBytes(reg + 2), signed),
            ];
        }
        const byteOperands = zpByteCompareOperands(ast.childs[0], ast.childs[1]);
        const signed = zpIsSignedCompare(ast);
        const direct = zpDirectScalar(ast.childs[1]);
        if (direct !== undefined) {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, !byteOperands),
                ...zpCompareToBoolAsm(reg, ast.type, byteOperands, needHigh,
                    `${direct.address}`, direct.size === 2 ? `${direct.address + 1}` : "#0",
                    signed),
            ];
        }
        const literal = zpConstantLiteral(ast.childs[1]);
        if (literal !== undefined) {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, !byteOperands),
                ...zpCompareToBoolAsm(reg, ast.type, byteOperands, needHigh,
                    `#${literal & 255}`, `#${(literal >> 8) & 255}`, signed),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, !byteOperands),
            ...compileExprToZpRegister(ast.childs[1], reg + 1, !byteOperands),
            ...zpCompareToBoolAsm(reg, ast.type, byteOperands, needHigh,
                undefined, undefined, signed),
        ];
    }
    if (ast.type === "not") {
        // Postfix ! is 1 - x modulo the type width, the value
        // the classic complement-and-add-two computes: bool
        // negation, and the same byte/number arithmetic.
        if (ast.out === "number" || ast.out === "sbyte" || ast.out === "snumber") {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                `; zp: not R${reg} as 1 - R${reg}, wrap modulo 65536`,
                "SEC",
                "LDA #1",
                `SBC R${reg}`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `SBC R${reg}+1`, `STA R${reg}+1`] : []),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            `; zp: not R${reg} as 1 - R${reg}, wrap modulo 256`,
            "SEC",
            "LDA #1",
            `SBC R${reg}`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "and" || ast.type === "or") {
        // Short-circuit in registers: test the left value,
        // branch past the right operand on the deciding
        // value with the result already in R<reg>, otherwise
        // evaluate the right side into the same register and
        // normalise it to 0/1.
        const id = S.zpLabelIndex++;
        const done = `zp_logic_done_${id}`;
        const evalRight = `zp_logic_right_${id}`;
        const zero = `zp_logic_zero_${id}`;
        const end = `zp_logic_end_${id}`;
        const direct = zpDirectScalar(ast.childs[1]);
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            `; zp: short-circuit ${ast.type} into R${reg}, normalised to 0/1`,
            `LDA R${reg}`,
            `${ast.type === "and" ? "BNE" : "BEQ"} ${evalRight}`,
            `LDA #${ast.type === "and" ? 0 : 1}`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            `JMP ${end}`,
            `${evalRight}:`,
            ...(direct !== undefined
                ? [`LDA ${direct.address}`]
                : [...compileExprToZpRegister(ast.childs[1], reg, false), `LDA R${reg}`]),
            `BEQ ${zero}`,
            "LDA #1",
            `JMP ${done}`,
            `${zero}:`,
            "LDA #0",
            `${done}:`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            `${end}:`,
        ];
    }
    if (ast.type === "bnot") {
        if (ast.out === "number" || ast.out === "sbyte" || ast.out === "snumber") {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                `; zp: bnot R${reg} at 16-bit width`,
                `LDA R${reg}`,
                "EOR #$FF",
                `STA R${reg}`,
                ...(needHigh ? [`LDA R${reg}+1`, "EOR #$FF", `STA R${reg}+1`] : []),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            `; zp: bnot R${reg} at byte width`,
            `LDA R${reg}`,
            "EOR #$FF",
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "band" || ast.type === "bor" || ast.type === "bxor") {
        const op = ast.type === "band" ? "AND" : ast.type === "bor" ? "ORA" : "EOR";
        const byteOut = ast.out === "byte";
        const rightLiteral = zpConstantLiteral(ast.childs[1]);
        const leftLiteral = zpConstantLiteral(ast.childs[0]);
        const direct = zpDirectScalar(ast.childs[1]);
        // Per byte, a literal operand that is the identity
        // (band 255, bor/bxor 0) needs no operation at all,
        // and an annihilator (band 0, bor 255) is a plain
        // load of the result byte. A byte direct operand
        // widened to number has a literal zero high byte, so
        // the same rules clear or keep the result high byte.
        const byteOpAsm = (target: string, operand: string,
            literalByte: number | undefined): Assembly => {
            if (literalByte !== undefined) {
                const identity = ast.type === "band"
                    ? literalByte === 255 : literalByte === 0;
                if (identity) return [];
                const annihilator = ast.type === "band"
                    ? literalByte === 0
                    : ast.type === "bor" && literalByte === 255;
                if (annihilator) {
                    return [`LDA #${ast.type === "bor" ? 255 : 0}`,
                        `STA ${target}`];
                }
            }
            return [`LDA ${target}`, `${op} ${operand}`, `STA ${target}`];
        };
        // Right operand [x shr 8] for a number variable x: the
        // value is x's high byte with a zero high byte, so the
        // operation reads that byte straight from x's slot
        // after the left operand is evaluated (the classic
        // order), with no register materialisation of the
        // shift. bor/bxor leave the result high byte as the
        // left operand's; band clears it.
        const shrRight = zpUnwrapExpr(ast.childs[1]);
        if (!byteOut && shrRight.type === "shr" && shrRight.childs.length === 2
            && shrRight.out !== "snumber" && shrRight.out !== "sbyte"
            && zpConstantLiteral(shrRight.childs[1]) === 8) {
            const source = zpScalarVariable(zpUnwrapExpr(shrRight.childs[0]));
            if (source !== undefined && source.size === 2
                && !zpIsXIndex(zpUnwrapExpr(shrRight.childs[0]))) {
                return [
                    ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                    `; zp: R${reg} ${ast.txt} high byte of ${zpUnwrapExpr(shrRight.childs[0]).txt} at ${source.address + 1} (shr 8 direct) into R${reg}`,
                    `LDA R${reg}`,
                    `${op} ${source.address + 1}`,
                    `STA R${reg}`,
                    ...(needHigh && ast.type === "band"
                        ? ["LDA #0", `STA R${reg}+1`] : []),
                ];
            }
        }
        if (rightLiteral !== undefined || direct !== undefined) {
            const lo = rightLiteral !== undefined ? `#${rightLiteral & 255}` : `${direct!.address}`;
            const hi = rightLiteral !== undefined
                ? `#${(rightLiteral >> 8) & 255}`
                : direct!.size === 2 ? `${direct!.address + 1}` : "#0";
            const loLiteral = rightLiteral !== undefined
                ? rightLiteral & 255 : undefined;
            const hiLiteral = rightLiteral !== undefined
                ? (rightLiteral >> 8) & 255
                : direct!.size === 2 ? undefined : 0;
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, needHigh && !byteOut),
                `; zp: R${reg} ${ast.txt} ${rightLiteral !== undefined ? rightLiteral : `zp ${direct!.address}`} into R${reg}${byteOut ? ", wrap modulo 256" : ""}`,
                ...byteOpAsm(`R${reg}`, lo, loLiteral),
                ...(byteOut
                    ? (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])
                    : needHigh ? byteOpAsm(`R${reg}+1`, hi, hiLiteral) : []),
            ];
        }
        if (leftLiteral !== undefined) {
            return [
                ...compileExprToZpRegister(ast.childs[1], reg, needHigh && !byteOut),
                `; zp: ${leftLiteral} ${ast.txt} R${reg} into R${reg}${byteOut ? ", wrap modulo 256" : ""}`,
                ...byteOpAsm(`R${reg}`, `#${leftLiteral & 255}`, leftLiteral & 255),
                ...(byteOut
                    ? (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])
                    : needHigh ? byteOpAsm(`R${reg}+1`,
                        `#${(leftLiteral >> 8) & 255}`,
                        (leftLiteral >> 8) & 255) : []),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, needHigh && !byteOut),
            ...compileExprToZpRegister(ast.childs[1], reg + 1, needHigh && !byteOut),
            `; zp: R${reg} ${ast.txt} R${reg + 1} into R${reg}${byteOut ? ", wrap modulo 256" : ""}`,
            `LDA R${reg}`,
            `${op} R${reg + 1}`,
            `STA R${reg}`,
            ...(byteOut
                ? (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])
                : needHigh ? [`LDA R${reg}+1`, `${op} R${reg + 1}+1`, `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "shl" || ast.type === "shr") {
        const byteOut = ast.out === "byte";
        const width = byteOut || ast.out === "sbyte" ? 8 : 16;
        const literal = zpLongConstant(ast.childs[1]);
        // The low byte of a shr result depends on the operand
        // high byte whenever the count can be nonzero, so the
        // operand loads both bytes even when the caller wants
        // only the low byte of the result. A shl low byte
        // depends on the operand low byte alone.
        // Byte-range operand shifted by a literal 3..7:
        // the high byte of a shl is the operand shifted
        // right 8-count, the low byte it shifted left
        // count, both through the accumulator; a shr
        // result is byte-range with a zero high byte.
        // At 8..15 the operand byte lands whole in the
        // high byte (shl, shifted the rest) or vanishes
        // (shr), so the head never zero-extends it into
        // a high byte the shift would only overwrite:
        // [table at i !n shl 8] is the row-table shape.
        const byteRangeShift = !byteOut && needHigh
            && literal !== undefined && literal >= 3 && literal < 16
            && zpExprProvablyByteRange(ast.childs[0]);
        const headNeedHigh = !byteRangeShift && !byteOut && (needHigh
            || (ast.type === "shr" && (literal === undefined
                || (literal > 0 && literal < width))));
        const head = compileExprToZpRegister(ast.childs[0], reg, headNeedHigh);
        const clearHigh = byteOut && needHigh ? ["LDA #0", `STA R${reg}+1`] : [];
        if (literal !== undefined) {
            if (literal >= width) {
                return [
                    ...head,
                    `; zp: R${reg} ${ast.txt} ${literal} is the defined 0 at ${byteOut ? "byte" : "number"} width`,
                    "LDA #0",
                    `STA R${reg}`,
                    ...(needHigh ? [`STA R${reg}+1`] : []),
                ];
            }
            const shiftAsm: Assembly = [];
            if (byteOut && literal === 7) {
                // Only the far bit survives: through the carry
                // instead of seven memory shifts.
                shiftAsm.push(`LDA R${reg}`,
                    ast.type === "shl" ? "LSR" : "ASL",
                    "LDA #0", ast.type === "shl" ? "ROR" : "ROL",
                    `STA R${reg}`);
            } else if (byteOut) {
                for (let i = 0; i < literal; i++) {
                    shiftAsm.push(ast.type === "shl" ? `ASL R${reg}` : `LSR R${reg}`);
                }
            } else if (byteRangeShift && ast.type === "shl" && literal >= 8) {
                shiftAsm.push(`LDA R${reg}`);
                for (let i = 8; i < literal; i++) shiftAsm.push("ASL");
                shiftAsm.push(`STA R${reg}+1`, "LDA #0", `STA R${reg}`);
            } else if (byteRangeShift && ast.type === "shr" && literal >= 8) {
                shiftAsm.push("LDA #0", `STA R${reg}`, `STA R${reg}+1`);
            } else if (byteRangeShift && ast.type === "shl") {
                shiftAsm.push(`LDA R${reg}`);
                for (let i = literal; i < 8; i++) shiftAsm.push("LSR");
                shiftAsm.push(`STA R${reg}+1`, `LDA R${reg}`);
                for (let i = 0; i < literal; i++) shiftAsm.push("ASL");
                shiftAsm.push(`STA R${reg}`);
            } else if (byteRangeShift) {
                shiftAsm.push(`LDA R${reg}`);
                for (let i = 0; i < literal; i++) shiftAsm.push("LSR");
                shiftAsm.push(`STA R${reg}`, "LDA #0", `STA R${reg}+1`);
            } else if (ast.type === "shl") {
                shiftAsm.push(...zpShiftLeftAsm(reg, literal));
            } else if ((ast.out === "snumber" || ast.out === "sbyte") && ast.type === "shr") {
                shiftAsm.push(...zpArithShiftRightAsm(reg, literal, needHigh));
            } else if (!needHigh && literal >= 1 && literal < 8) {
                // Only the low byte is wanted (a Byte cast
                // downstream): the high byte rides in A and
                // is never stored back dead.
                shiftAsm.push(`LDA R${reg}+1`);
                for (let i = 0; i < literal; i++) {
                    shiftAsm.push("LSR", `ROR R${reg}`);
                }
            } else {
                shiftAsm.push(...zpShiftRightAsm(reg, literal));
            }
            return [
                ...head,
                `; zp: R${reg} ${ast.txt} ${literal} in place${byteOut ? ", wrap modulo 256" : ""}`,
                ...shiftAsm,
                ...clearHigh,
            ];
        }
        const direct = zpDirectScalar(ast.childs[1]);
        const directLongCount = zpDirectLong(ast.childs[1]);
        const id = S.zpLabelIndex++;
        const loop = `zp_bit_shift_loop_${id}`;
        const done = `zp_bit_shift_done_${id}`;
        const zero = `zp_bit_shift_zero_${id}`;
        const oneShift = byteOut
            ? [ast.type === "shl" ? `ASL R${reg}` : `LSR R${reg}`]
            : ast.type === "shl"
                ? [`ASL R${reg}`, `ROL R${reg}+1`]
                : ast.out === "snumber" || ast.out === "sbyte"
                    ? [`LDA R${reg}+1`, "CMP #$80",
                        `ROR R${reg}+1`, `ROR R${reg}`]
                    : [`LSR R${reg}+1`, `ROR R${reg}`];
        const countAsm = directLongCount !== undefined
            ? [
                `LDA ${directLongCount.address + 3}`,
                `ORA ${directLongCount.address + 2}`,
                `ORA ${directLongCount.address + 1}`,
                `BNE ${zero}`,
                `LDA ${directLongCount.address}`,
            ]
            : direct !== undefined
            ? [
                ...(direct.size === 2 ? [`LDA ${direct.address + 1}`, `BNE ${zero}`] : []),
                `LDA ${direct.address}`,
            ]
            : zpIsWide32Type(ast.childs[1].out)
            ? [
                ...compileLongExpr(ast.childs[1], reg + 1),
                `LDA R${reg + 2}+1`,
                `ORA R${reg + 2}`,
                `ORA R${reg + 1}+1`,
                `BNE ${zero}`,
                `LDA R${reg + 1}`,
            ]
            : [
                ...compileExprToZpRegister(ast.childs[1], reg + 1, true),
                `LDA R${reg + 1}+1`,
                `BNE ${zero}`,
                `LDA R${reg + 1}`,
            ];
        return [
            ...head,
            ...countAsm,
            `; zp: R${reg} ${ast.txt} by variable count, count >= ${width} yields 0`,
            `CMP #${width}`,
            `BCS ${zero}`,
            "TAY",
            `BEQ ${done}`,
            `${loop}:`,
            ...oneShift,
            "DEY",
            `BNE ${loop}`,
            `JMP ${done}`,
            `${zero}:`,
            "LDA #0",
            `STA R${reg}`,
            ...(needHigh ? [`STA R${reg}+1`] : []),
            `${done}:`,
            ...clearHigh,
        ];
    }
    const mult = zpMultConstant(ast);
    if (mult !== undefined) {
        const { plan, operand } = mult;
        const head = compileExprToZpRegister(operand, reg);
        if (plan.k === 0) {
            return [
                ...head,
                `; zp: R${reg} * 0 into R${reg}`,
                "LDA #0",
                `STA R${reg}`,
                `STA R${reg}+1`,
            ];
        }
        if (plan.inPlaceShift !== undefined) {
            return [
                ...head,
                `; zp: R${reg} * ${plan.k} by shift left ${plan.inPlaceShift}, wrap modulo 65536`,
                ...zpShiftLeftAsm(reg, plan.inPlaceShift),
            ];
        }
        // An operand provably 0 or 1 (a byte shifted right seven
        // places, a band with 1, a bool) times a constant is a
        // select between 0 and the constant, not a shift/add
        // chain: the xtime carry term [[x shr 7] !n * 27] is
        // this shape, and the chain cost ~140 cycles for it.
        if (zpExprProvablyByteRange(operand) && zpByteMaxOf(operand) <= 1) {
            const id = S.zpLabelIndex++;
            return [
                ...head,
                `; zp: R${reg} * ${plan.k} with operand provably 0 or 1, select 0 or ${plan.k}`,
                `LDA R${reg}`,
                `BEQ zp_mult01_zero_${id}`,
                `LDA #${plan.k & 255}`,
                `STA R${reg}`,
                `LDA #${(plan.k >> 8) & 255}`,
                `STA R${reg}+1`,
                `JMP zp_mult01_done_${id}`,
                `zp_mult01_zero_${id}:`,
                "LDA #0",
                `STA R${reg}`,
                `STA R${reg}+1`,
                `zp_mult01_done_${id}:`,
            ];
        }
        // Shifted copy of the operand in R<reg+1>, accumulator in
        // R<reg>: each signed digit adds or subtracts the copy,
        // shifted progressively between digits, then the final
        // power-of-two factor shifts the accumulator.
        const asm: Assembly = [
            ...head,
            `; zp: R${reg} * ${plan.k} by shift/add/subtract chain, estimated ${plan.estimatedCycles} cycles, wrap modulo 65536`,
            `LDA R${reg}`,
            `STA R${reg + 1}`,
            `LDA R${reg}+1`,
            `STA R${reg + 1}+1`,
            "LDA #0",
            `STA R${reg}`,
            `STA R${reg}+1`,
        ];
        let currentShift = 0;
        for (const term of plan.terms) {
            asm.push(...zpShiftLeftAsm(reg + 1, term.shift - currentShift));
            currentShift = term.shift;
            asm.push(
                term.sign === 1 ? "CLC" : "SEC",
                `LDA R${reg}`,
                `${term.sign === 1 ? "ADC" : "SBC"} R${reg + 1}`,
                `STA R${reg}`,
                `LDA R${reg}+1`,
                `${term.sign === 1 ? "ADC" : "SBC"} R${reg + 1}+1`,
                `STA R${reg}+1`,
            );
        }
        asm.push(...zpShiftLeftAsm(reg, plan.finalShift));
        return asm;
    }
    if (ast.type === "at") {
        return [
            ...compileAtZp(ast, reg, `R${reg}`, `R${reg}+1`, needHigh),
            ...(needHigh && ast.out === "sbyte"
                ? [`LDA R${reg}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "peek") {
        const scanAccess = S.zpSeqCopyOffset === undefined
            ? S.zpScanAccesses?.get(ast) : undefined;
        if (scanAccess !== undefined) {
            return [
                `; zp: scan peek at (${scanAccess.pointer}),Y, LDA (${scanAccess.pointer}),Y`,
                "LDY #0",
                `LDA (${scanAccess.pointer}),Y`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        const seq = zpSeqPeek(ast);
        if (seq !== undefined) {
            return [
                `; zp: sequential peek ${seq.name}+${S.zpSeqCopyOffset} through zp pointer ${seq.address}`,
                `LDY #${S.zpSeqCopyOffset}`,
                `LDA (${seq.address}),Y`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        // A constant address peeks directly: LDA $0280 is
        // the whole read. This is what makes the VCS
        // joystick words (peek SWCHA, peek INPT4) cheap
        // enough to write plainly for a single check,
        // instead of the generic TOS-pointer sequence.
        const constantAddress = zpConstantLiteral(ast.childs[0]);
        if (constantAddress !== undefined && constantAddress <= 65535) {
            const address = constantAddress < 256
                ? `$${constantAddress.toString(16).toUpperCase().padStart(2, "0")}`
                : `$${constantAddress.toString(16).toUpperCase().padStart(4, "0")}`;
            return [
                `; zp: peek constant address ${address} directly`,
                `LDA ${address}`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        const pointerOffset = zpPointerOffset(ast.childs[0]);
        if (pointerOffset !== undefined) {
            return [
                `; zp: peek through zp pointer ${pointerOffset.address}+${pointerOffset.offset} as Y offset, no address add`,
                `LDY #${pointerOffset.offset}`,
                `LDA (${pointerOffset.address}),Y`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        const direct = zpDirectScalar(ast.childs[0]);
        if (direct !== undefined && direct.size === 2) {
            return [
                `; zp: peek through zp pointer ${direct.address}`,
                "LDY #0",
                `LDA (${direct.address}),Y`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg),
            `; zp: peek address in R${reg} through TOS pointer`,
            `LDA R${reg}`,
            "STA TOS",
            `LDA R${reg}+1`,
            "STA TOS+1",
            "LDY #0",
            "LDA (TOS),Y",
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "either" && ast.childs.length === 3) {
        // Value either, single-expression branches: the
        // condition branches at the destination register,
        // each branch evaluates into it. The register-need
        // proof admits only this shape.
        const id = S.zpLabelIndex++;
        const thenLabel = `zp_either_then_${id}`;
        const elseLabel = `zp_either_else_${id}`;
        const doneLabel = `zp_either_done_${id}`;
        const branchAsm = (token: Token): Assembly => {
            const parts = zpEitherBranchParts(token)!;
            const expr = parts.expr;
            const statementAsm = parts.statements.flatMap(statement =>
                compileNode(S.vocabulary, statement, S.compileTarget as Target));
            if (expr.out === "byte" || expr.out === "bool") {
                return [
                    ...statementAsm,
                    ...compileExprToZpRegister(expr, reg, false),
                    ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
                ];
            }
            return [...statementAsm, ...compileExprToZpRegister(expr, reg, needHigh)];
        };
        return [
            `; zp: value either into R${reg}`,
            ...compileZpBoolBranch(ast.childs[0], thenLabel, elseLabel,
                "body", reg),
            `${thenLabel}:`,
            ...branchAsm(ast.childs[1]),
            `JMP ${doneLabel}`,
            `${elseLabel}:`,
            ...branchAsm(ast.childs[2]),
            `${doneLabel}:`,
        ];
    }
    if (ast.type === "cast_bool" && !zpIsWide32Type(ast.childs[0].out)) {
        // Any nonzero byte at the operand width is true:
        // a Byte/Bool reads its low byte, Number/SNumber
        // both. The operand evaluates with its high byte
        // exactly when the width has one.
        const wide = ast.childs[0].out === "number"
            || ast.childs[0].out === "snumber" || ast.childs[0].out === "sbyte";
        const id = S.zpLabelIndex++;
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, wide),
            `; zp: R${reg} to bool, any nonzero byte`,
            `LDA R${reg}`,
            ...(wide ? [`ORA R${reg}+1`] : []),
            `BEQ zp_bool_zero_${id}`,
            "LDA #1",
            `zp_bool_zero_${id}:`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "cast_bool" && zpIsWide32Type(ast.childs[0].out)) {
        // Any nonzero byte of the Long pair is true.
        const bytes = zpLongRegBytes(reg);
        const id = S.zpLabelIndex++;
        return [
            ...compileLongExpr(ast.childs[0], reg),
            `; zp: Long R${reg}/R${reg + 1} to bool, any nonzero byte`,
            `LDA ${bytes[0]}`,
            `ORA ${bytes[1]}`,
            `ORA ${bytes[2]}`,
            `ORA ${bytes[3]}`,
            `BEQ zp_long_bool_zero_${id}`,
            "LDA #1",
            `zp_long_bool_zero_${id}:`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "cast_number") {
        if (zpIsWide32Type(ast.childs[0].out)) {
            // Truncate to the low 16 bits: they are already
            // the whole of R<reg>, bits 16..31 sit in the
            // pair's high register and are simply dropped.
            return [
                ...compileLongExpr(ast.childs[0], reg),
                `; zp: Long R${reg}/R${reg + 1} truncated to number in R${reg}`,
            ];
        }
        // Transparent: the register already holds the byte
        // zero-extended to 16 bits when the high byte is wanted.
        return compileExprToZpRegister(ast.childs[0], reg, needHigh);
    }
    if (ast.type === "cast_byte") {
        // Truncate to a byte, like the simulator's mask: only the
        // low byte of the operand matters, and the high byte is
        // cleared only when a consumer wants it.
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "div" || ast.type === "mod") {
        // Divmod CSE reuse: the matching operation on the same
        // operands already divided and stored this result,
        // provided that store took the register path (see
        // zpDivModCseAnalyseBlock).
        const divModReuse = S.zpDivModCseReuses.get(ast);
        if (divModReuse !== undefined && S.zpDivModCseEmitted.has(divModReuse.store)) {
            return [
                `; zp: divmod CSE reuse of ${ast.childs[0].txt} ${ast.type === "div" ? "/" : "%"} ${ast.childs[1].txt} from ${divModReuse.slot} into R${reg}`,
                `LDA ${divModReuse.slot}`,
                `STA R${reg}`,
                ...(needHigh ? [`LDA ${divModReuse.slot}+1`, `STA R${reg}+1`] : []),
            ];
        }
        if (ast.out === "snumber" || ast.out === "sbyte") {
            const pow2 = zpSignedPow2Divisor(ast.childs[1]);
            if (pow2 !== undefined) {
                // Power-of-two divisor, truncating toward
                // zero: a negative dividend takes the
                // 2^k - 1 bias before the arithmetic shift
                // (plain arithmetic shift would floor), a
                // negative divisor flips the quotient sign,
                // and the remainder is the masked magnitude
                // with the dividend's sign.
                const id = S.zpLabelIndex++;
                const head = compileExprToZpRegister(ast.childs[0], reg);
                if (ast.type === "mod") {
                    if (pow2.shift === 0) {
                        return [...head,
                            `; zp: R${reg} % ${pow2.negative ? -1 : 1} is 0`,
                            "LDA #0", `STA R${reg}`,
                            ...(needHigh ? [`STA R${reg}+1`] : [])];
                    }
                    const positive = `zp_smod_pos_${id}`;
                    const done = `zp_smod_done_${id}`;
                    return [...head,
                        `; zp: signed R${reg} % ${pow2.negative ? "-" : ""}${1 << pow2.shift} by mask and sign`,
                        `LDA R${reg}+1`, `BPL ${positive}`,
                        ...zpMaskAsm(reg, pow2.shift),
                        ...zpNegate16Asm(reg, needHigh),
                        `JMP ${done}`,
                        `${positive}:`,
                        ...zpMaskAsm(reg, pow2.shift),
                        `${done}:`];
                }
                if (pow2.shift === 0) {
                    return [...head,
                        `; zp: signed R${reg} / ${pow2.negative ? -1 : 1}`,
                        ...(pow2.negative
                            ? zpNegate16Asm(reg, needHigh) : [])];
                }
                const bias = (1 << pow2.shift) - 1;
                const noBias = `zp_sdiv_nobias_${id}`;
                return [...head,
                    `; zp: signed R${reg} / ${pow2.negative ? "-" : ""}${1 << pow2.shift} by bias and arithmetic shift`,
                    `LDA R${reg}+1`, `BPL ${noBias}`,
                    "CLC",
                    `LDA R${reg}`, `ADC #${bias & 255}`, `STA R${reg}`,
                    `LDA R${reg}+1`, `ADC #${(bias >> 8) & 255}`,
                    `STA R${reg}+1`,
                    `${noBias}:`,
                    ...zpArithShiftRightAsm(reg, pow2.shift, needHigh),
                    ...(pow2.negative
                        ? zpNegate16Asm(reg, needHigh) : [])];
            }
            // Generic signed division: absolute values
            // through the unsigned shift/subtract loop,
            // then the quotient negates when the operand
            // signs differ and the remainder when the
            // dividend is negative (truncation toward
            // zero, remainder takes the dividend's sign).
            // The packed signs ride in R<reg+4> (dividend
            // bit 7, divisor bit 6). Division by zero
            // keeps the classic result: quotient -1 (the
            // unsigned loop's 65535, never negated -- the
            // divisor test below) and remainder the
            // dividend (absolute value re-negated).
            // -32768 / -1 wraps to -32768: the absolute
            // quotient 32768 needs no negation.
            const id = S.zpLabelIndex++;
            const loop = `zp_sdiv_loop_${id}`;
            const skip = `zp_sdiv_skip_${id}`;
            const dividendPositive = `zp_sdiv_dpos_${id}`;
            const divisorPositive = `zp_sdiv_vpos_${id}`;
            const quotientDone = `zp_sdiv_qdone_${id}`;
            const remainderDone = `zp_sdiv_rdone_${id}`;
            const divModSlot = S.zpDivModCseStores.get(ast);
            if (divModSlot !== undefined) S.zpDivModCseEmitted.add(ast);
            const divModSave: Assembly = divModSlot === undefined ? [] : [
                `; zp: divmod CSE store of the ${ast.type === "div" ? "remainder" : "quotient"} into ${divModSlot}`,
                `LDA R${ast.type === "div" ? reg + 2 : reg}`,
                `STA ${divModSlot}`,
                `LDA R${ast.type === "div" ? reg + 2 : reg}+1`,
                `STA ${divModSlot}+1`,
            ];
            return [
                ...compileExprToZpRegister(ast.childs[0], reg),
                ...compileExprToZpRegister(ast.childs[1], reg + 1),
                `; zp: signed R${reg} ${ast.type === "div" ? "/" : "%"} R${reg + 1} by absolute values and unsigned shift/subtract`,
                `LDA R${reg}+1`, "AND #$80", `STA R${reg + 4}`,
                `LDA R${reg + 1}+1`, "AND #$80", "LSR",
                `EOR R${reg + 4}`, `STA R${reg + 4}`,
                `LDA R${reg}+1`, `BPL ${dividendPositive}`,
                ...zpNegate16Asm(reg),
                `${dividendPositive}:`,
                `LDA R${reg + 1}+1`, `BPL ${divisorPositive}`,
                ...zpNegate16Asm(reg + 1),
                `${divisorPositive}:`,
                "LDA #0",
                `STA R${reg + 2}`,
                `STA R${reg + 2}+1`,
                "LDY #16",
                `${loop}:`,
                `ASL R${reg}`,
                `ROL R${reg}+1`,
                `ROL R${reg + 2}`,
                `ROL R${reg + 2}+1`,
                `LDA R${reg + 2}`,
                "SEC",
                `SBC R${reg + 1}`,
                `STA R${reg + 3}`,
                `LDA R${reg + 2}+1`,
                `SBC R${reg + 1}+1`,
                `BCC ${skip}`,
                `STA R${reg + 2}+1`,
                `LDA R${reg + 3}`,
                `STA R${reg + 2}`,
                `INC R${reg}`,
                `${skip}:`,
                "DEY",
                `BNE ${loop}`,
                // Quotient sign: signs differ and the
                // divisor was not zero.
                `LDA R${reg + 1}`, `ORA R${reg + 1}+1`,
                `BEQ ${quotientDone}`,
                `LDA R${reg + 4}`, "ASL", `EOR R${reg + 4}`,
                `BPL ${quotientDone}`,
                ...zpNegate16Asm(reg),
                `${quotientDone}:`,
                // Remainder sign: the dividend's.
                `LDA R${reg + 4}`, `BPL ${remainderDone}`,
                ...zpNegate16Asm(reg + 2),
                `${remainderDone}:`,
                ...divModSave,
                ...(ast.type === "mod"
                    ? [
                        `; zp: remainder in R${reg + 2} is the result`,
                        `LDA R${reg + 2}`,
                        `STA R${reg}`,
                        ...(needHigh
                            ? [`LDA R${reg + 2}+1`, `STA R${reg}+1`] : []),
                    ] : []),
            ];
        }
        const shift = zpPow2DivisorShift(ast.childs[1]);
        if (shift === undefined) {
            // Generic unsigned division, the same shift/subtract
            // algorithm as DIV16WITHMOD, in registers: dividend
            // in R<reg> becomes the quotient, divisor in
            // R<reg+1>, remainder in R<reg+2>, trial subtraction
            // low byte in R<reg+3>. Division by zero matches the
            // classic routine: quotient 65535, remainder the
            // dividend.
            const id = S.zpLabelIndex++;
            const loop = `zp_div_loop_${id}`;
            const skip = `zp_div_skip_${id}`;
            // Divmod CSE store: a matching mod/div on the same
            // operands later in the block loads the other
            // result from the slot instead of dividing again.
            const divModSlot = S.zpDivModCseStores.get(ast);
            if (divModSlot !== undefined) S.zpDivModCseEmitted.add(ast);
            const divModSave: Assembly = divModSlot === undefined ? [] : [
                `; zp: divmod CSE store of the ${ast.type === "div" ? "remainder" : "quotient"} into ${divModSlot}`,
                `LDA R${ast.type === "div" ? reg + 2 : reg}`,
                `STA ${divModSlot}`,
                `LDA R${ast.type === "div" ? reg + 2 : reg}+1`,
                `STA ${divModSlot}+1`,
            ];
            return [
                ...compileExprToZpRegister(ast.childs[0], reg),
                ...compileExprToZpRegister(ast.childs[1], reg + 1),
                `; zp: R${reg} ${ast.type === "div" ? "/" : "%"} R${reg + 1} by shift/subtract, unsigned, no DIV16/MOD16`,
                "LDA #0",
                `STA R${reg + 2}`,
                `STA R${reg + 2}+1`,
                "LDY #16",
                `${loop}:`,
                `ASL R${reg}`,
                `ROL R${reg}+1`,
                `ROL R${reg + 2}`,
                `ROL R${reg + 2}+1`,
                `LDA R${reg + 2}`,
                "SEC",
                `SBC R${reg + 1}`,
                `STA R${reg + 3}`,
                `LDA R${reg + 2}+1`,
                `SBC R${reg + 1}+1`,
                `BCC ${skip}`,
                `STA R${reg + 2}+1`,
                `LDA R${reg + 3}`,
                `STA R${reg + 2}`,
                `INC R${reg}`,
                `${skip}:`,
                "DEY",
                `BNE ${loop}`,
                ...divModSave,
                ...(ast.type === "mod"
                    ? [
                        `; zp: remainder in R${reg + 2} is the result`,
                        `LDA R${reg + 2}`,
                        `STA R${reg}`,
                        ...(needHigh ? [`LDA R${reg + 2}+1`, `STA R${reg}+1`] : []),
                    ]
                    // A byte dividend gives a byte quotient:
                    // division by zero leaves 65535 in the
                    // register, so clear the high byte to
                    // leave 255 when a consumer wants it.
                    : (needHigh && ast.out === "byte"
                        ? ["LDA #0", `STA R${reg}+1`]
                        : [])),
            ];
        }
        if (zpIsByteExpr(ast.childs[0])) {
            // Byte dividend: shift/mask the low byte alone. The
            // high byte is already zero and stays zero.
            const byteAsm: Assembly = ast.type === "mod"
                ? (shift === 0 ? ["LDA #0", `STA R${reg}`]
                    : shift >= 8 ? []
                    : [`LDA R${reg}`, `AND #${(1 << shift) - 1}`, `STA R${reg}`])
                : (shift === 0 ? []
                    : shift >= 8 ? ["LDA #0", `STA R${reg}`]
                    : Array.from({ length: shift }, () => `LSR R${reg}`));
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, false),
                `; zp: byte R${reg} ${ast.type === "div" ? "/" : "%"} ${1 << shift} by ${ast.type === "div" ? "shift right" : "mask"}, no DIV16/MOD16`,
                ...byteAsm,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg),
            `; zp: R${reg} ${ast.type === "div" ? "/" : "%"} ${1 << shift} by ${ast.type === "div" ? "shift right" : "mask"}, no DIV16/MOD16`,
            ...(ast.type === "div" ? zpShiftRightAsm(reg, shift) : zpMaskAsm(reg, shift)),
        ];
    }
    if (ast.type === "mult") {
        // Generic unsigned multiplication, low 16 bits, by
        // shift/add with early termination: the multiplier
        // byte rides in the accumulator (LSR is two cycles and
        // its zero flag is the termination test), the product
        // low byte accumulates in Y, the high byte in
        // R<reg+2>+1, and R<reg+2> saves the remaining
        // multiplier across an add. X is preserved: counted
        // loops keep their index there. A constant operand
        // with a cheap chain took the zpMultConstant path
        // above instead.
        //
        // The zero-bit loop is ASL/ROL/LSR/BCC, fifteen
        // cycles, and the loop ends as soon as the remaining
        // multiplier reaches zero, so small multipliers cost
        // in proportion to their highest set bit, not a fixed
        // eight or sixteen iterations. Multiplier zero and
        // one are immediate.
        //
        // Narrowed form: when an operand's high byte is zero
        // only its low byte is multiplied through (the
        // multiplicand may be any 16-bit value; the product
        // is exact modulo 65536, so a byte-range number times
        // a number keeps its number result, up to 255*65535
        // wrapping as before). A provably byte-range right
        // operand selects the short form at compile time, a
        // provably byte-range left operand swaps the
        // registers first (evaluation order is untouched:
        // both operands are already evaluated), and otherwise
        // both high bytes are tested at runtime, swapping
        // when only the left one is zero.
        //
        // Full form: two byte phases. The low phase shifts a
        // sentinel one into the multiplier's bit 7 (SEC/ROR),
        // so the loop runs exactly until the sentinel falls
        // out, leaving the multiplicand shifted left eight
        // for the high phase even when the low byte's own
        // bits ran out early. A zero low byte aligns the
        // multiplicand by a byte move instead.
        const cseReuseSlot = S.zpMultCseReuses.get(ast);
        if (cseReuseSlot !== undefined) {
            return [
                `; zp: CSE reuse of ${ast.childs[0].txt} * ${ast.childs[1].txt} from ${cseReuseSlot} into R${reg}`,
                `LDA ${cseReuseSlot}`,
                `STA R${reg}`,
                ...(needHigh ? [`LDA ${cseReuseSlot}+1`, `STA R${reg}+1`] : []),
            ];
        }
        const cseStoreSlot = S.zpMultCseStores.get(ast);
        const rightByte = zpExprProvablyByteRange(ast.childs[1]);
        const leftByte = !rightByte && zpExprProvablyByteRange(ast.childs[0]);
        const id = S.zpLabelIndex++;
        const m = `R${reg}`;
        const mh = `R${reg}+1`;
        const n = `R${reg + 1}`;
        const nh = `R${reg + 1}+1`;
        const tmp = `R${reg + 2}`;
        const acch = `R${reg + 2}+1`;
        // The product lands in R<reg> itself. The high byte
        // is written when a consumer wants it or a CSE store
        // needs the full product.
        const writeHigh = needHigh || cseStoreSlot !== undefined
            || macTarget !== undefined;
        // Multiply-accumulate: the product accumulator starts
        // at the target slot's value, captured after both
        // operands are evaluated, and every exit writes the
        // sum back to the target instead of R<reg>. The
        // separate slot add after the multiply disappears.
        const destLo = m;
        const destHi = mh;
        const done = `zp_mul_done_${id}`;
        const swap = [
            `; zp: swap R${reg} and R${reg + 1} through R${reg + 2}, byte-range operand becomes the multiplier`,
            `LDA ${m}`,
            `STA ${tmp}`,
            `LDA ${mh}`,
            `STA ${acch}`,
            `LDA ${n}`,
            `STA ${m}`,
            `LDA ${nh}`,
            `STA ${mh}`,
            `LDA ${tmp}`,
            `STA ${n}`,
            `LDA ${acch}`,
            `STA ${nh}`,
        ];
        // One byte phase: A enters holding the multiplier
        // byte already shifted right once with the first bit
        // in carry, Y and acch hold the accumulator so far,
        // and the multiplicand in m/mh is at this phase's
        // alignment. firstSet shortcuts the accumulator to
        // the multiplicand, only valid when it starts at
        // zero. Exit paths jump to done with the product in
        // m/mh, or fall through at the end label with the
        // accumulator complete in Y/acch.
        const bytePhase = (tag: string, firstSet: boolean,
            endLabel: string): Assembly => {
            const shift = `zp_mul_${tag}shift_${id}`;
            const add = `zp_mul_${tag}add_${id}`;
            const firstEnd = `zp_mul_${tag}first_${id}`;
            const accDone = `zp_mul_${tag}acc_${id}`;
            const finalAdd = macTarget !== undefined
                ? [...macTarget.storeFinal(m, mh, acch), `JMP ${done}`]
                : [
                    "CLC",
                    "TYA",
                    `ADC ${m}`,
                    `STA ${destLo}`,
                    ...(writeHigh ? [
                        `LDA ${acch}`,
                        `ADC ${mh}`,
                        `STA ${destHi}`,
                    ] : []),
                    `JMP ${done}`,
                ];
            return [
                `BEQ ${firstEnd}`,
                `BCC ${shift}`,
                ...(firstSet ? [
                    `; zp: first multiplier bit set, accumulator starts as the multiplicand`,
                    `STA ${tmp}`,
                    `LDY ${m}`,
                    `LDA ${mh}`,
                    `STA ${acch}`,
                    `LDA ${tmp}`,
                    `JMP ${shift}`,
                ] : [`JMP ${add}`]),
                `${add}:`,
                `STA ${tmp}`,
                "CLC",
                "TYA",
                `ADC ${m}`,
                "TAY",
                `LDA ${acch}`,
                `ADC ${mh}`,
                `STA ${acch}`,
                `LDA ${tmp}`,
                `${shift}:`,
                `ASL ${m}`,
                `ROL ${mh}`,
                "LSR",
                `BCC ${shift}`,
                `BNE ${add}`,
                // Carry set with A zero: the last set bit, or
                // the sentinel in the full form's low phase.
                ...(endLabel === done ? finalAdd : [`JMP ${endLabel}`]),
                `${firstEnd}:`,
                `BCC ${accDone}`,
                // Multiplier byte was exactly one at this
                // alignment: one final add of the
                // multiplicand, unless the accumulator is
                // still zero and the multiplicand already is
                // the product.
                ...(firstSet ? [`JMP ${done}`] : finalAdd),
                `${accDone}:`,
                ...(macTarget !== undefined
                    ? macTarget.storeAcc(acch)
                    : [
                        `STY ${destLo}`,
                        ...(writeHigh ? [
                            `LDA ${acch}`,
                            `STA ${destHi}`,
                        ] : []),
                    ]),
                ...(endLabel === done ? [`JMP ${done}`] : [`JMP ${endLabel}`]),
            ];
        };
        const clearAcc = macTarget !== undefined
            ? macTarget.init(acch) : [
            "LDA #0",
            `STA ${acch}`,
            "LDY #0",
        ];
        const shortAsm: Assembly = [
            `; zp: byte-range multiplier in A, accumulator low in Y, early termination`,
            ...clearAcc,
            `LDA ${n}`,
            "LSR",
            ...bytePhase("s", macTarget === undefined, done),
        ];
        const phase2 = `zp_mul_phase2_${id}`;
        const align = `zp_mul_align_${id}`;
        const fullAsm: Assembly = [
            `; zp: full 16x16 in two byte phases, sentinel low phase, early termination`,
            ...clearAcc,
            `LDA ${n}`,
            `BEQ ${align}`,
            "SEC",
            "ROR",
            ...bytePhase("l", macTarget === undefined, phase2),
            `${align}:`,
            `; zp: multiplier low byte zero, multiplicand shifted left eight by byte move`,
            `LDA ${m}`,
            `STA ${mh}`,
            "LDA #0",
            `STA ${m}`,
            `${phase2}:`,
            `LDA ${nh}`,
            "LSR",
            ...bytePhase("h", false, done),
        ];
        // Byte-range left operand: evaluate it straight
        // into the multiplier register R<reg+1> and the
        // right operand into R<reg>, skipping the register
        // swap, when the right operand fits one register
        // (its evaluation cannot clobber R<reg+1> then).
        // Evaluation order is untouched: left first.
        const evalSwapped = leftByte
            && zpExprRegistersNeeded(ast.childs[1]) === 1;
        const formSelect = rightByte
            ? [`; zp: multiplier provably byte-range, short form`, ...shortAsm]
            : leftByte
            ? evalSwapped
                ? [`; zp: byte-range left operand evaluated into multiplier register, short form`, ...shortAsm]
                : [...swap, `; zp: multiplicand provably byte-range, swapped, short form`, ...shortAsm]
            : [
                `; zp: short form when either operand's high byte is zero, full form otherwise`,
                `LDA ${nh}`,
                `BEQ zp_mul_short_${id}`,
                `LDA ${mh}`,
                `BNE zp_mul_full_${id}`,
                ...swap,
                `zp_mul_short_${id}:`,
                ...shortAsm,
                `zp_mul_full_${id}:`,
                ...fullAsm,
            ];
        return [
            // A byte-range operand needs no high byte
            // materialised: the short form reads only its
            // low byte, and the full form is unreachable
            // when either side is provably byte-range.
            ...(evalSwapped
                ? [
                    ...compileExprToZpRegister(ast.childs[0], reg + 1, false),
                    ...compileExprToZpRegister(ast.childs[1], reg),
                ]
                : [
                    ...compileExprToZpRegister(ast.childs[0], reg, !leftByte),
                    ...compileExprToZpRegister(ast.childs[1], reg + 1, !rightByte),
                ]),
            `; zp: R${reg} * R${reg + 1} by shift/add, low 16 bits, no MUL16`,
            ...formSelect,
            `${done}:`,
            // CSE store: the full product is in R<reg> itself,
            // whatever needHigh said.
            ...(cseStoreSlot !== undefined ? [
                `; zp: CSE store of ${ast.childs[0].txt} * ${ast.childs[1].txt} into ${cseStoreSlot}`,
                `LDA ${m}`,
                `STA ${cseStoreSlot}`,
                `LDA ${mh}`,
                `STA ${cseStoreSlot}+1`,
            ] : []),
        ];
    }
    if (ast.type === "minus") {
        const literalRight = zpConstantLiteral(ast.childs[1]);
        if (literalRight !== undefined) {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg,
                    ast.out === "byte" ? false : needHigh),
                ...zpImmediateSubAsm(reg, literalRight, needHigh, ast.out === "byte"),
            ];
        }
        const literalLeft = zpConstantLiteral(ast.childs[0]);
        if (literalLeft !== undefined) {
            // Literal minus expression: SBC the register from
            // the immediate, byte by byte.
            const lo = literalLeft & 255;
            const hi = (literalLeft >> 8) & 255;
            return [
                ...compileExprToZpRegister(ast.childs[1], reg,
                    ast.out === "byte" ? false : needHigh),
                `; zp ${ast.out === "byte" ? "byte " : ""}subtract R${reg} from immediate ${ast.out === "byte" ? lo : literalLeft} into R${reg}`,
                "SEC",
                `LDA #${lo}`,
                `SBC R${reg}`,
                `STA R${reg}`,
                ...(ast.out === "byte"
                    ? (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])
                    : (needHigh ? [`LDA #${hi}`, `SBC R${reg}+1`, `STA R${reg}+1`] : [])),
            ];
        }
        const direct = zpDirectScalar(ast.childs[1]);
        if (direct !== undefined && ast.out === "byte") {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, false),
                `; zp byte subtract zp ${direct.address} from R${reg} into R${reg}, wrap modulo 256`,
                "SEC",
                `LDA R${reg}`,
                `SBC ${direct.address}`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        if (direct !== undefined) {
            if (direct.size === 1 && needHigh) {
                const done = `zp_sub_byte_${S.zpLabelIndex++}`;
                return [
                    ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                    `; zp subtract byte zp ${direct.address} from R${reg} into R${reg}, borrow branch to high byte`,
                    "SEC",
                    `LDA R${reg}`,
                    `SBC ${direct.address}`,
                    `STA R${reg}`,
                    `BCS ${done}`,
                    `DEC R${reg}+1`,
                    `${done}:`,
                ];
            }
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                `; zp subtract zp ${direct.address} from R${reg} into R${reg}`,
                "SEC",
                `LDA R${reg}`,
                `SBC ${direct.address}`,
                `STA R${reg}`,
                ...(needHigh ? [`LDA R${reg}+1`, `SBC ${direct.size === 2 ? direct.address + 1 : "#0"}`, `STA R${reg}+1`] : []),
            ];
        }
        if (ast.out === "byte") {
            // Byte minus byte is a byte, wrapping modulo 256:
            // subtract the low bytes only.
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, false),
                ...compileExprToZpRegister(ast.childs[1], reg + 1, false),
                `; zp byte subtract R${reg + 1} from R${reg} into R${reg}, wrap modulo 256`,
                "SEC",
                `LDA R${reg}`,
                `SBC R${reg + 1}`,
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        if (needHigh && zpExprProvablyByteRange(ast.childs[1])) {
            const done = `zp_sub_byte_${S.zpLabelIndex++}`;
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                ...compileExprToZpRegister(ast.childs[1], reg + 1, false),
                `; zp subtract byte-range R${reg + 1} from R${reg} into R${reg}, borrow branch to high byte`,
                "SEC",
                `LDA R${reg}`,
                `SBC R${reg + 1}`,
                `STA R${reg}`,
                `BCS ${done}`,
                `DEC R${reg}+1`,
                `${done}:`,
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
            ...compileExprToZpRegister(ast.childs[1], reg + 1, needHigh),
            `; zp subtract R${reg + 1} from R${reg} into R${reg}`,
            "SEC",
            `LDA R${reg}`,
            `SBC R${reg + 1}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA R${reg}+1`, `SBC R${reg + 1}+1`, `STA R${reg}+1`] : []),
        ];
    }
    // plus: left operand in R<reg>, right operand in R<reg+1>,
    // result back in R<reg>. No data stack involved. Byte plus
    // byte is a byte, wrapping modulo 256: add the low bytes and
    // clear the high byte, no promotion to number. A literal
    // operand on either side is an immediate add in place; the
    // literal has no side effect, so evaluating the other side
    // first preserves the original order observably.
    // Doubled operand x + x: one shift instead of a load into
    // R<reg> plus a full add of the same slot back into it.
    // Both operands must be the same plain scalar slot (inline
    // redirects already resolved by zpScalarVariable), so the
    // value is read once and wrap semantics are the add's
    // exactly: ASL/ROL is multiplication by two modulo 2^16,
    // ASL alone modulo 256 for a byte.
    const doubledLeft = zpScalarVariable(zpUnwrapExpr(ast.childs[0]));
    const doubledRight = zpScalarVariable(zpUnwrapExpr(ast.childs[1]));
    if (doubledLeft !== undefined && doubledRight !== undefined
        && doubledLeft.address === doubledRight.address
        && doubledLeft.size === doubledRight.size
        && !zpIsXIndex(zpUnwrapExpr(ast.childs[0]))
        && (((ast.out === "number" || ast.out === "sbyte" || ast.out === "snumber")
                && doubledLeft.size === 2)
            || (ast.out === "byte" && doubledLeft.size === 1))) {
        if (ast.out === "byte") {
            return [
                `; zp byte doubled operand at ${doubledLeft.address} by shift into R${reg}, wrap modulo 256`,
                `LDA ${doubledLeft.address}`,
                "ASL",
                `STA R${reg}`,
                ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
            ];
        }
        return [
            `; zp doubled operand at ${doubledLeft.address} by shift into R${reg}, wrap modulo 65536`,
            `LDA ${doubledLeft.address}`,
            "ASL",
            `STA R${reg}`,
            ...(needHigh
                ? [`LDA ${doubledLeft.address + 1}`, "ROL", `STA R${reg}+1`]
                : []),
        ];
    }
    // [b !n shl 8] + [b !n shl 6] for one Byte b: lo is
    // b shl 6, hi is b + (b shr 2), no second register or
    // 16-bit add. The 320-byte row stride is the shape.
    if (ast.out === "number") {
        const shiftByte = (token: Token, shift: number) => {
            const node = zpUnwrapExpr(token);
            if (node.type !== "shl" || node.childs.length !== 2
                || zpConstantLiteral(node.childs[1]) !== shift) return undefined;
            const cast = zpUnwrapExpr(node.childs[0]);
            if (cast.type !== "cast_number" || cast.childs.length !== 1) return undefined;
            const variable = zpScalarVariable(zpUnwrapExpr(cast.childs[0]));
            return variable?.size === 1 ? variable : undefined;
        };
        const hiVar = shiftByte(ast.childs[0], 8) ?? shiftByte(ast.childs[1], 8);
        const loVar = shiftByte(ast.childs[0], 6) ?? shiftByte(ast.childs[1], 6);
        if (hiVar !== undefined && loVar !== undefined
            && hiVar.address === loVar.address) {
            return [
                `; zp add byte shl8 plus byte shl6 fused into R${reg}`,
                ...(needHigh ? [
                    `LDA ${hiVar.address}`, "LSR", "LSR", "CLC",
                    `ADC ${hiVar.address}`, `STA R${reg}+1`,
                ] : []),
                `LDA ${hiVar.address}`,
                "ASL", "ASL", "ASL", "ASL", "ASL", "ASL",
                `STA R${reg}`,
            ];
        }
    }
    const literalPlusRight = zpConstantLiteral(ast.childs[1]);
    if (literalPlusRight !== undefined) {
        return [
            ...compileExprToZpRegister(ast.childs[0], reg,
                ast.out === "byte" ? false : needHigh),
            ...zpImmediateAddAsm(reg, literalPlusRight, needHigh, ast.out === "byte"),
        ];
    }
    const literalPlusLeft = zpConstantLiteral(ast.childs[0]);
    if (literalPlusLeft !== undefined) {
        return [
            ...compileExprToZpRegister(ast.childs[1], reg,
                ast.out === "byte" ? false : needHigh),
            ...zpImmediateAddAsm(reg, literalPlusLeft, needHigh, ast.out === "byte"),
        ];
    }
    // [b !n shl 8] + byte-range: the sum is the two bytes
    // side by side, no addition at all -- hi byte straight
    // into R0+1, low byte into R0. Both sides pure with an
    // accumulator form (the row-table hi/lo pair is the
    // shape); accumulator forms may scratch R0, which is
    // the low target and still unwritten at that point.
    if (reg === 0 && needHigh && ast.out === "number") {
        const shifted = zpShiftedNarrowOperand(ast.childs[0], "cast_number");
        if (shifted !== undefined && shifted.width === 1
            && shifted.byteOffset === 1
            && zpExprProvablyByteRange(ast.childs[1])
            && zpIsPureExpr(shifted.inner) && zpIsPureExpr(ast.childs[1])) {
            const hiAsm = compileByteExprToAccumulator(shifted.inner);
            const loAsm = compileByteExprToAccumulator(ast.childs[1]);
            if (hiAsm !== undefined && loAsm !== undefined) {
                return [
                    `; zp add shifted byte plus byte-range into R0, bytes side by side, no addition`,
                    ...hiAsm,
                    "STA R0+1",
                    ...loAsm,
                    "STA R0",
                ];
            }
        }
    }
    // Right operand [x band literal] on a direct scalar:
    // mask in the accumulator and add straight into
    // R<reg>, no R<reg+1> materialisation of the masked
    // value. [ux band 0xfff8] and [uy band 7] in an
    // address chain are the shape; a byte-range mask
    // takes the carry branch for the high byte.
    if (ast.out === "number" && needHigh) {
        const rightBand = zpUnwrapExpr(ast.childs[1]);
        if (rightBand.type === "band" && rightBand.childs.length === 2) {
            const mask = zpConstantLiteral(rightBand.childs[1]);
            const source = zpDirectScalar(rightBand.childs[0]);
            if (mask !== undefined && source !== undefined) {
                const head = compileExprToZpRegister(ast.childs[0], reg, needHigh);
                if (mask < 256) {
                    const done = `zp_add_byte_${S.zpLabelIndex++}`;
                    return [
                        ...head,
                        `; zp add R${reg} plus [zp ${source.address} band ${mask}] into R${reg}, carry branch to high byte`,
                        `LDA ${source.address}`,
                        `AND #${mask}`,
                        "CLC",
                        `ADC R${reg}`,
                        `STA R${reg}`,
                        `BCC ${done}`,
                        `INC R${reg}+1`,
                        `${done}:`,
                    ];
                }
                return [
                    ...head,
                    `; zp add R${reg} plus [zp ${source.address} band ${mask}] into R${reg}`,
                    `LDA ${source.address}`,
                    ...((mask & 255) === 255 ? [] : [`AND #${mask & 255}`]),
                    "CLC",
                    `ADC R${reg}`,
                    `STA R${reg}`,
                    source.size === 2
                        ? `LDA ${source.address + 1}`
                        : "LDA #0",
                    ...(((mask >> 8) & 255) === 255
                        ? [] : [`AND #${(mask >> 8) & 255}`]),
                    `ADC R${reg}+1`,
                    `STA R${reg}+1`,
                ];
            }
        }
    }
    const directPlus = zpDirectScalar(ast.childs[1]);
    if (directPlus !== undefined && ast.out === "byte") {
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            `; zp byte add R${reg} plus zp ${directPlus.address} into R${reg}, wrap modulo 256`,
            "CLC",
            `LDA R${reg}`,
            `ADC ${directPlus.address}`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (directPlus !== undefined) {
        if (directPlus.size === 1 && needHigh) {
            const done = `zp_add_byte_${S.zpLabelIndex++}`;
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
                `; zp add R${reg} plus byte zp ${directPlus.address} into R${reg}, carry branch to high byte`,
                "CLC",
                `LDA R${reg}`,
                `ADC ${directPlus.address}`,
                `STA R${reg}`,
                `BCC ${done}`,
                `INC R${reg}+1`,
                `${done}:`,
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
            `; zp add R${reg} plus zp ${directPlus.address} into R${reg}`,
            "CLC",
            `LDA R${reg}`,
            `ADC ${directPlus.address}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA R${reg}+1`, `ADC ${directPlus.size === 2 ? directPlus.address + 1 : "#0"}`, `STA R${reg}+1`] : []),
        ];
    }
    if (ast.out === "byte") {
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            ...compileExprToZpRegister(ast.childs[1], reg + 1, false),
            `; zp byte add R${reg} plus R${reg + 1} into R${reg}, wrap modulo 256`,
            "CLC",
            `LDA R${reg}`,
            `ADC R${reg + 1}`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
        ];
    }
    if (needHigh && zpExprProvablyByteRange(ast.childs[1])) {
        const done = `zp_add_byte_${S.zpLabelIndex++}`;
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
            ...compileExprToZpRegister(ast.childs[1], reg + 1, false),
            `; zp add R${reg} plus byte-range R${reg + 1} into R${reg}, carry branch to high byte`,
            "CLC",
            `LDA R${reg}`,
            `ADC R${reg + 1}`,
            `STA R${reg}`,
            `BCC ${done}`,
            `INC R${reg}+1`,
            `${done}:`,
        ];
    }
    return [
        ...compileExprToZpRegister(ast.childs[0], reg, needHigh),
        ...compileExprToZpRegister(ast.childs[1], reg + 1, needHigh),
        `; zp add R${reg} plus R${reg + 1} into R${reg}`,
        "CLC",
        `LDA R${reg}`,
        `ADC R${reg + 1}`,
        `STA R${reg}`,
        ...(needHigh ? [`LDA R${reg}+1`, `ADC R${reg + 1}+1`, `STA R${reg}+1`] : []),
    ];
}

// Byte expression evaluated straight into the accumulator, for
// consumers that store A immediately (byte assignment, poke and
// change values): no STA R0 / LDA R0 round trip. Supported
// shapes: literal, scalar variable, byte-indexed at on a byte
// array, peek through a hot pointer, and byte plus/minus whose
// right operand is a variable or literal. Anything else returns
// undefined and the caller uses the register path. Evaluation
// order matches compileExprToZpRegister: left operand first,
// right operand read after it.
// Y setup for a byte index that preserves A: a direct byte
// variable, or that variable plus a small literal (LDY/INY,
// wrapping in Y exactly as byte addition wraps). The
// computed-index form through the accumulator (LDA/CLC/ADC/
// TAY) clobbers A, so a value already in A cannot use it;
// this form can, which is what lets a change with a
// base+literal index keep its accumulator value.
export function zpByteIndexYSetup(indexToken: Token): Assembly | undefined {
    if (!zpIsByteExpr(indexToken)) return undefined;
    const direct = zpDirectScalar(indexToken);
    if (direct !== undefined) return [`LDY ${direct.address}`];
    const index = zpUnwrapExpr(indexToken);
    if (index.type === "plus" && index.childs.length === 2) {
        for (const [varSide, litSide] of [[0, 1], [1, 0]] as const) {
            const variable = zpIsByteExpr(index.childs[varSide])
                ? zpDirectScalar(index.childs[varSide]) : undefined;
            const offset = zpConstantLiteral(index.childs[litSide]);
            if (variable !== undefined && offset !== undefined
                && offset >= 1 && offset <= 4) {
                return [`LDY ${variable.address}`,
                    ...Array.from({ length: offset }, () => "INY")];
            }
        }
    }
    return undefined;
}

// Y setup for a static byte element index that preserves A:
// literal, direct byte variable, or direct byte variable plus
// a small literal (LDY/INY). Returns the absolute operand.
export function zpStaticElementOperand(right: Token, array: { defToken: Token, address: number }):
    { setup: Assembly, operand: string } | undefined {
    if (zpDerivedIndex(right, { address: array.address, elementSize: 1 }) !== undefined) return undefined;
    const entry = S.zpStaticByDef.get(array.defToken);
    if (entry === undefined || entry.slotAddress !== array.address) return undefined;
    const literal = zpConstantLiteral(right.childs[1]);
    if (literal !== undefined && literal < entry.length) {
        return { setup: [], operand: `${entry.label}+${literal}` };
    }
    const direct = zpIsByteExpr(right.childs[1])
        ? zpDirectScalar(right.childs[1]) : undefined;
    if (direct !== undefined) {
        return { setup: [`LDY ${direct.address}`], operand: `${entry.label},Y` };
    }
    const index = zpUnwrapExpr(right.childs[1]);
    if (index.type === "plus" && index.childs.length === 2) {
        for (const [varSide, litSide] of [[0, 1], [1, 0]] as const) {
            const variable = zpIsByteExpr(index.childs[varSide])
                ? zpDirectScalar(index.childs[varSide]) : undefined;
            const offset = zpConstantLiteral(index.childs[litSide]);
            if (variable !== undefined && offset !== undefined
                && offset >= 1 && offset <= 4) {
                return {
                    setup: [`LDY ${variable.address}`,
                        ...Array.from({ length: offset }, () => "INY")],
                    operand: `${entry.label},Y`,
                };
            }
        }
    }
    return undefined;
}

export function compileByteExprToAccumulator(ast: Token): Assembly | undefined {
    const substituted = S.zpSingleUseSubstitutions.get(ast);
    if (substituted !== undefined) {
        return compileByteExprToAccumulator(substituted);
    }
    let token = ast;
    while ((token.type === "block" || token.type === "group" || token.type === "cast_byte")
        && token.childs.length === 1) {
        token = token.childs[0];
    }
    if (token.type === "literal" && (token.out === "byte" || token.out === "bool")) {
        const number = token.out === "bool" ? (token.txt === "true" ? 1 : 0) : getNumberFromLiteral(token.txt);
        return [`LDA #${number & 255}`];
    }
    const variable = zpScalarVariable(token);
    if (variable !== undefined && variable.size === 1) {
        if (zpIsForeachValue(token)) {
            // Fused foreach element binder: load straight
            // from the source cursor (see zpForeachValue).
            const value = S.zpForeachValue!;
            if (S.zpSeqPageY) {
                return [
                    `; zp: foreach element ${value.name} from source cursor (${value.pointer}),Y into accumulator`,
                    `LDA (${value.pointer}),Y`,
                ];
            }
            if (S.zpSeqAbsoluteY && value.staticLabel !== undefined) {
                return [
                    `; zp: foreach element ${value.name} from static source ${value.staticLabel}+${S.zpSeqCopyOffset! * value.elementSize},Y into accumulator`,
                    `LDA ${value.staticLabel}+${S.zpSeqCopyOffset! * value.elementSize},Y`,
                ];
            }
            return [
                `; zp: foreach element ${value.name} from source cursor (${value.pointer})+${S.zpSeqCopyOffset} into accumulator`,
                `LDY #${S.zpSeqCopyOffset! * value.elementSize}`,
                `LDA (${value.pointer}),Y`,
            ];
        }
        return zpIsXIndex(token) ? ["TXA"] : [`LDA ${variable.address}`];
    }
    if (token.type === "at" && token.childs.length === 2
        && S.zpStridedAccesses?.has(token)) {
        // Byte consumer: the element's low byte, which is
        // also a number element's truncation to byte.
        const stridedPointer = S.zpStridedAccesses.get(token)!.pointer;
        return [
            `; zp: ${token.childs[0].txt} strided element into accumulator, LDA (${stridedPointer}),Y`,
            ...(S.zpStridedYZero ? [] : ["LDY #0"]),
            `LDA (${stridedPointer}),Y`,
        ];
    }
    if (token.type === "at" && token.childs.length === 2
        && (zpIsByteExpr(token.childs[1]) || zpExprProvablyByteRange(token.childs[1]))) {
        const array = zpArrayVariable(token.childs[0]);
        if (array === undefined || array.elementSize !== 1) return undefined;
        const scanAccess = S.zpSeqCopyOffset === undefined ? S.zpScanAccesses?.get(token) : undefined;
        if (scanAccess !== undefined) {
            return [
                `; zp: ${token.childs[0].txt} scan element into accumulator, LDA (${scanAccess.pointer}),Y`,
                "LDY #0",
                `LDA (${scanAccess.pointer}),Y`,
            ];
        }
        const seqAccess = zpSeqArrayAccess(token);
        if (seqAccess !== undefined) {
            if (S.zpSeqPageY) {
                return [
                    `; zp: ${seqAccess.seq.name} page sequential element into accumulator, LDA (${seqAccess.seq.pointer}),Y`,
                    `LDA (${seqAccess.seq.pointer}),Y`,
                ];
            }
            if (S.zpSeqAbsoluteY && seqAccess.seq.staticLabel !== undefined) {
                // Y holds the byte offset: never reload it.
                return [
                    `; zp: ${seqAccess.seq.name} static sequential element into accumulator, LDA ${seqAccess.seq.staticLabel}+${seqAccess.offset},Y`,
                    `LDA ${seqAccess.seq.staticLabel}+${seqAccess.offset},Y`,
                ];
            }
            return [
                `; zp: ${seqAccess.seq.name} sequential element into accumulator, LDA (${seqAccess.seq.pointer}),Y`,
                `LDY #${seqAccess.offset}`,
                `LDA (${seqAccess.seq.pointer}),Y`,
            ];
        }
        // Static byte array: absolute addressing, no base
        // reload (literal, direct byte, X, computed index).
        const staticEntry = zpDerivedIndex(token, array) === undefined
            ? S.zpStaticByDef.get(array.defToken) : undefined;
        if (staticEntry !== undefined && staticEntry.slotAddress === array.address) {
            const label = staticEntry.label;
            const literalIndex = zpConstantLiteral(token.childs[1]);
            if (literalIndex !== undefined && literalIndex < staticEntry.length) {
                return [
                    `; zp: ${token.childs[0].txt} static element at literal index ${literalIndex} into accumulator, LDA absolute`,
                    `LDA ${label}+${literalIndex}`,
                ];
            }
            const directIndex = zpIsByteExpr(token.childs[1])
                ? zpDirectScalar(token.childs[1]) : undefined;
            if (directIndex !== undefined) {
                return [
                    `; zp: ${token.childs[0].txt} static element at byte index into accumulator, LDA absolute,Y`,
                    `LDY ${directIndex.address}`,
                    `LDA ${label},Y`,
                ];
            }
            if (zpIsXIndex(token.childs[1])) {
                return [
                    `; zp: ${token.childs[0].txt} static element at X index into accumulator, LDA absolute,X`,
                    `LDA ${label},X`,
                ];
            }
            const ySetup = zpByteIndexYSetup(token.childs[1]);
            if (ySetup !== undefined) {
                return [
                    `; zp: ${token.childs[0].txt} static element at byte index plus literal into accumulator, LDA absolute,Y`,
                    ...ySetup,
                    `LDA ${label},Y`,
                ];
            }
            const indexAccumulator = compileByteExprToAccumulator(token.childs[1]);
            if (indexAccumulator !== undefined) {
                return [
                    `; zp: ${token.childs[0].txt} static element at computed byte index into accumulator, LDA absolute,Y`,
                    ...indexAccumulator,
                    "TAY",
                    `LDA ${label},Y`,
                ];
            }
            return undefined;
        }
        const derived = zpDerivedIndex(token, array);
        if (derived !== undefined) {
            const exprAccumulator = compileByteExprToAccumulator(derived.expr);
            return [
                ...(exprAccumulator !== undefined
                    ? [...exprAccumulator, "TAY"]
                    : [...compileExprToZpRegister(derived.expr, 0, false), "LDY R0"]),
                `; zp: ${token.childs[0].txt} at derived pointer (${derived.pointer}),Y into accumulator, invariant offset hoisted`,
                `LDA (${derived.pointer}),Y`,
            ];
        }
        const directIndex = zpDirectScalar(token.childs[1]);
        const indexInX = zpIsXIndex(token.childs[1]);
        const literalIndex = zpConstantLiteral(token.childs[1]);
        const pointer = zpCachedBasePointer(array);
        if (directIndex === undefined && literalIndex === undefined && !indexInX) {
            // Table lookup by a computed byte index, the
            // sbox at [state at k] shape: the index evaluates
            // into the accumulator, transfers to Y, and the
            // element loads through the cached base. Only a
            // cached base qualifies: loading TOS would clobber
            // the index in A. The index form may itself read
            // through a cached pointer; it is fully consumed
            // into A before TAY.
            if (pointer === "TOS") return undefined;
            const indexAccumulator = compileByteExprToAccumulator(token.childs[1]);
            if (indexAccumulator === undefined) return undefined;
            return [
                `; zp: ${token.childs[0].txt} at computed byte index into accumulator, LDA (${pointer}),Y`,
                ...indexAccumulator,
                "TAY",
                `LDA (${pointer}),Y`,
            ];
        }
        return [
            `; zp: ${token.childs[0].txt} at byte index into accumulator, LDA (${pointer}),Y`,
            ...zpByteIndexBaseAsm(0, array, directIndex?.address, indexInX).asm,
            ...(directIndex !== undefined || indexInX ? [] : [`LDY #${literalIndex! & 255}`]),
            `LDA (${pointer}),Y`,
        ];
    }
    if (token.type === "peek" && token.childs.length === 1) {
        const scanAccess = S.zpSeqCopyOffset === undefined
            ? S.zpScanAccesses?.get(token) : undefined;
        if (scanAccess !== undefined) {
            return [
                `; zp: scan peek into accumulator, LDA (${scanAccess.pointer}),Y`,
                "LDY #0",
                `LDA (${scanAccess.pointer}),Y`,
            ];
        }
        const seq = zpSeqPeek(token);
        if (seq !== undefined) {
            return [`LDY #${S.zpSeqCopyOffset}`, `LDA (${seq.address}),Y`];
        }
        const pointerOffset = zpPointerOffset(token.childs[0]);
        if (pointerOffset !== undefined) {
            return [
                `LDY #${pointerOffset.offset}`,
                `LDA (${pointerOffset.address}),Y`,
            ];
        }
        const direct = zpDirectScalar(token.childs[0]);
        if (direct === undefined || direct.size !== 2) return undefined;
        return ["LDY #0", `LDA (${direct.address}),Y`];
    }
    // Byte multiply by a power of two in the accumulator:
    // the low byte of x * 2^k is ASL k times, whether the
    // multiply itself is byte or number width truncated by
    // a cast_byte the unwrap above removed (the base: [c*4]!<
    // shape, where the register form materialised a 16-bit
    // product to keep one byte). The operand must have an
    // accumulator form; other constants keep the register
    // multiply plans.
    if (token.type === "mult" && token.childs.length === 2
        && (token.out === "byte" || token.out === "number"
            || token.out === "snumber")) {
        const constSide = zpConstantLiteral(token.childs[0]) !== undefined ? 0 : 1;
        const constant = zpConstantLiteral(token.childs[constSide]);
        if (constant !== undefined && constant > 0
            && Number.isInteger(Math.log2(constant))) {
            const operand = compileByteExprToAccumulator(token.childs[1 - constSide]);
            if (operand !== undefined) {
                const shift = Math.log2(constant);
                if (shift >= 8) return [...operand, "LDA #0"];
                return [
                    ...operand,
                    `; zp: byte multiply by ${constant} as ASL ${shift} in the accumulator`,
                    ...Array.from({ length: shift }, () => "ASL"),
                ];
            }
        }
        return undefined;
    }
    // Inlined byte call forwarded through the accumulator:
    // an expression-only inline body whose final expression
    // has an accumulator form compiles straight into A, with
    // no parameter-slot write and no R0 round trip. A
    // redirected parameter reads its argument variable or
    // literal directly; an unredirected parameter read
    // exactly once forwards its pure argument expression to
    // that read (single-assignment forwarding, the xtime
    // shape: the argument xor lands in A and ASL/EOR follow
    // immediately). Pure arguments and a pure final
    // expression keep evaluation order unobservable; a
    // parameter read more than once, a body with statements
    // or an impure argument keeps the register call form.
    if (token.type === "word" && (token.out === "byte" || token.out === "bool")) {
        const plan = S.zpInlineSites.get(token);
        if (plan !== undefined && plan.finalExpr !== undefined
            && !S.zpAccumulatorInlinePlans.has(plan)
            && plan.body.childs.every(child => isParameter(child)
                || child === plan.finalExpr
                || child.type === "inline" || child.type === "noinline")
            && token.childs.every(arg => zpIsPureExpr(arg))
            && zpIsPureExpr(plan.finalExpr)) {
            const paramTokens = plan.body.childs.filter(isParameter).reverse();
            const redirects = new Map<VarDefinitionValue, ZpInlineRedirect>();
            const substitutions: Array<[Token, Token]> = [];
            let ok = paramTokens.length === token.childs.length;
            for (let i = 0; ok && i < paramTokens.length; i++) {
                const paramDef = plan.body.context!
                    .varsDefinition[paramTokens[i].txt] as VarDefinitionValue;
                const redirect = plan.redirects[i];
                if (redirect !== undefined) {
                    redirects.set(paramDef, redirect);
                    continue;
                }
                const reads: Token[] = [];
                const visit = (t: Token) => {
                    if (t.type === "word" && t.childs.length === 0
                        && getWordDefinition(t.context, t.txt) === paramDef) {
                        reads.push(t);
                    }
                    for (const child of t.childs) visit(child);
                };
                visit(plan.finalExpr);
                // The xtime idiom reads its parameter twice
                // in the source ([x shl 1] bxor [[x shr 7]
                // * C]) but the fused accumulator form
                // evaluates it once, ASL carrying bit 7 into
                // the conditional EOR: forwarding the argument
                // to both reads still evaluates it once.
                const xtimeFused = (() => {
                    if (reads.length !== 2) return false;
                    const fin = zpUnwrapExpr(plan.finalExpr!);
                    if (fin.type !== "bxor" || fin.childs.length !== 2) return false;
                    const shl = zpUnwrapExpr(fin.childs[0]);
                    let mult = zpUnwrapExpr(fin.childs[1]);
                    if (mult.type === "cast_byte" && mult.childs.length === 1) {
                        mult = zpUnwrapExpr(mult.childs[0]);
                    }
                    if (shl.type !== "shl" || shl.childs.length !== 2
                        || zpConstantLiteral(shl.childs[1]) !== 1
                        || mult.type !== "mult" || mult.childs.length !== 2) {
                        return false;
                    }
                    const constSide = zpConstantLiteral(mult.childs[0]) !== undefined ? 0 : 1;
                    if (zpConstantLiteral(mult.childs[constSide]) === undefined) return false;
                    let shr = zpUnwrapExpr(mult.childs[1 - constSide]);
                    if (shr.type === "cast_number" && shr.childs.length === 1) {
                        shr = zpUnwrapExpr(shr.childs[0]);
                    }
                    return shr.type === "shr" && shr.childs.length === 2
                        && zpConstantLiteral(shr.childs[1]) === 7
                        && reads.includes(zpUnwrapExpr(shl.childs[0]))
                        && reads.includes(zpUnwrapExpr(shr.childs[0]));
                })();
                if (reads.length === 1 || xtimeFused) {
                    for (const read of reads) {
                        substitutions.push([read, token.childs[i]]);
                    }
                } else if (reads.length !== 0) {
                    ok = false;
                }
            }
            if (ok) {
                S.zpAccumulatorInlinePlans.add(plan);
                S.zpInlineStack.push({
                    endLabel: "", out: plan.signature.out,
                    redirects, needHigh: false,
                });
                for (const [read, arg] of substitutions) {
                    S.zpSingleUseSubstitutions.set(read, arg);
                }
                try {
                    const body = compileByteExprToAccumulator(plan.finalExpr);
                    if (body !== undefined) {
                        return [
                            `; zp: inline call ${token.txt} forwarded through the accumulator, argument into its single parameter read`,
                            ...body,
                        ];
                    }
                } finally {
                    for (const [read] of substitutions) {
                        S.zpSingleUseSubstitutions.delete(read);
                    }
                    S.zpInlineStack.pop();
                    S.zpAccumulatorInlinePlans.delete(plan);
                }
            }
        }
    }
    if ((token.type === "div" || token.type === "mod") && token.out === "byte"
        && token.childs.length === 2) {
        const shift = zpPow2DivisorShift(token.childs[1]);
        if (shift === undefined) return undefined;
        const left = compileByteExprToAccumulator(token.childs[0]);
        if (left === undefined) return undefined;
        if (token.type === "mod") {
            return shift === 0 ? ["LDA #0"]
                : shift >= 8 ? left
                : [...left, `AND #${(1 << shift) - 1}`];
        }
        return shift === 0 ? left
            : shift >= 8 ? ["LDA #0"]
            : [...left, ...Array.from({ length: shift }, () => "LSR")];
    }
    // Byte bitwise ops in the accumulator: band/bor/bxor with a
    // variable or literal right operand, bnot, and shl/shr by a
    // literal count. Found by the C-Bench-64 CRC ports, where
    // mix: crc band 128 went through R0 with two extra stores.
    if ((token.type === "band" || token.type === "bor" || token.type === "bxor")
        && token.out === "byte" && token.childs.length === 2) {
        // Carry-conditional xor, the GF(2^8) xtime idiom:
        // [e shl 1] bxor [[[e shr 7] !n * C] !<] is ASL with
        // the carry out of bit 7 selecting EOR #C. The source
        // evaluates e twice; the fused form once, so e must
        // be pure and both occurrences the same expression.
        if (token.type === "bxor") {
            const sameShape = (a: Token, b: Token): boolean => {
                const x = zpUnwrapExpr(a);
                const y = zpUnwrapExpr(b);
                return x.type === y.type && x.txt === y.txt
                    && x.childs.length === y.childs.length
                    && x.childs.every((child, i) => sameShape(child, y.childs[i]));
            };
            const shl = zpUnwrapExpr(token.childs[0]);
            let mult = zpUnwrapExpr(token.childs[1]);
            if (mult.type === "cast_byte" && mult.childs.length === 1) {
                mult = zpUnwrapExpr(mult.childs[0]);
            }
            if (shl.type === "shl" && shl.childs.length === 2
                && zpConstantLiteral(shl.childs[1]) === 1
                && mult.type === "mult" && mult.childs.length === 2) {
                const constSide = zpConstantLiteral(mult.childs[0]) !== undefined ? 0 : 1;
                const constant = zpConstantLiteral(mult.childs[constSide]);
                let shr = zpUnwrapExpr(mult.childs[1 - constSide]);
                if (shr.type === "cast_number" && shr.childs.length === 1) {
                    shr = zpUnwrapExpr(shr.childs[0]);
                }
                if (constant !== undefined && shr.type === "shr"
                    && shr.childs.length === 2
                    && zpConstantLiteral(shr.childs[1]) === 7
                    && zpIsPureExpr(shl.childs[0])
                    && sameShape(shl.childs[0], shr.childs[0])) {
                    const base = compileByteExprToAccumulator(shl.childs[0]);
                    if (base !== undefined) {
                        const id = S.zpLabelIndex++;
                        return [
                            ...base,
                            `; zp: xtime carry-conditional bxor #${constant & 255}, ASL/BCC/EOR`,
                            "ASL",
                            `BCC zp_xtime_done_${id}`,
                            `EOR #${constant & 255}`,
                            `zp_xtime_done_${id}:`,
                        ];
                    }
                }
            }
        }
        // Associative chain forwarding: band/bor/bxor are
        // associative at byte width, so a nested chain
        // [a bxor [b bxor c]] or [[a bxor b] bxor [c bxor d]]
        // evaluates leaf by leaf left to right in the
        // accumulator, each later leaf applied straight from
        // its slot, literal or element operand. This is the
        // value-forwarding form of the tmp/tm slot chains:
        // no intermediate register or slot round trip between
        // the leaves. Evaluation order of the leaves is the
        // source order; a leaf with no accumulator operand
        // form keeps the register path below.
        {
            const leaves: Token[] = [];
            const flatten = (t: Token): boolean => {
                const unwrapped = zpUnwrapExpr(t);
                if (unwrapped.type === token.type && unwrapped.out === "byte"
                    && unwrapped.childs.length === 2) {
                    return flatten(unwrapped.childs[0])
                        && flatten(unwrapped.childs[1]);
                }
                leaves.push(t);
                return true;
            };
            const opAsm = token.type === "band" ? "AND"
                : token.type === "bor" ? "ORA" : "EOR";
            if (flatten(token) && leaves.length >= 3) {
                const head = compileByteExprToAccumulator(leaves[0]);
                if (head !== undefined) {
                    const chain: Assembly = [
                        `; zp: byte ${token.type} chain of ${leaves.length} leaves forwarded through the accumulator`,
                        ...head,
                    ];
                    let ok = true;
                    for (const leaf of leaves.slice(1)) {
                        const leafVar = zpScalarVariable(leaf);
                        const leafLiteral = zpConstantLiteral(leaf);
                        if (leafVar !== undefined && leafVar.size === 1
                            && !zpIsXIndex(zpUnwrapExpr(leaf))) {
                            chain.push(`${opAsm} ${leafVar.address}`);
                            continue;
                        }
                        if (leafLiteral !== undefined) {
                            chain.push(`${opAsm} #${leafLiteral & 255}`);
                            continue;
                        }
                        const leafAt = zpUnwrapExpr(leaf);
                        const leafArray = leafAt.type === "at"
                            && leafAt.childs.length === 2
                            ? zpArrayVariable(leafAt.childs[0]) : undefined;
                        const staticElement = leafArray !== undefined
                            && leafArray.elementSize === 1
                            && S.zpSeqCopyOffset === undefined
                            ? zpStaticElementOperand(leafAt, leafArray)
                            : undefined;
                        if (staticElement !== undefined) {
                            chain.push(...staticElement.setup,
                                `${opAsm} ${staticElement.operand}`);
                            continue;
                        }
                        ok = false;
                        break;
                    }
                    if (ok) return chain;
                }
            }
        }
        const left = compileByteExprToAccumulator(token.childs[0]);
        if (left === undefined) return undefined;
        const rightVar = zpScalarVariable(token.childs[1]);
        const rightLiteral = zpConstantLiteral(token.childs[1]);
        const operand = rightVar !== undefined && rightVar.size === 1 && !zpIsXIndex(token.childs[1])
            ? `${rightVar.address}`
            : rightLiteral !== undefined ? `#${rightLiteral & 255}` : undefined;
        const op = token.type === "band" ? "AND" : token.type === "bor" ? "ORA" : "EOR";
        if (operand !== undefined) return [...left, `${op} ${operand}`];
        // Right operand is a byte array element through a
        // sequential, derived or cached base: AND/ORA/EOR
        // (base),Y directly, Y set from the index after the
        // left operand is in A (the plus/minus form below).
        // The AddRoundKey shape state bxor roundkey is this.
        const right = zpUnwrapExpr(token.childs[1]);
        if (right.type === "at" && right.childs.length === 2) {
            const array = zpArrayVariable(right.childs[0]);
            if (array !== undefined && array.elementSize === 1) {
                // A sequential access is already proven by its
                // plan whatever the index type (base + k with a
                // number base); the cached/derived forms below
                // still need a byte index for Y.
                const staticElement = S.zpSeqCopyOffset === undefined
                    ? zpStaticElementOperand(right, array) : undefined;
                if (staticElement !== undefined) {
                    return [...left, ...staticElement.setup,
                        `${op} ${staticElement.operand}`];
                }
                const seqAccess = zpSeqArrayAccess(right);
                if (seqAccess !== undefined) {
                    if (S.zpSeqAbsoluteY && seqAccess.seq.staticLabel !== undefined) {
                        return [
                            ...left,
                            `${op} ${seqAccess.seq.staticLabel}+${seqAccess.offset},Y`,
                        ];
                    }
                    return [
                        ...left,
                        `LDY #${seqAccess.offset}`,
                        `${op} (${seqAccess.seq.pointer}),Y`,
                    ];
                }
                if (zpIsByteExpr(right.childs[1])) {
                    const derived = zpDerivedIndex(right, array);
                    const pointer = derived?.pointer ?? zpCachedBasePointer(array);
                    if (pointer !== "TOS") {
                        const indexToken = derived?.expr ?? right.childs[1];
                        const directIndex = zpDirectScalar(indexToken);
                        const literalIndex = zpConstantLiteral(indexToken);
                        if (directIndex !== undefined || literalIndex !== undefined) {
                            return [
                                ...left,
                                directIndex !== undefined
                                    ? `LDY ${directIndex.address}` : `LDY #${literalIndex! & 255}`,
                                `${op} (${pointer}),Y`,
                            ];
                        }
                    }
                }
            }
        }
        return undefined;
    }
    if (token.type === "bnot" && token.out === "byte" && token.childs.length === 1) {
        const left = compileByteExprToAccumulator(token.childs[0]);
        if (left === undefined) return undefined;
        return [...left, "EOR #$FF"];
    }
    if ((token.type === "shl" || token.type === "shr")
        && token.out === "byte" && token.childs.length === 2) {
        const count = zpConstantLiteral(token.childs[1]);
        if (count === undefined) return undefined;
        const left = compileByteExprToAccumulator(token.childs[0]);
        if (left === undefined) return undefined;
        if (count >= 8) return [...left, "LDA #0"];
        const op = token.type === "shl" ? "ASL" : "LSR";
        return [...left, ...Array.from({ length: count }, () => op)];
    }
    if ((token.type === "plus" || token.type === "minus") && token.out === "byte"
        && token.childs.length === 2) {
        if (token.type === "plus") {
            const leftVar = zpScalarVariable(zpUnwrapExpr(token.childs[0]));
            const rightVar = zpScalarVariable(zpUnwrapExpr(token.childs[1]));
            if (leftVar !== undefined && rightVar !== undefined
                && leftVar.size === 1 && leftVar.address === rightVar.address
                && rightVar.size === 1
                && !zpIsXIndex(zpUnwrapExpr(token.childs[0]))) {
                return [`LDA ${leftVar.address}`, "ASL"];
            }
        }
        const left = compileByteExprToAccumulator(token.childs[0]);
        if (left === undefined) return undefined;
        const rightVar = zpScalarVariable(token.childs[1]);
        const rightLiteral = zpConstantLiteral(token.childs[1]);
        const operand = rightVar !== undefined && rightVar.size === 1 && !zpIsXIndex(token.childs[1])
            ? `${rightVar.address}`
            : rightLiteral !== undefined ? `#${rightLiteral & 255}` : undefined;
        if (operand !== undefined) {
            return [
                ...left,
                token.type === "plus" ? "CLC" : "SEC",
                `${token.type === "plus" ? "ADC" : "SBC"} ${operand}`,
            ];
        }
        // Right operand is a byte array element through a cached
        // or derived base: ADC/SBC (base),Y directly, Y set from
        // the index after the left operand is in A. The index
        // must load Y without touching A (direct zp variable or
        // literal; an X index would need TXA and clobber A).
        const right = zpUnwrapExpr(token.childs[1]);
        if (right.type === "at" && right.childs.length === 2 && zpIsByteExpr(right.childs[1])) {
            const array = zpArrayVariable(right.childs[0]);
            if (array !== undefined && array.elementSize === 1) {
                const seqAccess = zpSeqArrayAccess(right);
                if (seqAccess !== undefined) {
                    if (S.zpSeqAbsoluteY && seqAccess.seq.staticLabel !== undefined) {
                        return [
                            ...left,
                            token.type === "plus" ? "CLC" : "SEC",
                            `${token.type === "plus" ? "ADC" : "SBC"} ${seqAccess.seq.staticLabel}+${seqAccess.offset},Y`,
                        ];
                    }
                    return [
                        ...left,
                        token.type === "plus" ? "CLC" : "SEC",
                        `LDY #${seqAccess.offset}`,
                        `${token.type === "plus" ? "ADC" : "SBC"} (${seqAccess.seq.pointer}),Y`,
                    ];
                }
                const derived = zpDerivedIndex(right, array);
                const pointer = derived?.pointer ?? zpCachedBasePointer(array);
                if (pointer !== "TOS") {
                    const indexToken = derived?.expr ?? right.childs[1];
                    const directIndex = zpDirectScalar(indexToken);
                    const literalIndex = zpConstantLiteral(indexToken);
                    if (directIndex !== undefined || literalIndex !== undefined) {
                        return [
                            ...left,
                            token.type === "plus" ? "CLC" : "SEC",
                            directIndex !== undefined
                                ? `LDY ${directIndex.address}` : `LDY #${literalIndex! & 255}`,
                            `${token.type === "plus" ? "ADC" : "SBC"} (${pointer}),Y`,
                        ];
                    }
                }
            }
        }
        return undefined;
    }
    return undefined;
}


export function zpIsWide64Type(type: ValueType | undefined): boolean {
    return type === "2long" || type === "s2long";
}
export function zp64Variable(ast: Token): { address: number, size: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef?.type !== "value" || !zpIsWide64Type(varDef.internalType)) return undefined;
    if (ast.type === "word" && !zpIsWide64Type(ast.out)) return undefined;
    return { address: varDef.address, size: 8 };
}
export function zp64RegBytes(reg: number): string[] {
    return [0,1,2,3].flatMap(k => [`R${reg+k}`, `R${reg+k}+1`]);
}
// Exact constant bits of a literal/cast chain at its own
// type width, converted the classic way at each cast:
// signed sources sign-extend, unsigned zero-extend,
// narrowing keeps the low bits. A bare literal keeps its
// declared type reading, so the Number literal -5 is
// 65531 widened to a quad (comparisons do not adapt
// literals), while -5 !sn sign-extends from 16 bits and
// -1 !l zero-extends from 32.
export function zpIntegerConstantBits(ast: Token):
    { bits: bigint, width: number, signed: boolean } | undefined {
    const token = zpUnwrapExpr(ast);
    const widthOf = (t: ValueType | undefined) =>
        t === "byte" || t === "sbyte" || t === "bool" ? 8
        : t === "number" || t === "snumber" ? 16
        : t === "long" || t === "slong" ? 32
        : zpIsWide64Type(t) ? 64 : undefined;
    const signedOf = (t: ValueType | undefined) =>
        t === "sbyte" || t === "snumber" || t === "slong" || t === "s2long";
    if (token.type === "literal") {
        const width = widthOf(token.out);
        if (width === undefined) return undefined;
        try {
            const value = token.out === "bool"
                ? (token.txt === "true" ? 1n : 0n)
                : BigInt(token.txt.replace(/_/g, ""));
            return { bits: value & ((1n << BigInt(width)) - 1n),
                width, signed: signedOf(token.out) };
        } catch { return undefined; }
    }
    const castOut: Record<string, ValueType> = {
        cast_byte: "byte", cast_sbyte: "sbyte",
        cast_number: "number", cast_snumber: "snumber",
        cast_long: "long", cast_slong: "slong",
        cast_2long: "2long", cast_s2long: "s2long",
        cast_bool: "bool",
    };
    const out = castOut[token.type];
    if (out !== undefined && token.childs.length === 1) {
        const child = zpIntegerConstantBits(token.childs[0]);
        if (child === undefined) return undefined;
        const width = widthOf(out)!;
        let bits = child.bits;
        if (child.signed && width > child.width
            && (bits >> BigInt(child.width - 1)) !== 0n) {
            bits |= ((1n << BigInt(width)) - 1n)
                ^ ((1n << BigInt(child.width)) - 1n);
        }
        if (out === "bool") bits = bits === 0n ? 0n : 1n;
        return { bits: bits & ((1n << BigInt(width)) - 1n),
            width, signed: signedOf(out) };
    }
    return undefined;
}
export function zp64Constant(ast: Token): bigint | undefined {
    const token = zpUnwrapExpr(ast);
    if (!zpIsWide64Type(token.out)
        && token.type !== "cast_2long" && token.type !== "cast_s2long") {
        return undefined;
    }
    return zpIntegerConstantBits(token)?.bits;
}
// A narrower operand converted to the promoted quad type
// as a constant, when it is a literal/cast chain: the
// conversion reads the operand at its own type first.
export function zp64ConvertedConstant(ast: Token): bigint | undefined {
    const constant = zpIntegerConstantBits(ast);
    if (constant === undefined) return undefined;
    let bits = constant.bits;
    if (constant.signed && constant.width < 64
        && (bits >> BigInt(constant.width - 1)) !== 0n) {
        bits |= ((1n << 64n) - 1n)
            ^ ((1n << BigInt(constant.width)) - 1n);
    }
    return bits;
}
// Shift count constant at its own type reading: any
// value at/past 64 (a negative signed count reads huge)
// is the defined 0 result.
export function zp64ShiftCountConstant(ast: Token): bigint | undefined {
    return zpIntegerConstantBits(ast)?.bits;
}
// A shift count read straight from its variable slot,
// whatever its width: bytes above the low one prove the
// count at/past 64 (negative signed counts included).
export function zp64ShiftCountSlot(ast: Token): string[] | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "word" || token.childs.length !== 0
        || zpIsXIndex(token)) return undefined;
    const variable = zp64Variable(token) ?? zpLongVariable(token)
        ?? zpScalarVariable(token);
    if (variable === undefined) return undefined;
    return Array.from({ length: variable.size },
        (_, k) => `${variable.address + k}`);
}
export function zp64OperandNeeded(child: Token): number | undefined {
    return zpIsWide64Type(child.out) ? zp64RegistersNeeded(child)
        : zpIsWide32Type(child.out) ? zpLongRegistersNeeded(child)
        : zpExprRegistersNeeded(child);
}
export function zp64RegistersNeeded(ast: Token): number | undefined {
    const token = zpUnwrapExpr(ast);
    if (zp64Variable(token) !== undefined || zp64Constant(token) !== undefined) return 4;
    if ((token.type === "cast_2long" || token.type === "cast_s2long") && token.childs.length === 1) {
        const child = token.childs[0];
        const needed = zpIsWide64Type(child.out) ? zp64RegistersNeeded(child)
            : zpIsWide32Type(child.out) ? zpLongRegistersNeeded(child)
            : zpExprRegistersNeeded(child);
        return needed === undefined ? undefined : Math.max(4, needed);
    }
    if (["plus","minus","mult","div","mod","band","bor","bxor"].includes(token.type) && token.childs.length === 2) {
        // A bracketed operand carries out=never; dispatch
        // on the unwrapped expression's type.
        const operand = (child: Token) => zpIsWide64Type(zpUnwrapExpr(child).out) ? zp64RegistersNeeded(child)
            : zpIsWide32Type(zpUnwrapExpr(child).out) ? zpLongRegistersNeeded(child)
            : zpExprRegistersNeeded(child);
        const l = operand(token.childs[0]); const r = operand(token.childs[1]);
        return l === undefined || r === undefined ? undefined : Math.max(4, l, r);
    }
    if (token.type === "word") {
        const call = zpFunctionCall(token);
        if (call !== undefined && call.resultIsQuad) {
            return zpCallRegistersNeeded(token, call);
        }
        return undefined;
    }
    if ((token.type === "bnot" || token.type === "not") && token.childs.length === 1) {
        const needed = zp64OperandNeeded(token.childs[0]);
        return needed === undefined ? undefined : Math.max(4, needed);
    }
    if ((token.type === "shl" || token.type === "shr") && token.childs.length === 2) {
        const left = zp64OperandNeeded(token.childs[0]);
        if (left === undefined) return undefined;
        if (zp64ShiftCountConstant(token.childs[1]) !== undefined
            || zp64ShiftCountSlot(token.childs[1]) !== undefined) {
            return Math.max(4, left);
        }
        const count = zp64OperandNeeded(token.childs[1]);
        return count === undefined ? undefined : Math.max(4, left, count);
    }
    if (token.type === "either" && token.childs.length === 3) {
        const a = zpEitherBranchParts(token.childs[1]); const b = zpEitherBranchParts(token.childs[2]);
        if (a === undefined || b === undefined || a.statements.length || b.statements.length) return undefined;
        const c = zpBoolBranchRegistersNeeded(token.childs[0]);
        const l = zp64RegistersNeeded(a.expr); const r = zp64RegistersNeeded(b.expr);
        return c === undefined || l === undefined || r === undefined ? undefined : Math.max(4,c,l,r);
    }
    return undefined;
}
function zp64PushAsm(reg: number): Assembly {
    const out: Assembly = [];
    for (let k=3;k>=0;k--) out.push(`LDA R${reg+k}`, "STA TOS", `LDA R${reg+k}+1`, "STA TOS+1", "JSR PUSH16");
    return out;
}
function zp64PopAsm(reg: number): Assembly {
    const out: Assembly = [];
    for (let k=0;k<4;k++) out.push("JSR POP16", "LDA TOS", `STA R${reg+k}`, "LDA TOS+1", `STA R${reg+k}+1`);
    return out;
}
// Shift a quad in place by a literal count on eight byte
// references: bit shifts through the carry chain, then a
// byte move. Count at/past 64 is the defined 0, signed
// shr fills from the sign bit below that.
export function zp64ShiftAsm(bytes: string[], type: "shl" | "shr",
    count: number, signed = false): Assembly {
    if (count >= 64) return ["LDA #0", ...bytes.map(b => `STA ${b}`)];
    if (count === 0) return [];
    const byteShift = Math.floor(count / 8);
    const bitShift = count % 8;
    const asm: Assembly = [];
    for (let i = 0; i < bitShift; i++) {
        if (type === "shl") {
            asm.push(`ASL ${bytes[0]}`,
                ...bytes.slice(1).map(b => `ROL ${b}`));
        } else if (signed) {
            asm.push(`LDA ${bytes[7]}`, "CMP #$80",
                ...[...bytes].reverse().map(b => `ROR ${b}`));
        } else {
            asm.push(`LSR ${bytes[7]}`,
                ...[...bytes].reverse().slice(1).map(b => `ROR ${b}`));
        }
    }
    if (byteShift > 0) {
        if (type === "shl") {
            for (let k = 7; k >= byteShift; k--) {
                asm.push(`LDA ${bytes[k - byteShift]}`, `STA ${bytes[k]}`);
            }
            asm.push("LDA #0");
            for (let k = 0; k < byteShift; k++) asm.push(`STA ${bytes[k]}`);
        } else {
            for (let k = 0; k + byteShift < 8; k++) {
                asm.push(`LDA ${bytes[k + byteShift]}`, `STA ${bytes[k]}`);
            }
            if (signed) {
                asm.push(`LDA ${bytes[7]}`, "ASL", "LDA #0", "SBC #0", "EOR #$FF");
            } else asm.push("LDA #0");
            for (let k = 8 - byteShift; k < 8; k++) asm.push(`STA ${bytes[k]}`);
        }
    }
    return asm;
}
export function compile64Expr(ast: Token, reg: number): Assembly {
    const token = zpUnwrapExpr(ast);
    const bytes = zp64RegBytes(reg);
    const variable = zp64Variable(token);
    if (variable !== undefined) {
        return [`; zp: load 2Long ${token.txt} into R${reg}..R${reg+3}`,
            ...bytes.flatMap((b,k)=>[`LDA ${variable.address+k}`, `STA ${b}`])];
    }
    const constant = zp64Constant(token);
    if (constant !== undefined) {
        const out: Assembly = [`; zp: 2Long constant into R${reg}..R${reg+3}`];
        let loaded: number | undefined;
        for (let k=0;k<8;k++) {
            const byte = Number((constant >> BigInt(8*k)) & 255n);
            if (byte !== loaded) { out.push(`LDA #${byte}`); loaded = byte; }
            out.push(`STA ${bytes[k]}`);
        }
        return out;
    }
    const operandAsmAs = (child: Token, out: ValueType): Assembly =>
        zpIsWide64Type(child.out) ? compile64Expr(child, reg)
        : compile64Expr({ ...child,
            type: out === "s2long" ? "cast_s2long" : "cast_2long",
            childs: [child], out } as Token, reg);
    if ((token.type === "cast_2long" || token.type === "cast_s2long") && token.childs.length === 1) {
        const child = token.childs[0];
        if (zpIsWide64Type(child.out)) return compile64Expr(child, reg);
        if (zpIsWide32Type(child.out)) {
            const id = S.zpLabelIndex++;
            return [...compileLongExpr(child, reg),
                ...(child.out === "slong" ? [`LDA R${reg+1}+1`, `BMI zp64_neg_${id}`, "LDA #0", `JMP zp64_ext_${id}`, `zp64_neg_${id}:`, "LDA #255", `zp64_ext_${id}:`] : ["LDA #0"]),
                `STA R${reg+2}`, `STA R${reg+2}+1`, `STA R${reg+3}`, `STA R${reg+3}+1`];
        }
        const id = S.zpLabelIndex++;
        const signed = child.out === "snumber" || child.out === "sbyte";
        return [...compileExprToZpRegister(child, reg, true),
            ...(signed ? [`LDA R${reg}+1`, `BMI zp64_neg_${id}`, "LDA #0", `JMP zp64_ext_${id}`, `zp64_neg_${id}:`, "LDA #255", `zp64_ext_${id}:`] : ["LDA #0"]),
            `STA R${reg+1}`, `STA R${reg+1}+1`, `STA R${reg+2}`, `STA R${reg+2}+1`, `STA R${reg+3}`, `STA R${reg+3}+1`];
    }
    if (token.type === "word") {
        const call = zpFunctionCall(token);
        if (call !== undefined && call.resultIsQuad) {
            return compileZpCall(token, call, reg);
        }
        throw new Error(`compile64Expr unsupported call ${token.txt}`);
    }
    if ((token.type === "bnot" || token.type === "not") && token.childs.length === 1) {
        const head = operandAsmAs(token.childs[0], token.out!);
        if (token.type === "bnot") {
            return [...head,
                `; zp: bnot 2Long R${reg}..R${reg + 3} at 64-bit width`,
                ...bytes.flatMap(b => [`LDA ${b}`, "EOR #$FF", `STA ${b}`])];
        }
        // Postfix ! is 1 - x modulo 2^64, as classic computes.
        const asm: Assembly = [...head,
            `; zp: not 2Long R${reg}..R${reg + 3} as 1 - value, wrap modulo 2^64`,
            "SEC", "LDA #1", `SBC ${bytes[0]}`, `STA ${bytes[0]}`];
        for (let k = 1; k < 8; k++) {
            asm.push("LDA #0", `SBC ${bytes[k]}`, `STA ${bytes[k]}`);
        }
        return asm;
    }
    if ((token.type === "shl" || token.type === "shr") && token.childs.length === 2) {
        const signed = token.out === "s2long";
        const head = operandAsmAs(token.childs[0], token.out!);
        const countConstant = zp64ShiftCountConstant(token.childs[1]);
        if (countConstant !== undefined) {
            const count = countConstant >= 64n ? 64 : Number(countConstant);
            return [...head,
                `; zp: 2Long R${reg}..R${reg + 3} ${token.txt} ${countConstant} in place${count >= 64 ? ", the defined 0 at 64-bit width" : ""}`,
                ...zp64ShiftAsm(bytes, token.type, count, signed)];
        }
        const id = S.zpLabelIndex++;
        const loop = `zp64_shift_loop_${id}`;
        const done = `zp64_shift_done_${id}`;
        const zero = `zp64_shift_zero_${id}`;
        const oneShift = token.type === "shl"
            ? [`ASL ${bytes[0]}`, ...bytes.slice(1).map(b => `ROL ${b}`)]
            : signed
            ? [`LDA ${bytes[7]}`, "CMP #$80",
                ...[...bytes].reverse().map(b => `ROR ${b}`)]
            : [`LSR ${bytes[7]}`,
                ...[...bytes].reverse().slice(1).map(b => `ROR ${b}`)];
        const slot = zp64ShiftCountSlot(token.childs[1]);
        if (slot !== undefined) {
            // Count read from its slot after the value is in
            // registers: the classic evaluation order, and a
            // count naming the value variable itself still
            // reads the original slot.
            const high = slot.slice(1);
            return [...head,
                `; zp: 2Long R${reg}..R${reg + 3} ${token.txt} by slot count ${slot[0]}.., count >= 64 yields 0`,
                ...(high.length > 0
                    ? [`LDA ${high[0]}`,
                        ...high.slice(1).map(b => `ORA ${b}`),
                        `BNE ${zero}`] : []),
                `LDA ${slot[0]}`, "CMP #64", `BCS ${zero}`,
                "TAY", `BEQ ${done}`,
                `${loop}:`, ...oneShift, "DEY", `BNE ${loop}`,
                `JMP ${done}`,
                `${zero}:`, "LDA #0", ...bytes.map(b => `STA ${b}`),
                `${done}:`];
        }
        // General count: value staged on the data stack
        // while the count evaluates into the same quad
        // (converted unsigned, so a negative signed count
        // sign-extends and proves itself at/past 64), the
        // proven count or the 64 sentinel waits in Y across
        // the pop, which touches only A and X.
        const have = `zp64_shift_have_${id}`;
        return [...head, ...zp64PushAsm(reg),
            ...operandAsmAs(token.childs[1], "2long"),
            `; zp: 2Long shift count in R${reg}..R${reg + 3}, count >= 64 yields 0`,
            `LDA ${bytes[1]}`,
            ...bytes.slice(2).map(b => `ORA ${b}`),
            `BNE ${zero}`,
            `LDA ${bytes[0]}`, "CMP #64", `BCS ${zero}`,
            "TAY", `JMP ${have}`,
            `${zero}:`, "LDY #64",
            `${have}:`, ...zp64PopAsm(reg),
            "CPY #64", `BCS zp64_shift_clear_${id}`,
            "CPY #0", `BEQ ${done}`,
            `${loop}:`, ...oneShift, "DEY", `BNE ${loop}`,
            `JMP ${done}`,
            `zp64_shift_clear_${id}:`, "LDA #0",
            ...bytes.map(b => `STA ${b}`),
            `${done}:`];
    }
    if (token.type === "either" && token.childs.length === 3) {
        const id = S.zpLabelIndex++;
        return [`; zp: 2Long either into R${reg}..R${reg+3}`,
            ...compileZpBoolBranch(token.childs[0], `zp64_then_${id}`, `zp64_else_${id}`, "body", reg),
            `zp64_then_${id}:`, ...compile64Expr(zpEitherBranchParts(token.childs[1])!.expr, reg), `JMP zp64_done_${id}`,
            `zp64_else_${id}:`, ...compile64Expr(zpEitherBranchParts(token.childs[2])!.expr, reg), `zp64_done_${id}:`];
    }
    if (["plus","minus","mult","div","mod","band","bor","bxor"].includes(token.type) && token.childs.length === 2) {
        const operandAsm = (child: Token): Assembly =>
            operandAsmAs(child, token.out!);
        const helper = token.type === "plus" ? "ADD64" : token.type === "minus" ? "SUB64"
            : token.type === "mult" ? "MUL64"
            : token.type === "div" ? (token.out === "s2long" ? "SDIV64" : "DIV64")
            : token.type === "mod" ? (token.out === "s2long" ? "SMOD64" : "MOD64") : undefined;
        if (helper !== undefined) {
            return [`; zp: 2Long ${token.type} via shared ${helper}, operands staged on data stack`,
                ...operandAsm(token.childs[0]), ...zp64PushAsm(reg),
                ...operandAsm(token.childs[1]), ...zp64PushAsm(reg),
                `JSR ${helper}`, ...zp64PopAsm(reg)];
        }
        // Bitwise quad-quad: stage left on hardware stack bytes.
        const op = token.type === "band" ? "AND" : token.type === "bor" ? "ORA" : "EOR";
        return [`; zp: 2Long ${token.type} bytewise, left staged on hardware stack`,
            ...operandAsm(token.childs[0]),
            ...[...bytes].reverse().flatMap(b=>[`LDA ${b}`,"PHA"]),
            ...operandAsm(token.childs[1]),
            ...bytes.flatMap(b=>["PLA", `${op} ${b}`, `STA ${b}`])];
    }
    throw new Error(`compile64Expr unsupported ${token.type}`);
}

// Quad comparison: promotion to 64 bits, signed when
// either operand is signed (an unsigned quad operand
// reinterprets, a narrower signed operand sign-extends,
// a narrower unsigned operand zero-extends -- the
// convertClassicTopAsm reading, through the same cast
// wrapper the quad binary forms use). A direct right
// operand (constant, quad slot, unsigned Long/scalar
// slot zero-extended) compares three-way most
// significant byte first against the left quad in
// registers; any other right operand evaluates after
// the left is staged on the data stack, and one 64-bit
// subtraction decides less (carry unsigned, N xor V
// signed) with the OR of the difference bytes deciding
// equality. Two quads never need eight registers.
export function zp64CompareSigned(ast: Token): boolean | undefined {
    if (zpComparisonTruth(ast.type) === undefined
        || ast.childs.length !== 2) return undefined;
    const numeric = (t: ValueType | undefined) =>
        t === "byte" || t === "sbyte" || t === "bool"
        || t === "number" || t === "snumber"
        || t === "long" || t === "slong" || zpIsWide64Type(t);
    if (!numeric(ast.childs[0].out) || !numeric(ast.childs[1].out)) {
        return undefined;
    }
    if (!zpIsWide64Type(ast.childs[0].out)
        && !zpIsWide64Type(ast.childs[1].out)) return undefined;
    const signed = (t: ValueType | undefined) =>
        t === "sbyte" || t === "snumber" || t === "slong" || t === "s2long";
    return signed(ast.childs[0].out) || signed(ast.childs[1].out);
}
export function zp64DirectRefs(ast: Token): string[] | undefined {
    const constant = zp64ConvertedConstant(ast);
    if (constant !== undefined) {
        return Array.from({ length: 8 }, (_, k) =>
            `#${Number((constant >> BigInt(8 * k)) & 255n)}`);
    }
    const token = zpUnwrapExpr(ast);
    if (token.type !== "word" || token.childs.length !== 0
        || zpIsXIndex(token)) return undefined;
    const quad = zp64Variable(token);
    if (quad !== undefined) {
        return Array.from({ length: 8 }, (_, k) => `${quad.address + k}`);
    }
    if (token.out === "long") {
        const variable = zpLongVariable(token);
        if (variable !== undefined) {
            return [...Array.from({ length: 4 },
                (_, k) => `${variable.address + k}`),
                "#0", "#0", "#0", "#0"];
        }
    }
    if (token.out === "byte" || token.out === "bool"
        || token.out === "number") {
        const variable = zpScalarVariable(token);
        if (variable !== undefined) {
            return [`${variable.address}`,
                variable.size === 2 ? `${variable.address + 1}` : "#0",
                "#0", "#0", "#0", "#0", "#0", "#0"];
        }
    }
    return undefined;
}
export function zp64CompareRegistersNeeded(ast: Token): number | undefined {
    if (zp64CompareSigned(ast) === undefined) return undefined;
    const left = zp64OperandNeeded(ast.childs[0]);
    if (left === undefined) return undefined;
    if (zp64DirectRefs(ast.childs[1]) !== undefined) {
        return Math.max(4, left);
    }
    const right = zp64OperandNeeded(ast.childs[1]);
    return right === undefined ? undefined : Math.max(4, left, right);
}
function zp64CompareAsm(ast: Token, reg: number,
    outcomes: { less: Assembly, equal: Assembly, greater: Assembly },
    fallthrough?: "less" | "equal" | "greater"): Assembly {
    const signed = zp64CompareSigned(ast)!;
    const promoted: ValueType = signed ? "s2long" : "2long";
    const bytes = zp64RegBytes(reg);
    const id = S.zpLabelIndex++;
    const less = `zp64_cmp_less_${id}`;
    const equal = `zp64_cmp_equal_${id}`;
    const greater = `zp64_cmp_greater_${id}`;
    const operandAsm = (child: Token): Assembly =>
        zpIsWide64Type(child.out) ? compile64Expr(child, reg)
        : compile64Expr({ ...child,
            type: signed ? "cast_s2long" : "cast_2long",
            childs: [child], out: promoted } as Token, reg);
    const core: Assembly = [];
    const refs = zp64DirectRefs(ast.childs[1]);
    if (refs !== undefined) {
        core.push(...operandAsm(ast.childs[0]),
            `; zp: ${signed ? "signed" : "unsigned"} 64-bit three-way compare R${reg}..R${reg + 3} against ${refs[0]}.., select ${ast.type}`);
        for (let k = 7; k >= 0; k--) {
            if (signed && k === 7 && ast.type !== "eq") {
                if (refs[k].startsWith("#")) {
                    core.push(`LDA ${bytes[k]}`, "EOR #$80",
                        `CMP #${Number(refs[k].slice(1)) ^ 128}`,
                        `BCC ${less}`, `BNE ${greater}`);
                } else {
                    // Both sign bits flip: compare the flipped
                    // right byte against the flipped left byte
                    // in TOS, which swaps less and greater.
                    core.push(`LDA ${bytes[k]}`, "EOR #$80", "STA TOS",
                        `LDA ${refs[k]}`, "EOR #$80", "CMP TOS",
                        `BCC ${greater}`, `BNE ${less}`);
                }
            } else {
                core.push(`LDA ${bytes[k]}`, `CMP ${refs[k]}`,
                    `BCC ${less}`, `BNE ${greater}`);
            }
        }
        core.push(`JMP ${equal}`);
    } else {
        core.push(...operandAsm(ast.childs[0]), ...zp64PushAsm(reg),
            ...operandAsm(ast.childs[1]),
            `; zp: ${signed ? "signed" : "unsigned"} 64-bit subtraction compare, left staged on data stack, select ${ast.type}`,
            "LDA #0", "STA NOS", "SEC");
        for (let cell = 0; cell < 4; cell++) {
            core.push("JSR POP16");
            for (const half of [0, 1]) {
                const k = cell * 2 + half;
                core.push(`LDA ${half === 0 ? "TOS" : "TOS+1"}`,
                    `SBC ${bytes[k]}`);
                if (k === 7) {
                    // Keep the final difference byte in TOS:
                    // its sign with V is signed-less, and the
                    // ORA into NOS would overwrite it in A.
                    core.push("STA TOS", "ORA NOS", "STA NOS", "LDA TOS");
                } else {
                    core.push("ORA NOS", "STA NOS");
                }
            }
        }
        // Capture signed-less in TOS before LDA NOS
        // overwrites N; carry survives both for unsigned.
        // A holds the final difference byte again here.
        const noFlip = `zp64_cmp_sflip_${id}`;
        core.push(`BVC ${noFlip}`, "EOR #$80", `${noFlip}:`, "STA TOS",
            "LDA NOS", `BEQ ${equal}`,
            ...(signed ? ["LDA TOS", `BMI ${less}`] : [`BCC ${less}`]),
            `JMP ${greater}`);
    }
    const trampolines: Assembly = [];
    const order = (["equal", "less", "greater"] as const)
        .filter(outcome => outcome !== fallthrough);
    if (fallthrough !== undefined) order.push(fallthrough);
    const labels = { less, equal, greater };
    for (const outcome of order) {
        trampolines.push(`${labels[outcome]}:`, ...outcomes[outcome]);
    }
    return [...core, ...trampolines];
}
export function compile64CompareToBool(ast: Token, reg: number,
    needHigh = true): Assembly {
    const truth = zpComparisonTruth(ast.type)!;
    const id = S.zpLabelIndex++;
    const done = `zp64_cmp_done_${id}`;
    const outcome = (value: boolean): Assembly => [
        `LDA #${value ? 1 : 0}`, `JMP ${done}`];
    return [
        ...zp64CompareAsm(ast, reg, {
            less: outcome(truth.less),
            equal: outcome(truth.equal),
            greater: outcome(truth.greater),
        }),
        `${done}:`, `STA R${reg}`,
        ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
    ];
}
export function compile64CompareBranch(ast: Token, reg: number,
    negate: boolean, body: string, end: string,
    fallthrough: "body" | "end" = "body"): Assembly {
    const truth = zpComparisonTruth(ast.type)!;
    const target = (value: boolean) => (value !== negate) ? body : end;
    const fallthroughLabel = fallthrough === "body" ? body : end;
    const outcomes = {
        less: target(truth.less), equal: target(truth.equal),
        greater: target(truth.greater),
    };
    const fall = (["less", "equal", "greater"] as const)
        .find(outcome => outcomes[outcome] === fallthroughLabel);
    const jump = (outcome: "less" | "equal" | "greater"): Assembly =>
        outcome === fall ? [] : [`JMP ${outcomes[outcome]}`];
    return zp64CompareAsm(ast, reg, {
        less: jump("less"), equal: jump("equal"),
        greater: jump("greater"),
    }, fall);
}

export function compileEmitZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "emit" || ast.childs.length !== 1) return undefined;
    const needed = zpExprRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    return [
        "; zp-registers: emit byte register expression",
        ...compileExprToZpRegister(ast.childs[0], 0, false),
        "LDA R0",
        "JSR EMIT",
    ];
}

export function compilePrintZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "__prin") return undefined;
    if (ast.childs.length !== 2) return undefined;
    if (zpIsWide64Type(zpUnwrapExpr(ast.childs[0]).out)) {
        const needed = zp64RegistersNeeded(ast.childs[0]);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
        return [`; zp-registers: ${ast.txt} of a 2Long register expression`,
            ...compile64Expr(ast.childs[0], 0), ...zp64PushAsm(0),
            zpUnwrapExpr(ast.childs[0]).out === "s2long" ? "JSR PRINT_S2LONG" : "JSR PRINT_2LONG",
            ...(printModeOf(ast) >= 2 ? ["LDA #13", "JSR EMIT"] : [])];
    }
    // A narrow/bool/string result over a quad (compare,
    // cast down, !str) proves itself through the needed
    // checks below; anything unproven stays classic.
    const valueType = getReturnTypeOfAWord(ast.childs[0]);
    const mode = printModeOf(ast);
    const newLineAsm = mode >= 2 ? ["LDA #13", "JSR EMIT"] : [];
    if (valueType === "string") {
        const pairNeeded = zpPairExprRegistersNeeded(ast.childs[0]);
        if (pairNeeded === undefined || pairNeeded > ZP_REGISTER_COUNT) {
            return undefined;
        }
        return [
            `; zp-registers: ${ast.txt} of a string register expression, PRINT_STRING_REG entry`,
            ...compilePairExprToZpRegisters(ast.childs[0], 0),
            "LDA R0", "STA STACKACCESS",
            "LDA R0+1", "STA STACKACCESS+1",
            "LDA R1", "STA AUX",
            "LDA R1+1", "STA AUX+1",
            "JSR PRINT_STRING_REG",
            ...newLineAsm,
        ];
    }
    if (zpIsStructType(valueType) || zpIsPairType(valueType)) {
        // Composite print: value in registers, descriptor
        // and mode set here, interpreter entered past its
        // stack pops (PV_STRUCT_REG / PV_ARRAY_REG). The
        // JSR to the internal label roots the naked
        // interpreter body exactly as JSR PRINT_VALUE did,
        // so scalar-only programs still carry none of it.
        const isStruct = zpIsStructType(valueType);
        const needed = isStruct
            ? zpStructExprRegistersNeeded(ast.childs[0])
            : zpPairExprRegistersNeeded(ast.childs[0]);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) {
            return undefined;
        }
        const descriptor = printDescriptorFor(ast.context!, valueType!, "c64");
        // A composite mentioning SNumber (the only stage-1
        // type this path admits) goes through the
        // PRINT_VALUE2 twin, whose descriptor kinds know
        // the signed form, exactly as the classic site.
        const pv = typeContainsNewInteger(ast.context, valueType)
            ? "PV2" : "PV";
        return [
            `; zp-registers: ${ast.txt} mode ${mode} of ${humanReadableType(valueType!)} via descriptor ${descriptor}, register entry`,
            ...(isStruct
                ? compileStructExprToZpRegister(ast.childs[0], 0)
                : compilePairExprToZpRegisters(ast.childs[0], 0)),
            "LDA R0", `STA ${pv}_VAL`,
            "LDA R0+1", `STA ${pv}_VAL+1`,
            ...(isStruct ? [] : [
                "LDA R1", `STA ${pv}_LEN`,
                "LDA R1+1", `STA ${pv}_LEN+1`,
            ]),
            "LDA #0", `STA ${pv}_INDENT`,
            `LDA #${mode}`, `STA ${pv}_MODE`,
            `LDA #<${descriptor}`, `STA ${pv}_DESC`,
            `LDA #>${descriptor}`, `STA ${pv}_DESC+1`,
            isStruct ? `JSR ${pv}_STRUCT_REG` : `JSR ${pv}_ARRAY_REG`,
            ...newLineAsm,
        ];
    }
    const needed = zpExprRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    if (zpIsWide32Type(ast.childs[0].out)) {
        // Long print: the value evaluates into R0/R1, then
        // the pair is delivered to PRINT_LONG in the classic
        // stack convention it pops (high cell pushed first,
        // low cell on top), so the routine itself is shared
        // unchanged with the classic path.
        return [
            `; zp-registers: ${ast.txt} of a Long register expression, pair pushed high then low for PRINT_LONG`,
            ...compileLongExpr(ast.childs[0], 0),
            "LDA R1",
            "STA TOS",
            "LDA R1+1",
            "STA TOS+1",
            "JSR PUSH16",
            "LDA R0",
            "STA TOS",
            "LDA R0+1",
            "STA TOS+1",
            "JSR PUSH16",
            ast.childs[0].out === "slong" ? "JSR PRINT_SLONG" : "JSR PRINT_LONG",
            ...(printModeOf(ast) >= 2 ? ["LDA #13", "JSR EMIT"] : []),
        ];
    }
    const ret: Assembly = [
        `; zp-registers: ${ast.txt} of a register expression, no 16-bit stack`,
        ...compileExprToZpRegister(ast.childs[0], 0, ast.childs[0].out !== "bool"),
    ];
    if (ast.childs[0].out === "bool") {
        // Booleans print as Y/N, exactly like the classic path.
        const id = S.zpLabelIndex++;
        ret.push(
            "LDA R0",
            `BNE zp_print_true_${id}`,
            "LDA #78 ; 'N'",
            `JMP zp_print_bool_${id}`,
            `zp_print_true_${id}:`,
            "LDA #89 ; 'Y'",
            `zp_print_bool_${id}:`,
            "JSR EMIT",
        );
    } else if (ast.childs[0].out === "snumber" || ast.childs[0].out === "sbyte") {
        // PRINT_SNUMBER pops a classic stack cell, negates
        // in place when negative and falls into PRINT_INT:
        // push the register value as that cell, exactly
        // the Long print delivery.
        ret.push(
            "LDA R0",
            "STA TOS",
            "LDA R0+1",
            "STA TOS+1",
            "JSR PUSH16",
            "JSR PRINT_SNUMBER",
        );
    } else {
        ret.push(
            // PRINT_INT expects the value in STACKACCESS, which is TOS
            "LDA R0",
            "STA TOS",
            "LDA R0+1",
            "STA TOS+1",
            "JSR PRINT_INT",
        );
    }
    if (printModeOf(ast) >= 2) {
        ret.push("LDA #13");
        ret.push("JSR EMIT");
    }
    return ret;
}

// A narrow operand widened by a cast and shifted by a
// whole number of bytes: [peek ptr !l shl 24] into a Long
// slot, [b !n shl 8] into a Number slot, [n !l shl 16],
// and the unshifted cast form [b !l] (byte offset 0). The
// cast must come before the shift: an uncast Byte/Number
// shl keeps the narrow type and wraps there, so [b shl 8]
// is 0, not b in the high byte, and never matches. The
// inner expression keeps its own width (Byte/Bool one
// byte, Number two); bytes shifted past the slot top are
// truncated by the caller, exactly as the wide shift
// truncates them. This is the CRC per-byte shape
// crc: crc bxor [[peek ptr] !l shl 24], where only slot
// byte 3 changes.
export function zpShiftedNarrowOperand(
    other: Token,
    castType: "cast_long" | "cast_number",
): { inner: Token, width: number, byteOffset: number } | undefined {
    let token = zpUnwrapExpr(other);
    let byteOffset = 0;
    if (token.type === "shl" && token.childs.length === 2) {
        const count = zpLongConstant(token.childs[1]);
        if (count === undefined || count % 8 !== 0) return undefined;
        byteOffset = count / 8;
        token = zpUnwrapExpr(token.childs[0]);
    }
    if (token.type !== castType || token.childs.length !== 1) {
        return undefined;
    }
    const inner = token.childs[0];
    const innerOut = zpUnwrapExpr(inner).out;
    const width = innerOut === "byte" || innerOut === "bool" ? 1
        : innerOut === "number" ? 2 : undefined;
    if (width === undefined) return undefined;
    return { inner, width, byteOffset };
}

// A shifted narrow operand (see zpShiftedNarrowOperand)
// applied in place on a slot's bytes in a bxor/bor/plus:
// only the bytes the widened value reaches are touched,
// no wide materialisation and no zero-byte operations.
// The inner expression evaluates first (pure, so it reads
// the original slot), then any shift of the slot itself,
// then the byte op; a Byte inner that compiles into the
// accumulator operates straight from A when no slot shift
// follows (a byte-move shift loads through A), which is
// the peek form LDY #0 / LDA (ptr),Y / EOR slot+3 / STA
// slot+3. Plus carries through the bytes above the operand
// with the INC chain. Band never reaches here: its zero
// bytes would clear the rest of the slot.
export function zpShiftedNarrowSlotAsm(
    comment: string,
    type: TokenType,
    bytes: string[],
    shifted: { inner: Token, width: number, byteOffset: number },
    shiftFirst: Assembly,
): Assembly {
    const offset = shifted.byteOffset;
    const last = Math.min(bytes.length - 1,
        offset + shifted.width - 1);
    const op = type === "bxor" ? "EOR" : "ORA";
    const asm: Assembly = [comment];
    if (shifted.width === 1) {
        const accumulator = shiftFirst.length === 0
            ? compileByteExprToAccumulator(shifted.inner)
            : undefined;
        if (accumulator !== undefined) {
            asm.push(...accumulator, ...shiftFirst);
            if (type === "plus") {
                asm.push("CLC", `ADC ${bytes[offset]}`,
                    `STA ${bytes[offset]}`);
            } else {
                asm.push(`${op} ${bytes[offset]}`,
                    `STA ${bytes[offset]}`);
            }
        } else {
            asm.push(
                ...compileExprToZpRegister(shifted.inner, 0, false),
                ...shiftFirst);
            if (type === "plus") {
                asm.push("CLC", `LDA ${bytes[offset]}`, "ADC R0",
                    `STA ${bytes[offset]}`);
            } else {
                asm.push(`LDA ${bytes[offset]}`, `${op} R0`,
                    `STA ${bytes[offset]}`);
            }
        }
    } else {
        asm.push(
            ...compileExprToZpRegister(shifted.inner, 0, true),
            ...shiftFirst);
        if (type === "plus") asm.push("CLC");
        for (let k = offset; k <= last; k++) {
            const ref = k === offset ? "R0" : "R0+1";
            asm.push(`LDA ${bytes[k]}`,
                type === "plus" ? `ADC ${ref}` : `${op} ${ref}`,
                `STA ${bytes[k]}`);
        }
    }
    if (type === "plus" && last < bytes.length - 1) {
        const done = `zp_slot_carry_${S.zpLabelIndex++}`;
        asm.push(`BCC ${done}`);
        for (let k = last + 1; k < bytes.length; k++) {
            asm.push(`INC ${bytes[k]}`);
            if (k < bytes.length - 1) asm.push(`BNE ${done}`);
        }
        asm.push(`${done}:`);
    }
    return asm;
}

// Slot-direct self assignment: x: x + step, acc: acc + expr,
// m: m - step and the commutative/mirrored forms, computed in
// place on the variable slot instead of loading the variable
// into R0, adding there and storing back. The other operand is
// a literal, a plain scalar variable read straight from its
// slot, or a pure expression evaluated into R0 first -- pure,
// so evaluating it before the in-place update reads the same
// values the register form would (the target included: it is
// still untouched at that point). A byte-range other operand
// takes the carry/borrow branch for the high byte. Shared
// slots are safe by construction (the slot is the storage),
// except a shifted overlap with the other operand, which goes
// through R0 so both bytes are read before either is stored.
// The X loop index is excluded: its slot is stale while X
// holds it. Wrap semantics are the register form's exactly.
export function zpSlotDirectSelfAssign(
    ast: Token,
    variable: { address: number, size: number },
): Assembly | undefined {
    const expr = zpUnwrapExpr(ast.childs[0]);
    if ((expr.type !== "plus" && expr.type !== "minus"
        && expr.type !== "band" && expr.type !== "bor" && expr.type !== "bxor"
        && expr.type !== "shl" && expr.type !== "shr")
        || expr.childs.length !== 2) return undefined;
    if (variable.size === 2 && expr.out !== "number"
        && expr.out !== "snumber") return undefined;
    if (variable.size === 1 && expr.out !== "byte") return undefined;
    if (S.zpXIndex !== undefined && S.zpXIndex.address === variable.address) {
        return undefined;
    }
    // Never in place on the TOS/NOS/R0-R6 scratch area or the
    // ZPC cache slots: expression evaluation clobbers them.
    if ((variable.address + variable.size > 0x80 && variable.address < 0x94)
        || (variable.address + variable.size > 0xa3 && variable.address <= 0xaa)) {
        return undefined;
    }
    const isSelf = (token: Token): boolean => {
        const scalar = zpScalarVariable(zpUnwrapExpr(token));
        return scalar !== undefined && scalar.address === variable.address
            && scalar.size === variable.size;
    };
    // Bitwise self assignment: x: x bxor y, x: x shl 1 and
    // the commutative band/bor/bxor mirror, in place on the
    // slot. The other operand is a literal, a plain scalar
    // slot disjoint from the target, or a pure expression
    // evaluated into R0 first, exactly as for plus/minus.
    if (expr.type === "band" || expr.type === "bor" || expr.type === "bxor"
        || expr.type === "shl" || expr.type === "shr") {
        const target = variable.address;
        const width = variable.size === 1 ? 8 : 16;
        if (expr.type === "shl" || expr.type === "shr") {
            if (!isSelf(expr.childs[0])) return undefined;
            const count = expr.childs[1];
            const literal = zpConstantLiteral(count);
            const oneShift = variable.size === 1
                ? [expr.type === "shl" ? `ASL ${target}` : `LSR ${target}`]
                : expr.type === "shl"
                    ? [`ASL ${target}`, `ROL ${target + 1}`]
                    : expr.out === "snumber"
                        ? [`LDA ${target + 1}`, "CMP #$80",
                            `ROR ${target + 1}`, `ROR ${target}`]
                        : [`LSR ${target + 1}`, `ROR ${target}`];
            const comment = `; zp-registers: slot-direct ${ast.txt} ${expr.txt} in place at ${target}, no R0 round trip, no 16-bit stack`;
            if (literal !== undefined) {
                if (literal >= width) {
                    return [comment, "LDA #0", `STA ${target}`,
                        ...(variable.size === 2 ? [`STA ${target + 1}`] : [])];
                }
                const asm: Assembly = [comment];
                for (let i = 0; i < literal; i++) asm.push(...oneShift);
                return asm;
            }
            const scalar = zpScalarVariable(zpUnwrapExpr(count));
            let evalAsm: Assembly = [];
            let countLo: string;
            let countHi: string | undefined;
            if (scalar !== undefined && !zpIsXIndex(zpUnwrapExpr(count))
                && !(scalar.address < target + variable.size
                    && target < scalar.address + scalar.size)) {
                countLo = `${scalar.address}`;
                countHi = scalar.size === 2 ? `${scalar.address + 1}` : undefined;
            } else if (zpIsPureExpr(count)) {
                const needed = zpExprRegistersNeeded(count);
                if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
                evalAsm = compileExprToZpRegister(count, 0, true);
                countLo = "R0";
                countHi = "R0+1";
            } else {
                return undefined;
            }
            const id = S.zpLabelIndex++;
            const loop = `zp_slot_shift_loop_${id}`;
            const done = `zp_slot_shift_done_${id}`;
            const zero = `zp_slot_shift_zero_${id}`;
            return [
                comment,
                ...evalAsm,
                ...(countHi !== undefined ? [`LDA ${countHi}`, `BNE ${zero}`] : []),
                `LDA ${countLo}`,
                `CMP #${width}`,
                `BCS ${zero}`,
                "TAY",
                `BEQ ${done}`,
                `${loop}:`,
                ...oneShift,
                "DEY",
                `BNE ${loop}`,
                `JMP ${done}`,
                `${zero}:`,
                "LDA #0",
                `STA ${target}`,
                ...(variable.size === 2 ? [`STA ${target + 1}`] : []),
                `${done}:`,
            ];
        }
        // One operand [x shl/shr literal] (either side):
        // the last shift step fuses into the per-byte op
        // below, as in the Long slot form -- LDA byte,
        // ASL/ROL A, op, STA byte, carry threading through
        // A. A count of 0 is the plain self form; a count
        // past the width keeps the register path.
        let other: Token;
        let fusedShift: "shl" | "shr" | undefined;
        let preShift: Assembly = [];
        const shiftedSide = [0, 1].find(side => {
            const candidate = zpUnwrapExpr(expr.childs[side]);
            if ((candidate.type !== "shl" && candidate.type !== "shr")
                || candidate.childs.length !== 2
                || !isSelf(candidate.childs[0])) return false;
            const count = zpConstantLiteral(candidate.childs[1]);
            return count !== undefined && count < width;
        });
        if (shiftedSide !== undefined) {
            const shifted = zpUnwrapExpr(expr.childs[shiftedSide]);
            const count = zpConstantLiteral(shifted.childs[1])!;
            other = expr.childs[1 - shiftedSide];
            if (count >= 1) {
                fusedShift = shifted.type as "shl" | "shr";
                const oneShift = variable.size === 1
                    ? [fusedShift === "shl" ? `ASL ${target}` : `LSR ${target}`]
                    : fusedShift === "shl"
                        ? [`ASL ${target}`, `ROL ${target + 1}`]
                        : expr.out === "snumber"
                            ? [`LDA ${target + 1}`, "CMP #$80",
                                `ROR ${target + 1}`, `ROR ${target}`]
                            : [`LSR ${target + 1}`, `ROR ${target}`];
                for (let i = 1; i < count; i++) preShift.push(...oneShift);
            }
        } else if (isSelf(expr.childs[0])) other = expr.childs[1];
        else if (isSelf(expr.childs[1])) other = expr.childs[0];
        else return undefined;
        // Shifted narrow operand into a Number slot,
        // n: n bxor [b !n shl 8]: only the reached byte
        // is touched (see zpShiftedNarrowSlotAsm).
        if (variable.size === 2 && fusedShift === undefined
            && (expr.type === "bxor" || expr.type === "bor")) {
            const shifted = zpShiftedNarrowOperand(other, "cast_number");
            if (shifted !== undefined && shifted.byteOffset < 2
                && zpIsPureExpr(shifted.inner)) {
                return zpShiftedNarrowSlotAsm(
                    `; zp-registers: slot-direct ${ast.txt} ${expr.txt} in place at ${target}, no R0 round trip, no 16-bit stack`,
                    expr.type, [`${target}`, `${target + 1}`],
                    shifted, []);
            }
        }
        const op = expr.type === "band" ? "AND" : expr.type === "bor" ? "ORA" : "EOR";
        const literal = zpConstantLiteral(other);
        const scalar = zpScalarVariable(zpUnwrapExpr(other));
        let evalAsm: Assembly = [];
        let otherLo: string;
        let otherHi: string | undefined;
        if (literal !== undefined) {
            otherLo = `#${literal & 255}`;
            otherHi = `#${(literal >> 8) & 255}`;
        } else if (scalar !== undefined && !zpIsXIndex(zpUnwrapExpr(other))
            && !(scalar.address < target + variable.size
                && target < scalar.address + scalar.size)) {
            otherLo = `${scalar.address}`;
            otherHi = scalar.size === 2 ? `${scalar.address + 1}` : "#0";
        } else if (zpIsPureExpr(other)) {
            const needed = zpExprRegistersNeeded(other);
            if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
            evalAsm = compileExprToZpRegister(other, 0, variable.size === 2);
            otherLo = "R0";
            otherHi = "R0+1";
        } else {
            return undefined;
        }
        // Per byte, a literal identity (band 255, bor/bxor 0)
        // needs no operation and an annihilator (band 0,
        // bor 255) is a plain load, as in the register form;
        // a byte scalar widened to number has a literal zero
        // high byte.
        const byteOpAsm = (byteTarget: number, operand: string,
            literalByte: number | undefined): Assembly => {
            if (literalByte !== undefined) {
                const identity = expr.type === "band"
                    ? literalByte === 255 : literalByte === 0;
                if (identity) return [];
                const annihilator = expr.type === "band"
                    ? literalByte === 0
                    : expr.type === "bor" && literalByte === 255;
                if (annihilator) {
                    return [`LDA #${expr.type === "bor" ? 255 : 0}`,
                        `STA ${byteTarget}`];
                }
            }
            return [`LDA ${byteTarget}`, `${op} ${operand}`,
                `STA ${byteTarget}`];
        };
        const loLiteral = literal !== undefined ? literal & 255 : undefined;
        const hiLiteral = literal !== undefined
            ? (literal >> 8) & 255
            : scalar !== undefined && scalar.size === 1 ? 0 : undefined;
        if (fusedShift !== undefined) {
            // Fused last shift step, bytes in carry order:
            // identity byte is the plain slot shift,
            // annihilator shifts for its carry then stores
            // the constant, any other byte shifts in A.
            const fusedByteAsm = (byteTarget: number, operand: string,
                literalByte: number | undefined,
                first: boolean): Assembly => {
                // Arithmetic first step: the sign goes into
                // the carry for ROR, in slot or accumulator.
                const arithFirst = first && fusedShift === "shr"
                    && expr.out === "snumber";
                const slotShiftAsm: Assembly = arithFirst
                    ? [`LDA ${byteTarget}`, "CMP #$80", `ROR ${byteTarget}`]
                    : [first
                        ? `${fusedShift === "shl" ? "ASL" : "LSR"} ${byteTarget}`
                        : `${fusedShift === "shl" ? "ROL" : "ROR"} ${byteTarget}`];
                const accShift = first
                    ? (fusedShift === "shl" ? "ASL" : "LSR")
                    : (fusedShift === "shl" ? "ROL" : "ROR");
                if (literalByte !== undefined) {
                    const identity = expr.type === "band"
                        ? literalByte === 255 : literalByte === 0;
                    if (identity) return slotShiftAsm;
                    const annihilator = expr.type === "band"
                        ? literalByte === 0
                        : expr.type === "bor" && literalByte === 255;
                    if (annihilator) {
                        return [...slotShiftAsm,
                            `LDA #${expr.type === "bor" ? 255 : 0}`,
                            `STA ${byteTarget}`];
                    }
                }
                return [`LDA ${byteTarget}`,
                    ...(arithFirst ? ["CMP #$80", "ROR"] : [accShift]),
                    `${op} ${operand}`, `STA ${byteTarget}`];
            };
            const bytesInOrder = variable.size === 1
                ? [{ at: target, operand: otherLo, literalByte: loLiteral }]
                : fusedShift === "shl"
                    ? [{ at: target, operand: otherLo, literalByte: loLiteral },
                        { at: target + 1, operand: otherHi!, literalByte: hiLiteral }]
                    : [{ at: target + 1, operand: otherHi!, literalByte: hiLiteral },
                        { at: target, operand: otherLo, literalByte: loLiteral }];
            return [
                `; zp-registers: slot-direct ${ast.txt} ${expr.txt} in place at ${target}, shift fused into the byte op, no R0 round trip, no 16-bit stack`,
                ...evalAsm,
                ...preShift,
                ...bytesInOrder.flatMap((byte, index) =>
                    fusedByteAsm(byte.at, byte.operand,
                        byte.literalByte, index === 0)),
            ];
        }
        return [
            `; zp-registers: slot-direct ${ast.txt} ${expr.txt} in place at ${target}, no R0 round trip, no 16-bit stack`,
            ...evalAsm,
            ...byteOpAsm(target, otherLo, loLiteral),
            ...(variable.size === 2
                ? byteOpAsm(target + 1, otherHi!, hiLiteral)
                : []),
        ];
    }
    // Add chain x: x + x + b + 7, x: x + b + 7: flatten the
    // plus tree and update the slot in place leaf by leaf.
    // The first leaf must be the target itself, so every
    // in-place step is exactly the register form's partial
    // sum; a second self leaf doubles by shift before any
    // other leaf is added. Remaining leaves are literals or
    // plain scalar slots disjoint from the target (a shifted
    // overlap would read a half-updated value), read at the
    // same point the register form reads them because no
    // leaf has side effects. Anything else falls through to
    // the two-operand form or the register path.
    if (expr.type === "plus") {
        const leaves: Token[] = [];
        const flatten = (token: Token): boolean => {
            const unwrapped = zpUnwrapExpr(token);
            if (unwrapped.type === "plus" && unwrapped.childs.length === 2
                && unwrapped.out === expr.out) {
                return flatten(unwrapped.childs[0])
                    && flatten(unwrapped.childs[1]);
            }
            leaves.push(unwrapped);
            return true;
        };
        if (flatten(expr) && leaves.length >= 3 && isSelf(leaves[0])) {
            type Leaf = { kind: "self" }
                | { kind: "literal", value: number }
                | { kind: "scalar", address: number, size: number };
            const parsed: Leaf[] = [{ kind: "self" }];
            let ok = true;
            for (let i = 1; i < leaves.length; i++) {
                const leaf = leaves[i];
                if (i === 1 && isSelf(leaf)) {
                    parsed.push({ kind: "self" });
                    continue;
                }
                const literal = zpConstantLiteral(leaf);
                if (literal !== undefined) {
                    parsed.push({ kind: "literal", value: literal });
                    continue;
                }
                const scalar = zpScalarVariable(leaf);
                if (scalar === undefined || zpIsXIndex(leaf)
                    || (scalar.address < variable.address + variable.size
                        && variable.address < scalar.address + scalar.size)) {
                    ok = false;
                    break;
                }
                parsed.push({ kind: "scalar", address: scalar.address, size: scalar.size });
            }
            if (ok) {
                const target = variable.address;
                const out: Assembly = [
                    `; zp-registers: slot-direct ${ast.txt} add chain in place at ${target}, no R0 round trip, no 16-bit stack`,
                ];
                for (let i = 1; i < parsed.length; i++) {
                    const leaf = parsed[i];
                    if (leaf.kind === "self") {
                        out.push(`ASL ${target}`);
                        if (variable.size === 2) out.push(`ROL ${target + 1}`);
                    } else if (leaf.kind === "literal") {
                        if (leaf.value === 0) continue;
                        if (variable.size === 1) {
                            out.push("CLC", `LDA ${target}`,
                                `ADC #${leaf.value & 255}`, `STA ${target}`);
                        } else if ((leaf.value >> 8) === 0) {
                            const done = `zp_slot_chain_${S.zpLabelIndex++}`;
                            out.push("CLC", `LDA ${target}`,
                                `ADC #${leaf.value & 255}`, `STA ${target}`,
                                `BCC ${done}`, `INC ${target + 1}`, `${done}:`);
                        } else {
                            out.push("CLC", `LDA ${target}`,
                                `ADC #${leaf.value & 255}`, `STA ${target}`,
                                `LDA ${target + 1}`,
                                `ADC #${(leaf.value >> 8) & 255}`,
                                `STA ${target + 1}`);
                        }
                    } else if (variable.size === 1) {
                        out.push("CLC", `LDA ${target}`,
                            `ADC ${leaf.address}`, `STA ${target}`);
                    } else if (leaf.size === 1) {
                        const done = `zp_slot_chain_${S.zpLabelIndex++}`;
                        out.push("CLC", `LDA ${target}`,
                            `ADC ${leaf.address}`, `STA ${target}`,
                            `BCC ${done}`, `INC ${target + 1}`, `${done}:`);
                    } else {
                        out.push("CLC", `LDA ${target}`,
                            `ADC ${leaf.address}`, `STA ${target}`,
                            `LDA ${target + 1}`, `ADC ${leaf.address + 1}`,
                            `STA ${target + 1}`);
                    }
                }
                return out;
            }
        }
    }
    let other: Token;
    let targetFirst: boolean;
    if (isSelf(expr.childs[0])) {
        other = expr.childs[1];
        targetFirst = true;
    } else if (isSelf(expr.childs[1])) {
        other = expr.childs[0];
        targetFirst = false;
    } else {
        return undefined;
    }
    const target = variable.address;
    if (expr.type === "plus" && isSelf(other)) {
        // x: x + x doubles in place with one shift, no
        // accumulator round trip at all.
        return [
            `; zp-registers: slot-direct ${ast.txt} doubled in place at ${target} by shift, no R0 round trip, no 16-bit stack`,
            `ASL ${target}`,
            ...(variable.size === 2 ? [`ROL ${target + 1}`] : []),
        ];
    }
    // Shifted narrow operand into a Number slot,
    // n: n + [b !n shl 8]: only the reached byte adds,
    // carry into the byte above (see
    // zpShiftedNarrowSlotAsm).
    if (expr.type === "plus" && variable.size === 2) {
        const shifted = zpShiftedNarrowOperand(other, "cast_number");
        if (shifted !== undefined && shifted.byteOffset < 2
            && zpIsPureExpr(shifted.inner)) {
            return zpShiftedNarrowSlotAsm(
                `; zp-registers: slot-direct ${ast.txt} += in place at ${target}, no R0 round trip, no 16-bit stack`,
                expr.type, [`${target}`, `${target + 1}`],
                shifted, []);
        }
    }
    // Multiply-accumulate: acc: acc + a * b with a generic
    // (non-constant, non-CSE) pure multiplication folds the
    // target into the multiply's own accumulator, captured
    // after the operands evaluate, so the separate slot add
    // after the product disappears. The mirrored form
    // acc: a * b + acc is the same sum.
    const otherUnwrapped = zpUnwrapExpr(other);
    if (expr.type === "plus" && variable.size === 2
        && otherUnwrapped.type === "mult"
        && zpMultConstant(otherUnwrapped) === undefined
        && !S.zpMultCseStores.has(otherUnwrapped)
        && !S.zpMultCseReuses.has(otherUnwrapped)
        && zpIsPureExpr(other)) {
        const needed = zpExprRegistersNeeded(other);
        if (needed !== undefined && needed <= ZP_REGISTER_COUNT) {
            return [
                `; zp-registers: slot-direct ${ast.txt} multiply-accumulate in place at ${target}, no R0 round trip, no 16-bit stack`,
                ...compileExprToZpRegister(other, 0, true, {
                    init: (acch) => [
                        `; zp: multiply-accumulate into slot ${target}, accumulator starts at its value`,
                        `LDY ${target}`,
                        `LDA ${target + 1}`,
                        `STA ${acch}`,
                    ],
                    storeAcc: (acch) => [
                        `STY ${target}`,
                        `LDA ${acch}`,
                        `STA ${target + 1}`,
                    ],
                    storeFinal: (m, mh, acch) => [
                        "CLC",
                        "TYA",
                        `ADC ${m}`,
                        `STA ${target}`,
                        `LDA ${acch}`,
                        `ADC ${mh}`,
                        `STA ${target + 1}`,
                    ],
                }),
            ];
        }
    }
    let evalAsm: Assembly = [];
    let otherLo: string;
    let otherHi: string | undefined;
    const literal = zpConstantLiteral(other);
    const otherScalar = zpScalarVariable(zpUnwrapExpr(other));
    const shiftedOverlap = otherScalar !== undefined
        && otherScalar.address !== target
        && otherScalar.address < target + variable.size
        && target < otherScalar.address + otherScalar.size;
    if (literal !== undefined) {
        otherLo = `#${literal & 255}`;
        otherHi = (literal >> 8) !== 0 ? `#${(literal >> 8) & 255}` : undefined;
    } else if (otherScalar !== undefined && !shiftedOverlap
        && !(S.zpXIndex !== undefined && S.zpXIndex.address === otherScalar.address)) {
        otherLo = `${otherScalar.address}`;
        otherHi = otherScalar.size === 2 ? `${otherScalar.address + 1}` : undefined;
    } else if (zpIsPureExpr(other)) {
        const needed = zpExprRegistersNeeded(other);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
        const byteRange = zpExprProvablyByteRange(other);
        evalAsm = compileExprToZpRegister(other, 0,
            variable.size === 2 && !byteRange);
        otherLo = "R0";
        otherHi = variable.size === 2 && !byteRange ? "R0+1" : undefined;
    } else {
        return undefined;
    }
    const comment = `; zp-registers: slot-direct ${ast.txt} ${expr.type === "plus" ? "+=" : targetFirst ? "-=" : "= other -"} in place at ${target}, no R0 round trip, no 16-bit stack`;
    if (variable.size === 1) {
        if (expr.type === "plus" || targetFirst) {
            return [
                comment,
                ...evalAsm,
                expr.type === "plus" ? "CLC" : "SEC",
                `LDA ${target}`,
                `${expr.type === "plus" ? "ADC" : "SBC"} ${otherLo}`,
                `STA ${target}`,
            ];
        }
        return [
            comment,
            ...evalAsm,
            "SEC",
            `LDA ${otherLo}`,
            `SBC ${target}`,
            `STA ${target}`,
        ];
    }
    if (expr.type === "plus") {
        if (otherHi === undefined) {
            const done = `zp_slot_add_${S.zpLabelIndex++}`;
            return [
                comment,
                ...evalAsm,
                "CLC",
                `LDA ${target}`,
                `ADC ${otherLo}`,
                `STA ${target}`,
                `BCC ${done}`,
                `INC ${target + 1}`,
                `${done}:`,
            ];
        }
        return [
            comment,
            ...evalAsm,
            "CLC",
            `LDA ${target}`,
            `ADC ${otherLo}`,
            `STA ${target}`,
            `LDA ${target + 1}`,
            `ADC ${otherHi}`,
            `STA ${target + 1}`,
        ];
    }
    if (targetFirst) {
        if (otherHi === undefined) {
            const done = `zp_slot_sub_${S.zpLabelIndex++}`;
            return [
                comment,
                ...evalAsm,
                "SEC",
                `LDA ${target}`,
                `SBC ${otherLo}`,
                `STA ${target}`,
                `BCS ${done}`,
                `DEC ${target + 1}`,
                `${done}:`,
            ];
        }
        return [
            comment,
            ...evalAsm,
            "SEC",
            `LDA ${target}`,
            `SBC ${otherLo}`,
            `STA ${target}`,
            `LDA ${target + 1}`,
            `SBC ${otherHi}`,
            `STA ${target + 1}`,
        ];
    }
    return [
        comment,
        ...evalAsm,
        "SEC",
        `LDA ${otherLo}`,
        `SBC ${target}`,
        `STA ${target}`,
        `LDA ${otherHi ?? "#0"}`,
        `SBC ${target + 1}`,
        `STA ${target + 1}`,
    ];
}

// Assignment from an inlined expression-only function whose
// body is an add chain, acc: f acc i with f a+a+b+7: the
// chain updates the target slot in place, exactly like the
// written-out acc: acc + acc + i + 7 slot-direct chain,
// instead of computing in R0 and storing back. Expansion is
// transitive from the leaves: f's body calls g, g's calls h,
// each level already decided inline by the heuristic or a
// directive (noinline and --no-inline therefore prevent the
// whole form), and parameter substitution propagates copies
// through the cascade -- an argument b + 2 forwarded as
// b + 1 reaches the innermost body as the scalar plus a
// folded literal offset, and every literal leaf of every
// level folds into one immediate add. Recursion never
// reaches here: cyclic signatures are never inlined, so the
// expansion tree is finite by construction. Every argument
// of every expanded call must parse as a pure value (plain
// variable, literal, or a plus of those with at most one
// variable base), so no evaluation is dropped or duplicated
// observably; the first leaf must read the target itself, a
// second target leaf doubles by shift, and every later leaf
// is a literal or a slot disjoint from the target, so no
// leaf reads a half-updated target. Anything else keeps the
// ordinary inline expansion into R0. Heuristic size is
// judged per level on the original body, as before: each
// nested site already passed its own threshold, and the
// folded chain is smaller than the cascade it replaces.
export function zpInlineAssignChain(
    ast: Token,
    variable: { address: number, size: number },
): Assembly | undefined {
    const call = zpUnwrapExpr(ast.childs[0]);
    if (S.zpInlineSites.get(call) === undefined) return undefined;
    if (S.zpXIndex !== undefined && S.zpXIndex.address === variable.address) {
        return undefined;
    }
    if ((variable.address + variable.size > 0x80 && variable.address < 0x94)
        || (variable.address + variable.size > 0xa3 && variable.address <= 0xaa)) {
        return undefined;
    }
    // A pure value: an optional variable base plus a literal
    // offset. The base is the assignment target itself or a
    // plain scalar slot.
    type Value = {
        base: "self" | "scalar" | undefined,
        address: number,
        size: number,
        offset: number,
    };
    const literalValue = (offset: number): Value =>
        ({ base: undefined, address: 0, size: variable.size, offset });
    const parseValue = (
        token: Token,
        env: Map<VarDefinitionValue, Value>,
    ): Value | undefined => {
        const unwrapped = zpUnwrapExpr(token);
        const literal = zpConstantLiteral(unwrapped);
        if (literal !== undefined) return literalValue(literal);
        if (unwrapped.type === "plus" && unwrapped.childs.length === 2) {
            const left = parseValue(unwrapped.childs[0], env);
            const right = parseValue(unwrapped.childs[1], env);
            if (left === undefined || right === undefined) return undefined;
            if (left.base !== undefined && right.base !== undefined) {
                return undefined;
            }
            const base = left.base !== undefined ? left : right;
            return { ...base, offset: left.offset + right.offset };
        }
        if (unwrapped.type !== "word" || unwrapped.childs.length !== 0) {
            return undefined;
        }
        const def = getWordDefinition(unwrapped.context, unwrapped.txt);
        if (def?.type === "value" && env.has(def)) return env.get(def);
        const scalar = zpScalarVariable(unwrapped);
        if (scalar === undefined || zpIsXIndex(unwrapped)) return undefined;
        if (scalar.address === variable.address
            && scalar.size === variable.size) {
            return { base: "self", address: scalar.address, size: scalar.size, offset: 0 };
        }
        if (scalar.address < variable.address + variable.size
            && variable.address < scalar.address + scalar.size) {
            return undefined;
        }
        return { base: "scalar", address: scalar.address, size: scalar.size, offset: 0 };
    };
    const leaves: Value[] = [];
    const flatten = (
        token: Token,
        env: Map<VarDefinitionValue, Value>,
        depth: number,
    ): boolean => {
        if (depth > 16) return false;
        const unwrapped = zpUnwrapExpr(token);
        if (unwrapped.type === "plus" && unwrapped.childs.length === 2) {
            return flatten(unwrapped.childs[0], env, depth)
                && flatten(unwrapped.childs[1], env, depth);
        }
        const plan = S.zpInlineSites.get(unwrapped);
        if (plan !== undefined) {
            if (plan.finalExpr === undefined) return false;
            if (variable.size === 2 && plan.signature.out !== "number") return false;
            if (variable.size === 1 && plan.signature.out !== "byte") return false;
            for (const child of plan.body.childs) {
                if (isParameter(child) || child === plan.finalExpr
                    || child.type === "inline" || child.type === "noinline") continue;
                return false;
            }
            const paramTokens = plan.body.childs.filter(isParameter).reverse();
            const innerEnv = new Map<VarDefinitionValue, Value>();
            for (let i = 0; i < paramTokens.length; i++) {
                const arg = unwrapped.childs[i];
                if (arg === undefined) return false;
                const value = parseValue(arg, env);
                if (value === undefined) return false;
                const def = plan.body.context!.varsDefinition[paramTokens[i].txt];
                if (def?.type !== "value") return false;
                innerEnv.set(def, value);
            }
            return flatten(plan.finalExpr, innerEnv, depth + 1);
        }
        const value = parseValue(unwrapped, env);
        if (value === undefined) return false;
        leaves.push(value);
        return true;
    };
    if (!flatten(call, new Map(), 0) || leaves.length < 2) return undefined;
    if (leaves[0].base !== "self") return undefined;
    for (let i = 2; i < leaves.length; i++) {
        if (leaves[i].base === "self") return undefined;
    }
    const target = variable.address;
    const out: Assembly = [
        `; zp-registers: inline ${call.txt} add chain in place at ${target}, transitive expansion with copy propagation, no R0 round trip, no 16-bit stack`,
    ];
    let literalTotal = 0;
    for (let i = 0; i < leaves.length; i++) {
        const leaf = leaves[i];
        literalTotal += leaf.offset;
        if (i === 0) continue;
        if (leaf.base === "self") {
            out.push(`ASL ${target}`);
            if (variable.size === 2) out.push(`ROL ${target + 1}`);
        } else if (leaf.base === "scalar") {
            if (variable.size === 1) {
                out.push("CLC", `LDA ${target}`,
                    `ADC ${leaf.address}`, `STA ${target}`);
            } else if (leaf.size === 1) {
                const done = `zp_inline_chain_${S.zpLabelIndex++}`;
                out.push("CLC", `LDA ${target}`,
                    `ADC ${leaf.address}`, `STA ${target}`,
                    `BCC ${done}`, `INC ${target + 1}`, `${done}:`);
            } else {
                out.push("CLC", `LDA ${target}`,
                    `ADC ${leaf.address}`, `STA ${target}`,
                    `LDA ${target + 1}`, `ADC ${leaf.address + 1}`,
                    `STA ${target + 1}`);
            }
        }
    }
    const mask = variable.size === 2 ? 65535 : 255;
    literalTotal &= mask;
    if (literalTotal !== 0) {
        if (variable.size === 1) {
            out.push("CLC", `LDA ${target}`,
                `ADC #${literalTotal & 255}`, `STA ${target}`);
        } else if ((literalTotal >> 8) === 0) {
            const done = `zp_inline_chain_${S.zpLabelIndex++}`;
            out.push("CLC", `LDA ${target}`,
                `ADC #${literalTotal & 255}`, `STA ${target}`,
                `BCC ${done}`, `INC ${target + 1}`, `${done}:`);
        } else {
            out.push("CLC", `LDA ${target}`,
                `ADC #${literalTotal & 255}`, `STA ${target}`,
                `LDA ${target + 1}`,
                `ADC #${(literalTotal >> 8) & 255}`, `STA ${target + 1}`);
        }
    }
    return out;
}

// Slot-direct Long self assignment: x: x + step, x: x bxor
// expr, x: x shr 8, x: [x shr 8] bxor expr and the mirrored
// commutative forms, computed in place on the 4-byte slot
// instead of loading the pair into R0/R1 and storing back.
// The other operand is a constant, a plain slot read
// directly, or a pure expression evaluated into R0/R1 first
// -- pure, so evaluating it before the in-place update
// reads the same values (the target included, still
// untouched) the register form would. That evaluation order
// is what makes the CRC shape x: x bxor [tab at [x band 255
// !<]] and x: [x shr 8] bxor [tab at idx] exact: the table
// read sees the original x, then the slot shifts/xors in
// place. A shifted overlap with the other operand (slot
// sharing at a different offset) keeps the register form,
// where both values are read before either is stored.
export function zpSlotDirectLongSelfAssign(
    ast: Token,
    variable: { address: number, size: number },
): Assembly | undefined {
    const expr = zpUnwrapExpr(ast.childs[0]);
    if (expr.out !== "long" || expr.childs.length !== 2) return undefined;
    if ((variable.address + 4 > 0x80 && variable.address < 0x94)
        || (variable.address + 4 > 0xa3 && variable.address <= 0xaa)) {
        return undefined;
    }
    const target = variable.address;
    const bytes = [0, 1, 2, 3].map(k => `${target + k}`);
    const isSelf = (token: Token): boolean => {
        const longVar = zpLongVariable(zpUnwrapExpr(token));
        return longVar !== undefined && longVar.address === target;
    };
    const comment = `; zp-registers: slot-direct Long ${ast.txt} ${expr.txt} in place at ${target}, no R0/R1 round trip, no 16-bit stack`;
    // x: x shl/shr count, in place on the slot.
    if (expr.type === "shl" || expr.type === "shr") {
        if (!isSelf(expr.childs[0])) return undefined;
        const count = expr.childs[1];
        const literal = zpLongConstant(count);
        if (literal !== undefined) {
            return [comment, ...zpLongShiftAsm(bytes, expr.type, literal)];
        }
        const directLong = zpDirectLong(count);
        const direct = zpDirectScalar(count);
        let evalAsm: Assembly = [];
        let countBytes: string[];
        if (directLong !== undefined
            && !(directLong.address < target + 4 && target < directLong.address + 4)) {
            countBytes = [0, 1, 2, 3].map(k => `${directLong.address + k}`);
        } else if (direct !== undefined
            && !(direct.address < target + 4 && target < direct.address + direct.size)) {
            countBytes = [`${direct.address}`,
                direct.size === 2 ? `${direct.address + 1}` : "#0", "#0", "#0"];
        } else if (zpIsPureExpr(count)) {
            const needed = zpLongOperandNeeded(count);
            if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
            evalAsm = compileLongOperand(count, 0);
            countBytes = zpLongRegBytes(0);
        } else {
            return undefined;
        }
        const id = S.zpLabelIndex++;
        const loop = `zp_long_slot_shift_loop_${id}`;
        const done = `zp_long_slot_shift_done_${id}`;
        const zero = `zp_long_slot_shift_zero_${id}`;
        const oneShift = expr.type === "shl"
            ? [`ASL ${bytes[0]}`, `ROL ${bytes[1]}`, `ROL ${bytes[2]}`, `ROL ${bytes[3]}`]
            : [`LSR ${bytes[3]}`, `ROR ${bytes[2]}`, `ROR ${bytes[1]}`, `ROR ${bytes[0]}`];
        const highBytes = countBytes.slice(1).filter(b => b !== "#0");
        return [
            comment,
            ...evalAsm,
            ...(highBytes.length > 0 ? [
                `LDA ${highBytes[0]}`,
                ...highBytes.slice(1).map(b => `ORA ${b}`),
                `BNE ${zero}`,
            ] : []),
            `LDA ${countBytes[0]}`,
            "CMP #32",
            `BCS ${zero}`,
            "TAY",
            `BEQ ${done}`,
            `${loop}:`,
            ...oneShift,
            "DEY",
            `BNE ${loop}`,
            `JMP ${done}`,
            `${zero}:`,
            "LDA #0",
            ...bytes.map(b => `STA ${b}`),
            `${done}:`,
        ];
    }
    if (expr.type !== "plus" && expr.type !== "minus"
        && expr.type !== "band" && expr.type !== "bor" && expr.type !== "bxor") {
        return undefined;
    }
    // One operand [x shl/shr literal] (either side of the
    // commutative forms): shift the slot in place after the
    // other operand evaluates (see above). For a bitwise
    // form with a bit shift of 1..7 the last shift step
    // fuses into the per-byte operation below instead of
    // running as its own ASL/ROL chain first: LDA byte,
    // ASL/ROL A, op operand, STA byte is 10 cycles against
    // 5 for the slot shift plus 8 for LDA/op/STA, the carry
    // chain threading through A (AND/ORA/EOR and LDA/STA
    // preserve carry). This is the CRC then-branch shape
    // x: [x shl 1] bxor polynomial.
    let shiftFirst: Assembly = [];
    let fusedShift: "shl" | "shr" | undefined;
    let other: Token;
    let targetFirst: boolean;
    const shiftedSide = expr.type === "minus" ? undefined
        : [0, 1].find(side => {
            const candidate = zpUnwrapExpr(expr.childs[side]);
            return (candidate.type === "shl" || candidate.type === "shr")
                && candidate.childs.length === 2
                && isSelf(candidate.childs[0])
                && zpLongConstant(candidate.childs[1]) !== undefined;
        });
    if (shiftedSide !== undefined) {
        const shifted = zpUnwrapExpr(expr.childs[shiftedSide]);
        const count = zpLongConstant(shifted.childs[1])!;
        const bitwise = expr.type === "band" || expr.type === "bor"
            || expr.type === "bxor";
        if (bitwise && count >= 1 && count <= 7) {
            fusedShift = shifted.type as "shl" | "shr";
            shiftFirst = zpLongShiftAsm(bytes, fusedShift, count - 1);
        } else {
            shiftFirst = zpLongShiftAsm(bytes,
                shifted.type as "shl" | "shr", count);
        }
        other = expr.childs[1 - shiftedSide];
        targetFirst = shiftedSide === 0;
    } else if (isSelf(expr.childs[0])) {
        other = expr.childs[1];
        targetFirst = true;
    } else if (isSelf(expr.childs[1])) {
        other = expr.childs[0];
        targetFirst = false;
    } else {
        return undefined;
    }
    if (expr.type === "plus" && isSelf(other) && shiftFirst.length === 0) {
        // x: x + x doubles in place with one carry shift.
        return [
            comment,
            `ASL ${bytes[0]}`,
            `ROL ${bytes[1]}`,
            `ROL ${bytes[2]}`,
            `ROL ${bytes[3]}`,
        ];
    }
    // Shifted narrow operand in a bxor/bor/plus: only the
    // reached slot bytes are touched (see
    // zpShiftedNarrowSlotAsm); band is excluded because
    // its zero bytes would clear the rest of the slot.
    const shiftedNarrow = fusedShift === undefined
        && (expr.type === "bxor" || expr.type === "bor"
            || expr.type === "plus")
        ? zpShiftedNarrowOperand(other, "cast_long") : undefined;
    if (shiftedNarrow !== undefined
        && shiftedNarrow.byteOffset < 4
        && zpIsPureExpr(shiftedNarrow.inner)) {
        return zpShiftedNarrowSlotAsm(comment, expr.type, bytes,
            shiftedNarrow, shiftFirst);
    }
    let evalAsm: Assembly = [];
    let refs: string[];
    const directRefs = zpLongDirectRefs(other);
    const otherWide = zpWideScalarVariable(zpUnwrapExpr(other));
    const shiftedOverlap = otherWide !== undefined
        && otherWide.address !== target
        && otherWide.address < target + 4
        && target < otherWide.address + otherWide.size;
    if (directRefs !== undefined && !shiftedOverlap
        && !(otherWide !== undefined && otherWide.address === target
            && otherWide.size !== 4)) {
        refs = directRefs;
    } else if (zpIsPureExpr(other)) {
        const needed = zpLongOperandNeeded(other);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
        evalAsm = compileLongOperand(other, 0);
        refs = zpLongRegBytes(0);
    } else {
        return undefined;
    }
    if (expr.type === "minus" && !targetFirst) {
        // x: other - x, byte by byte from the operand refs.
        const asm: Assembly = [comment, ...evalAsm, ...shiftFirst, "SEC"];
        for (let k = 0; k < 4; k++) {
            asm.push(`LDA ${refs[k]}`, `SBC ${bytes[k]}`, `STA ${bytes[k]}`);
        }
        return asm;
    }
    if (fusedShift !== undefined) {
        // Last shift step fused into the bitwise op, byte
        // by byte in carry order. A literal identity byte
        // (band 255, bor/bxor 0) is the plain slot shift,
        // 5 cycles, carry out intact; an annihilator byte
        // (band 0, bor 255) shifts the slot for its carry
        // and then stores the constant. Any other byte
        // loads, shifts in A, operates and stores; reading
        // refs[k] after the load is exact even when the
        // other operand is the slot itself, because that
        // byte is not stored until its own step.
        const op = expr.type === "band" ? "AND"
            : expr.type === "bor" ? "ORA" : "EOR";
        const asm: Assembly = [comment, ...evalAsm, ...shiftFirst];
        const order = fusedShift === "shl" ? [0, 1, 2, 3] : [3, 2, 1, 0];
        for (const [index, k] of order.entries()) {
            const slotShift = index === 0
                ? `${fusedShift === "shl" ? "ASL" : "LSR"} ${bytes[k]}`
                : `${fusedShift === "shl" ? "ROL" : "ROR"} ${bytes[k]}`;
            const accShift = index === 0
                ? (fusedShift === "shl" ? "ASL" : "LSR")
                : (fusedShift === "shl" ? "ROL" : "ROR");
            const literal = refs[k].startsWith("#")
                ? Number(refs[k].slice(1)) : undefined;
            if (literal !== undefined) {
                const identity = expr.type === "band"
                    ? literal === 255 : literal === 0;
                if (identity) {
                    asm.push(slotShift);
                    continue;
                }
                const annihilator = expr.type === "band"
                    ? literal === 0
                    : expr.type === "bor" && literal === 255;
                if (annihilator) {
                    asm.push(slotShift,
                        `LDA #${expr.type === "bor" ? 255 : 0}`,
                        `STA ${bytes[k]}`);
                    continue;
                }
            }
            asm.push(`LDA ${bytes[k]}`, accShift,
                `${op} ${refs[k]}`, `STA ${bytes[k]}`);
        }
        return asm;
    }
    return [
        comment,
        ...evalAsm,
        ...shiftFirst,
        ...zpLongBinaryAsm(expr.type, bytes, refs),
    ];
}

// Assignment of a register expression to a fixed-address scalar
// variable: c: a + b, and the declaration form 'c a + b. The
// expression is evaluated into R0 and stored straight to the
// variable address, truncating to one byte for byte variables,
// exactly like getAsmForSetWordFixed does with the popped value.
export function compileSetWordZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.childs.length !== 1) return undefined;
    const staticArray = S.zpStaticByAssignment.get(ast);
    if (staticArray !== undefined && staticArray.rom) {
        // Rom-array assignment: the table already lives in
        // the program image; only the pair slot is written.
        return [
            `; zp-registers: rom-array ${staticArray.name} at ${staticArray.label}, ${staticArray.length} byte(s) in the program image, no RAM table`,
            `LDA #<${staticArray.label}`,
            `STA ${staticArray.slotAddress}`,
            `LDA #>${staticArray.label}`,
            `STA ${staticArray.slotAddress + 1}`,
            `LDA #<${staticArray.length}`,
            `STA ${staticArray.slotAddress + 2}`,
            `LDA #>${staticArray.length}`,
            `STA ${staticArray.slotAddress + 3}`,
        ];
    }
    if (staticArray !== undefined) {
        // Static storage: (re)initialise the fixed region --
        // copy from the ROM init image for a literal, zero-fill
        // for a sized array -- and store label+length into the
        // pair slot, where every existing access form finds it.
        // No heap space is consumed and no code is modified.
        const size = staticArray.length * staticArray.elementSize;
        const id = S.zpLabelIndex++;
        const loop = `zp_static_init_${id}`;
        const noCarry = `zp_static_init_nc_${id}`;
        const noCarrySrc = `zp_static_init_ncs_${id}`;
        const decDone = `zp_static_init_dec_${id}`;
        return [
            `; zp-registers: static array ${staticArray.name} at ${staticArray.label}, ${staticArray.length} elements of ${staticArray.elementSize} byte(s), ${staticArray.initBytes !== undefined ? "copied from init image" : "zero-filled"}, no heap`,
            `LDA #<${staticArray.label}`,
            "STA TOS",
            `LDA #>${staticArray.label}`,
            "STA TOS+1",
            ...(staticArray.initLabel !== undefined ? [
                `LDA #<${staticArray.initLabel}`,
                "STA NOS",
                `LDA #>${staticArray.initLabel}`,
                "STA NOS+1",
            ] : []),
            `LDA #<${size}`,
            "STA R0",
            `LDA #>${size}`,
            "STA R0+1",
            "LDY #0",
            `${loop}:`,
            ...(staticArray.initLabel !== undefined
                ? ["LDA (NOS),Y"] : ["LDA #0"]),
            "STA (TOS),Y",
            "INC TOS",
            `BNE ${noCarry}`,
            "INC TOS+1",
            `${noCarry}:`,
            ...(staticArray.initLabel !== undefined ? [
                "INC NOS",
                `BNE ${noCarrySrc}`,
                "INC NOS+1",
                `${noCarrySrc}:`,
            ] : []),
            "LDA R0",
            `BNE ${decDone}`,
            "DEC R0+1",
            `${decDone}:`,
            "DEC R0",
            "LDA R0",
            "ORA R0+1",
            `BNE ${loop}`,
            `LDA #<${staticArray.label}`,
            `STA ${staticArray.slotAddress}`,
            `LDA #>${staticArray.label}`,
            `STA ${staticArray.slotAddress + 1}`,
            `LDA #<${staticArray.length}`,
            `STA ${staticArray.slotAddress + 2}`,
            `LDA #>${staticArray.length}`,
            `STA ${staticArray.slotAddress + 3}`,
        ];
    }
    if (S.zpFusedAssignments.has(ast)) {
        // Dead index assignment: every read of the variable is a
        // derived-pointer access in this loop, which evaluates
        // the residual expression itself. See zpLoopDerivedPlan.
        return [`; zp: ${ast.txt} assignment strength-reduced into derived pointer, store skipped`];
    }
    if (S.zpStridedAdvance !== undefined && S.zpStridedAdvance.token === ast) {
        // Strided advance: the index slot lags until the
        // exit reconstruction; only the pointers move, by
        // the invariant step scaled by each array's element
        // size. A byte-scaled advance (byte step, literal
        // that fits, or the byte-form body copy of a number
        // step) advances with the carry branch, the full
        // form with the 16-bit add. A number element
        // pointer advances by twice the step: a literal
        // scales at compile time, a byte step variable adds
        // twice (cheaper than materialising the doubled
        // step), a number step variable materialises the
        // doubled step in R0 once, shared by every number
        // pointer; the entry guard proved step < 32768, so
        // the doubling never overflows.
        const advance = S.zpStridedAdvance;
        const ret: Assembly = [
            `; zp: strided advance ${ast.txt} absorbed into pointer${advance.pointers.length > 1 ? "s" : ""} ${advance.pointers.map((pointer) => pointer.name).join(", ")}, index slot reconstructed at exit`,
        ];
        if (advance.stepAddress !== undefined && advance.stepVarSize === 2
            && advance.stepSlot === undefined
            && advance.pointers.some((pointer) => pointer.elementSize === 2)) {
            ret.push(
                `; zp: strided doubled step in R0 for number element pointers`,
                `LDA ${advance.stepAddress}`,
                "ASL",
                "STA R0",
                ...(advance.stepSize === 2 ? [
                    `LDA ${advance.stepAddress + 1}`,
                    "ROL",
                    "STA R0+1",
                ] : []),
            );
        }
        const byteAdd = (pointer: string, operand: string,
            xHi: boolean): Assembly => {
            const skip = `zp_strided_advance_${S.zpLabelIndex++}`;
            return [
                "CLC",
                `LDA ${pointer}`,
                `ADC ${operand}`,
                `STA ${pointer}`,
                `BCC ${skip}`,
                `INC ${pointer}+1`,
                ...(xHi ? ["INX"] : []),
                `${skip}:`,
            ];
        };
        const fullAdd = (pointer: string, lo: string,
            hi: string): Assembly => [
            "CLC",
            `LDA ${pointer}`,
            `ADC ${lo}`,
            `STA ${pointer}`,
            `LDA ${pointer}+1`,
            `ADC ${hi}`,
            `STA ${pointer}+1`,
        ];
        for (const [index, entry] of advance.pointers.entries()) {
            const pointer = entry.name;
            const xHi = advance.xHi === true && index === 0;
            const scaledLiteral = advance.stepLiteral !== undefined
                ? advance.stepLiteral * entry.elementSize : undefined;
            if (scaledLiteral !== undefined && scaledLiteral <= 255) {
                ret.push(...zpAdvancePointerAsm(pointer, scaledLiteral, xHi));
            } else if (advance.stepAddress !== undefined && advance.stepSize === 1) {
                if (entry.elementSize === 1) {
                    ret.push(...byteAdd(pointer,
                        `${advance.stepAddress}`, xHi));
                } else if (advance.stepSlot !== undefined
                    && advance.stepVarSize === 1) {
                    // Doubled byte step in its slot: one full
                    // add instead of two byte adds.
                    ret.push(...fullAdd(pointer,
                        advance.stepSlot, `${advance.stepSlot}+1`));
                } else if (advance.stepVarSize === 1) {
                    ret.push(...byteAdd(pointer,
                        `${advance.stepAddress}`, xHi));
                    ret.push(...byteAdd(pointer,
                        `${advance.stepAddress}`, xHi));
                } else {
                    // Byte-form copy of a number step: the
                    // entry test proved step < 128, so the
                    // doubled step fits in a byte.
                    ret.push(...byteAdd(pointer,
                        advance.stepSlot ?? "R0", xHi));
                }
            } else if (scaledLiteral !== undefined) {
                ret.push(...fullAdd(pointer,
                    `#${scaledLiteral & 255}`,
                    `#${(scaledLiteral >> 8) & 255}`));
            } else if (entry.elementSize === 2) {
                const doubled = advance.stepSlot ?? "R0";
                ret.push(...fullAdd(pointer, doubled, `${doubled}+1`));
            } else {
                ret.push(...fullAdd(pointer,
                    `${advance.stepAddress}`,
                    `${advance.stepAddress! + 1}`));
            }
        }
        return ret;
    }
    const quadVariable = zp64Variable(ast);
    if (quadVariable !== undefined) {
        const needed = zp64RegistersNeeded(ast.childs[0]);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
        return [`; zp-registers: assignment to 2Long ${ast.txt}`,
            ...compile64Expr(ast.childs[0], 0),
            ...zp64RegBytes(0).flatMap((b,k)=>[`LDA ${b}`, `STA ${quadVariable.address+k}`])];
    }
    const longVariable = zpLongVariable(ast);
    if (longVariable !== undefined) {
        const needed = zpExprRegistersNeeded(ast.childs[0]);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
        const slotDirect = zpSlotDirectLongSelfAssign(ast, longVariable);
        if (slotDirect !== undefined) return slotDirect;
        const atExpr = zpUnwrapExpr(ast.childs[0]);
        if (atExpr.type === "at" && atExpr.childs.length === 2
            && zpArrayVariable(atExpr.childs[0])?.elementSize === 4) {
            // x: tab at j lands straight in x's slot.
            return [
                `; zp-registers: assignment to Long ${ast.txt} from an element load straight into its slot, no 16-bit stack`,
                ...compileAtZpLong(atExpr, 0,
                    [0, 1, 2, 3].map(k => `${longVariable.address + k}`)),
            ];
        }
        const constant = zpLongConstant(ast.childs[0]);
        if (constant !== undefined) {
            const asm: Assembly = [
                `; zp-registers: assignment of Long literal ${constant} to ${ast.txt}, no 16-bit stack`,
            ];
            let loaded: number | undefined;
            zpLongBytes(constant).forEach((byte, k) => {
                if (byte !== loaded) {
                    asm.push(`LDA #${byte}`);
                    loaded = byte;
                }
                asm.push(`STA ${longVariable.address + k}`);
            });
            return asm;
        }
        const source = zpLongVariable(zpUnwrapExpr(ast.childs[0]));
        if (source !== undefined) {
            if (source.address === longVariable.address) {
                return [`; zp-registers: assignment to Long ${ast.txt} from itself, no-op`];
            }
            return [
                `; zp-registers: assignment to Long ${ast.txt} from variable at ${source.address}, no 16-bit stack`,
                ...[0, 1, 2, 3].flatMap(k => [
                    `LDA ${source.address + k}`,
                    `STA ${longVariable.address + k}`,
                ]),
            ];
        }
        return [
            `; zp-registers: assignment to Long ${ast.txt} from a register expression, no 16-bit stack`,
            ...compileLongExpr(ast.childs[0], 0),
            `; zp: store R0/R1 into Long variable ${ast.txt} at ${longVariable.address}`,
            "LDA R0",
            `STA ${longVariable.address}`,
            "LDA R0+1",
            `STA ${longVariable.address + 1}`,
            "LDA R1",
            `STA ${longVariable.address + 2}`,
            "LDA R1+1",
            `STA ${longVariable.address + 3}`,
        ];
    }
    const pairVariable = zpPairVariable(ast);
    if (pairVariable !== undefined) {
        // Assignment of a pair expression (typically a call
        // returning a string/array) to a pair variable: address
        // and length from R0/R1 into both halves of the slot,
        // where the value stays, as in the classic convention.
        const pairNeeded = zpPairExprRegistersNeeded(ast.childs[0]);
        if (pairNeeded === undefined || pairNeeded > ZP_REGISTER_COUNT) return undefined;
        return [
            `; zp-registers: assignment to pair ${ast.txt} from a register expression, no 16-bit stack`,
            ...compilePairExprToZpRegisters(ast.childs[0], 0),
            `; zp: store R0/R1 into pair variable ${ast.txt} at ${pairVariable.address}`,
            "LDA R0",
            `STA ${pairVariable.address}`,
            "LDA R0+1",
            `STA ${pairVariable.address + 1}`,
            "LDA R1",
            `STA ${pairVariable.address + 2}`,
            "LDA R1+1",
            `STA ${pairVariable.address + 3}`,
        ];
    }
    const structVariable = zpStructVariable(ast);
    if (structVariable !== undefined) {
        // Assignment of a struct expression (variable, call
        // result, struct field) to a struct variable: the record
        // address from R0 into the slot. The record itself is
        // shared, exactly as in the classic convention.
        const structNeeded = zpStructExprRegistersNeeded(ast.childs[0]);
        if (structNeeded === undefined || structNeeded > ZP_REGISTER_COUNT) return undefined;
        return [
            `; zp-registers: assignment to struct ${ast.txt} from a register expression, no 16-bit stack`,
            ...compileStructExprToZpRegister(ast.childs[0], 0),
            `; zp: store R0 into struct variable ${ast.txt} at ${structVariable.address}`,
            "LDA R0",
            `STA ${structVariable.address}`,
            "LDA R0+1",
            `STA ${structVariable.address + 1}`,
        ];
    }
    const variable = zpScalarVariable(ast);
    if (variable === undefined) return undefined;
    const needed = zpExprRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    const inlineChain = zpInlineAssignChain(ast, variable);
    if (inlineChain !== undefined) return inlineChain;
    const slotDirect = zpSlotDirectSelfAssign(ast, variable);
    if (slotDirect !== undefined) return slotDirect;
    const atExpr = zpUnwrapExpr(ast.childs[0]);
    if (atExpr.type === "at" && atExpr.childs.length === 2
        && zpArrayVariable(atExpr.childs[0]) !== undefined) {
        // x: tab at j lands straight in x's slot, no R0 round
        // trip. The index is fully consumed before the first
        // store, so x may also be the index variable.
        return [
            `; zp-registers: assignment to ${ast.txt} from an element load straight into its slot, no 16-bit stack`,
            ...compileAtZp(atExpr, 0, `${variable.address}`,
                `${variable.address + 1}`, variable.size === 2),
        ];
    }
    if (variable.size === 1) {
        const accumulator = compileByteExprToAccumulator(ast.childs[0]);
        if (accumulator !== undefined) {
            return [
                `; zp-registers: assignment to ${ast.txt} from a byte expression in the accumulator, no 16-bit stack`,
                ...accumulator,
                `STA ${variable.address}`,
            ];
        }
    }
    if (variable.size === 2) {
        const literal = zpConstantLiteral(ast.childs[0]);
        const source = zpScalarVariable(ast.childs[0]);
        if (literal !== undefined) {
            return [
                `; zp-registers: assignment of literal ${literal} to ${ast.txt}, no 16-bit stack`,
                `LDA #${literal & 255}`,
                `STA ${variable.address}`,
                `LDA #${(literal >> 8) & 255}`,
                `STA ${variable.address + 1}`,
            ];
        }
        if (source !== undefined && source.size === 2) {
            return [
                `; zp-registers: assignment to ${ast.txt} from variable at ${source.address}, no 16-bit stack`,
                `LDA ${source.address}`,
                `STA ${variable.address}`,
                `LDA ${source.address + 1}`,
                `STA ${variable.address + 1}`,
            ];
        }
    }
    const ret: Assembly = [
        `; zp-registers: assignment to ${ast.txt} from a register expression, no 16-bit stack`,
        ...compileExprToZpRegister(ast.childs[0], 0, variable.size === 2),
        `; zp: store R0 into variable ${ast.txt} at ${variable.address}`,
        "LDA R0",
        `STA ${variable.address}`,
    ];
    if (variable.size === 2) {
        ret.push("LDA R0+1");
        ret.push(`STA ${variable.address + 1}`);
    }
    return ret;
}

// change on a fixed-address array: change tab i value. The value
// is evaluated into R0 first, then the index into R1 (its
// temporaries start at R2, so R0 survives), the element pointer
// goes through TOS and the value is stored indirectly, truncating
// to one byte for byte elements like the classic path. No length
// is loaded and nothing touches the data stack.
export function compileChangeZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "change" || ast.childs.length !== 3) return undefined;
    const structArray = zpStructArrayVariable(ast.childs[0]);
    if (structArray !== undefined) {
        // change pts i new Point [...]: classic evaluation
        // order (array, index, value) preserved by pushing
        // the data pointer and the index on the hardware
        // stack before the value evaluates, so a field call
        // that reassigns the array or the index variable
        // cannot move the destination. The record address
        // from R0 stores through TOS at base + index * 2.
        if (ast.childs[2].out === undefined || !areTypesEqual(structArray.elementType, ast.childs[2].out)) {
            return undefined;
        }
        const valueNeeded = zpStructExprRegistersNeeded(ast.childs[2]);
        const indexNeeded = zpExprRegistersNeeded(ast.childs[1]);
        if (valueNeeded === undefined || indexNeeded === undefined
            || Math.max(valueNeeded, indexNeeded) > ZP_REGISTER_COUNT) {
            return undefined;
        }
        return [
            `; zp-registers: change ${ast.childs[0].txt} struct element from a register expression, no 16-bit stack`,
            `LDA ${structArray.address}`, "PHA",
            `LDA ${structArray.address + 1}`, "PHA",
            ...compileExprToZpRegister(ast.childs[1], 0),
            "LDA R0", "PHA", "LDA R0+1", "PHA",
            ...compileStructExprToZpRegister(ast.childs[2], 0),
            "PLA", "STA R1+1", "PLA", "STA R1",
            ...zpScaleIndexAsm(1, 2),
            "PLA", "STA TOS+1", "PLA", "STA TOS",
            "CLC",
            "LDA TOS", "ADC R1", "STA TOS",
            "LDA TOS+1", "ADC R1+1", "STA TOS+1",
            "LDY #0",
            "LDA R0", "STA (TOS),Y",
            "INY", "LDA R0+1", "STA (TOS),Y",
        ];
    }
    const array = zpArrayVariable(ast.childs[0]);
    if (array === undefined) return undefined;
    const valueNeeded = zpExprRegistersNeeded(ast.childs[2]);
    const indexNeeded = zpExprRegistersNeeded(ast.childs[1]);
    if (valueNeeded === undefined || indexNeeded === undefined) return undefined;
    if (array.elementSize === 4) {
        // Long element: value pair in R0/R1, index at R2.
        // Byte index takes the page-advance pointer form,
        // Number index scales by four; the sequential,
        // strided and derived forms never claim a Long
        // element. A plain Long variable value stores
        // straight from its slot when the index is pure, a
        // literal value stores as immediates after the
        // pointer setup.
        if (Math.max(valueNeeded, 2 + indexNeeded) > ZP_REGISTER_COUNT) return undefined;
        const valueToken = zpUnwrapExpr(ast.childs[2]);
        const valueLong = zpLongVariable(valueToken);
        const literalValue = zpLongConstant(ast.childs[2]);
        const useDirect = valueLong !== undefined && zpIsPureExpr(ast.childs[1]);
        const store = (pointer: string): Assembly => {
            const asm: Assembly = [];
            for (let k = 0; k < 4; k++) {
                if (k > 0) asm.push("INY");
                asm.push(useDirect
                    ? `LDA ${valueLong!.address + k}`
                    : literalValue !== undefined
                        ? `LDA #${zpLongBytes(literalValue)[k]}`
                        : `LDA ${zpLongRegBytes(0)[k]}`);
                asm.push(`STA (${pointer}),Y`);
            }
            return asm;
        };
        const valueAsm = useDirect || literalValue !== undefined
            ? [] : compileLongExpr(ast.childs[2], 0);
        if (zpIsByteExpr(ast.childs[1]) || zpExprProvablyByteRange(ast.childs[1])) {
            const directIndex = zpIsByteExpr(ast.childs[1])
                ? zpDirectScalar(ast.childs[1]) : undefined;
            const indexInX = zpIsXIndex(ast.childs[1]);
            const cached = S.zpBaseCache.get(array.address);
            const baseLo = cached ?? `${array.address}`;
            const baseHi = cached !== undefined ? `${cached}+1` : `${array.address + 1}`;
            const loadIndex = directIndex !== undefined
                ? [`LDA ${directIndex.address}`]
                : indexInX ? ["TXA"] : ["LDA R2"];
            return [
                `; zp-registers: change ${ast.childs[0].txt} Long element at byte index, Y=(index*4)&255 and TOS base advanced index/64 pages, STA (TOS),Y, no 16-bit stack`,
                ...valueAsm,
                ...(directIndex !== undefined || indexInX
                    ? [] : compileExprToZpRegister(ast.childs[1], 2, false)),
                ...loadIndex,
                "ASL",
                "ASL",
                "TAY",
                ...loadIndex,
                "LSR", "LSR", "LSR", "LSR", "LSR", "LSR",
                "CLC",
                `ADC ${baseHi}`,
                "STA TOS+1",
                `LDA ${baseLo}`,
                "STA TOS",
                ...store("TOS"),
            ];
        }
        const literalIndex = zpConstantLiteral(ast.childs[1]);
        if (literalIndex !== undefined) {
            return [
                `; zp-registers: change ${ast.childs[0].txt} Long element at literal index ${literalIndex}, STA (TOS),Y, no 16-bit stack`,
                ...valueAsm,
                ...zpElementPointerLiteralIndexAsm(literalIndex, array),
                "LDY #0",
                ...store("TOS"),
            ];
        }
        return [
            `; zp-registers: change ${ast.childs[0].txt} Long element at index in R2 scaled by four, STA (TOS),Y, no 16-bit stack`,
            ...valueAsm,
            ...compileExprToZpRegister(ast.childs[1], 2),
            ...zpScaleIndexAsm(2, 4),
            ...zpElementPointerAsm(2, array.address),
            "LDY #0",
            ...store("TOS"),
        ];
    }
    if (Math.max(valueNeeded, 1 + indexNeeded) > ZP_REGISTER_COUNT) return undefined;
    // A plain variable as the value stores straight from its
    // slot, no R0 round trip. It is read after the index setup,
    // so the index expression must be pure (no write can change
    // the variable between the two); a sequential access does
    // not evaluate its index at all.
    const valueToken = zpUnwrapExpr(ast.childs[2]);
    const valueScalar = zpScalarVariable(valueToken);
    const directValue = valueScalar !== undefined && !zpIsXIndex(valueToken)
        && (valueScalar.size === array.elementSize
            || (valueScalar.size === 1 && array.elementSize === 2))
        ? valueScalar : undefined;
    const storeDirect = (storePointer: string): Assembly => [
        `LDA ${directValue!.address}`,
        `STA (${storePointer}),Y`,
        ...(array.elementSize === 2 ? [
            "INY",
            directValue!.size === 2 ? `LDA ${directValue!.address + 1}` : "LDA #0",
            `STA (${storePointer}),Y`,
        ] : []),
    ];
    // Read-modify-write on a byte element: change a i
    // [[a at i] op x] with a pure index and a pure other
    // operand computes the element address once, loads the
    // element, applies op and stores through the same TOS
    // pointer, instead of evaluating the index and the
    // address for the load and again for the store. The
    // other operand may read other elements; it cannot write,
    // so the loaded value is the pre-store value as in the
    // plain form.
    // Only on the general TOS path: byte-range indices, static
    // arrays and the sequential/strided/scan/derived plans
    // already address the element more cheaply than this form.
    if (array.elementSize === 1 && zpIsPureExpr(ast.childs[1])
        && !zpExprProvablyByteRange(ast.childs[1])
        && S.zpStridedAccesses?.get(ast) === undefined
        && S.zpScanAccesses?.get(ast) === undefined
        && zpSeqArrayAccess(ast) === undefined
        && zpDerivedIndex(ast, array) === undefined) {
        const sameExpr = (a: Token, b: Token): boolean => {
            const left = zpUnwrapExpr(a);
            const right = zpUnwrapExpr(b);
            if (left.type !== right.type || left.childs.length !== right.childs.length) {
                return false;
            }
            if (left.type === "word") {
                return zpValueDef(left)?.token === zpValueDef(right)?.token
                    && left.childs.length === 0;
            }
            if (left.type === "literal") return left.txt === right.txt;
            return left.childs.every((child, i) => sameExpr(child, right.childs[i]));
        };
        const value = zpUnwrapExpr(ast.childs[2]);
        const ops: Record<string, string> = {
            band: "AND", bor: "ORA", bxor: "EOR", plus: "ADC", minus: "SBC",
        };
        if (value.childs.length === 2 && ops[value.type] !== undefined) {
            const isSelfAt = (side: Token): boolean => {
                const at = zpUnwrapExpr(side);
                return at.type === "at" && at.childs.length === 2
                    && zpArrayVariable(at.childs[0])?.defToken === array.defToken
                    && sameExpr(at.childs[1], ast.childs[1]);
            };
            const selfSide = isSelfAt(value.childs[0]) ? 0
                : isSelfAt(value.childs[1]) ? 1 : -1;
            // plus/band/bor/bxor commute; minus only with the
            // element on the left.
            if (selfSide >= 0 && (value.type !== "minus" || selfSide === 0)) {
                const other = value.childs[1 - selfSide];
                if (zpIsPureExpr(other)
                    && zpExprRegistersNeeded(other) !== undefined
                    && 1 + zpExprRegistersNeeded(other)! <= ZP_REGISTER_COUNT) {
                    return [
                        `; zp-registers: change ${ast.childs[0].txt} byte element read-modify-write ${value.type}, element address computed once into TOS, no 16-bit stack`,
                        ...compileExprToZpRegister(ast.childs[1], 0, true),
                        ...zpElementPointerAsm(0, array.address),
                        "LDY #0",
                        "LDA (TOS),Y",
                        "STA R0",
                        ...compileExprToZpRegister(other, 1, false),
                        "LDA R0",
                        ...(value.type === "plus" ? ["CLC"]
                            : value.type === "minus" ? ["SEC"] : []),
                        `${ops[value.type]} R1`,
                        "LDY #0",
                        "STA (TOS),Y",
                    ];
                }
            }
        }
    }
    const stridedAccess = S.zpStridedAccesses?.get(ast);
    if (stridedAccess !== undefined) {
        // Element through the strided pointer, low byte at
        // Y=0 and a number element's high byte at Y=1. The
        // value is fully evaluated before the store, so a
        // strided read of the same element in the value
        // sees the pre-store value, as in the plain form.
        // A byte value stored into a number element is
        // zero-extended, as in the plain form.
        const stridedPointer = stridedAccess.pointer;
        const numberElement = stridedAccess.elementSize === 2;
        const storeHigh = (high: string): Assembly => numberElement
            ? ["INY", high, `STA (${stridedPointer}),Y`] : [];
        const literal = zpConstantLiteral(ast.childs[2]);
        if (literal !== undefined) {
            return [
                `; zp-registers: change ${ast.childs[0].txt} strided element at (${stridedPointer}),Y, literal value, STA (${stridedPointer}),Y, no 16-bit stack`,
                `LDA #${literal & 255}`,
                ...(S.zpStridedYZero ? [] : ["LDY #0"]),
                `STA (${stridedPointer}),Y`,
                ...storeHigh(`LDA #${(literal >> 8) & 255}`),
            ];
        }
        if (directValue !== undefined) {
            return [
                `; zp-registers: change ${ast.childs[0].txt} strided element at (${stridedPointer}),Y, value straight from variable slot, STA (${stridedPointer}),Y, no 16-bit stack`,
                `LDA ${directValue.address}`,
                ...(S.zpStridedYZero ? [] : ["LDY #0"]),
                `STA (${stridedPointer}),Y`,
                ...storeHigh(directValue.size === 2
                    ? `LDA ${directValue.address + 1}` : "LDA #0"),
            ];
        }
        // The accumulator form only carries a byte: for a
        // number element it is the zero-extended store of a
        // byte-typed value, never the truncation of a
        // number value (that takes the register form).
        const accumulator = !numberElement
            || ast.childs[2].out === "byte" || ast.childs[2].out === "bool"
            ? compileByteExprToAccumulator(ast.childs[2]) : undefined;
        if (accumulator !== undefined) {
            return [
                `; zp-registers: change ${ast.childs[0].txt} strided element at (${stridedPointer}),Y, value in accumulator, STA (${stridedPointer}),Y, no 16-bit stack`,
                ...accumulator,
                ...(S.zpStridedYZero ? [] : ["LDY #0"]),
                `STA (${stridedPointer}),Y`,
                ...storeHigh("LDA #0"),
            ];
        }
        return [
            `; zp-registers: change ${ast.childs[0].txt} strided element at (${stridedPointer}),Y, STA (${stridedPointer}),Y, no 16-bit stack`,
            ...compileExprToZpRegister(ast.childs[2], 0, numberElement),
            ...(S.zpStridedYZero ? [] : ["LDY #0"]),
            "LDA R0",
            `STA (${stridedPointer}),Y`,
            ...storeHigh("LDA R0+1"),
        ];
    }
    const scanAccess = S.zpSeqCopyOffset === undefined ? S.zpScanAccesses?.get(ast) : undefined;
    if (scanAccess !== undefined) {
        const accumulator = array.elementSize === 1
            ? compileByteExprToAccumulator(ast.childs[2]) : undefined;
        if (accumulator !== undefined) {
            return [
                `; zp-registers: change ${ast.childs[0].txt} scan element at (${scanAccess.pointer}),Y, value in accumulator, STA (${scanAccess.pointer}),Y, no 16-bit stack`,
                ...accumulator,
                "LDY #0",
                `STA (${scanAccess.pointer}),Y`,
            ];
        }
        return [
            `; zp-registers: change ${ast.childs[0].txt} scan element at (${scanAccess.pointer}),Y, STA (${scanAccess.pointer}),Y, no 16-bit stack`,
            ...compileExprToZpRegister(ast.childs[2], 0, array.elementSize === 2),
            "LDY #0",
            "LDA R0",
            `STA (${scanAccess.pointer}),Y`,
            ...(array.elementSize === 2
                ? ["INY", "LDA R0+1", `STA (${scanAccess.pointer}),Y`] : []),
        ];
    }
    const seqAccess = zpSeqArrayAccess(ast);
    if (seqAccess !== undefined) {
        const { seq, offset } = seqAccess;
        if (S.zpSeqPageY) {
            // Y is the page offset and is never reloaded:
            // value from a sequential element, a variable
            // slot (truncating to the byte element) or a
            // literal, stored through the destination
            // pointer. The page body plan admits only
            // these shapes.
            const valueAt = zpUnwrapExpr(ast.childs[2]);
            const valueSeq = valueAt.type === "at"
                ? zpSeqArrayAccess(valueAt) : undefined;
            if (zpIsForeachValue(ast.childs[2])) {
                return [
                    `; zp-registers: change ${seq.name} page sequential element at (${seq.pointer}),Y, value is foreach element ${S.zpForeachValue!.name} at (${S.zpForeachValue!.pointer}),Y, LDA/STA (${seq.pointer}),Y, no 16-bit stack`,
                    `LDA (${S.zpForeachValue!.pointer}),Y`,
                    `STA (${seq.pointer}),Y`,
                ];
            }
            if (valueSeq !== undefined) {
                return [
                    `; zp-registers: change ${seq.name} page sequential element at (${seq.pointer}),Y, value from ${valueSeq.seq.name} at (${valueSeq.seq.pointer}),Y, LDA/STA (${seq.pointer}),Y, no 16-bit stack`,
                    `LDA (${valueSeq.seq.pointer}),Y`,
                    `STA (${seq.pointer}),Y`,
                ];
            }
            if (valueScalar !== undefined) {
                return [
                    `; zp-registers: change ${seq.name} page sequential element at (${seq.pointer}),Y, value straight from variable slot, STA (${seq.pointer}),Y, no 16-bit stack`,
                    `LDA ${valueScalar.address}`,
                    `STA (${seq.pointer}),Y`,
                ];
            }
            const literal = zpConstantLiteral(ast.childs[2]);
            if (literal !== undefined) {
                return [
                    `; zp-registers: change ${seq.name} page sequential element at (${seq.pointer}),Y, literal value, STA (${seq.pointer}),Y, no 16-bit stack`,
                    `LDA #${literal & 255}`,
                    `STA (${seq.pointer}),Y`,
                ];
            }
            return undefined;
        }
        if (S.zpSeqAbsoluteY && seq.staticLabel !== undefined) {
            const label = seq.staticLabel;
            if (zpIsForeachValue(ast.childs[2])
                && S.zpForeachValue!.staticLabel !== undefined) {
                const srcLabel = S.zpForeachValue!.staticLabel;
                const srcOffset = S.zpSeqCopyOffset! * S.zpForeachValue!.elementSize;
                return [
                    `; zp-registers: change ${seq.name} static sequential element at ${label}+${offset},Y, value is foreach element ${S.zpForeachValue!.name} at ${srcLabel}+${srcOffset},Y, LDA/STA absolute,Y, no 16-bit stack`,
                    `LDA ${srcLabel}+${srcOffset},Y`,
                    `STA ${label}+${offset},Y`,
                    ...(seq.elementSize === 2 ? [
                        S.zpForeachValue!.elementSize === 2
                            ? `LDA ${srcLabel}+${srcOffset + 1},Y` : "LDA #0",
                        `STA ${label}+${offset + 1},Y`,
                    ] : []),
                ];
            }
            if (directValue !== undefined && !zpIsForeachValue(ast.childs[2])) {
                return [
                    `; zp-registers: change ${seq.name} static sequential element at ${label}+${offset},Y, value straight from variable slot, STA absolute,Y, no 16-bit stack`,
                    `LDA ${directValue.address}`,
                    `STA ${label}+${offset},Y`,
                    ...(seq.elementSize === 2 ? [
                        directValue.size === 2 ? `LDA ${directValue.address + 1}` : "LDA #0",
                        `STA ${label}+${offset + 1},Y`,
                    ] : []),
                ];
            }
            const valueAt = zpUnwrapExpr(ast.childs[2]);
            const valueSeq = valueAt.type === "at"
                ? zpSeqArrayAccess(valueAt) : undefined;
            if (valueSeq !== undefined && valueSeq.seq.staticLabel !== undefined
                && valueSeq.seq.elementSize === seq.elementSize) {
                // Copy shape: LDA src+offset,Y / STA dst+offset,Y,
                // Y (the byte offset) untouched by both.
                const srcLabel = valueSeq.seq.staticLabel;
                const srcOffset = valueSeq.offset;
                return [
                    `; zp-registers: change ${seq.name} static sequential element at ${label}+${offset},Y, value from ${valueSeq.seq.name} at ${srcLabel}+${srcOffset},Y, LDA/STA absolute,Y, no 16-bit stack`,
                    `LDA ${srcLabel}+${srcOffset},Y`,
                    `STA ${label}+${offset},Y`,
                    ...(seq.elementSize === 2 ? [
                        `LDA ${srcLabel}+${srcOffset + 1},Y`,
                        `STA ${label}+${offset + 1},Y`,
                    ] : []),
                ];
            }
            const literal = zpConstantLiteral(ast.childs[2]);
            if (literal !== undefined) {
                return [
                    `; zp-registers: change ${seq.name} static sequential element at ${label}+${offset},Y, literal value, STA absolute,Y, no 16-bit stack`,
                    `LDA #${literal & 255}`,
                    `STA ${label}+${offset},Y`,
                    ...(seq.elementSize === 2 ? [
                        `LDA #${(literal >> 8) & 255}`,
                        `STA ${label}+${offset + 1},Y`,
                    ] : []),
                ];
            }
            return undefined;
        }
        if (zpIsForeachValue(ast.childs[2])) {
            const value = S.zpForeachValue!;
            const srcOffset = S.zpSeqCopyOffset! * value.elementSize;
            return [
                `; zp-registers: change ${seq.name} sequential element at (${seq.pointer})+${offset}, value is foreach element ${value.name} at (${value.pointer})+${srcOffset}, LDA/STA (${seq.pointer}),Y, no 16-bit stack`,
                `LDY #${srcOffset}`,
                `LDA (${value.pointer}),Y`,
                ...(offset !== srcOffset ? [`LDY #${offset}`] : []),
                `STA (${seq.pointer}),Y`,
                ...(seq.elementSize === 2 ? [
                    "INY",
                    value.elementSize === 2
                        ? `LDA (${value.pointer}),Y` : "LDA #0",
                    `STA (${seq.pointer}),Y`,
                ] : []),
            ];
        }
        if (seq.elementSize === 1) {
            const accumulator = compileByteExprToAccumulator(ast.childs[2]);
            if (accumulator !== undefined) {
                return [
                    `; zp-registers: change ${seq.name} sequential element, value in accumulator, STA (${seq.pointer}),Y, no 16-bit stack`,
                    ...accumulator,
                    `LDY #${offset}`,
                    `STA (${seq.pointer}),Y`,
                ];
            }
        }
        if (directValue !== undefined) {
            return [
                `; zp-registers: change ${seq.name} sequential element at (${seq.pointer})+${offset}, value straight from variable slot, STA (${seq.pointer}),Y, no 16-bit stack`,
                `LDY #${offset}`,
                ...storeDirect(seq.pointer),
            ];
        }
        // Multiply-accumulate on the element itself:
        // change C idx [C at idx] + [a * b] folds the
        // element into the multiply's accumulator, captured
        // through the sequential pointer after the operands
        // evaluate (pure, so the element is unchanged), and
        // every exit stores back through the same pointer.
        // The mirrored plus form is the same sum.
        if (seq.elementSize === 2) {
            const value = zpUnwrapExpr(ast.childs[2]);
            if (value.type === "plus" && value.childs.length === 2
                && zpIsPureExpr(ast.childs[2])) {
                const sides = [zpUnwrapExpr(value.childs[0]),
                    zpUnwrapExpr(value.childs[1])];
                for (let side = 0; side < 2; side++) {
                    const at = sides[side];
                    const mult = sides[1 - side];
                    if (at.type !== "at" || mult.type !== "mult") continue;
                    const atAccess = zpSeqArrayAccess(at);
                    if (atAccess === undefined
                        || atAccess.seq.pointer !== seq.pointer
                        || atAccess.offset !== offset
                        || atAccess.seq.name !== seq.name) continue;
                    if (zpMultConstant(mult) !== undefined
                        || S.zpMultCseStores.has(mult)
                        || S.zpMultCseReuses.has(mult)) continue;
                    const pointer = seq.pointer;
                    return [
                        `; zp-registers: change ${seq.name} sequential element at (${pointer})+${offset} multiply-accumulate in place, no 16-bit stack`,
                        ...compileExprToZpRegister(mult, 0, true, {
                            init: (acch) => [
                                `; zp: multiply-accumulate into (${pointer})+${offset}, accumulator starts at the element`,
                                `LDY #${offset + 1}`,
                                `LDA (${pointer}),Y`,
                                `STA ${acch}`,
                                `LDY #${offset}`,
                                `LDA (${pointer}),Y`,
                                "TAY",
                            ],
                            storeAcc: (acch) => [
                                "TYA",
                                `LDY #${offset}`,
                                `STA (${pointer}),Y`,
                                "INY",
                                `LDA ${acch}`,
                                `STA (${pointer}),Y`,
                            ],
                            storeFinal: (m, mh, acch) => [
                                "CLC",
                                "TYA",
                                `ADC ${m}`,
                                `LDY #${offset}`,
                                `STA (${pointer}),Y`,
                                "INY",
                                `LDA ${acch}`,
                                `ADC ${mh}`,
                                `STA (${pointer}),Y`,
                            ],
                        }),
                    ];
                }
            }
        }
        return [
            `; zp-registers: change ${seq.name} sequential element at (${seq.pointer})+${offset}, STA (${seq.pointer}),Y, no 16-bit stack`,
            ...compileExprToZpRegister(ast.childs[2], 0, seq.elementSize === 2),
            `LDY #${offset}`,
            "LDA R0",
            `STA (${seq.pointer}),Y`,
            ...(seq.elementSize === 2 ? ["INY", "LDA R0+1", `STA (${seq.pointer}),Y`] : []),
        ];
    }
    // Static byte array, compile-time base: literal and
    // direct byte indices store absolute with the value in
    // the accumulator; a computed byte index evaluates the
    // value into R0 first, then the index across to Y.
    const staticEntry = array.elementSize === 1
        && zpDerivedIndex(ast, array) === undefined
        ? S.zpStaticByDef.get(array.defToken) : undefined;
    if (staticEntry !== undefined && staticEntry.slotAddress === array.address) {
        const label = staticEntry.label;
        const literalIndex = zpConstantLiteral(ast.childs[1]);
        if (literalIndex !== undefined && literalIndex < staticEntry.length) {
            const accumulator = compileByteExprToAccumulator(ast.childs[2]);
            if (accumulator !== undefined) {
                return [
                    `; zp-registers: change ${ast.childs[0].txt} static element at literal index ${literalIndex}, value in accumulator, STA absolute, no 16-bit stack`,
                    ...accumulator,
                    `STA ${label}+${literalIndex}`,
                ];
            }
            return [
                `; zp-registers: change ${ast.childs[0].txt} static element at literal index ${literalIndex}, STA absolute, no 16-bit stack`,
                ...compileExprToZpRegister(ast.childs[2], 0, false),
                "LDA R0",
                `STA ${label}+${literalIndex}`,
            ];
        }
        const ySetup = zpByteIndexYSetup(ast.childs[1]);
        if (ySetup !== undefined) {
            const accumulator = compileByteExprToAccumulator(ast.childs[2]);
            if (accumulator !== undefined) {
                return [
                    `; zp-registers: change ${ast.childs[0].txt} static element at byte index, value in accumulator, STA absolute,Y, no 16-bit stack`,
                    ...accumulator,
                    ...ySetup,
                    `STA ${label},Y`,
                ];
            }
        }
        if (zpIsByteExpr(ast.childs[1]) || zpExprProvablyByteRange(ast.childs[1])) {
            const indexAccumulator = compileByteExprToAccumulator(ast.childs[1]);
            if (indexAccumulator !== undefined) {
                const useDirectValue = directValue !== undefined
                    && zpIsPureExpr(ast.childs[1]);
                return [
                    `; zp-registers: change ${ast.childs[0].txt} static element at computed byte index, STA absolute,Y, no 16-bit stack`,
                    ...(useDirectValue ? [] : compileExprToZpRegister(ast.childs[2], 0, false)),
                    ...indexAccumulator,
                    "TAY",
                    useDirectValue ? `LDA ${directValue!.address}` : "LDA R0",
                    `STA ${label},Y`,
                ];
            }
        }
    }
    if (zpIsByteExpr(ast.childs[1]) || zpExprProvablyByteRange(ast.childs[1])) {
        // Byte index, or a number index provably in byte range:
        // STA (base),Y. Value (R0) and index (R1, low byte only
        // for a number index expression) are evaluated first; Y
        // and the TOS base are set up after both, so a nested
        // access in either sub-expression cannot clobber them,
        // and R0 survives the setup.
        const derived = zpDerivedIndex(ast, array);
        if (derived !== undefined) {
            return [
                `; zp-registers: change ${ast.childs[0].txt} element at derived pointer (${derived.pointer}),Y, invariant offset hoisted, no 16-bit stack`,
                ...compileExprToZpRegister(ast.childs[2], 0, false),
                ...compileExprToZpRegister(derived.expr, 1, false),
                "LDY R1",
                "LDA R0",
                `STA (${derived.pointer}),Y`,
            ];
        }
        const directIndex = zpDirectScalar(ast.childs[1]);
        const indexInX = zpIsXIndex(ast.childs[1]);
        const pointer = zpCachedBasePointer(array);
        // Accumulator value only through a cached base: loading
        // the base into TOS would clobber A before the store.
        // An X index transfers through TOS as scratch (STX/LDY),
        // since TXA would clobber the value in A.
        if (array.elementSize === 1 && indexInX && pointer !== "TOS") {
            const accumulator = compileByteExprToAccumulator(ast.childs[2]);
            if (accumulator !== undefined) {
                return [
                    `; zp-registers: change ${ast.childs[0].txt} element at X index, value in accumulator, STA (${pointer}),Y, no 16-bit stack`,
                    ...accumulator,
                    "STX TOS",
                    "LDY TOS",
                    `STA (${pointer}),Y`,
                ];
            }
        }
        if (array.elementSize === 1 && directIndex !== undefined && pointer !== "TOS") {
            const accumulator = compileByteExprToAccumulator(ast.childs[2]);
            if (accumulator !== undefined) {
                return [
                    `; zp-registers: change ${ast.childs[0].txt} element at byte index, value in accumulator, STA (${pointer}),Y, no 16-bit stack`,
                    ...accumulator,
                    ...zpByteIndexBaseAsm(1, array, directIndex.address).asm,
                    `STA (${pointer}),Y`,
                ];
            }
        }
        // Computed byte index through a cached base: the value
        // evaluates into R0 (or stores straight from its slot),
        // the index into the accumulator and across to Y.
        if (array.elementSize === 1 && directIndex === undefined && !indexInX
            && pointer !== "TOS") {
            const indexAccumulator = compileByteExprToAccumulator(ast.childs[1]);
            if (indexAccumulator !== undefined) {
                const useDirectValue = directValue !== undefined
                    && zpIsPureExpr(ast.childs[1]);
                return [
                    `; zp-registers: change ${ast.childs[0].txt} element at computed byte index, STA (${pointer}),Y, no 16-bit stack`,
                    ...(useDirectValue ? [] : compileExprToZpRegister(ast.childs[2], 0, false)),
                    ...indexAccumulator,
                    "TAY",
                    useDirectValue ? `LDA ${directValue!.address}` : "LDA R0",
                    `STA (${pointer}),Y`,
                ];
            }
        }
        const base = zpByteIndexBaseAsm(1, array, directIndex?.address, indexInX, ast.childs[1]);
        const useDirect = directValue !== undefined && zpIsPureExpr(ast.childs[1]);
        const store = (storePointer: string): Assembly => useDirect
            ? storeDirect(storePointer)
            : [
                "LDA R0",
                `STA (${storePointer}),Y`,
                ...(array.elementSize === 2 ? ["INY", "LDA R0+1", `STA (${storePointer}),Y`] : []),
            ];
        if (base.pagePointer !== undefined) {
            const id = S.zpLabelIndex++;
            return [
                `; zp-registers: change ${ast.childs[0].txt} element at byte index, STA (${base.pointer}),Y or (${base.pagePointer}),Y on offset carry, no 16-bit stack`,
                ...(useDirect ? [] : compileExprToZpRegister(ast.childs[2], 0, true)),
                ...(directIndex !== undefined || indexInX ? [] : compileExprToZpRegister(ast.childs[1], 1, false)),
                ...base.asm,
                `BCS zp_change_page_${id}`,
                ...store(base.pointer),
                `JMP zp_change_done_${id}`,
                `zp_change_page_${id}:`,
                ...store(base.pagePointer),
                `zp_change_done_${id}:`,
            ];
        }
        return [
            `; zp-registers: change ${ast.childs[0].txt} element at byte index, STA (${base.pointer}),Y, no 16-bit stack`,
            ...(useDirect ? [] : compileExprToZpRegister(ast.childs[2], 0, array.elementSize === 2)),
            ...(directIndex !== undefined || indexInX ? [] : compileExprToZpRegister(ast.childs[1], 1, false)),
            ...base.asm,
            ...store(base.pointer),
        ];
    }
    const useDirect = directValue !== undefined && zpIsPureExpr(ast.childs[1]);
    // A literal value stores straight from the accumulator
    // after the pointer setup; it is pure, so evaluating it
    // after the index instead of before is unobservable.
    const literalValue = useDirect ? undefined : zpConstantLiteral(ast.childs[2]);
    const store = useDirect ? storeDirect("TOS")
        : literalValue !== undefined ? [
            `LDA #${literalValue & 255}`,
            "STA (TOS),Y",
            ...(array.elementSize === 2
                ? ["INY", `LDA #${(literalValue >> 8) & 255}`, "STA (TOS),Y"] : []),
        ] : [
            "LDA R0",
            "STA (TOS),Y",
            ...(array.elementSize === 2 ? ["INY", "LDA R0+1", "STA (TOS),Y"] : []),
        ];
    const valueAsm = useDirect || literalValue !== undefined ? []
        : compileExprToZpRegister(ast.childs[2], 0, array.elementSize === 2);
    const indexToken = zpUnwrapExpr(ast.childs[1]);
    const indexScalar = zpScalarVariable(indexToken);
    const slotPointer = indexScalar !== undefined && !zpIsXIndex(indexToken)
        ? zpElementPointerSlotIndexAsm(indexScalar, array) : undefined;
    if (slotPointer !== undefined) {
        return [
            `; zp-registers: change ${ast.childs[0].txt} element at slot-direct index ${indexToken.txt} at ${indexScalar!.address}${literalValue !== undefined ? ", literal value" : ""}, no 16-bit stack`,
            ...valueAsm,
            ...slotPointer,
            "LDY #0",
            ...store,
        ];
    }
    const literalIndex = zpConstantLiteral(ast.childs[1]);
    if (literalIndex !== undefined) {
        return [
            `; zp-registers: change ${ast.childs[0].txt} element at literal index ${literalIndex}${literalValue !== undefined ? ", literal value" : ""}, no 16-bit stack`,
            ...valueAsm,
            ...zpElementPointerLiteralIndexAsm(literalIndex, array),
            "LDY #0",
            ...store,
        ];
    }
    return [
        `; zp-registers: change ${ast.childs[0].txt} element, no 16-bit stack`,
        ...valueAsm,
        ...compileExprToZpRegister(ast.childs[1], 1),
        ...zpScaleIndexAsm(1, array.elementSize),
        ...zpElementPointerAsm(1, array.address),
        "LDY #0",
        ...store,
    ];
}

// Compare-swap idiom on adjacent elements, inside a counted
// loop where the sequential element pointer is already active
// (unrolled copies and the sequential remainder):
//
//   x: a at j
//   y: a at [j + 1]
//   if x > y [change a j y  change a [j + 1] x]
//
// and the mirror/relational variants (assignments in either
// order, condition operands in either order, any of > >= < <=,
// the two changes in either order). The plain form loads both
// elements into the x/y slots, subtracts to compare, then
// stores both slots back crossed. The idiom interleaves load
// and compare the way Oscar64 does: the high byte of the left
// element goes to its slot, the high byte of the right element
// is compared in the accumulator before either low byte is
// loaded, so a high-byte decision never touches the lows; on
// equal highs the left low goes to its slot and the right low
// is compared in the accumulator, still live for the swap
// store. The right element is never materialised in its slot
// and the left low is only loaded when the highs tie, so x/y
// must be dead outside the pattern: every read of either
// variable in the whole program must be a read of a
// compare-swap pattern (this one, or another whose shape
// checks out in the current sequential context). That is the
// same whole-program reads proof the derived-pointer fusion
// uses. Byte elements take the one-byte form of the same
// sequence. Equality conditions, a body other than the two
// crossed changes, non-adjacent or non-sequential accesses and
// variables read elsewhere keep the plain form.
export type ZpCmpSwap = {
    pointer: string, offset: number, elementSize: number,
    staticLabel?: string,
    leftAddress: number, rightAddress: number,
    relation: TokenType, readTokens: Set<Token>,
    leftDef: Token, rightDef: Token,
};

export function zpCmpSwapShape(statements: Token[], i: number): ZpCmpSwap | undefined {
    if (i + 2 >= statements.length) return undefined;
    const assign = [statements[i], statements[i + 1]];
    const ifStatement = statements[i + 2];
    if (ifStatement.type !== "if" || ifStatement.childs.length !== 2) return undefined;
    type Side = {
        varToken: Token, def: Token, address: number,
        at: Token, offset: number,
    };
    const sides: Side[] = [];
    let arrayAddress: number | undefined;
    let elementSize: number | undefined;
    let pointer: string | undefined;
    let staticLabel: string | undefined;
    for (const statement of assign) {
        if (statement.type !== "set_word" || statement.childs.length !== 1) return undefined;
        const variable = zpScalarVariable(statement);
        const def = zpValueDef(statement);
        if (variable === undefined || def === undefined) return undefined;
        // The variable slots must not alias the cache slots,
        // the loop index slot or each other.
        if (variable.address + variable.size > 0xa3 && variable.address <= 0xaa) return undefined;
        if (S.zpSeqIndexInc !== undefined && variable.address === S.zpSeqIndexInc.address) return undefined;
        if (S.zpXIndex !== undefined && variable.address === S.zpXIndex.address) return undefined;
        const at = zpUnwrapExpr(statement.childs[0]);
        if (at.type !== "at" || at.childs.length !== 2) return undefined;
        const array = zpArrayVariable(at.childs[0]);
        if (array === undefined) return undefined;
        if (variable.size !== array.elementSize) return undefined;
        const seqAccess = zpSeqArrayAccess(at);
        if (seqAccess === undefined) return undefined;
        if (arrayAddress === undefined) {
            arrayAddress = array.address;
            elementSize = array.elementSize;
            pointer = seqAccess.seq.pointer;
            staticLabel = seqAccess.seq.staticLabel;
        } else if (array.address !== arrayAddress
            || seqAccess.seq.pointer !== pointer
            || seqAccess.seq.staticLabel !== staticLabel) return undefined;
        // Variable slot disjoint from the array slot.
        if (variable.address < array.address + 4
            && array.address < variable.address + variable.size) return undefined;
        sides.push({
            varToken: statement, def: def.token,
            address: variable.address, at, offset: seqAccess.offset,
        });
    }
    if (sides[0].def === sides[1].def) return undefined;
    if (Math.abs(sides[0].address - sides[1].address) < elementSize!) return undefined;
    const left = sides[0].offset < sides[1].offset ? sides[0] : sides[1];
    const right = left === sides[0] ? sides[1] : sides[0];
    if (right.offset !== left.offset + elementSize!) return undefined;
    if (right.offset + elementSize! - 1 > 255) return undefined;
    const condition = zpUnwrapExpr(ifStatement.childs[0]);
    if (condition.childs.length !== 2) return undefined;
    if (condition.type !== "gt" && condition.type !== "gteq"
        && condition.type !== "lt" && condition.type !== "lteq") return undefined;
    // The idiom compares high bytes unsigned; a signed
    // promotion keeps the plain form.
    if (zpIsSignedCompare(condition)) return undefined;
    const operandDefs = condition.childs.map((operand) => {
        const token = zpUnwrapExpr(operand);
        return token.type === "word" && token.childs.length === 0
            ? zpValueDef(token)?.token : undefined;
    });
    let relation: TokenType;
    if (operandDefs[0] === left.def && operandDefs[1] === right.def) {
        relation = condition.type;
    } else if (operandDefs[0] === right.def && operandDefs[1] === left.def) {
        relation = condition.type === "gt" ? "lt"
            : condition.type === "lt" ? "gt"
            : condition.type === "gteq" ? "lteq" : "gteq";
    } else return undefined;
    const body = ifStatement.childs[1];
    if (body.type !== "block" || body.childs.length !== 2) return undefined;
    const readTokens = new Set<Token>();
    for (const operand of condition.childs) readTokens.add(zpUnwrapExpr(operand));
    const written = new Set<number>();
    for (const change of body.childs) {
        if (change.type !== "change" || change.childs.length !== 3) return undefined;
        const array = zpArrayVariable(change.childs[0]);
        if (array === undefined || array.address !== arrayAddress) return undefined;
        const seqAccess = zpSeqArrayAccess(change);
        if (seqAccess === undefined || seqAccess.seq.pointer !== pointer) return undefined;
        const value = zpUnwrapExpr(change.childs[2]);
        if (value.type !== "word" || value.childs.length !== 0) return undefined;
        const valueDef = zpValueDef(value)?.token;
        // Each element is written with the other element's
        // variable: the crossed store that makes it a swap.
        if (seqAccess.offset === left.offset && valueDef === right.def) {
            written.add(left.offset);
        } else if (seqAccess.offset === right.offset && valueDef === left.def) {
            written.add(right.offset);
        } else return undefined;
        readTokens.add(value);
    }
    if (written.size !== 2) return undefined;
    return {
        pointer: pointer!, offset: left.offset, elementSize: elementSize!,
        staticLabel,
        leftAddress: left.address, rightAddress: right.address,
        relation, readTokens, leftDef: left.def, rightDef: right.def,
    };
}

// A read of x/y outside this pattern is only harmless when it
// belongs to another compare-swap pattern whose shape checks
// out here (same sequential context): that pattern assigns
// the variables before reading them and does not need their
// slots materialised either.
export function zpCmpSwapReadOk(read: Token): boolean {
    let ifStatement: Token | undefined;
    if (read.parent !== undefined
        && (read.parent.type === "gt" || read.parent.type === "gteq"
            || read.parent.type === "lt" || read.parent.type === "lteq")) {
        ifStatement = read.parent.parent;
    } else if (read.parent?.type === "change") {
        ifStatement = read.parent.parent?.parent;
    }
    if (ifStatement?.type !== "if") return false;
    const block = ifStatement.parent;
    if (block === undefined) return false;
    const index = block.childs.indexOf(ifStatement);
    if (index < 2) return false;
    const shape = zpCmpSwapShape(block.childs, index - 2);
    return shape !== undefined && shape.readTokens.has(read);
}

export function zpCmpSwapPlan(statements: Token[], i: number): ZpCmpSwap | undefined {
    const shape = zpCmpSwapShape(statements, i);
    if (shape === undefined) return undefined;
    for (const def of [shape.leftDef, shape.rightDef]) {
        const reads = S.zpScalarReads.get(def) ?? [];
        if (!reads.every((read) => shape.readTokens.has(read)
            || zpCmpSwapReadOk(read))) return undefined;
    }
    return shape;
}

export function zpCmpSwapAsm(plan: ZpCmpSwap): Assembly {
    const { pointer, offset: o, relation } = plan;
    const id = S.zpLabelIndex++;
    const done = `zp_cmpswap_done_${id}`;
    const swapLow = `zp_cmpswap_swap_${id}`;
    const swapHigh = `zp_cmpswap_swaphi_${id}`;
    const comment = `; zp: compare-swap adjacent elements at (${pointer})+${o}, relation ${relation}, right element compared in accumulator, no 16-bit stack`;
    if (S.zpSeqAbsoluteY && plan.staticLabel !== undefined) {
        // Absolute,Y form: Y holds the byte offset of the left
        // element for the whole group, copy offsets fold into
        // the label, and no LDY/INY/DEY is emitted at all.
        const label = plan.staticLabel;
        const absComment = `; zp: compare-swap adjacent static elements at ${label}+${o},Y, relation ${relation}, right element compared in accumulator, no 16-bit stack`;
        if (plan.elementSize === 1) {
            const branches: Assembly =
                relation === "gt" ? [`BCS ${done}`]
                : relation === "gteq" ? [`BCC ${swapLow}`, `BEQ ${swapLow}`, `JMP ${done}`]
                : relation === "lt" ? [`BCC ${done}`, `BEQ ${done}`]
                : [`BCC ${done}`];
            return [
                absComment,
                `LDA ${label}+${o},Y`,
                `STA ${plan.leftAddress}`,
                `LDA ${label}+${o + 1},Y`,
                `CMP ${plan.leftAddress}`,
                ...branches,
                `${swapLow}:`,
                `STA ${label}+${o},Y`,
                `LDA ${plan.leftAddress}`,
                `STA ${label}+${o + 1},Y`,
                `${done}:`,
            ];
        }
        const highBranches: Assembly =
            relation === "gt" || relation === "gteq"
                ? [`BCC ${swapHigh}`, `BNE ${done}`]
                : [`BCC ${done}`, `BNE ${swapHigh}`];
        const lowBranches: Assembly =
            relation === "gt" ? [`BCS ${done}`]
            : relation === "gteq" ? [`BCC ${swapLow}`, `BEQ ${swapLow}`, `JMP ${done}`]
            : relation === "lt" ? [`BCC ${done}`, `BEQ ${done}`]
            : [`BCC ${done}`];
        return [
            absComment,
            `LDA ${label}+${o + 1},Y`,
            `STA ${plan.leftAddress + 1}`,
            `LDA ${label}+${o + 3},Y`,
            `CMP ${plan.leftAddress + 1}`,
            ...highBranches,
            `LDA ${label}+${o},Y`,
            `STA ${plan.leftAddress}`,
            `LDA ${label}+${o + 2},Y`,
            `CMP ${plan.leftAddress}`,
            ...lowBranches,
            `${swapLow}:`,
            `STA ${label}+${o},Y`,
            `LDA ${label}+${o + 3},Y`,
            `STA ${label}+${o + 1},Y`,
            `LDA ${plan.leftAddress}`,
            `STA ${label}+${o + 2},Y`,
            `LDA ${plan.leftAddress + 1}`,
            `STA ${label}+${o + 3},Y`,
            `JMP ${done}`,
            `${swapHigh}:`,
            `STA ${plan.rightAddress + 1}`,
            `LDA ${label}+${o},Y`,
            `STA ${plan.leftAddress}`,
            `LDA ${label}+${o + 2},Y`,
            `STA ${label}+${o},Y`,
            `LDA ${plan.rightAddress + 1}`,
            `STA ${label}+${o + 1},Y`,
            `LDA ${plan.leftAddress}`,
            `STA ${label}+${o + 2},Y`,
            `LDA ${plan.leftAddress + 1}`,
            `STA ${label}+${o + 3},Y`,
            `${done}:`,
        ];
    }
    if (plan.elementSize === 1) {
        // A = right, CMP left: carry clear means left > right,
        // zero means equal, carry set and nonzero left < right.
        const branches: Assembly =
            relation === "gt" ? [`BCS ${done}`]
            : relation === "gteq" ? [`BCC ${swapLow}`, `BEQ ${swapLow}`, `JMP ${done}`]
            : relation === "lt" ? [`BCC ${done}`, `BEQ ${done}`]
            : [`BCC ${done}`];
        return [
            comment,
            `LDY #${o}`,
            `LDA (${pointer}),Y`,
            `STA ${plan.leftAddress}`,
            `LDY #${o + 1}`,
            `LDA (${pointer}),Y`,
            `CMP ${plan.leftAddress}`,
            ...branches,
            `${swapLow}:`,
            "DEY",
            `STA (${pointer}),Y`,
            "INY",
            `LDA ${plan.leftAddress}`,
            `STA (${pointer}),Y`,
            `${done}:`,
        ];
    }
    // High bytes first: A = right high, CMP left high. Carry
    // clear means left > right, nonzero means left < right,
    // zero falls into the low-byte compare with A = right low
    // against the left low slot.
    const highBranches: Assembly =
        relation === "gt" || relation === "gteq"
            ? [`BCC ${swapHigh}`, `BNE ${done}`]
            : [`BCC ${done}`, `BNE ${swapHigh}`];
    const lowBranches: Assembly =
        relation === "gt" ? [`BCS ${done}`]
        : relation === "gteq" ? [`BCC ${swapLow}`, `BEQ ${swapLow}`, `JMP ${done}`]
        : relation === "lt" ? [`BCC ${done}`, `BEQ ${done}`]
        : [`BCC ${done}`];
    return [
        comment,
        `LDY #${o + 1}`,
        `LDA (${pointer}),Y`,
        `STA ${plan.leftAddress + 1}`,
        `LDY #${o + 3}`,
        `LDA (${pointer}),Y`,
        `CMP ${plan.leftAddress + 1}`,
        ...highBranches,
        `LDY #${o}`,
        `LDA (${pointer}),Y`,
        `STA ${plan.leftAddress}`,
        `LDY #${o + 2}`,
        `LDA (${pointer}),Y`,
        `CMP ${plan.leftAddress}`,
        ...lowBranches,
        // Swap decided on the low bytes: A = right low,
        // Y = o+2. The right high is reloaded from memory.
        `${swapLow}:`,
        "DEY",
        "DEY",
        `STA (${pointer}),Y`,
        `LDY #${o + 3}`,
        `LDA (${pointer}),Y`,
        `LDY #${o + 1}`,
        `STA (${pointer}),Y`,
        `LDY #${o + 2}`,
        `LDA ${plan.leftAddress}`,
        `STA (${pointer}),Y`,
        "INY",
        `LDA ${plan.leftAddress + 1}`,
        `STA (${pointer}),Y`,
        `JMP ${done}`,
        // Swap decided on the high bytes: A = right high,
        // Y = o+3, low bytes not loaded yet. Park the right
        // high in its (dead) slot, save the left low before
        // overwriting it, then store crossed.
        `${swapHigh}:`,
        `STA ${plan.rightAddress + 1}`,
        `LDY #${o}`,
        `LDA (${pointer}),Y`,
        `STA ${plan.leftAddress}`,
        `LDY #${o + 2}`,
        `LDA (${pointer}),Y`,
        `LDY #${o}`,
        `STA (${pointer}),Y`,
        "INY",
        `LDA ${plan.rightAddress + 1}`,
        `STA (${pointer}),Y`,
        "INY",
        `LDA ${plan.leftAddress}`,
        `STA (${pointer}),Y`,
        "INY",
        `LDA ${plan.leftAddress + 1}`,
        `STA (${pointer}),Y`,
        `${done}:`,
    ];
}

// The CRC inner-loop idiom as three statements:
//   mix: crc band 128        (or 32768 for a Number)
//   crc: crc shl 1
//   if mix = 128 [crc: crc bxor 29]
// The carry out of the shift is exactly the bit mix
// captured, so the compare against mix is redundant:
// ASL/ROL leaves it in carry and BCC skips the xor.
// mix itself is still stored by its own statement,
// compiled normally before the fused pair, so a later
// read of mix sees the same value as before; only the
// materialised compare (load, compare, branch, jump)
// goes away. The mask must be the top bit of the slot
// width and the shift exactly one, or carry would hold
// a different bit than mix captured.
export type ZpCarryShift = { address: number, size: number, poly: number };

export function zpCarryShiftPlan(
    statements: Token[], i: number,
): ZpCarryShift | undefined {
    if (i + 2 >= statements.length) return undefined;
    const unwrapCast = (token: Token): Token => {
        let unwrapped = zpUnwrapExpr(token);
        while ((unwrapped.type === "cast_byte"
            || unwrapped.type === "cast_number")
            && unwrapped.childs.length === 1) {
            unwrapped = zpUnwrapExpr(unwrapped.childs[0]);
        }
        return unwrapped;
    };
    const mixAssign = statements[i];
    const shiftAssign = statements[i + 1];
    const ifStatement = statements[i + 2];
    if (mixAssign.type !== "set_word" || mixAssign.childs.length !== 1
        || shiftAssign.type !== "set_word"
        || shiftAssign.childs.length !== 1
        || ifStatement.type !== "if"
        || ifStatement.childs.length !== 2) return undefined;
    const crcVar = zpScalarVariable(shiftAssign);
    const crcDef = zpValueDef(shiftAssign);
    const mixDef = zpValueDef(mixAssign);
    if (crcVar === undefined || crcDef === undefined
        || mixDef === undefined || mixDef === crcDef) return undefined;
    if (crcVar.size !== 1 && crcVar.size !== 2) return undefined;
    if (crcVar.address + crcVar.size > 256) return undefined;
    if (S.zpXIndex !== undefined
        && S.zpXIndex.address === crcVar.address) return undefined;
    const mask = crcVar.size === 1 ? 128 : 32768;
    const isCrcRead = (token: Token): boolean => {
        const unwrapped = unwrapCast(token);
        return unwrapped.type === "word"
            && unwrapped.childs.length === 0
            && zpValueDef(unwrapped) === crcDef;
    };
    const band = unwrapCast(mixAssign.childs[0]);
    if (band.type !== "band" || band.childs.length !== 2
        || !isCrcRead(band.childs[0])
        || zpConstantLiteral(band.childs[1]) !== mask) return undefined;
    const shl = unwrapCast(shiftAssign.childs[0]);
    if (shl.type !== "shl" || shl.childs.length !== 2
        || !isCrcRead(shl.childs[0])
        || zpConstantLiteral(shl.childs[1]) !== 1) return undefined;
    const condition = zpUnwrapExpr(ifStatement.childs[0]);
    if (condition.childs.length !== 2) return undefined;
    const condLeft = zpUnwrapExpr(condition.childs[0]);
    const condRight = zpConstantLiteral(condition.childs[1]);
    const mixRead = condLeft.type === "word"
        && condLeft.childs.length === 0
        && zpValueDef(condLeft) === mixDef;
    if (!mixRead) return undefined;
    const bitSet = (condition.type === "eq" && condRight === mask)
        || (condition.type === "gt" && condRight === 0);
    if (!bitSet) return undefined;
    const body = ifStatement.childs[1];
    const bodyStatements = body.type === "block" ? body.childs : [body];
    if (bodyStatements.length !== 1) return undefined;
    const xorAssign = bodyStatements[0];
    if (xorAssign.type !== "set_word"
        || xorAssign.childs.length !== 1
        || zpValueDef(xorAssign) !== crcDef) return undefined;
    const bxor = unwrapCast(xorAssign.childs[0]);
    if (bxor.type !== "bxor" || bxor.childs.length !== 2
        || !isCrcRead(bxor.childs[0])) return undefined;
    const poly = zpConstantLiteral(bxor.childs[1]);
    if (poly === undefined) return undefined;
    return { address: crcVar.address, size: crcVar.size, poly };
}

export function zpCarryShiftAsm(plan: ZpCarryShift): Assembly {
    const done = `zp_carry_shift_${S.zpLabelIndex++}`;
    const a = plan.address;
    if (plan.size === 1) {
        return [
            `; zp-registers: shift-and-xor on carry at ${a}, the captured top bit is the shift carry, no compare against mix`,
            `ASL ${a}`,
            `BCC ${done}`,
            `LDA ${a}`,
            `EOR #${plan.poly & 255}`,
            `STA ${a}`,
            `${done}:`,
        ];
    }
    return [
        `; zp-registers: shift-and-xor on carry at ${a}, the captured top bit is the shift carry, no compare against mix`,
        `ASL ${a}`,
        `ROL ${a + 1}`,
        `BCC ${done}`,
        `LDA ${a}`,
        `EOR #${plan.poly & 255}`,
        `STA ${a}`,
        `LDA ${a + 1}`,
        `EOR #${(plan.poly >> 8) & 255}`,
        `STA ${a + 1}`,
        `${done}:`,
    ];
}

// Stamp mix capture assignments whose variable is read
// nowhere but the fused carry-shift conditions: the
// capture store itself is then dead and the block
// compiler skips it when the pattern matches there (a
// pattern that fails to match at code generation, for
// example because the crc slot is the X loop index,
// compiles the capture normally, stamp or not). Any
// other read, inc, !addr, quoted or asm mention keeps
// the store.
export function zpMarkDeadMixStores(ast: Token): void {
    const captures = new Map<VarDefinitionValue, Token[]>();
    const conditionReads = new Set<Token>();
    const collect = (token: Token) => {
        if (token.simBody || token.type === "word_block") return;
        if (token.type === "block") {
            for (let i = 0; i + 2 < token.childs.length; i++) {
                if (zpCarryShiftPlan(token.childs, i) === undefined) continue;
                const mixAssign = token.childs[i];
                const mixDef = zpValueDef(mixAssign);
                if (mixDef === undefined) continue;
                if (!captures.has(mixDef)) captures.set(mixDef, []);
                captures.get(mixDef)!.push(mixAssign);
                const condition = zpUnwrapExpr(
                    token.childs[i + 2].childs[0]);
                conditionReads.add(zpUnwrapExpr(condition.childs[0]));
                i += 2;
            }
        }
        for (const child of token.childs) collect(child);
    };
    collect(ast);
    if (captures.size === 0) return;
    const blocked = new Set<VarDefinitionValue>();
    const scan = (token: Token, parent: Token | undefined, inAsm: boolean) => {
        if (token.simBody) return;
        if (token.type === "word_block" || inAsm) {
            for (const def of captures.keys()) {
                if (token.txt === def.token.txt
                    || token.txt.includes("{" + def.token.txt + "}")
                    || (inAsm && new RegExp(
                        "\\b" + def.token.txt + "\\b").test(token.txt))) {
                    blocked.add(def);
                }
            }
            if (token.type === "word_block") return;
        }
        if (token.type === "word" && token.childs.length === 0) {
            const def = zpValueDef(token);
            if (def !== undefined && captures.has(def)
                && !conditionReads.has(token)) {
                blocked.add(def);
            }
            return;
        }
        if (token.type === "inc" || token.type === "dec" || token.type === "addr") {
            const child = token.childs[0];
            const def = child !== undefined ? zpValueDef(child) : undefined;
            if (def !== undefined && captures.has(def)) blocked.add(def);
        }
        for (let i = 0; i < token.childs.length; i++) {
            if ((token.type === "arrow" || token.type === "set_arrow")
                && i === 1) continue;
            if ((token.type === "struct" || token.type === "new")
                && i === 0) continue;
            if (token.type === "foreach" && (i === 1 || i === 2)) continue;
            scan(token.childs[i], token, inAsm || token.type === "asm");
        }
    };
    scan(ast, undefined, false);
    for (const [def, assigns] of captures) {
        if (blocked.has(def)) continue;
        for (const assign of assigns) assign.deadStore = true;
    }
}

// A statement block containing a compare-swap or a
// carry-shift pattern: the pattern statements compile to
// the idiom, everything else through the normal
// machinery. Blocks without a pattern keep the generic
// compilation untouched.
export function compileBlockZpCmpSwap(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "block") return undefined;
    const plans = new Map<number, ZpCmpSwap>();
    const carryPlans = new Map<number, ZpCarryShift>();
    for (let i = 0; i + 2 < ast.childs.length; i++) {
        const carry = zpCarryShiftPlan(ast.childs, i);
        if (carry !== undefined) {
            carryPlans.set(i, carry);
            i += 2;
            continue;
        }
        const plan = zpCmpSwapPlan(ast.childs, i);
        if (plan !== undefined) {
            plans.set(i, plan);
            i += 2;
        }
    }
    if (plans.size === 0 && carryPlans.size === 0) return undefined;
    const ret: Assembly = [];
    for (let i = 0; i < ast.childs.length; i++) {
        const carry = carryPlans.get(i);
        if (carry !== undefined) {
            // The mix capture statement compiles normally,
            // unless mix is read nowhere but the fused
            // condition and its store is dead; the shift
            // and the conditional xor fuse either way.
            if (ast.childs[i].deadStore) {
                ret.push(`; zp-registers: mix capture store skipped, '${ast.childs[i].txt}' is read only by the fused condition`);
            } else {
                ret.push(...compileNode(vocabulary, ast.childs[i], target));
            }
            ret.push(...zpCarryShiftAsm(carry));
            i += 2;
            continue;
        }
        const plan = plans.get(i);
        if (plan !== undefined) {
            ret.push(...zpCmpSwapAsm(plan));
            i += 2;
        } else {
            ret.push(...compileNode(vocabulary, ast.childs[i], target));
        }
    }
    return ret;
}

// poke address value: same shape as change. The value (usually
// cast to byte with !<) goes into R0, the address into R1 and
// then through the TOS pointer. This is the plasma inner loop's
// output instruction, so it belongs in the register subset.
export function compilePokeZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "poke" || ast.childs.length !== 2) return undefined;
    const valueNeeded = zpExprRegistersNeeded(ast.childs[1]);
    const addressNeeded = zpExprRegistersNeeded(ast.childs[0]);
    if (valueNeeded === undefined || addressNeeded === undefined) return undefined;
    if (Math.max(valueNeeded, 1 + addressNeeded) > ZP_REGISTER_COUNT) return undefined;
    // A compile-time-known address (a literal, a def constant
    // like the TIA registers in lib/vcs.cazz, an exact-interval
    // variable) needs no pointer at all: the byte value goes
    // through the accumulator and stores straight to the
    // address, LDA #v / STA $0D for a hardware register. The
    // address expression has no evaluation to preserve (a
    // literal or a variable read the interval analysis proved
    // constant), so evaluating the value first, as the general
    // path does, stays exact. This is the VCS scanline kernel's
    // inner instruction: poke PF0 value must cost cycles a
    // hand-written kernel would pay, not a pointer round trip.
    const knownAddress = zpConstantLiteral(ast.childs[0]);
    if (knownAddress !== undefined) {
        const knownValue = zpConstantLiteral(ast.childs[1]);
        const accumulator = knownValue !== undefined
            ? [`LDA #${knownValue & 255}`]
            : compileByteExprToAccumulator(ast.childs[1]);
        if (accumulator !== undefined) {
            const address = knownAddress < 256
                ? `$${knownAddress.toString(16).toUpperCase().padStart(2, "0")}`
                : `$${knownAddress.toString(16).toUpperCase().padStart(4, "0")}`;
            return [
                `; zp-registers: poke byte through accumulator to known address ${address}, no pointer, no 16-bit stack`,
                ...accumulator,
                `STA ${address}`,
            ];
        }
    }
    const pointerOffset = zpPointerOffset(ast.childs[0]);
    if (pointerOffset !== undefined) {
        const accumulator = compileByteExprToAccumulator(ast.childs[1]);
        if (accumulator !== undefined) {
            return [
                `; zp-registers: poke byte through zp pointer ${pointerOffset.address}+${pointerOffset.offset} as Y offset, no address add`,
                ...accumulator,
                `LDY #${pointerOffset.offset}`,
                `STA (${pointerOffset.address}),Y`,
            ];
        }
        return [
            `; zp-registers: poke through zp pointer ${pointerOffset.address}+${pointerOffset.offset} as Y offset, no address add`,
            ...compileExprToZpRegister(ast.childs[1], 0, false),
            `LDY #${pointerOffset.offset}`,
            "LDA R0",
            `STA (${pointerOffset.address}),Y`,
        ];
    }
    const direct = zpDirectScalar(ast.childs[0]);
    if (direct !== undefined && direct.size === 2) {
        // Read-modify-write through the zp pointer itself:
        // poke addr [peek addr] bor mask with addr already
        // a zp pointer. The mask (pure, no peek that could
        // alias the target byte) parks in R0, then one
        // indirect read, op and store -- no R0/R1 round
        // trip for the peeked byte. The plot/unplot shape.
        {
            let value = zpUnwrapExpr(ast.childs[1]);
            while (value.type === "cast_byte" && value.childs.length === 1) {
                value = zpUnwrapExpr(value.childs[0]);
            }
            const address = zpUnwrapExpr(ast.childs[0]);
            if ((value.type === "bor" || value.type === "band" ||
                    value.type === "bxor") && value.childs.length === 2 &&
                address.type === "word") {
                for (const side of [0, 1]) {
                    const peek = zpUnwrapExpr(value.childs[side]);
                    const peekAddress = peek.type === "peek" &&
                            peek.childs.length === 1
                        ? zpUnwrapExpr(peek.childs[0])
                        : undefined;
                    if (peekAddress === undefined ||
                        peekAddress.type !== "word" ||
                        peekAddress.txt !== address.txt) continue;
                    const maskToken = value.childs[1 - side];
                    let hasPeek = false;
                    const scanPeek = (t: Token) => {
                        if (t.type === "peek") hasPeek = true;
                        for (const c of t.childs) scanPeek(c);
                    };
                    scanPeek(maskToken);
                    if (hasPeek || !zpIsPureExpr(maskToken)) continue;
                    const mask = compileByteExprToAccumulator(maskToken);
                    if (mask === undefined) continue;
                    const op = value.type === "band"
                        ? "AND"
                        : value.type === "bor"
                        ? "ORA"
                        : "EOR";
                    return [
                        `; zp-registers: poke ${address.txt} [peek ${address.txt}] ${value.type} mask as read-modify-write through zp pointer ${direct.address}`,
                        ...mask,
                        "STA R0",
                        "LDY #0",
                        `LDA (${direct.address}),Y`,
                        `${op} R0`,
                        `STA (${direct.address}),Y`,
                    ];
                }
            }
        }
        const accumulator = compileByteExprToAccumulator(ast.childs[1]);
        const seq = zpSeqPoke(ast);
        if (accumulator !== undefined) {
            // A sequential peek as the value already left Y at
            // this copy's offset; reloading it would be a no-op.
            let value = zpUnwrapExpr(ast.childs[1]);
            while (value.type === "cast_byte" && value.childs.length === 1) {
                value = zpUnwrapExpr(value.childs[0]);
            }
            const yReady = seq !== undefined && zpSeqPeek(value) !== undefined;
            return [
                `; zp-registers: poke byte expression in accumulator through zp pointer ${direct.address}, no 16-bit stack`,
                ...accumulator,
                ...(yReady ? [] : [`LDY #${seq !== undefined ? S.zpSeqCopyOffset : 0}`]),
                `STA (${direct.address}),Y`,
            ];
        }
        if (seq !== undefined) {
            return [
                `; zp-registers: sequential poke ${seq.name}+${S.zpSeqCopyOffset} through zp pointer ${direct.address}, no 16-bit stack`,
                ...compileExprToZpRegister(ast.childs[1], 0, false),
                `LDY #${S.zpSeqCopyOffset}`,
                "LDA R0",
                `STA (${direct.address}),Y`,
            ];
        }
        // Address is a hot number variable in zero page: it is
        // already an indirect pointer, STA (address),Y with no
        // copy through R1/TOS. The pointer is read after the
        // value, exactly as the general path evaluates it.
        return [
            `; zp-registers: poke through zp pointer ${direct.address}, no 16-bit stack`,
            ...compileExprToZpRegister(ast.childs[1], 0, false),
            "LDY #0",
            "LDA R0",
            `STA (${direct.address}),Y`,
        ];
    }
    // Read-modify-write through one pointer:
    // poke addr [peek addr] bor mask (band/bxor alike),
    // addr a plain variable and mask a pure byte read.
    // The general path loads addr and copies it through
    // TOS twice, once for the peek and once for the
    // poke; here the mask is parked in R0, addr goes
    // through TOS once, and the byte is updated in
    // place. This is the plot/unplot inner instruction.
    {
        let value = zpUnwrapExpr(ast.childs[1]);
        while (value.type === "cast_byte" && value.childs.length === 1) {
            value = zpUnwrapExpr(value.childs[0]);
        }
        const address = zpUnwrapExpr(ast.childs[0]);
        if ((value.type === "bor" || value.type === "band" ||
                value.type === "bxor") && value.childs.length === 2 &&
            address.type === "word") {
            for (const side of [0, 1]) {
                const peek = zpUnwrapExpr(value.childs[side]);
                const peekAddress = peek.type === "peek" &&
                        peek.childs.length === 1
                    ? zpUnwrapExpr(peek.childs[0])
                    : undefined;
                if (peekAddress === undefined ||
                    peekAddress.type !== "word" ||
                    peekAddress.txt !== address.txt) continue;
                const mask = compileByteExprToAccumulator(
                    value.childs[1 - side]);
                if (mask === undefined) continue;
                const op = value.type === "band"
                    ? "AND"
                    : value.type === "bor"
                    ? "ORA"
                    : "EOR";
                return [
                    `; zp-registers: poke ${address.txt} [peek ${address.txt}] ${value.type} mask as read-modify-write through one TOS pointer`,
                    ...mask,
                    "STA R0",
                    ...compileExprToZpRegister(ast.childs[0], 1),
                    "LDA R1",
                    "STA TOS",
                    "LDA R1+1",
                    "STA TOS+1",
                    "LDY #0",
                    "LDA (TOS),Y",
                    `${op} R0`,
                    "STA (TOS),Y",
                ];
            }
        }
    }
    return [
        "; zp-registers: poke from register expressions, no 16-bit stack",
        ...compileExprToZpRegister(ast.childs[1], 0, false),
        ...compileExprToZpRegister(ast.childs[0], 1),
        "LDA R1",
        "STA TOS",
        "LDA R1+1",
        "STA TOS+1",
        "LDY #0",
        "LDA R0",
        "STA (TOS),Y",
    ];
}

// A void call as a statement: arguments evaluated in registers
// into the parameter slots, JSR to the register entry point, no
// result to collect. Before this, a void call statement always
// fell back to the classic path even when every argument was a
// register expression.
export function compileCallStatementZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "word" || ast.out !== "void") return undefined;
    const naked = zpNakedCall(ast);
    if (naked !== undefined && naked.out === "void") {
        const needed = zpNakedCallRegistersNeeded(ast, naked);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) {
            return undefined;
        }
        return compileZpNakedCall(ast, naked, 0);
    }
    const call = zpFunctionCall(ast);
    if (call === undefined || !call.resultIsVoid) return undefined;
    const needed = zpCallRegistersNeeded(ast, call);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    return [
        `; zp-registers: void call ${ast.txt} as a statement, no 16-bit stack`,
        ...compileZpCall(ast, call, 0),
    ];
}

// p -> x: value, field write through a struct expression:
// the value expression into R0 (R0/R1 for a pair or Long
// field), then the record address -- straight from the slot
// for a struct variable, else evaluated above the value --
// through TOS, stored indirectly at the field offset,
// truncating to one byte for byte/bool fields like the
// classic path. This is the write half of array-of-struct
// access: [pts at i] -> x: 3.
export function zpSetArrowZpNeeded(ast: Token): {
    field: { offset: number, type: ValueType },
    valueWidth: number,
    baseVariable: { address: number } | undefined,
} | undefined {
    if (ast.type !== "set_arrow" || ast.childs.length !== 3) return undefined;
    const field = zpStructField(ast);
    if (field === undefined) return undefined;
    const value = ast.childs[2];
    let valueNeeded: number | undefined;
    let valueWidth = 1;
    if (zpIsPairType(field.type)) {
        if (value.out === undefined || !areTypesEqual(field.type, value.out)) return undefined;
        valueNeeded = zpPairExprRegistersNeeded(value);
        valueWidth = 2;
    } else if (zpIsStructType(field.type)) {
        if (value.out === undefined || !areTypesEqual(field.type, value.out)) return undefined;
        valueNeeded = zpStructExprRegistersNeeded(value);
    } else if (zpIsWide32Type(field.type)) {
        if (!zpIsWide32Type(value.out)) return undefined;
        valueNeeded = zpLongRegistersNeeded(value);
        valueWidth = 2;
    } else if (field.type === "number" || field.type === "byte" || field.type === "sbyte"
        || field.type === "bool" || field.type === "snumber") {
        valueNeeded = zpExprRegistersNeeded(value);
    } else return undefined;
    if (valueNeeded === undefined) return undefined;
    const baseVariable = zpStructVariable(ast.childs[0]);
    if (baseVariable !== undefined) {
        return valueNeeded <= ZP_REGISTER_COUNT
            ? { field, valueWidth, baseVariable } : undefined;
    }
    const baseNeeded = zpStructExprRegistersNeeded(ast.childs[0]);
    if (baseNeeded === undefined
        || Math.max(valueNeeded, valueWidth + baseNeeded) > ZP_REGISTER_COUNT) {
        return undefined;
    }
    return { field, valueWidth, baseVariable: undefined };
}

export function compileSetArrowZpRegister(ast: Token): Assembly | undefined {
    const plan = zpSetArrowZpNeeded(ast);
    if (plan === undefined) return undefined;
    const { field, valueWidth, baseVariable } = plan;
    const valueAsm = zpIsPairType(field.type)
        ? compilePairExprToZpRegisters(ast.childs[2], 0)
        : zpIsStructType(field.type)
            ? compileStructExprToZpRegister(ast.childs[2], 0)
            : zpIsWide32Type(field.type)
                ? compileLongExpr(ast.childs[2], 0)
                : compileExprToZpRegister(ast.childs[2], 0,
                    field.type === "number" || field.type === "snumber");
    const size = field.type === "byte" || field.type === "sbyte" || field.type === "bool" ? 1
        : valueWidth === 2 ? 4 : 2;
    const baseAsm = baseVariable !== undefined
        ? zpFieldPointerAsm(`${baseVariable.address}`,
            `${baseVariable.address + 1}`, field.offset, size)
        : [...compileStructExprToZpRegister(ast.childs[0], valueWidth),
            ...zpFieldPointerAsm(`R${valueWidth}`, `R${valueWidth}+1`,
                field.offset, size)];
    const bytes = size === 1 ? ["R0"]
        : size === 2 ? ["R0", "R0+1"]
        : ["R0", "R0+1", "R1", "R1+1"];
    const store: Assembly = [];
    bytes.forEach((byte, i) => {
        if (i > 0) store.push("INY");
        store.push(`LDA ${byte}`, "STA (TOS),Y");
    });
    return [
        `; zp-registers: ${ast.childs[0].txt} -> ${ast.childs[1].txt}: from a register expression, no 16-bit stack`,
        ...valueAsm,
        ...baseAsm,
        ...store,
    ];
}

// Registers a boolean condition needs when branched on
// directly: operands are evaluated one at a time into R0, so
// and/or need the larger side, not one register per side.
export function zpBoolBranchRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpBoolBranchRegistersNeeded(ast.childs[0]);
    }
    // A single-bit band test branches straight off the slot
    // byte (see zpBandBitTestPlan): no register at all.
    if (zpBandBitTestPlan(ast) !== undefined) return 0;
    if ((ast.type === "and" || ast.type === "or") && ast.childs.length === 2) {
        const left = zpBoolBranchRegistersNeeded(ast.childs[0]);
        const right = zpBoolBranchRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, right);
    }
    if (ast.type === "not" && ast.childs.length === 1 && ast.out === "bool") {
        return zpBoolBranchRegistersNeeded(ast.childs[0]);
    }
    return zpExprRegistersNeeded(ast);
}

// A comparison against a constant of a single-bit band on a
// plain Byte/Number/Long slot variable: [crc band
// 2147483648 !l] > 0 !l, [b band 8] = 0, 0 < [n band 32768]
// and every other operator/constant pair whose outcome the
// one bit decides. The band result is only ever 0 or the
// mask, so evaluating the comparison on both values tells
// whether the bit decides it (trueIfBit) or the comparison
// is constant, in which case the ordinary path keeps it.
// The variable read and both constants are side-effect
// free, so testing the slot byte directly -- BIT for bits
// 7 and 6 (N and V flags), LDA/AND for the rest -- preserves
// evaluation order exactly and materialises neither the
// band value nor a wide compare. This is the CRC inner-loop
// condition shape, where the materialised form cost ~69
// cycles a bit against 6 for BIT/BMI. A mask bit past the
// variable width (a Byte band 256) never reaches here: the
// byte it would name is not the variable's.
export function zpBandBitTestPlan(condition: Token):
    { address: number, bit: number, trueIfBit: boolean } | undefined {
    const truth = zpComparisonTruth(condition.type);
    if (truth === undefined || condition.childs.length !== 2) return undefined;
    // The bit decides the comparison on unsigned values;
    // a signed promotion orders the mask value (bit 15
    // set is negative) differently, so it keeps the
    // materialised signed compare.
    if (zpIsSignedCompare(condition)) return undefined;
    const compare = (a: number, b: number): boolean =>
        a < b ? truth.less : a === b ? truth.equal : truth.greater;
    for (const side of [0, 1]) {
        const band = zpUnwrapExpr(condition.childs[side]);
        if (band.type !== "band" || band.childs.length !== 2) continue;
        const constant = zpLongConstant(condition.childs[1 - side]);
        if (constant === undefined) continue;
        for (const maskSide of [0, 1]) {
            const mask = zpLongConstant(band.childs[maskSide]);
            if (mask === undefined || mask === 0) continue;
            const bit = Math.log2(mask);
            if (!Number.isInteger(bit)) continue;
            const varToken = zpUnwrapExpr(band.childs[1 - maskSide]);
            const variable = zpLongVariable(varToken)
                ?? zpScalarVariable(varToken);
            if (variable === undefined || zpIsXIndex(varToken)) continue;
            if (bit >= variable.size * 8) continue;
            const trueIfBit = side === 0
                ? compare(mask, constant) : compare(constant, mask);
            const trueIfClear = side === 0
                ? compare(0, constant) : compare(constant, 0);
            if (trueIfBit === trueIfClear) continue;
            return {
                address: variable.address + Math.floor(bit / 8),
                bit: bit % 8,
                trueIfBit,
            };
        }
    }
    return undefined;
}

export function zpBandBitBranchAsm(
    plan: { address: number, bit: number, trueIfBit: boolean },
    body: string, end: string, fallthrough: "body" | "end",
): Assembly {
    const test = plan.bit === 7 || plan.bit === 6
        ? [`BIT ${plan.address}`]
        : [`LDA ${plan.address}`, `AND #${1 << plan.bit}`];
    const branchIfBit = plan.bit === 7 ? "BMI"
        : plan.bit === 6 ? "BVS" : "BNE";
    const branchIfClear = plan.bit === 7 ? "BPL"
        : plan.bit === 6 ? "BVC" : "BEQ";
    const branchIfTrue = plan.trueIfBit ? branchIfBit : branchIfClear;
    const branchIfFalse = plan.trueIfBit ? branchIfClear : branchIfBit;
    const skip = `zp_bit_skip_${S.zpLabelIndex++}`;
    return [
        `; zp: single-bit band test on slot byte ${plan.address} bit ${plan.bit}, no value materialised`,
        ...test,
        // Branch over the JMP to the far label, falling
        // through to the label the caller emits next, as in
        // the materialised-condition form below: body and
        // end can both exceed the 6502 branch range.
        ...(fallthrough === "body"
            ? [`${branchIfTrue} ${skip}`, `JMP ${end}`, `${skip}:`]
            : [`${branchIfFalse} ${skip}`, `JMP ${body}`, `${skip}:`]),
    ];
}

// Branch straight to body or end on a boolean condition.
// and/or/not short-circuit (the language semantics, impure
// operands included); a pure comparison leaf branches from
// the three-way primitive with no boolean materialised;
// anything else is evaluated into R<reg> and tested. The
// register offset lets a value either branch at its
// destination register with live operands below it.
export function compileZpBoolBranch(condition: Token, body: string, end: string, fallthrough: "body" | "end" = "body", reg = 0): Assembly {
    if ((condition.type === "block" || condition.type === "group") && condition.childs.length === 1) {
        return compileZpBoolBranch(condition.childs[0], body, end, fallthrough, reg);
    }
    {
        if ((condition.type === "and" || condition.type === "or") && condition.childs.length === 2) {
            const mid = `zp_logic_mid_${S.zpLabelIndex++}`;
            return condition.type === "and"
                ? [
                    ...compileZpBoolBranch(condition.childs[0], mid, end, "body", reg),
                    `${mid}:`,
                    ...compileZpBoolBranch(condition.childs[1], body, end, fallthrough, reg),
                ]
                : [
                    ...compileZpBoolBranch(condition.childs[0], body, mid, "end", reg),
                    `${mid}:`,
                    ...compileZpBoolBranch(condition.childs[1], body, end, fallthrough, reg),
                ];
        }
        if (condition.type === "not" && condition.childs.length === 1 && condition.out === "bool") {
            return compileZpBoolBranch(condition.childs[0], end, body,
                fallthrough === "body" ? "end" : "body", reg);
        }
        if (zpIsPureExpr(condition)
            && zpComparisonTruth(condition.type) !== undefined && condition.childs.length === 2) {
            const bitTest = zpBandBitTestPlan(condition);
            if (bitTest !== undefined) {
                return zpBandBitBranchAsm(bitTest, body, end, fallthrough);
            }
            if (zpIsWide64Type(condition.childs[0].out)
                || zpIsWide64Type(condition.childs[1].out)) {
                return compile64CompareBranch(condition, reg,
                    false, body, end, fallthrough);
            }
            if (zpIsWide32Type(condition.childs[0].out) || zpIsWide32Type(condition.childs[1].out)) {
                // 32-bit branch compare: a plain Long variable
                // on the left compares straight from its slot
                // against a direct right operand; otherwise
                // the left pair evaluates into R0/R1 and the
                // right side is direct or evaluates at R2/R3.
                const leftToken = zpUnwrapExpr(condition.childs[0]);
                const leftLong = zpLongVariable(leftToken);
                const rightRefs = zpLongDirectRefs(condition.childs[1]);
                if (leftLong !== undefined && rightRefs !== undefined
                    && zpIsWide32Type(condition.childs[0].out)) {
                    return zpLongCompareBranchAsm(condition.type, false, body, end,
                        [0, 1, 2, 3].map(k => `${leftLong.address + k}`),
                        rightRefs, fallthrough, zpIsSignedCompare(condition));
                }
                if (rightRefs !== undefined) {
                    return [
                        ...compileLongOperand(condition.childs[0], reg),
                        ...zpLongCompareBranchAsm(condition.type, false, body, end,
                            zpLongRegBytes(reg), rightRefs, fallthrough, zpIsSignedCompare(condition)),
                    ];
                }
                return [
                    ...compileLongOperand(condition.childs[0], reg),
                    ...compileLongOperand(condition.childs[1], reg + 2),
                    ...zpLongCompareBranchAsm(condition.type, false, body, end,
                        zpLongRegBytes(reg), zpLongRegBytes(reg + 2), fallthrough, zpIsSignedCompare(condition)),
                ];
            }
            const byteOperands = zpByteCompareOperands(condition.childs[0], condition.childs[1]);
            // A plain variable on the left compares straight
            // from its slot when the right side is also a direct
            // operand: both reads are side-effect free, so the
            // evaluation order between them is unobservable.
            const leftToken = zpUnwrapExpr(condition.childs[0]);
            const leftScalar = zpScalarVariable(leftToken);
            const leftDirect = leftScalar !== undefined && !zpIsXIndex(leftToken)
                && leftToken.out !== "sbyte" ? leftScalar : undefined;
            const leftAsm = leftDirect !== undefined
                ? [] : compileExprToZpRegister(condition.childs[0], reg, !byteOperands);
            const leftRef = leftDirect !== undefined ? `${leftDirect.address}` : undefined;
            const leftHighRef = leftDirect !== undefined
                ? leftDirect.size === 2 ? `${leftDirect.address + 1}` : "#0" : undefined;
            const signed = zpIsSignedCompare(condition);
            const direct = zpDirectScalar(condition.childs[1]);
            if (direct !== undefined) {
                return [
                    ...leftAsm,
                    ...zpCompareBranchAsm(reg, condition.type, false, body, end, byteOperands,
                        `${direct.address}`, direct.size === 2 ? `${direct.address + 1}` : "#0",
                        leftRef, leftHighRef, fallthrough, signed),
                ];
            }
            const literal = zpConstantLiteral(condition.childs[1]);
            if (literal !== undefined) {
                return [
                    ...leftAsm,
                    ...zpCompareBranchAsm(reg, condition.type, false, body, end, byteOperands,
                        `#${literal & 255}`, `#${(literal >> 8) & 255}`,
                        leftRef, leftHighRef, fallthrough, signed),
                ];
            }
            return [
                ...compileExprToZpRegister(condition.childs[0], reg, !byteOperands),
                ...compileExprToZpRegister(condition.childs[1], reg + 1, !byteOperands),
                ...zpCompareBranchAsm(reg, condition.type, false, body, end, byteOperands,
                    undefined, undefined, undefined, undefined, fallthrough, signed),
            ];
        }
    }
    const skip = `zp_logic_skip_${S.zpLabelIndex++}`;
    return [
        ...compileExprToZpRegister(condition, reg, false),
        `LDA R${reg}`,
        // Branch over the JMP to the far label, falling through
        // to the label the caller emits next: body and end can
        // both exceed the 6502 branch range (a not swaps them,
        // an and/or mid label is near but the final targets are
        // not), while the skip over one JMP always fits. The
        // fallthrough outcome pays only the branch, like the
        // relational comparison form.
        ...(fallthrough === "body"
            ? [`BNE ${skip}`, `JMP ${end}`, `${skip}:`]
            : [`BEQ ${skip}`, `JMP ${body}`, `${skip}:`]),
    ];
}

// if/while with a register condition. and/or/not branch
// directly short-circuiting and a pure comparison branches
// from the three-way compare, with no boolean materialised in
// R0; any other supported boolean expression is evaluated into
// R0 and tested. The body compiles with the normal machinery,
// which may itself use the register path, so nested loops and
// the assignments, prints and inc inside them stay off the data
// stack. No POP16 to test the condition, unlike the classic path.
// An asm block of nothing but NOPs: a pure delay. It
// clobbers no register, flag or memory, so transforms that
// must exclude inline asm because they cannot prove what it
// touches (the counted-loop X index above all) can admit
// this one shape. The VCS banner kernel is the motivating
// body: pokes to TIA registers with a NOP delay between the
// playfield halves, counted in X like a hand-written kernel.
export function zpAsmIsNopOnly(ast: Token): boolean {
    if (ast.type !== "asm" || ast.childs.length !== 1) return false;
    const code = ast.childs[0];
    const lines = code.type === "literal" ? [code]
        : code.type === "array_block" ? code.childs : undefined;
    if (lines === undefined || lines.length === 0) return false;
    return lines.every((line) => line.type === "literal"
        && line.txt.replace(/^"|"$/g, "").trim().toUpperCase() === "NOP");
}

// Partial unrolling of an innermost counted loop, by four: a
// while whose condition is var < literal, whose body ends with
// inc var and never otherwise assigns var, with no nested loop,
// return or definition inside. The unrolled loop tests
// var < limit - 3 once per four iterations and compiles the body
// four times in sequence (each copy is the same statements, so
// side effects happen in the same order); a remainder loop with
// the original condition then runs whatever is left, so any
// starting value and trip count behave exactly as the plain
// loop. What is saved is three of four condition tests and loop
// jumps, which is the plasma inner loop's overhead shape.
export function zpUnrollPlan(ast: Token): { varToken: Token, limit?: number, limitToken?: Token, factor: number } | undefined {
    if (ast.type !== "while" || ast.childs.length !== 2) return undefined;
    const condition = ast.childs[0];
    if ((condition.type !== "lt" && condition.type !== "lteq")
        || condition.childs.length !== 2) return undefined;
    // Comparison macros splice operands bracketed, so the loop
    // variable may arrive wrapped in a single-child block
    // and/or a splice group: unwrap both, recursively.
    let varToken = condition.childs[0];
    while ((varToken.type === "block" || varToken.type === "group")
        && varToken.childs.length === 1) {
        varToken = varToken.childs[0];
    }
    if (zpScalarVariable(varToken) === undefined) return undefined;
    if (varToken.out !== "number" && varToken.out !== "byte") return undefined;
    // Bound: a literal, a known array/string length (while
    // i < tab #), or either with <=, which is < bound + 1 for
    // integer counters. The length is a compile-time proof
    // (every assignment the same literal length), so the
    // guard/remainder/X forms stay exact.
    const bound = zpConstantLiteral(condition.childs[1])
        ?? zpKnownLengthOf(condition.childs[1]);
    const limit = bound === undefined ? undefined
        : condition.type === "lteq" ? bound + 1 : bound;
    // Unroll by eight when the known limit makes at least two
    // full groups plausible, and for variable bounds, where
    // the group countdown/guard and sequential-pointer update
    // amortise over eight and the sequential remainder keeps
    // the mod-8 tail cheap. Small known limits keep four.
    let factor = limit !== undefined && limit >= 16 ? 8 : 4;
    // Variable bound: while i < n with n a byte or number
    // variable in a zero-page slot. The byte form takes the X
    // path (guard slot holds n - 3, remainder compares CPX n);
    // the number form unrolls with the index in its slot and a
    // 16-bit guard value. The body must not assign n. <= is
    // excluded: n + 1 can wrap.
    let limitToken: Token | undefined;
    if (limit === undefined && condition.type === "lt") {
        let boundToken = condition.childs[1];
        while ((boundToken.type === "block" || boundToken.type === "group")
            && boundToken.childs.length === 1) {
            boundToken = boundToken.childs[0];
        }
        if ((boundToken.out === "byte" || boundToken.out === "number")
            && zpDirectScalar(boundToken) !== undefined
            && boundToken.txt !== varToken.txt) {
            limitToken = boundToken;
        }
    }
    if (limit === undefined && limitToken === undefined) return undefined;
    if (limit !== undefined && limit <= factor) return undefined;
    if (varToken.out === "byte" && limit !== undefined && limit > 255) return undefined;
    const body = ast.childs[1];
    // A small literal limit takes the plain X form below, no
    // unrolled copies, so a longer body costs no code size
    // there; the unrolling forms keep the tighter bound.
    const maxBody = limit !== undefined && limit <= 16 ? 16 : 8;
    if (body.type !== "block" || body.childs.length === 0 || body.childs.length > maxBody) return undefined;
    const last = body.childs[body.childs.length - 1];
    if (last.type !== "inc" || last.childs[0]?.txt !== varToken.txt) return undefined;
    let ok = true;
    const scan = (token: Token, isLast: boolean) => {
        if (!ok) return;
        if (token.type === "return" || token.type === "ref_block" || token.type === "struct"
            || token.type === "while" || token.type === "foreach" || token.type === "lit_word"
            || (token.type === "asm" && !zpAsmIsNopOnly(token)) || token.type === "word_block") {
            ok = false;
            return;
        }
        if (!isLast && (token.type === "set_word" || token.type === "inc" || token.type === "dec")
            && (token.txt === varToken.txt || token.childs[0]?.txt === varToken.txt)) {
            ok = false;
            return;
        }
        if (limitToken !== undefined && (token.type === "set_word" || token.type === "inc" || token.type === "dec")
            && (token.txt === limitToken.txt || token.childs[0]?.txt === limitToken.txt)) {
            ok = false;
            return;
        }
        for (const child of token.childs) scan(child, false);
    };
    body.childs.forEach((child, i) => scan(child, i === body.childs.length - 1));
    if (!ok) return undefined;
    if (limitToken !== undefined) factor = 8;
    return { varToken, limit, limitToken, factor };
}

// Loop index in X: a counted loop the unroller already accepts
// (var < literal, body ends with inc var, no nested loop,
// return, asm or definition), with limit <= 255 so the counter
// fits in X -- a byte variable by construction, a number
// variable by the entry check on its high byte. The whole body
// must compile in the register path statement by statement:
// anything falling back to the classic stack code, any call and
// any print clobbers X (the classic code uses it as the data
// stack pointer). No other variable may share the index slot,
// and no poke may name the slot address. Reads of the index
// compile to TXA or an X-to-Y transfer; the slot is written
// back after the loop. One X, one loop: an enclosing X loop
// already excludes nested loops through the unroll plan, and
// zpXIndex being set excludes a second claim.
export function zpXIndexPlan(ast: Token, unroll: { varToken: Token, limit?: number, limitToken?: Token, factor: number }):
    { address: number, name: string } | undefined {
    if (S.zpXIndex !== undefined) return undefined;
    if (unroll.limit !== undefined && unroll.limit > 255) return undefined;
    if (unroll.limitToken !== undefined && unroll.limitToken.out !== "byte") {
        return undefined;
    }
    // Variable bound needs a free ZPC slot for the guard value.
    if (unroll.limitToken !== undefined && S.zpBaseCacheSlotsUsed >= ZP_BASE_CACHE_SLOTS) {
        return undefined;
    }
    const variable = zpScalarVariable(unroll.varToken);
    if (variable === undefined) return undefined;
    const body = ast.childs[1];
    for (let i = 0; i < body.childs.length - 1; i++) {
        const statement = body.childs[i];
        if (statement.type === "inc" || statement.type === "dec") continue;
        // An either statement is the same class as if here:
        // zpStatementZpCompilable already requires a pure
        // condition and register-path branches for both.
        // This is the CRC bit-loop shape, whose either on
        // the carry bit kept the Byte counter in its slot
        // (INC zp, slot guard and remainder compare) where
        // the X form counts with INX/CPX.
        if (zpAsmIsNopOnly(statement)) continue;
        if (statement.type !== "set_word" && statement.type !== "poke"
            && statement.type !== "change" && statement.type !== "if"
            && statement.type !== "either") return undefined;
        if (!zpStatementZpCompilable(statement)) return undefined;
    }
    let ok = true;
    const scan = (token: Token) => {
        if (!ok) return;
        // Print routines use X as the data-stack pointer:
        // a print/prin anywhere in the body, if/either
        // branches included, clobbers the index in X.
        if (token.type === "__prin") ok = false;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)) ok = false;
            const scalar = zpScalarVariable(token);
            if (scalar !== undefined && scalar.address === variable.address
                && token.txt !== unroll.varToken.txt) ok = false;
            const array = zpArrayVariable(token);
            if (array !== undefined && array.address === variable.address) ok = false;
        }
        if (token.type === "set_word" || token.type === "lit_word") {
            const scalar = zpScalarVariable(token);
            if (scalar !== undefined && scalar.address === variable.address
                && token.txt !== unroll.varToken.txt) ok = false;
        }
        if (token.type === "poke" && token.childs.length === 2
            && zpConstantLiteral(token.childs[0]) === variable.address) ok = false;
        if (unroll.limitToken !== undefined) {
            const limitAddress = zpDirectScalar(unroll.limitToken)!.address;
            if (token.type === "word" && token.txt !== unroll.limitToken.txt) {
                const scalar = zpScalarVariable(token);
                if (scalar !== undefined && scalar.address === limitAddress) ok = false;
                const array = zpArrayVariable(token);
                if (array !== undefined && array.address === limitAddress) ok = false;
            }
            if ((token.type === "set_word" || token.type === "lit_word")
                && token.txt !== unroll.limitToken.txt) {
                const scalar = zpScalarVariable(token);
                if (scalar !== undefined && scalar.address === limitAddress) ok = false;
            }
            if (token.type === "poke" && token.childs.length === 2
                && zpConstantLiteral(token.childs[0]) === limitAddress) ok = false;
        }
        for (const child of token.childs) scan(child);
    };
    scan(body);
    return ok ? { address: variable.address, name: unroll.varToken.txt } : undefined;
}

// Sequential pointers in a counted X loop: a zero-page number
// variable incremented exactly once per iteration as a
// top-level statement, whose only other mentions in the body
// are poke addresses and top-level peek values (the whole
// value of a poke, assignment or change) in statements before
// the inc. Then in unrolled copy k every access is at ptr+k
// (LDY #k), the inc is a no-op in copies 0..factor-2 and one
// ptr += factor in the last copy, and the remainder loop runs
// the plain form, so the pointer value, the access addresses
// and their order are exactly the plain loop's, for any entry
// value, trip count (including zero) and 16-bit wrap. The
// pointer slot itself is stale inside an unrolled group, which
// is why any other mention -- reading it, assigning it, a
// second or conditional inc (not a top-level statement), an
// access after the inc, another variable sharing its slot --
// excludes the transform, as does a poke to a literal address
// naming the pointer slot or a ZPC cache slot. A poke through
// a computed address that happens to hit the slot is the same
// inherited assumption the LICM cache already makes. Several
// pointers qualify independently (copy loops: src and dst).
// No ZPC slot is consumed and Y is loaded with an immediate,
// so a value expression that clobbers Y and ends in A (the
// plasma fold load) needs no save/reload around the store.
export function zpSeqPtrPlan(body: Token, indexName: string, indexAddress: number,
    limitName: string | undefined, factor: number): ZpSeqPtr[] {
    // A poke to a literal ZPC cache slot address would corrupt
    // hoisted bases; no sequential transform in such a body.
    let zpcPoke = false;
    const scanZpc = (token: Token, expanding: Set<Token>) => {
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined && address >= 0xa3 && address <= 0xaa) zpcPoke = true;
        }
        const inlineBody = zpInlineBodyOf(token);
        if (inlineBody !== undefined && !expanding.has(inlineBody)) {
            const inner = new Set(expanding);
            inner.add(inlineBody);
            for (const child of token.childs) scanZpc(child, expanding);
            for (const child of inlineBody.childs) scanZpc(child, inner);
            return;
        }
        for (const child of token.childs) scanZpc(child, expanding);
    };
    scanZpc(body, new Set());
    if (zpcPoke) return [];
    const unwrapValue = (token: Token): Token => {
        let value = zpUnwrapExpr(token);
        while ((value.type === "cast_byte" || value.type === "cast_number")
            && value.childs.length === 1) {
            value = zpUnwrapExpr(value.childs[0]);
        }
        return value;
    };
    const result: ZpSeqPtr[] = [];
    const statements = body.childs;
    for (let incIndex = 0; incIndex < statements.length - 1; incIndex++) {
        const inc = statements[incIndex];
        if (inc.type !== "inc" || inc.childs.length !== 1) continue;
        const ptrToken = zpUnwrapExpr(inc.childs[0]);
        if (ptrToken.type !== "word" || ptrToken.childs.length !== 0) continue;
        const name = ptrToken.txt;
        if (name === indexName || name === limitName) continue;
        if (result.some((seq) => seq.name === name)) continue;
        const direct = zpDirectScalar(ptrToken);
        if (direct === undefined || direct.size !== 2) continue;
        if (direct.address === indexAddress) continue;
        // Exactly one inc of this pointer in the body.
        let incCount = 0;
        const countInc = (token: Token) => {
            if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1
                && zpUnwrapExpr(token.childs[0]).txt === name) incCount++;
            for (const child of token.childs) countInc(child);
        };
        countInc(body);
        if (incCount !== 1) continue;
        const pokeTokens = new Set<Token>();
        const peekTokens = new Set<Token>();
        const allowed = new Set<Token>([ptrToken]);
        const collectPeek = (valueToken: Token) => {
            const value = unwrapValue(valueToken);
            if (value.type === "peek" && value.childs.length === 1) {
                const arg = zpUnwrapExpr(value.childs[0]);
                if (arg.type === "word" && arg.txt === name) {
                    peekTokens.add(value);
                    allowed.add(arg);
                }
            }
        };
        for (let i = 0; i < incIndex; i++) {
            const statement = statements[i];
            if (statement.type === "poke" && statement.childs.length === 2) {
                const address = zpUnwrapExpr(statement.childs[0]);
                if (address.type === "word" && address.txt === name) {
                    pokeTokens.add(statement);
                    allowed.add(address);
                }
                collectPeek(statement.childs[1]);
            } else if (statement.type === "set_word" && statement.childs.length === 1) {
                collectPeek(statement.childs[0]);
            } else if (statement.type === "change" && statement.childs.length === 3) {
                collectPeek(statement.childs[2]);
            }
        }
        let ok = true;
        const scan = (token: Token) => {
            if (!ok) return;
            if (token.type === "word" && token.txt === name && !allowed.has(token)) ok = false;
            if ((token.type === "set_word" || token.type === "lit_word")
                && token.txt === name) ok = false;
            if ((token.type === "word" || token.type === "set_word" || token.type === "lit_word")
                && token.txt !== name) {
                const scalar = zpWideScalarVariable(token);
                if (scalar !== undefined
                    && scalar.address < direct.address + 2
                    && direct.address < scalar.address + scalar.size) ok = false;
                if (zpArrayVariable(token)?.address === direct.address) ok = false;
                if (zpPairVariable(token)?.address === direct.address) ok = false;
            }
            if (token.type === "poke" && token.childs.length === 2) {
                const address = zpConstantLiteral(token.childs[0]);
                if (address === direct.address || address === direct.address + 1) ok = false;
            }
            for (const child of token.childs) scan(child);
        };
        scan(body);
        if (!ok) continue;
        result.push({
            name, address: direct.address, factor,
            incToken: inc, pokeTokens, peekTokens,
        });
    }
    return result;
}

// Sequential element pointers in a counted X loop. An array
// qualifies when every at/change to it in the body indexes
// with the loop index or index+constant, the array variable
// is never assigned or mentioned outside those accesses, no
// other variable shares its slot, and no poke names a cache
// slot. The constant is bounded so a byte index expression
// cannot wrap inside an unrolled group: with a literal limit
// the largest index reached is limit+constant-1, with a
// variable byte bound it is 254+constant, so constant 1
// always qualifies and larger constants need the literal
// proof. The immediate Y offset (copy+constant)*elementSize
// must fit in a byte. Candidates are taken most-accessed
// first while ZPC slots remain; the rest keep the plain form.
// A free slot is preferred over reusing the cached base slot:
// the base then stays put for the remainder loop and needs no
// restore, at the cost of one more slot held across the loop.
export function zpSeqArrayPlan(body: Token, indexName: string, indexAddress: number,
    limit: number | undefined, factor: number, slotsAvailable: number,
    allowAffine = false): ZpSeqArray[] {
    let zpcPoke = false;
    const scanZpc = (token: Token, expanding: Set<Token>) => {
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined && address >= 0xa3 && address <= 0xaa) zpcPoke = true;
        }
        const inlineBody = zpInlineBodyOf(token);
        if (inlineBody !== undefined && !expanding.has(inlineBody)) {
            const inner = new Set(expanding);
            inner.add(inlineBody);
            for (const child of token.childs) scanZpc(child, expanding);
            for (const child of inlineBody.childs) scanZpc(child, inner);
            return;
        }
        for (const child of token.childs) scanZpc(child, expanding);
    };
    scanZpc(body, new Set());
    if (zpcPoke) return [];
    const isIndex = (side: Token) => {
        const word = zpUnwrapExpr(side);
        return word.type === "word" && word.childs.length === 0
            && word.txt === indexName
            && zpScalarVariable(word)?.address === indexAddress;
    };
    // Structural key for an invariant expression, so the at
    // and change of a change-at-plus pair (two separate
    // i*N+j tokens) recognise the same invariant and share
    // the one derived pointer.
    const invariantKey = (token: Token): string => {
        const expr = zpUnwrapExpr(token);
        return `${expr.type}:${expr.txt}(${expr.childs.map(invariantKey).join(",")})`;
    };
    // An invariant term must be pure scalar arithmetic: no
    // at/peek/length (a body write could change its value),
    // no reference to the loop index, and register-compilable
    // for the entry computation. The variables it references
    // are collected so an assignment to any of them in the
    // body disqualifies the candidate.
    const invariantVars = (token: Token): Set<number> | undefined => {
        const vars = new Set<number>();
        let ok = true;
        const scan = (node: Token) => {
            if (!ok) return;
            const expr = zpUnwrapExpr(node);
            if (expr.type === "literal") return;
            if (expr.type === "word" && expr.childs.length === 0) {
                const scalar = zpScalarVariable(expr);
                if (scalar === undefined || scalar.address === indexAddress) {
                    ok = false;
                    return;
                }
                vars.add(scalar.address);
                if (scalar.size === 2) vars.add(scalar.address + 1);
                return;
            }
            if ((expr.type === "plus" || expr.type === "minus"
                || expr.type === "mult" || expr.type === "div"
                || expr.type === "mod" || expr.type === "band"
                || expr.type === "bor" || expr.type === "bxor"
                || expr.type === "shl" || expr.type === "shr")
                && expr.childs.length === 2) {
                for (const child of expr.childs) scan(child);
                return;
            }
            if ((expr.type === "cast_byte" || expr.type === "cast_number"
                || expr.type === "bnot" || expr.type === "not")
                && expr.childs.length === 1) {
                scan(expr.childs[0]);
                return;
            }
            ok = false;
        };
        scan(token);
        if (!ok) return undefined;
        const needed = zpExprRegistersNeeded(token);
        if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
        return vars;
    };
    // Split an index expression into invariant + coeff*index
    // + constant. The plain forms (index, index+constant)
    // keep their byte-wrap proof; the affine forms require a
    // number index expression, whose value the pointer
    // arithmetic reproduces modulo 65536 exactly.
    const indexAffine = (token: Token): {
        coeff: number, constant: number,
        invariant?: Token, invariantKey?: string,
        invariantVars?: Set<number>,
    } | undefined => {
        const expr = zpUnwrapExpr(token);
        if (isIndex(expr)) return { coeff: 1, constant: 0 };
        const terms: Token[] = [];
        const flatten = (node: Token) => {
            const unwrapped = zpUnwrapExpr(node);
            if (unwrapped.type === "plus" && unwrapped.childs.length === 2) {
                flatten(unwrapped.childs[0]);
                flatten(unwrapped.childs[1]);
            } else {
                terms.push(unwrapped);
            }
        };
        flatten(expr);
        if (terms.length < 2) return undefined;
        let coeff = 0;
        let constant = 0;
        let invariant: Token | undefined;
        for (const term of terms) {
            if (isIndex(term)) {
                coeff += 1;
                continue;
            }
            const literal = zpConstantLiteral(term);
            if (literal !== undefined) {
                if (literal < 0 || literal > 64) return undefined;
                constant += literal;
                continue;
            }
            if (term.type === "mult" && term.childs.length === 2) {
                let scaled = false;
                for (const [indexSide, constSide] of [[0, 1], [1, 0]] as const) {
                    if (!isIndex(term.childs[indexSide])) continue;
                    const factorLiteral = zpConstantLiteral(term.childs[constSide]);
                    if (factorLiteral === undefined
                        || factorLiteral < 1 || factorLiteral > 64) return undefined;
                    coeff += factorLiteral;
                    scaled = true;
                }
                if (scaled) continue;
            }
            if (invariant !== undefined) return undefined;
            invariant = term;
        }
        if (coeff < 1 || coeff > 64 || constant > 64) return undefined;
        const affine = coeff !== 1 || invariant !== undefined;
        if (affine && !allowAffine) return undefined;
        if (expr.out === "byte") {
            if (affine) return undefined;
            const maxIndex = limit !== undefined
                ? limit + constant - 1 : 254 + constant;
            if (maxIndex > 255) return undefined;
        }
        if (invariant === undefined) return { coeff, constant };
        const vars = invariantVars(invariant);
        if (vars === undefined) return undefined;
        return {
            coeff, constant, invariant,
            invariantKey: invariantKey(invariant), invariantVars: vars,
        };
    };
    type Candidate = {
        name: string, names: Set<string>, address: number, elementSize: number,
        accesses: Map<Token, number>, maxConstant: number, disqualified: boolean,
        coeff?: number, invariant?: Token, invariantKey?: string,
        invariantVars: Set<number>,
        staticLabel?: string, staticLength?: number, staticMixed?: boolean,
    };
    const candidates = new Map<number, Candidate>();
    const accessArrayTokens = new Set<Token>();
    const scanAccesses = (token: Token, expanding: Set<Token>) => {
        if ((token.type === "at" || token.type === "change") && token.childs.length >= 2) {
            const array = zpArrayVariable(token.childs[0]);
            if (array !== undefined) {
                accessArrayTokens.add(token.childs[0]);
                let candidate = candidates.get(array.address);
                if (candidate === undefined) {
                    candidate = {
                        name: token.childs[0].txt, names: new Set(),
                        address: array.address, elementSize: array.elementSize,
                        accesses: new Map(), maxConstant: 0, disqualified: false,
                        invariantVars: new Set(),
                    };
                    candidates.set(array.address, candidate);
                }
                candidate.names.add(token.childs[0].txt);
                const staticEntry = S.zpStaticByDef.get(array.defToken);
                if (staticEntry !== undefined
                    && staticEntry.slotAddress === array.address) {
                    if (candidate.staticLabel === undefined) {
                        candidate.staticLabel = staticEntry.label;
                        candidate.staticLength = staticEntry.length;
                    } else if (candidate.staticLabel !== staticEntry.label) {
                        candidate.staticMixed = true;
                    }
                } else if (candidate.staticLabel !== undefined) {
                    candidate.staticMixed = true;
                }
                if (candidate.elementSize !== array.elementSize) {
                    candidate.disqualified = true;
                }
                // Long elements keep the plain generic
                // at/change form: no sequential pointer,
                // affine or otherwise, claims element size 4.
                if (array.elementSize === 4) {
                    candidate.disqualified = true;
                }
                const affine = indexAffine(token.childs[1]);
                if (affine === undefined) {
                    candidate.disqualified = true;
                } else if (candidate.coeff === undefined) {
                    candidate.coeff = affine.coeff;
                    candidate.invariant = affine.invariant;
                    candidate.invariantKey = affine.invariantKey;
                    for (const address of affine.invariantVars ?? []) {
                        candidate.invariantVars.add(address);
                    }
                    candidate.accesses.set(token, affine.constant);
                    candidate.maxConstant = Math.max(candidate.maxConstant, affine.constant);
                } else if (candidate.coeff !== affine.coeff
                    || candidate.invariantKey !== affine.invariantKey) {
                    // One pointer per array: accesses with a
                    // different coefficient or invariant keep
                    // the plain form for the whole array.
                    candidate.disqualified = true;
                } else {
                    candidate.accesses.set(token, affine.constant);
                    candidate.maxConstant = Math.max(candidate.maxConstant, affine.constant);
                }
            }
        }
        const inlineBody = zpInlineBodyOf(token);
        if (inlineBody !== undefined && !expanding.has(inlineBody)) {
            const inner = new Set(expanding);
            inner.add(inlineBody);
            for (const child of token.childs) scanAccesses(child, expanding);
            for (const child of inlineBody.childs) scanAccesses(child, inner);
            return;
        }
        for (const child of token.childs) scanAccesses(child, expanding);
    };
    scanAccesses(body, new Set());
    const scanMentions = (token: Token, expanding: Set<Token>) => {
        for (const candidate of candidates.values()) {
            if (candidate.disqualified) continue;
            if (token.type === "word" && candidate.names.has(token.txt)
                && !accessArrayTokens.has(token)) {
                candidate.disqualified = true;
            }
            if ((token.type === "set_word" || token.type === "lit_word")
                && zpPairVariable(token)?.address === candidate.address) {
                candidate.disqualified = true;
            }
            if ((token.type === "word" || token.type === "set_word" || token.type === "lit_word")
                && !candidate.names.has(token.txt)) {
                const scalar = zpWideScalarVariable(token);
                if (scalar !== undefined
                    && scalar.address < candidate.address + 4
                    && candidate.address < scalar.address + scalar.size) {
                    candidate.disqualified = true;
                }
                if (zpPairVariable(token)?.address === candidate.address) {
                    candidate.disqualified = true;
                }
            }
            if (token.type === "poke" && token.childs.length === 2) {
                const address = zpConstantLiteral(token.childs[0]);
                if (address !== undefined
                    && address >= candidate.address && address < candidate.address + 4) {
                    candidate.disqualified = true;
                }
                if (address !== undefined && candidate.invariantVars.has(address)) {
                    candidate.disqualified = true;
                }
            }
            // The invariant is evaluated once at entry: an
            // assignment or inc of any variable it references
            // in the body (inline bodies included, this scan
            // expands them) would stale the derived pointer.
            if ((token.type === "set_word" || token.type === "lit_word")
                && candidate.invariantVars.size > 0) {
                const scalar = zpWideScalarVariable(token);
                if (scalar !== undefined
                    && [...candidate.invariantVars].some(address =>
                        scalar.address <= address
                        && address < scalar.address + scalar.size)) {
                    candidate.disqualified = true;
                }
                const pair = zpPairVariable(token);
                if (pair !== undefined && candidate.invariantVars.has(pair.address)) {
                    candidate.disqualified = true;
                }
            }
            if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1
                && candidate.invariantVars.size > 0) {
                const scalar = zpWideScalarVariable(zpUnwrapExpr(token.childs[0]));
                if (scalar !== undefined
                    && [...candidate.invariantVars].some(address =>
                        scalar.address <= address
                        && address < scalar.address + scalar.size)) {
                    candidate.disqualified = true;
                }
            }
        }
        const inlineBody = zpInlineBodyOf(token);
        if (inlineBody !== undefined && !expanding.has(inlineBody)) {
            const inner = new Set(expanding);
            inner.add(inlineBody);
            for (const child of token.childs) scanMentions(child, expanding);
            for (const child of inlineBody.childs) scanMentions(child, inner);
            return;
        }
        for (const child of token.childs) scanMentions(child, expanding);
    };
    scanMentions(body, new Set());
    const qualified = [...candidates.values()]
        .filter((candidate) => !candidate.disqualified
            // A single byte access is the streaming copy/scan
            // shape. A write saves the STX/LDY index transfer
            // (6 cycles) on every element, which amortises
            // the entry computation and the group advance
            // over a full eight-wide group; small known
            // limits unroll by four and keep the plain form,
            // where the entry cost would dominate. A lone
            // read in the X form saves only TXA/TAY (2
            // cycles) against the same advance, so it needs
            // a long or unknown trip count to pay -- except
            // that it also unlocks the absolute,Y copy form
            // for static spans, where the saving is the
            // whole indexed access. In the number-index
            // forms the plain read recomputes the element
            // address, so a lone read pays at any trip count
            // the factor gate admits; those forms pass a
            // variable or large literal limit. Number
            // accesses save the doubled-offset and page
            // selection too, so one is enough there at any
            // factor. A lone affine access (invariant offset
            // or scaled index) likewise recomputes its index
            // and element address on every element in the
            // plain form, so one pays at any trip count.
            && (candidate.accesses.size >= 2 || candidate.elementSize === 2
                || candidate.invariant !== undefined
                || (candidate.coeff ?? 1) !== 1
                || (factor === 8
                    && ([...candidate.accesses.keys()]
                        .some((access) => access.type === "change")
                        || limit === undefined || limit >= 64)))
            && ((factor - 1) * (candidate.coeff ?? 1) + candidate.maxConstant)
                * candidate.elementSize <= 255)
        .sort((a, b) => b.accesses.size - a.accesses.size);
    const result: ZpSeqArray[] = [];
    let freeSlots = slotsAvailable;
    for (const candidate of qualified) {
        // A slot an enclosing loop reused for a derived pointer
        // does not hold the plain base: never reuse it here.
        const cachedBase = S.zpDerivedReusedArrays.has(candidate.address)
            ? undefined : S.zpBaseCache.get(candidate.address);
        if (freeSlots > 0) {
            result.push({
                name: candidate.name, address: candidate.address,
                elementSize: candidate.elementSize,
                pointer: `ZPC${S.zpBaseCacheSlotsUsed + (slotsAvailable - freeSlots)}`,
                factor, coeff: candidate.coeff ?? 1,
                invariant: candidate.invariant,
                accesses: candidate.accesses, restoreBase: false,
                staticLabel: candidate.staticMixed ? undefined : candidate.staticLabel,
                staticLength: candidate.staticMixed ? undefined : candidate.staticLength,
            });
            freeSlots--;
        } else if (cachedBase !== undefined) {
            // No free slot: reuse the cached base slot itself.
            // Every access in the unrolled copies is
            // sequential, and the plain base is restored
            // before the remainder loop.
            result.push({
                name: candidate.name, address: candidate.address,
                elementSize: candidate.elementSize, pointer: cachedBase,
                factor, coeff: candidate.coeff ?? 1,
                invariant: candidate.invariant,
                accesses: candidate.accesses, restoreBase: true,
                staticLabel: candidate.staticMixed ? undefined : candidate.staticLabel,
                staticLength: candidate.staticMixed ? undefined : candidate.staticLength,
            });
        }
    }
    return result;
}

// Body restrictions for the counted forms with the number
// index in its slot (variable bound, and literal bound with
// sequential arrays): every statement compiles in the
// register path, no call can clobber the cache slots, no
// other variable shares the index or limit slot, and no
// poke names those slots or a ZPC cache slot. A call site
// the inline plan expands in place is scanned as loop code
// (arguments and body): a non-inlined call inside the body
// still forbids the form, as do a nested loop, inline asm,
// print, and an assignment or inc of the index or limit
// inside the body, which the unroll plan cannot see there.
export function zpCountedSlotBodyOk(body: Token, indexName: string, indexAddress: number,
    limitName: string | undefined, limitAddress: number | undefined): boolean {
    for (let i = 0; i < body.childs.length - 1; i++) {
        const statement = body.childs[i];
        if (statement.type === "inc" || statement.type === "dec") continue;
        if (statement.type !== "set_word" && statement.type !== "poke"
            && statement.type !== "change" && statement.type !== "if") {
            return false;
        }
        if (!zpStatementZpCompilable(statement)) return false;
    }
    let ok = true;
    const scan = (token: Token, expanding: Set<Token>) => {
        if (!ok) return;
        if (expanding.size > 0) {
            if (token.type === "while" || token.type === "foreach"
                || token.type === "asm" || token.type === "ref_block"
                || token.type === "__prin") ok = false;
            if ((token.type === "set_word" || token.type === "lit_word")
                && (token.txt === indexName || token.txt === limitName)) ok = false;
            if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1) {
                const target = zpUnwrapExpr(token.childs[0]);
                if (target.txt === indexName || target.txt === limitName) ok = false;
            }
        }
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)
                && zpInlineBodyOf(token) === undefined) ok = false;
            if (token.txt !== indexName && token.txt !== limitName) {
                const scalar = zpWideScalarVariable(token);
                if (scalar !== undefined
                    && ((scalar.address < indexAddress + 2
                            && indexAddress < scalar.address + scalar.size)
                        || (limitAddress !== undefined
                            && scalar.address < limitAddress + 2
                            && limitAddress < scalar.address + scalar.size))) {
                    ok = false;
                }
                const array = zpArrayVariable(token);
                if (array !== undefined
                    && (array.address === indexAddress
                        || array.address === limitAddress)) {
                    ok = false;
                }
            }
        }
        if ((token.type === "set_word" || token.type === "lit_word")
            && token.txt !== indexName && token.txt !== limitName) {
            const scalar = zpWideScalarVariable(token);
            if (scalar !== undefined
                && ((scalar.address < indexAddress + 2
                        && indexAddress < scalar.address + scalar.size)
                    || (limitAddress !== undefined
                        && scalar.address < limitAddress + 2
                        && limitAddress < scalar.address + scalar.size))) {
                ok = false;
            }
        }
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined
                && (address === indexAddress || address === indexAddress + 1
                    || address === limitAddress
                    || (limitAddress !== undefined && address === limitAddress + 1)
                    || (address >= 0xa3 && address <= 0xaa))) {
                ok = false;
            }
        }
        const inlineBody = zpInlineBodyOf(token);
        if (inlineBody !== undefined && !expanding.has(inlineBody)) {
            const inner = new Set(expanding);
            inner.add(inlineBody);
            for (const child of token.childs) scan(child, expanding);
            for (const child of inlineBody.childs) scan(child, inner);
            return;
        }
        for (const child of token.childs) scan(child, expanding);
    };
    scan(body, new Set());
    return ok;
}

// The loop index is dead in the body when every mention is
// the final inc or the index expression of a sequential
// access (which the pointer form does not evaluate), and no
// peek/poke names the index slot by literal address. Then
// the slot may lag inside an unrolled group.
export function zpSeqIndexDead(body: Token, seqArrays: ZpSeqArray[],
    indexName: string, indexAddress: number): boolean {
    const allowed = new Set<Token>();
    for (const seq of seqArrays) {
        for (const access of seq.accesses.keys()) {
            const collect = (token: Token) => {
                allowed.add(token);
                for (const child of token.childs) collect(child);
            };
            collect(access.childs[1]);
        }
    }
    let dead = true;
    const scan = (token: Token, expanding: Set<Token>) => {
        if (!dead) return;
        if (token.type === "inc" || token.type === "dec") return;
        if (token.type === "word" && token.txt === indexName
            && zpScalarVariable(token)?.address === indexAddress
            && !allowed.has(token)) dead = false;
        if ((token.type === "set_word" || token.type === "lit_word")
            && token.txt === indexName) dead = false;
        if ((token.type === "peek" && token.childs.length === 1)
            || (token.type === "poke" && token.childs.length === 2)) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address === indexAddress || address === indexAddress + 1) {
                dead = false;
            }
        }
        const inlineBody = zpInlineBodyOf(token);
        if (inlineBody !== undefined && !expanding.has(inlineBody)) {
            const inner = new Set(expanding);
            inner.add(inlineBody);
            for (const child of token.childs) scan(child, expanding);
            for (const child of inlineBody.childs) scan(child, inner);
            return;
        }
        for (const child of token.childs) scan(child, expanding);
    };
    scan(body, new Set());
    return dead;
}

// Page form body plan: byte elements only, every sequential
// access at the index itself (constant zero), and a body
// that cannot clobber Y or read the lagging index slot --
// sequential element assignments, sequential changes with a
// variable, literal or sequential element value, and the
// final index inc. This is the streaming copy/fill/scan
// shape; anything richer keeps the sequential pointer form
// with its unrolled group offsets.
export function zpSeqPageBodyOk(body: Token, seqArrays: ZpSeqArray[],
    indexName: string, indexAddress: number): boolean {
    if (seqArrays.length === 0) return false;
    for (const seq of seqArrays) {
        if (seq.elementSize !== 1) return false;
        // Page form addresses element[index] through Y: an
        // affine cursor does not fit it.
        if (seq.coeff !== 1 || seq.invariant !== undefined) return false;
        for (const constant of seq.accesses.values()) {
            if (constant !== 0) return false;
        }
    }
    if (!zpSeqIndexDead(body, seqArrays, indexName, indexAddress)) return false;
    S.zpSeqCopyOffset = 0;
    let ok = true;
    const statements = body.childs;
    for (let i = 0; i < statements.length - 1 && ok; i++) {
        const statement = statements[i];
        if (statement.type === "set_word" && statement.childs.length === 1) {
            const at = zpUnwrapExpr(statement.childs[0]);
            if (at.type !== "at" || zpSeqArrayAccess(at) === undefined
                || zpScalarVariable(statement) === undefined
                || statement.txt === indexName) ok = false;
            continue;
        }
        if (statement.type === "change" && statement.childs.length === 3
            && zpSeqArrayAccess(statement) !== undefined) {
            const value = zpUnwrapExpr(statement.childs[2]);
            const valueScalar = zpScalarVariable(value);
            const valueAt = value.type === "at"
                ? zpSeqArrayAccess(value) : undefined;
            if (valueScalar === undefined && valueAt === undefined
                && zpConstantLiteral(value) === undefined) ok = false;
            if (valueScalar !== undefined
                && valueScalar.address === indexAddress) ok = false;
            continue;
        }
        ok = false;
    }
    S.zpSeqCopyOffset = undefined;
    return ok;
}

// Page form skeleton for a counted number-index loop: full
// 256-element pages run LDA/STA (pointer),Y with INY/BNE
// (the COPYMEM2 shape, 16 cycles per copied byte), the
// final partial page compares Y against the chunk in NOS.
// Remaining count lives in TOS, computed after the
// sequential pointer entry (which uses TOS as scratch);
// the page body plan guarantees the body touches neither
// TOS/NOS nor Y. The index slot advances by whole pages
// and by the final chunk, so it is exact at exit and
// untouched when the index starts at or past the limit.
// Pointers advance with the pages; a reused base slot is
// restored at the end, as in the group form.
export function zpSeqPageAsm(vocabulary: Vocabulary, ast: Token, target: Target,
    id: number, indexName: string, indexAddress: number,
    limit: number | undefined, limitAddress: number | undefined,
    seqArrays: ZpSeqArray[], seqEntry: Assembly): Assembly {
    const start = `zp_page_${id}`;
    const full = `zp_page_full_${id}`;
    const fullBody = `zp_page_fullbody_${id}`;
    const partial = `zp_page_partial_${id}`;
    const done = `zp_page_done_${id}`;
    const ok = `zp_page_ok_${id}`;
    const limitLo = limit !== undefined ? `#${limit & 255}` : `${limitAddress}`;
    const limitHi = limit !== undefined
        ? `#${(limit >> 8) & 255}` : `${limitAddress! + 1}`;
    S.zpSeqPageY = true;
    S.zpSeqCopyOffset = 0;
    S.zpSeqRemainder = false;
    const bodyAsm = compileNode(vocabulary, ast.childs[1], target);
    S.zpSeqCopyOffset = undefined;
    S.zpSeqPageY = false;
    const advanceChunk = (pointer: string): Assembly => {
        const skip = `zp_page_advance_${S.zpLabelIndex++}`;
        return [
            "CLC",
            `LDA ${pointer}`,
            "ADC NOS",
            `STA ${pointer}`,
            `BCC ${skip}`,
            `INC ${pointer}+1`,
            `${skip}:`,
        ];
    };
    return [
        `; zp-registers: while ${indexName} < ${limit ?? "limit"} page sequential form, Y page offset, full pages INY/BNE, remainder loop after`,
        `LDA ${indexAddress + 1}`,
        `CMP ${limitHi}`,
        `BCC ${ok}`,
        `BNE zp_page_out_${id}`,
        `LDA ${indexAddress}`,
        `CMP ${limitLo}`,
        `BCC ${ok}`,
        `zp_page_out_${id}:`,
        `JMP ${done}`,
        `${ok}:`,
        ...seqEntry,
        "; zp: remaining count into TOS",
        "SEC",
        `LDA ${limitLo}`,
        `SBC ${indexAddress}`,
        "STA TOS",
        `LDA ${limitHi}`,
        `SBC ${indexAddress + 1}`,
        "STA TOS+1",
        `${start}:`,
        "LDA TOS+1",
        `BEQ zp_page_partial_check_${id}`,
        `JMP ${full}`,
        `zp_page_partial_check_${id}:`,
        "LDA TOS",
        `BNE zp_page_partial_setup_${id}`,
        `JMP ${done}`,
        `zp_page_partial_setup_${id}:`,
        "STA NOS",
        "LDY #0",
        `${partial}:`,
        ...bodyAsm,
        "INY",
        "CPY NOS",
        `BCC ${partial}`,
        `; zp: index ${indexName} and sequential pointers advance by the final chunk`,
        ...advanceChunk(`${indexAddress}`),
        ...seqArrays.flatMap((seq) => advanceChunk(seq.pointer)),
        `JMP ${done}`,
        `${full}:`,
        "LDY #0",
        `${fullBody}:`,
        ...bodyAsm,
        "INY",
        `BNE ${fullBody}`,
        `; zp: full page done, index ${indexName} and sequential pointers advance by 256`,
        "DEC TOS+1",
        `INC ${indexAddress + 1}`,
        ...seqArrays.map((seq) => `INC ${seq.pointer}+1`),
        `JMP ${start}`,
        `${done}:`,
        ...seqArrays.filter((seq) => seq.restoreBase).flatMap((seq) => [
            `; zp: restore ${seq.name} plain base into ${seq.pointer} after the loop`,
            `LDA ${seq.address}`,
            `STA ${seq.pointer}`,
            `LDA ${seq.address + 1}`,
            `STA ${seq.pointer}+1`,
        ]),
    ];
}

// Advance a zero-page pointer by a small constant: the high
// byte only changes on carry out of the low byte, so branch
// over the INC instead of loading, adding zero and storing
// the high byte every time (13 cycles without carry, 17
// with, against 18 for the full 16-bit add).
export function zpAdvancePointerAsm(pointer: string, amount: number,
    xHi = false): Assembly {
    // Amounts past a byte (an affine column cursor advancing
    // factor*coeff*elementSize, e.g. 8*16*2 = 256): the low
    // byte adds amount mod 256 with its carry, the high byte
    // increments by the whole pages plus that carry.
    const pages = Math.floor(amount / 256);
    if (amount % 256 === 0) {
        return Array.from({ length: pages }, () => [
            `INC ${pointer}+1`,
            ...(xHi ? ["INX"] : []),
        ]).flat();
    }
    const skip = `zp_advance_${S.zpLabelIndex++}`;
    return [
        "CLC",
        `LDA ${pointer}`,
        `ADC #${amount % 256}`,
        `STA ${pointer}`,
        `BCC ${skip}`,
        `INC ${pointer}+1`,
        ...(xHi ? ["INX"] : []),
        `${skip}:`,
        ...Array.from({ length: pages }, () => [
            `INC ${pointer}+1`,
            ...(xHi ? ["INX"] : []),
        ]).flat(),
    ];
}

// Sequential element pointer entry: ptr = base + size*index.
// The common entry index is zero (a fresh scan), where the
// pointer is just the base: a runtime zero test copies the
// base (12 cycles, or nothing when the pointer reuses the
// cached base slot) instead of the full scaled-index add.
// A nonzero index pays the test and takes the full entry.
// Affine sequential pointer entry: ptr = base +
// elementSize*(invariant + coeff*index). The invariant
// evaluates into R0 (pure scalar arithmetic, proven at plan
// time), the entry index arrives in R1 from the caller's
// indexAsm (X transfer or slot load), coeff*index forms in
// R2 by shift/add over the coefficient bits, and the sum
// scales and adds the base modulo 65536, exactly the plain
// address formation. Runs once per loop entry, so clarity
// beats cleverness here.
export function zpSeqAffineEntryAsm(seqArray: ZpSeqArray,
    baseLo: string, baseHi: string, indexAsm: Assembly): Assembly {
    const ret: Assembly = [
        `; zp: affine element pointer ${seqArray.name} = base + ${seqArray.elementSize}*(invariant + ${seqArray.coeff}*index) into ${seqArray.pointer}`,
        ...(seqArray.invariant !== undefined
            ? compileExprToZpRegister(seqArray.invariant, 0, true)
            : ["LDA #0", "STA R0", "STA R0+1"]),
        ...indexAsm,
    ];
    if (seqArray.coeff === 1) {
        ret.push("LDA R1", "STA R2", "LDA R1+1", "STA R2+1");
    } else {
        ret.push("LDA #0", "STA R2", "STA R2+1");
        let coeff = seqArray.coeff;
        let first = true;
        while (coeff > 0) {
            if (!first) ret.push("ASL R1", "ROL R1+1");
            first = false;
            if (coeff & 1) {
                ret.push(
                    "CLC", "LDA R2", "ADC R1", "STA R2",
                    "LDA R2+1", "ADC R1+1", "STA R2+1",
                );
            }
            coeff >>= 1;
        }
    }
    ret.push(
        "CLC", "LDA R0", "ADC R2", "STA R0",
        "LDA R0+1", "ADC R2+1", "STA R0+1",
        ...(seqArray.elementSize === 2 ? ["ASL R0", "ROL R0+1"] : []),
        "CLC",
        `LDA ${baseLo}`,
        "ADC R0",
        `STA ${seqArray.pointer}`,
        `LDA ${baseHi}`,
        "ADC R0+1",
        `STA ${seqArray.pointer}+1`,
    );
    return ret;
}

export function zpSeqEntryAsm(seqArrays: ZpSeqArray[], indexName: string,
    zeroTest: (fullLabel: string) => Assembly,
    fullEntry: (seqArray: ZpSeqArray, baseLo: string, baseHi: string) => Assembly): Assembly {
    if (seqArrays.length === 0) return [];
    const id = S.zpLabelIndex++;
    const full = `zp_seq_full_${id}`;
    const done = `zp_seq_done_${id}`;
    const bases = seqArrays.map((seqArray) => {
        const cachedBase = S.zpDerivedReusedArrays.has(seqArray.address)
            ? undefined : S.zpBaseCache.get(seqArray.address);
        return {
            seqArray,
            baseLo: cachedBase ?? `${seqArray.address}`,
            baseHi: cachedBase !== undefined
                ? `${cachedBase}+1` : `${seqArray.address + 1}`,
        };
    });
    const affine = seqArrays.some((seqArray) =>
        seqArray.coeff !== 1 || seqArray.invariant !== undefined);
    if (affine) {
        // An affine pointer at index zero is base +
        // elementSize*invariant, not the base: no zero
        // shortcut, every pointer takes the full entry.
        return bases.flatMap(({ seqArray, baseLo, baseHi }) => [
            `; zp: sequential element pointer ${seqArray.name} entry into ${seqArray.pointer}`,
            ...fullEntry(seqArray, baseLo, baseHi),
        ]);
    }
    return [
        `; zp: sequential element pointer entry, ${indexName} = 0 copies the base`,
        ...zeroTest(full),
        ...bases.flatMap(({ seqArray, baseLo, baseHi }) => seqArray.restoreBase ? [] : [
            `LDA ${baseLo}`,
            `STA ${seqArray.pointer}`,
            `LDA ${baseHi}`,
            `STA ${seqArray.pointer}+1`,
        ]),
        `JMP ${done}`,
        `${full}:`,
        ...bases.flatMap(({ seqArray, baseLo, baseHi }) => [
            `; zp: sequential element pointer ${seqArray.name} = base + ${seqArray.elementSize}*${indexName} into ${seqArray.pointer}`,
            ...fullEntry(seqArray, baseLo, baseHi),
        ]),
        `${done}:`,
    ];
}

export function compileIncZpRegister(ast: Token): Assembly | undefined {
    if (ast.childs.length !== 1) return undefined;
    const quadVariable = (ast.type === "inc" || ast.type === "dec")
        ? zp64Variable(zpUnwrapExpr(ast.childs[0])) : undefined;
    if (quadVariable !== undefined) {
        // Quad inc/dec in place on the slot, wrapping
        // modulo 2^64: INC carry chain, SEC/SBC borrow
        // chain, no register touched.
        if (ast.type === "dec") {
            const ret: Assembly = [
                `; zp-registers: dec 2Long ${ast.childs[0].txt} in place at ${quadVariable.address}, wrap modulo 2^64`,
                "SEC"];
            for (let k = 0; k < 8; k++) {
                ret.push(`LDA ${quadVariable.address + k}`,
                    `SBC #${k === 0 ? 1 : 0}`,
                    `STA ${quadVariable.address + k}`);
            }
            return ret;
        }
        const id = S.zpLabelIndex++;
        const done = `zp64_inc_done_${id}`;
        const ret: Assembly = [
            `; zp-registers: inc 2Long ${ast.childs[0].txt} in place at ${quadVariable.address}, wrap modulo 2^64`];
        for (let k = 0; k < 8; k++) {
            ret.push(`INC ${quadVariable.address + k}`);
            if (k < 7) ret.push(`BNE ${done}`);
        }
        ret.push(`${done}:`);
        return ret;
    }
    if (ast.type === "dec") {
        // Plain scalar dec in place on the slot: DEC for a
        // byte, SEC/SBC borrow chain for Number/Long. The
        // loop-index plans below are inc shapes; a dec of
        // anything without a slot stays classic.
        const variable = zpWideScalarVariable(zpUnwrapExpr(ast.childs[0]));
        if (variable === undefined) return undefined;
        if (variable.size === 1) {
            return [
                `; zp-registers: dec byte ${ast.childs[0].txt} in place at ${variable.address}`,
                `DEC ${variable.address}`,
            ];
        }
        const ret: Assembly = [
            `; zp-registers: dec ${ast.childs[0].txt} in place at ${variable.address}, wrap at type width`,
            "SEC",
        ];
        for (let k = 0; k < variable.size; k++) {
            ret.push(`LDA ${variable.address + k}`,
                `SBC #${k === 0 ? 1 : 0}`,
                `STA ${variable.address + k}`);
        }
        return ret;
    }
    if (ast.type !== "inc") return undefined;
    const longInc = zpLongVariable(zpUnwrapExpr(ast.childs[0]));
    if (longInc !== undefined) {
        // Long inc in place on the slot: INC chain through
        // the four bytes, wrapping modulo 2^32. No register
        // or index register is touched.
        const id = S.zpLabelIndex++;
        const done = `zp_long_inc_done_${id}`;
        return [
            `; zp-registers: inc Long ${ast.childs[0].txt} in place at ${longInc.address}, wrap modulo 2^32`,
            `INC ${longInc.address}`,
            `BNE ${done}`,
            `INC ${longInc.address + 1}`,
            `BNE ${done}`,
            `INC ${longInc.address + 2}`,
            `BNE ${done}`,
            `INC ${longInc.address + 3}`,
            `${done}:`,
        ];
    }
    if (S.zpSeqPageY && S.zpSeqIndexInc !== undefined
        && zpUnwrapExpr(ast.childs[0]).txt === S.zpSeqIndexInc.name) {
        return [`; zp: inc loop index ${S.zpSeqIndexInc.name} absorbed into page offset in Y`];
    }
    if (S.zpSeqAbsoluteY && S.zpSeqIndexInc !== undefined
        && zpUnwrapExpr(ast.childs[0]).txt === S.zpSeqIndexInc.name) {
        // Y holds the byte offset: group copies fold the inc
        // into the copy offset and the group advance, the
        // remainder steps Y by one element.
        if (!S.zpSeqRemainder) {
            return [`; zp: inc loop index ${S.zpSeqIndexInc.name} absorbed into absolute,Y group offset`];
        }
        const size = S.zpSeqArrays[0]?.elementSize ?? 1;
        return [
            `; zp: inc loop index ${S.zpSeqIndexInc.name} steps Y by one element`,
            ...Array.from({ length: size }, () => "INY"),
        ];
    }
    if (S.zpScanAdvance !== undefined && S.zpScanAdvance.token === ast
        && S.zpSeqCopyOffset === undefined && S.zpXIndex === undefined) {
        const id = S.zpLabelIndex++;
        const done = `zp_scan_inc_done_${id}`;
        const pointerDone = `zp_scan_ptr_done_${id}`;
        return [
            `; zp-registers: inc scan index in place at ${S.zpScanAdvance.indexAddress}, cursor ${S.zpScanAdvance.pointer} advances beside it`,
            `INC ${S.zpScanAdvance.indexAddress}`,
            `BNE ${done}`,
            `INC ${S.zpScanAdvance.indexAddress + 1}`,
            `${done}:`,
            `INC ${S.zpScanAdvance.pointer}`,
            `BNE ${pointerDone}`,
            `INC ${S.zpScanAdvance.pointer}+1`,
            `${pointerDone}:`,
            ...(S.zpScanAdvance.elementSize === 2 ? [
                `INC ${S.zpScanAdvance.pointer}`,
                `BNE zp_scan_ptr2_done_${id}`,
                `INC ${S.zpScanAdvance.pointer}+1`,
                `zp_scan_ptr2_done_${id}:`,
            ] : []),
        ];
    }
    const seq = S.zpSeqPtrs.find((candidate) => candidate.incToken === ast);
    if (seq !== undefined && S.zpSeqCopyOffset !== undefined && !S.zpSeqRemainder) {
        if (S.zpSeqCopyOffset < seq.factor - 1) {
            return [`; zp: sequential inc ${seq.name} absorbed into group offset ${S.zpSeqCopyOffset + 1}`];
        }
        return [
            `; zp: sequential pointer ${seq.name} += ${seq.factor} once per unrolled group`,
            ...zpAdvancePointerAsm(`${seq.address}`, seq.factor),
        ];
    }
    const incToken = zpUnwrapExpr(ast.childs[0]);
    const isSeqIndexInc = S.zpSeqIndexInc !== undefined
        && incToken.type === "word" && incToken.txt === S.zpSeqIndexInc.name
        && zpScalarVariable(incToken)?.address === S.zpSeqIndexInc.address;
    if (!zpIsXIndex(ast.childs[0]) && !isSeqIndexInc) {
        // Plain scalar inc in place on the slot: INC, carry
        // into the high byte for a Number. The loop-index
        // forms above keep their absorbed/X shapes; anything
        // else (a field, an element) stays classic.
        const variable = zpScalarVariable(incToken);
        if (variable === undefined) return undefined;
        if (variable.size === 1) {
            return [
                `; zp-registers: inc byte ${incToken.txt} in place at ${variable.address}`,
                `INC ${variable.address}`,
            ];
        }
        const id = S.zpLabelIndex++;
        const done = `zp_inc_done_${id}`;
        return [
            `; zp-registers: inc ${incToken.txt} in place at ${variable.address}`,
            `INC ${variable.address}`,
            `BNE ${done}`,
            `INC ${variable.address + 1}`,
            `${done}:`,
        ];
    }
    const groupAdd = S.zpSeqIndexGroupAdd !== undefined && isSeqIndexInc
        && !S.zpSeqRemainder && S.zpSeqCopyOffset !== undefined
        ? S.zpSeqIndexGroupAdd : undefined;
    const ret: Assembly = zpIsXIndex(ast.childs[0])
        ? S.zpXCountdown && !S.zpSeqRemainder
            ? [`; zp: inc loop index ${S.zpXIndex!.name} absorbed into group countdown`]
            : [`; zp: inc loop index ${S.zpXIndex!.name} in X`, "INX"]
        : groupAdd !== undefined
            ? S.zpSeqCopyOffset! < groupAdd.factor - 1
                ? [`; zp: inc loop index ${groupAdd.name} absorbed into group offset ${S.zpSeqCopyOffset! + 1}`]
                : [
                    `; zp: loop index ${groupAdd.name} += ${groupAdd.factor} once per unrolled group`,
                    "CLC",
                    `LDA ${groupAdd.address}`,
                    `ADC #${groupAdd.factor}`,
                    `STA ${groupAdd.address}`,
                    `BCC zp_inc_done_${S.zpLabelIndex}`,
                    `INC ${groupAdd.address + 1}`,
                    `zp_inc_done_${S.zpLabelIndex++}:`,
                ]
            : [
                `; zp: inc loop index ${S.zpSeqIndexInc!.name} in its slot`,
                `INC ${S.zpSeqIndexInc!.address}`,
                `BNE zp_inc_done_${S.zpLabelIndex}`,
                `INC ${S.zpSeqIndexInc!.address + 1}`,
                `zp_inc_done_${S.zpLabelIndex++}:`,
            ];
    if (S.zpSeqCopyOffset !== undefined && isSeqIndexInc) {
        for (const seqArray of S.zpSeqArrays) {
            if (S.zpSeqRemainder) {
                const advance = seqArray.coeff * seqArray.elementSize;
                ret.push(
                    `; zp: sequential element pointer ${seqArray.name} += ${advance} per remainder iteration`,
                    ...zpAdvancePointerAsm(seqArray.pointer, advance),
                );
            } else if (S.zpSeqCopyOffset === seqArray.factor - 1) {
                const advance = seqArray.factor * seqArray.coeff * seqArray.elementSize;
                ret.push(
                    `; zp: sequential element pointer ${seqArray.name} += ${advance} once per unrolled group`,
                    ...zpAdvancePointerAsm(seqArray.pointer, advance),
                );
            }
        }
    }
    return ret;
}

// Strided pointer strength reduction. A while m < bound
// whose body accesses byte or number arrays at m and ends
// with the advance m: m + step, step a literal or a
// variable the body never assigns, is the variable-stride
// shape no counted/sequential plan can take: the trip
// count is data dependent and the stride is not one
// element. Each array accessed at m gets a ZPC pointer
// initialised to base+size*m at entry and advanced by
// size*step at the advance statement, so accesses are
// LDA/STA (pointer),Y (Y=1 for a number element's high
// byte) with no base+size*m reformation per iteration.
// Byte and number arrays mix freely in one loop: the
// scaling is per pointer. The index slot lags for the
// whole loop and is reconstructed as (pointer-base)/size
// of the first array at exit; reads of m outside the
// access indices therefore exclude the transform, as do
// assignments to m (other than the advance), to the step,
// to the bound or to an accessed array, nested loops,
// calls, print, inline asm, pokes naming the protected
// slots or the ZPC cache, and any other variable sharing
// a protected slot. The bound is a literal
// (or a known array/string length) or an invariant number
// variable in zero page; the index and the step variable
// must also live in zero page, so their slots are direct
// operands. Several arrays advance in lockstep, one ZPC
// slot each, plus one for the end pointer; an alias
// variable gets its own pointer to the same base and
// advances in lockstep, so writes through either name
// land on the same element in statement order. Statements must compile in the
// register path (an if with register statements included),
// so nothing can clobber the ZPC slots mid-loop; an inc of
// an unrelated variable is the one classic statement
// admitted, a direct INC in memory.
//
// The loop test compares the first pointer against the end
// pointer base+size*bound instead of comparing m against
// bound. That equivalence needs base+size*bound and
// base+size*(bound+step) to stay inside 16 bits: iterates
// satisfy m < bound, so base+size*m < base+size*bound is
// exact, and the final advance reaches at most
// base+size*(bound-1+step), still exact, so the pointer
// compare decides exactly like m < bound and the
// reconstructed index is the plain loop's first m >= bound
// (no 16-bit wrap of m either, since base+size*m stays
// below 65536). The other pointers need no such proof:
// their arithmetic is modulo 65536 exactly like the plain
// loop's address formation, wrap included. The no-wrap
// conditions are checked at runtime on entry, together
// with the scaling overflows a carry check cannot see: a
// number first array needs bound < 32768 so 2*bound itself
// does not wrap, and any number array needs step < 32768
// so the doubled step is exact (literals are checked at
// compile time instead, keeping the plain form). When a
// guard fails the plain loop runs instead, duplicated
// after the strided form like the absolute,Y fallback, so
// the general case keeps its exact semantics wherever the
// array happens to live. A zero-iteration entry (m already
// at or past the bound) leaves the index slot untouched,
// and a zero step loops forever in both forms, as the
// plain loop does. A number step variable gets two copies
// of the body, chosen by an entry test: the byte form
// (low-byte add, carry branch over the high INC) when the
// scaled step fits in a byte -- step high byte zero, and
// step < 128 when a number array doubles it -- and the
// full 16-bit add otherwise; the step is invariant in the
// body, so the choice holds for every iteration, and
// entry and exit stay shared. The LDY #0 entry hoist is
// disabled when a number array is present: its accesses
// leave Y=1 after the high byte, so each access reloads
// Y=0 instead.
export type ZpStridedArray = {
    name: string, address: number, elementSize: number,
    accesses: Set<Token>,
};
export type ZpStridedPlan = {
    indexName: string, indexAddress: number,
    boundLiteral?: number, boundName?: string, boundAddress?: number,
    stepLiteral?: number, stepName?: string,
    stepAddress?: number, stepSize: number,
    arrays: ZpStridedArray[], advance: Token,
};

export function zpStridedPlan(ast: Token): ZpStridedPlan | undefined {
    if (S.zpSeqCopyOffset !== undefined || S.zpSeqPageY || S.zpSeqAbsoluteY
        || S.zpXIndex !== undefined || S.zpForeachValue !== undefined) {
        return undefined;
    }
    if (ast.type !== "while" || ast.childs.length !== 2) return undefined;
    const condition = ast.childs[0];
    if (condition.type !== "lt" || condition.childs.length !== 2) return undefined;
    const indexToken = zpUnwrapExpr(condition.childs[0]);
    if (indexToken.type !== "word" || indexToken.childs.length !== 0
        || indexToken.out !== "number") return undefined;
    const indexDirect = zpDirectScalar(indexToken);
    const indexDef = zpValueDef(indexToken);
    if (indexDirect === undefined || indexDirect.size !== 2
        || indexDef === undefined) return undefined;
    const boundLiteral = zpConstantLiteral(condition.childs[1])
        ?? zpKnownLengthOf(condition.childs[1]);
    let boundName: string | undefined;
    let boundAddress: number | undefined;
    let boundDef: Token | undefined;
    if (boundLiteral !== undefined) {
        if (boundLiteral < 1 || boundLiteral > 65535) return undefined;
    } else {
        const boundToken = zpUnwrapExpr(condition.childs[1]);
        if (boundToken.type !== "word" || boundToken.childs.length !== 0
            || boundToken.out !== "number") return undefined;
        const boundDirect = zpDirectScalar(boundToken);
        if (boundDirect === undefined || boundDirect.size !== 2) return undefined;
        boundName = boundToken.txt;
        boundAddress = boundDirect.address;
        boundDef = zpValueDef(boundToken)?.token;
        if (boundDef === undefined || boundDef === indexDef.token) return undefined;
    }
    const body = ast.childs[1];
    if (body.type !== "block" || body.childs.length < 2
        || body.childs.length > 8) return undefined;
    const advance = body.childs[body.childs.length - 1];
    if (advance.type !== "set_word" || advance.childs.length !== 1
        || zpScalarVariable(advance)?.address !== indexDirect.address
        || zpValueDef(advance)?.token !== indexDef.token) return undefined;
    const advanceExpr = zpUnwrapExpr(advance.childs[0]);
    if (advanceExpr.type !== "plus" || advanceExpr.childs.length !== 2
        || advanceExpr.out !== "number") return undefined;
    let stepToken: Token | undefined;
    let advanceIndexToken: Token | undefined;
    for (const [indexSide, stepSide] of [[0, 1], [1, 0]] as const) {
        const candidate = zpUnwrapExpr(advanceExpr.childs[indexSide]);
        if (candidate.type === "word" && candidate.childs.length === 0
            && zpValueDef(candidate)?.token === indexDef.token) {
            advanceIndexToken = candidate;
            stepToken = advanceExpr.childs[stepSide];
            break;
        }
    }
    if (stepToken === undefined || advanceIndexToken === undefined) return undefined;
    const stepLiteral = zpConstantLiteral(stepToken);
    let stepName: string | undefined;
    let stepAddress: number | undefined;
    let stepSize = 2;
    let stepDef: Token | undefined;
    if (stepLiteral === undefined) {
        const stepWord = zpUnwrapExpr(stepToken);
        if (stepWord.type !== "word" || stepWord.childs.length !== 0) return undefined;
        const stepDirect = zpDirectScalar(stepWord);
        if (stepDirect === undefined) return undefined;
        stepName = stepWord.txt;
        stepAddress = stepDirect.address;
        stepSize = stepDirect.size;
        stepDef = zpValueDef(stepWord)?.token;
        if (stepDef === undefined || stepDef === indexDef.token
            || stepDef === boundDef) return undefined;
    }
    // Protected slot ranges: index, step, bound. Pairwise
    // disjoint and clear of the register/TOS and ZPC areas
    // (the hot pool between them is where they normally live).
    const protectedRanges: { address: number, size: number }[] = [
        { address: indexDirect.address, size: 2 },
        ...(stepAddress !== undefined
            ? [{ address: stepAddress, size: stepSize }] : []),
        ...(boundAddress !== undefined
            ? [{ address: boundAddress, size: 2 }] : []),
    ];
    const overlaps = (a: { address: number, size: number },
        b: { address: number, size: number }) =>
        a.address < b.address + b.size && b.address < a.address + a.size;
    const reserved = [
        { address: 0x80, size: 0x14 }, // TOS/NOS/R0-R6
        { address: 0xa3, size: 8 },    // ZPC0-ZPC3
    ];
    for (let i = 0; i < protectedRanges.length; i++) {
        for (const range of reserved) {
            if (overlaps(protectedRanges[i], range)) return undefined;
        }
        for (let j = i + 1; j < protectedRanges.length; j++) {
            if (overlaps(protectedRanges[i], protectedRanges[j])) return undefined;
        }
    }
    // Collect the accesses at the index, per array slot.
    const arraysByAddress = new Map<number, ZpStridedArray>();
    const arrayDefs = new Set<Token>();
    const allowedIndexTokens = new Set<Token>([advanceIndexToken]);
    let forbidden = false;
    const collect = (token: Token) => {
        if ((token.type === "at" || token.type === "change")
            && token.childs.length >= 2) {
            const index = zpUnwrapExpr(token.childs[1]);
            if (index.type === "word" && index.childs.length === 0
                && zpValueDef(index)?.token === indexDef.token) {
                const array = zpArrayVariable(token.childs[0]);
                if (array === undefined || array.elementSize === 4) {
                    // Long elements keep the plain form: no
                    // strided pointer claims element size 4.
                    forbidden = true;
                } else {
                    let entry = arraysByAddress.get(array.address);
                    if (entry === undefined) {
                        entry = {
                            name: token.childs[0].txt,
                            address: array.address,
                            elementSize: array.elementSize,
                            accesses: new Set(),
                        };
                        arraysByAddress.set(array.address, entry);
                    }
                    entry.accesses.add(token);
                    arrayDefs.add(array.defToken);
                    allowedIndexTokens.add(index);
                }
            }
        }
        for (const child of token.childs) collect(child);
    };
    collect(body);
    if (forbidden || arraysByAddress.size === 0) return undefined;
    const arrays = [...arraysByAddress.values()];
    if (arrays.some((array) => array.elementSize === 2)
        && stepLiteral !== undefined && stepLiteral >= 32768) {
        return undefined;
    }
    if (arrays[0].elementSize === 2 && boundLiteral !== undefined
        && boundLiteral >= 32768) return undefined;
    if (S.zpBaseCacheSlotsUsed + arrays.length + 1 > ZP_BASE_CACHE_SLOTS) {
        return undefined;
    }
    for (const array of arrays) {
        const range = { address: array.address, size: 4 };
        for (const other of [...protectedRanges, ...reserved]) {
            if (overlaps(range, other)) return undefined;
        }
    }
    const allProtected = [
        ...protectedRanges,
        ...arrays.map((array) => ({ address: array.address, size: 4 })),
    ];
    const knownDefs = new Set<Token>([
        indexDef.token, ...arrayDefs,
        ...(stepDef !== undefined ? [stepDef] : []),
        ...(boundDef !== undefined ? [boundDef] : []),
    ]);
    const scan = (token: Token) => {
        if (forbidden) return;
        if (token.type === "while" || token.type === "foreach"
            || token.type === "asm" || token.type === "ref_block"
            || token.type === "return" || token.type === "lit_word"
            || token.type === "word_block" || token.type === "struct") {
            forbidden = true;
            return;
        }
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)) forbidden = true;
            if (token.childs.length === 0
                && zpValueDef(token)?.token === indexDef.token
                && !allowedIndexTokens.has(token)) forbidden = true;
        }
        if (token.type === "set_word" && token !== advance) {
            const def = zpValueDef(token)?.token;
            if (def !== undefined && knownDefs.has(def)) forbidden = true;
        }
        if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1) {
            const def = zpValueDef(zpUnwrapExpr(token.childs[0]))?.token;
            if (def !== undefined && knownDefs.has(def)) forbidden = true;
        }
        // No other variable may share a protected slot.
        if (token.type === "word" || token.type === "set_word") {
            const def = zpValueDef(token)?.token;
            if (def === undefined || !knownDefs.has(def)) {
                const scalar = zpWideScalarVariable(token);
                const pair = zpPairVariable(token);
                const struct = zpStructVariable(token);
                const range = scalar !== undefined
                    ? { address: scalar.address, size: scalar.size }
                    : pair !== undefined
                        ? { address: pair.address, size: 4 }
                        : struct !== undefined
                            ? { address: struct.address, size: 2 }
                            : undefined;
                if (range !== undefined
                    && allProtected.some((other) => overlaps(range, other))) {
                    forbidden = true;
                }
            }
        }
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined
                && allProtected.some((other) =>
                    overlaps({ address, size: 1 }, other))) {
                forbidden = true;
            }
        }
        if (token.type === "peek" && token.childs.length === 1) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined
                && (overlaps({ address, size: 1 },
                    { address: indexDirect.address, size: 2 })
                    || (address >= 0xa3 && address <= 0xaa))) {
                forbidden = true;
            }
        }
        for (const child of token.childs) scan(child);
    };
    scan(body);
    if (forbidden) return undefined;
    for (let i = 0; i < body.childs.length - 1; i++) {
        const statement = body.childs[i];
        if (statement.type === "inc" || statement.type === "dec") continue;
        if (statement.type !== "set_word" && statement.type !== "poke"
            && statement.type !== "change" && statement.type !== "if") {
            return undefined;
        }
        if (!zpStatementZpCompilable(statement)) return undefined;
    }
    return {
        indexName: indexToken.txt, indexAddress: indexDirect.address,
        boundLiteral, boundName, boundAddress,
        stepLiteral, stepName, stepAddress, stepSize,
        arrays, advance,
    };
}

// Conservative upper bound, in bytes, of the machine code an
// Assembly fragment assembles to, or undefined when any line is
// not provably bounded (unknown mnemonic or directive, org,
// macro invocation). Used to prove a backward branch reaches
// its target: the bound must never undercount, so unknown
// symbol operands count as absolute (3 bytes), parenthesised
// operands count 3 even when (zp),Y assembles to 2, and the
// later peephole pass only ever shrinks code (it comments
// instructions out or turns LDY zp into TAY), never grows it.
// Comments and labels emit nothing; equates emit nothing.
export const ZP_6502_MNEMONICS = new Set([
    "ADC", "AND", "ASL", "BCC", "BCS", "BEQ", "BIT", "BMI", "BNE",
    "BPL", "BRK", "BVC", "BVS", "CLC", "CLD", "CLI", "CLV", "CMP",
    "CPX", "CPY", "DEC", "DEX", "DEY", "EOR", "INC", "INX", "INY",
    "JMP", "JSR", "LDA", "LDX", "LDY", "LSR", "NOP", "ORA", "PHA",
    "PHP", "PLA", "PLP", "ROL", "ROR", "RTI", "RTS", "SBC", "SEC",
    "SED", "SEI", "STA", "STX", "STY", "TAX", "TAY", "TSX", "TXA",
    "TXS", "TYA",
]);
export const ZP_BRANCH_MNEMONICS = new Set([
    "BCC", "BCS", "BEQ", "BMI", "BNE", "BPL", "BVC", "BVS",
]);
// Zero-page equates from ZP_EQU_DEFINITIONS (plus the R/ZPC
// families): operands naming these assemble to 2 bytes.
export const ZP_KNOWN_ZP_SYMBOLS = new Set([
    "HEAPADD", "LEN", "SAVE_X", "SAVE_Y", "CURX", "CURY", "CURSOR",
    "HEAPTOP", "CTX_SP16", "AUX", "SP16", "STACKACCESS", "STACKBASE",
    "TOS", "NOS",
]);
export function zpAsmUpperBoundBytes(asm: Assembly): number | undefined {
    let total = 0;
    for (const rawLine of asm) {
        // Strip a trailing comment, respecting quoted strings.
        let line = "";
        let inQuote = false;
        for (let i = 0; i < rawLine.length; i++) {
            const ch = rawLine[i];
            if (ch === '"') inQuote = !inQuote;
            if (ch === ";" && !inQuote) break;
            line += ch;
        }
        line = line.trim();
        if (line === "") continue;
        // A label, alone or before an instruction on the line.
        const label = line.match(/^\.?[A-Za-z_][\w.]*:\s*/);
        if (label !== null) {
            line = line.slice(label[0].length).trim();
            if (line === "") continue;
        }
        if (line.startsWith("*")) return undefined; // org: PC moves
        // An equate emits nothing.
        if (/^[A-Za-z_][\w.]*\s*=/.test(line)) continue;
        if (line.startsWith(".")) {
            const directive = line.match(/^\.(\w+)\s*(.*)$/);
            if (directive === null) return undefined;
            const name = directive[1].toLowerCase();
            const rest = directive[2].trim();
            if (name === "byte" || name === "db" || name === "word"
                || name === "dw") {
                if (rest === "") return undefined;
                // Count comma-separated items outside quotes;
                // a quoted item in .byte counts its characters.
                let items = 0;
                let quoted = false;
                let itemQuoted = false;
                for (let i = 0; i < rest.length; i++) {
                    const ch = rest[i];
                    if (ch === '"') {
                        quoted = !quoted;
                        itemQuoted = true;
                    } else if (quoted) {
                        items++;
                    } else if (ch === "," && !itemQuoted) {
                        items++;
                    } else if (ch === ",") {
                        itemQuoted = false;
                    }
                }
                if (quoted) return undefined;
                if (!itemQuoted) items++;
                total += items * (name === "word" || name === "dw" ? 2 : 1);
                continue;
            }
            if (name === "text" || name === "asc" || name === "ascii") {
                const quoted = rest.match(/^"([^"]*)"$/);
                if (quoted === null) return undefined;
                total += quoted[1].length;
                continue;
            }
            if (name === "fill" || name === "ds") {
                const count = rest.match(/^(\d+|\$[0-9a-fA-F]+)\b/);
                if (count === null) return undefined;
                total += count[1].startsWith("$")
                    ? parseInt(count[1].slice(1), 16)
                    : parseInt(count[1], 10);
                continue;
            }
            return undefined;
        }
        const instruction = line.match(/^([A-Za-z]{3})\b\s*(.*)$/);
        if (instruction === null) return undefined;
        const mnemonic = instruction[1].toUpperCase();
        if (!ZP_6502_MNEMONICS.has(mnemonic)) return undefined;
        const operand = instruction[2].trim();
        if (operand === "" || operand === "A") {
            total += 1;
        } else if (operand.startsWith("#") || ZP_BRANCH_MNEMONICS.has(mnemonic)) {
            total += 2;
        } else if (mnemonic === "JMP" || mnemonic === "JSR"
            || operand.includes("(")) {
            total += 3;
        } else {
            const bare = operand.replace(/,\s*[XY]$/i, "").trim();
            const numeric = bare.match(
                /^(\$[0-9a-fA-F]+|%[01]+|\d+)(\s*([+-])\s*(\$[0-9a-fA-F]+|\d+))?$/);
            if (numeric !== null) {
                const parse = (text: string) => text.startsWith("$")
                    ? parseInt(text.slice(1), 16)
                    : text.startsWith("%")
                        ? parseInt(text.slice(1), 2)
                        : parseInt(text, 10);
                let value = parse(numeric[1]);
                if (numeric[4] !== undefined) {
                    value += (numeric[3] === "-" ? -1 : 1) * parse(numeric[4]);
                }
                total += value >= 0 && value <= 255 ? 2 : 3;
            } else {
                const symbol = bare.match(/^([A-Za-z_][\w.]*)(\+1)?$/);
                total += symbol !== null
                    && (ZP_KNOWN_ZP_SYMBOLS.has(symbol[1])
                        || /^R\d+$/.test(symbol[1])
                        || /^ZPC\d$/.test(symbol[1])) ? 2 : 3;
            }
        }
    }
    return total;
}

// Tail test for a zp foreach cursor loop: cursor < end,
// branching straight back to the body label when the segment
// from the body label to the end of the second BCC provably
// fits the 6502 branch range. The test itself is 14 bytes, so
// a segment of at most 114 bytes keeps that branch offset at
// -128 or above, exactly as in the strided loop test. Returns
// undefined when the range is not provable: the caller keeps
// the head test plus JMP start form, correct at any size.
// Moving the test to the tail saves the JMP start on every
// iteration; the entry test still runs once before the body.
export function zpCursorTailTestAsm(pointer: string, end: number,
    bodyLabel: string, doneLabel: string,
    segment: Assembly): Assembly | undefined {
    const segmentBound = zpAsmUpperBoundBytes(segment);
    if (segmentBound === undefined || segmentBound > 114) return undefined;
    return [
        `; zp: foreach cursor tail test, direct branch back (segment at most ${segmentBound} bytes)`,
        `LDA ${pointer}+1`,
        `CMP ${end + 1}`,
        `BCC ${bodyLabel}`,
        `BNE ${doneLabel}`,
        `LDA ${pointer}`,
        `CMP ${end}`,
        `BCC ${bodyLabel}`,
        `${doneLabel}:`,
    ];
}

// Whether a conditional branch at the end of a loop segment
// can branch straight back to the segment start label: the
// branch offset is -(segment bytes + tail bytes through the
// branch), so the upper bound must keep it at -128 or above.
// Undefined bound (unbounded line) never proves the range.
export function zpBranchBackProvable(segment: Assembly,
    tailBytes: number): boolean {
    const bound = zpAsmUpperBoundBytes(segment);
    return bound !== undefined && bound + tailBytes <= 128;
}

// Direct branch to the far label at the end of a condition
// test, replacing the branch-over-JMP tail every condition
// form now emits (subtraction compare, equality, impure
// boolean, and the final segment of and/or): when the asm
// between the test and the far label provably fits the 6502
// branch range, inverting the branch and dropping the JMP
// saves 1 cycle on the fallthrough outcome (branch not taken
// instead of taken over the JMP) and 2 on the far outcome
// (branch taken instead of branch not taken plus JMP). The
// rewrite matches only that exact generated tail; anything
// else, or an unprovable bound, keeps the original form.
export const ZP_INVERTED_BRANCH: Record<string, string> = {
    BCC: "BCS", BCS: "BCC", BEQ: "BNE", BNE: "BEQ",
    BPL: "BMI", BMI: "BPL", BVC: "BVS", BVS: "BVC",
};
export function zpDirectFarBranchAsm(conditionAsm: Assembly,
    followingAsm: Assembly): Assembly {
    const bound = zpAsmUpperBoundBytes(followingAsm);
    if (bound === undefined || bound > 127) return conditionAsm;
    const tail = conditionAsm.slice(-3).map((line) => line.trim());
    const branch = tail[0]?.match(/^(BCC|BCS|BEQ|BNE|BPL|BMI|BVC|BVS)\s+(\S+)$/);
    const jump = tail[1]?.match(/^JMP\s+(\S+)$/);
    if (branch === null || branch === undefined
        || jump === null || jump === undefined
        || tail[2] !== `${branch[2]}:`) return conditionAsm;
    // The skip label must be referenced only by the tail
    // branch: the equality form with the false outcome
    // falling through branches to it from the high-byte test
    // too, and removing its definition would leave that
    // branch unresolved.
    const skipRefs = conditionAsm.filter((line) =>
        line.includes(branch[2])).length;
    if (skipRefs !== 2) return conditionAsm;
    return [
        ...conditionAsm.slice(0, -3),
        `; zp: direct branch to far label (following segment at most ${bound} bytes)`,
        `${ZP_INVERTED_BRANCH[branch[1]]} ${jump[1]}`,
    ];
}

// Whether an asm fragment can clobber X: an X mnemonic, an
// ,X addressing mode, or a call (runtime routines are not
// X-preserving by contract here). Comments are stripped;
// a false positive only loses an optimisation, so quoted
// text is not treated specially.
export function zpAsmUsesX(asm: Assembly): boolean {
    for (const rawLine of asm) {
        const line = rawLine.split(";")[0].trim();
        if (line === "" || /^\S+:$/.test(line)) continue;
        if (/\b(LDX|STX|INX|DEX|TAX|TXA|CPX|TSX|TXS|JSR)\b/.test(line)
            || /,\s*X\b/.test(line)) return true;
    }
    return false;
}

// Whether an asm fragment can change Y away from zero, or
// read a Y value it did not set itself: a Y mnemonic other
// than LDY #0 (which restores the invariant), a ,Y
// addressing mode other than the strided pointers
// themselves (those only read Y, as the zero offset), or a
// call. When this is false for a strided body, Y loaded
// with zero at loop entry stays zero for every iteration,
// so the strided accesses can omit their LDY #0. The
// peephole cannot introduce a Y write the scan missed: its
// only Y-writing rewrite is STA zp / LDY zp into TAY, and
// the LDY zp line already fails this scan. Comments are
// stripped; a false positive only loses the optimisation.
export function zpAsmWritesY(asm: Assembly, pointers: string[]): boolean {
    for (const rawLine of asm) {
        const line = rawLine.split(";")[0].trim();
        if (line === "" || /^\S+:$/.test(line)) continue;
        if (line === "LDY #0") continue;
        if (/\b(LDY|STY|INY|DEY|TAY|CPY|JSR)\b/.test(line)) return true;
        if (/,\s*Y\b/.test(line)
            && !pointers.some((pointer) =>
                line.includes(`(${pointer}),Y`))) return true;
    }
    return false;
}

// Poke-induction fill: while addr < end [poke addr value
// inc addr] (and <=, and addr: addr + step for a constant
// step). The plain form recomputes the 16-bit compare and
// increment every byte and, written naturally, is both
// larger and slower than a hand-unrolled library loop --
// the symptom this removes. Step 1 becomes the page form
// (STA (ptr),Y / INY / BNE, high byte advanced per page,
// final partial page compared against the chunk), the
// same shape as the sequential array fill. A constant
// step > 1 keeps a stepping zp pointer and an end-pointer
// compare per element. The value is a literal (resident
// in A across the page loop), a scalar (loaded once,
// resident like the literal), or a pure scalar expression
// with no
// peek/at/call and no reference to addr (whose slot lags
// until exit), recompiled per element and required to
// preserve Y. End is a number variable or a literal. The
// addr slot is exact at exit (end, end+1 wrapping, or the
// stepped pointer) and untouched when the loop never
// enters. Inherited assumption, shared with the LICM/ZPC
// caches: the filled range does not cover the addr/end/
// value slots or the ZPC pointer slot; a fill over zero page
// itself keeps the plain semantics only by that contract.
export function compilePokeInductionWhileZpRegister(ast: Token): Assembly | undefined {
    if (S.zpSeqCopyOffset !== undefined || S.zpSeqPageY || S.zpSeqAbsoluteY
        || S.zpXIndex !== undefined || S.zpForeachValue !== undefined
        || S.zpStridedAccesses !== undefined || S.zpScanAccesses !== undefined) {
        return undefined;
    }
    if (ast.type !== "while" || ast.childs.length !== 2) return undefined;
    const condition = ast.childs[0];
    if ((condition.type !== "lt" && condition.type !== "lteq")
        || condition.childs.length !== 2) return undefined;
    const inclusive = condition.type === "lteq";
    const addrToken = zpUnwrapExpr(condition.childs[0]);
    if (addrToken.type !== "word" || addrToken.childs.length !== 0
        || addrToken.out !== "number") return undefined;
    const addr = zpScalarVariable(addrToken);
    if (addr === undefined || addr.size !== 2) return undefined;
    const endLiteral = zpConstantLiteral(condition.childs[1]);
    const endToken = zpUnwrapExpr(condition.childs[1]);
    const endVar = endLiteral === undefined && endToken.type === "word"
        && endToken.childs.length === 0 && endToken.out === "number"
        ? zpScalarVariable(endToken) : undefined;
    if (endLiteral === undefined && (endVar === undefined || endVar.size !== 2)) {
        return undefined;
    }
    if (endVar !== undefined && endVar.address === addr.address) return undefined;
    const endLo = endLiteral !== undefined ? `#${endLiteral & 255}` : `${endVar!.address}`;
    const endHi = endLiteral !== undefined
        ? `#${(endLiteral >> 8) & 255}` : `${endVar!.address + 1}`;
    const body = ast.childs[1];
    if (body.type !== "block" || body.childs.length !== 2) return undefined;
    const poke = body.childs[0];
    if (poke.type !== "poke" || poke.childs.length !== 2) return undefined;
    const pokeAddr = zpUnwrapExpr(poke.childs[0]);
    if (pokeAddr.type !== "word" || pokeAddr.txt !== addrToken.txt
        || zpScalarVariable(pokeAddr)?.address !== addr.address) return undefined;
    const advance = body.childs[1];
    let step: number | undefined;
    if (advance.type === "inc" && advance.childs.length === 1
        && zpUnwrapExpr(advance.childs[0]).txt === addrToken.txt) {
        step = 1;
    } else if (advance.type === "set_word" && advance.txt === addrToken.txt
        && advance.childs.length === 1) {
        const expr = zpUnwrapExpr(advance.childs[0]);
        if (expr.type === "plus" && expr.childs.length === 2) {
            for (const side of [0, 1]) {
                const base = zpUnwrapExpr(expr.childs[side]);
                const amount = zpConstantLiteral(expr.childs[1 - side]);
                if (base.type === "word" && base.txt === addrToken.txt
                    && amount !== undefined && amount >= 1 && amount <= 255) {
                    step = amount;
                }
            }
        }
    }
    if (step === undefined) return undefined;
    // Value form.
    let value = zpUnwrapExpr(poke.childs[1]);
    while ((value.type === "cast_byte" || value.type === "cast_number")
        && value.childs.length === 1) {
        value = zpUnwrapExpr(value.childs[0]);
    }
    const valueLiteral = zpConstantLiteral(value);
    let valueAsm: Assembly | undefined;
    let resident = false;
    if (valueLiteral !== undefined) {
        valueAsm = [`LDA #${valueLiteral & 255}`];
        resident = step === 1;
    } else {
        let forbidden = false;
        const scan = (token: Token) => {
            if (token.type === "peek" || token.type === "at"
                || token.type === "asm" || token.type === "word_block"
                || token.type === "ref_block" || token.type === "foreach"
                || token.type === "while") forbidden = true;
            if (token.type === "word" && token.txt === addrToken.txt
                && token.childs.length === 0) forbidden = true;
            if (token.type === "word" && zpIsFunctionCall(token)) forbidden = true;
            for (const child of token.childs) scan(child);
        };
        scan(value);
        if (forbidden) return undefined;
        valueAsm = compileByteExprToAccumulator(poke.childs[1]);
        if (valueAsm === undefined || zpAsmWritesY(valueAsm, [])) return undefined;
        // A plain scalar value is invariant in the body:
        // load it once and keep it resident in A, like a
        // literal (alias contract in the header comment).
        resident = step === 1 && zpScalarVariable(value) !== undefined;
    }
    if (S.zpBaseCacheSlotsUsed >= ZP_BASE_CACHE_SLOTS) return undefined;
    const pointer = `ZPC${S.zpBaseCacheSlotsUsed}`;
    const id = S.zpLabelIndex++;
    const done = `zp_pokefill_done_${id}`;
    const entered = `zp_pokefill_entered_${id}`;
    // Entry test, high byte first: lt enters when addr < end,
    // lteq when addr <= end.
    const entry: Assembly = [
        `; zp poke-induction fill: while ${addrToken.txt} ${inclusive ? "<=" : "<"} ${endLiteral ?? endToken.txt} step ${step}, pointer ${pointer}`,
        `LDA ${addr.address + 1}`,
        `CMP ${endHi}`,
        `BCC ${entered}`,
        `BNE ${done}`,
        `LDA ${addr.address}`,
        `CMP ${endLo}`,
        inclusive ? `BCC ${entered}` : `BCS ${done}`,
        ...(inclusive ? [`BEQ ${entered}`, `JMP ${done}`] : []),
        `${entered}:`,
        `LDA ${addr.address}`,
        `STA ${pointer}`,
        `LDA ${addr.address + 1}`,
        `STA ${pointer}+1`,
    ];
    if (step > 1) {
        const loop = `zp_pokefill_loop_${id}`;
        const exit = `zp_pokefill_exit_${id}`;
        return [
            ...entry,
            `${loop}:`,
            ...valueAsm,
            "LDY #0",
            `STA (${pointer}),Y`,
            ...zpAdvancePointerAsm(pointer, step),
            `LDA ${pointer}+1`,
            `CMP ${endHi}`,
            `BCC ${loop}`,
            `BNE ${exit}`,
            `LDA ${pointer}`,
            `CMP ${endLo}`,
            inclusive ? `BCC ${loop}` : `BCC ${loop}`,
            ...(inclusive ? [`BEQ ${loop}`] : []),
            `${exit}:`,
            `LDA ${pointer}`,
            `STA ${addr.address}`,
            `LDA ${pointer}+1`,
            `STA ${addr.address + 1}`,
            `${done}:`,
        ];
    }
    const full = `zp_pokefill_full_${id}`;
    const partial = `zp_pokefill_partial_${id}`;
    const writeBack = `zp_pokefill_writeback_${id}`;
    const store: Assembly = resident
        ? [`STA (${pointer}),Y`]
        : [...valueAsm, `STA (${pointer}),Y`];
    return [
        ...entry,
        // TOS = remaining-1: end-addr-1 (lt) or end-addr
        // (lteq), exact for every entered range including
        // end=$FFFF, where remaining itself would wrap.
        "SEC",
        `LDA ${endLo}`,
        `SBC ${addr.address}`,
        "STA TOS",
        `LDA ${endHi}`,
        `SBC ${addr.address + 1}`,
        "STA TOS+1",
        ...(inclusive ? [] : [
            "LDA TOS",
            `BNE zp_pokefill_dec_${id}`,
            "DEC TOS+1",
            `zp_pokefill_dec_${id}:`,
            "DEC TOS",
        ]),
        // NOS = final chunk 1..256 (0 means a full page).
        "LDA TOS",
        "CLC",
        "ADC #1",
        "STA NOS",
        // The page/chunk tests load TOS+1/NOS into A; a
        // resident literal value is reloaded after each
        // test (BIT would test A AND memory, false for a
        // zero value).
        "LDA TOS+1",
        `BEQ ${partial}`,
        ...(resident ? valueAsm : []),
        `${full}:`,
        "LDY #0",
        `zp_pokefill_page_${id}:`,
        ...store,
        "INY",
        `BNE zp_pokefill_page_${id}`,
        `INC ${pointer}+1`,
        "DEC TOS+1",
        `BNE ${full}`,
        `${partial}:`,
        "LDA NOS",
        `BEQ zp_pokefill_lastpage_${id}`,
        ...(resident ? valueAsm : []),
        "LDY #0",
        `zp_pokefill_tail_${id}:`,
        ...store,
        "INY",
        "CPY NOS",
        `BCC zp_pokefill_tail_${id}`,
        `JMP ${writeBack}`,
        `zp_pokefill_lastpage_${id}:`,
        ...(resident ? valueAsm : []),
        "LDY #0",
        `zp_pokefill_last_${id}:`,
        ...store,
        "INY",
        `BNE zp_pokefill_last_${id}`,
        `${writeBack}:`,
        ...(inclusive ? [
            "CLC",
            `LDA ${endLo}`,
            "ADC #1",
            `STA ${addr.address}`,
            `LDA ${endHi}`,
            "ADC #0",
            `STA ${addr.address + 1}`,
        ] : [
            `LDA ${endLo}`,
            `STA ${addr.address}`,
            `LDA ${endHi}`,
            `STA ${addr.address + 1}`,
        ]),
        `${done}:`,
    ];
}

// Scan cursor plan: while i < bound, body ends with inc i,
// accesses a byte/number array at i. The body may nest loops
// (their own LICM/strided plans allocate ZPC slots after the
// cursor) but no call, print, inline asm or foreach, whose
// code may claim ZPC slots itself. The index is assigned
// nowhere else, the array variable never assigned or
// mentioned outside its accesses, and no other variable
// shares the index or array slot.
export function zpScanPlan(ast: Token): {
    indexAddress: number, arrayAddress: number, arrayName: string,
    elementSize: number, accesses: Set<Token>, advance: Token,
    baseLiteral?: number,
} | undefined {
    if (S.zpSeqCopyOffset !== undefined || S.zpSeqPageY || S.zpSeqAbsoluteY
        || S.zpXIndex !== undefined || S.zpForeachValue !== undefined
        || S.zpStridedAccesses !== undefined) return undefined;
    if (ast.type !== "while" || ast.childs.length !== 2) return undefined;
    const condition = ast.childs[0];
    if (condition.type !== "lt" || condition.childs.length !== 2) return undefined;
    const indexToken = zpUnwrapExpr(condition.childs[0]);
    if (indexToken.type !== "word" || indexToken.childs.length !== 0
        || indexToken.out !== "number") return undefined;
    const indexDirect = zpDirectScalar(indexToken);
    const indexDef = zpValueDef(indexToken);
    if (indexDirect === undefined || indexDirect.size !== 2
        || indexDef === undefined) return undefined;
    const bound = zpConstantLiteral(condition.childs[1])
        ?? zpKnownLengthOf(condition.childs[1]);
    if (bound === undefined || bound < 1) return undefined;
    const body = ast.childs[1];
    if (body.type !== "block" || body.childs.length < 2) return undefined;
    // A plain counted body belongs to the sequential/X-index
    // forms, which absorb the inc; the cursor is for bodies
    // with a nested loop those forms cannot take. An if alone
    // still unrolls, so it does not qualify.
    let hasControl = false;
    const findControl = (token: Token) => {
        if (token.type === "while") hasControl = true;
        for (const child of token.childs) findControl(child);
    };
    findControl(body);
    if (!hasControl) return undefined;
    const advance = body.childs[body.childs.length - 1];
    if (advance.type !== "inc" || advance.childs.length !== 1
        || zpValueDef(zpUnwrapExpr(advance.childs[0]))?.token !== indexDef.token) {
        return undefined;
    }
    // Collect accesses at the index, per array slot.
    const byAddress = new Map<number, {
        name: string, elementSize: number, accesses: Set<Token>, defToken: Token,
        baseLiteral?: number,
    }>();
    const accessHeads = new Set<Token>();
    const collect = (token: Token) => {
        if ((token.type === "at" || token.type === "change")
            && token.childs.length >= 2) {
            accessHeads.add(token.childs[0]);
            const index = zpUnwrapExpr(token.childs[1]);
            if (index.type === "word" && index.childs.length === 0
                && zpValueDef(index)?.token === indexDef.token) {
                const array = zpArrayVariable(token.childs[0]);
                if (array !== undefined && array.elementSize !== 4) {
                    let entry = byAddress.get(array.address);
                    if (entry === undefined) {
                        entry = {
                            name: token.childs[0].txt,
                            elementSize: array.elementSize,
                            accesses: new Set(), defToken: array.defToken,
                        };
                        byAddress.set(array.address, entry);
                    }
                    entry.accesses.add(token);
                }
            }
        }
        // peek [literal + index]: a sequential read through
        // a fixed base (ROM/table scan), same cursor shape
        // with element size one and no array descriptor.
        if (token.type === "peek" && token.childs.length === 1) {
            const address = zpUnwrapExpr(token.childs[0]);
            if (address.type === "plus" && address.childs.length === 2) {
                for (const side of [0, 1]) {
                    const base = zpConstantLiteral(address.childs[side]);
                    const index = zpUnwrapExpr(address.childs[1 - side]);
                    if (base !== undefined && index.type === "word"
                        && index.childs.length === 0
                        && zpValueDef(index)?.token === indexDef.token) {
                        const key = -1 - base;
                        let entry = byAddress.get(key);
                        if (entry === undefined) {
                            entry = {
                                name: `peek ${base}`,
                                elementSize: 1,
                                accesses: new Set(),
                                defToken: indexDef.token,
                                baseLiteral: base,
                            };
                            byAddress.set(key, entry);
                        }
                        entry.accesses.add(token);
                    }
                }
            }
        }
        for (const child of token.childs) collect(child);
    };
    collect(body);
    if (byAddress.size === 0) return undefined;
    const [arrayAddress, chosen] = [...byAddress.entries()]
        .sort((a, b) => b[1].accesses.size - a[1].accesses.size)[0];
    let forbidden = false;
    const scan = (token: Token) => {
        if (forbidden) return;
        if (token.type === "foreach" || token.type === "asm"
            || token.type === "ref_block" || token.type === "lit_word"
            || token.type === "word_block" || token.type === "struct"
            || token.type === "__prin") {
            forbidden = true;
            return;
        }
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)) forbidden = true;
            // Array mentioned outside an access head.
            if (chosen.baseLiteral === undefined
                && zpValueDef(token)?.token === chosen.defToken
                && !accessHeads.has(token)) {
                forbidden = true;
            }
        }
        if (token.type === "set_word") {
            const def = zpValueDef(token)?.token;
            if (def === indexDef.token
                || (chosen.baseLiteral === undefined && def === chosen.defToken)) forbidden = true;
        }
        if ((token.type === "inc" || token.type === "dec") && token !== advance
            && zpValueDef(zpUnwrapExpr(token.childs[0]))?.token === indexDef.token) {
            forbidden = true;
        }
        // Slot sharing with index or array descriptor.
        if (token.type === "word" || token.type === "set_word") {
            const def = zpValueDef(token)?.token;
            if (def !== indexDef.token
                && (chosen.baseLiteral !== undefined || def !== chosen.defToken)) {
                const scalar = zpWideScalarVariable(token);
                const pair = zpPairVariable(token);
                const range = scalar !== undefined
                    ? { address: scalar.address, size: scalar.size }
                    : pair !== undefined
                        ? { address: pair.address, size: 4 } : undefined;
                if (range !== undefined
                    && ((range.address < indexDirect.address + 2
                            && indexDirect.address < range.address + range.size)
                        || (range.address < arrayAddress + 4
                            && arrayAddress < range.address + range.size))) {
                    forbidden = true;
                }
            }
        }
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined
                && ((address >= indexDirect.address && address < indexDirect.address + 2)
                    || (address >= arrayAddress && address < arrayAddress + 4)
                    || (address >= 0xa3 && address <= 0xaa))) {
                forbidden = true;
            }
        }
        for (const child of token.childs) scan(child);
    };
    scan(body);
    if (forbidden) return undefined;
    return {
        indexAddress: indexDirect.address, arrayAddress,
        arrayName: chosen.name, elementSize: chosen.elementSize,
        accesses: chosen.accesses, advance,
        baseLiteral: chosen.baseLiteral,
    };
}

export function compileStridedWhileZpRegister(vocabulary: Vocabulary, ast: Token,
    target: Target): Assembly | undefined {
    const plan = zpStridedPlan(ast);
    if (plan === undefined) return undefined;
    const firstSlot = S.zpBaseCacheSlotsUsed;
    const pointers = plan.arrays.map((_, i) => `ZPC${firstSlot + i}`);
    const endPointer = `ZPC${firstSlot + plan.arrays.length}`;
    const anyNumber = plan.arrays.some((array) => array.elementSize === 2);
    // A variable step's doubled value gets its own ZPC slot
    // when one is free, computed once at entry instead of
    // materialised in R0 at every advance.
    const stepSlot = anyNumber && plan.stepAddress !== undefined
        && firstSlot + plan.arrays.length + 2 <= ZP_BASE_CACHE_SLOTS
        ? `ZPC${firstSlot + plan.arrays.length + 1}` : undefined;
    const slotsAllocated = plan.arrays.length + 1
        + (stepSlot !== undefined ? 1 : 0);
    S.zpBaseCacheSlotsUsed += slotsAllocated;
    S.zpStridedAccesses = new Map();
    plan.arrays.forEach((array, i) => {
        for (const access of array.accesses) {
            S.zpStridedAccesses!.set(access, {
                pointer: pointers[i], elementSize: array.elementSize,
            });
        }
    });
    // A number step whose scaled advance fits in a byte at
    // entry can advance each pointer with the byte form
    // (low-byte add plus carry branch, 14 cycles in the
    // common case against 20 for the full 16-bit add):
    // step high byte zero, and step < 128 when a number
    // array doubles it. That is a runtime property of the
    // step value, not of its type, so the body is compiled
    // twice when the step is a number variable: once with
    // the byte advance, once with the full advance, and an
    // entry test picks the copy. Entry, pointer
    // initialisation and exit reconstruction are shared;
    // only the body and its tail test are duplicated. A
    // byte step or a literal step already has a single
    // advance form and keeps the single body.
    const numberStep = plan.stepAddress !== undefined && plan.stepSize === 2;
    const advancePointers = plan.arrays.map((array, i) => ({
        name: pointers[i], elementSize: array.elementSize,
    }));
    S.zpStridedAdvance = {
        token: plan.advance, pointers: advancePointers,
        stepLiteral: plan.stepLiteral,
        stepAddress: plan.stepAddress,
        stepSize: numberStep ? 1 : plan.stepSize,
        stepVarSize: plan.stepAddress !== undefined
            ? plan.stepSize : undefined,
        stepSlot,
    };
    let bodyAsm = compileNode(vocabulary, ast.childs[1], target);
    // Keeping the first pointer's high byte in X saves the
    // tail test's reload (the byte advance leaves the low
    // byte in A, where the full advance left the high byte
    // for the peephole to forward). It needs the byte
    // advance form, so the high byte only ever increments,
    // and a body that never touches X; the body is then
    // recompiled with the INX on the advance carry.
    // The first pointer's advance must be the byte form in
    // the body copy being compiled: a literal scaled past a
    // byte, or a byte step advancing a number pointer by
    // the doubled-step slot's full add, leaves the high
    // byte in A instead of only incrementing it.
    const byteAdvance = plan.stepLiteral !== undefined
        ? plan.stepLiteral * plan.arrays[0].elementSize <= 255
        : !(plan.stepSize === 1 && plan.arrays[0].elementSize === 2
            && stepSlot !== undefined);
    const xHi = byteAdvance && !zpAsmUsesX(bodyAsm);
    if (xHi) {
        S.zpStridedAdvance = { ...S.zpStridedAdvance, xHi: true };
        bodyAsm = compileNode(vocabulary, ast.childs[1], target);
    }
    // Hoisting the accesses' LDY #0 to the loop entry: when
    // the emitted body provably preserves Y (see
    // zpAsmWritesY), Y loaded with zero once at entry is
    // still zero at every strided access, in both body
    // copies, so they omit the reload. The body is then
    // recompiled with the reloads suppressed. Y is scratch
    // in the register path outside the counted/sequential
    // forms, which zpStridedPlan already excludes, so
    // nothing around the loop holds a live Y across it,
    // the same discipline as the X high byte above. A
    // number array disables the hoist: its accesses leave
    // Y=1 after the high byte, so they reload Y=0 each
    // time instead.
    let yZero = !anyNumber && !zpAsmWritesY(bodyAsm, pointers);
    if (yZero) {
        S.zpStridedYZero = true;
        bodyAsm = compileNode(vocabulary, ast.childs[1], target);
    }
    let fullBodyAsm: Assembly | undefined;
    if (numberStep) {
        S.zpStridedAdvance = {
            token: plan.advance, pointers: advancePointers,
            stepLiteral: plan.stepLiteral,
            stepAddress: plan.stepAddress, stepSize: 2,
            stepVarSize: 2, stepSlot,
        };
        fullBodyAsm = compileNode(vocabulary, ast.childs[1], target);
        if (yZero && zpAsmWritesY(fullBodyAsm, pointers)) {
            // The full-advance copy differs only in the
            // advance, which never touches Y, so this is
            // not expected; fall back to reloads in both
            // copies rather than trust that reasoning.
            yZero = false;
            S.zpStridedYZero = false;
            S.zpStridedAdvance = {
                token: plan.advance, pointers: advancePointers,
                stepLiteral: plan.stepLiteral,
                stepAddress: plan.stepAddress, stepSize: 1,
                stepVarSize: 2, stepSlot,
                ...(xHi ? { xHi: true } : {}),
            };
            bodyAsm = compileNode(vocabulary, ast.childs[1], target);
            S.zpStridedAdvance = {
                token: plan.advance, pointers: advancePointers,
                stepLiteral: plan.stepLiteral,
                stepAddress: plan.stepAddress, stepSize: 2,
                stepVarSize: 2, stepSlot,
            };
            fullBodyAsm = compileNode(vocabulary, ast.childs[1], target);
        }
    }
    S.zpStridedAccesses = undefined;
    S.zpStridedAdvance = undefined;
    S.zpStridedYZero = false;
    const plainAsm = compileIfWhileZpRegisterInner(vocabulary, ast, target);
    S.zpBaseCacheSlotsUsed -= slotsAllocated;
    if (plainAsm === undefined) return undefined;
    const id = S.zpLabelIndex++;
    const plain = `zp_strided_plain_${id}`;
    const enter = `zp_strided_enter_${id}`;
    const zero = `zp_strided_zero_${id}`;
    const loopBody = `zp_strided_body_${id}`;
    const fullBody = `zp_strided_full_${id}`;
    const cont = `zp_strided_cont_${id}`;
    const fullCont = `zp_strided_fullcont_${id}`;
    const finish = `zp_strided_finish_${id}`;
    const done = `zp_strided_done_${id}`;
    const boundLo = plan.boundLiteral !== undefined
        ? `#${plan.boundLiteral & 255}` : `${plan.boundAddress}`;
    const boundHi = plan.boundLiteral !== undefined
        ? `#${(plan.boundLiteral >> 8) & 255}` : `${plan.boundAddress! + 1}`;
    const stepLo = plan.stepLiteral !== undefined
        ? `#${plan.stepLiteral & 255}` : `${plan.stepAddress}`;
    const stepHi = plan.stepLiteral !== undefined
        ? `#${(plan.stepLiteral >> 8) & 255}`
        : plan.stepSize === 2 ? `${plan.stepAddress! + 1}` : "#0";
    const boundName = plan.boundLiteral !== undefined
        ? `${plan.boundLiteral}` : plan.boundName;
    const stepName = plan.stepLiteral !== undefined
        ? `${plan.stepLiteral}` : plan.stepName;
    const first = plan.arrays[0];
    // Direct backward branch to the body instead of the
    // BCC/JMP trampoline, when the body provably fits the
    // 6502 branch range. The tail test below is 14 bytes
    // from the first body byte to the end of the second
    // BCC, so a body of at most 114 bytes keeps that
    // branch offset at -128 or above; the first BCC is
    // 8 bytes closer. The bound is an upper bound on the
    // emitted body (see zpAsmUpperBoundBytes), so bodies
    // near the limit, or with any unbounded line, keep the
    // trampoline and stay correct at any size.
    const byteFinish = `zp_strided_bytefinish_${id}`;
    const tailTest = (bodyLabel: string, contLabel: string,
        asm: Assembly, useXHi = false, exitLabel = finish): Assembly => {
        const bodyBound = zpAsmUpperBoundBytes(asm);
        const directBranch = bodyBound !== undefined && bodyBound <= 114;
        return [
            `; zp: strided loop test ${pointers[0]} < ${endPointer}${directBranch ? `, direct branch back (body at most ${bodyBound} bytes)` : `, trampoline back (body ${bodyBound === undefined ? "size unbounded" : `at most ${bodyBound} bytes`}, branch range not provable)`}`,
            ...(useXHi
                ? [`CPX ${endPointer}+1`]
                : [`LDA ${pointers[0]}+1`, `CMP ${endPointer}+1`]),
            ...(directBranch ? [
                `BCC ${bodyLabel}`,
                `BNE ${exitLabel}`,
                `LDA ${pointers[0]}`,
                `CMP ${endPointer}`,
                `BCC ${bodyLabel}`,
            ] : [
                `BCC ${contLabel}`,
                `BNE ${exitLabel}`,
                `LDA ${pointers[0]}`,
                `CMP ${endPointer}`,
                `BCS ${exitLabel}`,
                `${contLabel}:`,
                `JMP ${bodyLabel}`,
            ]),
        ];
    };
    // Scaling guards a carry check cannot see, then the end
    // pointer and its no-wrap guard. A number first array
    // scales bound and step by two; the doubled step of a
    // variable step is materialised in R0 for the guard
    // (dead at entry, like at the advance). Byte-only loops
    // emit exactly the pre-existing sequence.
    const firstNumber = first.elementSize === 2;
    const scalingGuardAsm: Assembly = [
        ...(anyNumber && numberStep ? [
            `; zp: strided step ${stepName} < 32768 guard, doubled step exact, plain loop otherwise`,
            `LDA ${plan.stepAddress! + 1}`,
            "CMP #128",
            `BCC zp_strided_stepguard_${id}`,
            `JMP ${plain}`,
            `zp_strided_stepguard_${id}:`,
        ] : []),
        ...(firstNumber && plan.boundAddress !== undefined ? [
            `; zp: strided bound ${boundName} < 32768 guard, doubled bound exact, plain loop otherwise`,
            `LDA ${plan.boundAddress + 1}`,
            "CMP #128",
            `BCC zp_strided_boundguard_${id}`,
            `JMP ${plain}`,
            `zp_strided_boundguard_${id}:`,
        ] : []),
    ];
    const stepSlotAsm: Assembly = stepSlot !== undefined ? [
        `; zp: strided doubled step ${stepSlot} = 2*${stepName} for number element pointers`,
        `LDA ${plan.stepAddress}`,
        "ASL",
        `STA ${stepSlot}`,
        plan.stepSize === 2 ? `LDA ${plan.stepAddress! + 1}` : "LDA #0",
        "ROL",
        `STA ${stepSlot}+1`,
    ] : [];
    const endAsm: Assembly = firstNumber ? [
        `; zp: strided end pointer ${endPointer} = ${first.name} base + 2*${boundName}, guard against 16-bit wrap of end and end+2*step`,
        `LDA ${boundLo}`,
        "ASL",
        `STA ${endPointer}`,
        `LDA ${boundHi}`,
        "ROL",
        `STA ${endPointer}+1`,
        "CLC",
        `LDA ${endPointer}`,
        `ADC ${first.address}`,
        `STA ${endPointer}`,
        `LDA ${endPointer}+1`,
        `ADC ${first.address + 1}`,
        `STA ${endPointer}+1`,
        `BCC zp_strided_guard_${id}`,
        `JMP ${plain}`,
        `zp_strided_guard_${id}:`,
        ...(plan.stepLiteral !== undefined ? [
            "CLC",
            `LDA ${endPointer}`,
            `ADC #${(2 * plan.stepLiteral) & 255}`,
            `LDA ${endPointer}+1`,
            `ADC #${((2 * plan.stepLiteral) >> 8) & 255}`,
        ] : stepSlot !== undefined ? [
            "CLC",
            `LDA ${endPointer}`,
            `ADC ${stepSlot}`,
            `LDA ${endPointer}+1`,
            `ADC ${stepSlot}+1`,
        ] : [
            `; zp: strided doubled step in R0 for the end guard`,
            `LDA ${plan.stepAddress}`,
            "ASL",
            "STA R0",
            plan.stepSize === 2 ? `LDA ${plan.stepAddress! + 1}` : "LDA #0",
            "ROL",
            "STA R0+1",
            "CLC",
            `LDA ${endPointer}`,
            "ADC R0",
            `LDA ${endPointer}+1`,
            "ADC R0+1",
        ]),
        `BCC zp_strided_entry_${id}`,
        `JMP ${plain}`,
        `zp_strided_entry_${id}:`,
    ] : [
        `; zp: strided end pointer ${endPointer} = ${first.name} base + ${boundName}, guard against 16-bit wrap of end and end+step`,
        "CLC",
        `LDA ${first.address}`,
        `ADC ${boundLo}`,
        `STA ${endPointer}`,
        `LDA ${first.address + 1}`,
        `ADC ${boundHi}`,
        `STA ${endPointer}+1`,
        `BCC zp_strided_guard_${id}`,
        `JMP ${plain}`,
        `zp_strided_guard_${id}:`,
        "CLC",
        `LDA ${endPointer}`,
        `ADC ${stepLo}`,
        `LDA ${endPointer}+1`,
        `ADC ${stepHi}`,
        `BCC zp_strided_entry_${id}`,
        `JMP ${plain}`,
        `zp_strided_entry_${id}:`,
    ];
    return [
        `; zp-registers: while ${plan.indexName} < ${boundName} strided by ${stepName}, element pointer${pointers.length > 1 ? "s" : ""} ${pointers.join(", ")} for ${plan.arrays.map((array) => array.name).join(", ")}, end pointer ${endPointer}, plain loop after as no-wrap fallback`,
        ...scalingGuardAsm,
        ...stepSlotAsm,
        ...endAsm,
        `; zp: strided entry test ${plan.indexName} < ${boundName}, zero iterations leave the index slot untouched`,
        `LDA ${plan.indexAddress + 1}`,
        `CMP ${boundHi}`,
        `BCC ${enter}`,
        `BNE ${zero}`,
        `LDA ${plan.indexAddress}`,
        `CMP ${boundLo}`,
        `BCC ${enter}`,
        `${zero}:`,
        `JMP ${done}`,
        `${enter}:`,
        ...plan.arrays.flatMap((array, i) => array.elementSize === 2 ? [
            `; zp: strided element pointer ${pointers[i]} = ${array.name} base + 2*${plan.indexName}`,
            `LDA ${plan.indexAddress}`,
            "ASL",
            `STA ${pointers[i]}`,
            `LDA ${plan.indexAddress + 1}`,
            "ROL",
            `STA ${pointers[i]}+1`,
            "CLC",
            `LDA ${pointers[i]}`,
            `ADC ${array.address}`,
            `STA ${pointers[i]}`,
            `LDA ${pointers[i]}+1`,
            `ADC ${array.address + 1}`,
            `STA ${pointers[i]}+1`,
        ] : [
            `; zp: strided element pointer ${pointers[i]} = ${array.name} base + ${plan.indexName}`,
            "CLC",
            `LDA ${array.address}`,
            `ADC ${plan.indexAddress}`,
            `STA ${pointers[i]}`,
            `LDA ${array.address + 1}`,
            `ADC ${plan.indexAddress + 1}`,
            `STA ${pointers[i]}+1`,
        ]),
        ...(xHi ? [
            `; zp: strided first pointer high byte in X for the tail test, INX on the advance carry`,
            `LDX ${pointers[0]}+1`,
        ] : []),
        ...(yZero ? [
            `; zp: strided Y zero hoisted to entry, body provably preserves Y, accesses omit LDY #0`,
            "LDY #0",
        ] : []),
        ...(fullBodyAsm !== undefined ? (anyNumber ? [
            // The doubled step fits in a byte only below
            // 128: high byte zero and bit 7 clear.
            `; zp: strided step ${stepName} < 128 test, byte-advance body below, full-advance body otherwise`,
            `LDA ${plan.stepAddress! + 1}`,
            `BNE zp_strided_fulljump_${id}`,
            `LDA ${plan.stepAddress}`,
            `BPL ${loopBody}`,
            `zp_strided_fulljump_${id}:`,
            `JMP ${fullBody}`,
        ] : [
            // Branch over a JMP, not straight to the full
            // body: the byte body between here and there
            // can be far past branch range.
            `; zp: strided step ${stepName} high byte test, zero takes the byte-advance body, nonzero the full-advance body`,
            `LDA ${plan.stepAddress! + 1}`,
            `BEQ ${loopBody}`,
            `JMP ${fullBody}`,
        ]) : []),
        `${loopBody}:`,
        ...bodyAsm,
        ...tailTest(loopBody, cont, bodyAsm, xHi,
            fullBodyAsm !== undefined ? byteFinish : finish),
        ...(fullBodyAsm !== undefined ? [
            // Local exit label: the byte tail's exit branches
            // cannot reach finish over the full body copy.
            `${byteFinish}:`,
            `JMP ${finish}`,
            `${fullBody}:`,
            ...fullBodyAsm,
            ...tailTest(fullBody, fullCont, fullBodyAsm),
        ] : []),
        `${finish}:`,
        `; zp: strided exit, reconstruct ${plan.indexName} = ${firstNumber ? `(${pointers[0]} - ${first.name} base) / 2` : `${pointers[0]} - ${first.name} base`}`,
        "SEC",
        `LDA ${pointers[0]}`,
        `SBC ${first.address}`,
        `STA ${plan.indexAddress}`,
        `LDA ${pointers[0]}+1`,
        `SBC ${first.address + 1}`,
        `STA ${plan.indexAddress + 1}`,
        ...(firstNumber ? [
            `LSR ${plan.indexAddress + 1}`,
            `ROR ${plan.indexAddress}`,
        ] : []),
        `JMP ${done}`,
        `${plain}:`,
        ...plainAsm,
        `${done}:`,
    ];
}

// either as a statement (both branches void) in the register
// path: the condition branches directly, like if, instead of
// falling back to the classic stack evaluation of the whole
// construct. Found by the C-Bench-64 CRC ports, where an either
// on the carry bit inside the inner loop cost several times the
// if/mix form. Value-producing either keeps the classic path.
// Branches containing definitions fall back too: their slots
// are allocated by the classic machinery.
export function compileEitherZpRegister(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "either" || ast.childs.length !== 3 || ast.out !== "void") return undefined;
    if (ast.childs[0].out !== "bool") return undefined;
    const needed = zpBoolBranchRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    let hasDefinition = false;
    const scan = (token: Token) => {
        if (token.type === "lit_word" || token.type === "ref_block" || token.type === "struct") {
            hasDefinition = true;
        }
        for (const child of token.childs) scan(child);
    };
    scan(ast.childs[1]);
    scan(ast.childs[2]);
    if (hasDefinition) return undefined;
    const id = S.zpLabelIndex++;
    const thenLabel = `zp_either_then_${id}`;
    const elseLabel = `zp_either_else_${id}`;
    const endLabel = `zp_either_end_${id}`;
    return [
        `; zp-registers: either statement, condition branches directly, no 16-bit stack`,
        ...compileZpBoolBranch(ast.childs[0], thenLabel, elseLabel),
        `${thenLabel}:`,
        ...compileNode(vocabulary, ast.childs[1], target),
        `JMP ${endLabel}`,
        `${elseLabel}:`,
        ...compileNode(vocabulary, ast.childs[2], target),
        `${endLabel}:`,
    ];
}

export function compileIfWhileZpRegisterInner(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "if" && ast.type !== "while") return undefined;
    if (ast.childs.length !== 2) return undefined;
    if (ast.childs[0].out !== "bool") return undefined;
    const needed = zpBoolBranchRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    const id = S.zpLabelIndex++;
    const start = `zp_loop_${id}`;
    const body = `zp_body_${id}`;
    const end = `zp_end_${id}`;
    const condition = ast.childs[0];
    const unroll = zpUnrollPlan(ast);
    if (unroll !== undefined) {
        const remStart = `zp_loop_rem_${id}`;
        const remBody = `zp_body_rem_${id}`;
        const guard = unroll.limit === undefined ? 0 : unroll.limit - (unroll.factor - 1);
        const xPlan = zpXIndexPlan(ast, unroll);
        if (xPlan !== undefined) {
            // Index in X: load once, CPX guard and remainder,
            // INX per iteration, write the slot back at the
            // end. A number index first proves its high byte
            // zero; otherwise the loop cannot run (limit <=
            // 255) and the slot must stay untouched.
            const limitAddress = unroll.limitToken !== undefined
                ? zpDirectScalar(unroll.limitToken)!.address : undefined;
            const guardSlot = limitAddress !== undefined
                ? `ZPC${S.zpBaseCacheSlotsUsed}` : undefined;
            S.zpXIndex = xPlan;
            if (guardSlot !== undefined) S.zpBaseCacheSlotsUsed++;
            const seqPtrs = zpSeqPtrPlan(ast.childs[1], xPlan.name, xPlan.address,
                unroll.limitToken?.txt, unroll.factor);
            S.zpSeqPtrs = seqPtrs;
            const seqArrays = zpSeqArrayPlan(ast.childs[1], xPlan.name, xPlan.address,
                unroll.limit, unroll.factor,
                ZP_BASE_CACHE_SLOTS - S.zpBaseCacheSlotsUsed, true);
            S.zpSeqArrays = seqArrays;
            S.zpSeqIndexInc = { name: xPlan.name, address: xPlan.address };
            const seqSlotsUsed = seqArrays.filter((seq) => !seq.restoreBase).length;
            S.zpBaseCacheSlotsUsed += seqSlotsUsed;
            // Group countdown when the index is dead in the
            // body: every mention is the inc or the index
            // expression of a sequential access, so X can
            // count groups down with DEX instead of INX per
            // copy plus the CPX guard. The remainder index
            // (limit - trip mod factor) is computed at entry
            // into the guard slot, or a free ZPC slot for a
            // literal bound.
            const allowedIndexTokens = new Set<Token>();
            for (const seq of seqArrays) {
                for (const access of seq.accesses.keys()) {
                    const collect = (token: Token) => {
                        allowedIndexTokens.add(token);
                        for (const child of token.childs) collect(child);
                    };
                    collect(access.childs[1]);
                }
            }
            let indexDead = true;
            const scanIndex = (token: Token) => {
                if (!indexDead) return;
                if (token.type === "inc" || token.type === "dec") return;
                if (token.type === "word" && token.txt === xPlan.name
                    && zpScalarVariable(token)?.address === xPlan.address
                    && !allowedIndexTokens.has(token)) indexDead = false;
                if ((token.type === "set_word" || token.type === "lit_word")
                    && token.txt === xPlan.name) indexDead = false;
                for (const child of token.childs) scanIndex(child);
            };
            scanIndex(ast.childs[1]);
            let countdownSlot = guardSlot;
            let countdownSlotAllocated = false;
            if (indexDead && countdownSlot === undefined
                && S.zpBaseCacheSlotsUsed < ZP_BASE_CACHE_SLOTS) {
                countdownSlot = `ZPC${S.zpBaseCacheSlotsUsed}`;
                S.zpBaseCacheSlotsUsed++;
                countdownSlotAllocated = true;
            }
            const countdown = indexDead && countdownSlot !== undefined;
            const limitRef = limitAddress !== undefined
                ? `${limitAddress}` : `#${unroll.limit}`;
            // Small literal trip bound: the group-countdown
            // setup and remainder loop cost more per entry
            // than the iterations save (an 8-trip inner loop
            // paid ~55 setup cycles plus remainder overhead
            // every entry). A plain X loop -- LDX, body with
            // its INX, CPX/BCC, store back -- is cheaper and
            // exact for any starting index. When the whole
            // body is the Byte carry-shift idiom plus the
            // inc, the hot Byte also stays resident in the
            // accumulator across iterations (ASL/BCC/EOR in
            // A, one load and one store for the loop), which
            // is the general accumulator-resident form for a
            // single-writer Byte slot with no call or alias
            // in the body; the mix capture must be dead, or
            // its per-iteration store would be observable.
            if (unroll.limit !== undefined && unroll.limit <= 16
                && seqPtrs.length === 0 && seqArrays.length === 0
                && guardSlot === undefined) {
                const bodyStatements = ast.childs[1].childs;
                const carry = bodyStatements.length === 4
                    ? zpCarryShiftPlan(bodyStatements, 0) : undefined;
                const accResident = carry !== undefined
                    && carry.size === 1
                    && bodyStatements[0].deadStore === true;
                const plain: Assembly = [
                    `; zp-registers: while ${unroll.varToken.txt} < ${unroll.limit} small counted loop, index in X${accResident ? ", hot Byte resident in accumulator" : ""}, no group setup`,
                    ...(unroll.varToken.out === "byte" ? [] : [
                        `LDA ${xPlan.address + 1}`,
                        `BEQ zp_xindex_ok_${id}`,
                        `JMP zp_end_rem_${id}`,
                        `zp_xindex_ok_${id}:`,
                    ]),
                    `LDX ${xPlan.address}`,
                    `CPX #${unroll.limit}`,
                    // Trampolines: the plain body can be far
                    // past branch range (nested loops).
                    `BCC zp_xindex_go_${id}`,
                    `JMP zp_xindex_store_${id}`,
                    `zp_xindex_go_${id}:`,
                    ...(accResident ? [`LDA ${carry!.address}`] : []),
                    `${start}:`,
                ];
                if (accResident) {
                    const done = `zp_carry_shift_${S.zpLabelIndex++}`;
                    plain.push(
                        `; zp-registers: shift-and-xor on carry in accumulator, slot ${carry!.address} written back after the loop`,
                        "ASL",
                        `BCC ${done}`,
                        `EOR #${carry!.poly & 255}`,
                        `${done}:`,
                        `; zp: inc loop index ${xPlan.name} in X`,
                        "INX",
                    );
                } else {
                    S.zpXCountdown = false;
                    S.zpSeqCopyOffset = undefined;
                    plain.push(...compileNode(vocabulary, ast.childs[1], target));
                }
                plain.push(
                    `CPX #${unroll.limit}`,
                    `BCS zp_xindex_done_${id}`,
                    `JMP ${start}`,
                    `zp_xindex_done_${id}:`,
                    ...(accResident ? [`STA ${carry!.address}`] : []),
                    `zp_xindex_store_${id}:`,
                    `STX ${xPlan.address}`,
                    `zp_end_rem_${id}:`,
                );
                S.zpSeqPtrs = [];
                S.zpSeqArrays = [];
                S.zpSeqIndexInc = undefined;
                S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
                if (countdownSlotAllocated) S.zpBaseCacheSlotsUsed--;
                S.zpXIndex = undefined;
                return plain;
            }
            const seqEntry = zpSeqEntryAsm(seqArrays, xPlan.name,
                (full) => ["TXA", `BNE ${full}`],
                (seqArray, baseLo, baseHi) => seqArray.coeff !== 1
                    || seqArray.invariant !== undefined
                    ? zpSeqAffineEntryAsm(seqArray, baseLo, baseHi,
                        ["TXA", "STA R1", "LDA #0", "STA R1+1"])
                    : [
                    "TXA",
                    ...(seqArray.elementSize === 2 ? ["ASL"] : []),
                    "STA TOS",
                    "LDA #0",
                    ...(seqArray.elementSize === 2 ? ["ROL"] : []),
                    "STA TOS+1",
                    "CLC",
                    `LDA ${baseLo}`,
                    "ADC TOS",
                    `STA ${seqArray.pointer}`,
                    `LDA ${baseHi}`,
                    "ADC TOS+1",
                    `STA ${seqArray.pointer}+1`,
                ]);
            const ret: Assembly = [
                `; zp-registers: while ${unroll.varToken.txt} < ${unroll.limit ?? unroll.limitToken!.txt} unrolled by ${unroll.factor}, index in X, remainder loop after`,
                ...(unroll.varToken.out === "byte" ? [] : [
                    `LDA ${xPlan.address + 1}`,
                    `BEQ zp_xindex_ok_${id}`,
                    `JMP zp_end_rem_${id}`,
                    `zp_xindex_ok_${id}:`,
                ]),
                `LDX ${xPlan.address}`,
                ...(countdown ? [
                    // Start at or past the limit: no iteration
                    // runs, the slot keeps its value.
                    `CPX ${limitRef}`,
                    `BCC zp_countdown_entry_${id}`,
                    `JMP zp_xindex_store_${id}`,
                    `zp_countdown_entry_${id}:`,
                ] : []),
                ...(!countdown && limitAddress !== undefined && guardSlot !== undefined ? [
                    // Guard value n-(factor-1) in a reserved
                    // ZPC slot; a bound below the factor stores
                    // guard 0, so the group loop never runs and
                    // the remainder loop, whose sequential
                    // pointers the entry still positions, does
                    // all the work.
                    `LDA ${limitAddress}`,
                    `CMP #${unroll.factor}`,
                    `BCS zp_varbound_ok_${id}`,
                    "LDA #0",
                    `STA ${guardSlot}`,
                    `JMP zp_seq_entry_${id}`,
                    `zp_varbound_ok_${id}:`,
                    "SEC",
                    `LDA ${limitAddress}`,
                    `SBC #${unroll.factor - 1}`,
                    `STA ${guardSlot}`,
                ] : []),
                `zp_seq_entry_${id}:`,
                ...seqEntry,
                ...(countdown ? [
                    // Remainder index and group count from the
                    // trip count: rem = limit - (trip mod
                    // factor), groups = trip / factor into X.
                    `; zp: group countdown, remainder index into ${countdownSlot}, groups into X`,
                    `LDA ${limitRef}`,
                    "SEC",
                    `SBC ${xPlan.address}`,
                    `AND #${unroll.factor - 1}`,
                    "STA TOS",
                    `LDA ${limitRef}`,
                    "SEC",
                    "SBC TOS",
                    `STA ${countdownSlot}`,
                    `LDA ${limitRef}`,
                    "SEC",
                    `SBC ${xPlan.address}`,
                    ...Array.from({ length: Math.log2(unroll.factor) }, () => "LSR"),
                    "TAX",
                    `BNE zp_countdown_groups_${id}`,
                    `JMP zp_countdown_rem_${id}`,
                    `zp_countdown_groups_${id}:`,
                ] : []),
                `${start}:`,
                ...(countdown ? [] : [
                    guardSlot !== undefined ? `CPX ${guardSlot}` : `CPX #${guard}`,
                    `BCC ${body}`,
                    `JMP ${end}`,
                ]),
                `${body}:`,
            ];
            if (seqPtrs.length > 0) {
                ret.push(`; zp: sequential pointer${seqPtrs.length > 1 ? "s" : ""} ${seqPtrs.map((seq) => seq.name).join(", ")} strength-reduced over the unrolled group`);
            }
            if (seqArrays.length > 0) {
                ret.push(`; zp: sequential element pointer${seqArrays.length > 1 ? "s" : ""} ${seqArrays.map((seq) => seq.name).join(", ")} strength-reduced over the unrolled group`);
            }
            S.zpXCountdown = countdown;
            const groupSegment: Assembly = [];
            for (let i = 0; i < unroll.factor; i++) {
                S.zpSeqCopyOffset = i;
                groupSegment.push(...compileNode(vocabulary, ast.childs[1], target));
            }
            S.zpXCountdown = false;
            ret.push(...groupSegment);
            S.zpSeqCopyOffset = 0;
            S.zpSeqRemainder = true;
            const remAsm = compileNode(vocabulary, ast.childs[1], target);
            S.zpSeqCopyOffset = undefined;
            S.zpSeqRemainder = false;
            ret.push(
                ...(countdown ? [
                    "DEX",
                    ...(zpBranchBackProvable(groupSegment, 3)
                        ? ["; zp: countdown group tail, direct branch back",
                            `BNE ${start}`]
                        : [`BEQ zp_countdown_rem_${id}`, `JMP ${start}`]),
                    `zp_countdown_rem_${id}:`,
                    `LDX ${countdownSlot}`,
                    `JMP ${remStart}`,
                ] : [`JMP ${start}`]),
                `${end}:`,
                `${remStart}:`,
                limitAddress !== undefined ? `CPX ${limitAddress}` : `CPX #${unroll.limit}`,
                `BCC ${remBody}`,
                `JMP zp_xindex_store_${id}`,
                `${remBody}:`,
                ...remAsm,
                `JMP ${remStart}`,
                `zp_xindex_store_${id}:`,
                ...seqArrays.filter((seq) => seq.restoreBase).flatMap((seq) => [
                    `; zp: restore ${seq.name} plain base into ${seq.pointer} after the loop`,
                    `LDA ${seq.address}`,
                    `STA ${seq.pointer}`,
                    `LDA ${seq.address + 1}`,
                    `STA ${seq.pointer}+1`,
                ]),
                `STX ${xPlan.address}`,
                `zp_end_rem_${id}:`,
            );
            // Absolute,Y form for static sequential arrays:
            // Y holds the byte offset of the current element
            // from the fixed label for the whole loop, copy
            // offsets fold into the label, and accesses are
            // LDA/STA label+offset,Y with no LDY/INY per
            // access and no pointer advance. It needs a byte
            // index dead in the body, every sequential array
            // static with a byte-sized span, one element size,
            // and a body that cannot clobber Y (compare-swap
            // patterns, sequential at assignments, sequential
            // changes with a direct, literal or sequential
            // element value, the index inc). A variable bound
            // is checked at entry against the largest limit
            // whose byte
            // offsets fit and which stays inside the static
            // region; past it, and only then, the plain
            // counted form above runs instead, so the general
            // case keeps its exact semantics. An index at or
            // past the limit leaves the slot untouched.
            const absSize = seqArrays[0]?.elementSize;
            const absMaxConstant = Math.max(0,
                ...seqArrays.flatMap((seq) => [...seq.accesses.values()]));
            const absMaxLimit = absSize === undefined ? 0 : Math.min(
                Math.floor(255 / absSize),
                Math.floor(256 / absSize) - absMaxConstant,
                ...seqArrays.map((seq) => (seq.staticLength ?? 0) - absMaxConstant));
            let absOk = indexDead && seqPtrs.length === 0
                && seqArrays.length > 0
                && unroll.varToken.out === "byte"
                && seqArrays.every((seq) => seq.staticLabel !== undefined
                    && seq.coeff === 1 && seq.invariant === undefined
                    && seq.elementSize === absSize
                    && (seq.staticLength ?? 0) * absSize! <= 256)
                && absMaxLimit >= 1
                && (unroll.limit === undefined || unroll.limit <= absMaxLimit);
            if (absOk) {
                S.zpSeqCopyOffset = 0;
                const statements = ast.childs[1].childs;
                for (let i = 0; i < statements.length && absOk; i++) {
                    const statement = statements[i];
                    if (statement.type === "inc" || statement.type === "dec") continue;
                    if (zpCmpSwapPlan(statements, i) !== undefined) {
                        i += 2;
                        continue;
                    }
                    if (statement.type === "set_word" && statement.childs.length === 1) {
                        const at = zpUnwrapExpr(statement.childs[0]);
                        if (at.type !== "at" || zpSeqArrayAccess(at) === undefined
                            || zpScalarVariable(statement) === undefined) absOk = false;
                        continue;
                    }
                    if (statement.type === "change" && statement.childs.length === 3
                        && zpSeqArrayAccess(statement) !== undefined) {
                        const value = zpUnwrapExpr(statement.childs[2]);
                        // A sequential element read as the value
                        // (the copy shape) loads absolute,Y into
                        // A without touching Y, like a variable
                        // or a literal.
                        const valueAt = value.type === "at"
                            ? zpSeqArrayAccess(value) : undefined;
                        if (zpScalarVariable(value) === undefined
                            && zpConstantLiteral(value) === undefined
                            && valueAt === undefined) absOk = false;
                        continue;
                    }
                    absOk = false;
                }
                S.zpSeqCopyOffset = undefined;
            }
            if (absOk) {
                const size = absSize!;
                const plainLabel = `zp_abs_plain_${id}`;
                const doneLabel = `zp_abs_done_${id}`;
                const absStart = `zp_abs_start_${id}`;
                const absBody = `zp_abs_body_${id}`;
                const absRem = `zp_abs_rem_${id}`;
                const absRemBody = `zp_abs_rembody_${id}`;
                const absStore = `zp_abs_store_${id}`;
                const scale = size === 2 ? ["ASL"] : [];
                const absAsm: Assembly = [
                    `; zp-registers: while ${xPlan.name} < ${unroll.limit ?? unroll.limitToken!.txt} unrolled by ${unroll.factor}, static sequential absolute,Y with byte offset in Y, remainder loop after`,
                ];
                if (limitAddress !== undefined) {
                    absAsm.push(
                        `LDA ${limitAddress}`,
                        `CMP #${absMaxLimit + 1}`,
                        `BCC zp_abs_ok1_${id}`,
                        `JMP ${plainLabel}`,
                        `zp_abs_ok1_${id}:`,
                        `LDA ${xPlan.address}`,
                        `CMP ${limitAddress}`,
                        `BCC zp_abs_ok2_${id}`,
                        `JMP ${doneLabel}`,
                        `zp_abs_ok2_${id}:`,
                        `LDA ${limitAddress}`,
                        ...scale,
                        "STA TOS",
                        `LDA ${limitAddress}`,
                        `CMP #${unroll.factor}`,
                        `BCS zp_abs_guard_${id}`,
                        "LDA #0",
                        "STA NOS",
                        `JMP zp_abs_entry_${id}`,
                        `zp_abs_guard_${id}:`,
                        "SEC",
                        `LDA ${limitAddress}`,
                        `SBC #${unroll.factor - 1}`,
                        ...scale,
                        "STA NOS",
                        `zp_abs_entry_${id}:`,
                    );
                } else {
                    absAsm.push(
                        `LDA ${xPlan.address}`,
                        `CMP #${unroll.limit}`,
                        `BCC zp_abs_ok2_${id}`,
                        `JMP ${doneLabel}`,
                        `zp_abs_ok2_${id}:`,
                    );
                }
                absAsm.push(
                    ...(size === 2
                        ? [`LDA ${xPlan.address}`, "ASL", "TAY"]
                        : [`LDY ${xPlan.address}`]),
                    `${absStart}:`,
                    limitAddress !== undefined
                        ? "CPY NOS"
                        : `CPY #${unroll.limit! >= unroll.factor
                            ? (unroll.limit! - (unroll.factor - 1)) * size : 0}`,
                    `BCC ${absBody}`,
                    `JMP ${absRem}`,
                    `${absBody}:`,
                );
                S.zpSeqAbsoluteY = true;
                S.zpSeqRemainder = false;
                for (let i = 0; i < unroll.factor; i++) {
                    S.zpSeqCopyOffset = i;
                    absAsm.push(...compileNode(vocabulary, ast.childs[1], target));
                }
                S.zpSeqCopyOffset = 0;
                S.zpSeqRemainder = true;
                const absRemAsm = compileNode(vocabulary, ast.childs[1], target);
                S.zpSeqCopyOffset = undefined;
                S.zpSeqRemainder = false;
                S.zpSeqAbsoluteY = false;
                absAsm.push(
                    "TYA",
                    "CLC",
                    `ADC #${unroll.factor * size}`,
                    "TAY",
                    `JMP ${absStart}`,
                    `${absRem}:`,
                    limitAddress !== undefined
                        ? "CPY TOS" : `CPY #${unroll.limit! * size}`,
                    `BCC ${absRemBody}`,
                    `JMP ${absStore}`,
                    `${absRemBody}:`,
                    ...absRemAsm,
                    `JMP ${absRem}`,
                    `${absStore}:`,
                    "TYA",
                    ...(size === 2 ? ["LSR"] : []),
                    `STA ${xPlan.address}`,
                    `JMP ${doneLabel}`,
                    // The plain counted form is the fallback
                    // for a variable bound past the absolute,Y
                    // limit; a literal bound already proved it
                    // fits, so the plain form is dead code and
                    // is not emitted.
                    ...(limitAddress !== undefined
                        ? [`${plainLabel}:`, ...ret] : []),
                    `${doneLabel}:`,
                );
                S.zpSeqPtrs = [];
                S.zpSeqArrays = [];
                S.zpSeqIndexInc = undefined;
                S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
                if (countdownSlotAllocated) S.zpBaseCacheSlotsUsed--;
                if (guardSlot !== undefined) S.zpBaseCacheSlotsUsed--;
                S.zpXIndex = undefined;
                return absAsm;
            }
            S.zpSeqPtrs = [];
            S.zpSeqArrays = [];
            S.zpSeqIndexInc = undefined;
            S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
            if (countdownSlotAllocated) S.zpBaseCacheSlotsUsed--;
            if (guardSlot !== undefined) S.zpBaseCacheSlotsUsed--;
            S.zpXIndex = undefined;
            return ret;
        }
        if (unroll.limitToken !== undefined && unroll.limitToken.out === "number") {
            // Counted loop with a variable number bound: the
            // index stays in its zero-page slot, a ZPC slot
            // holds the guard value limit-(factor-1), and the
            // unrolled copies take the sequential element
            // pointer form. Remainder is the plain loop. The
            // body must compile statement by statement in the
            // register path (if included), with no call/print
            // to clobber the cache slots.
            const indexDirect = zpDirectScalar(unroll.varToken);
            const limitDirect = zpDirectScalar(unroll.limitToken);
            const bodyOk = indexDirect !== undefined && limitDirect !== undefined
                && indexDirect.size === 2
                && S.zpBaseCacheSlotsUsed < ZP_BASE_CACHE_SLOTS
                && zpCountedSlotBodyOk(ast.childs[1], unroll.varToken.txt,
                    indexDirect.address, unroll.limitToken.txt, limitDirect.address);
            if (bodyOk) {
                const guardSlot = `ZPC${S.zpBaseCacheSlotsUsed}`;
                S.zpBaseCacheSlotsUsed++;
                const seqPtrs = zpSeqPtrPlan(ast.childs[1], unroll.varToken.txt,
                    indexDirect!.address, unroll.limitToken.txt, unroll.factor);
                S.zpSeqPtrs = seqPtrs;
                const seqArrays = zpSeqArrayPlan(ast.childs[1], unroll.varToken.txt,
                    indexDirect!.address, undefined, unroll.factor,
                    ZP_BASE_CACHE_SLOTS - S.zpBaseCacheSlotsUsed, true);
                S.zpSeqArrays = seqArrays;
                S.zpSeqIndexInc = { name: unroll.varToken.txt, address: indexDirect!.address };
                if (seqArrays.length > 0 && zpSeqIndexDead(ast.childs[1], seqArrays,
                    unroll.varToken.txt, indexDirect!.address)) {
                    S.zpSeqIndexGroupAdd = {
                        name: unroll.varToken.txt,
                        address: indexDirect!.address, factor: unroll.factor,
                    };
                }
                const seqSlotsUsed = seqArrays.filter((seq) => !seq.restoreBase).length;
                S.zpBaseCacheSlotsUsed += seqSlotsUsed;
                const seqEntry = zpSeqEntryAsm(seqArrays, unroll.varToken.txt,
                    (full) => [
                        `LDA ${indexDirect!.address}`,
                        `ORA ${indexDirect!.address + 1}`,
                        `BNE ${full}`,
                    ],
                    (seqArray, baseLo, baseHi) => seqArray.coeff !== 1
                        || seqArray.invariant !== undefined
                        ? zpSeqAffineEntryAsm(seqArray, baseLo, baseHi, [
                            `LDA ${indexDirect!.address}`, "STA R1",
                            `LDA ${indexDirect!.address + 1}`, "STA R1+1",
                        ])
                        : [
                        `LDA ${indexDirect!.address}`,
                        ...(seqArray.elementSize === 2 ? ["ASL"] : []),
                        "STA TOS",
                        `LDA ${indexDirect!.address + 1}`,
                        ...(seqArray.elementSize === 2 ? ["ROL"] : []),
                        "STA TOS+1",
                        "CLC",
                        `LDA ${baseLo}`,
                        "ADC TOS",
                        `STA ${seqArray.pointer}`,
                        `LDA ${baseHi}`,
                        "ADC TOS+1",
                        `STA ${seqArray.pointer}+1`,
                    ]);
                if (seqPtrs.length === 0 && zpSeqPageBodyOk(ast.childs[1],
                    seqArrays, unroll.varToken.txt, indexDirect!.address)) {
                    const pageRet = zpSeqPageAsm(vocabulary, ast, target, id,
                        unroll.varToken.txt, indexDirect!.address,
                        undefined, limitDirect!.address, seqArrays, seqEntry);
                    S.zpSeqPtrs = [];
                    S.zpSeqArrays = [];
                    S.zpSeqIndexInc = undefined;
                    S.zpSeqIndexGroupAdd = undefined;
                    S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
                    S.zpBaseCacheSlotsUsed--;
                    return pageRet;
                }
                const ret: Assembly = [
                    `; zp-registers: while ${unroll.varToken.txt} < ${unroll.limitToken.txt} unrolled by ${unroll.factor}, index in slot, guard in ${guardSlot}, remainder loop after`,
                    `LDA ${limitDirect!.address + 1}`,
                    `BNE zp_numbound_ok_${id}`,
                    `LDA ${limitDirect!.address}`,
                    `CMP #${unroll.factor}`,
                    `BCS zp_numbound_ok_${id}`,
                    // Bound below the factor: guard 0 keeps
                    // the group loop out, the entry still
                    // positions the sequential pointers for
                    // the remainder loop.
                    "LDA #0",
                    `STA ${guardSlot}`,
                    `STA ${guardSlot}+1`,
                    `JMP zp_numbound_entry_${id}`,
                    `zp_numbound_ok_${id}:`,
                    "SEC",
                    `LDA ${limitDirect!.address}`,
                    `SBC #${unroll.factor - 1}`,
                    `STA ${guardSlot}`,
                    `LDA ${limitDirect!.address + 1}`,
                    "SBC #0",
                    `STA ${guardSlot}+1`,
                    `zp_numbound_entry_${id}:`,
                    ...seqEntry,
                    `${start}:`,
                    `LDA ${indexDirect!.address + 1}`,
                    `CMP ${guardSlot}+1`,
                    `BCC ${body}`,
                    `BNE zp_numbound_end_${id}`,
                    `LDA ${indexDirect!.address}`,
                    `CMP ${guardSlot}`,
                    `BCC ${body}`,
                    `zp_numbound_end_${id}:`,
                    `JMP ${end}`,
                    `${body}:`,
                ];
                if (seqArrays.length > 0) {
                    ret.push(`; zp: sequential element pointer${seqArrays.length > 1 ? "s" : ""} ${seqArrays.map((seq) => seq.name).join(", ")} strength-reduced over the unrolled group`);
                }
                for (let i = 0; i < unroll.factor; i++) {
                    S.zpSeqCopyOffset = i;
                    ret.push(...compileNode(vocabulary, ast.childs[1], target));
                }
                S.zpSeqCopyOffset = 0;
                S.zpSeqRemainder = true;
                const remAsm = compileNode(vocabulary, ast.childs[1], target);
                S.zpSeqCopyOffset = undefined;
                S.zpSeqRemainder = false;
                ret.push(
                    `JMP ${start}`,
                    `${end}:`,
                    `${remStart}:`,
                    ...compileZpBoolBranch(condition, remBody, `zp_end_rem_${id}`),
                    `${remBody}:`,
                    ...remAsm,
                    `JMP ${remStart}`,
                    `zp_end_rem_${id}:`,
                    ...seqArrays.filter((seq) => seq.restoreBase).flatMap((seq) => [
                        `; zp: restore ${seq.name} plain base into ${seq.pointer} after the loop`,
                        `LDA ${seq.address}`,
                        `STA ${seq.pointer}`,
                        `LDA ${seq.address + 1}`,
                        `STA ${seq.pointer}+1`,
                    ]),
                );
                S.zpSeqPtrs = [];
                S.zpSeqArrays = [];
                S.zpSeqIndexInc = undefined;
                S.zpSeqIndexGroupAdd = undefined;
                S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
                S.zpBaseCacheSlotsUsed--;
                return ret;
            }
        }
        if (unroll.limit === undefined) {
            // Variable bound the forms above do not handle;
            // fall through to the plain register while below.
        } else {
        // Literal bound past the X form (limit > 255, or the
        // X plan declined) with a number index in its slot:
        // the sequential element pointer form, like the
        // variable number bound above but with the guard
        // compared against the literal. Without sequential
        // arrays, or a body the slot forms cannot take, the
        // plain unrolled form below runs unchanged.
        const seqIndexDirect = zpDirectScalar(unroll.varToken);
        if (unroll.varToken.out === "number" && seqIndexDirect !== undefined
            && seqIndexDirect.size === 2
            && zpCountedSlotBodyOk(ast.childs[1], unroll.varToken.txt,
                seqIndexDirect.address, undefined, undefined)) {
            const seqPtrs = zpSeqPtrPlan(ast.childs[1], unroll.varToken.txt,
                seqIndexDirect.address, undefined, unroll.factor);
            const seqArrays = zpSeqArrayPlan(ast.childs[1], unroll.varToken.txt,
                seqIndexDirect.address, unroll.limit, unroll.factor,
                ZP_BASE_CACHE_SLOTS - S.zpBaseCacheSlotsUsed, true);
            if (seqArrays.length > 0) {
                S.zpSeqPtrs = seqPtrs;
                S.zpSeqArrays = seqArrays;
                S.zpSeqIndexInc = {
                    name: unroll.varToken.txt, address: seqIndexDirect.address,
                };
                if (zpSeqIndexDead(ast.childs[1], seqArrays,
                    unroll.varToken.txt, seqIndexDirect.address)) {
                    S.zpSeqIndexGroupAdd = {
                        name: unroll.varToken.txt,
                        address: seqIndexDirect.address, factor: unroll.factor,
                    };
                }
                const seqSlotsUsed = seqArrays
                    .filter((seq) => !seq.restoreBase).length;
                S.zpBaseCacheSlotsUsed += seqSlotsUsed;
                const seqEntry = zpSeqEntryAsm(seqArrays, unroll.varToken.txt,
                    (full) => [
                        `LDA ${seqIndexDirect.address}`,
                        `ORA ${seqIndexDirect.address + 1}`,
                        `BNE ${full}`,
                    ],
                    (seqArray, baseLo, baseHi) => seqArray.coeff !== 1
                        || seqArray.invariant !== undefined
                        ? zpSeqAffineEntryAsm(seqArray, baseLo, baseHi, [
                            `LDA ${seqIndexDirect.address}`, "STA R1",
                            `LDA ${seqIndexDirect.address + 1}`, "STA R1+1",
                        ])
                        : [
                        `LDA ${seqIndexDirect.address}`,
                        ...(seqArray.elementSize === 2 ? ["ASL"] : []),
                        "STA TOS",
                        `LDA ${seqIndexDirect.address + 1}`,
                        ...(seqArray.elementSize === 2 ? ["ROL"] : []),
                        "STA TOS+1",
                        "CLC",
                        `LDA ${baseLo}`,
                        "ADC TOS",
                        `STA ${seqArray.pointer}`,
                        `LDA ${baseHi}`,
                        "ADC TOS+1",
                        `STA ${seqArray.pointer}+1`,
                    ]);
                if (seqPtrs.length === 0 && zpSeqPageBodyOk(ast.childs[1],
                    seqArrays, unroll.varToken.txt, seqIndexDirect.address)) {
                    const pageRet = zpSeqPageAsm(vocabulary, ast, target, id,
                        unroll.varToken.txt, seqIndexDirect.address,
                        unroll.limit, undefined, seqArrays, seqEntry);
                    S.zpSeqPtrs = [];
                    S.zpSeqArrays = [];
                    S.zpSeqIndexInc = undefined;
                    S.zpSeqIndexGroupAdd = undefined;
                    S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
                    return pageRet;
                }
                const seqRet: Assembly = [
                    `; zp-registers: while ${unroll.varToken.txt} < ${unroll.limit} unrolled by ${unroll.factor}, index in slot, sequential element pointers, remainder loop after`,
                    ...seqEntry,
                    `${start}:`,
                    `LDA ${seqIndexDirect.address + 1}`,
                    `CMP #${(guard >> 8) & 255}`,
                    `BCC ${body}`,
                    `BNE zp_seqguard_end_${id}`,
                    `LDA ${seqIndexDirect.address}`,
                    `CMP #${guard & 255}`,
                    `BCC ${body}`,
                    `zp_seqguard_end_${id}:`,
                    `JMP ${end}`,
                    `${body}:`,
                    `; zp: sequential element pointer${seqArrays.length > 1 ? "s" : ""} ${seqArrays.map((seq) => seq.name).join(", ")} strength-reduced over the unrolled group`,
                ];
                for (let i = 0; i < unroll.factor; i++) {
                    S.zpSeqCopyOffset = i;
                    seqRet.push(...compileNode(vocabulary, ast.childs[1], target));
                }
                S.zpSeqCopyOffset = 0;
                S.zpSeqRemainder = true;
                const seqRemAsm = compileNode(vocabulary, ast.childs[1], target);
                S.zpSeqCopyOffset = undefined;
                S.zpSeqRemainder = false;
                seqRet.push(
                    `JMP ${start}`,
                    `${end}:`,
                    `${remStart}:`,
                    ...compileZpBoolBranch(condition, remBody, `zp_end_rem_${id}`),
                    `${remBody}:`,
                    ...seqRemAsm,
                    `JMP ${remStart}`,
                    `zp_end_rem_${id}:`,
                    ...seqArrays.filter((seq) => seq.restoreBase).flatMap((seq) => [
                        `; zp: restore ${seq.name} plain base into ${seq.pointer} after the loop`,
                        `LDA ${seq.address}`,
                        `STA ${seq.pointer}`,
                        `LDA ${seq.address + 1}`,
                        `STA ${seq.pointer}+1`,
                    ]),
                );
                S.zpSeqPtrs = [];
                S.zpSeqArrays = [];
                S.zpSeqIndexInc = undefined;
                S.zpSeqIndexGroupAdd = undefined;
                S.zpBaseCacheSlotsUsed -= seqSlotsUsed;
                return seqRet;
            }
        }
        const guardVar = zpDirectScalar(unroll.varToken);
        const ret: Assembly = [
            `; zp-registers: while ${unroll.varToken.txt} < ${unroll.limit} unrolled by ${unroll.factor}, remainder loop after`,
            `${start}:`,
            ...(guardVar !== undefined
                ? [
                    `; zp: unroll guard, ${unroll.varToken.txt} at zp ${guardVar.address} against ${guard}`,
                    // Body follows immediately, so BCC reaches it;
                    // end is past the unrolled copies, reached by
                    // JMP (through a local trampoline for the
                    // high-byte BNE, which cannot reach it).
                    ...(unroll.varToken.out === "byte" ? [] : [
                        `LDA ${guardVar.address + 1}`,
                        `CMP #${(guard >> 8) & 255}`,
                        `BCC ${body}`,
                        `BNE zp_guard_end_${id}`,
                    ]),
                    `LDA ${guardVar.address}`,
                    `CMP #${guard & 255}`,
                    `BCC ${body}`,
                    ...(unroll.varToken.out === "byte" ? [] : [`zp_guard_end_${id}:`]),
                    `JMP ${end}`,
                ]
                : [
                    ...compileExprToZpRegister(unroll.varToken, 0, unroll.varToken.out !== "byte"),
                    `LDA #${guard & 255}`,
                    "STA R1",
                    ...(unroll.varToken.out === "byte" ? [] : [`LDA #${(guard >> 8) & 255}`, "STA R1+1"]),
                    ...zpCompareBranchAsm(0, "lt", false, body, end, unroll.varToken.out === "byte"),
                ]),
            `${body}:`,
        ];
        for (let i = 0; i < unroll.factor; i++) {
            ret.push(...compileNode(vocabulary, ast.childs[1], target));
        }
        ret.push(
            `JMP ${start}`,
            `${end}:`,
            `${remStart}:`,
            ...compileZpBoolBranch(condition, remBody, `zp_end_rem_${id}`),
            `${remBody}:`,
            ...compileNode(vocabulary, ast.childs[1], target),
            `JMP ${remStart}`,
            `zp_end_rem_${id}:`,
        );
        return ret;
        }
    }
    const ret: Assembly = [
        `; zp-registers: ${ast.txt} condition in registers, no 16-bit stack`,
    ];
    // Multiplication CSE from the condition into the body: the
    // store in the condition is refreshed on every iteration,
    // so reuse sites in the body of the same iteration load it.
    const csePlan = zpMultCseAnalyseConditionBody(condition, ast.childs[1]);
    if (csePlan !== undefined) zpMultCseRegister(csePlan);
    if (ast.type === "while") ret.push(`${start}:`);
    const conditionAsm = compileZpBoolBranch(condition, body, end);
    const bodyAsm = compileNode(vocabulary, ast.childs[1], target);
    ret.push(
        ...zpDirectFarBranchAsm(conditionAsm, [
            ...bodyAsm,
            ...(ast.type === "while" ? [`JMP ${start}`] : []),
        ]),
        `${body}:`,
        ...bodyAsm,
    );
    if (csePlan !== undefined) zpMultCseUnregister(csePlan);
    if (ast.type === "while") ret.push(`JMP ${start}`);
    ret.push(`${end}:`);
    return ret;
}

// While loop with array-base LICM and derived pointers: hoist
// the data pointers of qualifying arrays into ZPC slots
// before the loop, compile the loop with the caches active,
// restore the outer caches after. Derived pointers (base +
// loop-invariant offset, see zpLoopDerivedPlan) take a free ZPC
// slot, or reuse the array's base slot when every access to
// that array in the body is a derived one, with the base
// restored after the loop for the enclosing scope. The hoists
// run once even if the loop body never executes, which is
// harmless: they only read the array and invariant slots. If
// the inner compilation falls back (unsupported condition), the
// hoists are discarded with it.
function compileIfWhileZpRegisterBase(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "while" || ast.childs.length !== 2) {
        return compileIfWhileZpRegisterInner(vocabulary, ast, target);
    }
    const pokeFill = compilePokeInductionWhileZpRegister(ast);
    if (pokeFill !== undefined) return pokeFill;
    const strided = compileStridedWhileZpRegister(vocabulary, ast, target);
    if (strided !== undefined) return strided;
    const body = ast.childs[1];
    const plan = zpLoopBaseCachePlan(ast.childs[0], body);
    const derivedPlan = zpLoopDerivedPlan(body);
    // Cache as many qualifying bases as the free ZPC slots
    // hold, in first-access order; the rest keep reloading
    // their descriptor. Page slots (base+256 for number
    // arrays) are taken only when they all fit beside the
    // cached bases; without one the access copies the cached
    // base to TOS and advances the page there.
    const freeSlots = ZP_BASE_CACHE_SLOTS - S.zpBaseCacheSlotsUsed;
    const cachedPlan = new Map([...plan].slice(0, Math.max(freeSlots, 0)));
    const pageSlots = [...cachedPlan.values()].filter((entry) => entry.page).length;
    const baseFits = cachedPlan.size > 0;
    const pagesFit = baseFits && cachedPlan.size + pageSlots <= freeSlots;
    const scanPlan = zpScanPlan(ast);
    if (!baseFits && derivedPlan.candidates.length === 0
        && scanPlan === undefined) {
        return compileIfWhileZpRegisterInner(vocabulary, ast, target);
    }
    const hoist: Assembly = [];
    const restore: Assembly = [];
    const saved = new Map<number, string | undefined>();
    const savedPage = new Map<number, string | undefined>();
    let slotsUsed = 0;
    if (baseFits) {
        let slot = S.zpBaseCacheSlotsUsed;
        for (const [address, entry] of cachedPlan) {
            const pointer = `ZPC${slot++}`;
            saved.set(address, S.zpBaseCache.get(address));
            S.zpBaseCache.set(address, pointer);
            hoist.push(
                `; zp LICM: ${entry.name} base from slot ${address} into ${pointer}, hoisted out of the loop`,
                `LDA ${address}`,
                `STA ${pointer}`,
                `LDA ${address + 1}`,
                `STA ${pointer}+1`,
            );
            if (entry.page && pagesFit) {
                const pagePointer = `ZPC${slot++}`;
                savedPage.set(address, S.zpBaseCachePage.get(address));
                S.zpBaseCachePage.set(address, pagePointer);
                hoist.push(
                    `; zp LICM: ${entry.name} base+256 into ${pagePointer} for byte-index offset carry`,
                    `LDA ${address}`,
                    `STA ${pagePointer}`,
                    `LDA ${address + 1}`,
                    "CLC",
                    "ADC #1",
                    `STA ${pagePointer}+1`,
                );
            }
        }
        slotsUsed += cachedPlan.size + (pagesFit ? pageSlots : 0);
    }
    const savedDerived = new Map<string, string | undefined>();
    const addedFused: Token[] = [];
    const reusedArrays = new Set<number>();
    for (const candidate of derivedPlan.candidates) {
        if (S.zpDerivedCache.has(candidate.key)) {
            // Hoisted by an enclosing loop; fusion was registered
            // there. Nothing to allocate here.
            continue;
        }
        const cachedBase = S.zpBaseCache.get(candidate.arrayAddress);
        let pointer: string | undefined;
        let reuse = false;
        if (cachedBase !== undefined
            && !derivedPlan.plainArrayUses.has(candidate.arrayAddress)
            && !reusedArrays.has(candidate.arrayAddress)
            && !S.zpDerivedReusedArrays.has(candidate.arrayAddress)) {
            pointer = cachedBase;
            reuse = true;
        } else if (S.zpBaseCacheSlotsUsed + slotsUsed < ZP_BASE_CACHE_SLOTS) {
            pointer = `ZPC${S.zpBaseCacheSlotsUsed + slotsUsed}`;
            slotsUsed++;
        }
        if (pointer === undefined) continue;
        if (reuse) reusedArrays.add(candidate.arrayAddress);
        savedDerived.set(candidate.key, S.zpDerivedCache.get(candidate.key));
        S.zpDerivedCache.set(candidate.key, pointer);
        const offset = candidate.invLiteral !== undefined
            ? `#${candidate.invLiteral}` : `${candidate.invAddress}`;
        const offsetName = candidate.invLiteral !== undefined
            ? `${candidate.invLiteral}` : candidate.invName;
        hoist.push(
            `; zp LICM derived: ${candidate.arrayName} base + ${offsetName} into ${pointer}, hoisted out of the loop`,
            "CLC",
            `LDA ${candidate.arrayAddress}`,
            `ADC ${offset}`,
            `STA ${pointer}`,
            `LDA ${candidate.arrayAddress + 1}`,
            "ADC #0",
            `STA ${pointer}+1`,
        );
        if (reuse) {
            restore.push(
                `; zp LICM derived: restore ${candidate.arrayName} base into ${pointer}`,
                `LDA ${candidate.arrayAddress}`,
                `STA ${pointer}`,
                `LDA ${candidate.arrayAddress + 1}`,
                `STA ${pointer}+1`,
            );
        }
        for (const assignment of candidate.fusedAssignments) {
            if (!S.zpFusedAssignments.has(assignment)) {
                S.zpFusedAssignments.add(assignment);
                addedFused.push(assignment);
            }
        }
    }
    for (const address of reusedArrays) S.zpDerivedReusedArrays.add(address);
    // Scan cursor takes the next free ZPC slot after the LICM
    // bases and derived pointers, so a nested loop allocates
    // after it and cannot clobber it.
    let scanPointer: string | undefined;
    const savedScanAccesses = S.zpScanAccesses;
    const savedScanAdvance = S.zpScanAdvance;
    if (scanPlan !== undefined
        && S.zpBaseCacheSlotsUsed + slotsUsed < ZP_BASE_CACHE_SLOTS) {
        scanPointer = `ZPC${S.zpBaseCacheSlotsUsed + slotsUsed}`;
        slotsUsed++;
        hoist.push(
            `; zp scan cursor: ${scanPointer} = ${scanPlan.arrayName} base + ${scanPlan.elementSize === 2 ? "2*" : ""}index, advanced beside the inc`,
            "CLC",
            scanPlan.baseLiteral !== undefined
                ? `LDA #${scanPlan.baseLiteral & 255}` : `LDA ${scanPlan.arrayAddress}`,
            `ADC ${scanPlan.indexAddress}`,
            `STA ${scanPointer}`,
            scanPlan.baseLiteral !== undefined
                ? `LDA #${(scanPlan.baseLiteral >> 8) & 255}` : `LDA ${scanPlan.arrayAddress + 1}`,
            `ADC ${scanPlan.indexAddress + 1}`,
            `STA ${scanPointer}+1`,
            ...(scanPlan.elementSize === 2 ? [
                "CLC",
                `LDA ${scanPointer}`,
                `ADC ${scanPlan.indexAddress}`,
                `STA ${scanPointer}`,
                `LDA ${scanPointer}+1`,
                `ADC ${scanPlan.indexAddress + 1}`,
                `STA ${scanPointer}+1`,
            ] : []),
        );
        S.zpScanAccesses = new Map(savedScanAccesses);
        for (const access of scanPlan.accesses) {
            S.zpScanAccesses.set(access, {
                pointer: scanPointer, elementSize: scanPlan.elementSize,
            });
        }
        S.zpScanAdvance = {
            token: scanPlan.advance, pointer: scanPointer,
            elementSize: scanPlan.elementSize,
            indexAddress: scanPlan.indexAddress,
        };
    }
    S.zpBaseCacheSlotsUsed += slotsUsed;
    const ret = compileIfWhileZpRegisterInner(vocabulary, ast, target);
    S.zpBaseCacheSlotsUsed -= slotsUsed;
    S.zpScanAccesses = savedScanAccesses;
    S.zpScanAdvance = savedScanAdvance;
    for (const address of reusedArrays) S.zpDerivedReusedArrays.delete(address);
    for (const [address, previous] of saved) {
        if (previous === undefined) S.zpBaseCache.delete(address);
        else S.zpBaseCache.set(address, previous);
    }
    for (const [address, previous] of savedPage) {
        if (previous === undefined) S.zpBaseCachePage.delete(address);
        else S.zpBaseCachePage.set(address, previous);
    }
    for (const [key, previous] of savedDerived) {
        if (previous === undefined) S.zpDerivedCache.delete(key);
        else S.zpDerivedCache.set(key, previous);
    }
    for (const assignment of addedFused) S.zpFusedAssignments.delete(assignment);
    if (ret === undefined) return undefined;
    return [...hoist, ...ret, ...restore];
}


export function compileIfWhileZpRegister(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    const plans = zpGenericLicmAnalyse(ast);
    if (plans.length === 0) return compileIfWhileZpRegisterBase(vocabulary, ast, target);
    const hoist: Assembly = [];
    for (const plan of plans) {
        S.zpGenericCseStores.set(plan.store, plan.slot);
        S.zpGenericCseEmitted.delete(plan.store);
        hoist.push(`; zp LICM: invariant pure subtree hoisted into ${plan.slot}`,
            ...compileExprToZpRegister(plan.store, 0, true));
        S.zpGenericCseStores.delete(plan.store);
        for (const reuse of plan.reuses) {
            S.zpGenericCseReuses.set(reuse, { slot: plan.slot, store: plan.store });
        }
    }
    try {
        const ret = compileIfWhileZpRegisterBase(vocabulary, ast, target);
        return ret === undefined ? undefined : [...hoist, ...ret];
    } finally {
        for (const plan of plans) {
            for (const reuse of plan.reuses) S.zpGenericCseReuses.delete(reuse);
        }
    }
}

// Function definition under --zp-registers: identical to the
// classic generation, plus a second entry point ZPCALL_<n>. A
// register-path caller writes the parameter slots itself and
// enters there; a classic caller pushes the arguments and enters
// at CALL_<n>, which pops them into the same slots. When the
// body's final expression can be compiled in registers
// (zpRegisterResultBodies), ZPCALL enters a duplicated body:
// statements compiled normally, final expression into R0, RTS,
// so no result is pushed on the data stack and the caller needs
// no POP16. The classic body is untouched and still leaves its
// result on the stack, so both conventions coexist on the same
// function; the cost is one extra copy of the body in code size,
// only for eligible functions. A runtime convention flag was
// rejected: a classic call made from inside a zp-called body
// would see the flag set by the outer caller and wrongly expect
// its result in R0. When the final expression is not supported,
// ZPCALL sits after the classic parameter pops and falls through
// into the shared body, result on the stack as before. When
// every call site provably compiles as a zp call or inline
// expansion and the address is never taken
// (zpClassicDeadSignatures), the classic copy is dead: only
// the ZPCALL body is emitted, with no jump-over, parameter
// pops or definition-point address push, and the definition
// statement stores nothing in the function slot.
export function compileRefBlockZpRegister(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    const emitter = emitters6502[ast.type];
    const finalExpr = S.zpRegisterResultBodies.get(ast);
    const registerBody = S.zpRegisterResultBodies.has(ast);
    const voidBody = S.zpRegisterVoidBodies.has(ast);
    // Returns in the classic/shared copy are classic; only
    // the duplicated zp body below installs a return frame.
    const savedReturnStack = S.zpReturnStack;
    S.zpReturnStack = [];
    const classicDead = ast.parent?.functionSignature !== undefined
        && S.zpClassicDeadSignatures.has(ast.parent.functionSignature);
    const classicEntryDead = ast.parent?.functionSignature !== undefined
        && S.zpClassicEntryDeadSignatures.has(ast.parent.functionSignature);
    // Divmod pairs in the body divide once, in both the classic
    // entry body and the duplicated zp body below: the same
    // statements compile twice and the store refreshes the slot
    // before every reuse in each copy.
    const recursiveFrameBody = ast.parent?.functionSignature !== undefined
        && S.zpRecursiveFrameSignatures.has(ast.parent.functionSignature);
    const divModPlans = recursiveFrameBody ? [] : zpDivModCseAnalyseBlock(ast.childs.filter((child) =>
        !isParameter(child) && child.type !== "inline" && child.type !== "noinline"));
    if (divModPlans.length > 0) zpDivModCseRegister(divModPlans);
    const genericPlans = recursiveFrameBody ? [] : zpGenericCseAnalyseBlock(ast.childs.filter((child) =>
        !isParameter(child) && child.type !== "inline" && child.type !== "noinline"));
    if (genericPlans.length > 0) zpGenericCseRegister(genericPlans);
    let ret: Assembly = [];
    if (classicEntryDead) {
        // Shared body, dead classic entry: jump over it at
        // the definition point, enter only at ZPCALL with
        // parameter slots already written, classic final
        // expression and stack result unchanged.
        ret.push(
            `; zp: classic entry of '${ast.parent!.txt}' is dead, shared body entered only at ZPCALL`,
            `JMP AFTER_${ast.functionIndex}`,
            `ZPCALL_${ast.functionIndex}:`,
        );
        for (const child of ast.childs) {
            if (isParameter(child)) continue;
            ret = ret.concat(compileNode(vocabulary, child, target));
        }
        ret.push("RTS", `AFTER_${ast.functionIndex}:`);
        labelNumbering(ret);
        if (divModPlans.length > 0) zpDivModCseUnregister(divModPlans);
        S.zpReturnStack = savedReturnStack;
        return ret;
    }
    if (classicDead) {
        ret.push(
            `; zp: classic entry of '${ast.parent!.txt}' is dead, only the ZPCALL body is emitted`,
            `JMP AFTER_${ast.functionIndex}`,
        );
    } else {
        if (emitter.prelude) {
            ret.push("; Prelude for:");
            ret = ret.concat(emitter.prelude(ast, target));
        }
        let entryEmitted = false;
        const emitEntry = () => {
            if (entryEmitted || registerBody || voidBody) return;
            entryEmitted = true;
            ret.push(
                "; zp: entry with parameter slots already written",
                `ZPCALL_${ast.functionIndex}:`,
            );
        };
        for (let i = 0; i < ast.childs.length; i++) {
            if (!isParameter(ast.childs[i])) emitEntry();
            let generateAssemblyChild = true;
            if (emitter.childPrelude) {
                const childPrelude = emitter.childPrelude(ast, i, target);
                if (childPrelude !== undefined) {
                    ret = ret.concat(childPrelude);
                } else {
                    ret = ret.concat([`; no child generation for '${ast.txt}'`]);
                    generateAssemblyChild = false;
                }
            }
            if (generateAssemblyChild) ret = ret.concat(compileNode(vocabulary, ast.childs[i], target));
            if (emitter.childEpilogue) {
                const childEpilogue = emitter.childEpilogue(ast, i, target);
                labelNumbering(childEpilogue);
                ret = ret.concat(childEpilogue);
            }
        }
        emitEntry();
        ret = ret.concat(emitter.emit(ast, target));
        labelNumbering(ret);
    }
    if (registerBody || voidBody) {
        // Duplicated zp body, placed after the classic RTS and
        // before the AFTER_<n> definition-point code, so neither
        // entry falls through into it. The divmod stores must
        // take the register path in this copy too before a
        // reuse here may load their slot.
        for (const plan of divModPlans) S.zpDivModCseEmitted.delete(plan.store);
        for (const plan of genericPlans) S.zpGenericCseEmitted.delete(plan.store);
        const zpBody: Assembly = [
            voidBody
                ? "; zp: entry with parameter slots already written, void result"
                : zpIsWide64Type(ast.parent?.functionSignature?.out)
                    ? "; zp: entry with parameter slots already written, result in R0..R3"
                    : ast.parent?.functionSignature?.out === "long"
                    || zpIsPairType(ast.parent?.functionSignature?.out)
                    ? "; zp: entry with parameter slots already written, result in R0/R1"
                    : "; zp: entry with parameter slots already written, result in R0",
            `ZPCALL_${ast.functionIndex}:`,
        ];
        const substitution = zpSingleUseAtSubstitution(ast.childs, finalExpr);
        const endLabel = `ZP_RETURN_END_${S.zpLabelIndex++}`;
        S.zpReturnStack = [{
            endLabel,
            out: ast.parent?.functionSignature?.out ?? "void",
        }];
        try {
            for (const child of ast.childs) {
                if (isParameter(child) || child === finalExpr) continue;
                if (child === substitution?.assignment) {
                    zpBody.push(`; zp: single-use local ${child.txt} element load deferred to its only read, store skipped`);
                    continue;
                }
                zpBody.push(...compileNode(vocabulary, child, target));
            }
            if (substitution !== undefined) {
                S.zpSingleUseSubstitutions.set(substitution.read, substitution.expr);
            }
            if (voidBody || finalExpr === undefined) {
                // Void body, or every path leaves through an
                // early return: fall through to the end label.
            } else if (zpIsWide64Type(finalExpr.out)) {
                zpBody.push(
                    "; zp: final 2Long expression into R0..R3",
                    ...compile64Expr(finalExpr, 0),
                );
            } else if (zpIsPairType(finalExpr.out)) {
                zpBody.push(
                    "; zp: final pair expression into R0/R1, address then length",
                    ...compilePairExprToZpRegisters(finalExpr, 0),
                );
            } else if (zpIsStructType(finalExpr.out)) {
                zpBody.push(
                    "; zp: final struct expression into R0",
                    ...compileStructExprToZpRegister(finalExpr, 0),
                );
            } else {
                zpBody.push(
                    finalExpr.out === "long"
                        ? "; zp: final Long expression into R0/R1"
                        : "; zp: final expression into R0",
                    ...compileExprToZpRegister(finalExpr, 0),
                );
            }
            zpBody.push(`${endLabel}:`, "RTS");
        } finally {
            S.zpReturnStack = [];
            if (substitution !== undefined) {
                S.zpSingleUseSubstitutions.delete(substitution.read);
            }
        }
        labelNumbering(zpBody);
        const afterIndex = ret.indexOf(`AFTER_${ast.functionIndex}:`);
        if (afterIndex === -1) {
            ret = ret.concat(zpBody);
            // Classic-dead: the definition point jumps over
            // the ZPCALL body and lands here, with no
            // address push or slot store after it.
            if (classicDead) ret.push(`AFTER_${ast.functionIndex}:`);
        } else {
            ret.splice(afterIndex, 0, ...zpBody);
        }
    }
    if (divModPlans.length > 0) zpDivModCseUnregister(divModPlans);
    if (genericPlans.length > 0) zpGenericCseUnregister(genericPlans);
    S.zpReturnStack = savedReturnStack;
    return ret;
}

// foreach fast path under --zp-registers: the sequential cursor
// lives in a reserved ZPC pointer slot instead of the hidden
// fixed slot, so the element copy is LDA (ZPCn),Y with no TOS
// reload and the advance is INC ZPCn. The end pointer stays in
// its hidden slot and is compared against the cursor each
// iteration. The slot is reserved while the body compiles, so
// a nested while/foreach LICM allocates the following slots;
// a body with a call, print or inline asm keeps the classic
// cursor, because the callee/runtime may claim ZPC0 itself.
// Snapshot semantics are unchanged: cursor and end are taken
// once at entry, change to a future element is seen, and
// reassigning the iterable variable cannot move the scan.
//
// Dual-cursor form: when the body accesses a second array at
// the index binder (change dst idx value, dst at idx, also
// idx+constant), that array gets its own ZPC cursor snapshot
// at entry and advancing in lockstep with the source cursor,
// reusing the sequential-access machinery of the counted
// loops (zpSeqArrayPlan: the array variable is never assigned
// or mentioned outside those accesses, no slot sharing, no
// poke to the slot or a ZPC slot). change has no bounds
// check in either path, so a destination shorter or longer
// than the source behaves exactly as the indexed form: the
// cursor writes base+idx for every source element. When the
// index binder is mentioned only in those access index
// expressions it is dead and neither it nor the hidden index
// is materialised; otherwise both are maintained as today
// and only the accesses are strength-reduced. Assigning or
// inc-ing the index binder excludes the form (a later access
// addresses the assigned index, not the scan position), as
// does a nested loop (its compilation would clobber the
// sequential-access globals; the inner loop can still take
// the form itself). A streaming byte body -- sequential
// changes with a binder/literal/scalar/sequential-element
// value and sequential element assignments, index dead --
// takes the page skeleton of the counted loops: full
// 256-element pages LDA/STA (pointer),Y with INY/BNE, final
// partial page by chunk compare, remaining count in TOS.
// The element binder is fused into the source cursor only
// when no earlier change in the body could have written the
// source element (v is a snapshot); otherwise it is
// materialised at iteration start as today.
export type ZpForeachDualPlan = {
    seqArrays: ZpSeqArray[],
    indexDef: VarDefinitionValue,
    valueDef: VarDefinitionValue | undefined,
    elementSize: number,
    indexDead: boolean,
    pageOk: boolean,
    countedOk: boolean,
    countedLength?: number,
    absoluteOk: boolean,
    fuseValue: boolean,
    valueUsed: boolean,
    sourceStaticLabel?: string,
};

export function zpForeachDualPlan(ast: Token, knownLength: number | undefined):
    ZpForeachDualPlan | undefined {
    const info = ast.foreachInfo!;
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    if (info.indexName === undefined) return undefined;
    const indexDef = foreachBinderDef(ast, info.indexName);
    if (indexDef === undefined) return undefined;
    const valueDef = foreachBinderDef(ast, info.valueName);
    const elementSize = foreachElementSize(ast, info);
    if (S.zpBaseCacheSlotsUsed + 2 > ZP_BASE_CACHE_SLOTS) return undefined;
    // Inside a page/absolute,Y counted body Y holds the loop
    // offset; the dual skeletons clobber it. (The counted
    // body plans admit no foreach statement, so this is a
    // belt-and-braces guard.)
    if (S.zpSeqPageY || S.zpSeqAbsoluteY) return undefined;
    const iterableDef = zpValueDef(iterable);
    const sourceStatic = iterableDef !== undefined
        ? S.zpStaticByDef.get(iterableDef.token) : undefined;
    if ((knownLength !== undefined && knownLength < 4)
        || (sourceStatic !== undefined && sourceStatic.length < 4)) {
        return undefined;
    }
    const defTokenOf = (token: Token) => {
        const def = getWordDefinition(token.context, token.txt);
        return def !== undefined && def.type !== "function" ? def.token : undefined;
    };
    const isBinder = (token: Token, def: VarDefinitionValue | undefined) =>
        def !== undefined && token.type === "word" && token.childs.length === 0
        && defTokenOf(token) === def.token;
    let forbidden = false;
    let valueAssigned = false;
    let valueUsed = false;
    let indexShared = false;
    let valueShared = false;
    const scan = (token: Token) => {
        if (token.type === "while" || token.type === "foreach"
            || token.type === "ref_block" || token.type === "asm"
            || token.type === "__prin") forbidden = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)) forbidden = true;
            if (isBinder(token, valueDef)) valueUsed = true;
        }
        if ((token.type === "set_word" || token.type === "lit_word")) {
            if (defTokenOf(token) === indexDef.token) forbidden = true;
            if (valueDef !== undefined && defTokenOf(token) === valueDef.token) {
                valueAssigned = true;
            }
        }
        if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1
            && isBinder(zpUnwrapExpr(token.childs[0]), indexDef)) {
            forbidden = true;
        }
        if ((token.type === "inc" || token.type === "dec") && token.childs.length === 1
            && isBinder(zpUnwrapExpr(token.childs[0]), valueDef)) {
            valueAssigned = true;
        }
        if ((token.type === "word" || token.type === "set_word"
            || token.type === "lit_word") && !isBinder(token, indexDef)
            && defTokenOf(token) !== indexDef.token) {
            const scalar = zpWideScalarVariable(token);
            const pair = zpPairVariable(token);
            const array = zpArrayVariable(token);
            if ((scalar !== undefined && scalar.address < indexDef.address + 2
                    && indexDef.address < scalar.address + scalar.size)
                || pair?.address === indexDef.address
                || array?.address === indexDef.address) indexShared = true;
        }
        if (valueDef !== undefined
            && (token.type === "word" || token.type === "set_word"
                || token.type === "lit_word") && !isBinder(token, valueDef)
            && defTokenOf(token) !== valueDef.token) {
            const scalar = zpWideScalarVariable(token);
            const pair = zpPairVariable(token);
            const array = zpArrayVariable(token);
            if ((scalar !== undefined && scalar.address < valueDef.address + 2
                    && valueDef.address < scalar.address + scalar.size)
                || pair?.address === valueDef.address
                || array?.address === valueDef.address) valueShared = true;
        }
        for (const child of token.childs) scan(child);
    };
    scan(body);
    if (forbidden) return undefined;
    // The source cursor takes the first free ZPC slot; the
    // sequential plan then allocates destination cursors in
    // the following slots. A destination that would reuse a
    // cached base slot is excluded: advancing it in place
    // would need a restore an early return could skip.
    S.zpBaseCacheSlotsUsed++;
    const seqArrays = zpSeqArrayPlan(body, info.indexName, indexDef.address,
        undefined, 8, ZP_BASE_CACHE_SLOTS - S.zpBaseCacheSlotsUsed);
    S.zpBaseCacheSlotsUsed--;
    if (seqArrays.length === 0
        || seqArrays.some((seq) => seq.restoreBase)) return undefined;
    const indexDead = !indexShared
        && zpSeqIndexDead(body, seqArrays, info.indexName, indexDef.address);
    // Streaming shape, mirroring zpSeqPageBodyOk with the
    // element binder as an admitted change value: sequential
    // changes at the index itself and sequential element
    // assignments, index dead, element binder not assigned.
    // It feeds both the page form (byte elements, any length)
    // and the counted unrolled form (known length <= 255,
    // either element size).
    const countedLength = knownLength ?? sourceStatic?.length;
    let streamingOk = indexDead && !valueAssigned
        && body.childs.length <= 8
        && seqArrays.every((seq) =>
            [...seq.accesses.values()].every((constant) => constant === 0));
    const seqAccessOf = (token: Token) => {
        const savedArrays = S.zpSeqArrays;
        const savedOffset = S.zpSeqCopyOffset;
        S.zpSeqArrays = seqArrays;
        S.zpSeqCopyOffset = 0;
        const access = zpSeqArrayAccess(token);
        S.zpSeqArrays = savedArrays;
        S.zpSeqCopyOffset = savedOffset;
        return access;
    };
    const scratchAddress = (address: number) =>
        (address >= 0x80 && address <= 0x93)
        || (address >= 0xa3 && address <= 0xaa);
    type ChangeInfo = { seq: ZpSeqArray, statementIndex: number };
    const changes: ChangeInfo[] = [];
    const valueUseStatements: number[] = [];
    if (streamingOk) {
        for (let i = 0; i < body.childs.length; i++) {
            const statement = body.childs[i];
            if (statement.type === "change" && statement.childs.length === 3) {
                const access = seqAccessOf(statement);
                if (access === undefined) { streamingOk = false; break; }
                const value = zpUnwrapExpr(statement.childs[2]);
                const valueIsBinder = isBinder(value, valueDef);
                const valueScalar = zpScalarVariable(value);
                const valueAt = value.type === "at"
                    ? seqAccessOf(value) : undefined;
                if (!valueIsBinder && valueAt === undefined
                    && zpConstantLiteral(value) === undefined
                    && (valueScalar === undefined
                        || valueScalar.address === indexDef.address
                        || (valueDef !== undefined
                            && valueScalar.address === valueDef.address)
                        || scratchAddress(valueScalar.address))) {
                    streamingOk = false;
                    break;
                }
                if (valueIsBinder) valueUseStatements.push(i);
                changes.push({ seq: access.seq, statementIndex: i });
                continue;
            }
            if (statement.type === "set_word" && statement.childs.length === 1) {
                const child = zpUnwrapExpr(statement.childs[0]);
                const dest = zpScalarVariable(statement);
                const childOk = isBinder(child, valueDef)
                    || (child.type === "at" && seqAccessOf(child) !== undefined);
                if (!childOk || dest === undefined
                    || dest.address === indexDef.address
                    || (valueDef !== undefined
                        && dest.address === valueDef.address)
                    || scratchAddress(dest.address)) {
                    streamingOk = false;
                    break;
                }
                if (isBinder(child, valueDef)) valueUseStatements.push(i);
                continue;
            }
            streamingOk = false;
            break;
        }
    }
    // Every element-binder use must be a direct change value
    // or a plain assignment for the streaming forms; any
    // other use keeps the general form with the binder
    // materialised.
    if (streamingOk && valueUsed) {
        const binderValues = new Set<Token>();
        for (const statement of body.childs) {
            if (statement.type === "change" && statement.childs.length === 3
                && isBinder(zpUnwrapExpr(statement.childs[2]), valueDef)) {
                binderValues.add(zpUnwrapExpr(statement.childs[2]));
            }
            if (statement.type === "set_word" && statement.childs.length === 1
                && isBinder(zpUnwrapExpr(statement.childs[0]), valueDef)) {
                binderValues.add(zpUnwrapExpr(statement.childs[0]));
            }
        }
        let otherUse = false;
        const scanUses = (token: Token) => {
            if (isBinder(token, valueDef) && !binderValues.has(token)) {
                otherUse = true;
            }
            for (const child of token.childs) scanUses(child);
        };
        scanUses(body);
        if (otherUse || binderValues.size === 0) streamingOk = false;
    }
    // Fuse the element binder into the source cursor only
    // when no earlier change could have written the source
    // element: either the single binder use comes before
    // every change, or every change before the last binder
    // use targets a provably distinct static region.
    let fuseValue = false;
    if (streamingOk && valueUsed && !valueShared
        && valueUseStatements.length > 0) {
        const staticDistinct = (change: ChangeInfo) =>
            sourceStatic !== undefined
            && change.seq.staticLabel !== undefined
            && change.seq.staticLabel !== sourceStatic.label;
        const lastUse = Math.max(...valueUseStatements);
        const priorChanges = changes
            .filter((change) => change.statementIndex < lastUse);
        fuseValue = priorChanges.every(staticDistinct)
            || (valueUseStatements.length === 1
                && !changes.some((change) =>
                    change.statementIndex < valueUseStatements[0]));
    }
    const pageOk = streamingOk && elementSize === 1
        && seqArrays.every((seq) => seq.elementSize === 1);
    const countedOk = streamingOk && countedLength !== undefined
        && countedLength >= 4 && countedLength <= 255
        && S.zpXIndex === undefined;
    // Absolute,Y counted form: source and destinations are
    // static regions of one element size whose byte spans fit
    // the Y offset, so Y holds the byte offset and copy
    // offsets fold into the labels, as in the counted while.
    const absoluteOk = countedOk && sourceStatic !== undefined
        && sourceStatic.length * elementSize <= 256
        && countedLength! * elementSize <= 256
        && seqArrays.every((seq) => seq.elementSize === elementSize
            && seq.staticLabel !== undefined
            && (seq.staticLength ?? 0) * elementSize <= 256);
    return {
        seqArrays, indexDef, valueDef, elementSize, indexDead,
        pageOk, countedOk, countedLength, absoluteOk,
        fuseValue, valueUsed,
        sourceStaticLabel: sourceStatic?.label,
    };
}

export function compileForeachDualZp(vocabulary: Vocabulary, ast: Token,
    target: Target, slot: number, plan: ZpForeachDualPlan): Assembly {
    const info = ast.foreachInfo!;
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    const pointer = `ZPC${S.zpBaseCacheSlotsUsed}`;
    const id = S.foreachLabelIndex++;
    const saved = {
        seqArrays: S.zpSeqArrays, seqPtrs: S.zpSeqPtrs,
        copyOffset: S.zpSeqCopyOffset, remainder: S.zpSeqRemainder,
        pageY: S.zpSeqPageY, absoluteY: S.zpSeqAbsoluteY,
        indexInc: S.zpSeqIndexInc, groupAdd: S.zpSeqIndexGroupAdd,
        foreachValue: S.zpForeachValue,
    };
    S.zpSeqArrays = plan.seqArrays;
    S.zpSeqPtrs = [];
    S.zpSeqRemainder = false;
    S.zpSeqPageY = plan.pageOk && !plan.countedOk;
    S.zpSeqAbsoluteY = plan.absoluteOk;
    S.zpSeqIndexInc = undefined;
    S.zpSeqIndexGroupAdd = undefined;
    S.zpForeachValue = plan.fuseValue && plan.valueDef !== undefined ? {
        name: info.valueName, address: plan.valueDef.address,
        pointer, staticLabel: plan.sourceStaticLabel,
        elementSize: plan.elementSize,
    } : undefined;
    S.zpBaseCacheSlotsUsed += 1 + plan.seqArrays.length;
    // Counted form: the body compiles once per unrolled copy
    // (group copies, then straight-line remainder copies, the
    // length being a compile-time constant). The element
    // binder snapshot is materialised per copy when it is not
    // fused into the source cursor.
    const factor = plan.countedOk
        ? plan.countedLength! >= 16 ? 8 : 4 : 1;
    const groups = plan.countedOk
        ? Math.floor(plan.countedLength! / factor) : 0;
    const remainder = plan.countedOk ? plan.countedLength! % factor : 0;
    const materialiseCopy = (copy: number): Assembly => {
        if (!plan.countedOk || plan.fuseValue || !plan.valueUsed
            || plan.valueDef === undefined) return [];
        const offset = copy * plan.elementSize;
        if (plan.absoluteOk) {
            return [
                `; zp: foreach element ${info.valueName} snapshot into its slot`,
                `LDA ${plan.sourceStaticLabel}+${offset},Y`,
                `STA ${plan.valueDef.address}`,
                ...(plan.elementSize === 2 ? [
                    `LDA ${plan.sourceStaticLabel}+${offset + 1},Y`,
                    `STA ${plan.valueDef.address + 1}`,
                ] : []),
            ];
        }
        return [
            `; zp: foreach element ${info.valueName} snapshot into its slot`,
            `LDY #${offset}`,
            `LDA (${pointer}),Y`,
            `STA ${plan.valueDef.address}`,
            ...(plan.elementSize === 2 ? [
                "INY",
                `LDA (${pointer}),Y`,
                `STA ${plan.valueDef.address + 1}`,
            ] : []),
        ];
    };
    const compileCopy = (copy: number): Assembly => {
        S.zpSeqCopyOffset = copy;
        return [...materialiseCopy(copy), ...compileNode(vocabulary, body, target)];
    };
    const groupAsm: Assembly = [];
    const remainderAsm: Assembly = [];
    let bodyAsm: Assembly = [];
    if (plan.countedOk) {
        for (let copy = 0; copy < factor; copy++) {
            groupAsm.push(...compileCopy(copy));
        }
        for (let copy = 0; copy < remainder; copy++) {
            remainderAsm.push(...compileCopy(copy));
        }
    } else {
        S.zpSeqCopyOffset = 0;
        bodyAsm = compileNode(vocabulary, body, target);
    }
    S.zpBaseCacheSlotsUsed -= 1 + plan.seqArrays.length;
    S.zpSeqArrays = saved.seqArrays;
    S.zpSeqPtrs = saved.seqPtrs;
    S.zpSeqCopyOffset = saved.copyOffset;
    S.zpSeqRemainder = saved.remainder;
    S.zpSeqPageY = saved.pageY;
    S.zpSeqAbsoluteY = saved.absoluteY;
    S.zpSeqIndexInc = saved.indexInc;
    S.zpSeqIndexGroupAdd = saved.groupAdd;
    S.zpForeachValue = saved.foreachValue;
    const entry: Assembly = [
        `LDA ${slot}`,
        `STA ${pointer}`,
        `LDA ${slot + 1}`,
        `STA ${pointer}+1`,
        ...plan.seqArrays.flatMap((seq) => [
            `; zp: dual cursor ${seq.name} snapshot into ${seq.pointer}`,
            `LDA ${seq.address}`,
            `STA ${seq.pointer}`,
            `LDA ${seq.address + 1}`,
            `STA ${seq.pointer}+1`,
        ]),
    ];
    const advance = (ptr: string, size: number): Assembly => {
        const done = `foreach_advance_${S.foreachLabelIndex++}`;
        return size === 1 ? [
            `INC ${ptr}`,
            `BNE ${done}`,
            `INC ${ptr}+1`,
            `${done}:`,
        ] : [
            "CLC",
            `LDA ${ptr}`,
            `ADC #${size}`,
            `STA ${ptr}`,
            `BCC ${done}`,
            `INC ${ptr}+1`,
            `${done}:`,
        ];
    };
    if (plan.countedOk) {
        const group = `foreach_counted_${id}`;
        const rem = `foreach_counted_rem_${id}`;
        const done = `foreach_counted_done_${id}`;
        const groupSegment: Assembly = [
            ...groupAsm,
            ...(plan.absoluteOk ? [
                "TYA",
                "CLC",
                `ADC #${factor * plan.elementSize}`,
                "TAY",
            ] : [
                ...zpAdvancePointerAsm(pointer, factor * plan.elementSize),
                ...plan.seqArrays.flatMap((seq) =>
                    zpAdvancePointerAsm(seq.pointer, factor * seq.elementSize)),
            ]),
        ];
        return [
            `; foreach ${iterable.sourceTxt} ${info.indexName} ${info.valueName}: dual-cursor counted form, known length ${plan.countedLength}, unrolled by ${factor}${plan.absoluteOk ? ", static absolute,Y with byte offset in Y" : `, source in ${pointer}, destination${plan.seqArrays.length > 1 ? "s" : ""} ${plan.seqArrays.map((seq) => seq.pointer).join(", ")}`}, index binder eliminated`,
            ...(plan.absoluteOk ? ["LDY #0"] : entry),
            `LDX #${groups}`,
            `BNE ${group}`,
            `JMP ${rem}`,
            `${group}:`,
            ...groupSegment,
            "DEX",
            ...(zpBranchBackProvable(groupSegment, 3)
                ? [`; zp: dual counted group tail, direct branch back`,
                    `BNE ${group}`]
                : [`BEQ ${rem}`, `JMP ${group}`]),
            `${rem}:`,
            ...remainderAsm,
            `${done}:`,
        ];
    }
    if (plan.pageOk) {
        const start = `foreach_page_${id}`;
        const full = `foreach_page_full_${id}`;
        const fullBody = `foreach_page_fullbody_${id}`;
        const partial = `foreach_page_partial_${id}`;
        const done = `foreach_page_done_${id}`;
        const materialise = !plan.fuseValue && plan.valueUsed
            && plan.valueDef !== undefined ? [
                `; zp: foreach element ${info.valueName} snapshot into its slot`,
                `LDA (${pointer}),Y`,
                `STA ${plan.valueDef.address}`,
            ] : [];
        return [
            `; foreach ${iterable.sourceTxt} ${info.indexName} ${info.valueName}: dual-cursor page streaming form, source in ${pointer}, destination${plan.seqArrays.length > 1 ? "s" : ""} ${plan.seqArrays.map((seq) => seq.pointer).join(", ")}, index binder eliminated`,
            ...entry,
            "; zp: remaining count into TOS",
            `LDA ${slot + 2}`,
            "STA TOS",
            `LDA ${slot + 3}`,
            "STA TOS+1",
            "ORA TOS",
            `BNE ${start}`,
            `JMP ${done}`,
            `${start}:`,
            "LDA TOS+1",
            `BEQ foreach_page_partial_check_${id}`,
            `JMP ${full}`,
            `foreach_page_partial_check_${id}:`,
            "LDA TOS",
            `BNE foreach_page_partial_setup_${id}`,
            `JMP ${done}`,
            `foreach_page_partial_setup_${id}:`,
            "STA NOS",
            "LDY #0",
            `${partial}:`,
            ...materialise,
            ...bodyAsm,
            "INY",
            "CPY NOS",
            `BCC ${partial}`,
            `JMP ${done}`,
            `${full}:`,
            "LDY #0",
            `${fullBody}:`,
            ...materialise,
            ...bodyAsm,
            "INY",
            `BNE ${fullBody}`,
            "DEC TOS+1",
            `INC ${pointer}+1`,
            ...plan.seqArrays.map((seq) => `INC ${seq.pointer}+1`),
            `JMP ${start}`,
            `${done}:`,
        ];
    }
    const end = foreachHiddenDef(ast, info.endName).address;
    const hiddenIndex = foreachHiddenDef(ast, info.hiddenIndexName).address;
    const start = `foreach_start_${id}`;
    const bodyLabel = `foreach_body_${id}`;
    const trampoline = `foreach_done_${id}`;
    const endLabel = `foreach_end_${id}`;
    const ret: Assembly = [
        `; foreach ${iterable.sourceTxt} ${info.indexName} ${info.valueName}: dual cursor, source in ${pointer}, destination${plan.seqArrays.length > 1 ? "s" : ""} ${plan.seqArrays.map((seq) => seq.pointer).join(", ")}${plan.indexDead ? ", index binder eliminated" : ""}`,
        ...entry,
        `LDA ${slot + 2}`,
        `STA ${end}`,
        `LDA ${slot + 3}`,
        `STA ${end + 1}`,
    ];
    for (let i = 0; i < Math.log2(plan.elementSize); i++) {
        ret.push(`ASL ${end}`, `ROL ${end + 1}`);
    }
    ret.push(
        "CLC",
        `LDA ${pointer}`,
        `ADC ${end}`,
        `STA ${end}`,
        `LDA ${pointer}+1`,
        `ADC ${end + 1}`,
        `STA ${end + 1}`,
    );
    if (!plan.indexDead) {
        ret.push("LDA #0", `STA ${hiddenIndex}`, `STA ${hiddenIndex + 1}`);
    }
    const segment: Assembly = [];
    if (!plan.indexDead) {
        segment.push(
            `LDA ${hiddenIndex}`,
            `STA ${plan.indexDef.address}`,
            `LDA ${hiddenIndex + 1}`,
            `STA ${plan.indexDef.address + 1}`,
        );
    }
    if (plan.valueDef !== undefined) {
        for (let offset = 0; offset < plan.elementSize; offset++) {
            segment.push(
                `LDY #${offset}`,
                `LDA (${pointer}),Y`,
                `STA ${plan.valueDef.address + offset}`,
            );
        }
    }
    segment.push(...bodyAsm);
    segment.push(...advance(pointer, plan.elementSize));
    for (const seq of plan.seqArrays) {
        segment.push(...advance(seq.pointer, seq.elementSize));
    }
    if (!plan.indexDead) {
        const indexDone = `foreach_index_${id}`;
        segment.push(
            `INC ${hiddenIndex}`,
            `BNE ${indexDone}`,
            `INC ${hiddenIndex + 1}`,
            `${indexDone}:`,
        );
    }
    const tailTest = zpCursorTailTestAsm(pointer, end, bodyLabel,
        `foreach_tail_done_${id}`, segment);
    ret.push(
        `${start}:`,
        `LDA ${pointer}+1`,
        `CMP ${end + 1}`,
        `BCC ${bodyLabel}`,
        `BNE ${trampoline}`,
        `LDA ${pointer}`,
        `CMP ${end}`,
        `BCC ${bodyLabel}`,
        `${trampoline}:`,
        `JMP ${endLabel}`,
        `${bodyLabel}:`,
        ...segment,
        ...(tailTest ?? [`JMP ${start}`]),
        `${endLabel}:`,
    );
    return ret;
}

export function compileForeachZpFast(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    const info = ast.foreachInfo!;
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    if (iterable.type !== "word" || info.iterableType === "string") return undefined;
    if (info.elementType !== "byte" && info.elementType !== "sbyte" && info.elementType !== "number"
        && info.elementType !== "snumber"
        && !zpIsStructType(info.elementType)) return undefined;
    if (S.zpBaseCacheSlotsUsed >= ZP_BASE_CACHE_SLOTS) return undefined;
    let forbidden = false;
    const scan = (token: Token) => {
        if (token.type === "asm" || token.type === "ref_block"
            || token.type === "__prin") forbidden = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (zpIsFunctionCall(token)) forbidden = true;
        }
        for (const child of token.childs) scan(child);
    };
    scan(body);
    if (forbidden) return undefined;
    const varDef = getWordDefinition(iterable.context, iterable.txt);
    if (varDef === undefined || varDef.type !== "value" || varDef.address < 0) return undefined;
    const slot = varDef.address;
    // Counted form: known length <= 255 and a body that compiles
    // statement by statement in the register path (nothing that
    // clobbers X). With an index binder X counts up and CPX #len
    // replaces the end-pointer comparison; without one X counts
    // down. The cursor snapshot semantics are unchanged.
    const iterableDef = zpValueDef(iterable);
    const knownLength = iterableDef !== undefined && !S.zpUnknownLengths.has(iterableDef.token)
        ? S.zpKnownLengths.get(iterableDef.token) : undefined;
    // Dual-cursor form first: a second array accessed at the
    // index binder gets its own cursor (page streaming shape
    // included), which beats both the counted form with an
    // index binder (factor one, address recomputed per
    // element) and the single-cursor scan below.
    const dualPlan = zpIsStructType(info.elementType)
        ? undefined : zpForeachDualPlan(ast, knownLength);
    if (dualPlan !== undefined) {
        return compileForeachDualZp(vocabulary, ast, target, slot, dualPlan);
    }
    if (knownLength !== undefined && knownLength <= 255 && S.zpXIndex === undefined) {
        const indexDef0 = foreachBinderDef(ast, info.indexName);
        const valueDef0 = foreachBinderDef(ast, info.valueName);
        const elementSize0 = foreachElementSize(ast, info);
        let countedOk = true;
        for (const statement of body.childs) {
            if (statement.type === "inc" || statement.type === "dec") {
                if (indexDef0 !== undefined
                    && statement.childs[0]?.txt === info.indexName) countedOk = false;
                continue;
            }
            if (statement.type !== "set_word" && statement.type !== "poke"
                && statement.type !== "change") countedOk = false;
            else if (!zpStatementZpCompilable(statement)) countedOk = false;
            if (statement.type === "set_word" && info.indexName !== undefined
                && statement.txt === info.indexName) countedOk = false;
        }
        if (countedOk && indexDef0 !== undefined) {
            const scanShare = (token: Token) => {
                if (token.type === "word" && token.txt !== info.indexName) {
                    const scalar = zpWideScalarVariable(token);
                    if (scalar !== undefined && scalar.address < indexDef0.address + 2
                        && indexDef0.address < scalar.address + scalar.size) countedOk = false;
                    const array = zpArrayVariable(token);
                    if (array !== undefined && array.address === indexDef0.address) countedOk = false;
                }
                if (token.type === "poke" && token.childs.length === 2
                    && zpConstantLiteral(token.childs[0]) === indexDef0.address) countedOk = false;
                for (const child of token.childs) scanShare(child);
            };
            scanShare(body);
        }
        if (countedOk) {
            const pointer0 = `ZPC${S.zpBaseCacheSlotsUsed}`;
            const id0 = S.foreachLabelIndex++;
            const start0 = `foreach_start_${id0}`;
            const end0 = `foreach_end_${id0}`;
            // Unrolled counted foreach without an index binder:
            // X counts the remaining elements down, each copy
            // reads its element at cursor+copy*elementSize, and
            // the cursor advances once per group. The remainder
            // keeps the one-element form. With an index binder
            // the plain counted form stays: body reads of the
            // index compile to TXA, which would need the copy
            // offset added at every read.
            const factor0 = indexDef0 === undefined
                ? knownLength >= 16 ? 8 : knownLength >= 8 ? 4 : 1 : 1;
            if (factor0 > 1) {
                // Known length means the group count and the
                // remainder are compile-time constants: X
                // counts groups down with DEX and the remainder
                // elements compile straight-line after the last
                // group, no remainder loop at all.
                const groups0 = Math.floor(knownLength / factor0);
                const remainder0 = knownLength % factor0;
                const retU: Assembly = [
                    `; foreach ${iterable.sourceTxt} _ ${info.valueName}: group countdown in X unrolled by ${factor0}, known length ${knownLength}, cursor in ${pointer0}`,
                    `LDA ${slot}`,
                    `STA ${pointer0}`,
                    `LDA ${slot + 1}`,
                    `STA ${pointer0}+1`,
                    `LDX #${groups0}`,
                    `${start0}:`,
                ];
                const valueCopy = (copy: number): Assembly => {
                    if (valueDef0 === undefined) return [];
                    const asm: Assembly = [];
                    for (let offset = 0; offset < elementSize0; offset++) {
                        asm.push(`LDY #${copy * elementSize0 + offset}`,
                            `LDA (${pointer0}),Y`,
                            `STA ${valueDef0.address + offset}`);
                    }
                    return asm;
                };
                S.zpBaseCacheSlotsUsed++;
                const groupSegment: Assembly = [];
                for (let copy = 0; copy < factor0; copy++) {
                    groupSegment.push(...valueCopy(copy));
                    groupSegment.push(...compileNode(vocabulary, body, target));
                }
                groupSegment.push(
                    ...zpAdvancePointerAsm(pointer0, factor0 * elementSize0));
                retU.push(
                    ...groupSegment,
                    "DEX",
                    ...(zpBranchBackProvable(groupSegment, 3)
                        ? [`; zp: counted group tail, direct branch back`,
                            `BNE ${start0}`]
                        : [`BEQ foreach_rem_${id0}`, `JMP ${start0}`]),
                    `foreach_rem_${id0}:`,
                );
                for (let copy = 0; copy < remainder0; copy++) {
                    retU.push(...valueCopy(copy));
                    retU.push(...compileNode(vocabulary, body, target));
                }
                retU.push(`${end0}:`);
                S.zpBaseCacheSlotsUsed--;
                return retU;
            }
            const ret0: Assembly = [
                `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: counted in X, known length ${knownLength}, cursor in ${pointer0}`,
                `LDA ${slot}`,
                `STA ${pointer0}`,
                `LDA ${slot + 1}`,
                `STA ${pointer0}+1`,
            ];
            const body0 = `foreach_body_${id0}`;
            const segment: Assembly = [];
            if (indexDef0 !== undefined) {
                segment.push(
                    "TXA", `STA ${indexDef0.address}`,
                    "LDA #0", `STA ${indexDef0.address + 1}`);
            }
            if (valueDef0 !== undefined) {
                for (let offset = 0; offset < elementSize0; offset++) {
                    segment.push(`LDY #${offset}`, `LDA (${pointer0}),Y`,
                        `STA ${valueDef0.address + offset}`);
                }
            }
            S.zpBaseCacheSlotsUsed++;
            if (indexDef0 !== undefined) {
                S.zpXIndex = { address: indexDef0.address, name: info.indexName! };
            }
            segment.push(...compileNode(vocabulary, body, target));
            S.zpXIndex = undefined;
            S.zpBaseCacheSlotsUsed--;
            const advanceDone0 = `foreach_advance_${id0}`;
            if (elementSize0 === 1) {
                segment.push(`INC ${pointer0}`, `BNE ${advanceDone0}`,
                    `INC ${pointer0}+1`, `${advanceDone0}:`);
            } else {
                segment.push("CLC", `LDA ${pointer0}`, `ADC #${elementSize0}`,
                    `STA ${pointer0}`, `BCC ${advanceDone0}`,
                    `INC ${pointer0}+1`, `${advanceDone0}:`);
            }
            if (indexDef0 !== undefined) {
                // Tail test INX/CPX/BCC straight back to the
                // body when the segment provably fits the
                // branch range; the entry test runs once.
                // Otherwise the head test plus JMP start form,
                // whose branches only skip a JMP and so work
                // at any body size.
                if (zpBranchBackProvable(segment, 5)) {
                    const entry0 = `foreach_entry_${id0}`;
                    ret0.push("LDX #0", `CPX #${knownLength}`,
                        `BCC ${entry0}`, `JMP ${end0}`, `${entry0}:`,
                        `${body0}:`, ...segment,
                        "; zp: counted tail test, direct branch back",
                        "INX", `CPX #${knownLength}`, `BCC ${body0}`);
                } else {
                    ret0.push("LDX #0", `${start0}:`, `CPX #${knownLength}`,
                        `BCC ${body0}`, `JMP ${end0}`, `${body0}:`,
                        ...segment, "INX", `JMP ${start0}`);
                }
            } else if (zpBranchBackProvable(segment, 3)) {
                ret0.push(`LDX #${knownLength}`, `BNE ${body0}`,
                    `JMP ${end0}`, `${body0}:`, `${start0}:`,
                    ...segment,
                    "; zp: counted tail, direct branch back",
                    "DEX", `BNE ${start0}`);
            } else {
                ret0.push(`LDX #${knownLength}`, `BNE ${body0}`,
                    `JMP ${end0}`, `${body0}:`, `${start0}:`,
                    ...segment, "DEX", `BEQ ${end0}`, `JMP ${start0}`);
            }
            ret0.push(`${end0}:`);
            return ret0;
        }
    }
    const end = foreachHiddenDef(ast, info.endName).address;
    const hiddenIndex = foreachHiddenDef(ast, info.hiddenIndexName).address;
    const indexDef = foreachBinderDef(ast, info.indexName);
    const valueDef = foreachBinderDef(ast, info.valueName);
    const elementSize = foreachElementSize(ast, info);
    const pointer = `ZPC${S.zpBaseCacheSlotsUsed}`;
    const id = S.foreachLabelIndex++;
    const start = `foreach_start_${id}`;
    const bodyLabel = `foreach_body_${id}`;
    const trampoline = `foreach_done_${id}`;
    const endLabel = `foreach_end_${id}`;
    const ret: Assembly = [
        `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: zp cursor in ${pointer}`,
        `LDA ${slot}`,
        `STA ${pointer}`,
        `LDA ${slot + 1}`,
        `STA ${pointer}+1`,
        `LDA ${slot + 2}`,
        `STA ${end}`,
        `LDA ${slot + 3}`,
        `STA ${end + 1}`,
    ];
    for (let i = 0; i < Math.log2(elementSize); i++) {
        ret.push(`ASL ${end}`, `ROL ${end + 1}`);
    }
    ret.push(
        "CLC",
        `LDA ${pointer}`,
        `ADC ${end}`,
        `STA ${end}`,
        `LDA ${pointer}+1`,
        `ADC ${end + 1}`,
        `STA ${end + 1}`,
    );
    if (indexDef !== undefined) {
        ret.push("LDA #0", `STA ${hiddenIndex}`, `STA ${hiddenIndex + 1}`);
    }
    const segment: Assembly = [];
    if (indexDef !== undefined) {
        segment.push(
            `LDA ${hiddenIndex}`,
            `STA ${indexDef.address}`,
            `LDA ${hiddenIndex + 1}`,
            `STA ${indexDef.address + 1}`,
        );
    }
    if (valueDef !== undefined) {
        for (let offset = 0; offset < elementSize; offset++) {
            segment.push(
                `LDY #${offset}`,
                `LDA (${pointer}),Y`,
                `STA ${valueDef.address + offset}`,
            );
        }
    }
    S.zpBaseCacheSlotsUsed++;
    segment.push(...compileNode(vocabulary, body, target));
    S.zpBaseCacheSlotsUsed--;
    if (elementSize === 1) {
        const advanceDone = `foreach_advance_${id}`;
        segment.push(
            `INC ${pointer}`,
            `BNE ${advanceDone}`,
            `INC ${pointer}+1`,
            `${advanceDone}:`,
        );
    } else {
        const advanceDone = `foreach_advance_${id}`;
        segment.push(
            "CLC",
            `LDA ${pointer}`,
            `ADC #${elementSize}`,
            `STA ${pointer}`,
            `BCC ${advanceDone}`,
            `INC ${pointer}+1`,
            `${advanceDone}:`,
        );
    }
    if (indexDef !== undefined) {
        const indexDone = `foreach_index_${id}`;
        segment.push(
            `INC ${hiddenIndex}`,
            `BNE ${indexDone}`,
            `INC ${hiddenIndex + 1}`,
            `${indexDone}:`,
        );
    }
    const tailTest = zpCursorTailTestAsm(pointer, end, bodyLabel,
        `foreach_tail_done_${id}`, segment);
    ret.push(
        `${start}:`,
        `LDA ${pointer}+1`,
        `CMP ${end + 1}`,
        `BCC ${bodyLabel}`,
        `BNE ${trampoline}`,
        `LDA ${pointer}`,
        `CMP ${end}`,
        `BCC ${bodyLabel}`,
        `${trampoline}:`,
        `JMP ${endLabel}`,
        `${bodyLabel}:`,
        ...segment,
        ...(tailTest ?? [`JMP ${start}`]),
        `${endLabel}:`,
    );
    return ret;
}

// Lean foreach over a rom-array: the table address and
// length are compile-time facts when the variable is a
// static rom-array (the usual declaration), so the scan is
// an index in RAM and absolute,X reads of the table, with
// no cursor/end slots -- on the VCS those slots alone would
// exhaust the absolute area. A rom-array that escaped (alias,
// parameter, print) snapshots its pair on the hardware
// stack instead, preserving the snapshot semantics: the
// scan reads the table the variable held at entry even if
// the body reassigns it. A body containing return never
// reaches here (preprocessForeach keeps the classic scan
// for it, hidden slots included).
export function compileForeachRom(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    const info = ast.foreachInfo!;
    if (!isRomArrayType(info.iterableType)) return undefined;
    const body = ast.childs[3];
    const bodyHasReturn = (t: Token): boolean =>
        t.type === "return"
        || (t.type !== "ref_block" && t.type !== "word_block"
            && t.childs.some(bodyHasReturn));
    if (bodyHasReturn(body)) return undefined;
    const iterable = ast.childs[0];
    const varDef = getWordDefinition(iterable.context, iterable.txt);
    if (varDef === undefined || varDef.type !== "value" || varDef.address < 0) {
        return undefined;
    }
    const slot = varDef.address;
    const hiddenIndexDef = foreachHiddenDef(ast, info.hiddenIndexName);
    if (hiddenIndexDef.simOnly) {
        return compileForeachRomStack(vocabulary, ast, target);
    }
    const hiddenIndex = hiddenIndexDef.address;
    const indexDef = foreachBinderDef(ast, info.indexName);
    const valueDef = foreachBinderDef(ast, info.valueName);
    const staticEntry = S.zpRegistersEnabled
        ? S.zpStaticByDef.get(varDef.token) : undefined;
    const id = S.foreachLabelIndex++;
    const start = `foreach_rom_start_${id}`;
    const endLabel = `foreach_rom_end_${id}`;
    const ret: Assembly = [
        `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: rom-array scan, index in RAM only`,
        "LDA #0",
        `STA ${hiddenIndex}`,
        `STA ${hiddenIndex + 1}`,
    ];
    if (staticEntry === undefined || !staticEntry.rom) {
        // Snapshot length then address on the hardware stack
        // (address low on top): [addrLo addrHi lenLo lenHi].
        ret.push(
            `LDA ${slot + 3}`, "PHA",
            `LDA ${slot + 2}`, "PHA",
            `LDA ${slot + 1}`, "PHA",
            `LDA ${slot}`, "PHA",
        );
    }
    ret.push(`${start}:`);
    if (staticEntry !== undefined && staticEntry.rom) {
        // Index < length, both compile-time bounded. The
        // end jump goes through a trampoline: the body can
        // be far larger than a branch reach.
        ret.push(
            `LDA ${hiddenIndex + 1}`,
            `CMP #>${staticEntry.length}`,
            `BCC foreach_rom_body_${id}`,
            `BNE foreach_rom_done_${id}`,
            `LDA ${hiddenIndex}`,
            `CMP #<${staticEntry.length}`,
            `BCS foreach_rom_done_${id}`,
            `JMP foreach_rom_body_${id}`,
            `foreach_rom_done_${id}:`,
            `JMP ${endLabel}`,
            `foreach_rom_body_${id}:`,
        );
    } else {
        ret.push(
            "TSX",
            `LDA ${hiddenIndex + 1}`,
            "CMP $0104,X",
            `BCC foreach_rom_body_${id}`,
            `BNE foreach_rom_done_${id}`,
            `LDA ${hiddenIndex}`,
            "CMP $0103,X",
            `BCS foreach_rom_done_${id}`,
            `JMP foreach_rom_body_${id}`,
            `foreach_rom_done_${id}:`,
            `JMP ${endLabel}`,
            `foreach_rom_body_${id}:`,
        );
    }
    if (indexDef !== undefined) {
        ret.push(
            `LDA ${hiddenIndex}`,
            `STA ${indexDef.address}`,
            `LDA ${hiddenIndex + 1}`,
            `STA ${indexDef.address + 1}`,
        );
    }
    if (valueDef !== undefined) {
        if (staticEntry !== undefined && staticEntry.rom
            && staticEntry.length <= 256) {
            ret.push(
                `LDX ${hiddenIndex}`,
                `LDA ${staticEntry.label},X`,
                `STA ${valueDef.address}`,
            );
        } else if (staticEntry !== undefined && staticEntry.rom) {
            ret.push(
                "CLC",
                `LDA #<${staticEntry.label}`,
                `ADC ${hiddenIndex}`,
                "STA TOS",
                `LDA #>${staticEntry.label}`,
                `ADC ${hiddenIndex + 1}`,
                "STA TOS+1",
                "LDY #0",
                "LDA (TOS),Y",
                `STA ${valueDef.address}`,
            );
        } else {
            ret.push(
                "TSX",
                "CLC",
                "LDA $0101,X",
                `ADC ${hiddenIndex}`,
                "STA TOS",
                "LDA $0102,X",
                `ADC ${hiddenIndex + 1}`,
                "STA TOS+1",
                "LDY #0",
                "LDA (TOS),Y",
                `STA ${valueDef.address}`,
            );
        }
    }
    ret.push(...compileNode(vocabulary, body, target));
    const advanceDone = `foreach_rom_advance_${id}`;
    ret.push(
        `INC ${hiddenIndex}`,
        `BNE ${advanceDone}`,
        `INC ${hiddenIndex + 1}`,
        `${advanceDone}:`,
        `JMP ${start}`,
        `${endLabel}:`,
    );
    if (staticEntry === undefined || !staticEntry.rom) {
        ret.push("PLA", "PLA", "PLA", "PLA");
    }
    return ret;
}

// VCS form of the rom-array scan: even the hidden index
// claims no RAM slot, because the absolute area is 16 bytes
// and a game already spends most of it on its state. The
// scan state lives on the hardware stack instead --
// remaining count on top, then the snapshot address and
// length for a rom-array that escaped -- and the index
// binder is derived as length - remaining each iteration.
// The body must keep the hardware stack balanced, which
// compiled code does; a body containing return never
// reaches here (preprocessForeach keeps the classic scan).
export function compileForeachRomStack(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    const info = ast.foreachInfo!;
    const body = ast.childs[3];
    const iterable = ast.childs[0];
    const varDef = getWordDefinition(iterable.context, iterable.txt);
    if (varDef === undefined || varDef.type !== "value" || varDef.address < 0) {
        return undefined;
    }
    const slot = varDef.address;
    const indexDef = foreachBinderDef(ast, info.indexName);
    const valueDef = foreachBinderDef(ast, info.valueName);
    const staticEntry = S.zpRegistersEnabled
        ? S.zpStaticByDef.get(varDef.token) : undefined;
    const isStatic = staticEntry !== undefined && staticEntry.rom;
    const id = S.foreachLabelIndex++;
    const start = `foreach_rom_start_${id}`;
    const bodyLabel = `foreach_rom_body_${id}`;
    const endLabel = `foreach_rom_end_${id}`;
    const ret: Assembly = [
        `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: rom-array scan, state on the hardware stack`,
    ];
    if (isStatic) {
        // Push remaining = length (high, then low on top).
        ret.push(
            `LDA #>${staticEntry.length}`, "PHA",
            `LDA #<${staticEntry.length}`, "PHA",
        );
    } else {
        // Push length, address, remaining = length: stack
        // top is remaining low, then remaining high, address
        // low/high, length low/high.
        ret.push(
            `LDA ${slot + 3}`, "PHA",
            `LDA ${slot + 2}`, "PHA",
            `LDA ${slot + 1}`, "PHA",
            `LDA ${slot}`, "PHA",
            `LDA ${slot + 3}`, "PHA",
            `LDA ${slot + 2}`, "PHA",
        );
    }
    ret.push(
        `${start}:`,
        "TSX",
        "LDA $0101,X",
        "ORA $0102,X",
        `BNE ${bodyLabel}`,
        `JMP ${endLabel}`,
        `${bodyLabel}:`,
    );
    // Index = length - remaining, into NOS (and the binder).
    if (isStatic) {
        ret.push(
            "TSX",
            "SEC",
            `LDA #<${staticEntry.length}`,
            "SBC $0101,X",
            "STA NOS",
            `LDA #>${staticEntry.length}`,
            "SBC $0102,X",
            "STA NOS+1",
        );
    } else {
        ret.push(
            "TSX",
            "SEC",
            "LDA $0105,X",
            "SBC $0101,X",
            "STA NOS",
            "LDA $0106,X",
            "SBC $0102,X",
            "STA NOS+1",
        );
    }
    if (indexDef !== undefined) {
        ret.push(
            "LDA NOS",
            `STA ${indexDef.address}`,
            "LDA NOS+1",
            `STA ${indexDef.address + 1}`,
        );
    }
    if (valueDef !== undefined) {
        if (isStatic && staticEntry.length <= 256) {
            ret.push(
                "LDX NOS",
                `LDA ${staticEntry.label},X`,
                `STA ${valueDef.address}`,
            );
        } else if (isStatic) {
            ret.push(
                "CLC",
                `LDA #<${staticEntry.label}`,
                "ADC NOS",
                "STA TOS",
                `LDA #>${staticEntry.label}`,
                "ADC NOS+1",
                "STA TOS+1",
                "LDY #0",
                "LDA (TOS),Y",
                `STA ${valueDef.address}`,
            );
        } else {
            ret.push(
                "TSX",
                "LDA $0103,X",
                "STA TOS",
                "LDA $0104,X",
                "STA TOS+1",
                "LDY #0",
                "LDA (TOS),Y",
                `STA ${valueDef.address}`,
            );
        }
    }
    ret.push(...compileNode(vocabulary, body, target));
    // Advance: address++ (escaped form), remaining--.
    if (!isStatic) {
        ret.push(
            "TSX",
            `INC $0103,X`,
            `BNE foreach_rom_advance_${id}`,
            `INC $0104,X`,
            `foreach_rom_advance_${id}:`,
        );
    }
    ret.push(
        "TSX",
        "LDA $0101,X",
        `BNE foreach_rom_decrement_${id}`,
        "DEC $0102,X",
        `foreach_rom_decrement_${id}:`,
        "DEC $0101,X",
        `JMP ${start}`,
        `${endLabel}:`,
        "PLA", "PLA",
    );
    if (!isStatic) ret.push("PLA", "PLA", "PLA", "PLA");
    return ret;
}

export function compileForeach(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    if (!is6502Target(target)) {
        logError(ast.loc, `foreach is not implemented for target '${target}' yet`);
        exit();
    }
    const info = ast.foreachInfo;
    if (info === undefined) {
        logError(ast.loc, `foreach was not preprocessed, compiler error`);
        exit();
    }
    const rom = compileForeachRom(vocabulary, ast, target);
    if (rom !== undefined) return rom;
    if (S.zpRegistersEnabled) {
        const fast = compileForeachZpFast(vocabulary, ast, target);
        if (fast !== undefined) return fast;
        recordZpFallback(ast);
    }
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    const cursor = foreachHiddenDef(ast, info.cursorName).address;
    const end = foreachHiddenDef(ast, info.endName).address;
    const hiddenIndex = foreachHiddenDef(ast, info.hiddenIndexName).address;
    const indexDef = foreachBinderDef(ast, info.indexName);
    const valueDef = foreachBinderDef(ast, info.valueName);
    const elementSize = foreachElementSize(ast, info);
    const id = S.foreachLabelIndex++;
    const start = `foreach_start_${id}`;
    const bodyLabel = `foreach_body_${id}`;
    const trampoline = `foreach_done_${id}`;
    const endLabel = `foreach_end_${id}`;

    const ret: Assembly = [
        `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: sequential cursor scan`,
    ];

    // Snapshot the iterable pair into cursor/end. A
    // variable reads its slot and a string literal its
    // table entry, as before; any other expression is
    // evaluated once here and its address+length pair
    // popped into cursor/end, so the scan is the same
    // sequential cursor whatever produced the pair.
    const iterableDef = iterable.type === "word" && iterable.childs.length === 0
        ? getWordDefinition(iterable.context, iterable.txt) : undefined;
    if (iterableDef !== undefined && iterableDef.type === "value") {
        const varDef = getWordDefinition(iterable.context, iterable.txt);
        if (varDef === undefined || varDef.type !== "value" || varDef.address < 0) {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' has no fixed slot, compiler error`);
            exit();
        }
        const slot = varDef.address;
        ret.push(
            `LDA ${slot}`,
            `STA ${cursor}`,
            `LDA ${slot + 1}`,
            `STA ${cursor + 1}`,
            `LDA ${slot + 2}`,
            `STA ${end}`,
            `LDA ${slot + 3}`,
            `STA ${end + 1}`,
        );
        for (let i = 0; i < Math.log2(elementSize); i++) {
            ret.push(`ASL ${end}`, `ROL ${end + 1}`);
        }
        ret.push(
            "CLC",
            `LDA ${cursor}`,
            `ADC ${end}`,
            `STA ${end}`,
            `LDA ${cursor + 1}`,
            `ADC ${end + 1}`,
            `STA ${end + 1}`,
        );
    } else if (iterable.type === "literal"
        && iterable.internalValueType === "string") {
        // String literal: cursor at the string table entry, end
        // one past the last character.
        const labelIndex = S.stringTable.length;
        S.stringTable.push(iterable.txt);
        ret.push(
            `LDA #<str${labelIndex}`,
            `STA ${cursor}`,
            `LDA #>str${labelIndex}`,
            `STA ${cursor + 1}`,
            "CLC",
            `LDA ${cursor}`,
            `ADC #${iterable.txt.length & 255}`,
            `STA ${end}`,
            `LDA ${cursor + 1}`,
            `ADC #${(iterable.txt.length >> 8) & 255}`,
            `STA ${end + 1}`,
        );
    } else {
        // Generic expression: evaluate it once, then pop
        // the pair (address on top, length below it, the
        // classic pair shape) into cursor/end.
        ret.push(...compileNode(vocabulary, iterable, target));
        ret.push(
            "JSR POP16",
            "LDA STACKACCESS",
            `STA ${cursor}`,
            "LDA STACKACCESS+1",
            `STA ${cursor + 1}`,
            "JSR POP16",
            "LDA STACKACCESS",
            `STA ${end}`,
            "LDA STACKACCESS+1",
            `STA ${end + 1}`,
        );
        for (let i = 0; i < Math.log2(elementSize); i++) {
            ret.push(`ASL ${end}`, `ROL ${end + 1}`);
        }
        ret.push(
            "CLC",
            `LDA ${cursor}`,
            `ADC ${end}`,
            `STA ${end}`,
            `LDA ${cursor + 1}`,
            `ADC ${end + 1}`,
            `STA ${end + 1}`,
        );
    }
    if (indexDef !== undefined) {
        ret.push(
            "LDA #0",
            `STA ${hiddenIndex}`,
            `STA ${hiddenIndex + 1}`,
        );
    }

    // Unsigned cursor < end test, trampolined because the body
    // can exceed the 6502 branch range.
    ret.push(
        `${start}:`,
        `LDA ${cursor + 1}`,
        `CMP ${end + 1}`,
        `BCC ${bodyLabel}`,
        `BNE ${trampoline}`,
        `LDA ${cursor}`,
        `CMP ${end}`,
        `BCC ${bodyLabel}`,
        `${trampoline}:`,
        `JMP ${endLabel}`,
        `${bodyLabel}:`,
    );

    if (indexDef !== undefined) {
        ret.push(
            `LDA ${hiddenIndex}`,
            `STA ${indexDef.address}`,
            `LDA ${hiddenIndex + 1}`,
            `STA ${indexDef.address + 1}`,
        );
    }
    if (valueDef !== undefined) {
        if (info.iterableType === "string") {
            // The element is a one-character string, copied into
            // fresh arena space so later iterations cannot
            // overwrite a value the body kept.
            const heapDone = `foreach_heap_${id}`;
            ret.push(
                `LDA ${cursor}`,
                "STA TOS",
                `LDA ${cursor + 1}`,
                "STA TOS+1",
                "LDY #0",
                "LDA (TOS),Y",
                "PHA",
                "LDA HEAPTOP",
                `STA ${valueDef.address}`,
                "STA TOS",
                "LDA HEAPTOP+1",
                `STA ${valueDef.address + 1}`,
                "STA TOS+1",
                "LDA #1",
                `STA ${valueDef.address + 2}`,
                "LDA #0",
                `STA ${valueDef.address + 3}`,
                "PLA",
                "LDY #0",
                "STA (TOS),Y",
                "INC HEAPTOP",
                `BNE ${heapDone}`,
                "INC HEAPTOP+1",
                `${heapDone}:`,
            );
        } else {
            ret.push(
                `LDA ${cursor}`,
                "STA TOS",
                `LDA ${cursor + 1}`,
                "STA TOS+1",
            );
            for (let offset = 0; offset < elementSize; offset++) {
                ret.push(
                    `LDY #${offset}`,
                    "LDA (TOS),Y",
                    `STA ${valueDef.address + offset}`,
                );
            }
        }
    }

    ret.push(...compileNode(vocabulary, body, target));

    const advanceDone = `foreach_advance_${id}`;
    ret.push(
        "CLC",
        `LDA ${cursor}`,
        `ADC #${elementSize}`,
        `STA ${cursor}`,
        `BCC ${advanceDone}`,
        `INC ${cursor + 1}`,
        `${advanceDone}:`,
    );
    if (indexDef !== undefined) {
        const indexDone = `foreach_index_${id}`;
        ret.push(
            `INC ${hiddenIndex}`,
            `BNE ${indexDone}`,
            `INC ${hiddenIndex + 1}`,
            `${indexDone}:`,
        );
    }
    ret.push(
        `JMP ${start}`,
        `${endLabel}:`,
    );
    return ret;
}

// ------------------------------------------------------------------
// Allocation analysis report (--alloc-report)
//
// Whole-program analysis: which variables can share one
// address because their lifetimes never overlap? The
// absolute slot repack in cazz.ts acts on it for every
// 6502 program (shared slots are the actual addresses,
// not a proposal), and allocateHotVariables() below
// additionally moves hot shared slots into the zero-page
// pool. Recursion is out of scope for sharing (cyclic
// roots are excluded), so a local's lifetime is the
// activation of its context. Two variables interfere when their contexts can be active
// at the same time:
//
//   - globals (main context) are always live, they interfere with
//     everything;
//   - a function context interferes with itself, with every caller
//     (transitively) and with every callee (transitively);
//   - a nested block context inherits the activation of the function
//     or main context that contains it;
//   - sibling functions, neither of which can reach the other in the
//     call graph, never coexist and may share.
//
// Conservative rules, chosen so the analysis never proposes a sharing
// that could corrupt data at runtime:
//   - only scalar number/byte/bool variables are shareable; arrays,
//     strings, structs, addr and word slots hold pointers or heap
//     data and are excluded;
//   - a variable whose address escapes (!addr, reference from a word
//     block, reference from inline asm) is excluded;
//   - a context containing inline asm makes its variables
//     non-shareable: asm can touch fixed addresses the analysis
//     cannot see;
//   - a function referenced as a value (word block, asm) may be
//     called from anywhere: it interferes with every context;
//   - macro contexts run at compile time, not runtime: their
//     variables are listed separately and excluded from the totals;
//   - naked contexts hold only signature parameters, never
//     allocated a slot: excluded from the inventory entirely;
//   - unreachable functions and call-graph cycles (recursion) are
//     reported and their variables are not proposed for sharing.
//
// The packing is greedy by decreasing size. With
// --zp-registers, allocateHotVariables() below acts on
// this analysis too: shared slots containing hot variables first,
// then hot global scalars by score, into the 19-byte pool
// ($94..$9F plus $AB..$B1). Parameter slots of functions called
// from a loop are hot by call-score propagation and compete as
// shared-slot candidates like any other local.
// Expression temporaries are limited to R0..R6 so the pool is never
// clobbered by expression evaluation. A hot variable keeps its
// identity in VarDefinitionValue.address, simply moved into zero
// page before code generation, so every classic template that
// touches it (load, store, inc) addresses the zero-page slot too.
// ------------------------------------------------------------------

export type AllocVar = {
    name: string,
    def: VarDefinitionValue,
    context: Context,
    contextLabel: string,
    rootLabel: string,
    typeLabel: string,
    size: number,
    address: number,
    isGlobal: boolean,
    isParameter: boolean,
    shareable: boolean,
    reason: string,
    hotScore: number,
    slot: number,
    zpEligible: boolean,
    zpReason: string,
    zpAddress: number,
};

export type AllocSlot = { size: number, vars: AllocVar[] };
export type AllocAnalysis = {
    vars: AllocVar[],
    slots: AllocSlot[],
    slotOffsets: number[],
    lines: string[],
    // Rebuild the report lines from current def.address
    // values (the absolute repack moves variables after
    // the analysis ran on provisional addresses).
    rebuildLines: () => string[],
    currentVarBytes: number,
    sharedVarBytes: number,
    functionSlotBytes: number,
};

export function analyzeAllocation(ast: Token, target: Target, buildReport = true): AllocAnalysis {
    // ---- collect contexts and name them --------------------------
    const contexts: Context[] = [];
    const contextSeen = new Set<Context>();
    const contextLabel = new Map<Context, string>();
    // root: the main context, or the function context whose
    // activation contains this context (nested blocks inherit it).
    const contextRoot = new Map<Context, Context>();
    const functionContexts = new Map<Context, { name: string, def: VarDefinitionFunction }>();
    const macroContexts = new Set<Context>();
    const nakedContexts = new Set<Context>();

    const collectContexts = (token: Token) => {
        if (token.context !== undefined && !contextSeen.has(token.context)) {
            contextSeen.add(token.context);
            contexts.push(token.context);
        }
        for (const child of token.childs) collectContexts(child);
    };
    collectContexts(ast);

    // Function definitions: each signature owns the context of its
    // ref_block body.
    for (const context of contexts) {
        for (const [name, def] of Object.entries(context.varsDefinition)) {
            if (def.type !== "function") continue;
            for (const signature of def.signatures) {
                const body = signature.token.childs[0];
                if (body?.context !== undefined) {
                    functionContexts.set(body.context, { name, def });
                    if (isMacroSignature(signature)) macroContexts.add(body.context);
                    if (def.naked) nakedContexts.add(body.context);
                }
            }
        }
    }

    const labelOf = (context: Context): string => {
        const known = contextLabel.get(context);
        if (known !== undefined) return known;
        let label: string;
        const fn = functionContexts.get(context);
        if (context.parent === undefined) {
            label = "main";
        } else if (fn !== undefined) {
            label = fn.name;
        } else {
            const element = context.element;
            const where = element !== undefined
                ? `${element.type}@${element.loc.filename.split("/").pop()}:${element.loc.row}`
                : "block";
            label = where;
        }
        contextLabel.set(context, label);
        return label;
    };

    const rootOf = (context: Context): Context => {
        const known = contextRoot.get(context);
        if (known !== undefined) return known;
        let root: Context;
        if (context.parent === undefined || functionContexts.has(context)) {
            root = context;
        } else {
            root = rootOf(context.parent);
        }
        contextRoot.set(context, root);
        return root;
    };

    const mainContext = contexts.find(c => c.parent === undefined);

    // ---- call graph between roots --------------------------------
    // Edge callerRoot -> calleeRoot for every direct call to a
    // non-macro user function. The caller root is the nearest
    // enclosing function context of the call token, else main.
    const callEdges = new Map<Context, Set<Context>>();
    // Call sites with their lexical loop depth, for the hot
    // score propagation to callee parameters below.
    const callSites: Array<{ caller: Context, callee: Context, depth: number }> = [];
    const indirectFunctions = new Set<Context>();
    const escapedDefs = new Set<VarDefinitionValue>();
    const asmRoots = new Set<Context>();
    const hotScore = new Map<VarDefinitionValue, number>();

    const addEdge = (from: Context, to: Context) => {
        if (!callEdges.has(from)) callEdges.set(from, new Set());
        callEdges.get(from)!.add(to);
    };

    const enclosingRoot = (token: Token): Context => {
        let current: Token | undefined = token;
        while (current !== undefined) {
            if (current.type === "ref_block" && current.context !== undefined
                && functionContexts.has(current.context)) {
                return current.context;
            }
            current = current.parent;
        }
        return mainContext!;
    };

    const scanTokens = (token: Token, loopDepth: number) => {
        if (token.simBody) return;
        const depth = token.type === "while" ? loopDepth + 1 : loopDepth;

        if (token.type === "asm") {
            asmRoots.add(enclosingRoot(token));
            // References like &name or !name inside asm strings.
            const text = token.childs.map(c => c.txt).join(" ");
            for (const match of text.matchAll(/[&!](\w+)\b/g)) {
                const def = getWordDefinition(token.context, match[1]);
                if (def?.type === "value") escapedDefs.add(def);
                if (def?.type === "function") {
                    for (const signature of def.signatures) {
                        const body = signature.token.childs[0];
                        if (body?.context !== undefined) indirectFunctions.add(body.context);
                    }
                }
            }
        }

        if (token.type === "addr" && token.childs[0]?.type === "word") {
            const child = token.childs[0];
            const def = getWordDefinition(child.context, child.txt);
            if (def?.type === "value") escapedDefs.add(def);
        }

        if (token.type === "word_block") {
            // Code as data: any name mentioned may be used later, in
            // a context the analysis cannot see.
            for (const child of token.childs) {
                const def = getWordDefinition(token.context, child.txt);
                if (def?.type === "value") escapedDefs.add(def);
                if (def?.type === "function") {
                    for (const signature of def.signatures) {
                        const body = signature.token.childs[0];
                        if (body?.context !== undefined) indirectFunctions.add(body.context);
                    }
                }
            }
        }

        if (token.type === "word" || token.type === "set_word" || token.type === "inc" || token.type === "dec") {
            const nameToken = token.type === "inc" || token.type === "dec" ? token.childs[0] : token;
            if (nameToken !== undefined) {
                const def = getWordDefinition(nameToken.context, nameToken.txt);
                if (def?.type === "value") {
                    const weight = Math.pow(10, Math.min(depth, 3));
                    hotScore.set(def, (hotScore.get(def) ?? 0) + weight);
                }
                if (token.type === "word" && def?.type === "function") {
                    const caller = enclosingRoot(token);
                    for (const signature of def.signatures) {
                        if (isMacroSignature(signature)) continue;
                        if (signature.ins.length !== token.childs.length
                            && def.signatures.length > 1) continue;
                        const body = signature.token.childs[0];
                        if (body?.context !== undefined) {
                            addEdge(caller, body.context);
                            callSites.push({ caller, callee: body.context, depth });
                        }
                    }
                }
            }
        }

        if (token.type === "foreach") {
            // Only the body runs at loop depth; the iterable is
            // evaluated once and the binders are not references.
            token.childs.forEach((child, index) => {
                scanTokens(child, index === 3 ? loopDepth + 1 : loopDepth);
            });
        } else {
            for (const child of token.childs) scanTokens(child, depth);
        }
    };
    scanTokens(ast, 0);

    // Reachability in the call graph (roots are few; Floyd-style
    // transitive closure by repeated DFS is fine).
    const roots = contexts.filter(c => rootOf(c) === c);
    const reachable = new Map<Context, Set<Context>>();
    for (const root of roots) {
        const seen = new Set<Context>();
        const stack = [...(callEdges.get(root) ?? [])];
        while (stack.length > 0) {
            const current = stack.pop()!;
            if (seen.has(current)) continue;
            seen.add(current);
            for (const next of callEdges.get(current) ?? []) stack.push(next);
        }
        reachable.set(root, seen);
    }
    const reachableFromMain = mainContext !== undefined
        ? new Set([mainContext, ...(reachable.get(mainContext) ?? [])])
        : new Set<Context>();
    const cyclicRoots = new Set(roots.filter(r => reachable.get(r)?.has(r)));

    // Hot score of a function root: how hot its activations
    // run. A call inside a loop makes the callee hot, and a
    // hot caller makes everything it calls hot in turn, even
    // though the inner call site is not lexically in a loop
    // (chain f -> g -> h called from a loop: all three run
    // once per iteration). Fixpoint over the call sites; the
    // score feeds the parameter variables in the inventory
    // below, so parameter slots compete for the zero-page
    // pool on the same footing as hot locals and globals.
    // Recursive roots keep their score but stay ineligible
    // through the cycle exclusion, as before.
    const rootHotScore = new Map<Context, number>();
    for (let changed = true; changed;) {
        changed = false;
        for (const site of callSites) {
            const candidate = Math.max(
                Math.pow(10, Math.min(site.depth, 3)),
                site.caller === mainContext ? 0 : (rootHotScore.get(site.caller) ?? 0));
            if (candidate > (rootHotScore.get(site.callee) ?? 0)) {
                rootHotScore.set(site.callee, candidate);
                changed = true;
            }
        }
    }

    const isAncestorContext = (a: Context, b: Context): boolean => {
        let current: Context | undefined = b.parent;
        while (current !== undefined) {
            if (current === a) return true;
            current = current.parent;
        }
        return false;
    };

    // Interference between two variable contexts. Lexically nested
    // contexts coexist; sibling blocks run sequentially and may
    // share, even inside main or inside the same function. Function
    // roots coexist when one can reach the other in the call graph.
    const contextsInterfere = (a: Context, b: Context): string | undefined => {
        if (a === b) return "same context";
        if (mainContext !== undefined && (a === mainContext || b === mainContext)) {
            return "global context is always live";
        }
        if (isAncestorContext(a, b) || isAncestorContext(b, a)) {
            return "nested contexts";
        }
        const rootA = rootOf(a), rootB = rootOf(b);
        if (indirectFunctions.has(rootA) || indirectFunctions.has(rootB)) {
            return "function referenced as a value, may be called from anywhere";
        }
        if (rootA === rootB) return undefined; // sibling blocks, sequential
        if (reachable.get(rootA)?.has(rootB)) return `${labelOf(rootA)} can call ${labelOf(rootB)}`;
        if (reachable.get(rootB)?.has(rootA)) return `${labelOf(rootB)} can call ${labelOf(rootA)}`;
        return undefined;
    };

    // ---- variable inventory --------------------------------------
    const vars: AllocVar[] = [];
    let functionSlotBytes = 0;
    let macroVarCount = 0;
    let macroVarBytes = 0;

    const sortedContexts = [...contexts].sort((a, b) =>
        labelOf(a).localeCompare(labelOf(b)));
    for (const context of sortedContexts) {
        const entries = Object.entries(context.varsDefinition)
            .sort(([a], [b]) => a.localeCompare(b));
        for (const [name, def] of entries) {
            if (isDefinitionAlias(context, name)) continue;
            if (def.type === "function") {
                // A naked function has no address slot: its
                // name is the label.
                if (!def.naked) {
                    functionSlotBytes += sizeOfValueType(context, "addr", target, true, 1)
                        * def.signatures.length;
                }
                continue;
            }
            if (def.type !== "value") continue;
            const size = sizeOfValueType(context, def.out, target, true, 1);
            const root = rootOf(context);
            // Naked parameters are signature only: no slot is
            // ever allocated for them, live body or not.
            if (nakedContexts.has(root)) continue;
            if (macroContexts.has(root)) {
                macroVarCount++;
                macroVarBytes += size;
                continue;
            }
            const isGlobal = def.global || context.parent === undefined;
            // Long is a 4-byte scalar: shareable under the
            // same interference rules as Byte/Number, and
            // zp-eligible for a 4-byte hot-pool slot.
            // SNumber is a 2-byte scalar exactly like Number.
            const scalar = def.out === "number" || def.out === "byte" || def.out === "bool"
                || def.out === "long" || def.out === "snumber";
            let reason = "";
            if (isGlobal) reason = "global, always live";
            else if (!scalar) reason = `${humanReadableType(def.out)} slot holds pointer/heap data`;
            else if (context.element?.type === "record") reason = "struct field";
            else if (escapedDefs.has(def)) reason = "address escapes (!addr, word block or asm)";
            else if (asmRoots.has(root)) reason = "context contains inline asm";
            else if (!reachableFromMain.has(root)) reason = "unreachable function (dead code candidate)";
            else if (cyclicRoots.has(root)) reason = "call-graph cycle (recursion)";
            // Zero-page eligibility is wider than shareability only
            // for globals: a global cannot share, but a hot scalar
            // global can still own a pool slot. Every other
            // exclusion from the sharing analysis stays excluded.
            let zpReason = "";
            if (!scalar || size > 4) zpReason = `${humanReadableType(def.out)} slot holds pointer/heap data`;
            else if (context.element?.type === "record") zpReason = "struct field";
            else if (escapedDefs.has(def)) zpReason = "address escapes (!addr, word block or asm)";
            else if (asmRoots.has(root)) zpReason = "context contains inline asm";
            else if (!isGlobal && reason !== "") zpReason = reason;
            vars.push({
                name,
                def,
                context,
                contextLabel: labelOf(context),
                rootLabel: labelOf(root),
                typeLabel: humanReadableType(def.out),
                size,
                address: def.address,
                isGlobal,
                isParameter: isParameter(def.token),
                shareable: reason === "",
                reason,
                // A parameter is written at every call, so its
                // score is at least the hotness of the function
                // itself, on top of its body accesses.
                hotScore: Math.max(hotScore.get(def) ?? 0,
                    isParameter(def.token) ? (rootHotScore.get(root) ?? 0) : 0),
                slot: -1,
                zpEligible: zpReason === "",
                zpReason,
                zpAddress: -1,
            });
        }
    }
    vars.sort((a, b) => a.address - b.address || a.name.localeCompare(b.name));

    // ---- greedy packing of shareable variables -------------------
    const slots: AllocSlot[] = [];
    const shareable = vars.filter(v => v.shareable)
        .sort((a, b) => b.size - a.size || a.address - b.address);
    for (const variable of shareable) {
        let placed = false;
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (variable.size > slot.size) continue;
            const conflict = slot.vars.some(other =>
                contextsInterfere(variable.context, other.context) !== undefined);
            if (conflict) continue;
            slot.vars.push(variable);
            variable.slot = i;
            placed = true;
            break;
        }
        if (!placed) {
            variable.slot = slots.length;
            slots.push({ size: variable.size, vars: [variable] });
        }
    }
    // Virtual offsets with alignment: a slot of 2 or more
    // bytes (Number, Long) starts at an even offset.
    const slotOffsets: number[] = [];
    let slotBytes = 0;
    for (const slot of slots) {
        if (slot.size >= 2 && slotBytes % 2 === 1) slotBytes++;
        slotOffsets.push(slotBytes);
        slotBytes += slot.size;
    }

    const currentVarBytes = vars.reduce((sum, v) => sum + v.size, 0);
    const nonShareableBytes = vars.filter(v => !v.shareable)
        .reduce((sum, v) => sum + v.size, 0);
    const shareableBytes = currentVarBytes - nonShareableBytes;
    const sharedVarBytes = nonShareableBytes + slotBytes;

    // ---- report ---------------------------------------------------
    const buildLines = (): string[] => {
    for (const v of vars) v.address = v.def.address;
    const lines: string[] = [];
    lines.push("");
    lines.push(S.zpRegistersEnabled && is6502Target(target)
        ? "=== allocation report (shared absolute slots, with actual zero-page hot allocation) ==="
        : "=== allocation report (shared absolute slots) ===");
    lines.push("");
    lines.push("-- variables --");
    lines.push("name                 context              type                 size  addr   hot    sharing");
    for (const v of vars) {
        const sharing = v.shareable
            ? `slot ${v.slot} (+${slotOffsets[v.slot]})`
            : `no: ${v.reason}`;
        lines.push(
            `${v.name.padEnd(20)} ${v.contextLabel.padEnd(20)} ${v.typeLabel.padEnd(20)} `
            + `${String(v.size).padStart(4)}  ${String(v.address).padStart(5)}  `
            + `${String(v.hotScore).padStart(5)}  ${sharing}${v.isParameter ? " [parameter]" : ""}`);
    }
    if (macroVarCount > 0) {
        lines.push(`(plus ${macroVarCount} compile-time macro variables, ${macroVarBytes} bytes, excluded)`);
    }

    lines.push("");
    lines.push("-- call graph (runtime contexts) --");
    const edgeLines: string[] = [];
    for (const root of roots) {
        if (macroContexts.has(root)) continue;
        for (const callee of [...(callEdges.get(root) ?? [])]
            .sort((a, b) => labelOf(a).localeCompare(labelOf(b)))) {
            edgeLines.push(`${labelOf(root)} -> ${labelOf(callee)}`);
        }
    }
    lines.push(...(edgeLines.length > 0 ? edgeLines.sort() : ["(no calls)"]));
    if (indirectFunctions.size > 0) {
        lines.push(`indirect (referenced as value): ${[...indirectFunctions].map(labelOf).sort().join(", ")}`);
    }
    if (cyclicRoots.size > 0) {
        lines.push(`call-graph cycles: ${[...cyclicRoots].map(labelOf).sort().join(", ")}`);
    }

    lines.push("");
    lines.push("-- sharing slots (actual absolute addresses) --");
    if (slots.length === 0) lines.push("(no shareable variables)");
    slots.forEach((slot, i) => {
        const members = slot.vars
            .map(v => `${v.name} (${v.rootLabel})`).join(", ");
        lines.push(`slot ${i} offset +${slotOffsets[i]} size ${slot.size}: ${members}`);
    });

    lines.push("");
    lines.push("-- sharing refused between shareable variables --");
    const refused: string[] = [];
    for (let i = 0; i < shareable.length && refused.length < 20; i++) {
        for (let j = i + 1; j < shareable.length && refused.length < 20; j++) {
            const a = shareable[i], b = shareable[j];
            if (a.slot === b.slot) continue;
            const why = contextsInterfere(a.context, b.context);
            if (why !== undefined) {
                refused.push(`${a.name} (${a.rootLabel}) x ${b.name} (${b.rootLabel}): ${why}`);
            }
        }
    }
    lines.push(...(refused.length > 0 ? refused : ["(none)"]));

    lines.push("");
    lines.push("-- hot variables (loop-depth weighted accesses) --");
    const hot = vars.filter(v => v.hotScore > 0)
        .sort((a, b) => b.hotScore - a.hotScore || a.name.localeCompare(b.name))
        .slice(0, 12);
    if (hot.length === 0) lines.push("(none)");
    for (const v of hot) {
        lines.push(`${v.name} (${v.contextLabel}, ${v.typeLabel}, ${v.size} byte) score ${v.hotScore}`);
    }
    // Zero-page pool estimate. Count distinct
    // slots (a shared slot is paid once) plus global hot variables,
    // which cannot share and would need their own zero-page bytes.
    const hotSlotBytes = new Set(hot.filter(v => v.shareable).map(v => v.slot));
    const zpEstimate = [...hotSlotBytes].reduce((sum, i) => sum + slots[i].size, 0)
        + hot.filter(v => v.isGlobal && v.zpEligible && v.size <= 4)
            .reduce((sum, v) => sum + v.size, 0);
    lines.push(`zero-page pool estimate for hot variables: ${zpEstimate} bytes (pool is ${zpPoolBytes()} bytes: ${zpPoolDescribe()})`);

    lines.push("");
    lines.push("-- totals --");
    lines.push(`variables: ${vars.length} (${shareable.length} shareable, ${vars.length - shareable.length} not)`);
    lines.push(`variable bytes unshared: ${currentVarBytes} (shareable ${shareableBytes}, not shareable ${nonShareableBytes})`);
    lines.push(`variable bytes with sharing: ${sharedVarBytes} (saving ${currentVarBytes - sharedVarBytes})`);
    lines.push(`function signature slots (unshared): ${functionSlotBytes} bytes`);
    lines.push(`static bytes unshared: ${currentVarBytes + functionSlotBytes}, with sharing: ${sharedVarBytes + functionSlotBytes}`);
    lines.push("=== end allocation report ===");
    lines.push("");
    return lines;
    };
    return {
        vars, slots, slotOffsets,
        lines: buildReport ? buildLines() : [],
        rebuildLines: buildLines,
        currentVarBytes, sharedVarBytes, functionSlotBytes,
    };
}

export function printAllocReport(analysis: AllocAnalysis): void {
    console.log(analysis.lines.join("\n"));
}

// Actual hot-variable allocation into the R8..R13 zero-page pool.
// Order: shared slots containing a hot variable first (a shared
// slot is paid once and serves every context in it), then hot
// global scalars by decreasing score. First-fit over the pool with
// 2-byte alignment for number slots; a candidate that does not fit
// is skipped and smaller later candidates may still fit. Only
// variables at or above the hot threshold (at least one access
// inside a loop) are considered, so cold variables never evict the
// pool. Mutating def.address before code generation is the whole
// mechanism: zp and classic templates alike read the address from
// the definition, so both address the zero-page slot.
export function allocateHotVariables(analysis: AllocAnalysis): void {
    type Candidate = {
        size: number,
        score: number,
        label: string,
        vars: AllocVar[],
        // A slot containing a function parameter may also use
        // the second pool interval (see ZP_HOT_POOL2_START).
        hasParameter: boolean,
    };
    const slotCandidates: Candidate[] = analysis.slots
        .map((slot, i) => ({
            size: slot.size,
            score: Math.max(...slot.vars.map(v => v.hotScore)),
            label: `shared slot ${i}`,
            vars: slot.vars,
            hasParameter: slot.vars.some(v => v.isParameter),
        }))
        .filter(c => c.score >= ZP_HOT_SCORE_THRESHOLD
            && c.vars.every(v => v.zpEligible))
        .sort((a, b) => b.score - a.score || a.size - b.size
            || a.label.localeCompare(b.label));
    const globalCandidates: Candidate[] = analysis.vars
        .filter(v => v.isGlobal && v.zpEligible
            && v.hotScore >= ZP_HOT_SCORE_THRESHOLD)
        .map(v => ({
            size: v.size,
            score: v.hotScore,
            label: "global",
            vars: [v],
            hasParameter: false,
        }))
        .sort((a, b) => b.score - a.score || a.size - b.size
            || a.vars[0].address - b.vars[0].address);
    const candidates = [...slotCandidates, ...globalCandidates];

    type FreeInterval = { start: number, end: number, kind: ZpPoolInterval["kind"], order: number };
    const free: FreeInterval[] = zpPoolIntervals()
        .map((interval, order) => ({ ...interval, order }));
    const placed: Array<{ address: number, candidate: Candidate }> = [];
    const unplaced: Candidate[] = [];
    const tryPlace = (candidate: Candidate, leftoverReserve: boolean): boolean => {
        let address = -1;
        // Parameter slots try parameter intervals first (declared
        // order), then general intervals; other candidates try
        // general intervals first and may overflow into
        // parameterPreferred ones. ParameterOnly intervals stay
        // reserved during this pass, so no placement moves; a
        // second pass below lets still-unplaced candidates use
        // reserve bytes no parameter candidate claimed.
        const rank = (interval: FreeInterval) => candidate.hasParameter
            ? (interval.kind === "general" ? 1 : 0)
            : (interval.kind === "general" ? 0 : 1);
        const order = free
            .map((interval, i) => ({ interval, i }))
            .filter(({ interval }) => leftoverReserve || candidate.hasParameter
                || interval.kind !== "parameterOnly")
            .sort((a, b) => rank(a.interval) - rank(b.interval) || a.interval.order - b.interval.order);
        for (const { interval, i } of order) {
            // Number and Long slots align even. A 4-byte
            // Long candidate therefore fragments the odd
            // parameter intervals: $AB-$B1 places at $AC and
            // leaves $AB plus $B0-$B1, $B2-$B6 leaves one
            // byte, $BD-$BF (3 bytes) can never hold a Long,
            // $F7-$FA holds one exactly; the unplaced list in
            // the report declares what fragmentation cost.
            const aligned = candidate.size >= 2
                ? interval.start + (interval.start % 2)
                : interval.start;
            if (aligned + candidate.size > interval.end) continue;
            address = aligned;
            const rest: FreeInterval[] = [];
            if (aligned > interval.start) {
                rest.push({ start: interval.start, end: aligned, kind: interval.kind, order: interval.order });
            }
            if (aligned + candidate.size < interval.end) {
                rest.push({ start: aligned + candidate.size, end: interval.end, kind: interval.kind, order: interval.order });
            }
            free.splice(i, 1, ...rest);
            break;
        }
        if (address === -1) return false;
        for (const variable of candidate.vars) {
            variable.zpAddress = address;
            variable.def.address = address;
        }
        placed.push({ address, candidate });
        return true;
    };
    for (const candidate of candidates) {
        if (!tryPlace(candidate, false)) unplaced.push(candidate);
    }
    // Leftover reserve: every parameter candidate has already
    // had its chance, so parameterOnly bytes still free would
    // otherwise sit idle while hot globals stay absolute (AES:
    // 14 of 31 pool bytes used, four hot globals unplaced).
    // Only unplaced candidates move, into reserve leftovers;
    // every first-pass placement is exactly as before, which
    // is what the earlier overflow experiment lacked when it
    // moved placements and regressed controls by layout.
    for (const candidate of [...unplaced]) {
        if (tryPlace(candidate, true)) {
            unplaced.splice(unplaced.indexOf(candidate), 1);
        }
    }
    placed.sort((a, b) => a.address - b.address);

    const hex = (n: number) => "$" + n.toString(16).toUpperCase().padStart(2, "0");
    const describe = (candidate: Candidate) => candidate.vars
        .map(v => `${v.name} (${v.rootLabel}, ${v.typeLabel}, score ${v.hotScore})`)
        .join(", ");
    // Wrap the allocation comments: dasm reads lines
    // through a fixed buffer, and a shared slot with
    // many variables produced a comment over 1024
    // characters whose tail was parsed as code.
    const wrapComment = (text: string): string[] => {
        const lines: string[] = [];
        let rest = text;
        while (rest.length > 180) {
            const cut = rest.lastIndexOf(", ", 180);
            if (cut <= 0) break;
            lines.push(rest.slice(0, cut + 1));
            rest = ";     " + rest.slice(cut + 2);
        }
        lines.push(rest);
        return lines;
    };
    S.zpAllocationComments = [
        `; zp hot-variable allocation (pool ${zpPoolDescribe()};`,
        "; expression temporaries limited to R0-R6):",
        ...(placed.length > 0
            ? placed.flatMap(({ address, candidate }) =>
                wrapComment(
                    `;   ${hex(address)} ${candidate.label}: ${describe(candidate)}`))
            : [";   (no hot variable allocated)"]),
    ];

    // Append the actual assignment to the report, before the end
    // marker, so --alloc-report --zp-registers shows what happened
    // rather than only the estimate.
    const section = [
        "",
        `-- zero-page hot allocation (actual, pool ${zpPoolDescribe()}) --`,
        ...(placed.length > 0
            ? placed.map(({ address, candidate }) =>
                `${hex(address)} size ${candidate.size} ${candidate.label}: ${describe(candidate)}`)
            : ["(no hot variable allocated)"]),
        `pool bytes used: ${placed.reduce((sum, p) => sum + p.candidate.size, 0)} of ${zpPoolBytes()}`,
        ...(unplaced.length > 0
            ? [`hot candidates left in absolute slots (pool full/fragmented):`,
               ...unplaced.map(candidate => `  size ${candidate.size} ${candidate.label}: ${describe(candidate)}`)]
            : [`hot candidates left in absolute slots: none`]),
    ];
    const endIndex = analysis.lines.indexOf("=== end allocation report ===");
    if (endIndex >= 0) analysis.lines.splice(endIndex, 0, ...section);
}
