// Leaf layer of the compiler: core AST types, diagnostics,
// numeric semantics and the shared mutable compiler state
// (S, reset by resetCompilerState). This module imports
// nothing from the rest of the compiler; everything else
// imports it. See docs/refactor-plan.md, stage 2.

// Compiler log level. "verbose" is the historical behaviour: AST
// dumps, macro-expansion tracing, address-assignment chatter and
// simulator step tracing all go to console.log. "normal" keeps
// user-facing lines (target banner, Done, simulator program
// output) and drops the tracing. "quiet" drops everything except
// diagnostics and explicitly requested reports (--alloc-report).
// The tracing sites check the level BEFORE formatting anything
// (tokenToString, stack dumps), so quiet/normal compilations do
// not pay for output nobody reads. The CLI defaults to verbose
// (unchanged); --quiet/--verbose select explicitly. Hosts using
// compileCazzillo() default to normal; the studio asks for quiet.
export type CompilerLogLevel = "quiet" | "normal" | "verbose";

export type TokenType = "literal" | "plus" | "minus" | "mult" | "div" | "mod" | "__prin" | "emit" | "not" |
    "lt" | "lteq" | "eq" | "gt" | "gteq" | "and" | "or" | "band" | "bor" | "bxor" | "bnot" | "shl" | "shr" | "open_brackets" | "open_ref_brackets" | "open_lit_brackets" | "close_brackets" |
    "if" | "either" | "block" | "ref_block" | "array_block" | "word_block" | "set_word" | "lit_word" | "word" | "while" | "foreach" |
    "poke" | "peek" | "cast_byte" | "cast_number" | "cast_string" | "cast_word" | "cast_bool" | "cast_long" | "number" | "string" | "word_type" |
    "byte" | "bool" | "long" | "addr" | "str_join" | "lenght" | "prog" | "inc" | "dec" | "struct" | "arrow" | "set_arrow" | "new" | "record" |
    "array" | "array_type" | "rom_array" | "rom_array_type" | "at" | "change" | "include" | "return" | "asm" |
    "error" | "gensym" | "any" | "postfix" | "infix" | "prefix" | "priority" | "naked" | "sim" | "inline" | "noinline" | "group"

export type InstructionPosition = "prefix" | "infix" | "postfix";

// Raised by the two-argument error word when a macro (running
// in the compile-time simulator) rejects its input. doMacro
// catches it and reports the message through logError at the
// provenance location of the word passed to error, like any
// other compiler error. Also raised by the one-argument error
// word when the simulator runs a program as target: main
// reports it at the error token location.
export class MacroCompileError extends Error {
    loc: Location;
    constructor(message: string, loc: Location) {
        super(message);
        this.loc = loc;
    }
}

export type Target = "c64" | "vcs" | "freebsd" | "sim";

export type UserType = ["usertype", string];

export type ArrayType = ["array", ValueType];

// A rom-array is a read-only byte table living in the program
// image (ROM on the VCS, the .prg image on the C64), with its
// address and length known at compile time. At runtime it has
// the same address+length pair shape as an array, so at,
// foreach/forval, length and print read it exactly like one;
// the distinct type is what lets change (and only change)
// refuse it, and lets the VCS subset admit it while heap
// arrays stay banned there. Declared as an expression:
//   'colori rom-array Byte [14 46 72 98]
// and written as a type where a parameter or field wants one:
//   'tab rom-array Byte
export type RomArrayType = ["romarray", ValueType];

export type AddressType = ["addr", ValueType];

export type WordType = ["word", ValueType | "any"];

export type ValueType = "number" | "byte" | "long" | "string" | "bool" | "void" | "never" | "addr" | "record" | UserType | ArrayType | RomArrayType | AddressType | WordType;

export type Location = { row: number, col: number, filename: string };

// Word metadata (macro metadata design, step 1): provenance of a
// Word value travelling through compile-time macro execution.
// The macro still sees plain Word/array Word values; metadata
// lives in a side table inside SimEnvironment keyed by the
// (address, length) pair of the word string on the simulated
// heap, and on tokens as `metadata` before materialisation.
export type WordOrigin = "source" | "template" | "gensym" | "synthetic";

// A provenance segment inside one word value: the character
// range [start, end) of the word text came from `metadata`.
// Template materialisation (step 2) keeps one array element
// per template token exactly as before, so template length
// and `at` observability are unchanged, but an element like
// "[{body}]" or "[ x + 1 ]" remembers which part is template
// and which part was spliced in, so expansion output tokens
// get true locations instead of a pseudo-file.
export type WordSegment = {
    start: number,
    end: number,
    metadata: WordMetadata,
};

export type WordMetadata = {
    loc: Location,
    origin: WordOrigin,
    expansionId: number,
    scope?: Context | undefined,
    segments?: WordSegment[] | undefined,
    // Structural splice (step 4): segments produced by one
    // exact {name} splice of an array Word value share
    // a groupId; doMacro wraps the run of expansion tokens
    // carrying it in a transparent group node, so priority
    // grouping cannot cross the splice boundary and [{e}]
    // brackets are no longer needed (still valid).
    groupId?: number | undefined,
    // Runtime input types of an asm token captured into a
    // macro argument (an asm macro call inside a print
    // capture): the expansion text `asm Byte [code] x`
    // cannot express that x is an input of the asm, so
    // the types travel in the provenance side table and
    // doMacro restores them on the re-tokenised asm token.
    asmIns?: ValueType[] | undefined,
};

// One word of a macro expansion as returned by the
// compile-time simulator: text plus provenance.
export type MacroExpansionWord = {
    text: string,
    metadata: WordMetadata,
};

// What preprocessForeach() worked out about a foreach token: the
// iterable and element types, the binder names ('_' index means
// indexName is undefined) and the hidden state variable names
// (cursor/end/index/started, unique per foreach site). Stored on
// the token so typecheck, sim and codegen all read the same facts
// and preprocessing stays idempotent.
export type ForeachInfo = {
    iterableType: ValueType,
    elementType: ValueType,
    indexName: string | undefined,
    valueName: string,
    cursorName: string,
    endName: string,
    hiddenIndexName: string,
    startedName: string,
};

export type Token = {
    type: TokenType
    txt: string,
    sourceTxt: string,
    loc: Location,
    internalValueType?: ValueType,
    context?: Context,
    expectedArity?: number,
    expectedArityOut?: number,
    grabFromStack?: boolean,
    ins?: Array<ValueType>,
    out?: ValueType,
    originalOutType?: ValueType,
    position?: InstructionPosition,
    priority?: number,
    isUserFunction?: boolean,
    functionIndex?: number,
    childs: Token[],
    index?: number,
    parent?: Token | undefined,
    sibling?: Token | undefined,
    auxSimValue?: number | [number, number] | undefined, // used by "either" and "while"
    parameterReversed?: boolean,
    functionSignature?: FunctionSignature,
    foreachInfo?: ForeachInfo,
    // Guard-refined upper bound on this read, stamped by the
    // integer range analysis when an enclosing while/if/either
    // condition proves the variable below a bound at this
    // program point (see analyzeZpByteRanges).
    zpRangeHi?: number,
    metadata?: WordMetadata,
    // Marks the synthetic nested block that holds one context
    // level of definitions in a macro expansion program (see
    // the incremental expansion scope below), so appending a
    // definition can tell it from a block statement.
    expansionLevelBlock?: boolean,
    // Marks the asm token of a naked definition body (set
    // by parse() before grouping): grouping must treat it
    // as taking only its code array, the parameters being
    // classic declarations in the definition.
    nakedBody?: boolean,
    // On the record block of a struct declaration, the struct
    // name, stamped by the struct preprocessTokens before the
    // field block is parsed, so field errors can name the struct.
    structName?: string,
    // Runtime input types of an asm token whose signature
    // comes from classic parameter declarations: an asm
    // macro expansion (the parameters declared in the
    // macro definition) or the direct-asm form in a
    // normal function definition (gotoxy: parameters
    // declared, then asm [...] x y). The code array
    // itself is the extra first child, so the full ins
    // list is ["addr", ...asmIns]. Undefined for ordinary
    // inline asm, which has no typed inputs: no comment
    // inside an asm body has meaning for the compiler.
    asmIns?: ValueType[],
    // Result type of an asm token, declared as syntax
    // after the asm word: asm Byte [...] returns a byte,
    // asm [...] with no type is void. Set by parse() on
    // the flat token sequence, before grouping, in every
    // form (naked definition, asm macro quoted body,
    // inline asm); the type token itself is consumed and
    // never grouped. Undefined means void.
    asmOut?: ValueType,
    // Marks the group token holding the grouped body of a
    // naked definition's sim '[ ... ] clause. The body is
    // analysed and typechecked at registration and executed
    // by the simulator as the function body; code generation
    // never emits it, so the allocation, DCE and zp
    // analyses skip the subtree (the optimize() passes do
    // traverse it, so constant propagation reaches it).
    simBody?: boolean,
    // Marks a local scalar declaration whose literal
    // initializer is dead: every read is dominated by a
    // later assignment, so code generation and the
    // simulator skip the initializer store entirely
    // (see analyzeDeadInits).
    deadInit?: boolean,
    // Marks a mix capture assignment in the carry-shift
    // idiom whose variable is read nowhere but the fused
    // condition: the store is skipped at code generation
    // when the pattern matches there (see
    // zpMarkDeadMixStores).
    deadStore?: boolean,
};

