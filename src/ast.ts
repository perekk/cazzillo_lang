// Leaf layer of the compiler: core AST types, diagnostics,
// numeric semantics, the shared mutable compiler state
// (S, reset by resetCompilerState) and the shared leaf
// helpers every phase needs (word lookup, type sizing,
// print descriptors, operand typing). This module imports
// nothing from the rest of the compiler; everything else
// imports it. See docs/refactor-plan.md, stages 2, 4, 5 and 6.

// The one version string of the compiler: the CLI banner
// prints it, hosts may read it from here. Bump it here only.
export const CAZZILLO_VERSION = "0.0.2";

// Compiler log level. "normal" is the default everywhere: the
// CLI prints a four-line summary (version, macro expansions
// and their time, parsing time, compiling time) plus the
// program's own output, and nothing else. "verbose" is the
// historical debug behaviour: AST dumps, macro-expansion
// tracing, address-assignment chatter and simulator step
// tracing all go to console.log (--verbose). "quiet" drops
// every compiler line except diagnostics and explicitly
// requested reports (--alloc-report, --show-macro-expansion);
// simulator program output is the program's, not the
// compiler's, and stays. The tracing sites check the level
// BEFORE formatting anything (tokenToString, stack dumps), so
// normal/quiet compilations do not pay for output nobody
// reads -- the verbose default used to cost ~30% and tens of
// megabytes of dump on a three-line program.
export type CompilerLogLevel = "quiet" | "normal" | "verbose";

export type TokenType = "literal" | "plus" | "minus" | "mult" | "div" | "mod" | "__prin" | "emit" | "not" |
    "lt" | "lteq" | "eq" | "gt" | "gteq" | "and" | "or" | "band" | "bor" | "bxor" | "bnot" | "shl" | "shr" | "open_brackets" | "open_ref_brackets" | "open_lit_brackets" | "close_brackets" |
    "if" | "either" | "block" | "ref_block" | "array_block" | "word_block" | "syntax_block" | "set_word" | "lit_word" | "word" | "while" | "foreach" | "foreach_field" | "loop_exit" | "loop_next" | "loop_step" |
    "poke" | "peek" | "cast_byte" | "cast_number" | "cast_string" | "cast_word" | "cast_syntax" | "cast_bool" | "cast_long" | "cast_sbyte" | "cast_snumber" | "cast_slong" | "cast_2long" | "cast_s2long" | "cast_derived" | "number" | "string" | "word_type" | "syntax_type" |
    "byte" | "bool" | "long" | "sbyte" | "snumber" | "slong" | "2long" | "s2long" | "addr" | "str_join" | "lenght" | "prog" | "inc" | "dec" | "struct" | "derive" | "arrow" | "set_arrow" | "new" | "record" |
    "array" | "array_type" | "rom_array" | "rom_array_type" | "at" | "change" | "include" | "return" | "asm" |
    "error" | "literal_decl" | "gensym" | "any" | "postfix" | "infix" | "prefix" | "priority" | "naked" | "sim" | "inline" | "noinline" | "group"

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

export type Target = "c64" | "vcs" | "vic20" | "linux" | "freebsd" | "amiga" | "sharp" | "sim";

// VIC-20 memory layouts, one per RAM expansion (see
// docs/vic20-plan.md): installing RAM moves BASIC and the
// screen so BASIC keeps the largest contiguous run. A layout
// fixes the program origin (BASIC stub), screen and colour
// RAM bases, and the reserved top of the contiguous area:
// 768 bytes of absolute variable slots below one data-stack
// page. Code, runtime, strings, BSS and the heap must stay
// below slotBase (the heap guard). On unexpanded/3k the
// reserved block ends at $1C00, leaving $1C00-$1DFF for the
// classic redefinable charset under the $1E00 screen.
export type Vic20Ram = "unexpanded" | "3k" | "8k" | "16k" | "32k";
export type Vic20Layout = {
    ram: Vic20Ram, origin: number, screen: number, colorRam: number,
    slotBase: number, stackBase: number, top: number,
    // $9005 high nibble (screen address bits 13-10) and
    // $9002 bit 7 (screen address bit 9).
    vicScreenReg: number, vicColsReg: number,
};
export const VIC20_LAYOUTS: Record<Vic20Ram, Vic20Layout> = {
    "unexpanded": { ram: "unexpanded", origin: 0x1001, screen: 0x1e00, colorRam: 0x9600, slotBase: 0x1800, stackBase: 0x1b00, top: 0x1e00, vicScreenReg: 0xf0, vicColsReg: 0x96 },
    "3k": { ram: "3k", origin: 0x0401, screen: 0x1e00, colorRam: 0x9600, slotBase: 0x1800, stackBase: 0x1b00, top: 0x1e00, vicScreenReg: 0xf0, vicColsReg: 0x96 },
    "8k": { ram: "8k", origin: 0x1201, screen: 0x1000, colorRam: 0x9400, slotBase: 0x3c00, stackBase: 0x3f00, top: 0x4000, vicScreenReg: 0xc0, vicColsReg: 0x16 },
    "16k": { ram: "16k", origin: 0x1201, screen: 0x1000, colorRam: 0x9400, slotBase: 0x5c00, stackBase: 0x5f00, top: 0x6000, vicScreenReg: 0xc0, vicColsReg: 0x16 },
    "32k": { ram: "32k", origin: 0x1201, screen: 0x1000, colorRam: 0x9400, slotBase: 0x7c00, stackBase: 0x7f00, top: 0x8000, vicScreenReg: 0xc0, vicColsReg: 0x16 },
};
export const VIC20_RAM_NAMES = Object.keys(VIC20_LAYOUTS) as Vic20Ram[];
export function vic20Layout(): Vic20Layout {
    return VIC20_LAYOUTS[S.vic20Ram];
}


export type UserType = ["usertype", string];

// derive Nome Base: a new nominal type over a core scalar
// (Byte, SByte, Number, SNumber, Long, SLong, 2Long,
// S2Long). Representation and value semantics are the
// base's; identity and operations are not: a derived value
// is never interchangeable with its base, and operators
// resolve only through library overloads. The base travels
// in the type so sizing and code generation never need to
// look the declaration up; the declaration itself lives in
// the definition table (VarDefinitionDerived). The name is
// global like every other definition, and the explicit
// representation casts (!Nome / !Base) may be written
// anywhere: derive has no file concept.
export type DerivedBase = "byte" | "sbyte" | "number" | "snumber"
    | "long" | "slong" | "2long" | "s2long";
export type DerivedType = ["derived", string, DerivedBase];

export const DERIVED_BASES: Record<string, DerivedBase> = {
    Byte: "byte", SByte: "sbyte", Number: "number", SNumber: "snumber",
    Long: "long", SLong: "slong", "2Long": "2long", S2Long: "s2long",
};

export function isDerivedType(t: ValueType | undefined): t is DerivedType {
    return Array.isArray(t) && t[0] === "derived";
}

// The representation a value physically travels as: a
// derived type is its base, everything else is itself.
// Identity checks never use this; sizing, stack layout and
// simulator storage do.
export function representationType(t: ValueType): ValueType {
    return isDerivedType(t) ? t[2] : t;
}

export function containsDerivedType(t: ValueType | undefined): boolean {
    if (!Array.isArray(t)) return false;
    if (t[0] === "derived") return true;
    if (t[0] === "usertype") return false;
    return t[1] !== "any" && containsDerivedType(t[1] as ValueType);
}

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

// Syntax (macro structure prototype): a compile-time-only
// opaque handle to an immutable snapshot of a grouped AST
// subtree. Like Word it carries a qualifier for the value
// the subtree produces (Syntax Bool, Syntax any); unlike
// Word it never flattens to token text while travelling
// through macro execution. The qualifier is required, as
// for Word, so array Syntax any is the sequence capture.
export type SyntaxType = ["syntax", ValueType | "any"];

export type ValueType = DerivedType | "number" | "byte" | "long" | "sbyte" | "snumber" | "slong" | "2long" | "s2long" | "string" | "bool" | "void" | "never" | "addr" | "record" | UserType | ArrayType | RomArrayType | AddressType | WordType | SyntaxType;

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
    // Syntactic context marks (hygiene contexts, Scheme
    // syntax-case style): every name knows where it comes
    // from. A template materialised during macro expansion
    // E adds mark "tpl:E" to its authored tokens; a macro
    // capture during expansion E adds "cap:E" to the
    // captured tokens. Spliced values keep their marks
    // unchanged. A template declaration binds a reference
    // only when the declaration's marks are a subset of
    // the reference's: a name declared in a template of
    // macro M and referenced in another template of M
    // carries tpl:M on both sides even when an inner
    // macro (either, cond) captured the second template
    // and added its cap mark in between, while a caller
    // reference carries cap:M, never tpl:M, and is not
    // captured by the template binder.
    marks?: string[] | undefined,
};

// One word of a macro expansion as returned by the
// compile-time simulator: text plus provenance.
export type MacroExpansionWord = {
    text: string,
    metadata: WordMetadata,
};

// What a macro expansion returns to doMacro: the classic
// word+metadata list, or one Syntax tree inserted without
// re-tokenising its text.
export type MacroExpansionResult =
    | { kind: "words", words: MacroExpansionWord[] }
    | { kind: "syntax", token: Token };

// What preprocessForeach() worked out about a foreach token: the
// iterable and element types, the binder names ('_' index means
// indexName is undefined) and the hidden state variable names
// (cursor/end/index/started, unique per foreach site). Stored on
// the token so typecheck, sim and codegen all read the same facts
// and preprocessing stays idempotent.
// foreach-field (simulator / compile-time only for now):
// foreach-field persona nome tipo valore [ body ] iterates
// the fields of a struct value; nome and tipo are Strings,
// valore is always array Word (scalar wrapped [10], array
// field [[1 2 3]], struct field its field block). When the
// first argument is an array Word carrying a struct block
// (the valore of an outer foreach-field), structName is
// resolved in the simulator from the side table.
export type ForeachFieldInfo = {
    structName: string | undefined,
    argType: ValueType,
    nomeName: string,
    tipoName: string,
    valoreName: string,
    indexName: string,
    startedName: string,
    addressName: string,
    lengthName: string,
};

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
    // DCE plan build stamp: definition token -> node index
    // in the plan build named by dceNodeEpoch. Builds are
    // sequential and the epoch is checked, so a stamp from
    // another template's plan is never read. This replaces
    // a Map<Token, node> probed for every token the
    // reference walk enters and exits.
    dceNodeEpoch?: number,
    dceNodeIndex?: number,
    parameterReversed?: boolean,
    functionSignature?: FunctionSignature,
    foreachInfo?: ForeachInfo,
    foreachFieldInfo?: ForeachFieldInfo,
    // Guard-refined upper bound on this read, stamped by the
    // integer range analysis when an enclosing while/if/either
    // condition proves the variable below a bound at this
    // program point (see analyzeZpByteRanges).
    zpRangeHi?: number,
    // Guard-refined lower bound on this read, the
    // mirror stamp for while/if/either conditions
    // proving the variable above a bound (and the
    // inverse bound in an either else branch).
    zpRangeLo?: number,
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
    // Marks the grouped iterable expression of a foreach:
    // the parser cut it by arity balance and grouped it
    // before the body, so the element type could declare
    // the binders. The scan then counts it as the one
    // value it is, without regrouping it (an either or a
    // string join would otherwise claim its operands a
    // second time). Cleared by flattening and cloning,
    // where the expression regroups from flat tokens.
    preGrouped?: boolean,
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
    // Direct self call in tail position (tail recursion
    // guarantee, stage 1): the call is the last token of
    // the last block on its path -- last body expression,
    // last expression of an either/cond/if branch in tail
    // position, or the expression of a return. A call
    // inside a child token (n * fact n - 1) is not tail.
    // Stamped by the parser after macro expansion, when
    // the signature is registered; simulator and x86
    // turn it into a jump reusing the activation, other
    // backends still emit an ordinary recursive call
    // (declared stage limit).
    tailCall?: boolean,
    // Syntax capture argument (a syntax_block token): the
    // grouped elements as immutable snapshots, cloned at
    // the call site with caller contexts and provenance
    // preserved. The simulator registers one opaque handle
    // per element; syntaxSingle marks the one-element form
    // captured for a plain Syntax parameter, whose value
    // is the handle itself instead of an array of handles.
    syntaxElements?: Token[],
    syntaxSingle?: boolean,
    // A contextual marker in an array Syntax capture: an
    // undefined word occupying a whole element, converted
    // to the lit-word the user could have written ('else').
    // The macro reads parola/tipo/figli exactly as for the
    // explicit form; the flag only stops the marker being
    // spliced into generated code uninterpreted.
    syntaxMarker?: boolean,
    // Bare Word in type position (Syntax Word, a binder
    // parameter): the produced type of a name, Word any
    // with no type argument following. Distinct from
    // Word any / Word Number, whose type argument is a
    // child token.
    bareWordType?: boolean,
    // A name captured at a Syntax Word ordinal: splicing
    // it as {var} writes a reference to the binder the
    // macro declares with '{var}, not a word literal.
    syntaxBinder?: boolean,
    // A reference inside a Syntax capture to a name the
    // receiving macro binds (loop body reading its
    // binder): unknown where written, resolved where the
    // captured code lands after the splice.
    syntaxBinderReference?: boolean,
    // An array Syntax capture of a macro that also takes
    // a Syntax Word binder: element grouping defers to
    // prepareSyntaxCapture, when the binder name is known
    // and can be declared in the capture context, so
    // body references to it typecheck as the binder.
    syntaxDeferredCapture?: boolean,
    // A Syntax subtree spliced into a !syntax template:
    // when the expansion is flattened back to tokens the
    // subtree keeps its boundary as a transparent group,
    // exactly like a structural array Word splice.
    syntaxSplice?: boolean,
    // One token of a flat array Word splice inside a
    // !syntax template: it regroups with the surrounding
    // template (no boundary), but it keeps resolving in
    // the context it was written in, like a Syntax splice
    // node, instead of taking the template context.
    flatSplice?: boolean,
    // A macro call grouped but not expanded (inside a
    // Syntax capture body or a !syntax template) whose
    // expansion value type is not known until the splice
    // regroups it: type checking defers to that regroup.
    deferredMacro?: boolean,
    // A block born from a macro expansion that regroups
    // inside a Syntax capture (the [a > 1] operand blocks
    // of an and expansion): it is not a capture element,
    // so its contents group and expand normally instead
    // of deferring like a captured body.
    syntaxExpansion?: boolean,
    // A splice group whose childs group late, when the
    // enclosing sequence segment parses: grouping them
    // during the scan would expand a macro inside the
    // group before a declaration earlier in the sequence
    // has registered (case binds its gensym value, then
    // the either group compares it).
    groupDeferred?: boolean,
    // Provenance of a literal folded from an arithmetic
    // infix (`10 + 3` becoming 13): the silent-capture
    // warning reads it to tell `h 10 + 3` (h captured
    // [10 + 3]) from `h 13` as written. Diagnostic only;
    // code generation never looks at it.
    captureFold?: { operator: string, captured: string, left?: string },
    // Concrete labels of a while whose body holds a
    // loop-exit / loop-next, allocated by the classic
    // 6502 emitter between its child prelude and emit
    // of the same node (the jump tokens compile as
    // their own nodes, so @ numbering cannot name the
    // loop's labels). Reallocated on every emission of
    // the node, so classic/zp copies never share labels.
    loopJumpLabels?: { start: string, end: string, step: string },
    // Marks the unquoted block of a literal declaration:
    // its childs are the pattern and the quoted template,
    // read by the parser when the declaration registers,
    // never grouped as code.
    literalPatternBlock?: boolean,
    // Ancestry of literal expansions that produced this
    // token, as pattern+text keys: a token whose own
    // expansion would repeat a key is a rewrite cycle.
    literalChain?: string[],
};

// Does this loop's body contain a loop-exit / loop-next
// that binds to THIS loop? The scan stops at a nested
// loop (its jumps bind there), at a function definition
// (a jump there is a compile error, never this loop's)
// and at quoted code (data, inert until spliced, and
// then it lands in some other tree). Backends use it to
// keep every optimised loop form byte-identical when no
// jump is present and to refuse the forms whose register
// state a sideways jump would strand when one is.
export function loopBodyHasJump(loop: Token, kind: "loop_exit" | "loop_next"): boolean {
    const body = loop.type === "while" ? loop.childs[1]
        : loop.type === "foreach" ? loop.childs[3]
        : loop.type === "foreach_field" ? loop.childs[4]
        : undefined;
    if (body === undefined) return false;
    const scan = (token: Token): boolean => {
        if (token.type === kind) return true;
        if (token.type === "while" || token.type === "foreach"
            || token.type === "foreach_field"
            || token.type === "ref_block"
            || token.type === "word_block"
            || token.type === "syntax_block") return false;
        return token.childs.some(scan);
    };
    return scan(body);
}

export function loopBodyHasAnyJump(loop: Token): boolean {
    return loopBodyHasJump(loop, "loop_exit")
        || loopBodyHasJump(loop, "loop_next");
}

// Any loop jump in this subtree at this function level
// (quoted code and nested definitions excluded): block
// plans that precompile statement asm or cache values
// across statements must not span a sideways jump.
export function containsLoopJump(token: Token): boolean {
    if (token.type === "loop_exit" || token.type === "loop_next"
        || token.type === "loop_step") return true;
    if (token.type === "ref_block" || token.type === "word_block"
        || token.type === "syntax_block") return false;
    return token.childs.some(containsLoopJump);
}