export type VarDefinitionBase = {
    priority: number,
    reference: Token[],
    // A definition that only exists for the simulator: a
    // local declared inside a naked definition's sim body.
    // It keeps its registry entry (the simulator resolves
    // it) but gets no codegen address and no DCE removal.
    simOnly?: boolean,
    global: boolean
}

export type VarDefinitionValue = VarDefinitionBase & {
    type: "value",
    token: Token,
    internalType: ValueType,
    out: ValueType,
    address: number,
}

export type FunctionSignature = {
    index: number,
    ins: Array<ValueType>,
    out: ValueType,
    token: Token,
    address: number,
    // Asm macro: a definition whose body is only classic
    // parameter declarations, optional infix/postfix/
    // priority directives and one quoted asm block, e.g.
    // 'poke :[ 'addr Number 'val Byte '[ asm [...] ] ].
    // The parameters are a runtime signature, exactly as
    // in a naked definition; only the quoted body (the
    // code is inserted at every call) and the absence of
    // the naked directive distinguish the two forms. A
    // call expands to the asm token with the call
    // arguments as its runtime inputs, without running
    // the macro machinery. Undefined for ordinary macros
    // and functions.
    asmMacro?: boolean,
    // inline/noinline definition directive of this signature:
    // inline forces zp inlining at every eligible call site,
    // noinline prevents it; undefined leaves the decision to
    // the automatic heuristic. Per signature, so overloads
    // may differ.
    inlineDirective?: "inline" | "noinline",
    // First Word / array Word parameter of a definition
    // that is neither a macro (quoted-block return) nor
    // naked/asm: such a definition is a simulator-only
    // function, since Word has no runtime representation
    // on a real target. Recorded at definition time so
    // code generation can name it instead of failing
    // late inside the body or a word-block argument.
    wordParam?: { name: string, type: ValueType },
}

export type VarDefinitionFunction = VarDefinitionBase & {
    type: "function",
    internalType: "addr",
    isMacro: boolean,
    // Naked asm function ('name :[ naked asm [...] ]): an
    // ordinary definition in this same table, emitted only
    // when the generated code calls its label (see
    // nakedBodiesAsm), with no prologue, frame, parameter
    // slots or
    // generated return. The definition name is the emitted
    // label, a call is a plain JSR to it, and the body is
    // emitted once with the runtime after END_PRG. The
    // input parameters are declared with the classic
    // Cazzillo syntax in the definition and the result
    // type after the asm word (asm Byte [...], no type
    // is void); both are checked at
    // call sites like any function. Arguments travel as
    // the body expects (normally the Cazzillo data stack),
    // with no generated prologue or copies, and parameter
    // names are signature only, not addressable in the body.
    naked: boolean,
    arity: number,
    arityOut: number,
    position: InstructionPosition,
    signatures: Array<FunctionSignature>,
}

export type VarDefinitionStruct = VarDefinitionBase & {
    type: "struct",
    token: Token,
    internalType: "addr",
    elements: Array<{ name: string, type: ValueType, def: VarDefinitionValue | VarDefinitionStruct }>,
    position: "prefix",
    out: UserType
}

export type VarDefinitionSpec = VarDefinitionValue | VarDefinitionFunction | VarDefinitionStruct;

export type Context = {
    element: Token | undefined,
    varsDefinition: Record<string, VarDefinitionSpec>,
    parent: Context | undefined,
    level: number
    //size: number,
}

export type Instruction = {
    txt: string,
    position: InstructionPosition,
    priority: number | undefined,
    userFunction: boolean,
    grabFromStack: boolean,
    expectedArity: number,
    expectedArityOut: number,
    functionIndex?: number,
    ins: (ast: Token) => Array<ValueType>,
    out: (ast: Token) => ValueType,
    generateAsm: (ast: Token, target: Target) => Assembly,
    generatePreludeAsm?: (ast: Token, target: Target) => Assembly,
    generateChildPreludeAsm?: (ast: Token, childIndex: number, target: Target) => Assembly | undefined,
    generateChildEpilogueAsm?: (ast: Token, childIndex: number, target: Target) => Assembly,
    preprocessTokens?: (ast: AST, vocabulary: Vocabulary) => void,
    sim?: (simEnv: SimEnvironment, ast: Token) => [Token, boolean] | void,
    simPrelude?: (simEnv: SimEnvironment, ast: Token) => void,
    simPreludeChild?: (simEnv: SimEnvironment, ast: Token, childIndex: number) => boolean,
};

export type Vocabulary = Record<TokenType, Instruction>;

export type AST = Token[];

export type Assembly = Array<string>;

export type SimEnvironment = {
    addresses: Array<Token>,
    buffer: string,
    dataStack: Array<number>,
    ctxStack: Array<number>,
    retStack: Array<Token>,
    pc: Token | undefined,
    memory: Uint8Array,
    vars: Record<string, number>,
    heapTop: number,
    // Record addresses allocated by the record simPrelude, in
    // nesting order: the matching record sim pops its own.
    recordAddresses: Array<number>,
    // True when the simulator is executing a macro at compile
    // time, false when it runs the program as target. The two
    // forms of the error word live in disjoint worlds and this
    // flag is how their sim tells them apart.
    compileTimeMacro: boolean,
    // Side table of word provenance, keyed by "addr,len" of the
    // word string on the simulated heap. It lives inside the
    // environment (never global): heapTop resets between runs
    // and addresses are reused across expansions.
    wordMetadata: Map<string, WordMetadata>,
    expansionId: number,
    macroCallLoc?: Location,
}

export interface CazzilloDiagnostic {
    filename: string;
    row: number;
    col: number;
    message: string;
    warning: boolean;
}

export class CazzilloCompileError extends Error {
    diagnostics: CazzilloDiagnostic[];
    constructor(diagnostics: CazzilloDiagnostic[]) {
        const first = diagnostics.find(d => !d.warning);
        super(first ? `${first.filename}:${first.row}:${first.col}: ${first.message}` : "compilation failed");
        this.name = "CazzilloCompileError";
        this.diagnostics = diagnostics;
    }
}

// Host progress reporting (studio Run feedback). Phases are the
// real pipeline stages of compileCazzillo(); the counters are
// real too: entry-file tokens after tokenizing, macro expansions
// so far while parsing (the total is not known in advance --
// expansions create new calls), and AST nodes compiled out of
// the pre-counted total while generating code. No invented
// percentages: a phase without a known total reports its count.
export interface CompileProgress {
    phase: "tokenizing" | "parsing" | "checking" | "generating" | "optimizing";
    tokens?: number;
    macrosExpanded?: number;
    nodesCompiled?: number;
    nodesTotal?: number;
}

export function numberMask(): bigint {
    return (1n << BigInt(S.targetNumberWidth)) - 1n;
}

// Wrap a JS number to the Number width. Exact for width 16;
// for width 64 the input is already a JS number, so values
// past 2^53 carry the usual double rounding (the simulator
// stack holds JS numbers; see the declared limit).
export function wrapNumber(value: number): number {
    return Number(BigInt(Math.trunc(value)) & numberMask());
}

export function wrapByte(value: number): number {
    return Number(BigInt(Math.trunc(value)) & 255n);
}

// Long is an unsigned fixed 32-bit type on every target
// (decided 2026-12-22), wrapping modulo 2^32. A literal is
// always a Number by default; a Long value is written with
// the !l cast (70000 !l, -1 !l is 4294967295) and never by
// contextual adaptation or value-based promotion. Mixed
// Byte/Number with Long widens the smaller operand to Long
// and yields Long; Byte op Byte stays Byte, Number op
// Number stays Number, Byte * Byte is Number. Comparisons,
// division, modulo and printing are unsigned 32 bit, and
// division by zero is the RISC-V rule at 32 bit (quotient
// 4294967295, remainder the dividend) in the simulator,
// macro folding and runtime alike. There are no signed
// types. In the simulator and in constant folding a Long
// is one JS number slot, exact over 0..2^32-1; BigInt is
// used transiently for masks, multiplication and division.
export const LONG_MASK = (1n << 32n) - 1n;

export function wrapLong(value: number): number {
    return Number(BigInt(Math.trunc(value)) & LONG_MASK);
}

export function maskForType(type: ValueType | undefined): bigint {
    if (type === "byte" || type === "bool") return 255n;
    if (type === "long") return LONG_MASK;
    return numberMask();
}

export function widthForType(type: ValueType | undefined): number {
    if (type === "byte" || type === "bool") return 8;
    if (type === "long") return 32;
    return S.targetNumberWidth;
}

export function isNumericValueType(type: ValueType | undefined): boolean {
    return type === "byte" || type === "number" || type === "long";
}

// The shared promotion rule for plus/minus and the bitwise
// band/bor/bxor: Long wins over Byte/Number, Byte with Byte
// stays Byte, anything else numeric is Number. Shifts keep
// the left type and multiplication/division have their own
// rules at their definitions.
export function promoteNumeric(type1: ValueType, type2: ValueType): ValueType {
    if (type1 === "long" || type2 === "long") return "long";
    if (type1 === "byte" && type2 === "byte") return "byte";
    return "number";
}

export function wrapForType(type: ValueType | undefined, value: number): number {
    if (type === "byte" || type === "bool") return wrapByte(value);
    if (type === "long") return wrapLong(value);
    if (type === "number") return wrapNumber(value);
    return value;
}

// Exact integer value of a numeric literal token text
// (decimal with optional minus, 0x hex, 0b binary), before
// wrapping. BigInt so range checking and FreeBSD literals
// stay exact past 2^53.
export function parseLiteralBigInt(txt: string): bigint {
    if (txt.startsWith("0x")) return BigInt("0x" + txt.substring(2));
    if (txt.startsWith("0b")) return BigInt("0b" + txt.substring(2));
    return BigInt(txt);
}

// Configurable hot slot pool (--zp-pool / --zp-pool-param, repeatable).
// An interval is general (any hot candidate), parameterOnly (only
// slots containing a function parameter; the historical $AB-$B1
// reserve), or parameterPreferred (parameter slots try it first,
// other candidates may overflow into it once general intervals are
// full, so parameter priority never wastes bytes). If the user
// declares any interval, the declared intervals are the complete
// pool: total control for coexistence with other zero-page code.
// Without flags the default intervals below apply.
export type ZpPoolInterval = {
    start: number, // inclusive
    end: number, // exclusive
    kind: "general" | "parameterOnly" | "parameterPreferred",
};

export type ZpInlineRedirect =
    | { kind: "var", def: VarDefinitionValue }
    | { kind: "literal", value: number };

export type ZpInlinePlan = {
    signature: FunctionSignature,
    body: Token,
    finalExpr: Token | undefined,
    // Per parameter index: a safe read redirect that lets the
    // body read the argument variable/literal directly and
    // skip the parameter-slot write, or undefined for the
    // ordinary slot copy.
    redirects: Array<ZpInlineRedirect | undefined>,
};

// Active inline expansions during code generation, innermost
// last. A return token compiled while a frame is active jumps
// to the frame's end label with its value in R0/R1 instead of
// emitting RTS. Parameter redirects of the active frames are
// consulted by the zp variable helpers for word reads.
export type ZpInlineFrame = {
    endLabel: string,
    out: ValueType,
    redirects: Map<VarDefinitionValue, ZpInlineRedirect>,
    // False when the call site consumes only the low byte of
    // a byte/bool result: the final expression and early
    // returns skip materialising the zero high byte.
    needHigh: boolean,
};

// Active duplicated zp body during code generation: a return
// compiled while a frame is active evaluates into R0/R1 and
// jumps to the body's end label (then RTS), instead of the
// classic stack return. Cleared for classic/shared copies and
// nested definitions, whose returns belong to those copies.
export type ZpReturnFrame = { endLabel: string, out: ValueType };

export type ZpFallbackEntry = {
    category: string, filename: string, row: number, col: number,
    form: string, count: number,
};

// Rom-array tables registered for emission in the program
// image, keyed by the rom-array token that declared them.
// The label is derived from the variable the table is
// assigned to ('pattern rom-array Byte [...] emits the label
// pattern_table), so a scanline kernel written in asm can
// read the table with absolute,X addressing exactly as it
// read the old naked BYTE tables; a table not assigned to a
// plain variable, or whose name is already taken by another
// table, gets a ROMARRAY_n / suffixed label instead. The
// registry is reset per compilation (resetCompilerState).
export type RomArrayTable = { label: string, bytes: number[] };

// Incremental expansion scope: the definitions in scope at a
// macro call site, as one persistent structure that grows as
// the parser accumulates definitions, instead of rebuilding
// and re-grouping the whole expansion program on every macro
// expansion (profiling showed that rebuild was ~76-90% of
// compile time: expansions x scope size).
//
// The parser already accumulates the definitions in scope in
// order (the `sequence` doMacro receives: outer definitions,
// then the current sequence's statements so far). Each prefix
// of that list is a node in a trie keyed by definition token
// identity: entering a block or function extends the chain,
// leaving it returns to the checkpoint node, sibling scopes
// branch. A node caches its expansion-program template: the
// parent node's template with the one new definition appended
// at its context level and grouped once (path-copying only
// the level containers, sharing definition subtrees). So each
// definition is cloned, flattened, grouped and typechecked
// once per scope path it appears on, not once per expansion.
//
// Appending definitions clones the ancestor template first
// (cloneExpansionProgram, from a precomputed plan; tokens
// and contexts are cloned, definition specs are shared).
// Running an expansion uses the template directly and
// restores it afterwards (snapshotExpansionProgram):
// checkForUnusedCode splices unused definitions out of child
// lists and replaces context definition tables, buildLinks
// rewrites parent/sibling links and reorders ref_block
// parameters, the simulator writes token caches. The
// snapshot records child lists, definition tables and
// parameter-reversed flags and puts them back, which is far
// cheaper than cloning a library-sized program per
// expansion. Token caches the simulator writes
// (auxSimValue, functionIndex) need no restore: buildLinks
// resets both on every token it traverses before the next
// run. Definition spec reference/address fields are
// likewise rewritten by checkForUnusedCode and the simulator
// on each use.
//
// The root and the parameter-default cache are reset per
// compilation (resetCompilerState), because a template also
// depends on compilation-wide state such as the target
// Number width that optimize() folds at.
export type ExpansionScopeNode = {
    parent: ExpansionScopeNode | undefined,
    definition: Token | undefined,
    template: Token | undefined,
    clonePlan: ExpansionClonePlan | undefined,
    children: WeakMap<Token, ExpansionScopeNode>,
};