export type VarDefinitionBase = {
    priority: number,
    reference: Token[],
    // A definition that only exists for the simulator: a
    // local declared inside a naked definition's sim body.
    // It keeps its registry entry (the simulator resolves
    // it) but gets no codegen address and no DCE removal.
    simOnly?: boolean,
    // DCE plan build stamp, as on Token: spec -> spec id
    // in the plan build named by dceSpecEpoch.
    dceSpecEpoch?: number,
    dceSpecId?: number,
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
    // This signature is a macro: its body returns a
    // quoted block / Word / Syntax value, so a call
    // selecting it expands at compile time instead of
    // calling at runtime. Macro-ness belongs to the
    // signature, not to the name: one name may carry a
    // macro signature for one parameter type beside
    // ordinary function signatures for others (the
    // String macro and the Number function of !r in
    // lib/sharp-real.cazz; the scalar drop functions of
    // lib/core.cazz beside the capture macro for a
    // derived type). False or undefined on ordinary
    // function signatures and recursive placeholders.
    isMacro?: boolean,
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
    // Direct self-recursion (stage 1): the body calls this
    // very signature. Set at registration, when the body is
    // known; backends use it for reentrancy (6502 slot
    // save/restore around the self call, VCS refusal).
    recursive?: boolean,
    // At least one self call is in tail position.
    tailRecursive?: boolean,
    // Internal: a signature pre-registered before its body
    // is grouped, so the body can call itself. Its out is
    // "never" until registration completes and derives the
    // real return type from the concrete exit points.
    recursivePlaceholder?: boolean,
    // Whole-function purity inferred by the zp backend:
    // no observable writes or IO, no naked/asm, no peek/at,
    // no global reads/writes (parameters and locals only),
    // and every runtime callee pure. Undefined until the
    // analysis runs; false is the conservative answer.
    pure?: boolean,
    // Pure plus reads of state proven immutable whole-program
    // (rom-array tables, never-written globals/arrays): the
    // result depends only on the arguments. CSE/LICM may
    // reuse/hoist such a call; a memory write in the loop
    // still invalidates the plan conservatively.
    pureReadonly?: boolean,
    // Macro only: the type the expansion produces when it
    // can be proved statically from the returned template
    // (Bool for "=", void for print), or "any" when it
    // depends on the captured code. Computed lazily by
    // the parser when a deferred macro call sits in a
    // Syntax capture and its node must read a tipo
    // without expanding the call early.
    expansionOut?: ValueType,
    // Type-union signature: ONE definition whose
    // parameters each accept a set of types (a named
    // union such as GfxColor, an inline [Byte Number],
    // or a distributed form such as array Word Integer).
    // ins holds the first member of each set: that
    // combination is the body grouped at definition
    // time. A call matching another combination lazily
    // instantiates the same written body with those
    // concrete parameter types (see the parser's union
    // instantiation) and caches the resulting signature;
    // combinations never called are never grouped, never
    // emitted and never serialised. insNames is the
    // signature as written, for diagnostics
    // (pen(GfxColor), not the member types).
    insSets?: Array<Array<ValueType>>,
    insNames?: Array<string>,
    // The definition as written, ungrouped (the name
    // token and its ref_block with flat childs), kept on
    // the template signature so an instantiation clones
    // and regroups it with concrete parameter types.
    // Serialised with the signature in a .caxx snapshot:
    // one body, not one clone per combination.
    unionBody?: Array<Token>,
    // The definition tokens in scope where the union
    // definition was written: an instantiation regroups
    // the body in that lexical scope, so a macro call in
    // the body expands with the definitions the author
    // could see, exactly as the first combination did.
    unionScopeDefinitions?: Array<Token>,
    // On an instantiated signature: the union template
    // it was specialised from. Exempts it from the
    // signature-collision check against its own template
    // and keys the instantiation cache.
    instantiatedFrom?: FunctionSignature,
    // Internal: placeholder for a union combination
    // whose body is being grouped right now, so a
    // recursive call inside it resolves to this very
    // signature instead of instantiating again.
    unionPlaceholder?: boolean,
}

// The parameter types of a signature as written: a
// union parameter reads as its union (GfxColor,
// [Byte Number], array Word Integer), never as the
// member combination that happened to be grouped first.
export function signatureDisplayIns(signature: FunctionSignature): Array<string> {
    return signature.insNames
        ?? signature.ins.map(type => humanReadableType(type));
}

// Lazy union instantiation lives in the parser (it
// regroups the written body); matching lives here.
// The parser registers its instantiator, and a match
// against a union template hands the call arguments
// to it, receiving the concrete signature for that
// combination (the template itself for the first
// combination, or when the argument types are not
// concrete enough yet and validation defers).
export type UnionInstantiator =
    (template: FunctionSignature, tokenChilds: Array<Token>) => FunctionSignature;
let unionInstantiator: UnionInstantiator | undefined;
export function setUnionInstantiator(instantiator: UnionInstantiator): void {
    unionInstantiator = instantiator;
}

export type VarDefinitionFunction = VarDefinitionBase & {
    type: "function",
    internalType: "addr",
    // At least one signature of this name is a macro
    // (see FunctionSignature.isMacro). A call, a
    // definition body and code generation must ask the
    // signature they selected, never this flag alone:
    // a mixed name's function signatures call, emit
    // and claim slots exactly like any function. The
    // flag remains for the places where "some overload
    // may expand" is the conservative answer (capture
    // slots, segmentation, deferred validation).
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

export type VarDefinitionDerived = VarDefinitionBase & {
    type: "derived",
    token: Token,
    internalType: "addr",
    position: "prefix",
    out: DerivedType,
    base: DerivedBase,
}

export type VarDefinitionSpec = VarDefinitionValue | VarDefinitionFunction | VarDefinitionStruct | VarDefinitionDerived;

// A call or a definition body is a macro exactly when
// the signature it selected is one. Asm macros carry
// isMacro too; the asmMacro flag only says how they
// expand.
export function isMacroSignature(signature: FunctionSignature | undefined): boolean {
    return signature?.isMacro === true || signature?.asmMacro === true;
}

// A declarative literal (Perekk, 2027-01-02): a macro
// inside a single token. A library registers a pattern
// over the characters of an attached unknown word --
// captures (Number: written integer text with optional
// minus, Word: everything up to the next separator) and
// quoted separators -- plus a flat Word template with
// {name} interpolation. The first syntactic match in
// priority/registration order wins and its validation
// (the internal macro the template calls) is definitive.
// The pattern lives in the context where the declaration
// is written, like a derive type, so registration is
// sequential and a snapshot of the context carries it.
export type LiteralPatternElement =
    | { kind: "capture", name: string, capture: "Number" | "Word" }
    | { kind: "separator", text: string };
export type LiteralPattern = {
    priority: number,
    // Registration order within the compilation, the
    // tie-break at equal priority.
    order: number,
    loc: Location,
    elements: LiteralPatternElement[],
    // The quoted template block token, flat childs.
    template: Token,
    // Pattern as written, for diagnostics and for the
    // duplicate-declaration check (binder names aside).
    patternText: string,
    templateText: string,
};

export type Context = {
    element: Token | undefined,
    varsDefinition: Record<string, VarDefinitionSpec>,
    // Literal patterns declared in this context, in
    // registration order. Shared copy-on-write by cloned
    // contexts, exactly like varsDefinition.
    literalPatterns?: LiteralPattern[],
    parent: Context | undefined,
    level: number,
    // DCE occurrence stamp: this context's integer id in
    // the clone plan of the template whose DCE build
    // named dceContextEpoch. Resolution checks the epoch
    // against the occurrence side table and falls back
    // to the plan's contextIds Map on mismatch (a nested
    // build overwrote the stamp), so it is a cache, never
    // a second source of truth.
    dceContextEpoch?: number,
    dceContextId?: number,
    //size: number,
}

// Clone-on-write definition dictionaries (macro step 3):
// a cloned expansion template shares each ancestor
// context's varsDefinition object instead of spreading
// it; the first write through cowVarsDefinition copies
// the dictionary for that context alone, so registrations
// in the descendant scope never leak into the ancestor
// template (where those definitions are not in scope
// yet). Every write site must go through the helper:
// a direct varsDefinition[name] = on a shared dictionary
// would mutate every template sharing it.
const sharedVarsDefinitions = new WeakSet<object>();

export function shareVarsDefinition(
    vars: Record<string, VarDefinitionSpec>,
): Record<string, VarDefinitionSpec> {
    sharedVarsDefinitions.add(vars);
    return vars;
}

export function cowVarsDefinition(
    context: Context,
): Record<string, VarDefinitionSpec> {
    if (sharedVarsDefinitions.has(context.varsDefinition)) {
        context.varsDefinition = { ...context.varsDefinition };
    }
    return context.varsDefinition;
}

const sharedLiteralPatterns = new WeakSet<object>();

export function shareLiteralPatterns(
    patterns: LiteralPattern[] | undefined,
): LiteralPattern[] | undefined {
    if (patterns !== undefined) sharedLiteralPatterns.add(patterns);
    return patterns;
}

export function cowLiteralPatterns(
    context: Context,
): LiteralPattern[] {
    if (context.literalPatterns === undefined) {
        context.literalPatterns = [];
    } else if (sharedLiteralPatterns.has(context.literalPatterns)) {
        context.literalPatterns = [...context.literalPatterns];
    }
    return context.literalPatterns;
}

// Same clone-on-write for a function spec's signature
// list: a cloned template's spec shell shares the
// ancestor's signatures array; appending an overload
// copies the array first, so the new signature never
// leaks into the ancestor scope. Union specs are the
// exception at clone time (their signatures are remapped
// to the cloned definition tokens, a fresh array).
const sharedSignatureLists = new WeakSet<object>();

export function shareSignatures(
    signatures: Array<FunctionSignature>,
): Array<FunctionSignature> {
    sharedSignatureLists.add(signatures);
    return signatures;
}

export function cowSignatures(
    spec: VarDefinitionFunction,
): Array<FunctionSignature> {
    if (sharedSignatureLists.has(spec.signatures)) {
        spec.signatures = [...spec.signatures];
    }
    return spec.signatures;
}

// Function spec shell clone-on-write (macro step 5,
// first slice): a cloned expansion template shares the
// ancestor's function spec shells instead of copying
// every one (56,939 spec copies on the x11 compile),
// marking each signatures list shared. The first
// mutation that must not leak into the ancestor scope
// -- registering an overload or a recursive/union
// placeholder, stamping position/priority/isMacro --
// goes through cowFunctionSpec on the owning context:
// a shared signatures list is the mark that the shell
// is shared, so the shell is copied for this context
// alone (its signatures list stays shared until
// cowSignatures copies it for the push). Transient
// fields rewritten on every use (reference, simOnly)
// are not COW-guarded: reference is recounted by the
// pass that resets it, and simOnly on a function spec
// only retains its registration, which no codegen
// reads. Union specs are still copied at clone time:
// their signatures remap to cloned definition tokens.
export function cowFunctionSpec(
    context: Context,
    name: string,
): VarDefinitionFunction | undefined {
    const spec = context.varsDefinition[name];
    if (spec?.type !== "function"
        || !sharedSignatureLists.has(spec.signatures)) {
        return spec?.type === "function" ? spec : undefined;
    }
    const copy: VarDefinitionFunction = {
        ...spec,
        signatures: shareSignatures(spec.signatures),
    };
    cowVarsDefinition(context)[name] = copy;
    return copy;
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
    preprocessTokens?: (ast: AST, vocabulary: Vocabulary) => void,
    sim?: (simEnv: SimEnvironment, ast: Token) => [Token, boolean] | void,
    simPrelude?: (simEnv: SimEnvironment, ast: Token) => void,
    simPreludeChild?: (simEnv: SimEnvironment, ast: Token, childIndex: number) => boolean,
};

export type Vocabulary = Record<TokenType, Instruction>;

export type AST = Token[];

export type Assembly = Array<string>;

// Unknown guard (macro perfection, point 1): in a macro
// expansion program some values are fabricated by doMacro
// (parameter defaults, asm-dependent definitions replaced
// by defaults, mutated variables carrying only their
// initializer). Those names are marked unknown, keyed by
// definition identity (location + name, so shadowing is
// distinct), and reading one while the macro call itself
// evaluates -- scalar arguments and macro body, not scope
// preparation -- is a compile error instead of silently
// expanding with the fabricated value. Transported
// definitions that look known are recorded when read, so
// parse() can still reject the expansion if an assignment
// to that definition turns up later in the program.
export type MacroUnknownGuard = {
    active: boolean,
    macroName: string,
    macroCallLoc: Location,
    callToken: Token | undefined,
    paramNames: Array<string | undefined>,
    currentParam: string | undefined,
    unknown: Map<string, { name: string, reason: string }>,
    transported: Map<string, { name: string }>,
    // Transported definitions each transported definition's
    // initializer reads, so the deferred assignment check
    // follows 'y counter + 1 when a macro reads y.
    dependencies: Map<string, Set<string>>,
};

export function definitionKey(token: Token): string {
    return `${token.loc.filename}:${token.loc.row}:${token.loc.col}:${token.txt}`;
}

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
    // Struct type of an array Word field block produced by
    // foreach-field, keyed by "addr,len" like wordMetadata,
    // so a nested foreach-field over that valore knows the
    // struct it is opening.
    fieldStructTypes: Map<string, string>,
    // Syntax values: one opaque numeric handle per
    // immutable AST snapshot. The handle travels on the
    // simulator stacks and in array Syntax elements; the
    // tree itself lives only in this side table, so macro
    // code can read parola/tipo/figli but can never reach
    // in and mutate the parser's nodes.
    syntaxValues: Map<number, Token>,
    nextSyntaxHandle: number,
    // !syntax template construction needs the parser's
    // grouping, which the vocabulary cannot import:
    // doMacro installs the builder for the expansion.
    syntaxTemplate?: (simEnv: SimEnvironment, ast: Token) => number,
    expansionId: number,
    macroCallLoc?: Location,
    unknownGuard?: MacroUnknownGuard,
    // --show-macro-expansion: assignments to the traced
    // macro body's own locals, reported as they execute.
    macroTrace?: {
        paramNames: string[],
        onAssign: (name: string, value: string) => void,
    },
}

// One frame of --show-macro-expansion tracing. Frames are
// pushed for every expansion while the flag names at least
// one macro, so nested expansions know their depth. A macro
// named in the flag prints its full step-by-step trace
// (full adds the grouped body and the internal temporaries
// to the compact default); an unnamed expansion nested in
// a shown expansion's regrouping phase prints only a
// compact summary (summary), name and final expansion.
export type MacroTraceFrame = {
    name: string,
    depth: number,
    shown: boolean,
    full: boolean,
    summary: boolean,
    phase: "build" | "regroup",
    assignments: Array<{ name: string, value: string }>,
};

// One --show-macro-expansion entry, parsed. NAME alone
// traces every expansion of that macro; NAME[T1,T2]
// only the overload whose declared parameter types are
// T1,T2 in order (short captured type, Long for a
// parameter declared array Word Long, or the long form
// array Word Long when the capture kind matters);
// NAME@file:row:col, or @file:row:col with no name,
// only the call at that site (file may be a path
// suffix). Signature and position combine with AND;
// :full adds the grouped body and the temporaries.
export type MacroTraceFilter = {
    name?: string,
    signature?: string[],
    position?: { file: string, row: number, col: number },
    full: boolean,
};

// Split a flag value on commas, keeping the commas
// inside a signature's [ ... ] with their entry:
// '<[Long,Long],cond:full' is two entries.
export function splitMacroTraceEntries(value: string): string[] {
    const entries: string[] = [];
    let depth = 0;
    let current = "";
    for (const char of value) {
        if (char === "[") depth++;
        else if (char === "]") depth--;
        if (char === "," && depth === 0) {
            entries.push(current);
            current = "";
        } else {
            current += char;
        }
    }
    entries.push(current);
    return entries;
}