// Precomputed clone plan for a template: flat token/context
// lists with index links, so cloning is loops over arrays
// instead of recursive walks with identity maps (a naive
// deep clone of a library-sized template measured ~6.6 ms,
// most of it context/spec remapping). Definition specs are
// shared between template and clone: checkForUnusedCode
// resets spec.reference on every use, the simulator
// rewrites spec/signature addresses when a definition
// executes, and registering a definition replaces an entry
// in the clone's copied definition table. The one mutation
// that must not leak back is appending an overload
// signature, handled in buildExpansionScopeTemplate.
export type ExpansionClonePlan = {
    tokens: Token[],
    childIndices: number[][],
    tokenContextIndex: number[],
    contexts: Context[],
    contextParentIndex: number[],
    contextElementIndex: number[],
};

// Which child lists an expansion run can mutate is fixed by
// the template shape: the call is appended to a level
// container, checkForUnusedCode splices lit_word/struct
// definitions out of their parents, and buildLinks reorders
// ref_block parameters. Everything else (simulator caches,
// spec fields) is rewritten on each use. So the snapshot
// plan (relevant tokens + all contexts, whose definition
// tables checkForUnusedCode replaces) is computed once per
// template instead of walking every token per expansion.
export type ExpansionSnapshotPlan = {
    tokens: Token[],
    contexts: Context[],
};

// Static print descriptors, generated only for composite
// types a program actually prints (plus the scalar/array/
// struct descriptors reachable from them). A program that
// prints only numbers registers none and carries neither
// descriptors nor the PRINT_VALUE interpreter: the naked
// body is rooted solely by the JSR a composite print site
// emits. Field labels are deduplicated by name. Layout
// (kind bytes shared by both targets):
//   0 byte, 1 bool, 2 number, 3 long, 4 string,
//   5 array, 6 struct, 7 addr, 8 word
// C64:    array  BYTE 5, elemSize, flags / WORD elemDesc
//         struct BYTE 6 / WORD count, then per field
//                WORD label / BYTE labelLen / WORD offset
//                / WORD fieldDesc   (7 bytes per field)
//         flags bit0: element composite, bit1: element struct
// FreeBSD: same shape with db/dq (8-byte pointers, lengths
//         and offsets; 32 bytes per field).
export type PrintDescriptor = { label: string, lines: string[] };

// Sequential pointer strength reduction (see zpSeqPtrPlan):
// inside a counted X loop unrolled by a factor, a number pointer
// that is poked/peeked through and incremented exactly once
// per iteration is not incremented per copy. The unrolled
// copies address ptr+0..ptr+3 with LDY #k / STA (ptr),Y (or
// LDA for peek) and the last copy adds the factor to ptr once;
// the remainder loop keeps the plain inc form, so ptr holds
// exactly the value the plain loop would leave, at every exit.
// zpSeqCopyOffset is the unrolled copy being compiled, or
// undefined in the remainder loop and outside the loop.
export type ZpSeqPtr = {
    name: string, address: number, factor: number,
    incToken: Token, pokeTokens: Set<Token>, peekTokens: Set<Token>,
};

// Sequential element pointer (see zpSeqArrayPlan): inside a
// counted X loop, an array whose every at/change in the body
// indexes with the loop index or index+constant gets a ZPC
// pointer to element[index] at loop entry. Unrolled copy k
// addresses index+constant as ptr+(k+constant)*elementSize
// with an immediate Y, the last copy advances ptr by
// factor*elementSize once, and the remainder loop keeps the
// plain indexed form. Adjacent accesses (a at j, a at [j+1])
// share the one pointer computation, which is the point.
// The affine form generalises the index to
// invariant + coeff*index + constant (coeff a positive
// literal, invariant a pure expression over variables the
// body never assigns): the pointer starts at
// base + elementSize*(invariant + coeff*index) and advances
// by coeff*elementSize per iteration, so a matrix row
// (i*N+k, coeff 1) and column (k*N+j, coeff N) both become
// cursors, and an at/change pair at the same affine index
// shares the one pointer. Pointer arithmetic is modulo
// 65536 exactly like the plain address formation, wrap
// included, so no no-wrap proof is needed.
export type ZpSeqArray = {
    name: string, address: number, elementSize: number,
    pointer: string, factor: number,
    coeff: number, invariant?: Token,
    // Fixed-address storage label when the array is static
    // (see analyzeZpStaticArrays): accesses can take the
    // absolute,Y form with Y holding the byte offset.
    staticLabel?: string, staticLength?: number,
    accesses: Map<Token, number>,
    // The pointer reuses the array's cached base slot; the
    // plain base is restored before the remainder loop, whose
    // accesses are the plain indexed form.
    restoreBase: boolean,
};

// Dual-cursor foreach (see compileForeachZpFast): while a
// streaming foreach body compiles, the element binder v may
// be fused into the source cursor instead of materialised
// into its slot, when the plan proved no earlier change in
// the body can have written the source element (v is a
// per-iteration snapshot). A change whose value is exactly
// the binder then loads LDA (sourcePointer),Y -- or
// LDA label+offset,Y in the absolute,Y counted form --
// straight into the destination store. The offset is the
// unrolled copy offset, like a sequential access at the
// index itself.
export type ZpForeachValue = {
    name: string, address: number, pointer: string,
    staticLabel?: string, elementSize: number,
};

// Integer intervals [lo, hi] for byte/bool/number scalars,
// keyed by definition token like the byte maxima above. The
// whole-program fixpoint in analyzeZpByteRanges joins every
// assignment; a definition with no tracked assignment (a
// parameter, an address-taken variable, a struct field) is
// absent here and reads as the full type range. Long stays
// out: its consumers are the 32-bit forms, and a narrow proof
// for a Long value comes from its cast, not its interval.
export type ZpInterval = { lo: number, hi: number };

// Static array storage (register path, c64 only): an array
// variable whose length is known at compile time and which
// never escapes gets a fixed-address region in the program's
// data area instead of arena heap space, so accesses can use
// absolute,Y addressing with a byte offset. Escape analysis is
// whole-program and conservative. A variable qualifies only
// when every assignment to it creates the same length, either
// sized ('a array 100 Number, zero-filled at each assignment)
// or a literal of constant elements ('a array [1 2 3], and the
// byte-array macro form, re-initialised from a ROM init image
// at each assignment), and every read of the variable is the
// array operand of at/change, the iterable of foreach, or a
// length (#) operand. Passing it to a function, returning it,
// assigning it to another variable, storing it in a struct or
// array, taking its address, printing it, comparing it or any
// other use keeps the heap allocation, as does a parameter, a
// varying length, a non-constant element or a size over the
// caps below. The pair slot still holds address+length (the
// label address), so every existing access form keeps working
// unchanged; the static region is writable data separate from
// code, initialised by copying from the init image, never by
// self-modifying code, so the generated code stays ROM-able.
// Poke and inline asm are assumed not to write compiler-managed
// storage, the same assumption the base cache makes. Classic,
// simulator and FreeBSD keep heap allocation and identical
// output semantics.
export type ZpStaticArray = {
    defToken: Token, name: string, slotAddress: number,
    label: string, initLabel?: string,
    length: number, elementSize: number, initBytes?: number[],
    // A rom-array entry: the label is the read-only table in
    // the program image itself, so there is no writable
    // region to initialise and no DS storage; the assignment
    // only stores label+length into the pair slot. Accesses
    // take the same absolute,Y forms as a static array.
    rom?: boolean,
};

export type CompilerState = {
    zpRegistersEnabled: boolean;
    compileTarget: string;
    targetNumberWidth: number;
    zpPoolConfigured: ZpPoolInterval[] | undefined;
    zpAllocationComments: string[];
    zpUnsafeSignatures: Set<FunctionSignature>;
    zpSpillSlotDefinitions: string[];
    nakedCodegenRoots: Set<string> | undefined;
    zpMultCseStores: Map<Token, string>;
    zpMultCseReuses: Map<Token, string>;
    zpDivModCseStores: Map<Token, string>;
    zpDivModCseReuses: Map<Token, { slot: string, store: Token }>;
    zpDivModCseEmitted: Set<Token>;
    zpRegisterResultBodies: Map<Token, Token | undefined>;
    zpRegisterVoidBodies: Set<Token>;
    zpNoInline: boolean;
    zpInlineSites: Map<Token, ZpInlinePlan>;
    zpInlineSuppressedSignatures: Set<FunctionSignature>;
    zpClassicDeadSignatures: Set<FunctionSignature>;
    zpClassicEntryDeadSignatures: Set<FunctionSignature>;
    zpInlineStack: ZpInlineFrame[];
    zpReturnStack: ZpReturnFrame[];
    zpAccumulatorInlinePlans: Set<ZpInlinePlan>;
    allocReportEnabled: boolean;
    zpFallbackReportEnabled: boolean;
    zpFallbackEntries: Map<string, ZpFallbackEntry>;
    compilerLogLevel: CompilerLogLevel;
    romArrayTables: Map<Token, RomArrayTable>;
    romArrayLabelIndex: number;
    foreachSiteIndex: number;
    gensymIndex: number;
    macroExpansionIndex: number;
    macroGroupIndex: number;
    definitionAliasRegistry: Map<string, { originalName: string, ownerContext: Context }>;
    contextAliasNames: WeakMap<Context, Set<string>>;
    contextIds: WeakMap<Context, number>;
    contextIdIndex: number;
    expansionScopeRoot: ExpansionScopeNode;
    parameterDefaultCache: WeakMap<Token, Token>;
    printDescriptors: PrintDescriptor[];
    printDescriptorByKey: Map<string, PrintDescriptor>;
    printLabelByName: Map<string, string>;
    printDescriptorIndex: number;
    hostOnProgress: ((progress: CompileProgress) => void) | null;
    progressNodesCompiled: number;
    progressNodesTotal: number;
    hostVirtualFiles: Map<string, string> | null;
    hostDiagnostics: CazzilloDiagnostic[] | null;
    hostCwd: string | null;
    expansionSnapshotPlans: WeakMap<Token, ExpansionSnapshotPlan>;
    zpLabelIndex: number;
    zpBaseCache: Map<number, string>;
    zpBaseCachePage: Map<number, string>;
    zpBaseCacheSlotsUsed: number;
    zpXIndex: { address: number, name: string } | undefined;
    zpSeqPtrs: ZpSeqPtr[];
    zpSeqCopyOffset: number | undefined;
    zpSeqRemainder: boolean;
    zpXCountdown: boolean;
    zpSeqArrays: ZpSeqArray[];
    zpSeqAbsoluteY: boolean;
    zpSeqIndexInc: { name: string, address: number } | undefined;
    zpSeqIndexGroupAdd: { name: string, address: number, factor: number } | undefined;
    zpSeqPageY: boolean;
    zpForeachValue: ZpForeachValue | undefined;
    zpScanAccesses: Map<Token,
        { pointer: string, elementSize: number }> | undefined;
    zpScanAdvance: {
        token: Token, pointer: string, elementSize: number,
        indexAddress: number,
    } | undefined;
    zpStridedAccesses: Map<Token,
        { pointer: string, elementSize: number }> | undefined;
    zpStridedYZero: boolean;
    zpStridedAdvance: {
        token: Token,
        pointers: { name: string, elementSize: number }[],
        stepLiteral?: number, stepAddress?: number, stepSize: number,
        // The step variable's own size (1 byte, 2 number), as
        // opposed to stepSize, the advance form being compiled
        // (1 byte form, 2 full form; a number step variable
        // gets both body copies). A number element pointer
        // advances by twice the step: a literal scales at
        // compile time; a variable step's doubled value lives
        // in a ZPC slot computed at entry when one is free
        // (stepSlot), else a byte step adds twice and a number
        // step materialises the doubled step in R0 once per
        // advance (the advance is the body's last statement,
        // so R0 is dead there).
        stepVarSize?: number, stepSlot?: string,
        // The first pointer's high byte also lives in X for
        // the whole loop (loaded at entry, INX on the advance
        // carry), so the tail test compares CPX instead of
        // reloading the high byte the byte advance leaves out
        // of A. Only when the body never touches X.
        xHi?: boolean,
    } | undefined;
    zpByteScalarMax: Map<Token, number>;
    zpByteArrayElemMax: Map<Token, number>;
    zpScalarInterval: Map<Token, ZpInterval>;
    zpExactConstants: Map<Token, number>;
    zpScalarReads: Map<Token, Token[]>;
    zpByteArraysPoisoned: boolean;
    zpRangeUnknownDefs: Set<Token>;
    zpKnownLengths: Map<Token, number>;
    zpUnknownLengths: Set<Token>;
    zpStaticArrays: ZpStaticArray[];
    zpStaticByAssignment: Map<Token, ZpStaticArray>;
    zpStaticByDef: Map<Token, ZpStaticArray>;
    zpDerivedCache: Map<string, string>;
    zpFusedAssignments: Set<Token>;
    zpSingleUseSubstitutions: Map<Token, Token>;
    zpFusedIndexExpr: Map<Token, { expr: Token, key: string }>;
    zpDerivedReusedArrays: Set<number>;
    foreachLabelIndex: number;
    stringTableImageCache: {
        table: string[], count: number, bytes: Uint8Array, offsets: number[],
    } | undefined;
    labelIndex: number;
    stringTable: string[];
    functionIndex: number;
    sourceCode: Record<string, string>;
    vocabulary: Vocabulary;
};