// Parse one entry; undefined when malformed, so the CLI
// can refuse it with the accepted forms spelled out.
export function parseMacroTraceFilter(entry: string): MacroTraceFilter | undefined {
    let rest = entry.trim();
    if (rest === "") return undefined;
    const full = rest.endsWith(":full");
    if (full) rest = rest.slice(0, -":full".length);
    if (rest === "") return undefined;

    let position: MacroTraceFilter["position"];
    const at = rest.indexOf("@");
    if (at >= 0) {
        const where = rest.slice(at + 1);
        rest = rest.slice(0, at);
        const match = /^(.+):(\d+):(\d+)$/.exec(where);
        if (match === null) return undefined;
        position = {
            file: match[1],
            row: Number(match[2]),
            col: Number(match[3]),
        };
        if (position.row < 1 || position.col < 1) return undefined;
    }

    let signature: string[] | undefined;
    const open = rest.indexOf("[");
    if (open >= 0) {
        if (!rest.endsWith("]")) return undefined;
        const inside = rest.slice(open + 1, -1).trim();
        rest = rest.slice(0, open);
        signature = inside === "" ? []
            : inside.split(",").map(param => param.trim().replace(/\s+/g, " "));
        if (signature.some(param => param === "" || /[\[\]@:]/.test(param))) {
            return undefined;
        }
    }

    const name = rest === "" ? undefined : rest;
    if (name !== undefined && /[\s\[\]@:,'"]/.test(name)) return undefined;
    if (name === undefined && position === undefined) return undefined;
    return { name, signature, position, full };
}

// The type a capture parameter captures, spelled short:
// Long for array Word Long and Word Long, Bool for
// Syntax Bool, any for array Syntax any. A parameter
// that is not a capture keeps its declared spelling.
function capturedTypeText(t: ValueType): string {
    if (t instanceof Array && t[0] === "array"
        && t[1] instanceof Array && (t[1][0] === "word" || t[1][0] === "syntax")) {
        return t[1][1] === "any" ? "any" : syntaxTypeText(t[1][1]);
    }
    if (t instanceof Array && (t[0] === "word" || t[0] === "syntax")) {
        return t[1] === "any" ? "any" : syntaxTypeText(t[1]);
    }
    return syntaxTypeText(t);
}

// Does this filter select the expansion of macro `name`
// (displayName is the original name behind a hygiene
// alias) with signature parameter types `ins`, called
// at `loc`? A signature parameter matches its long
// declared spelling or its short captured type.
export function macroTraceFilterMatches(
    filter: MacroTraceFilter,
    name: string,
    displayName: string,
    ins: ValueType[] | undefined,
    loc: Location,
): boolean {
    if (filter.name !== undefined
        && filter.name !== name && filter.name !== displayName) {
        return false;
    }
    if (filter.signature !== undefined) {
        if (ins === undefined || ins.length !== filter.signature.length) {
            return false;
        }
        for (let i = 0; i < ins.length; i++) {
            const wanted = filter.signature[i];
            if (wanted !== syntaxTypeText(ins[i])
                && wanted !== capturedTypeText(ins[i])) {
                return false;
            }
        }
    }
    if (filter.position !== undefined) {
        const filename = loc.filename.replaceAll("\\", "/");
        const file = filter.position.file.replaceAll("\\", "/");
        if (filename !== file && !filename.endsWith("/" + file)) return false;
        if (loc.row !== filter.position.row
            || loc.col !== filter.position.col) {
            return false;
        }
    }
    return true;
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

// Host progress reporting (studio Run feedback, CLI live
// line). Phases are the real pipeline stages; the counters
// are real too: entry-file tokens after tokenizing, macro
// expansions so far while parsing (the total is not known
// in advance -- expansions create new calls), and AST nodes
// compiled out of the pre-counted total while generating
// code. No invented percentages: a phase without a known
// total reports its count.
//
// Per-file expansion progress (Perekk's format: live
// "file c64.cazz 123 macro expanded", then at the end of
// the file "file c64.cazz 345 macro expanded in 10.34
// sec"): every expansion is attributed to one file, the
// file being processed when its outermost expansion was
// triggered -- a .caxx chain link being built is such a
// stage, so its done event streams as soon as the link
// finishes -- or, where the parser has no explicit file
// boundary (whole-program grouping, the entry file after
// a cache hit), the file the outermost macro call is
// written in. Nested expansions count towards the
// outermost one's file, and fileMs is the outermost
// expansion time attributed the same way, so the per-file
// counts and times sum to the expansions that ran in this
// compilation. A file served from the .caxx cache expands
// nothing here and emits no file events. fileDone fires
// once per file with its final totals (at its stage end,
// or at the end of parsing for files without a stage); an
// expansion attributed to a finished file in a later
// phase (union instantiation while checking or
// generating) reopens it and a second fileDone with the
// new totals flushes at the end of the compilation.
export interface CompileProgress {
    phase: "tokenizing" | "parsing" | "checking" | "generating" | "optimizing";
    tokens?: number;
    macrosExpanded?: number;
    nodesCompiled?: number;
    nodesTotal?: number;
    // File the expansion progress belongs to (full path as
    // written in token locations; hosts display the base
    // name), expansions attributed to it so far, and on a
    // fileDone event its attributed expansion time.
    file?: string;
    fileMacrosExpanded?: number;
    fileMs?: number;
    fileDone?: boolean;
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

export function isSignedType(type: ValueType | undefined): boolean {
    return type === "sbyte" || type === "snumber" || type === "slong" || type === "s2long";
}
export function isPair64Type(type: ValueType | undefined): boolean {
    if (isDerivedType(type)) type = type[2];
    return type === "2long" || type === "s2long";
}
export function numericRank(type: ValueType | undefined): number {
    switch (type) {
        case "byte": case "sbyte": case "bool": return 1;
        case "number": case "snumber": return 2;
        case "long": case "slong": return 3;
        case "2long": case "s2long": return 4;
        default: return 0;
    }
}
export function maskForType(type: ValueType | undefined): bigint {
    if (isDerivedType(type)) type = type[2];
    if (type === "byte" || type === "sbyte" || type === "bool") return 255n;
    if (type === "long" || type === "slong") return LONG_MASK;
    if (isPair64Type(type)) return (1n << 64n) - 1n;
    return numberMask();
}
export function widthForType(type: ValueType | undefined): number {
    if (isDerivedType(type)) type = type[2];
    if (type === "byte" || type === "sbyte" || type === "bool") return 8;
    if (type === "long" || type === "slong") return 32;
    if (isPair64Type(type)) return 64;
    return S.targetNumberWidth;
}
export function isNumericValueType(type: ValueType | undefined): boolean {
    return numericRank(type) > 0 && type !== "bool";
}
// Promotion: wider rank wins; equal rank signed wins
// (declared: unsigned same-width operand reinterprets).
// Byte op Byte stays Byte (rank 1 unsigned).
export function promoteNumeric(type1: ValueType, type2: ValueType): ValueType {
    const rank = Math.max(numericRank(type1), numericRank(type2));
    const signed = isSignedType(type1) || isSignedType(type2);
    return (["byte", "number", "long", "2long"] as ValueType[])[rank - 1] === undefined ? "number"
        : signed ? (["sbyte", "snumber", "slong", "s2long"] as ValueType[])[rank - 1]
        : (["byte", "number", "long", "2long"] as ValueType[])[rank - 1];
}
export function wrapForType(type: ValueType | undefined, value: number): number {
    if (isDerivedType(type)) type = type[2];
    if (type === "byte" || type === "sbyte" || type === "bool") return wrapByte(value);
    if (type === "long" || type === "slong" || isPair64Type(type)) return wrapLong(value);
    if (type === "number" || type === "snumber") return wrapNumber(value);
    return value;
}
// Signed interpretation of a raw wrapped value (BigInt exact).
export function signedValue(type: ValueType, raw: bigint): bigint {
    const w = BigInt(widthForType(type));
    const v = raw & ((1n << w) - 1n);
    return isSignedType(type) && v >= (1n << (w - 1n)) ? v - (1n << w) : v;
}
export function typeNameOf(type: ValueType): string {
    switch (type) {
        case "byte": return "Byte"; case "sbyte": return "SByte";
        case "number": return "Number"; case "snumber": return "SNumber";
        case "long": return "Long";
        case "sbyte": return "SByte";
        case "snumber": return "SNumber";
        case "slong": return "SLong";
        case "2long": return "2Long";
        case "s2long": return "S2Long";
        case "2long": return "2Long"; case "s2long": return "S2Long";
        case "bool": return "Bool"; case "string": return "String";
        default: return humanReadableType(type);
    }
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
    // Scope facts (macro step 2): transported definitions
    // and defined names for this exact scope prefix,
    // computed once from the parent node's facts plus
    // this node's definition delta, instead of rebuilt
    // from the whole prefix at every macro expansion.
    scopeFacts?: {
        transportedEntries: Array<[string, { name: string }]>,
        definedNames: string[],
    },
    // Checkpoint record of this node's template build:
    // the counter state when its appended batch started
    // grouping and the total counter consumption of the
    // build. Building a template regroups its batch
    // definitions, and nested macro expansions inside
    // them consume the hygiene/gensym/alias counters, so
    // which templates already exist -- and therefore
    // which batches regroup, and how often -- is part of
    // the numbering a compilation produces. A .caxx
    // snapshot stores these records for every templated
    // node (see CaxxScopeCheckpoint) instead of the
    // templates themselves: after a restore the node is
    // marked restored, counts as templated for ancestor
    // search, and its template is rebuilt on demand in
    // replay -- batch grouping starts from groupStart,
    // so nested expansion ids land exactly where the
    // original build put them, and the net counter
    // effect is zero outside a replay (the snapshot
    // counters already include the original build) and
    // delta inside one (the original build consumed it
    // at that point of the outer batch grouping).
    checkpoint?: {
        groupStart: Record<string, number>,
        delta: Record<string, number>,
        restored: boolean,
    },
    // Counter state at batch-grouping start of the build
    // in progress, consumed by the build wrapper to
    // record the checkpoint above.
    groupStartCounters?: Record<string, number>,
};

// One expansion-scope trie node in a .caxx snapshot: the
// skeleton path to every templated node, parent by index
// into the same list (-1 for the root), the definition
// token keying the node in its parent, and -- for a
// templated node -- its checkpoint record. The template
// itself is not stored: it is rebuilt on demand in
// replay from the grouped definitions the snapshot
// already carries, and its clone/DCE/snapshot plans are
// structural and rebuild lazily without consuming
// counters.
export type CaxxScopeCheckpoint = {
    parent: number,
    definition: Token | undefined,
    groupStart: Record<string, number> | undefined,
    delta: Record<string, number> | undefined,
};

// Precomputed clone plan for a template: flat token/context
// lists with integer index links -- the occurrence side
// table of the immutable-AST design. A template token is a
// shared immutable node; one occurrence of it in a
// descendant scope is the integer index into these arrays
// (child links, context link), not a copied shell. Cloning
// a template for a descendant scope therefore materialises
// only the root and the expansion level containers, the
// tokens whose child list, loc and context are occurrence
// state (definitions append into them); every definition
// subtree is shared with the ancestor template. The
// mutable stamps a run writes on shared tokens
// (parent/sibling/index, functionIndex, auxSimValue,
// ref_block parameter reversal, DCE child-list splices)
// are exactly the ones the expansion undo/snapshot already
// restores or relink resets before the next run, and runs
// are sequential. What must not leak back is scope state:
// appended definitions and overload copies register in the
// descendant occurrence contexts (a sparse overlay
// materialised only for root/level/union contexts,
// tables copy-on-write), and definition resolution for DCE goes
// through the occurrence contexts by integer context id
// (contextIds), so an existing statement and a reference
// in an appended definition meet on the same spec copy.
// Definition specs are shared between template and clone:
// checkForUnusedCode resets spec.reference on every use,
// the simulator rewrites spec/signature addresses when a
// definition executes, and registering a definition
// replaces an entry in the clone's copied definition
// table. The one mutation that must not leak back is
// appending an overload signature, handled in
// buildExpansionScopeTemplate.
export type ExpansionClonePlan = {
    tokens: Token[],
    contexts: Context[],
    // Integer occurrence id of each template context:
    // ancestor context -> index into contexts, so a
    // descendant occurrence context is contexts[id] in
    // the clone's parallel array.
    contextIds: Map<Context, number>,
    contextParentIndex: Int32Array,
    // The block token owning each context, if any: a
    // materialised occurrence context points at the
    // container shell when its element is one, and at
    // the shared element token otherwise.
    contextElements: Array<Token | undefined>,
    // The only tokens a clone materialises a shell for:
    // the root (first entry) and the expansion level
    // containers, in DFS order, with the child indices
    // their fresh child list is built from and the
    // occurrence context each shell carries. Every
    // other token is shared with the ancestor template,
    // so the plan stores no per-token child list,
    // context index or cold-field mask for it: on the
    // x11 compile the per-token form retained 512k
    // child-index arrays and probed thirty cold fields
    // on each of 876k plan tokens, to materialise 831
    // shells over 393 clones. A materialised shell
    // copies its cold fields live, as cloneTokenTree
    // does.
    containers: Array<{
        index: number,
        contextIndex: number,
        childIndices: number[],
    }>,
    // Function spec entries of the template contexts
    // (macro step 5): the clone shares each spec shell
    // (cowFunctionSpec copies on first mutation) except
    // union specs, copied per clone. Precomputed here so
    // a clone loops over function entries alone instead
    // of scanning every context's definition table.
    functionSpecEntries: Array<{
        contextIndex: number,
        name: string,
        spec: VarDefinitionFunction,
        union: boolean,
    }>,
    // The union subset of functionSpecEntries (same entry
    // objects): materialising a clone and copying union
    // specs loop over these alone, not over every plain
    // entry of the template (355k entry visits over 393
    // clones on the x11 compile, 17.5k of them union).
    unionFunctionSpecEntries: ExpansionClonePlan["functionSpecEntries"],
    // Token indices carrying a union functionSignature
    // the clone must remap to the copied signature.
    unionSignatureTokenIndices: number[],
    // Parent of each union definition token in this
    // template, first in DFS order: the anchor a pending
    // union combination inserts after. A descendant
    // occurrence resolves it through its container shells
    // instead of rescanning the whole template per flush
    // for anchors that mostly belong to another scope
    // (446 scans, 1.94M token visits on the x11 compile).
    unionAnchorParentOf: Map<Token, Token>,
    // Direct children of the containers (the shared
    // statement level): a flush scan of a descendant
    // occurrence skips these subtrees, whose union
    // anchors unionAnchorParentOf already answers, and
    // walks only what the descendant appended.
    statementTokens: Set<Token>,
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

// Incremental dead-code elimination for macro expansions.
// checkForUnusedCode on the whole expansion program per
// expansion was 22-33% of compile time, its reference walk
// the hottest part. A template's definition graph is fixed,
// though: each definition statement (node) references a
// fixed set of specs (edges), attributed to the nearest
// enclosing definition, plus fixed root references from the
// template's non-definition parts. The plan is built once
// per template with the very same counting walk
// checkForUnusedCode uses; per expansion only the call's
// own references are counted, then the same greatest
// fixpoint the iterative removal computes (a self- or
// mutually-recursive unused definition stays, exactly as
// before) runs over counts, not tokens. A null plan means
// the template has a shape the graph does not model and
// the expansion falls back to checkForUnusedCode.
export type ExpansionDceNode = {
    index: number,
    token: Token,
    parent: Token,
    spec: VarDefinitionSpec,
    specId: number,
    // Never spliced on its own: naked, rom-array or
    // grab-from-stack parameter. Still deactivated when an
    // ancestor definition is removed.
    exempt: boolean,
    // A type-token declaration ('x Number): warned about
    // when unused, never spliced.
    parameter: boolean,
    inNaked: boolean,
    // Nearest enclosing definition node, if any: the
    // prepare pass walks this chain for dead nodes only,
    // instead of discover copying an ancestors array for
    // every definition node of every template.
    parentNode: ExpansionDceNode | undefined,
    // Nested definition nodes as a linked list by index
    // (firstChild/nextSibling, -1 ends), and this node's
    // deduplicated referenced spec ids as a slice of the
    // plan's flat edges array. The array-per-node form
    // allocated three arrays per definition node per
    // template (children, edges, nodesBySpec entry:
    // roughly 700k arrays over the 384 plans of the x11
    // compile) for lists a handful of entries long, and
    // GC was the largest single self-time slice.
    firstChild: number,
    nextSibling: number,
    edgeStart: number,
    edgeCount: number,
};
export type ExpansionDcePlan = {
    nodes: ExpansionDceNode[],
    specs: VarDefinitionSpec[],
    // Flat deduplicated edges: node i references
    // edges[edgeStart .. edgeStart+edgeCount).
    edges: Int32Array,
    // Definition nodes by spec id as linked lists by node
    // index: specNodeHead[specId] -> node index, then
    // nodeNextBySpec[nodeIndex], -1 ends.
    specNodeHead: Int32Array,
    nodeNextBySpec: Int32Array,
    // Reference counts per spec id from every template
    // owner plus the template root references.
    baseCounts: Int32Array,
    // Function specs a sim body calls, with the definition
    // owning that sim body (undefined: template root).
    simFunctionRefs: Array<{ owner: ExpansionDceNode | undefined, spec: VarDefinitionSpec }>,
};

// .caxx library cache (src/caxx.ts, snapshot assembly in
// parser.ts): a parsed library prefix -- grouped
// definitions in the prog AST, the expansion-scope
// template for the full prefix with its DCE/clone plans,
// the alias registry and the hygiene/gensym counters --
// serialized to disk and reloaded instead of re-parsing
// the library for every program and probe case.
//
// The template is prebuilt at snapshot time, but in a
// compilation without the cache it is built lazily at
// the first macro expansion whose scope covers the
// prefix, and building it consumes expansion/gensym/
// alias counters (nested expansions while the trailing
// definitions regroup). To keep numbering -- hygiene
// names, gensym temporaries, alias names, all visible
// in the asm -- identical with and without the cache,
// the prebuild's counter consumption is recorded as a
// delta and applied at exactly the moment the lazy
// build would have happened: the first template request
// for the full prefix or a descendant scope. A first
// request for a divergent or subset scope discards the
// cached template instead and builds for real, so its
// numbering is the lazy one by construction.
export type CaxxDelta = {
    counters: Record<string, number>,
    aliasAdditions: Array<{
        alias: string, originalName: string,
        ownerContext: Context, contextId: number | undefined,
    }>,
    transportedAdditions: Array<{
        key: string, name: string, macroName: string,
        paramName: string | undefined, loc: Location,
    }>,
    diagnosticsAdditions: CazzilloDiagnostic[],
    outputAdditions: string[],
    unionAdditions: Array<[string, string[]]>,
    multiPostfixDefined: boolean,
};

// A restored (or freshly built) library prefix waiting
// for parse() to group the user tokens into it.
// tokenizeProgram produces it and returns only the user
// tokens; parse() consumes it immediately after.
export type CaxxPending = {
    prog: Token,
    prefixStatements: Token[],
    diagnostics: CazzilloDiagnostic[],
    output: string[],
    outcome: "hit" | "build",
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
// x86:    same shape in GAS form (.byte/.quad, 8-byte
//         pointers, lengths and offsets; 32 bytes/field).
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
// absent here and reads as the full type range. 64-bit
// intervals are unbounded at full range (Infinity), with
// proven joins capped at the safe-integer range.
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
// simulator and x86 keep heap allocation and identical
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

// A memory interval a library declares reserved in its
// header (; reserved: [$C400-$CFFF], end inclusive): the
// absolute slot allocator must never place a variable or
// signature slot inside it. Collected per compilation
// from every included file; overlapping declarations
// from different libraries union.
export type ReservedRange = {
    start: number,
    end: number,
    source: string,
};

export type CompilerState = {
    zpRegistersEnabled: boolean;
    reservedRanges: ReservedRange[];
    compileTarget: string;
    vic20Ram: Vic20Ram;
    // AmigaDOS command mode (the --amiga-dos CLI flag /
    // compileCazzillo amigaDos option): target "amiga"
    // emits a relocatable HUNK executable for the Shell
    // instead of the bare-metal ADF image. Compilation-
    // wide like vic20Ram, set before tokenizing.
    amigaDos: boolean;
    sharpOrigin?: number;
    sharpRam?: number;
    // Declared Sharp system ROM revision (--sharp-rom),
    // mandatory on the sharp target, compact or not.
    sharpRom?: string;
    // Space optimisation switch (--compact), one
    // on/off switch for the whole program, libraries
    // and runtime included. Sharp only for now,
    // designed as a general space optimisation.
    compact: boolean;
    targetNumberWidth: number;
    zpPoolConfigured: ZpPoolInterval[] | undefined;
    zpAllocationComments: string[];
    zpUnsafeSignatures: Set<FunctionSignature>;
    zpRecursiveFrameSignatures: Set<FunctionSignature>;
    zpRecursiveSelfCalls: Map<Token, number[]>;
    zpSpillSlotDefinitions: string[];
    nakedCodegenRoots: Set<string> | undefined;
    zpMultCseStores: Map<Token, string>;
    zpMultCseReuses: Map<Token, string>;
    zpDivModCseStores: Map<Token, string>;
    zpDivModCseReuses: Map<Token, { slot: string, store: Token }>;
    zpDivModCseEmitted: Set<Token>;
    // Reciprocal-division shared helpers (zp6502 zpRecipPlan):
    // site counts per divisor and hot (in-loop) sites from
    // prepareZpFunctionCalls, plus the helper bodies emitted
    // once after END_PRG for divisors a site actually used.
    zpRecipSiteCounts: Map<number, number>;
    zpRecipHotSites: Set<Token>;
    zpRecipHelperAsm: string[];
    zpRecipHelpersEmitted: Set<string>;
    zpGenericCseStores: Map<Token, string>;
    zpGenericCseReuses: Map<Token, { slot: string, store: Token }>;
    zpGenericCseEmitted: Set<Token>;
    zpGenericCseCompiling: Set<Token>;
    zpRegisterResultBodies: Map<Token, Token | undefined>;
    zpRegisterVoidBodies: Set<Token>;
    zpNoInline: boolean;
    zpInlineSites: Map<Token, ZpInlinePlan>;
    zpInlineSuppressedSignatures: Set<FunctionSignature>;
    zpClassicDeadSignatures: Set<FunctionSignature>;
    zpClassicEntryDeadSignatures: Set<FunctionSignature>;
    zpInlineStack: ZpInlineFrame[];
    zpReturnStack: ZpReturnFrame[];
    zpPureFillXZero: boolean;
    zpCompilingClassicCopy: boolean;
    zpAccumulatorInlinePlans: Set<ZpInlinePlan>;
    allocReportEnabled: boolean;
    // Self-modifying code gate: a library file may declare
    // `; requires: [selfmod]` in its header; including it
    // without --allow-selfmod is a compile error, so the
    // default program stays ROM-safe. The compiler knows
    // only the flag and the declaration, never what the
    // generated code does.
    allowSelfmod: boolean;
    selfmodRequiredBy: string[];
    zpFallbackReportEnabled: boolean;
    zpFallbackEntries: Map<string, ZpFallbackEntry>;
    compilerLogLevel: CompilerLogLevel;
    romArrayTables: Map<Token, RomArrayTable>;
    romArrayLabelIndex: number;
    foreachSiteIndex: number;
    gensymIndex: number;
    macroExpansionIndex: number;
    macroGroupIndex: number;
    // Declarative literals: registration counter (the
    // tie-break order stored on each pattern) and whether
    // any pattern is registered in this compilation, the
    // gate that keeps unknown-word handling exactly as
    // before in programs without literals.
    literalRegistrationIndex: number;
    literalPatternsDefined: boolean;
    // Wall time spent inside macro expansion (doMacro and
    // asm-macro expansion), accumulated at the outermost
    // expansion only so nested expansions are not counted
    // twice. The CLI summary reports it as the expansion
    // phase; parsing is tokenize+group minus this.
    macroExpansionMs: number;
    macroExpansionDepth: number;
    // Gate for multi-parameter postfix segmentation
    // lookahead: set when a postfix definition with more
    // than one parameter is registered in this
    // compilation, so programs without the feature keep
    // the exact old segmentation path and pay nothing.
    multiPostfixDefined: boolean;
    // Syntax capture / !syntax template grouping: while
    // this counter is positive, macro calls are grouped as
    // ordinary calls and NOT expanded, so a nested macro
    // inside a captured body stays a call to expand after
    // the splice. syntaxCaptureDepth separately marks the
    // element sequence of an array Syntax capture, where
    // element-level macros still expand for grouping and
    // typing and only the inside of a block element defers.
    deferMacroExpansion: number;
    syntaxCaptureDepth: number;
    // Source positions already warned about for silent
    // argument capture (a default-priority prefix call
    // whose last argument swallowed an arithmetic infix
    // expression): macro regrouping clones tokens with
    // their original location, so the warning is emitted
    // once per written call site, not once per regroup.
    captureWarningsSeen: Set<string>;
    definitionAliasRegistry: Map<string, { originalName: string, ownerContext: Context }>;
    contextAliasNames: WeakMap<Context, Set<string>>;
    contextIds: WeakMap<Context, number>;
    contextIdIndex: number;
    expansionScopeRoot: ExpansionScopeNode;
    // Every scope node created this compilation, in
    // creation order. The trie children are WeakMaps
    // (not enumerable), so snapshot assembly walks this
    // registry to find the templated nodes whose
    // checkpoint records it must store.
    expansionScopeNodes: ExpansionScopeNode[];
    // Depth of checkpoint-template replay after a .caxx
    // restore (see ExpansionScopeNode.checkpoint).
    caxxReplayDepth: number;
    parameterDefaultCache: WeakMap<Token, Token>;
    // .caxx library cache switches and pending state
    // (see CaxxDelta/CaxxPending above). caxxEnabled is
    // the master switch (--no-caxx, compileCazzillo
    // caxx:false, CAZZ_CAXX=0); caxxDisk undefined means
    // auto (disk when the sources are real files, or
    // CAZZ_CAXX_DISK forces it either way).
    caxxEnabled: boolean;
    caxxDisk: boolean | undefined;
    caxxPending: CaxxPending | undefined;
    caxxDelta: {
        fullNode: ExpansionScopeNode, delta: CaxxDelta,
        // Checkpoint records of the templates the prebuild
        // materialised, merged into the trie when the
        // delta applies (a divergent first request never
        // merges them, exactly as the lazy build would
        // not have built them yet).
        checkpoints: CaxxScopeCheckpoint[],
    } | undefined;
    caxxOutcome: "hit" | "build" | "fallback" | "off" | undefined;
    // Reads of transported definitions during macro call
    // evaluation, verified at the end of parse() against
    // every assignment in the program (see MacroUnknownGuard).
    macroTransportedReads: Array<{
        key: string, name: string, macroName: string,
        paramName: string | undefined, loc: Location,
    }>;
    // --show-macro-expansion entries: which expansions
    // print step by step (see MacroTraceFilter). Empty
    // (the default) is zero cost: doMacro checks the list
    // once and traces nothing. Expansions of a named macro
    // that its filters suppress are counted here, by name,
    // for the summary line at the end of parse().
    showMacroExpansion: MacroTraceFilter[];
    macroTraceSuppressed: Map<string, number>;
    macroTraceStack: MacroTraceFrame[];
    // Shown expansions whose output still has to regroup in
    // the caller: nested macro calls carrying that
    // expansionId print indented under it.
    macroTracePending: Map<number, number>;
    printDescriptors: PrintDescriptor[];
    printDescriptorByKey: Map<string, PrintDescriptor>;
    printLabelByName: Map<string, string>;
    printDescriptorIndex: number;
    hostOnProgress: ((progress: CompileProgress) => void) | null;
    progressNodesCompiled: number;
    progressNodesTotal: number;
    // Per-file expansion progress (see CompileProgress):
    // attributed count/time per file in first-attribution
    // order, the explicit file stage being processed (a
    // .caxx chain link) and the file the current outermost
    // expansion is attributed to. Bookkeeping runs only
    // while a host listens (hostOnProgress non-null), so a
    // compilation nobody watches pays nothing for it.
    // progressClearLine lets a host with a transient live
    // line (the CLI) clear it before permanent diagnostic
    // output prints over it.
    progressFiles: Map<string, { macros: number, ms: number, done: boolean }>;
    progressStageFile: string | null;
    progressOutermostFile: string | null;
    progressClearLine: (() => void) | null;
    hostVirtualFiles: Map<string, string> | null;
    hostDiagnostics: CazzilloDiagnostic[] | null;
    hostCwd: string | null;
    // Set by findSuitableSignature when a call is refused
    // only because a literal fits two overloads equally:
    // the caller that reports the missing signature reads
    // it to name the ambiguity instead of a plain mismatch.
    ambiguousLiteralCall: string | undefined;
    expansionSnapshotPlans: WeakMap<Token, ExpansionSnapshotPlan>;
    expansionDcePlans: WeakMap<Token, ExpansionDcePlan | null>;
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
    // Array names (definitions and struct fields)
    // whose element maximum the alias group join
    // proved: an unproven name reads 255, a proven
    // one reads the joined maximum however the read
    // index sits.
    zpByteArrayElemMaxProven: Set<Token>;
    zpScalarInterval: Map<Token, ZpInterval>;
    // Element writes joined for an at read whose base
    // is a call or a nested at (see analyzeZpByteRanges):
    // zpIntervalOf proves the read when the index sits
    // inside the joined known length, joining the write
    // expression intervals at query time so the scalar
    // fixpoint feeds them.
    zpAtElementJoins: Map<Token, {
        writes: Array<{ expr?: Token, constantInterval?: ZpInterval }>,
        length: number,
    }>;
    zpExactConstants: Map<Token, number>;
    // The same exact scalars at 64-bit width, for wide
    // consumers (zp64Constant and friends): a 2Long
    // declared once with a literal past 2^32 is a
    // compile-time constant there, and one declared
    // with a small literal also feeds the narrow map
    // above. Bits are sign-extended from the declared
    // type, so a signed exact value converts the way a
    // cast of the stored value would.
    zpExact64Constants: Map<Token, bigint>;
    zpScalarReads: Map<Token, Token[]>;
    zpRangeUnknownDefs: Set<Token>;
    zpKnownLengths: Map<Token, number>;
    zpUnknownLengths: Set<Token>;
    // Length interval of an array parameter, joined
    // over its live call sites' argument lengths:
    // a # read in the body proves [lo, hi] even when
    // no single exact length does.
    zpLengthIntervals: Map<Token, ZpInterval>;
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
    reservedRanges: [],
    amigaDos: false,
    // VIC-20 RAM expansion layout (docs/vic20-plan.md);
    // default 16k, set by --vic20-ram / compileCazzillo.
    vic20Ram: "16k",
    // Numeric semantics (decided 2026-12-21, Long added
    // 2026-12-22): Byte is unsigned
    // 8 bit wrapping modulo 256; Number is an unsigned machine
    // word wrapping modulo 2^w at the target width (16 on the
    // C64, 64 on x86). Comparisons, division, modulo and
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
    zpRecursiveFrameSignatures: new Set<FunctionSignature>(),
    zpRecursiveSelfCalls: new Map<Token, number[]>(),
    zpSpillSlotDefinitions: [],
    // Labels the generated code (prelude/init plus user code) calls
    // with JSR/JMP (call on x86), collected by compile() for the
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
    zpRecipSiteCounts: new Map<number, number>(),
    zpRecipHotSites: new Set<Token>(),
    zpRecipHelperAsm: [],
    zpRecipHelpersEmitted: new Set<string>(),
    zpGenericCseStores: new Map<Token, string>(),
    zpGenericCseReuses: new Map<Token, { slot: string, store: Token }>(),
    zpGenericCseEmitted: new Set<Token>(),
    zpGenericCseCompiling: new Set<Token>(),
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
    compact: false,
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
    zpPureFillXZero: false,
    zpCompilingClassicCopy: false,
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
    allowSelfmod: false,
    selfmodRequiredBy: [],
    zpFallbackReportEnabled: false,
    zpFallbackEntries: new Map<string, ZpFallbackEntry>(),
    compilerLogLevel: "normal",
    romArrayTables: new Map<Token, RomArrayTable>(),
    romArrayLabelIndex: 0,
    // --- foreach ---
    // Syntax, single form: foreach arr 'i' 'v' [ body ]
    // The binders are literal words, like the variable of the loop
    // macro. '_' as the index binder defines no index. The iterable
    // is any expression producing an array or a string (2026-12-27,
    // Perekk: an ordinary value position, like every parameter):
    // the parser cuts it by arity balance, infix/postfix
    // continuations included, and groups it before the body so
    // preprocessForeach can declare the binders with the element
    // type. A variable or string literal keeps the old single-token
    // path and its fast code generation; an expression is evaluated
    // once and its address+length pair snapshot into the cursor.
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
    literalRegistrationIndex: 0,
    literalPatternsDefined: false,
    macroExpansionMs: 0,
    macroExpansionDepth: 0,
    multiPostfixDefined: false,
    deferMacroExpansion: 0,
    syntaxCaptureDepth: 0,
    captureWarningsSeen: new Set<string>(),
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
    expansionScopeNodes: [],
    caxxReplayDepth: 0,
    // Default declaration for a function parameter in the
    // expansion program, cached per parameter token so the
    // completeCode list doMacro derives has stable token
    // identity for the trie (it used to be re-tokenized and
    // re-grouped on every expansion).
    parameterDefaultCache: new WeakMap<Token, Token>(),
    caxxEnabled: true,
    caxxDisk: undefined,
    caxxPending: undefined,
    caxxDelta: undefined,
    caxxOutcome: undefined,
    macroTransportedReads: [],
    showMacroExpansion: [],
    macroTraceSuppressed: new Map<string, number>(),
    macroTraceStack: [],
    macroTracePending: new Map<number, number>(),
    printDescriptors: [],
    printDescriptorByKey: new Map<string, PrintDescriptor>(),
    printLabelByName: new Map<string, string>(),
    printDescriptorIndex: 0,
    hostOnProgress: null,
    progressNodesCompiled: 0,
    progressNodesTotal: 0,
    progressFiles: new Map(),
    progressStageFile: null,
    progressOutermostFile: null,
    progressClearLine: null,
    hostVirtualFiles: null,
    hostDiagnostics: null,
    hostCwd: null,
    ambiguousLiteralCall: undefined,
    expansionSnapshotPlans: new WeakMap<Token, ExpansionSnapshotPlan>(),
    expansionDcePlans: new WeakMap<Token, ExpansionDcePlan | null>(),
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
    zpByteArrayElemMaxProven: new Set<Token>(),
    zpScalarInterval: new Map<Token, ZpInterval>(),
    zpAtElementJoins: new Map(),
    // Scalars proven to hold one exact value at every read: a
    // single top-level declaration assignment with an exact
    // interval and no other write anywhere. A merely exact joined
    // interval is not enough, because a read could precede the
    // assignment or skip it on a branch.
    zpExactConstants: new Map<Token, number>(),
    zpExact64Constants: new Map<Token, bigint>(),
    zpScalarReads: new Map<Token, Token[]>(),
    zpRangeUnknownDefs: new Set<Token>(),
    // Compile-time known length of an array/string variable, when
    // every assignment in the program gives it the same literal
    // length. Any other assignment (alias, call result, parameter,
    // a different length) makes it unknown. Consumers: counted-loop
    // bounds (while i < tab # unrolls and takes X like a literal
    // bound) and the byte range of a lenght expression.
    zpKnownLengths: new Map<Token, number>(),
    zpUnknownLengths: new Set<Token>(),
    zpLengthIntervals: new Map<Token, ZpInterval>(),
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
    S.reservedRanges = [];
    S.amigaDos = false;
    S.sharpOrigin = undefined;
    S.sharpRam = undefined;
    S.sharpRom = undefined;
    S.compact = false;
    S.vic20Ram = "16k";
    S.zpNoInline = false;
    S.zpPoolConfigured = undefined;
    S.zpInlineSites = new Map();
    S.zpInlineSuppressedSignatures = new Set();
    S.zpClassicDeadSignatures = new Set();
    S.zpClassicEntryDeadSignatures = new Set();
    S.zpInlineStack = [];
    S.zpReturnStack = [];
    S.zpPureFillXZero = false;
    S.zpCompilingClassicCopy = false;
    S.targetNumberWidth = 16;
    S.zpAllocationComments = [];
    S.zpUnsafeSignatures = new Set<FunctionSignature>();
    S.zpRecursiveFrameSignatures = new Set<FunctionSignature>();
    S.zpRecursiveSelfCalls = new Map<Token, number[]>();
    S.zpSpillSlotDefinitions = [];
    S.nakedCodegenRoots = undefined;
    S.zpMultCseStores = new Map<Token, string>();
    S.zpMultCseReuses = new Map<Token, string>();
    S.zpDivModCseStores = new Map<Token, string>();
    S.zpDivModCseReuses = new Map<Token, { slot: string, store: Token }>();
    S.zpDivModCseEmitted = new Set<Token>();
    S.zpRecipSiteCounts = new Map<number, number>();
    S.zpRecipHotSites = new Set<Token>();
    S.zpRecipHelperAsm = [];
    S.zpRecipHelpersEmitted = new Set<string>();
    S.zpGenericCseStores = new Map<Token, string>();
    S.zpGenericCseReuses = new Map<Token, { slot: string, store: Token }>();
    S.zpGenericCseEmitted = new Set<Token>();
    S.zpGenericCseCompiling = new Set<Token>();
    S.zpRegisterResultBodies = new Map<Token, Token>();
    S.zpRegisterVoidBodies = new Set<Token>();
    S.allocReportEnabled = false;
    S.allowSelfmod = false;
    S.selfmodRequiredBy = [];
    S.zpFallbackReportEnabled = false;
    S.zpFallbackEntries = new Map();
    S.compilerLogLevel = "normal";
    S.foreachSiteIndex = 0;
    S.gensymIndex = 0;
    S.macroExpansionIndex = 0;
    S.macroGroupIndex = 0;
    S.literalRegistrationIndex = 0;
    S.literalPatternsDefined = false;
    S.macroExpansionMs = 0;
    S.macroExpansionDepth = 0;
    S.progressFiles = new Map();
    S.progressStageFile = null;
    S.progressOutermostFile = null;
    S.progressNodesCompiled = 0;
    S.progressNodesTotal = 0;
    S.multiPostfixDefined = false;
    S.deferMacroExpansion = 0;
    S.syntaxCaptureDepth = 0;
    S.captureWarningsSeen = new Set<string>();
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
    S.expansionScopeNodes = [];
    S.caxxReplayDepth = 0;
    S.parameterDefaultCache = new WeakMap();
    S.expansionDcePlans = new WeakMap();
    S.caxxEnabled = true;
    S.caxxDisk = undefined;
    S.caxxPending = undefined;
    S.caxxDelta = undefined;
    S.caxxOutcome = undefined;
    S.macroTransportedReads = [];
    S.macroTraceStack = [];
    S.macroTracePending.clear();
    S.macroTraceSuppressed.clear();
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
    S.zpByteArrayElemMaxProven = new Set();
    S.zpScalarInterval = new Map();
    S.zpAtElementJoins = new Map();
    S.zpExactConstants = new Map();
    S.zpExact64Constants = new Map();
    S.zpScalarReads = new Map();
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

// Shared leaf helpers: diagnostics, word lookup, type
// sizing/equality, print descriptors, operand typing and
// other utilities every phase (vocabulary, parser,
// simulator, both backends) needs. They lived in
// zp6502.ts and cazz.ts until stage 4 redistributed
// them here so backend6502.ts and zp6502.ts both import
// only this module (zp also imports the emitter table).

export function is6502Target(target: Target): boolean { return target === "c64" || target === "vcs" || target === "vic20"; }

// The x86-64 backend (src/x86.ts, docs/x86-plan.md): one
// backend, two operating-system variants. Linux came
// first (stage 1); "freebsd" joined this predicate in
// stage 4, when it stopped being the old dead push/pop
// path and became the FreeBSD variant of the same table.
export function isX86Target(target: Target): boolean {
    return target === "linux" || target === "freebsd";
}

// The Amiga backend (src/m68k.ts, docs/amiga-plan.md):
// A500 bare metal, 68000. Number is 32 bit there, the
// register width, so Number and Long coincide in size
// while staying distinct types (plan decision 4).
export function isAmigaTarget(target: Target): boolean {
    return target === "amiga";
}

// Number width of a target: 64 on x86-64, 32 on Amiga,
// 16 on the 6502 targets and in the standalone
// simulator (which predicts the C64).
export function numberWidthForTarget(target: Target): number {
    if (isX86Target(target)) return 64;
    if (isAmigaTarget(target)) return 32;
    return 16;
}

export function isRomArrayType(t: ValueType | undefined): t is RomArrayType {
    return Array.isArray(t) && t[0] === "romarray";
}

export function isArrayLikeType(t: ValueType | undefined): t is ArrayType | RomArrayType {
    return Array.isArray(t) && (t[0] === "array" || t[0] === "romarray");
}

export function isSyntaxType(t: ValueType | undefined): t is SyntaxType {
    return Array.isArray(t) && t[0] === "syntax";
}

export function isArraySyntaxType(t: ValueType | undefined): boolean {
    return Array.isArray(t) && t[0] === "array" && isSyntaxType(t[1]);
}

// True when a Syntax value hides anywhere inside the type
// (array Syntax any, Syntax Bool): such a value exists
// only during macro expansion and must never reach a
// target program.
export function containsSyntaxType(t: ValueType | undefined): boolean {
    if (!Array.isArray(t)) return false;
    if (t[0] === "syntax") return true;
    if (t[0] === "usertype" || t[0] === "derived") return false;
    return t[1] !== "any" && containsSyntaxType(t[1]);
}

// The head text a macro reads as `parola`: the token as
// written, so a string literal keeps its quotes, a block
// reads "[", a quoted block "'[", an operator its symbol
// and a name its name. Grouped expression heads (the
// operator or call word) carry the same text in txt.
export function syntaxHeadText(token: Token): string {
    switch (token.type) {
        case "block":
        case "array_block":
        case "syntax_block":
            return "[";
        case "ref_block":
            return ":[";
        case "word_block":
            return "'[";
        case "group":
            return token.childs.length === 1
                ? syntaxHeadText(token.childs[0]) : "";
        default:
            return token.sourceTxt !== "" ? token.sourceTxt : token.txt;
    }
}

// The produced type a macro reads as `tipo`, spelled as in
// source (Bool, Number, void, array Number, ...). A
// deferred macro call whose expansion type is not known
// yet reads "any"; the typed capture that receives it
// after the splice validates the real type there.
export function syntaxTypeText(t: ValueType | undefined): string {
    if (t === undefined) return "any";
    switch (t) {
        case "number": return "Number";
        case "byte": return "Byte";
        case "long": return "Long";
        case "sbyte": return "SByte";
        case "snumber": return "SNumber";
        case "slong": return "SLong";
        case "2long": return "2Long";
        case "s2long": return "S2Long";
        case "string": return "String";
        case "bool": return "Bool";
        case "addr": return "Addr";
        case "void": return "void";
        case "never": return "never";
        case "record": return "record";
        case "any" as ValueType: return "any";
        default:
            if (t[0] === "usertype" || t[0] === "derived") return t[1];
            if (t[0] === "array") return "array " + syntaxTypeText(t[1]);
            if (t[0] === "romarray") return "rom-array " + syntaxTypeText(t[1]);
            if (t[0] === "addr") return "addr " + syntaxTypeText(t[1]);
            if (t[0] === "word") {
                return t[1] === "any" ? "Word" : "Word " + syntaxTypeText(t[1]);
            }
            return t[1] === "any" ? "Syntax any" : "Syntax " + syntaxTypeText(t[1]);
    }
}

export function sizeOfValueType(context: Context, t: ValueType, target: Target, sizeOfstructAsAddress = false, level = 0): number {

    const ADDR_SIZE: Record<Target, number> = { "c64": 2, "vcs": 2, "vic20": 2, "linux": 8, "freebsd": 8, "amiga": 4, "sharp": 2, "sim": 1 };
    const BOOL_SIZE: Record<Target, number> = { "c64": 1, "vcs": 1, "vic20": 1, "linux": 8, "freebsd": 8, "amiga": 4, "sharp": 1, "sim": 1 };
    const BYTE_SIZE: Record<Target, number> = { "c64": 1, "vcs": 1, "vic20": 1, "linux": 8, "freebsd": 8, "amiga": 4, "sharp": 1, "sim": 1 };
    const NUMBER_SIZE: Record<Target, number> = { "c64": 2, "vcs": 2, "vic20": 2, "linux": 8, "freebsd": 8, "amiga": 4, "sharp": 2, "sim": 1 };
    // Long: two 16-bit cells on the C64 ([hi below, lo TOS]
    // on the stack, little-endian [lo16][hi16] in memory),
    // one qword with the invariant value < 2^32 on x86,
    // one longword on Amiga (every scalar slot there is
    // 4 bytes, so every generated long access is even),
    // one JS number slot in the simulator.
    const LONG_SIZE: Record<Target, number> = { "c64": 4, "vcs": 4, "vic20": 4, "linux": 8, "freebsd": 8, "amiga": 4, "sharp": 4, "sim": 1 };
    const LONG2_SIZE: Record<Target, number> = { "c64": 8, "vcs": 8, "vic20": 8, "linux": 8, "freebsd": 8, "amiga": 8, "sharp": 8, "sim": 2 };
    const STRING_SIZE = ADDR_SIZE[target] + NUMBER_SIZE[target];
    const ARRAY_SIZE = ADDR_SIZE[target] + NUMBER_SIZE[target];

    switch (t) {
        case "addr": return ADDR_SIZE[target];
        case "bool": return BOOL_SIZE[target];
        case "byte": case "sbyte": return BYTE_SIZE[target];
        case "number": case "snumber": return NUMBER_SIZE[target];
        case "long": case "slong": return LONG_SIZE[target];
        case "2long": case "s2long": return LONG2_SIZE[target];
        case "string": return STRING_SIZE;
        case "void": return 0;
        case "never": return 0;
        case "record": return 0;
        default: {
            if (t[0] === "derived") {
                return sizeOfValueType(context, t[2], target, sizeOfstructAsAddress, level + 1);
            } else if (t[0] === "addr") {
                return ADDR_SIZE[target]; // usertype is alwaya an address
            } else if (t[0] === "array" || t[0] === "romarray") {
                return ARRAY_SIZE;
            } else if (t[0] === "word") {
                return STRING_SIZE;
            } else if (t[0] === "syntax") {
                // One opaque handle slot in the simulator.
                // On a target a Syntax value is refused
                // before code generation; the address size
                // only keeps context arithmetic total.
                return target === "sim" ? 1 : ADDR_SIZE[target];
            } else if (t[0] === "usertype") {
                if (sizeOfstructAsAddress && level > 0) return ADDR_SIZE[target];
                const typeName = t[1];
                const structDef = getWordDefinition(context, typeName);
                if (structDef === undefined || structDef.type !== "struct") {
                    logError(context.element!.loc, `getting the size of struct, can't find struct ${typeName}`);
                    exit();
                }

                let size = 0;
                for (let i = 0; i < structDef.elements.length; i++) {
                    const element = structDef.elements[i];
                    const currSize = sizeOfValueType(context, element.type, target, sizeOfstructAsAddress, level + 1);
                    size += currSize;
                }
                return size;
            }
        }
    }
    logError(context.element!.loc, `cannot compute the size for the type ${humanReadableType(t)}`);
    exit();
}

// Storage size: the bytes a value occupies inside an
// aggregate (array element, struct field), as opposed
// to the slot size sizeOfValueType measures for a
// variable, parameter or context offset. The two
// coincide on the 6502 targets and in the simulator;
// on x86 a scalar travels in a qword slot whatever its
// storage width. Print descriptors describe aggregate
// layout, so they read storage sizes. A struct value
// in an aggregate is its record address, an array or
// string value the address+length pair.
export function storageSizeOfValueType(context: Context, t: ValueType, target: Target): number {
    const rep = representationType(t);
    // Packed aggregates on x86 (Perekk 2026-12-31):
    // a Byte, SByte or Bool in an array or struct is
    // one byte, the C64 layout, while its variable
    // slot stays a qword.
    if ((target === "linux" || target === "freebsd")
        && (rep === "byte" || rep === "sbyte" || rep === "bool")) {
        return 1;
    }
    // Long/SLong likewise four bytes in an aggregate,
    // the C64 layout (Perekk 2026-12-31, separate step
    // from the Byte packing so numbers attribute).
    if ((target === "linux" || target === "freebsd")
        && (rep === "long" || rep === "slong")) {
        return 4;
    }
    return sizeOfValueType(context, rep, target, true, 1);
}

export function humanReadableType(t: ValueType | undefined): string {
    if (t === undefined) return "undefined";
    switch (t) {
        case "number": return "number";
        case "byte": return "byte";
        case "long": return "long";
        case "sbyte": return "SByte";
        case "snumber": return "SNumber";
        case "slong": return "SLong";
        case "2long": return "2Long";
        case "s2long": return "S2Long";
        case "string": return "string";
        case "bool": return "boolean";
        case "addr": return "addr";
        case "void": return "void";
        case "never": return "never";
        case "record": return "record";
        case "any" as ValueType: return "any";
        default:
            if (!(t instanceof Array)) {
                console.log(`Unnkown Type:`, t);
                exit();
            }
            if (t[0] === "array") return "Array of " + humanReadableType(t[1]);
            if (t[0] === "romarray") return "ROM array of " + humanReadableType(t[1]);
            if (t[0] === "addr") return "Address of " + humanReadableType(t[1]);
            if (t[0] === "word") return t[1] === "any" ? "Word of any type" : "Word of type " + humanReadableType(t[1]);
            if (t[0] === "syntax") return t[1] === "any" ? "Syntax of any type" : "Syntax of type " + humanReadableType(t[1]);
            return t[1];
    }

}

// The byte values of a rom-array token, validated: element
// type Byte only for now, at least one value, every value a
// numeric literal in 0..255 (a trailing !< cast is allowed
// and means the same). Anything else is a compile error at
// the offending token, never a silent truncation.
export function romArrayBytes(token: Token): number[] {
    if (token.childs.length !== 2) {
        logError(token.loc, `rom-array expects an element type and a value block: rom-array Byte [14 46 72]`);
        exit();
    }
    const typeToken = token.childs[0];
    if (typeToken.type !== "byte") {
        logError(typeToken.loc, `rom-array: only Byte elements are supported, not '${typeToken.sourceTxt}'`);
        exit();
    }
    const block = token.childs[1];
    if (block.type !== "array_block" && block.type !== "word_block" && block.type !== "block") {
        logError(block.loc, `rom-array expects its values in a block: rom-array Byte [14 46 72]`);
        exit();
    }
    if (block.childs.length === 0) {
        logError(block.loc, `rom-array: at least one value`);
        exit();
    }
    const bytes: number[] = [];
    for (let i = 0; i < block.childs.length; i++) {
        const element = block.childs[i];
        // The value block is data (word_block), so a cast
        // after a literal is a separate token, not a child.
        if (element.type === "cast_byte" && element.childs.length === 0
            && bytes.length > 0) continue;
        const literal = element.type === "cast_byte" && element.childs.length === 1
            ? element.childs[0] : element;
        if (literal.type !== "literal"
            || !/^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(literal.txt)) {
            logError(element.loc, `rom-array: values must be numeric literals 0..255, not '${element.sourceTxt}'`);
            exit();
        }
        const value = parseLiteralBigInt(literal.txt);
        if (value < 0n || value > 255n) {
            logError(element.loc, `rom-array: value ${literal.txt} out of range 0..255`);
            exit();
        }
        bytes.push(Number(value));
    }
    return bytes;
}

export function romArrayTableFor(token: Token): RomArrayTable {
    const existing = S.romArrayTables.get(token);
    if (existing !== undefined) return existing;
    const bytes = romArrayBytes(token);
    const parent = token.parent;
    const assignedName = parent !== undefined
        && (parent.type === "lit_word" || parent.type === "set_word")
        && /^[A-Za-z_][A-Za-z0-9_]*$/.test(parent.txt)
        ? parent.txt : undefined;
    let label = assignedName !== undefined
        ? `${assignedName}_table` : `ROMARRAY_${S.romArrayLabelIndex++}`;
    const taken = new Set([...S.romArrayTables.values()].map(t => t.label));
    if (taken.has(label)) {
        let suffix = 2;
        while (taken.has(`${label}_${suffix}`)) suffix++;
        label = `${label}_${suffix}`;
    }
    const table = { label, bytes };
    S.romArrayTables.set(token, table);
    return table;
}

// A deferred macro call (inside a Syntax capture body or
// a !syntax template) expands after the splice, so the
// type of the value it will produce is unknown while it
// sits in the tree: out is Syntax any as a placeholder,
// not a Syntax value. A block or group whose last child
// is such a call carries the same unknown type, which is
// how a bracketed condition [x = 1] reads before either
// validates it as Bool after the splice.
export function isUnknownExpansionType(token: Token): boolean {
    if (token.deferredMacro) return true;
    // A macro word nested as an argument inside a capture
    // (emit hor_char) was not grouped as a deferred call
    // element, so it carries no flag and its out may be
    // the template type from its signature: still a
    // deferred expansion, validated after the splice.
    if (S.deferMacroExpansion > 0 && token.type === "word") {
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type === "function" && def.isMacro) {
            // A mixed name: the function signature's
            // result type is known even while deferred,
            // only a macro signature's is not. When no
            // signature is selected yet, stay
            // conservative and defer.
            const signature = token.functionSignature
                ?? findSuitableSignature(token.childs, def.signatures);
            if (signature === undefined || isMacroSignature(signature)) return true;
        }
    }
    if (!isSyntaxType(token.out) || token.out[1] !== "any") return false;
    if ((token.type === "block" || token.type === "group")
        && token.childs.length > 0) {
        return isUnknownExpansionType(token.childs[token.childs.length - 1]);
    }
    return false;
}

export function findSuitableSignature(tokenChilds: Array<Token>, signatures: Array<FunctionSignature>): FunctionSignature | undefined {
    S.ambiguousLiteralCall = undefined;

    // One parameter against one accepted type. A union
    // parameter accepts a set of types: it is compatible
    // when any member is, exactly as the same call would
    // have matched that member's clone before unions
    // became signatures.
    const parameterCompatible = (currentSignatureType: ValueType, j: number): boolean => {
        const childOuputType = getReturnTypeOfAWord(tokenChilds[j]);
        if (areTypesEqual(currentSignatureType, childOuputType)) return true;
        if (childOuputType === "never") return true;
        if ((childOuputType as string) === "any") return true;
        if (isUnknownExpansionType(tokenChilds[j])) return true;
        if (isAdaptableLiteralToType(tokenChilds[j], currentSignatureType)) return true;
        if (currentSignatureType instanceof Array) {
            const [sign1, sign2] = currentSignatureType;
            if (sign1 === "word" && (sign2 === "any" || areTypesEqual(sign2, childOuputType))) {
                return true;
            }
            if (sign1 === "syntax" && (sign2 === "any"
                || areTypesEqual(sign2, childOuputType)
                || tokenChilds[j].type === "block"
                || tokenChilds[j].type === "syntax_block"
                || tokenChilds[j].type === "word_block")) {
                return true;
            }
            if (sign1 === "array" && sign2 instanceof Array && sign2[0] === "word" && sign2[1] !== "any") {
                if (areTypesEqual(sign2[1], childOuputType)) {
                    return true;
                }
                if (tokenChilds[j].type === "word_block") {
                    const inner = tokenChilds[j].childs;
                    const innerType = inner.length === 1
                        && !(inner[0].type === "word"
                            && getWordDefinition(inner[0].context, inner[0].txt) === undefined)
                        ? getReturnTypeOfAWord(inner[0])
                        : (() => {
                            const last = inner.at(-1);
                            const def = last ? getWordDefinition(last.context, last.txt) : undefined;
                            return def?.type === "function" && def.position === "postfix"
                                ? def.signatures[0]?.out : undefined;
                        })();
                    if (innerType !== undefined
                        && !areTypesEqual(sign2[1], innerType)) {
                        // fall through to mismatch
                    } else {
                        return true;
                    }
                }
            }
            const childTokenType = tokenChilds[j].type;
            if (areTypesEqual(currentSignatureType, ["array", ["word", "any"]]) && childTokenType === "block") {
                return true;
            }
            if (areTypesEqual(currentSignatureType, ["array", ["syntax", "any"]])
                && (childTokenType === "block"
                    || childTokenType === "syntax_block"
                    || childTokenType === "word_block")) {
                return true;
            }
            if (sign1 === "syntax"
                && (sign2 === "any" || areTypesEqual(sign2, childOuputType))) {
                return true;
            }
        }
            return false;
    };

    const parameterTypes = (sig: FunctionSignature, j: number): Array<ValueType> =>
        sig.insSets?.[j] ?? [sig.ins[j]];

    const compatible = (currentSignature: FunctionSignature): boolean => {
        if (currentSignature.ins.length !== tokenChilds.length) return false;
        for (let j = 0; j < currentSignature.ins.length; j++) {
            if (!parameterTypes(currentSignature, j)
                .some(type => parameterCompatible(type, j))) return false;
        }
        return true;
    };

    // Exact signature first, then compatible ones with
    // specific capture signatures (array Word Decimal)
    // before any-capture ones (array Word any), so
    // library overloads win over the core print and
    // comparison macros.
    const exact = signatures.find(sig =>
        sig.ins.length === tokenChilds.length
        && sig.ins.every((t, j) =>
            parameterTypes(sig, j).some(member =>
                areTypesEqual(member, getReturnTypeOfAWord(tokenChilds[j])))));
    const ordered = [...signatures].sort((a, b) => {
        const specific = (sig: FunctionSignature) => sig.ins.some((t, j) =>
            parameterTypes(sig, j).some(member =>
                member instanceof Array && member[0] === "array" && member[1] instanceof Array
                && member[1][0] === "word" && member[1][1] !== "any")) ? 0 : 1;
        // A block capture knows its shape before the
        // signature is chosen: array Syntax any for an
        // element sequence, Syntax any for one expression.
        // The overload matching that shape exactly wins
        // over the other capture form (def: single value
        // against block sequence), even when another
        // parameter (a Syntax Word binder) keeps the
        // whole signature from being exact.
        const exactMatches = (sig: FunctionSignature) => sig.ins
            .filter((t, j) => parameterTypes(sig, j).some(member =>
                areTypesEqual(member, getReturnTypeOfAWord(tokenChilds[j]))))
            .length;
        return exactMatches(b) - exactMatches(a)
            || specific(a) - specific(b);
    });
    let chosen = exact ?? ordered.find(compatible);
    if (chosen === undefined) return undefined;

    // Mixed Syntax / non-Syntax overloads in unbracketed
    // form are ambiguous: Syntax Number and Number both
    // take 42, Syntax Word and Word any both take a
    // name, and silently picking one would confuse who
    // programs. A bracketed argument chooses the Syntax
    // signature, as a block only Syntax capture takes.
    // Refusing here makes the caller list the signatures.
    const ambiguous = signatures.some(sig => sig !== chosen
        && compatible(sig)
        && sig.ins.some((t, j) => {
            const child = tokenChilds[j];
            return parameterTypes(sig, j).some(containsSyntaxType)
                !== parameterTypes(chosen!, j).some(containsSyntaxType)
                && child.type !== "block"
                && child.type !== "syntax_block"
                && child.type !== "word_block";
        }));
    if (ambiguous) return undefined;

    // Literal adaptation must not silently pick an overload.
    // A literal is a Number by default, so an exact Number
    // signature wins over an adaptable Byte one, as plot
    // (Number against SNumber) has always relied on. But
    // with no exact signature, a literal that fits two
    // overloads differing only in the literal's parameter
    // type (Byte against Long, array Byte against array
    // Long) is ambiguous: refusing here makes the caller
    // report it, and an explicit cast chooses. A literal
    // that fits only one of them selects that one, so
    // f 300 reaches the Long overload and f -1 the SByte.
    if (exact === undefined && signatures.length > 1
        && tokenChilds.some(child => isIntegerLiteral(child)
            || arrayLiteralChain(child) !== undefined)) {
        const fits = (sig: FunctionSignature) => sig.ins.every((t, j) =>
            parameterTypes(sig, j).some(member =>
                !isAdaptableLiteralToType(tokenChilds[j], member)
                || literalFitsType(tokenChilds[j], member)));
        const fitting = signatures.filter(sig => compatible(sig) && fits(sig));
        const tupleOf = (sig: FunctionSignature) => sig.ins
            .map((t, j) => parameterTypes(sig, j)
                .map(member => JSON.stringify(member)).join("|"))
            .join(",");
        const distinct = [...new Map(fitting.map(sig =>
            [tupleOf(sig), sig])).values()];
        const differsOnlyInLiteral = (a: FunctionSignature, b: FunctionSignature) =>
            a.ins.every((t, j) => {
                const typesA = parameterTypes(a, j), typesB = parameterTypes(b, j);
                if (typesA.map(m => JSON.stringify(m)).join("|")
                    === typesB.map(m => JSON.stringify(m)).join("|")) return true;
                return typesA.some(m => isAdaptableLiteralToType(tokenChilds[j], m)
                        && literalFitsType(tokenChilds[j], m))
                    && typesB.some(m => isAdaptableLiteralToType(tokenChilds[j], m)
                        && literalFitsType(tokenChilds[j], m));
            });
        const base = fitting.includes(chosen!) ? chosen! : distinct[0];
        const rival = base === undefined ? undefined
            : distinct.find(sig => tupleOf(sig) !== tupleOf(base)
                && differsOnlyInLiteral(base, sig));
        if (rival !== undefined && base !== undefined) {
            const positions = base.ins
                .map((t, j) => ({ j, types: parameterTypes(base, j),
                    rivalTypes: parameterTypes(rival, j) }))
                .filter(({ j, types, rivalTypes }) =>
                    types.map(m => JSON.stringify(m)).join("|")
                        !== rivalTypes.map(m => JSON.stringify(m)).join("|"));
            S.ambiguousLiteralCall = "ambiguous call: "
                + positions.map(({ j, types, rivalTypes }) =>
                    `the literal at position ${j + 1} fits both `
                    + `${types.map(m => humanReadableType(m)).join(" / ")} and `
                    + `${rivalTypes.map(m => humanReadableType(m)).join(" / ")}`)
                    .join(", ")
                + "; write an explicit cast on the literal to choose the overload";
            return undefined;
        }
        // The literal's range selected the fitting overload
        // over a compatible one it does not fit.
        if (base !== undefined && !fitting.includes(chosen!)) {
            chosen = base;
        }
    }

    // The same ambiguity inside one union parameter: a
    // literal fitting two members, neither of them its
    // default Number, must not silently instantiate the
    // first member (Integer [Byte Long] called with 40).
    if (chosen.insSets !== undefined) {
        for (let j = 0; j < chosen.ins.length; j++) {
            const fittingMembers = parameterTypes(chosen, j).filter(member =>
                isAdaptableLiteralToType(tokenChilds[j], member)
                && literalFitsType(tokenChilds[j], member));
            if (fittingMembers.length > 1
                && !fittingMembers.some(member => areTypesEqual(member,
                    getReturnTypeOfAWord(tokenChilds[j])))) {
                S.ambiguousLiteralCall = "ambiguous call: "
                    + `the literal at position ${j + 1} fits both `
                    + fittingMembers.map(m => humanReadableType(m)).join(" and ")
                    + " of the union parameter; write an explicit cast "
                    + "on the literal to choose";
                return undefined;
            }
        }
    }

    // A union template matched: specialise it to the
    // concrete combination this call uses (cached in
    // the parser), so the caller always receives a
    // signature whose ins, out and body are concrete.
    const concrete = chosen.insSets !== undefined && unionInstantiator !== undefined
        ? unionInstantiator(chosen, tokenChilds)
        : chosen;

    for (let j = 0; j < concrete.ins.length; j++) {
        adaptLiteralToType(tokenChilds[j], concrete.ins[j],
            `parameter ${j + 1} declared ${typeNameOf(concrete.ins[j])}`);
    }
    return concrete;
}

export function sizeOfContextMetadata(context: Context, target: Target): number {

    if (context.parent === undefined) return 0;

    if (is6502Target(target)) {
        return 1; // 1 byte for the static context in <CTX_PAGE> page
    }

    return sizeOfValueType(context, "addr", target);

}

export function sizeOfContextWithMetadata(context: Context, target: Target): number {
    return sizeOfContextMetadata(context, target) + sizeOfContext(context, target);
}

export function sizeOfContext(context: Context, target: Target): number {
    if (context.parent === undefined) return 0;
    if (context.element?.type === "record") return 0;
    return sizeOfRecord(context, target);
}

export function sizeOfRecord(context: Context, target: Target): number {
    let size = 0;
    const aliases = S.contextAliasNames.get(context);
    for (const name in context.varsDefinition) {
        if (aliases?.has(name)) continue;
        const varDef = context.varsDefinition[name];
        if (varDef.type === "value") size += sizeOfValueType(context, varDef.internalType, target, true, 1);
        if (varDef.type === "function") size += sizeOfValueType(context, varDef.internalType, target) * varDef.signatures.length;
    }
    return size;
}

export function getWordDefinition(context: Context | undefined, variableName: string): VarDefinitionSpec | undefined {
    if (context === undefined) return undefined;
    // Iterative chain walk (macro residual colli): this is
    // called millions of times per large compile (6.9M
    // calls on the x11 program), most resolving several
    // contexts up, so the recursive form paid a function
    // call per level for the same dictionary probes.
    // A resolution cache keyed by (context, name) with a
    // global epoch bumped on every definition-table
    // write was measured worse on the x11 compile:
    // registrations interleave with lookups during
    // grouping, so entries rarely survive to a second
    // hit and the Map upkeep is pure cost.
    while (true) {
        // A record context holds field names, not
        // variables: struct declaration reads its
        // elements straight from the table, and a
        // construction's field values are ordinary code
        // in the enclosing scope. Resolving a name to a
        // field definition made 'w w read a phantom slot
        // (the record frame has size zero, see
        // sizeOfContext) instead of the outer w, with
        // later fields shifted by one; the hygiene pass
        // already treats field names as non-binders.
        // Skip the record table so every reference
        // resolves where it was written, outside the
        // record.
        // Probe first, record check only on a hit: most
        // levels miss (5.15M levels for 2.13M calls on the
        // x11 compile), and a miss continues outward
        // whether the table is a record's or not. A hit in
        // a record table is a field, not a variable, so it
        // too continues outward.
        const tryDef = context.varsDefinition[variableName];
        if (tryDef !== undefined
            && context.element?.type !== "record") return tryDef;
        if (context.parent === undefined) return undefined;
        context = context.parent;
    }
}

export function isDefinitionAlias(context: Context, name: string): boolean {
    return S.contextAliasNames.get(context)?.has(name) ?? false;
}

export function getReturnTypeOfAWord(token: Token): ValueType {

    if (token.type === "ref_block") return "addr";
    if (token.type === "record") return "record";
    if (token.type === "word_block") {
        return ["array", ["word", "any"]];
    }
    if (token.type === "syntax_block") {
        return token.syntaxSingle
            ? ["syntax", "any"] : ["array", ["syntax", "any"]];
    }


    if (token.out === undefined) {
        if (token.type === "word") {
            const varDef = getWordDefinition(token.context, token.txt);
            if (varDef?.type === "value") return varDef.out;
            if (varDef?.type === "function") {
                // A macro call deferred inside a capture or
                // template expands after the splice: its
                // signature out is the template it returns,
                // not the type the expansion produces, so
                // validation defers to the regroup there
                // (emit hor_char, hor_char a define macro
                // returning '[99 !<]).
                const signature = token.functionSignature
                    ?? findSuitableSignature(token.childs, varDef.signatures);
                if (S.deferMacroExpansion > 0
                    && (signature === undefined
                        ? varDef.isMacro
                        : isMacroSignature(signature))) {
                    return "any" as ValueType;
                }
                if (signature) return signature.out;
            }
            // Gensym reference in a !syntax fragment,
            // defined by the outer template it splices
            // into: any until the expansion regroups.
            if (S.deferMacroExpansion > 0
                && token.metadata?.origin === "gensym") return "any" as ValueType;
            if (token.syntaxBinderReference) return "any" as ValueType;
        }
        if (token.type === "literal" && token.sourceTxt?.startsWith("'")) {
            return ["word", "any"];
        }

        logError(token.loc, `the type of word '${token.txt}' is undefined`);
        exit();
    }

    return token.out;
}

// The type a signature error should name for an argument
// as given. Diagnostic only: matching keeps reading
// getReturnTypeOfAWord, where a word_block is array Word
// any whatever it holds, so no signature is accepted or
// refused differently because of this. But when the
// produced type of the captured expression is known --
// the capture conversion stamps it on the word_block it
// builds, an expression capture stamps its declared
// type, a single grouped element carries its own out --
// the message names it instead of leaking the any
// placeholder: twice(Array of Word of type number), not
// of any type. A quoted block whose elements were never
// grouped or typed stays any, honestly.
export function givenTypeOfAWord(token: Token): ValueType {
    if (token.type === "word_block") {
        const producedOf = (t: ValueType | undefined): ValueType | undefined => {
            if (t === undefined || (t as string) === "any") return undefined;
            if (t instanceof Array && (t[0] === "word" || t[0] === "syntax")) {
                return t[1] === "any" ? undefined : t[1];
            }
            if (t instanceof Array && t[0] === "array"
                && t[1] instanceof Array
                && (t[1][0] === "word" || t[1][0] === "syntax")) {
                return t[1][1] === "any" ? undefined : t[1][1];
            }
            return t;
        };
        const produced = producedOf(token.out)
            ?? (token.childs.length === 1
                ? producedOf(token.childs[0].out)
                : undefined);
        return ["array", ["word", produced ?? "any"]];
    }
    if (token.out !== undefined) return token.out;
    return getReturnTypeOfAWord(token);
}

// Byte literal adaptation. An integer literal is a number by
// default, and it only becomes a byte where a byte type is
// already declared by somebody else: the other operand of an
// arithmetic or comparison operator, the variable (or struct
// field, or array element) being assigned, a function
// parameter declared Byte, another return path or either
// branch of the same expression, an array literal whose
// element type is declared by its context or by a non-literal
// element, or poke/emit. It never decides on its own: print
// and bare expressions keep the literal a number, an index
// (at/change) and a shift count declare no single type (a
// Number index into a large array stays legal), and the !<
// cast stays the explicit way to truncate a computed value
// or to declare a byte where nobody else did ('x 0 !<). A
// literal outside 0..255 in a byte context is a compile error,
// never a silent truncation; the same holds for every numeric
// type, with its own range. Where a literal fits two overloads
// and neither is its default Number, the call is ambiguous
// and refused, never silently resolved by declaration order.
// This runs in the shared type checker, so it applies to
// every target and to both code paths.
//
// In an expression [100] is 100, so adaptation sees through
// a chain of single-child wrappers (hand-written blocks,
// nested blocks, the transparent group a macro splice puts
// around a captured expression) down to the literal itself,
// exactly where the bare literal would adapt and nowhere
// else. A block with more than one child (statements,
// definitions, effects) stays opaque, and a quoted
// word_block is data, never entered. A wrapper already typed
// as something other than the literal's number is not seen
// through either: its type was decided by somebody else.
function integerLiteralChain(token: Token): Token[] | undefined {
    const chain: Token[] = [];
    let current = token;
    while ((current.type === "group" || current.type === "block")
        && current.childs.length === 1) {
        if (current.out !== undefined && current.out !== "number") return undefined;
        chain.push(current);
        current = current.childs[0];
    }
    if (current.type !== "literal" || current.out !== "number"
        || current.internalValueType !== "number"
        || !/^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(current.txt)) {
        return undefined;
    }
    chain.push(current);
    return chain;
}

export function isIntegerLiteral(token: Token): boolean {
    return integerLiteralChain(token) !== undefined;
}

function literalRangeOf(type: ValueType): [bigint, bigint] {
    const w = BigInt(widthForType(type));
    return isSignedType(type)
        ? [-(1n << (w - 1n)), (1n << (w - 1n)) - 1n]
        : [0n, (1n << w) - 1n];
}

// The array literal behind a token, seeing through the same
// single-child wrappers as an integer literal: `array [1 2]`
// is an array token holding one array_block of elements.
function arrayLiteralChain(token: Token): Token[] | undefined {
    const chain: Token[] = [];
    let current = token;
    while ((current.type === "group" || current.type === "block")
        && current.childs.length === 1) {
        if (current.out !== undefined
            && !(current.out instanceof Array && current.out[0] === "array")) {
            return undefined;
        }
        chain.push(current);
        current = current.childs[0];
    }
    if (current.type !== "array" || current.childs.length !== 1
        || current.childs[0].type !== "array_block") return undefined;
    chain.push(current);
    return chain;
}

function elementTypeOf(token: Token): ValueType | undefined {
    if (token.out !== undefined) return token.out;
    if (token.type === "word") {
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type === "value") return def.out;
        if (def?.type === "function") return token.functionSignature?.out;
    }
    return undefined;
}

// Could this token take the declared type by literal
// adaptation alone: an integer literal for a numeric type,
// or an array literal whose elements each either already
// have the element type or adapt to it, recursively.
export function isAdaptableLiteralToType(token: Token, type: ValueType): boolean {
    if (isNumericValueType(type)) return isIntegerLiteral(token);
    if (type instanceof Array && type[0] === "array") {
        const chain = arrayLiteralChain(token);
        if (chain === undefined) return false;
        const elements = chain[chain.length - 1].childs[0].childs;
        return elements.length > 0 && elements.every(element =>
            isAdaptableLiteralToType(element, type[1])
            || areTypesEqual(type[1], elementTypeOf(element) ?? "void"));
    }
    return false;
}

// Does the literal also fit the declared type's range, so
// adaptation would succeed rather than error? Overload
// resolution uses this: a literal that fits only one of two
// overloads is not ambiguous, it selects the fitting one.
export function literalFitsType(token: Token, type: ValueType): boolean {
    if (isNumericValueType(type)) {
        const chain = integerLiteralChain(token);
        if (chain === undefined) return false;
        if (type === "number") return true;
        const value = parseLiteralBigInt(chain[chain.length - 1].txt);
        const [lo, hi] = literalRangeOf(type);
        return value >= lo && value <= hi;
    }
    if (type instanceof Array && type[0] === "array") {
        const chain = arrayLiteralChain(token);
        if (chain === undefined) return false;
        const elements = chain[chain.length - 1].childs[0].childs;
        return elements.length > 0 && elements.every(element =>
            literalFitsType(element, type[1])
            || areTypesEqual(type[1], elementTypeOf(element) ?? "void"));
    }
    return false;
}

export function adaptLiteralToType(token: Token, type: ValueType, context: string): boolean {
    if (type instanceof Array && type[0] === "array") {
        if (!isAdaptableLiteralToType(token, type)) return false;
        const chain = arrayLiteralChain(token)!;
        const elements = chain[chain.length - 1].childs[0].childs;
        for (const element of elements) {
            adaptLiteralToType(element, type[1], context);
        }
        for (const node of chain) node.out = type;
        return true;
    }
    const chain = integerLiteralChain(token);
    if (chain === undefined || !isNumericValueType(type)) return false;
    const literal = chain[chain.length - 1];
    if (type !== "number") {
        const value = parseLiteralBigInt(literal.txt);
        const [lo, hi] = literalRangeOf(type);
        if (value < lo || value > hi) {
            logError(literal.loc, `the literal ${literal.txt} does not fit in ${typeNameOf(type)} (${lo}..${hi}) where ${context} expects ${typeNameOf(type)}; use an explicit cast if truncation is intended`);
            exit();
        }
    }
    // The literal and every wrapper around it take the
    // adapted type, so type reads on the operand token
    // (the block or group) and on the literal agree.
    for (const node of chain) node.out = type;
    literal.internalValueType = type;
    return true;
}

// An array literal with no declared context still adapts
// its integer literals to the element type a non-literal
// element declares: array [0 !< 1 2] is an array of Byte,
// array [1 2] stays an array of Number because nobody
// declared Byte. Called before the element type check,
// which then reports any remaining mismatch as before.
export function adaptArrayLiteralElements(block: Token) {
    const literalShaped = (element: Token): boolean =>
        isIntegerLiteral(element)
        || (arrayLiteralChain(element) !== undefined
            && arrayLiteralChain(element)![arrayLiteralChain(element)!.length - 1]
                .childs[0].childs.every(literalShaped));
    const declared = block.childs
        .filter(element => !literalShaped(element))
        .map(element => elementTypeOf(element))
        .find(type => type !== undefined && type !== "number");
    if (declared === undefined) return;
    for (const element of block.childs) {
        adaptLiteralToType(element, declared,
            "an array literal whose other elements declare that type");
    }
}
export function adaptLiteralToByte(token: Token, context: string): boolean {
    return adaptLiteralToType(token, "byte", context);
}

// Internal print primitive mode, written only by the core
// prin/print macros: 0 compact with labels, 1 compact values,
// 2 vertical with labels, 3 vertical values. The mode is a
// literal second child and is never compiled as a value.
export function printModeOf(token: Token): number {
    const mode = token.childs[1];
    const value = mode?.type === "literal" ? Number(mode.txt) : NaN;
    if (!Number.isInteger(value) || value < 0 || value > 3) {
        logError(token.loc, `'__prin' mode must be a literal from 0 to 3`);
        exit();
    }
    return value;
}

export function printIsComposite(type: ValueType): boolean {
    return type instanceof Array && (type[0] === "usertype"
        || (isArrayLikeType(type) && printIsComposite(type[1])));
}

export function printTypeKey(context: Context, type: ValueType): string {
    if (typeof type === "string") return type;
    if (type[0] === "usertype") {
        const def = getWordDefinition(context, type[1]);
        const loc = def?.type === "struct" ? def.token.loc : undefined;
        return loc === undefined ? `struct(${type[1]})`
            : `struct(${type[1]}@${loc.filename}:${loc.row}:${loc.col})`;
    }
    if (type[0] === "derived") return `derived(${type[1]})`;
    if (isArrayLikeType(type)) return `array(${printTypeKey(context, type[1])})`;
    if (type[0] === "word") return `word(${String(type[1])})`;
    if (type[0] === "syntax") return `syntax(${String(type[1])})`;
    return `addr(${printTypeKey(context, type[1])})`;
}

export function printKindOf(type: ValueType): number {
    switch (type) {
        case "byte": return 0;
        case "bool": return 1;
        case "number": return 2;
        case "long": return 3;
        case "sbyte": return 9;
        case "snumber": return 10;
        case "slong": return 11;
        case "2long": return 12;
        case "s2long": return 13;
        case "string": return 4;
        case "addr": return 7;
        default:
            if (isArrayLikeType(type)) return 5;
            if (type[0] === "usertype") return 6;
            if (type[0] === "word") return 8;
            return 7;
    }
}

export function printLabelFor(name: string, target: Target): string {
    // Uppercase: PETSCII lowercase codes show as graphics.
    const upper = name.toUpperCase();
    const existing = S.printLabelByName.get(upper);
    if (existing !== undefined) return existing;
    const label = `print_lbl_${S.printDescriptorIndex++}`;
    S.printLabelByName.set(upper, label);
    const bytes = [...upper].map(c => c.charCodeAt(0) & 255).join(",");
    S.printDescriptors.push({
        label,
        lines: is6502Target(target) ? [`${label}:`, `    BYTE ${bytes}`]
            : isAmigaTarget(target) ? [`${label}:`, `    dc.b ${bytes}`]
            : [`${label}:`, `    .byte ${bytes}`],
    });
    return label;
}

export function printDescriptorFor(context: Context, type: ValueType, target: Target): string {
    const key = target + ":" + printTypeKey(context, type);
    const existing = S.printDescriptorByKey.get(key);
    if (existing !== undefined) return existing.label;
    const entry: PrintDescriptor = {
        label: `print_desc_${S.printDescriptorIndex++}`,
        lines: [],
    };
    // Register before recursing so a struct that (through an
    // array field) contains itself reuses this descriptor.
    S.printDescriptorByKey.set(key, entry);
    S.printDescriptors.push(entry);
    const kind = printKindOf(type);
    if (isArrayLikeType(type)) {
        const elemType = type[1];
        const elemDesc = printDescriptorFor(context, elemType, target);
        const elemSize = storageSizeOfValueType(context, elemType, target);
        const flags = (printIsComposite(elemType) ? 1 : 0)
            + (elemType instanceof Array && elemType[0] === "usertype" ? 2 : 0);
        // Amiga layout: kind/elemSize/flags/pad bytes,
        // then the element descriptor pointer as a
        // longword at +4, the descriptor itself aligned
        // to 4 so every longword read is even.
        entry.lines = is6502Target(target)
            ? [`${entry.label}:`, `    BYTE 5,${elemSize},${flags}`, `    WORD ${elemDesc}`]
            : isAmigaTarget(target)
            ? [`    cnop 0,4`, `${entry.label}:`, `    dc.b 5,${elemSize},${flags},0`, `    dc.l ${elemDesc}`]
            : [`${entry.label}:`, `    .byte 5,${elemSize},${flags}`, `    .quad ${elemDesc}`];
    } else if (type instanceof Array && type[0] === "usertype") {
        const structDef = getWordDefinition(context, type[1]);
        if (structDef === undefined || structDef.type !== "struct") {
            logError(context.element?.loc ?? { row: 1, col: 1, filename: "" },
                `cannot find struct definition '${type[1]}' for printing`);
            exit();
        }
        // Amiga layout: kind byte plus three pad bytes,
        // field count longword at +4, then 16-byte field
        // entries (label, length, offset, descriptor).
        const lines: string[] = is6502Target(target)
            ? [`${entry.label}:`, `    BYTE 6`, `    WORD ${structDef.elements.length}`]
            : isAmigaTarget(target)
            ? [`    cnop 0,4`, `${entry.label}:`, `    dc.b 6,0,0,0`, `    dc.l ${structDef.elements.length}`]
            : [`${entry.label}:`, `    .byte 6`, `    .quad ${structDef.elements.length}`];
        let offset = 0;
        for (const element of structDef.elements) {
            const fieldType = element.def.out ?? element.type;
            const fieldDesc = printDescriptorFor(context, fieldType, target);
            const label = printLabelFor(element.name, target);
            if (is6502Target(target)) {
                lines.push(`    WORD ${label}`, `    BYTE ${element.name.length}`,
                    `    WORD ${offset}`, `    WORD ${fieldDesc}`);
            } else if (isAmigaTarget(target)) {
                lines.push(`    dc.l ${label}`, `    dc.l ${element.name.length}`,
                    `    dc.l ${offset}`, `    dc.l ${fieldDesc}`);
            } else {
                lines.push(`    .quad ${label}`, `    .quad ${element.name.length}`,
                    `    .quad ${offset}`, `    .quad ${fieldDesc}`);
            }
            offset += storageSizeOfValueType(context, element.type, target);
        }
        entry.lines = lines;
    } else {
        entry.lines = is6502Target(target)
            ? [`${entry.label}:`, `    BYTE ${kind}`]
            : isAmigaTarget(target)
            ? [`    cnop 0,4`, `${entry.label}:`, `    dc.b ${kind}`]
            : [`${entry.label}:`, `    .byte ${kind}`];
    }
    return entry.label;
}

export function logError(loc: Location, msg: string, warning: boolean = false) {
    if (S.hostDiagnostics !== null) {
        // A host receives diagnostics as data and decides
        // how to show them: the studio compiles at "quiet"
        // and still needs warnings for its gutter.
        S.hostDiagnostics.push({ filename: loc.filename, row: loc.row, col: loc.col, message: msg, warning });
        return;
    }
    // --quiet: errors only, warnings stay silent.
    if (warning && S.compilerLogLevel === "quiet") return;
    // Permanent output must not print over a transient
    // progress live line on the same terminal.
    if (S.progressClearLine) S.progressClearLine();
    const line = loc.filename in S.sourceCode ? S.sourceCode[loc.filename].split("\n")[loc.row - 1] : `<cannot retrieve the source line in file ${loc.filename}>`;
    console.log(line);
    console.log(" ".repeat(loc.col - 1) + `^ (row: ${loc.row} col: ${loc.col})`);
    if (warning) {
        console.warn(`(file://${loc.filename}:${loc.row}:${loc.col}) WARNING: ${msg}`);
    } else {
        console.error(`(file://${loc.filename}:${loc.row}:${loc.col}) ERROR: ${msg}`);
    }
}

export function exit(): never {
    if (S.hostDiagnostics !== null) {
        throw new CazzilloCompileError(S.hostDiagnostics);
    }
    if (S.progressClearLine) S.progressClearLine();
    Deno.exit(1);
}

export function areTypesEqual(signatureType: ValueType, actualParameter: ValueType): boolean {
    // "any" is the deferred-validation placeholder (binder
    // reference, gensym, unknown macro expansion): it is
    // compatible here and validated where the code lands.
    if ((actualParameter as string) === "any"
        || (signatureType as string) === "any") return true;
    if (typeof signatureType === "string") {
        return signatureType === actualParameter;
    }
    if (typeof actualParameter === "string") return false; // to make tsc happy

    if (signatureType[0] !== actualParameter[0]) return false
    if (signatureType[0] === "usertype") {
        return actualParameter[0] === "usertype"
            && signatureType[1] === actualParameter[1];
    }
    if (actualParameter[0] === "usertype") return false; // to make tsc happy

    if (signatureType[0] === "derived") {
        return actualParameter[0] === "derived"
            && signatureType[1] === actualParameter[1]
            && signatureType[2] === actualParameter[2];
    }
    if (actualParameter[0] === "derived") return false; // to make tsc happy

    if (signatureType[0] === "word") {
        // if (signatureType[1] === "any" || actualParameter[1] === "any") {
        //     return signatureType[1] === actualParameter[1];
        // }
        // type "word any" matches any "word" type
        if (actualParameter[0] !== "word") return false;
        if (signatureType[1] === "any") return true;
        if (actualParameter[1] === "any") return false;
        return areTypesEqual(signatureType[1], actualParameter[1]);
    }
    if (actualParameter[0] === "word") return false; // to make tsc happy

    if (signatureType[0] === "syntax") {
        if (actualParameter[0] !== "syntax") return false;
        if (signatureType[1] === "any") return true;
        if (actualParameter[1] === "any") return false;
        return areTypesEqual(signatureType[1], actualParameter[1]);
    }
    if (actualParameter[0] === "syntax") return false; // to make tsc happy

    if (signatureType[0] === "array" || signatureType[0] === "romarray") {
        return areTypesEqual(signatureType[1], actualParameter[1]);
    }
    if (actualParameter[0] === "array" || actualParameter[0] === "romarray") return false; // to make tsc happy

    if (signatureType[0] === "addr") {
        return areTypesEqual(signatureType[1], actualParameter[1]);
    }
    if (actualParameter[0] === "addr") return false; // to make tsc happy

    return false;
    //return areTypesEqual(t1[1], t2[1]);
}

// The value of a numeric literal at the target width:
// negative literals are modulo notation, so -1 reads back as
// 65535 on the C64 (and as 2^64-1, rounded to a double, on
// x86). Range checking happened at tokenize time.
export function getNumberFromLiteral(txt: string): number {
    return Number(parseLiteralBigInt(txt) & numberMask());
}

// The value of a Long literal, modulo 2^32: -1 !l reads
// back as 4294967295 on every target.
export function getLongFromLiteral(txt: string): number {
    return Number(parseLiteralBigInt(txt) & LONG_MASK);
}

export function verboseLogging(): boolean {
    return S.compilerLogLevel === "verbose";
}

export function humanReadableToken(t: TokenType | undefined): string {
    return t === undefined ? "undefined" : t;
}

export function getWordOffsetAndLevel(token: Token, varName: string, target: Target): { offset: number, levelToSkip: number } {

    if (token.context === undefined) {
        console.log(`cannot find offset for word '${varName}' the context is undefined`);
        exit();
    }

    let offset = 0;
    let levelToSkip = 0;
    let currentContext: Context | undefined = token.context;
    while (currentContext !== undefined) {
        const aliases = S.contextAliasNames.get(currentContext);
        // Field names in a record context are not variables
        // and own no slot (see getWordDefinition): never
        // match a name there, but still count the level so
        // the static-link walk stays aligned.
        const varsDefinition = currentContext.element?.type === "record"
            ? {}
            : currentContext.varsDefinition;
        for (const key in varsDefinition) {
            const varDef = currentContext.varsDefinition[key];
            if (varDef.type === "struct") continue;
            if (aliases?.has(key) && key !== varName) continue;
            if (key === varName) {
                if (aliases?.has(key)) {
                    // Offset of the original name inside the
                    // owning context, level from the call site.
                    const original = S.definitionAliasRegistry.get(key)!.originalName;
                    let originalOffset = 0;
                    for (const k in currentContext.varsDefinition) {
                        const def = currentContext.varsDefinition[k];
                        if (aliases.has(k) || def.type === "struct") continue;
                        if (k === original) break;
                        if (def.type === "value") originalOffset += sizeOfValueType(currentContext, def.internalType, target, true, 1);
                        if (def.type === "function") originalOffset += sizeOfValueType(currentContext, "addr", target) * def.signatures.length;
                    }
                    if (varDef.type === "function") {
                        const index = token.functionSignature?.index;
                        if (index === undefined) {
                            logError(token.loc, `Cannot compute the offset of the function ${varName}, token signature is undefined`);
                            exit();
                        }
                        originalOffset += index * sizeOfValueType(currentContext, varDef.internalType, target);
                    }
                    return { offset: originalOffset, levelToSkip };
                }
                if (varDef.type === "value") return { offset, levelToSkip };
                // function
                const index = token.functionSignature?.index;
                if (index === undefined) {
                    logError(token.loc, `Cannot compute the offset of the function ${varName}, token signature is undefined`);
                    exit();
                }
                offset += index * sizeOfValueType(currentContext, varDef.internalType, target);
                return { offset, levelToSkip };
            }
            if (varDef.type === "value") offset += sizeOfValueType(currentContext, varDef.internalType, target, true, 1);
            if (varDef.type === "function") offset += sizeOfValueType(currentContext, "addr", target) * varDef.signatures.length;
        }
        offset = 0;
        currentContext = currentContext.parent;
        levelToSkip++;
    }

    logError(token.context.element!.loc, `cannot find offset for word '${varName}'`);
    exit();
}

export function getAsmVarName(token: Token): string {
    const alias = S.definitionAliasRegistry.get(token.txt);
    let name = "V_" + (alias?.originalName ?? token.txt);
    if (token.functionSignature) {
        name += "_" + token.functionSignature.index;
    }
    return name;
}

// An operator with one typed operand and one integer
// literal: the literal takes the operand's declared type,
// so byte + 1 wraps modulo 256, byte < 300 is a range error
// instead of a promoted comparison, and byte * 2 stays the
// Number multiplication of two bytes.
export function adaptByteLiteralOperands(token: Token) {
    if (token.childs.length !== 2) return;
    const [left, right] = token.childs;
    const lt = getReturnTypeOfAWord(left), rt = getReturnTypeOfAWord(right);
    const op = ({ __lt: "<", __lteq: "<=", __eq: "=", __gt: ">",
        __gteq: ">=" } as Record<string, string>)[token.txt]
        ?? token.sourceTxt ?? token.txt;
    if (isNumericValueType(lt) && lt !== "number") adaptLiteralToType(right, lt, `'${op}' with a ${typeNameOf(lt)} operand`);
    if (isNumericValueType(rt) && rt !== "number") adaptLiteralToType(left, rt, `'${op}' with a ${typeNameOf(rt)} operand`);
}

type Spec = Array<["type", ValueType] | ["token", TokenType] | "any">

export function assertChildNumber(token: Token, spec: number | Spec) {

    if (typeof spec === "number") {
        if (token.childs.length !== spec) {
            logError(token.loc, `'${token.txt}' is supposed to have ${spec} parameters, got ${token.childs.length}`);
            dumpAst(token);
            exit();
        }
    } else {
        if (token.childs.length !== spec.length) {
            logError(token.loc, `'${token.txt}' is supposed to have ${spec.length} parameters, got ${token.childs.length}`);
            dumpAst(token);
            exit();
        }

        for (let i = 0; i < spec.length; i++) {
            const paramSpec = spec[i];
            if (paramSpec === "any") continue;
            const strParams = spec.map(t => t === "any" ? "Any Type" : (t[0] === "token" ? humanReadableToken(t[1]) : humanReadableType(t[1]))).join(", ");
            if (paramSpec[0] === "token") {
                if (token.childs[i].type !== paramSpec[1]) {
                    const strParamType = humanReadableToken(token.childs[i].type);
                    const strExpectedParamType = humanReadableToken(paramSpec[1]);
                    logError(token.childs[i].loc, `'${token.txt}' expects ${strParams} as parameters, but ${token.childs[i].txt} is a ${strParamType} (should be ${strExpectedParamType})`);
                    dumpAst(token);
                    exit();
                }
            } else {
                if (!areTypesEqual(paramSpec[1], getReturnTypeOfAWord(token.childs[i]))) {
                    const strParamType = humanReadableType(givenTypeOfAWord(token.childs[i]));
                    const strExpectedParamType = humanReadableType(paramSpec[1]);
                    logError(token.childs[i].loc, `'${token.txt}' expects ${strParams} as parameters, but ${token.childs[i].txt} is a ${strParamType} (should be ${strExpectedParamType})`);
                    dumpAst(token);
                    exit();
                }
            }

        }

    }

}

// No comment inside an asm body has meaning for the
// compiler. The signature forms that used to live in
// comments are syntax now -- result type after the asm
// word (asm Byte [...]), input parameters as classic
// declarations in a naked definition or asm macro,
// position as infix/postfix/priority directives -- and
// the old comment forms are clear errors pointing at
// the syntax, never silently ignored.
export function checkAsmSignatureComments(token: Token) {
    const lines = token.type === "literal" ? [token] : token.childs;
    for (const line of lines) {
        const text = line.txt.trimStart().toLowerCase();
        if (text.startsWith("; ins:")) {
            logError(line.loc, `'; ins:' comment is not an asm input signature: inline asm has no typed inputs, define an asm macro with classic parameters ('name :[ 'x Byte '[ asm Byte [...] ] ]) for typed inputs`);
            exit();
        }
        if (text.startsWith("; out:")) {
            logError(line.loc, `'; out:' comment is not the asm result type: write asm Byte [...] with the type after asm, or asm [...] for void`);
            exit();
        }
        if (text.startsWith("; infix") || text.startsWith("; postfix")) {
            const directive = text.startsWith("; infix") ? "infix" : "postfix";
            logError(line.loc, `'; ${directive}' comment is not an asm position: declare ${directive} (and priority) with the definition directive, 'name :[ ${directive} priority 70 ... ]`);
            exit();
        }
    }
}

export function getAsmSignature(token: Token, asmToken?: Token): { ins: ValueType[], out: ValueType } {
    // The result type is syntax after the asm word
    // (asm Byte [...], no type is void), consumed by
    // parse() into asmToken.asmOut. The inputs come from
    // classic parameter declarations (asmIns, set for an
    // asm macro expansion or the direct-asm definition
    // form); ordinary inline asm has no typed inputs,
    // only its code array.
    const out: ValueType = asmToken?.asmOut ?? "void";
    if (token.type === "literal" && token.out === "string") {
        checkAsmSignatureComments(token);
        return { ins: asmToken?.asmIns === undefined ? [] : ["addr", ...asmToken.asmIns], out };
    }
    if (token.type !== "array_block" && token.type !== "block") {
        logError(token.loc, `This should be an array of strings with the asm code, instead is ${humanReadableToken(token.type)}`);
        exit();
    }
    checkAsmSignatureComments(token);
    return { ins: ["addr", ...(asmToken?.asmIns ?? [])], out };
}

// Operand types of a numeric binary operator, or the
// [number, number] fallback whose mismatch the typechecker
// reports for non-numeric operands, as before Long existed.
export function numericOperandTypes(token: Token, adaptByteLiteral = false): [ValueType, ValueType] {
    if (adaptByteLiteral) adaptByteLiteralOperands(token);
    const type1 = getReturnTypeOfAWord(token.childs[0]);
    const type2 = getReturnTypeOfAWord(token.childs[1]);
    if (isNumericValueType(type1) && isNumericValueType(type2)) return [type1, type2];
    // A "never" operand is the placeholder type of a
    // recursive self call while its body is grouped: it
    // takes the other operand's type, which the concrete
    // exits then confirm or refute.
    if (type1 === "never" && isNumericValueType(type2)) return [type2, type2];
    if (type2 === "never" && isNumericValueType(type1)) return [type1, type1];
    return ["number", "number"];
}

export function bitwiseOperandTypes(token: Token): [ValueType, ValueType] {
    console.assert(token.childs.length === 2, `The childs of a ${token.txt} operand should be 2, compiler error`);
    if (token.type === "band" || token.type === "bor" || token.type === "bxor") {
        adaptByteLiteralOperands(token);
    }
    const type1 = getReturnTypeOfAWord(token.childs[0]);
    const type2 = getReturnTypeOfAWord(token.childs[1]);
    if (type1 === "never" && isNumericValueType(type2)) return [type2, type2];
    if (type2 === "never" && isNumericValueType(type1)) return [type1, type1];
    if (!(isNumericValueType(type1) && isNumericValueType(type2))) {
        logError(token.loc, `'${token.txt}' expects integer operands, got ${humanReadableType(type1)} and ${humanReadableType(type2)}`);
        exit();
    }
    return [type1, type2];
}

export function bitwiseOutType(token: Token): ValueType {
    const [type1, type2] = bitwiseOperandTypes(token);
    if (token.type === "shl" || token.type === "shr") return type1;
    return promoteNumeric(type1, type2);
}

export function bnotOperandType(token: Token): ValueType {
    console.assert(token.childs.length === 1, "The childs of a bnot operand should be 1, compiler error");
    const type = getReturnTypeOfAWord(token.childs[0]);
    if (!isNumericValueType(type)) {
        logError(token.loc, `'bnot' expects an integer operand, got ${humanReadableType(type)}`);
        exit();
    }
    return type;
}

// The definition spec behind a lit_word definition token, when
// it is a naked asm function. Undefined for anything else,
// including a definition not registered yet.
export function nakedDefinitionOf(token: Token): VarDefinitionFunction | undefined {
    if (token.type !== "lit_word") return undefined;
    const def = getWordDefinition(token.context, token.txt);
    return def?.type === "function" && def.naked ? def : undefined;
}

// A pure (non-naked) top-level function defined in the
// system runtime file is a runtime routine like a naked
// one: its name is the asm label callers JSR, and its
// liveness is decided after code generation from the
// generated calls, not by word references (prelude and
// EMIT reach CLS by JSR/JMP, never by a Cazzillo call).
export function runtimePureDefinitionOf(token: Token | undefined): boolean {
    return token !== undefined && token.type === "lit_word"
        && token.loc.filename.endsWith("/lib/runtime.cazz")
        && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.txt)
        && token.childs[0]?.type === "ref_block"
        && nakedDefinitionOf(token) === undefined;
}

export function getFunctionIndex(): number {
    return S.functionIndex++;
}

export function dumpAst(ast: AST | Token, prefix = "") {
    if (!verboseLogging()) return;

    // const getVarsInContext = (context: Context | undefined) => {
    //     if (context === undefined) return "Context undefined";
    //     const ctxVars = Object.entries(context.varsDefinition);
    //     return ctxVars.length === 0 ? "none" : ctxVars.map(([key, def]) => {
    //         return `${key} (${def.ins.map(t => humanReadableType(t)).join(",")})=>${humanReadableType(def.out)}`;
    //     }).join(", ");
    // }

    const astToDump = ast instanceof Array ? ast : [ast];
    astToDump.forEach(element => {
        const tokenType = humanReadableToken(element.type);
        let ins: ValueType[] | undefined;
        let out: ValueType | undefined;
        let defType = "";
        let address = "";
        if (element.type === "word") {
            const varDef = getWordDefinition(element.context, element.txt);
            defType = varDef?.type === "function" ? (isMacroSignature(element.functionSignature) ? "macro" : "function") : (varDef?.type === "struct" ? "struct" : "value");
            ins = varDef?.type === "function" ? element.functionSignature?.ins : [];
            out = element.out;
            address = "Addr: " + String(varDef?.type === "function" ? element.functionSignature?.address : (varDef?.type === "value" ? varDef.address : ""));
        } else {
            ins = element.ins;
            out = element.out;
        }
        const strIns = ins === undefined ? "undefined" : ins.map(type => humanReadableType(type)).join(",")
        const strOut = humanReadableType(out);
        const strType = "(" + strIns + ")=>" + strOut;
        const strFun = defType;
        const contextToken = element.context?.element;
        const contextTokenName = contextToken?.txt ?? "";
        const ctxName = "lev. " + element.context?.level + " " + (contextTokenName.length > 10 ? "[" + contextTokenName.substring(1, 6) + "...]" : "[" + contextTokenName + "]");
        const ctx = element.context?.parent === undefined ? "global" : ctxName;
        const vars = ""; // getVarsInContext(element.context);
        const parentVars = ""; //getVarsInContext(element.context?.parent);

        console.log(prefix, element.txt + " " + tokenType + " " + strFun + " " + strType + " " + address);
        //console.log(prefix, element.txt + " " + tokenType + " " + strFun + " " + strType + " ctx:" + ctx + " (" + vars + ") (" + parentVars + ")");

        // console.log(prefix, sourceCode.split("\n")[element.loc.row - 1]);
        // console.log(prefix, " ".repeat(element.loc.col - 1) + `^ (row: ${element.loc.row} col: ${element.loc.col})`);

        dumpAst(element.childs, prefix + "    ");
    });
}

export function isABlock(token: Token): boolean {
    const type = token.type;
    return type === "block" ||
        type === "ref_block" ||
        type === "record" ||
        type === "array_block" ||
        type === "syntax_block" ||
        type === "word_block";
}

export function tokenToString(token: Token): string {
    // A flat field path (base, arrow, field tokens not
    // yet grouped) joins attached, s/nome, so the text
    // re-tokenises as a path and not as a division.
    const joinFlat = (tokens: Token[]) => tokens
        .map((child, i) => (i > 0
            && child.type !== "arrow" && tokens[i - 1].type !== "arrow"
            ? " " : "") + tokenToString(child)).join("");

    if (token.type === "group") {
        return joinFlat(token.childs);
    }
    if (isABlock(token)) {
        if (token.type === "prog") return joinFlat(token.childs);
        const prefix = token.type === "ref_block" ? ":[" : token.type === "word_block" ? "'[" : "[";
        return prefix + joinFlat(token.childs) + "]";
    } else if (token.type === "asm" && token.asmOut !== undefined && token.asmOut !== "void") {
        // The result type token was consumed into asmOut
        // at parse time: put it back in the text, so a
        // macro template materialising this token (a
        // generated naked or asm macro definition) keeps
        // its declared result type through re-tokenising.
        return "asm " + typeToStrType(token.asmOut)
            + (token.childs.length > 0 ? " " + token.childs.map(child => tokenToString(child)).join(" ") : "");
    } else if (token.type === "arrow" && token.childs.length === 2) {
        // Field path: written attached, base/field, so
        // re-tokenising the materialised text reads the
        // path again and not a division. A base that is
        // not a plain name or path keeps its brackets.
        const base = token.childs[0];
        const baseText = base.type === "word" || base.type === "arrow"
            ? tokenToString(base) : "[" + tokenToString(base) + "]";
        return baseText + "/" + token.childs[1].txt;
    } else if (token.type === "set_arrow" && token.childs.length === 3) {
        const base = token.childs[0];
        const baseText = base.type === "word" || base.type === "arrow"
            ? tokenToString(base) : "[" + tokenToString(base) + "]";
        return baseText + "/" + token.childs[1].txt + ": "
            + tokenToString(token.childs[2]);
    } else if (token.childs.length > 0) {
        if (token.position === "prefix") {
            return token.sourceTxt + " " + token.childs.map(child => tokenToString(child)).join(" ");
        } else if (token.position === "infix") {
            return tokenToString(token.childs[0]) + " " + token.sourceTxt + " " + token.childs.filter((_token, index) => index > 0).map(child => tokenToString(child)).join(" ");
        } else if (token.position === "postfix") {
            return token.childs.map(child => tokenToString(child)).join(" ") + " " + token.sourceTxt;
        }
        logError(token.loc, `'${token.txt}' Cannot determine the instruction position`);
        exit();
    } else {
        if (token.type === "literal" && token.out! === "string") {
            return '"' + token.sourceTxt.substring(1, token.sourceTxt.length - 1).replaceAll('"', '\\"') + '"';
        }
        return token.sourceTxt
    }

}

export function typeToStrType(type: ValueType): string {
    switch (type) {
        case "number": return "Number";
        case "byte": return "Byte";
        case "long": return "Long";
        case "sbyte": return "SByte";
        case "snumber": return "SNumber";
        case "slong": return "SLong";
        case "2long": return "2Long";
        case "s2long": return "S2Long";
        case "string": return "String";
        case "bool": return "Bool";
        case "addr": return "Addr";
        case "void":
        case "never":
        case "record":
            console.log(`Cannot get the Type of ${type}`);
            exit();
        default:
            if (type[0] === "addr") {
                console.log(`Cannot get the Type of ${type}`);
                exit();
            }
            if (type[0] === "usertype" || type[0] === "derived") return type[1];
            if (type[0] === "array") return "array " + typeToStrType(type[1]);
            if (type[0] === "romarray") return "rom-array " + typeToStrType(type[1]);
            if (type[0] === "word") {
                return type[1] === "any" ? "Word any" : "Word " + typeToStrType(type[1]);
            }
            if (type[0] === "syntax") {
                return type[1] === "any" ? "Syntax any" : "Syntax " + typeToStrType(type[1]);
            }
    }
    console.log(`Cannot get the Type of ${humanReadableType(type)}`);
    exit();

}

// The binder definition still present in the body context, or
// undefined when the binder is '_' or checkForUnusedCode removed
// it because nothing in the body references it. Own-context
// lookup on purpose: getWordDefinition would walk to the parent
// and find an outer variable of the same name, which is exactly
// what shadowing must prevent.
export function foreachBinderDef(token: Token, name: string | undefined): VarDefinitionValue | undefined {
    if (name === undefined) return undefined;
    const body = token.childs[3];
    const def = body?.context?.varsDefinition[name];
    return def?.type === "value" ? def : undefined;
}

export function isTypeToken(token: Token): boolean {
    if (token.grabFromStack) return true;
    const varDef = getWordDefinition(token.context, token.txt);
    return varDef?.type === "struct" || varDef?.type === "derived";
}

export function isParameter(token: Token): boolean {
    if (token.type !== "lit_word") return false;
    if (token.childs.length !== 1) return false;
    return isTypeToken(token.childs[0]);
}

export function getVarNamesInText(txt: string): Array<string> {
    const reFindVar = /{(.+?)}/gm;
    const ret = [];
    let findVarName;
    while ((findVarName = reFindVar.exec(txt)) !== null) {
        ret.push(findVarName[1]);
    }
    return ret;
}

export function getLastTokenBlock(ast: Token): Token {
    const lastChild = ast.childs.at(-1);
    if (lastChild === undefined) {
        logError(ast.loc, `Error trying to get the last child of '${ast.txt}'`);
        exit();
    }
    if (lastChild.type === "block") {
        return getLastTokenBlock(lastChild);
    }
    return ast;
}