export const S: CompilerState = {
    // Zero-page register code generation (experimental, opt-in).
    // When enabled with the --zp-registers command line flag, a small
    // subset of c64 expressions (literals, fixed-address scalar
    // variables, plus, minus, division/modulo by a power-of-two
    // literal, multiplication by a literal, comparisons, and/or/not,
    // at/change/poke/peek on fixed-address arrays, function calls)
    // is compiled into virtual registers in
    // zero page (expression temporaries R0..R6 at $84..$8F and $92-$93, hot
    // variables allocated in R8..R13 at $94..$9F, TOS = STACKACCESS at
    // $80-$81, NOS at $82-$83) instead of going through the 16-bit
    // data stack.
    // Everything not supported by the register path keeps using the
    // existing stack based generation, and with the flag off the
    // generated code is unchanged.
    zpRegistersEnabled: false,
    // Compilation-wide target, set beside zpRegistersEnabled in
    // main()/compileCazzillo(): the zp pool defaults, the zero-page
    // EQU map and the VCS subset checks key on it. The VCS (Atari
    // 2600, 6507) shares the C64 6502 code generation; what differs
    // is the memory map: 128 bytes of RAM at $80-$FF, TIA registers
    // at $00-$2C, a 4 KB ROM at $F000-$FFFF, no heap, no print.
    compileTarget: "c64",
    // Numeric semantics (decided 2026-12-21, Long added
    // 2026-12-22): Byte is unsigned
    // 8 bit wrapping modulo 256; Number is an unsigned machine
    // word wrapping modulo 2^w at the target width (16 on the
    // C64, 64 on FreeBSD). Comparisons, division, modulo and
    // printing are unsigned on every target. Division by zero is
    // defined RISC-V style everywhere, simulator and macro engine
    // included: quotient all ones at the type width, remainder
    // the dividend. The simulator masks Number to the width of
    // the target it compiles for, so macro arithmetic wraps like
    // the runtime; the standalone simulator is 16 bit, because
    // its role is predicting the C64. An out-of-range literal is
    // a compile-time error; negative literals stay modulo
    // notation (-1 is 65535 on the C64 everywhere).
    // targetNumberWidth is compilation-wide state like
    // zpRegistersEnabled: set before tokenizing in main() and
    // compileCazzillo(), reset in resetCompilerState(). Macro
    // expansion templates bake it in through optimize() folding,
    // which is why they are per-compilation too.
    targetNumberWidth: 16,
    zpPoolConfigured: undefined,
    zpAllocationComments: [],
    // Function-call support in the register path: signatures that must
    // stay on the classic path (referenced as a value, reassigned,
    // recursive/cyclic, or with inline asm in the body), computed by
    // prepareZpFunctionCalls() before code generation, and the static
    // spill slot definitions emitted with the runtime.
    zpUnsafeSignatures: new Set<FunctionSignature>(),
    zpSpillSlotDefinitions: [],
    // Labels the generated code (prelude/init plus user code) calls
    // with JSR/JMP (call on FreeBSD), collected by compile() for the
    // prog token just before its generateAsm emits the runtime.
    // nakedBodiesAsm emits exactly the naked bodies reachable from
    // these roots. Undefined outside that window; reset between
    // compilations in resetCompilerState().
    nakedCodegenRoots: undefined,
    // Multiplication CSE (register path): a generic multiplication
    // of two scalar variables whose result a later identical
    // multiplication provably reuses is stored to a static slot at
    // the first evaluation and loaded at the reuse sites, keyed by
    // token identity so only the analysed occurrences transform.
    // See zpMultCseAnalyseConditionBody / zpMultCseAnalyseBlock.
    zpMultCseStores: new Map<Token, string>(),
    zpMultCseReuses: new Map<Token, string>(),
    // Divmod CSE (register path): the generic division loop
    // produces quotient and remainder together, so a div whose
    // matching mod (same scalar operands, or the other way round)
    // appears in a later statement of the same block, with the
    // operands provably unchanged in between, stores the other
    // result to a static slot and the matching operation loads
    // it instead of dividing again. See zpDivModCseAnalyseBlock.
    // The emitted set records which store sites actually took
    // the register path: a reuse whose store fell back to the
    // classic path divides normally instead of loading a slot
    // nobody wrote.
    zpDivModCseStores: new Map<Token, string>(),
    zpDivModCseReuses: new Map<Token, { slot: string, store: Token }>(),
    zpDivModCseEmitted: new Set<Token>(),
    // Function bodies whose final expression the register path can
    // compile with the result left in R0, mapped to that final
    // expression token. Computed by prepareZpFunctionCalls().
    zpRegisterResultBodies: new Map<Token, Token | undefined>(),
    // Void function bodies duplicated for the register entry point
    // (statements compiled normally, plain RTS, no result anywhere).
    zpRegisterVoidBodies: new Set<Token>(),
    // Function inlining in the zp backend (design settled with
    // Perekk): an automatic heuristic over body size, call-site
    // count and call-site hotness, bypassed in both directions by
    // the inline/noinline definition directives. --no-inline
    // switches off automatic and forced inlining alike, for debug
    // and honest call-cost benchmarks; a noinline directive is
    // respected regardless. Classic code generation never inlines:
    // the directives are parsed and validated in both backends so
    // the same source compiles everywhere, and the simulator
    // accepts and ignores them. prepareZpFunctionCalls() decides
    // per call site and records a plan here; compileZpCall() emits
    // the body at the site instead of a JSR. A signature whose
    // every call site is inlined in a provably zp-reachable
    // position has its standalone body suppressed entirely.
    zpNoInline: false,
    zpInlineSites: new Map<Token, ZpInlinePlan>(),
    zpInlineSuppressedSignatures: new Set<FunctionSignature>(),
    // Signatures whose classic entry body is dead in the zp
    // build: the body has a duplicated ZPCALL copy, the address
    // is never taken (not unsafe), and every call site provably
    // compiles as a zp call or inline expansion, so no classic
    // caller can reach CALL_<n> through the function slot.
    // Only the ZPCALL copy is emitted, with no definition-point
    // address push or slot store. Computed by
    // prepareZpFunctionCalls(); classic builds never see it.
    zpClassicDeadSignatures: new Set<FunctionSignature>(),
    // Signatures with a shared (non-duplicated) body whose
    // classic entry is dead by the same site proof: the body
    // still compiles once with its classic final expression
    // and stack result, entered only at ZPCALL with parameter
    // slots already written, so the CALL_<n> label, parameter
    // pops and definition-point address push/store are dead.
    zpClassicEntryDeadSignatures: new Set<FunctionSignature>(),
    zpInlineStack: [],
    zpReturnStack: [],
    zpAccumulatorInlinePlans: new Set<ZpInlinePlan>(),
    // Allocation analysis (opt-in report, --alloc-report). Whole-program:
    // it inventories variables and contexts, builds the call graph and
    // works out which variables could share one address because their
    // lifetimes never overlap. The report itself is read-only; with
    // --zp-registers the same analysis drives the actual allocation of
    // hot variables into the R8..R13 zero-page pool.
    allocReportEnabled: false,
    // Zp fallback report (opt-in, --zp-fallback-report /
    // compileCazzillo zpFallbackReport): every statement the
    // zp dispatch could not compile in registers and emitted
    // through the classic stack path instead, aggregated by
    // category and source location. Read-only: collecting it
    // changes no generated code, and with the option off
    // nothing is recorded or printed. Counts are emitted
    // occurrences, so a statement in a duplicated function
    // body counts once per emitted copy.
    zpFallbackReportEnabled: false,
    zpFallbackEntries: new Map<string, ZpFallbackEntry>(),
    compilerLogLevel: "verbose",
    romArrayTables: new Map<Token, RomArrayTable>(),
    romArrayLabelIndex: 0,
    // --- foreach ---
    // Syntax, single form: foreach arr 'i' 'v' [ body ]
    // The binders are literal words, like the variable of the loop
    // macro. '_' as the index binder defines no index. The iterable
    // is a single token in this first version: an array or string
    // variable, or a string literal; anything else must be assigned
    // to a variable first, which keeps the binder and body positions
    // fixed for the parser.
    //
    // The central mechanism is preprocessForeach(), reached through
    // preprocessTokens when groupByExpectedArityOutZero scans the
    // foreach token, before it recurses into the body block. It
    // validates the binders, derives the element type from the
    // iterable definition and inserts synthetic definitions for i
    // (Number) and v (element type) into the body block context, so
    // print i inside the body resolves in that context and shadows
    // any outer i, and the usual allocation machinery
    // (assignAddressToLocalWords, sizeOfContext, hot-variable
    // analysis) treats the binders like declared variables. The scan
    // state (cursor, end, hidden index, started flag for the
    // simulator) lives in hidden synthetic variables in the context
    // enclosing the foreach, with __foreach_ names unique per site
    // (checked against user definitions), so nested loops
    // cannot collide and the state survives body execution, which
    // the body context itself does not in the simulator (it is
    // reserved and released every iteration).
    foreachSiteIndex: 0,
    // Global gensym counter for the whole compilation. It is NOT
    // reset per macro invocation: each macro runs in a separate
    // expansion program, so a local counter would regenerate the
    // same __gN names and nested expansions would collide.
    gensymIndex: 0,
    // Fresh id for every macro expansion, stamped into word
    // metadata so provenance can tell expansions apart.
    macroExpansionIndex: 0,
    macroGroupIndex: 0,
    // Definition-site resolution (hygiene phase 3, step 4): a free
    // template reference is renamed to a reserved alias
    // __d<contextId>_<name> registered in the context that owns
    // the definition visible where the macro was defined, pointing
    // at the very same VarDefinitionSpec. Lookup from the call
    // site then walks past any caller shadowing of <name> (the
    // alias is not shadowed) and finds the definition-context
    // one, with correct context levels for locals. Alias entries
    // are not extra variables: size/offset/address/allocation
    // walks skip them, and the asm label maps back to <name>.
    definitionAliasRegistry: new Map<string, { originalName: string, ownerContext: Context }>(),
    contextAliasNames: new WeakMap<Context, Set<string>>(),
    contextIds: new WeakMap<Context, number>(),
    contextIdIndex: 0,
    expansionScopeRoot: { parent: undefined, definition: undefined, template: undefined, clonePlan: undefined, children: new WeakMap() },
    // Default declaration for a function parameter in the
    // expansion program, cached per parameter token so the
    // completeCode list doMacro derives has stable token
    // identity for the trie (it used to be re-tokenized and
    // re-grouped on every expansion).
    parameterDefaultCache: new WeakMap<Token, Token>(),
    printDescriptors: [],
    printDescriptorByKey: new Map<string, PrintDescriptor>(),
    printLabelByName: new Map<string, string>(),
    printDescriptorIndex: 0,
    hostOnProgress: null,
    progressNodesCompiled: 0,
    progressNodesTotal: 0,
    hostVirtualFiles: null,
    hostDiagnostics: null,
    hostCwd: null,
    expansionSnapshotPlans: new WeakMap<Token, ExpansionSnapshotPlan>(),
    zpLabelIndex: 0,
    // Array-base pointer cache (LICM for the register path). Inside
    // a while body, the data pointer of an array is loop-invariant
    // unless the array variable is reassigned or a call can
    // reassign it (or clobber the cache slots with its own loop).
    // When the body contains no call, no inline asm, no poke to a
    // cache slot and no assignment to the array variable, the base
    // is loaded once before the loop into a dedicated zero-page
    // pointer ZPC0-ZPC3 ($A3-$AA, unused by the KERNAL; the jiffy
    // clock at $A0-$A2 is untouched) and every at/change in the body
    // is LDA/STA (ZPCn),Y with no base reload through TOS. Nested
    // loops allocate distinct slots (four total); a loop that cannot
    // get slots, or whose body may invalidate the cache, keeps the
    // TOS reload. Element size 2 with a byte index also caches
    // base+256 in a second slot when one is free: the doubled index
    // offset carries into the next page from index 128 on, and the
    // access branches on that carry instead of advancing a cached
    // pointer in place. Poke aliasing the array slot itself is the
    // same assumption the hot-variable pool already makes.
    zpBaseCache: new Map<number, string>(),
    zpBaseCachePage: new Map<number, string>(),
    zpBaseCacheSlotsUsed: 0,
    // Loop index in the X register (see zpXIndexPlan): while a
    // counted byte loop compiles its body, the index variable lives
    // in X, not in its slot. Reads of the variable compile to TXA,
    // at/change with the variable as byte index transfer X to Y,
    // inc is INX and the guard/remainder tests are CPX. The slot is
    // written back once after the loop, so the variable is correct
    // for whatever reads it next. Direct zero-page operand use of
    // the variable is disabled while X holds it: the slot is stale.
    zpXIndex: undefined,
    zpSeqPtrs: [],
    zpSeqCopyOffset: undefined,
    // Remainder loop of a counted form: sequential element
    // accesses keep the pointer form at copy offset 0 and the
    // index inc advances the pointer by one element, while
    // sequential poke/peek pointers keep their plain form.
    zpSeqRemainder: false,
    // Group countdown form: X counts unrolled groups down, not
    // the index, which is dead in the body (only sequential
    // accesses and the inc mention it). The index inc in a group
    // copy is a no-op; the remainder index is reconstructed at
    // entry and loaded into X for the remainder loop.
    zpXCountdown: false,
    zpSeqArrays: [],
    // Absolute,Y sequential form: Y holds the byte offset of the
    // current element from the static label, unrolled copies add
    // their copy offset to the label, and no LDY/INY per access
    // is emitted. Only bodies that cannot clobber Y take it.
    zpSeqAbsoluteY: false,
    // The loop index inc statement advances the sequential
    // element pointers in the last unrolled copy, whether the
    // index lives in X or in its slot.
    zpSeqIndexInc: undefined,
    // Number index in its slot, dead in the body (every mention
    // is the inc or a sequential access index expression): the
    // slot is advanced by the whole unroll factor in the last
    // copy instead of a 16-bit INC per copy, and the remainder
    // loop increments it per iteration as usual, so the slot
    // holds the exact index at every guard, remainder and exit
    // point and is only stale inside an unrolled group, where
    // nothing reads it.
    zpSeqIndexGroupAdd: undefined,
    // Page form of the sequential counted loop (see
    // zpSeqPageBodyOk): Y holds the offset within the current
    // 256-element page, accesses are LDA/STA (pointer),Y with
    // no LDY, and the index inc is absorbed into the page
    // advance. Only byte elements at constant offset zero.
    zpSeqPageY: false,
    zpForeachValue: undefined,
    // Scan cursor (see zpScanPlan): a while i < bound whose body
    // ends with inc i and accesses an array at i, where the body
    // may contain a nested loop (the sieve scan marking multiples
    // in an inner strided loop is the shape). A ZPC pointer holds
    // base + size*i, initialised at entry and advanced beside the
    // inc; the index slot itself stays exact every iteration, so
    // reads of i elsewhere in the body keep working and no exit
    // reconstruction or end pointer is needed. Accesses at i load
    // and store through the cursor; accesses at other indices
    // keep their plain form.
    zpScanAccesses: undefined,
    zpScanAdvance: undefined,
    // Strided pointer strength reduction (see zpStridedPlan):
    // inside a while m < bound whose body accesses byte or
    // number arrays at m and ends with m: m + step for an
    // invariant step, each array gets a ZPC pointer to
    // element[m], initialised to base+size*m at entry and
    // advanced by size*step where the advance statement sits;
    // accesses are LDA/STA (pointer),Y with Y=0 for the low
    // byte and Y=1 for a number element's high byte. The index
    // slot lags for the whole loop (reads of m outside the
    // accesses exclude the transform) and is reconstructed as
    // (pointer-base)/size at exit, so its final value is exact.
    // The loop test compares the first pointer against an end
    // pointer base+size*bound in another ZPC slot, under a
    // runtime no-wrap guard with a plain-loop fallback.
    zpStridedAccesses: undefined,
    // True while compiling a strided body whose emitted code
    // provably preserves Y (see zpAsmWritesY): Y is loaded
    // with zero once at loop entry, so the strided accesses
    // omit their per-access LDY #0.
    zpStridedYZero: false,
    zpStridedAdvance: undefined,
    // Byte range analysis (whole program, register path only). For
    // every byte scalar and byte array element it computes a sound
    // upper bound on the values it can hold, by fixpoint over all
    // assignments, array literal elements and change writes in the
    // program (function bodies included, macro bodies excluded:
    // they run at compile time). Bounds are keyed by the definition
    // token, not the address, because slots are shared between
    // contexts. A variable with no collected assignment (a function
    // parameter, a struct field) bounds at 255. Writes through an
    // alias the analysis cannot track -- change through a non-global
    // byte array, an array passed to a function, an array variable
    // assigned from another array -- poison every array bound to
    // 255. Poke and inline asm are assumed not to write into
    // compiler-managed variable or array storage, the same
    // assumption the base cache already makes for the array slot
    // itself, extended here to the elements. The one consumer is
    // the derived-pointer strength reduction below, which needs a
    // proof that expr + invariant cannot wrap modulo 256.
    zpByteScalarMax: new Map<Token, number>(),
    zpByteArrayElemMax: new Map<Token, number>(),
    zpScalarInterval: new Map<Token, ZpInterval>(),
    // Scalars proven to hold one exact value at every read: a
    // single top-level declaration assignment with an exact
    // interval and no other write anywhere. A merely exact joined
    // interval is not enough, because a read could precede the
    // assignment or skip it on a branch.
    zpExactConstants: new Map<Token, number>(),
    zpScalarReads: new Map<Token, Token[]>(),
    zpByteArraysPoisoned: false,
    zpRangeUnknownDefs: new Set<Token>(),
    // Compile-time known length of an array/string variable, when
    // every assignment in the program gives it the same literal
    // length. Any other assignment (alias, call result, parameter,
    // a different length) makes it unknown. Consumers: counted-loop
    // bounds (while i < tab # unrolls and takes X like a literal
    // bound) and the byte range of a lenght expression.
    zpKnownLengths: new Map<Token, number>(),
    zpUnknownLengths: new Set<Token>(),
    zpStaticArrays: [],
    zpStaticByAssignment: new Map<Token, ZpStaticArray>(),
    zpStaticByDef: new Map<Token, ZpStaticArray>(),
    zpDerivedCache: new Map<string, string>(),
    zpFusedAssignments: new Set<Token>(),
    // Single-use local substitution (see zpSingleUseAtSubstitution):
    // a read token mapped to the at expression whose value the
    // local would have held, active only while the consuming
    // final expression compiles.
    zpSingleUseSubstitutions: new Map<Token, Token>(),
    zpFusedIndexExpr: new Map<Token, { expr: Token, key: string }>(),
    // Arrays whose base slot currently holds a derived pointer for
    // an enclosing loop: a nested derived candidate for the same
    // array must take a free slot or skip, never reuse (its restore
    // would write the plain base over the outer derived pointer).
    zpDerivedReusedArrays: new Set<number>(),
    // foreach on the c64, classic and --zp-registers alike: the scan
    // itself is a sequential cursor, never an indexed at. The
    // iterable address and length are snapshotted once into the
    // hidden cursor/end slots (end = address + length * element
    // size, a shift since element sizes are powers of two), so
    // reassigning the iterable variable in the body cannot change
    // the scan, while change to a future element is seen when the
    // cursor reaches it. Each iteration copies the element at the
    // cursor into the v slot (a snapshot: assigning v does not write
    // back) and the hidden index into the i slot, but only for
    // binders that survived unused-code removal; an unread index is
    // not maintained at all. The body compiles through the normal
    // machinery, so under --zp-registers its statements use the
    // register path where supported and fall back to the classic
    // stack path where not. Cursor, end and index live in
    // fixed-address slots, not in R0-R6/TOS/Y, which body statements
    // and calls clobber. The element copy goes through TOS as the
    // indirect pointer, reloaded from the cursor slot every
    // iteration, so correctness never depends on the cursor winning
    // a zero-page hot-pool slot. Nothing is pushed on the data stack
    // across the body, so return inside the body needs no cleanup.
    foreachLabelIndex: 0,
    // Cached heap image of the string table (bytes + offset of
    // each string), extended incrementally: within a compilation
    // the table only grows by appends, and resetCompilerState
    // replaces the array, which invalidates the cache by
    // identity. Layout matches storing each string in order,
    // empty strings occupying one byte.
    stringTableImageCache: undefined,
    labelIndex: 0,
    stringTable: [],
    functionIndex: 0,
    sourceCode: {},
    vocabulary: undefined as unknown as Vocabulary,
};

export function resetCompilerState() {
    S.zpRegistersEnabled = false;
    S.compileTarget = "c64";
    S.zpNoInline = false;
    S.zpPoolConfigured = undefined;
    S.zpInlineSites = new Map();
    S.zpInlineSuppressedSignatures = new Set();
    S.zpClassicDeadSignatures = new Set();
    S.zpClassicEntryDeadSignatures = new Set();
    S.zpInlineStack = [];
    S.zpReturnStack = [];
    S.targetNumberWidth = 16;
    S.zpAllocationComments = [];
    S.zpUnsafeSignatures = new Set<FunctionSignature>();
    S.zpSpillSlotDefinitions = [];
    S.nakedCodegenRoots = undefined;
    S.zpMultCseStores = new Map<Token, string>();
    S.zpMultCseReuses = new Map<Token, string>();
    S.zpDivModCseStores = new Map<Token, string>();
    S.zpDivModCseReuses = new Map<Token, { slot: string, store: Token }>();
    S.zpDivModCseEmitted = new Set<Token>();
    S.zpRegisterResultBodies = new Map<Token, Token>();
    S.zpRegisterVoidBodies = new Set<Token>();
    S.allocReportEnabled = false;
    S.zpFallbackReportEnabled = false;
    S.zpFallbackEntries = new Map();
    S.compilerLogLevel = "verbose";
    S.foreachSiteIndex = 0;
    S.gensymIndex = 0;
    S.macroExpansionIndex = 0;
    S.macroGroupIndex = 0;
    // Definition-site aliases (phase 3) name contexts of the
    // previous compilation: leaving them registered makes the
    // next compilation in the same process resolve alias
    // placeholders against dead contexts (checkForUnusedCode
    // crashed on a spec whose reference was never set), and
    // the context counter kept growing so alias names in the
    // asm differed from a fresh process. The WeakMaps keyed
    // by context (contextAliasNames, contextIds) need no
    // clearing: their entries die with the old contexts.
    S.definitionAliasRegistry.clear();
    S.contextIdIndex = 0;
    // Incremental expansion scope templates are per
    // compilation: they key on this compilation's definition
    // tokens and bake in compilation-wide switches.
    S.expansionScopeRoot = { parent: undefined, definition: undefined, template: undefined, clonePlan: undefined, children: new WeakMap() };
    S.parameterDefaultCache = new WeakMap();
    S.zpLabelIndex = 0;
    S.zpBaseCache = new Map<number, string>();
    S.zpBaseCachePage = new Map<number, string>();
    S.zpBaseCacheSlotsUsed = 0;
    S.zpXIndex = undefined;
    S.zpSeqPtrs = [];
    S.zpSeqArrays = [];
    S.zpSeqIndexInc = undefined;
    S.zpSeqCopyOffset = undefined;
    S.zpByteScalarMax = new Map();
    S.zpByteArrayElemMax = new Map();
    S.zpScalarInterval = new Map();
    S.zpExactConstants = new Map();
    S.zpScalarReads = new Map();
    S.zpByteArraysPoisoned = false;
    S.zpRangeUnknownDefs = new Set();
    S.zpDerivedCache = new Map();
    S.zpFusedAssignments = new Set();
    S.zpSingleUseSubstitutions = new Map();
    S.zpFusedIndexExpr = new Map();
    S.zpDerivedReusedArrays = new Set();
    S.zpStaticArrays = [];
    S.zpStaticByAssignment = new Map();
    S.zpStaticByDef = new Map();
    S.romArrayTables = new Map();
    S.romArrayLabelIndex = 0;
    S.zpSeqAbsoluteY = false;
    S.zpSeqPageY = false;
    S.zpSeqRemainder = false;
    S.zpXCountdown = false;
    S.zpForeachValue = undefined;
    S.foreachLabelIndex = 0;
    S.labelIndex = 0;
    S.stringTable = [];
    S.printDescriptors = [];
    S.printDescriptorByKey = new Map();
    S.printLabelByName = new Map();
    S.printDescriptorIndex = 0;
    S.functionIndex = 0;
    S.sourceCode = {};
}
