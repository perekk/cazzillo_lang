const RET_STACK_CAPACITY = 640 * 1024;
const CTX_STACK_CAPACITY = 640 * 1024;
const MEM_CAPACITY = 640 * 1024;
const NO_PEEPHOLE_OPT_DIRECTIVE = ";no-peephole-opt";
const CTX_PAGE = 3;

// Zero-page register code generation (experimental, opt-in).
// When enabled with the --zp-registers command line flag, a small
// subset of c64 expressions (literals, fixed-address scalar
// variables, plus, minus, division/modulo by a power-of-two
// literal, multiplication by a literal, comparisons, and/or/not,
// at/change/poke/peek on fixed-address arrays, function calls)
// is compiled into virtual registers in
// zero page (expression temporaries R0..R7 at $84..$93, hot
// variables allocated in R8..R13 at $94..$9F, TOS = STACKACCESS at
// $80-$81, NOS at $82-$83) instead of going through the 16-bit
// data stack.
// Everything not supported by the register path keeps using the
// existing stack based generation, and with the flag off the
// generated code is unchanged.
let zpRegistersEnabled = false;

// Numeric semantics (decided 2026-12-21): Byte is unsigned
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
let targetNumberWidth = 16;
function numberMask(): bigint {
    return (1n << BigInt(targetNumberWidth)) - 1n;
}
// Wrap a JS number to the Number width. Exact for width 16;
// for width 64 the input is already a JS number, so values
// past 2^53 carry the usual double rounding (the simulator
// stack holds JS numbers; see the declared limit).
function wrapNumber(value: number): number {
    return Number(BigInt(Math.trunc(value)) & numberMask());
}
function wrapByte(value: number): number {
    return Number(BigInt(Math.trunc(value)) & 255n);
}
function wrapForType(type: ValueType | undefined, value: number): number {
    if (type === "byte" || type === "bool") return wrapByte(value);
    if (type === "number") return wrapNumber(value);
    return value;
}
// Exact integer value of a numeric literal token text
// (decimal with optional minus, 0x hex, 0b binary), before
// wrapping. BigInt so range checking and FreeBSD literals
// stay exact past 2^53.
function parseLiteralBigInt(txt: string): bigint {
    if (txt.startsWith("0x")) return BigInt("0x" + txt.substring(2));
    if (txt.startsWith("0b")) return BigInt("0b" + txt.substring(2));
    return BigInt(txt);
}
const ZP_REGISTER_COUNT = 8; // expression temporaries R0..R7
const ZP_HOT_POOL_START = 0x94; // R8
const ZP_HOT_POOL_SIZE = 12; // R8..R13, $94..$9F
const ZP_HOT_SCORE_THRESHOLD = 10; // at least one access inside a loop
let zpAllocationComments: string[] = [];
// Zero-page EQU definitions for the C64 runtime. These are emitted in
// the prelude, before any instruction that references them: if dasm
// meets e.g. STA HEAPTOP before HEAPTOP is defined, it cannot tell the
// operand is zero-page, sizes the instruction as absolute in the first
// pass and as zero-page later, and every label after it shifts --
// "Label mismatch" / "Branch out of range" on assemblers whose pass
// iteration does not converge back (dasm 2.20.11, as in the browser
// build, fails this way; 2.20.14 recovers). Defining them up front
// makes the assembly single-pass-stable on any dasm version and does
// not change the generated binary.
const ZP_EQU_DEFINITIONS = [
    "HEAPADD = $70", // USED IN ARRAY / STRUCT construction
    "LEN = $72", // USED IN COPYMEM2
    "SAVE_X = $74", // used in EMIT
    "SAVE_Y = $75", // used in EMIT and IN DIV
    "CURX = $76",
    "CURY = $77",
    "CURSOR = $78",
    "HEAPTOP = $7A",
    "CTX_SP16 = $7C",
    "AUX = $7D",
    "SP16 = $7F",
    "STACKACCESS = $0080",
    "STACKBASE = $0000",
    // Zero page map for the register backend:
    // $70-$7F runtime scratch (above), $80-$81 TOS,
    // $82-$83 NOS, $84-$93 temporaries R0-R7, $94-$9F hot pool R8-R13.
    // $A0-$A2 stay untouched: KERNAL jiffy clock. $A3-$AA are the
    // array-base pointer cache ZPC0-ZPC3 (LICM, see
    // zpLoopBaseCachePlan); $AB-$B1 stay untouched.
    "TOS = $0080",
    "NOS = $0082",
    "R0 = $84",
    "R1 = $86",
    "R2 = $88",
    "R3 = $8A",
    "R4 = $8C",
    "R5 = $8E",
    "R6 = $90",
    "R7 = $92",
    "R8 = $94",
    "R9 = $96",
    "R10 = $98",
    "R11 = $9A",
    "R12 = $9C",
    "R13 = $9E",
    "ZPC0 = $A3",
    "ZPC1 = $A5",
    "ZPC2 = $A7",
    "ZPC3 = $A9",
    `CTX_STACKBASE = ${CTX_PAGE * 256}`,
];
// Function-call support in the register path: signatures that must
// stay on the classic path (referenced as a value, reassigned,
// recursive/cyclic, or with inline asm in the body), computed by
// prepareZpFunctionCalls() before code generation, and the static
// spill slot definitions emitted with the runtime.
let zpUnsafeSignatures = new Set<FunctionSignature>();
let zpSpillSlotDefinitions: string[] = [];
// Function bodies whose final expression the register path can
// compile with the result left in R0, mapped to that final
// expression token. Computed by prepareZpFunctionCalls().
let zpRegisterResultBodies = new Map<Token, Token>();
// Void function bodies duplicated for the register entry point
// (statements compiled normally, plain RTS, no result anywhere).
let zpRegisterVoidBodies = new Set<Token>();

// Allocation analysis (opt-in report, --alloc-report). Whole-program:
// it inventories variables and contexts, builds the call graph and
// works out which variables could share one address because their
// lifetimes never overlap. The report itself is read-only; with
// --zp-registers the same analysis drives the actual allocation of
// hot variables into the R8..R13 zero-page pool.
let allocReportEnabled = false;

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
let compilerLogLevel: CompilerLogLevel = "verbose";
function verboseLogging(): boolean {
    return compilerLogLevel === "verbose";
}
//const CTX_PAGE = 159; // 9F00 - 9FFF last page of basic

type TokenType = "literal" | "plus" | "minus" | "mult" | "div" | "mod" | "print" | "prin" | "emit" | "not" |
    "lt" | "lteq" | "eq" | "gt" | "gteq" | "and" | "or" | "open_brackets" | "open_ref_brackets" | "open_lit_brackets" | "close_brackets" |
    "if" | "either" | "block" | "ref_block" | "array_block" | "word_block" | "set_word" | "lit_word" | "word" | "while" | "foreach" |
    "poke" | "peek" | "cast_byte" | "cast_number" | "cast_string" | "cast_word" | "cast_bool" | "number" | "string" | "word_type" |
    "byte" | "bool" | "addr" | "str_join" | "lenght" | "stack" | "prog" | "inc" | "struct" | "arrow" | "set_arrow" | "new" | "record" |
    "array" | "array_type" | "at" | "change" | "include" | "return" | "syscall3" | "syscall4" | "asm" | "debug" |
    "typeof" | "error" | "gensym" | "any" | "postfix" | "infix" | "prefix" | "priority" | "group"

type InstructionPosition = "prefix" | "infix" | "postfix";

// Raised by the two-argument error word when a macro (running
// in the compile-time simulator) rejects its input. doMacro
// catches it and reports the message through logError at the
// provenance location of the word passed to error, like any
// other compiler error. Also raised by the one-argument error
// word when the simulator runs a program as target: main
// reports it at the error token location.
class MacroCompileError extends Error {
    loc: Location;
    constructor(message: string, loc: Location) {
        super(message);
        this.loc = loc;
    }
}

type Target = "c64" | "freebsd" | "sim";
type UserType = ["usertype", string];
type ArrayType = ["array", ValueType];
type AddressType = ["addr", ValueType];
type WordType = ["word", ValueType | "any"];
type ValueType = "number" | "byte" | "string" | "bool" | "void" | "never" | "addr" | "record" | UserType | ArrayType | AddressType | WordType;
type Location = { row: number, col: number, filename: string };
// Word metadata (macro metadata design, step 1): provenance of a
// Word value travelling through compile-time macro execution.
// The macro still sees plain Word/array Word values; metadata
// lives in a side table inside SimEnvironment keyed by the
// (address, length) pair of the word string on the simulated
// heap, and on tokens as `metadata` before materialisation.
type WordOrigin = "source" | "template" | "gensym" | "synthetic";
// A provenance segment inside one word value: the character
// range [start, end) of the word text came from `metadata`.
// Template materialisation (step 2) keeps one array element
// per template token exactly as before, so template length
// and `at` observability are unchanged, but an element like
// "[{body}]" or "[ x + 1 ]" remembers which part is template
// and which part was spliced in, so expansion output tokens
// get true locations instead of a pseudo-file.
type WordSegment = {
    start: number,
    end: number,
    metadata: WordMetadata,
};
type WordMetadata = {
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
};
// One word of a macro expansion as returned by the
// compile-time simulator: text plus provenance.
type MacroExpansionWord = {
    text: string,
    metadata: WordMetadata,
};
// What preprocessForeach() worked out about a foreach token: the
// iterable and element types, the binder names ('_' index means
// indexName is undefined) and the hidden state variable names
// (cursor/end/index/started, unique per foreach site). Stored on
// the token so typecheck, sim and codegen all read the same facts
// and preprocessing stays idempotent.
type ForeachInfo = {
    iterableType: ValueType,
    elementType: ValueType,
    indexName: string | undefined,
    valueName: string,
    cursorName: string,
    endName: string,
    hiddenIndexName: string,
    startedName: string,
};
type Token = {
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
    metadata?: WordMetadata,
    // Marks the synthetic nested block that holds one context
    // level of definitions in a macro expansion program (see
    // the incremental expansion scope below), so appending a
    // definition can tell it from a block statement.
    expansionLevelBlock?: boolean,
};

type VarDefinitionBase = {
    priority: number,
    reference: Token[],
    global: boolean
}

type VarDefinitionValue = VarDefinitionBase & {
    type: "value",
    token: Token,
    internalType: ValueType,
    out: ValueType,
    address: number,
}

type FunctionSignature = {
    index: number,
    ins: Array<ValueType>,
    out: ValueType,
    token: Token,
    address: number,
}

type VarDefinitionFunction = VarDefinitionBase & {
    type: "function",
    internalType: "addr",
    isMacro: boolean,
    arity: number,
    arityOut: number,
    position: InstructionPosition,
    signatures: Array<FunctionSignature>,
}

type VarDefinitionStruct = VarDefinitionBase & {
    type: "struct",
    token: Token,
    internalType: "addr",
    elements: Array<{ name: string, type: ValueType, def: VarDefinitionValue | VarDefinitionStruct }>,
    position: "prefix",
    out: UserType
}
type VarDefinitionSpec = VarDefinitionValue | VarDefinitionFunction | VarDefinitionStruct;

type Context = {
    element: Token | undefined,
    varsDefinition: Record<string, VarDefinitionSpec>,
    parent: Context | undefined,
    level: number
    //size: number,
}
type Instruction = {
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
type Vocabulary = Record<TokenType, Instruction>;
type AST = Token[];
type Assembly = Array<string>;

function sizeOfValueType(context: Context, t: ValueType, target: Target, sizeOfstructAsAddress = false, level = 0): number {

    const ADDR_SIZE: Record<Target, number> = { "c64": 2, "freebsd": 8, "sim": 1 };
    const BOOL_SIZE: Record<Target, number> = { "c64": 1, "freebsd": 8, "sim": 1 };
    const BYTE_SIZE: Record<Target, number> = { "c64": 1, "freebsd": 8, "sim": 1 };
    const NUMBER_SIZE: Record<Target, number> = { "c64": 2, "freebsd": 8, "sim": 1 };
    const STRING_SIZE = ADDR_SIZE[target] + NUMBER_SIZE[target];
    const ARRAY_SIZE = ADDR_SIZE[target] + NUMBER_SIZE[target];

    switch (t) {
        case "addr": return ADDR_SIZE[target];
        case "bool": return BOOL_SIZE[target];
        case "byte": return BYTE_SIZE[target];
        case "number": return NUMBER_SIZE[target];
        case "string": return STRING_SIZE;
        case "void": return 0;
        case "never": return 0;
        case "record": return 0;
        default: {
            if (t[0] === "addr") {
                return ADDR_SIZE[target]; // usertype is alwaya an address
            } else if (t[0] === "array") {
                return ARRAY_SIZE;
            } else if (t[0] === "word") {
                return STRING_SIZE;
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

// C64: scale the index on top of the 16-bit stack by the element size,
// in place, leaving the stack shape unchanged (the caller then ADD16s it
// to the array address below it). Element sizes 1, 2, 4, 8 and 16 need no
// multiplication: 1 is the identity, the others are left shifts of the
// 16-bit TOS (STACKBASE + 1,X = low byte, STACKBASE + 2,X = high byte).
// Shifting is modulo 65536, exactly like the low 16 bits MUL16 returns,
// so overflow and negative indexes behave as before. Any other size
// keeps the generic path: push the size and call MUL16.
function c64IndexTimesElementSizeAsm(sizeOfElement: number): Assembly {
    if (sizeOfElement === 1) {
        return [];
    }
    if (sizeOfElement === 2 || sizeOfElement === 4 || sizeOfElement === 8 || sizeOfElement === 16) {
        const shifts = Math.log2(sizeOfElement);
        const asm: Assembly = ["LDX SP16"];
        for (let i = 0; i < shifts; i++) {
            asm.push("ASL STACKBASE + 1,X");
            asm.push("ROL STACKBASE + 2,X");
        }
        return asm;
    }
    return [
        `LDA #<${sizeOfElement}`,
        `STA STACKACCESS`,
        `LDA #>${sizeOfElement}`,
        `STA STACKACCESS + 1`,
        "JSR PUSH16",               // len, address, index, sizeof(el)
        "JSR MUL16",                // len, address, index * sizeof(el)
    ];
}

function isABlock(token: Token): boolean {
    const type = token.type;
    return type === "block" ||
        type === "ref_block" ||
        type === "record" ||
        type === "array_block" ||
        type === "word_block";
}

function humanReadableToken(t: TokenType | undefined): string {
    return t === undefined ? "undefined" : t;
}

function humanReadableType(t: ValueType | undefined): string {
    if (t === undefined) return "undefined";
    switch (t) {
        case "number": return "number";
        case "byte": return "byte";
        case "string": return "string";
        case "bool": return "boolean";
        case "addr": return "addr";
        case "void": return "void";
        case "never": return "never";
        case "record": return "record";
        default:
            if (!(t instanceof Array)) {
                console.log(`Unnkown Type:`, t);
                exit();
            }
            if (t[0] === "array") return "Array of " + humanReadableType(t[1]);
            if (t[0] === "addr") return "Address of " + humanReadableType(t[1]);
            if (t[0] === "word") return t[1] === "any" ? "Word of any type" : "Word of type " + humanReadableType(t[1]);
            return t[1];
    }

}

function prettyPrintFunctionSignature(token: Token): string {
    let ins: ValueType[] | undefined;
    let out: ValueType | undefined;
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) return `<def not found>`;
        if (varDef.type === "function") {
            ins = varDef.signatures[0].ins;
            out = varDef.signatures[0].out;
        } else if (varDef.type === "value") {
            out = varDef.out;
        }
    } else {
        ins = token.ins;
        out = token.out;
    }
    const strIns = ins === undefined ? "undefined" : ins.map(t => humanReadableType(t)).join(",");
    const strOut = humanReadableType(out);
    return `(${strIns})=>${strOut}`;
}

function humanReadableFunction(token: Token): string {
    return token.txt + ":" + prettyPrintFunctionSignature(token);
}

function getArity(token: Token, vocabulary: Vocabulary): number {
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
            logError(token.loc, `Unnkown word '${token.txt}'`);
            exit();
        }
        //return varDef.type === "function" ? varDef.arity : varDef.type === "struct" ? 1 : 0;
        if (varDef.type === "function") return varDef.arity;
        if (varDef.type === "value") return 0;
        if (varDef.type === "struct") return 0;
    }
    if (token.ins !== undefined) return token.ins.length;
    if (token.expectedArity !== undefined) return token.expectedArity;
    const expectedArity = vocabulary[token.type]?.expectedArity;
    if (expectedArity !== undefined) return expectedArity;
    logError(token.loc, `cannot determine the expected arity for word '${token.txt}'`);
    exit();
}

// The error word has two forms with different arity, like asm
// has variable arity: error Word String (compile-time, inside
// a macro) and error String (runtime trap). The form is decided
// from the first argument before grouping: a string literal or
// a String value is the runtime form; a word literal, a Word
// value, or an array-of-word element (vals at i, at being
// infix) is the compile-time form. Anything else is a clear
// error: assign the value to a typed variable first.
function resolveErrorArity(token: Token, next: Token | undefined, following: Token | undefined): number {
    if (next === undefined) {
        logError(token.loc, `'error' expects a String message, or a Word and a String message inside a macro`);
        exit();
    }
    if (next.out === "string") return 1;
    if (next.out instanceof Array && next.out[0] === "word") return 2;
    if (next.type === "literal") {
        if (next.internalValueType === "string") return 1;
        if (next.internalValueType instanceof Array && next.internalValueType[0] === "word") return 2;
    }
    if (next.type === "cast_string" || next.type === "str_join") return 1;
    if (next.type === "cast_word") return 2;
    if (next.type === "word") {
        const varDef = getWordDefinition(next.context, next.txt);
        if (varDef?.type === "value") {
            if (varDef.out === "string") return 1;
            if (varDef.out instanceof Array && varDef.out[0] === "word") return 2;
            if (following?.type === "at" && varDef.out instanceof Array && varDef.out[0] === "array") {
                const element = varDef.out[1];
                if (element instanceof Array && element[0] === "word") return 2;
                if (element === "string") return 1;
            }
        }
        if (varDef?.type === "function") {
            const outs = varDef.signatures.map(signature => signature.out);
            if (outs.every(out => out === "string")) return 1;
            if (outs.every(out => out instanceof Array && out[0] === "word")) return 2;
        }
    }
    logError(token.loc, `cannot tell which form of 'error' this is from '${next.sourceTxt}': use error "message" at runtime, or error word "message" inside a macro (assign the first argument to a typed String or Word variable if it is a complex expression)`);
    exit();
}

function getAsmPushStringLiteral(str: string, target: Target): Assembly {
    const labelIndex = stringTable.length;
    stringTable.push(str);
    if (target === "c64") {
        return [
            `LDA #<${str.length}`,
            "STA STACKACCESS",
            `LDA #>${str.length}`,
            "STA STACKACCESS+1",
            "JSR PUSH16",
            `LDA #>str${labelIndex}`,
            "STA STACKACCESS+1",
            `LDA #<str${labelIndex}`,
            "STA STACKACCESS",
            "JSR PUSH16",
        ];
    }
    return [
        `push ${str.length}`,
        `push str${labelIndex}`,
    ];
}

function getTokenPosition(tokens: Token[]): InstructionPosition {
    const token = tokens[0];
    if (token.type === "asm") {
        if (tokens.length < 2) {
            logError(token.loc, `cannot find the ams code`);
            exit();
        }
        return getAsmPosition(tokens[1]);
    }
    let ret = token.position ?? "prefix";
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef?.type === "function") ret = varDef.position;
    }
    return ret;
}

// function findSignature(tokenChilds: Array<Token>, signatures: Array<FunctionSignature>): FunctionSignature | undefined {

//     for (let i = 0; i < signatures.length; i++) {
//         const currentSignature = signatures[i];
//         const currentParameters = currentSignature.ins;
//         let currentSignatureOk = true;
//         for (let j = 0; j < currentParameters.length; j++) {
//             //if (!areTypesEqual(currentParameters[j], getReturnTypeOfAWord(tokenChilds[j]))) {
//             if (!areTypesCompatible(currentParameters[j], getReturnTypeOfAWord(tokenChilds[j]))) {
//                 currentSignatureOk = false;
//                 break;
//             }
//         }
//         if (currentSignatureOk) return currentSignature;
//     }

// }

function findSuitableSignature(tokenChilds: Array<Token>, signatures: Array<FunctionSignature>): FunctionSignature | undefined {

    // find an exact signature
    for (let i = 0; i < signatures.length; i++) {
        const currentSignature = signatures[i];
        const currentParameters = currentSignature.ins;
        if (currentParameters.length !== tokenChilds.length) continue;
        let currentSignatureOk = true;        
        for (let j = 0; j < currentParameters.length; j++) {
            const currentSignatureType = currentParameters[j];
            const childOuputType = getReturnTypeOfAWord(tokenChilds[j]);
            if (!areTypesEqual(currentSignatureType, childOuputType)) {
                currentSignatureOk = false;
                break;
            }
        }
        if (currentSignatureOk) return currentSignature;
    }

    // find a compatible signature
    for (let i = 0; i < signatures.length; i++) {
        const currentSignature = signatures[i];
        const currentParameters = currentSignature.ins;
        if (currentParameters.length !== tokenChilds.length) continue;

        let currentSignatureOk = true;
        for (let j = 0; j < currentParameters.length; j++) {
            const currentSignatureType = currentParameters[j];
            const childOuputType = getReturnTypeOfAWord(tokenChilds[j]);
            if (areTypesEqual(currentSignatureType, childOuputType)) continue;
            if (childOuputType === "never") continue;

            // a parameter declared Byte accepts an integer
            // literal, elaborated as a byte (range checked when
            // the signature is chosen, below). An exact Number
            // signature, if one exists, already won above.
            if (currentSignatureType === "byte" && isIntegerLiteral(tokenChilds[j])) continue;

            //if (currentParameter instanceof Array && currentParameter[0] === "word" && childTokenType === "word") {
            if (currentSignatureType instanceof Array) {
                const [sign1, sign2] = currentSignatureType;
                // in case of word we match with every type of token that returns that value
                if (sign1 === "word" && (sign2 === "any" || areTypesEqual(sign2, childOuputType))) {
                    continue;
                }

                // Expression capture: a macro parameter declared
                // `array Word T` (T a value type, not any) captures
                // the call-site expression unevaluated, as an array
                // of words the macro splices with {param}. The
                // expression is grouped and typechecked in the
                // caller context and must return T; a mismatch is
                // a signature error. A quoted block is accepted
                // too: its contents are the captured expression,
                // typechecked when the expansion is regrouped.
                // (An actual array Word T value matches exactly in
                // the first pass above and is passed as a value.)
                if (sign1 === "array" && sign2 instanceof Array && sign2[0] === "word" && sign2[1] !== "any") {
                    if (areTypesEqual(sign2[1], childOuputType)) {
                        continue;
                    }
                    if (tokenChilds[j].type === "word_block") {
                        continue;
                    }
                }

                const childTokenType = tokenChilds[j].type;
                if (areTypesEqual(currentSignatureType, ["array", ["word", "any"]]) && childTokenType === "block") {
                    continue;
                }
            }

            currentSignatureOk = false;
            break;
        }
        if (currentSignatureOk) {
            for (let j = 0; j < currentParameters.length; j++) {
                if (currentParameters[j] === "byte") {
                    adaptLiteralToByte(tokenChilds[j], `parameter ${j + 1} declared Byte`);
                }
            }
            return currentSignature;
        }
    }
}

function storeSignatureThatMatches(token: Token): FunctionSignature | undefined {

    // this checks if the input parameters are of the correct type
    // in case of a function it also store the correct signature in the token

    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
            logError(token.loc, `Unnkown word '${token.txt}'`);
            exit();
        }
        // if it's not a function then returns only one parameter configuration
        // that is the configuration with no parameters
        if (varDef.type !== "function") {
            token.functionSignature = undefined;
            return;
        }

        //const signature = findSignature(token.childs, varDef.signatures);
        const signature = findSuitableSignature(token.childs, varDef.signatures);

        if (signature) {
            token.functionSignature = signature;
            token.ins = signature.ins;
        } else {
            // no signature found !
            const strSignatures = varDef.signatures.map(
                signature => "    " + token.txt + "(" + signature.ins.map(type => humanReadableType(type)).join(", ") + ")"
            ).join("\n");
            const actualSignature = token.txt + "(" + token.childs.map(child => humanReadableType(child.out)).join(", ") + ")";
            logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
            exit();

        }

    } else {
        if (token.ins === undefined) {
            logError(token.loc, `the input parameters for word '${token.txt}' are undefined`);
            exit();
        }
        for (let j = 0; j < token.ins.length; j++) {
            if (!areTypesCompatible(token.ins[j], getReturnTypeOfAWord(token.childs[j]))) {
                const strSignatures = token.ins.map(type => humanReadableType(type)).join(",");
                logError(token.loc, `the word '${token.txt}' expects the following signatures:\n${strSignatures}\n    the parameters at position ${j + 1} should be '${humanReadableType(token.ins[j])}' instead it's '${humanReadableType(getReturnTypeOfAWord(token.childs[j]))}'`);
                logError(token.childs[j].loc, `here is the parameter '${token.childs[j].txt}'`);
                exit();
            }
        }
    }

    // If there are some parameters of type Word then convert them as word literal so they are not executed
    // for (let i = 0; i < token.ins.length; i++) {
    //     const currentInType = token.ins[i];
    //     const child = token.childs[i]

    //     if (currentInType === "word") {
    //         if (child.type === "word_type") continue;
    //         if (child.type !== "word" && child.type !== "literal") {
    //             logError(child.loc, `the parameter '${child.txt}' could not be converted to a literal word because it is a '${humanReadableToken(child.type)}'`);
    //             exit();
    //         }
    //         createLiteralFromToken(child, "word");
    //         token.txt = token.sourceTxt
    //     }

    //     if (areTypesEqual(currentInType, ["array", "word"])) {
    //         if (child.type === "array_type") continue;
    //         if (child.type === "word_block") continue;
    //         if (child.type !== "block") {
    //             logError(child.loc, `the parameter '${child.txt}' could not be converted to an array of word because it is a '${humanReadableToken(child.type)}'`);
    //             exit();
    //         }
    //         child.type = "word_block";
    //     }
    // }

}

function getInstructionPosition(token: Token): InstructionPosition {
    if (token.position === undefined) {
        logError(token.loc, `the position for word '${token.txt}' is undefined`);
        exit();
    }
    return token.position;
}

function getWordOffset(context: Context | undefined, varName: string, target: Target): number {

    if (context === undefined) {
        console.log(`cannot find offset for word '${varName}' the context is undefined`);
        exit();
    }

    let offset = 0;
    let currentContext: Context | undefined = context;
    while (currentContext !== undefined) {
        for (const [key, varDef] of Object.entries(currentContext.varsDefinition)) {
            if (isDefinitionAlias(currentContext, key)) {
                if (key === varName) {
                    return getWordOffset(currentContext, definitionAliasRegistry.get(key)!.originalName, target);
                }
                continue;
            }
            if (key === varName) return offset;
            offset += sizeOfValueType(currentContext, varDef.internalType, target);
        }
        // no need to check for "prog", we don't have a context beyond that
        if (currentContext.element?.type === "block" ||
            currentContext.element?.type === "ref_block"
        ) {
            offset += sizeOfContextMetadata(currentContext, target);
        }
        currentContext = currentContext.parent;

    }

    logError(context.element!.loc, `cannot find offset for word '${varName}'`);
    exit();
}

function getWordOffsetAndLevel(token: Token, varName: string, target: Target): { offset: number, levelToSkip: number } {

    if (token.context === undefined) {
        console.log(`cannot find offset for word '${varName}' the context is undefined`);
        exit();
    }

    let offset = 0;
    let levelToSkip = 0;
    let currentContext: Context | undefined = token.context;
    while (currentContext !== undefined) {
        const aliases = contextAliasNames.get(currentContext);
        for (const key in currentContext.varsDefinition) {
            const varDef = currentContext.varsDefinition[key];
            if (varDef.type === "struct") continue;
            if (aliases?.has(key) && key !== varName) continue;
            if (key === varName) {
                if (aliases?.has(key)) {
                    // Offset of the original name inside the
                    // owning context, level from the call site.
                    const original = definitionAliasRegistry.get(key)!.originalName;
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

function sizeOfContextMetadata(context: Context, target: Target): number {

    if (context.parent === undefined) return 0;

    if (target === "c64") {
        return 1; // 1 byte for the static context in <CTX_PAGE> page
    }

    return sizeOfValueType(context, "addr", target);

}

function sizeOfContextWithMetadata(context: Context, target: Target): number {
    return sizeOfContextMetadata(context, target) + sizeOfContext(context, target);
}

function sizeOfContext(context: Context, target: Target): number {
    if (context.parent === undefined) return 0;
    if (context.element?.type === "record") return 0;
    return sizeOfRecord(context, target);
}

function sizeOfRecord(context: Context, target: Target): number {
    let size = 0;
    const aliases = contextAliasNames.get(context);
    for (const name in context.varsDefinition) {
        if (aliases?.has(name)) continue;
        const varDef = context.varsDefinition[name];
        if (varDef.type === "value") size += sizeOfValueType(context, varDef.internalType, target, true, 1);
        if (varDef.type === "function") size += sizeOfValueType(context, varDef.internalType, target) * varDef.signatures.length;
    }
    return size;
}

function getWordDefinition_noparentcontext(context: Context | undefined, variableName: string, passedThruRefBlock: boolean = false): ({ isGlobalContext: boolean } & VarDefinitionSpec) | undefined {
    if (context === undefined) return undefined;
    const debug = false;
    const tryDef = context.varsDefinition[variableName];
    if (tryDef !== undefined) {
        const isGlobalContext = context.parent === undefined;
        // function cannot refer to a local words in parent context
        if (!isGlobalContext && passedThruRefBlock && tryDef.type !== "struct") return undefined;
        return { isGlobalContext, ...tryDef };
    }
    if (context.parent !== undefined) {
        const isThisARefBlock = context.element?.type === "ref_block";
        return getWordDefinition_noparentcontext(context.parent, variableName, isThisARefBlock ? true : passedThruRefBlock);
    }
    return undefined;
}

// function getWordDefinition(context: Context | undefined, variableName: string): ({ isGlobalContext: boolean } & VarDefinitionSpec) | undefined {
//     if (context === undefined) return undefined;
//     const tryDef = context.varsDefinition[variableName];
//     if (tryDef !== undefined) {
//         const isGlobalContext = context.parent === undefined;
//         // function cannot refer to a local words in parent context
//         return { isGlobalContext, ...tryDef };
//     }
//     if (context.parent !== undefined) {
//         const isThisARefBlock = context.element?.type === "ref_block";
//         return getWordDefinition(context.parent, variableName);
//     }
//     return undefined;
// }

function getWordDefinition(context: Context | undefined, variableName: string): VarDefinitionSpec | undefined {
    if (context === undefined) return undefined;
    const tryDef = context.varsDefinition[variableName];
    if (tryDef !== undefined) {
        //const isGlobalContext = context.parent === undefined;
        // function cannot refer to a local words in parent context
        return tryDef;
    }
    if (context.parent !== undefined) {
        //const isThisARefBlock = context.element?.type === "ref_block";
        return getWordDefinition(context.parent, variableName);
    }
    return undefined;
}

function removeWordsDefinition(token: Token) {
    if (token.context === undefined) return;
    if (token.type === "lit_word") {
        const variableName = token.txt;
        if (variableName in token.context.varsDefinition) {
            delete token.context.varsDefinition[variableName];
        }
    }
    for (let i = 0; i < token.childs.length; i++) {
        removeWordsDefinition(token.childs[i]);
    }
}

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
let foreachSiteIndex = 0;

// Global gensym counter for the whole compilation. It is NOT
// reset per macro invocation: each macro runs in a separate
// expansion program, so a local counter would regenerate the
// same __gN names and nested expansions would collide.
let gensymIndex = 0;
// Fresh id for every macro expansion, stamped into word
// metadata so provenance can tell expansions apart.
let macroExpansionIndex = 0;
let macroGroupIndex = 0;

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
const definitionAliasRegistry = new Map<string, { originalName: string, ownerContext: Context }>();
const contextAliasNames = new WeakMap<Context, Set<string>>();
const contextIds = new WeakMap<Context, number>();
let contextIdIndex = 0;
function isDefinitionAlias(context: Context, name: string): boolean {
    return contextAliasNames.get(context)?.has(name) ?? false;
}
// A definition removed and re-registered during an expansion
// rescan gets a fresh VarDefinitionSpec; aliases pointing at
// the old one must follow.
function refreshDefinitionAliases(context: Context, name: string) {
    const aliases = contextAliasNames.get(context);
    if (aliases === undefined) return;
    for (const alias of aliases) {
        if (definitionAliasRegistry.get(alias)?.originalName === name
            && context.varsDefinition[name] !== undefined) {
            context.varsDefinition[alias] = context.varsDefinition[name];
        }
    }
}
function definitionAliasName(ownerContext: Context, name: string): string {
    let id = contextIds.get(ownerContext);
    if (id === undefined) {
        id = ++contextIdIndex;
        contextIds.set(ownerContext, id);
    }
    return `__d${id}_${name}`;
}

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
type ExpansionScopeNode = {
    parent: ExpansionScopeNode | undefined,
    definition: Token | undefined,
    template: Token | undefined,
    clonePlan: ExpansionClonePlan | undefined,
    children: WeakMap<Token, ExpansionScopeNode>,
};
function newExpansionScopeNode(parent: ExpansionScopeNode | undefined, definition: Token | undefined): ExpansionScopeNode {
    return { parent, definition, template: undefined, clonePlan: undefined, children: new WeakMap() };
}
let expansionScopeRoot = newExpansionScopeNode(undefined, undefined);
// Default declaration for a function parameter in the
// expansion program, cached per parameter token so the
// completeCode list doMacro derives has stable token
// identity for the trie (it used to be re-tokenized and
// re-grouped on every expansion).
let parameterDefaultCache = new WeakMap<Token, Token>();
function expansionScopeNodeFor(completeCode: AST): ExpansionScopeNode {
    let node = expansionScopeRoot;
    for (const definition of completeCode) {
        let child = node.children.get(definition);
        if (child === undefined) {
            child = newExpansionScopeNode(node, definition);
            node.children.set(definition, child);
        }
        node = child;
    }
    return node;
}

function foreachBinderName(token: Token, role: string, vocabulary: Vocabulary): string {
    if (token.type !== "literal" || token.internalValueType === undefined
        || typeof token.internalValueType === "string"
        || token.internalValueType[0] !== "word") {
        logError(token.loc, `foreach expects the ${role} binder as a literal word like 'i', but '${token.sourceTxt}' is not one`);
        exit();
    }
    const name = token.txt;
    if (name !== "_" && Object.values(vocabulary).some(instr => instr.txt === name)) {
        logError(token.loc, `foreach ${role} binder '${name}' is a vocabulary word and cannot be defined`);
        exit();
    }
    return name;
}

function preprocessForeach(ast: AST, vocabulary: Vocabulary) {
    const token = ast[0];
    if (token.foreachInfo !== undefined) return; // idempotent
    if (ast.length < 5) {
        logError(token.loc, `foreach expects an iterable, an index binder, an element binder and a body block: foreach arr 'i' 'v' [ ... ]`);
        exit();
    }
    const iterable = ast[1];
    const indexBinder = ast[2];
    const valueBinder = ast[3];
    const body = ast[4];

    if (body.type !== "block" || body.context === undefined) {
        logError(body.loc, `foreach expects a body block [ ... ] after the binders, but '${body.sourceTxt}' is not a block`);
        exit();
    }
    const indexNameRaw = foreachBinderName(indexBinder, "index", vocabulary);
    const valueName = foreachBinderName(valueBinder, "element", vocabulary);
    if (valueName === "_") {
        logError(valueBinder.loc, `foreach element binder cannot be '_': only the index may be left undefined`);
        exit();
    }
    const indexName = indexNameRaw === "_" ? undefined : indexNameRaw;
    if (indexName !== undefined && indexName === valueName) {
        logError(valueBinder.loc, `foreach index and element binders have the same name '${valueName}'`);
        exit();
    }

    let iterableType: ValueType;
    if (iterable.type === "word") {
        const varDef = getWordDefinition(iterable.context, iterable.txt);
        if (varDef === undefined) {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' is not defined: assign the array or string to a variable first`);
            exit();
        }
        if (varDef.type !== "value") {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' is not a variable: assign the array or string to a variable first`);
            exit();
        }
        iterableType = varDef.internalType;
    } else if (iterable.type === "literal" && iterable.internalValueType === "string") {
        iterableType = "string";
    } else {
        logError(iterable.loc, `foreach iterable must be an array or string variable or a string literal, but '${iterable.sourceTxt}' is not one: assign it to a variable first`);
        exit();
    }
    let elementType: ValueType;
    if (iterableType === "string") {
        elementType = "string";
    } else if (typeof iterableType !== "string" && iterableType[0] === "array") {
        elementType = iterableType[1];
    } else {
        logError(iterable.loc, `foreach iterable '${iterable.txt}' should be an array or a string, it's a ${humanReadableType(iterableType)}`);
        exit();
    }

    const outerContext = token.context;
    if (outerContext === undefined) {
        logError(token.loc, `foreach has no context, compiler error`);
        exit();
    }
    const bodyContext = body.context;
    for (const name of [indexName, valueName]) {
        if (name !== undefined && bodyContext.varsDefinition[name] !== undefined) {
            logError(token.loc, `foreach binder '${name}' is already defined in the body context, compiler error`);
            exit();
        }
    }

    let site = foreachSiteIndex++;
    while (getWordDefinition(outerContext, `__foreach_cursor_${site}`) !== undefined
        || getWordDefinition(outerContext, `__foreach_end_${site}`) !== undefined
        || getWordDefinition(outerContext, `__foreach_index_${site}`) !== undefined
        || getWordDefinition(outerContext, `__foreach_started_${site}`) !== undefined) {
        site = foreachSiteIndex++;
    }
    const info: ForeachInfo = {
        iterableType,
        elementType,
        indexName,
        valueName,
        cursorName: `__foreach_cursor_${site}`,
        endName: `__foreach_end_${site}`,
        hiddenIndexName: `__foreach_index_${site}`,
        startedName: `__foreach_started_${site}`,
    };

    const syntheticDef = (type: ValueType, defToken: Token, global: boolean): VarDefinitionValue => ({
        type: "value",
        priority: 15,
        reference: [],
        global,
        token: defToken,
        internalType: type,
        out: type,
        address: -1,
    });

    // Hidden scan state in the enclosing context. The def token
    // is a foreach token carrying the hidden name, which
    // checkForUnusedCode uses to exempt these from
    // unused-definition removal (no source word ever references
    // them) and the prog codegen uses for the DS label of global
    // slots.
    const outerGlobal = outerContext.parent === undefined;
    const hiddenDef = (name: string, type: ValueType) => {
        const defToken: Token = { ...token, txt: name, sourceTxt: name, childs: [] };
        outerContext.varsDefinition[name] = syntheticDef(type, defToken, outerGlobal);
    };
    hiddenDef(info.cursorName, "addr");
    hiddenDef(info.endName, "addr");
    hiddenDef(info.hiddenIndexName, "number");
    hiddenDef(info.startedName, "bool");

    // Binder definitions in the body context. The def token is a
    // synthetic lit_word living in the body context, so declaring
    // the same name again inside the body is a redefinition error,
    // while a nested block may still shadow it.
    const binderDef = (binder: Token, name: string, type: ValueType) => {
        const defToken: Token = {
            ...binder,
            type: "lit_word",
            txt: name,
            sourceTxt: "'" + name,
            context: bodyContext,
            childs: [],
            ins: undefined,
            out: type,
            expectedArity: 1,
            expectedArityOut: 0,
        };
        bodyContext.varsDefinition[name] = syntheticDef(type, defToken, false);
    };
    if (indexName !== undefined) binderDef(indexBinder, indexName, "number");
    binderDef(valueBinder, valueName, elementType);

    token.foreachInfo = info;
}

// The binder definition still present in the body context, or
// undefined when the binder is '_' or checkForUnusedCode removed
// it because nothing in the body references it. Own-context
// lookup on purpose: getWordDefinition would walk to the parent
// and find an outer variable of the same name, which is exactly
// what shadowing must prevent.
function foreachBinderDef(token: Token, name: string | undefined): VarDefinitionValue | undefined {
    if (name === undefined) return undefined;
    const body = token.childs[3];
    const def = body?.context?.varsDefinition[name];
    return def?.type === "value" ? def : undefined;
}

function foreachHiddenDef(token: Token, name: string): VarDefinitionValue {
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
function foreachElementSize(token: Token, info: ForeachInfo): number {
    if (info.iterableType === "string") return 1;
    return sizeOfValueType(token.context!, info.elementType, "c64", true, 1);
}

// Simulator access to the hidden foreach state. The state lives
// in the enclosing context, which stays reserved for the whole
// loop activation; the body context is reserved and released
// every iteration, so it cannot hold the cursor. When the
// enclosing context is the global one the slots are heap numbers
// in simEnv.vars, like other globals; otherwise they are
// ctxStack slots of the enclosing context, which is the top
// context whenever the foreach token itself executes.
function foreachSimHiddenGet(simEnv: SimEnvironment, token: Token, name: string,
    fromContext: Context = token.context!, levelToSkip = 0): number {
    const context = token.context!;
    if (context.parent === undefined) {
        const addr = simEnv.vars["V_" + name];
        return addr === undefined ? 0 : readNumberFromHeap(simEnv, addr);
    }
    const { offset } = getWordOffsetAndLevel(token, name, "sim");
    const index = simGetIndexFromOffsetAndLevel(simEnv, fromContext, offset, levelToSkip);
    return simEnv.ctxStack[index] ?? 0;
}

function foreachSimHiddenSet(simEnv: SimEnvironment, token: Token, name: string, value: number) {
    const context = token.context!;
    if (context.parent === undefined) {
        simEnv.vars["V_" + name] = storeNumberOnHeap(simEnv, value, simEnv.vars["V_" + name]);
        return;
    }
    const { offset } = getWordOffsetAndLevel(token, name, "sim");
    const index = simGetIndexFromOffsetAndLevel(simEnv, context, offset, 0);
    simEnv.ctxStack[index] = value;
}

function foreachSimElementSize(token: Token, info: ForeachInfo): number {
    if (info.iterableType === "string") return 1;
    return sizeOfValueType(token.context!, info.elementType, "sim") * 8;
}

// Called from the body block simPrelude, after the body context
// has been reserved: write the current index and a copy of the
// current element into the binder slots, for the binders that
// survived unused-code removal.
function foreachSimWriteBinders(simEnv: SimEnvironment, token: Token) {
    const info = token.foreachInfo!;
    const body = token.childs[3];
    const slotIndex = (name: string) => {
        const { offset } = getWordOffsetAndLevel(body, name, "sim");
        return simGetIndexFromOffsetAndLevel(simEnv, body.context!, offset, 0);
    };
    // The body context is on top of ctxStack here; the hidden
    // state is one static level up, in the enclosing context.
    const hiddenGet = (name: string) =>
        foreachSimHiddenGet(simEnv, token, name, body.context!, 1);
    if (foreachBinderDef(token, info.indexName) !== undefined) {
        simEnv.dataStack.push(hiddenGet(info.hiddenIndexName));
        simSetWordLocal(simEnv, "number", slotIndex(info.indexName!));
    }
    if (foreachBinderDef(token, info.valueName) !== undefined) {
        const cursor = hiddenGet(info.cursorName);
        if (info.iterableType === "string") {
            const newAddr = storeStringOnHeap(simEnv, String.fromCharCode(simEnv.memory[cursor]));
            simEnv.dataStack.push(1);
            simEnv.dataStack.push(newAddr);
            simSetWordLocal(simEnv, "string", slotIndex(info.valueName));
        } else {
            simEnv.dataStack.push(cursor);
            simGetWordPointedByTOS(simEnv, info.elementType, 0);
            simSetWordLocal(simEnv, info.elementType, slotIndex(info.valueName));
        }
    }
}

function getFunctionDefinition(token: Token): VarDefinitionFunction | undefined {

    const valueDef = getWordDefinition(token.context, token.txt);
    if (valueDef === undefined) return undefined;

    if (valueDef.type !== "function") {
        logError(token.loc, `the word '${token.txt}' should refer to a function not to a value or a struct`);
        exit();
    }
    return valueDef;
}

function getValueDefinition(token: Token): VarDefinitionValue {

    const valueDef = getWordDefinition(token.context, token.txt);
    if (valueDef === undefined) {
        logError(token.loc, `can't find variable definition for '${token.txt}', compiler error`);
        exit();
    }
    if (valueDef?.type === "function" || valueDef?.type === "struct") {
        logError(token.loc, `the word '${token.txt}' should refer to a value not a function or a struct`);
        exit();
    }
    return valueDef;
}

function getAsmVarName(token: Token): string {
    const alias = definitionAliasRegistry.get(token.txt);
    let name = "V_" + (alias?.originalName ?? token.txt);
    if (token.functionSignature) {
        name += "_" + token.functionSignature.index;
    }
    return name;
}

function simSetWordPointedByTOS(simEnv: SimEnvironment, varType: ValueType, offset: number) {

    switch (varType) {
        case "number":
        case "byte":
        case "addr":
        case "bool": {
            const value = wrapForType(varType, stackPop(simEnv));
            const address = stackPop(simEnv) + offset;
            storeNumberOnHeap(simEnv, value, address);
        } break;

        case "string":
            const value = stackPop(simEnv);
            const lenght = stackPop(simEnv);
            const address = stackPop(simEnv) + offset;
            storeNumberOnHeap(simEnv, value, address);
            storeNumberOnHeap(simEnv, lenght, address + 8);
            break;
        case "record":
        case "void":
            logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' cannot set word which address is on TOS since its type is '${humanReadableType(varType)}'`);
            exit();
        default:
            if (varType[0] === "array") {
                const value = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                const address = stackPop(simEnv) + offset;
                storeNumberOnHeap(simEnv, value, address);
                storeNumberOnHeap(simEnv, lenght, address + 8);
            } else if (varType[0] === "word") {
                const value = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                const address = stackPop(simEnv) + offset;
                storeNumberOnHeap(simEnv, value, address);
                storeNumberOnHeap(simEnv, lenght, address + 8);
            } else {
                const value = stackPop(simEnv);
                const address = stackPop(simEnv) + offset;
                storeNumberOnHeap(simEnv, value, address);
            }
    }
}

function getAsmForSetWordPointedByTOS(varType: ValueType, offset: number, dereference: "YES" | "NO" | "AUXISONSTACK", target: Target): Assembly {
    if (target === "c64") {

        let getAddress: Assembly;
        switch (dereference) {
            case "NO":
                getAddress = [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    "STA AUX",
                    `LDA STACKACCESS+1`,
                    "STA AUX + 1",
                ];
                break;
            case "YES":
                getAddress = [
                    "JSR POP16",
                    "LDY #0",
                    "LDA (STACKACCESS),Y",
                    "STA AUX",
                    "INY",
                    "LDA (STACKACCESS),Y",
                    "STA AUX + 1",
                ];
                break;
            case "AUXISONSTACK":
                getAddress = [
                    "PLA",
                    "STA AUX + 1",
                    "PLA",
                    "STA AUX",
                ];
                break;
        }

        switch (varType) {
            case "bool":
            case "byte":
                return getAddress.concat([
                    // NO_PEEPHOLE_OPT_DIRECTIVE,
                    "JSR POP16",
                    `LDY #${offset}`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                ]);
            case "number":
            case "addr":
                return getAddress.concat([
                    // NO_PEEPHOLE_OPT_DIRECTIVE,
                    "JSR POP16",
                    `LDY #${offset}`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                    "INY",
                    "LDA STACKACCESS + 1",
                    `STA (AUX),Y`,
                ]);
            case "string":
                return getAddress.concat([
                    `LDY #${offset}`,
                    `JSR POP16`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                    "INY",
                    `LDA STACKACCESS + 1`,
                    `STA (AUX),Y`,
                    "INY",

                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA (AUX),Y`,
                    "INY",
                    `LDA STACKACCESS + 1`,
                    `STA (AUX),Y`,
                ]);

            case "record":
            case "void":
                console.log(`cannot compile set word for type ${varType}`);
                exit();
            default:
                if (varType[0] === "array") {
                    return getAddress.concat([
                        `LDY #${offset}`,
                        `JSR POP16`,
                        "LDA STACKACCESS",
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                        "INY",

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                    ]);
                }
                if (varType[0] === "word") {
                    return getAddress.concat([
                        `LDY #${offset}`,
                        `JSR POP16`,
                        "LDA STACKACCESS",
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                        "INY",

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                    ]);
                }
                return getAddress.concat([
                    "JSR POP16",
                    `LDY #${offset}`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                    "INY",
                    "LDA STACKACCESS + 1",
                    `STA (AUX),Y`,
                ]);
        }
    }
    if (target === "freebsd") {
        switch (varType) {
            case "number":
            case "byte":
            case "addr":
            case "bool":
                return [
                    "pop rbx",
                    "pop rax",
                    `mov [rax + ${offset}], rbx`,
                ];
            case "string":
                return [
                    "pop rbx",
                    "pop rcx",
                    "pop rax",
                    `mov [rax + ${offset}], rbx`,
                    `mov [rax + ${offset + 8}], rcx`,
                ];
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        "pop rbx", // array add
                        "pop rcx", // array len
                        "pop rax", // dest address
                        `mov [rax + ${offset}], rbx`,
                        `mov [rax + ${offset + 8}], rcx`,
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "pop rbx",
                        "pop rcx",
                        "pop rax",
                        `mov [rax + ${offset}], rbx`,
                        `mov [rax + ${offset + 8}], rcx`,
                    ];
                }
                return [
                    "pop rbx",
                    "pop rax",
                    `mov [rax + ${offset}], rbx`,
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();

}

function simGetWordPointedByTOS(simEnv: SimEnvironment, varType: ValueType, offset: number) {
    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "addr": {
            const address = stackPop(simEnv) + offset;
            simEnv.dataStack.push(wrapForType(varType, readNumberFromHeap(simEnv, address)));
        } break;
        case "string": {
            const address = stackPop(simEnv) + offset;
            simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
            simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
        } break;
        case "record":
        case "void":
            logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' cannot get word which address is on TOS since its type is '${humanReadableType(varType)}'`);
            exit();
        default:
            if (varType[0] === "array") {
                const address = stackPop(simEnv) + offset;
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
            } else if (varType[0] === "word") {
                const address = stackPop(simEnv) + offset;
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
            } else {
                const address = stackPop(simEnv) + offset;
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
            }
    }
}

function getAsmForGetWordPointedByTOS(varType: ValueType, offset: number, target: Target): Assembly {
    if (target === "c64") {
        switch (varType) {
            case "bool":
            case "byte":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",
                    `LDY #${offset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
            case "number":
            case "addr":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    `LDY #${offset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    "INY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
            case "string":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    `LDY #${offset + 3}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    "DEY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 0`,
                    `JSR PUSH16`,
                    "DEY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    "DEY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 0`,
                    `JSR PUSH16`,
                ];
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "STA AUX",
                        "LDA STACKACCESS + 1",
                        "STA AUX + 1",

                        `LDY #${offset} + 3`,
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS`,
                        `JSR PUSH16`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS`,
                        `JSR PUSH16`,
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "STA AUX",
                        "LDA STACKACCESS + 1",
                        "STA AUX + 1",

                        `LDY #${offset + 3}`,
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 0`,
                        `JSR PUSH16`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 0`,
                        `JSR PUSH16`,
                    ];
                }
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    `LDY #${offset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    "INY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
        }
    }
    if (target === "freebsd") {
        switch (varType) {
            case "number":
            case "bool":
            case "byte":
            case "addr":
                return [
                    "pop rax",
                    `mov rbx, [rax + ${offset}]`,
                    "push rbx",
                ];
            case "string":
                return [
                    "pop rax",
                    `mov rbx, [rax + ${offset + 8}]`,
                    "push rbx",
                    `mov rbx, [rax + ${offset}]`,
                    "push rbx",
                ];
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        "pop rax",
                        `mov rbx, [rax + ${offset + 8}]`,
                        "push rbx",
                        `mov rbx, [rax + ${offset}]`,
                        "push rbx",
                    ]
                }
                if (varType[0] === "word") {
                    return [
                        "pop rax",
                        `mov rbx, [rax + ${offset + 8}]`,
                        "push rbx",
                        `mov rbx, [rax + ${offset}]`,
                        "push rbx",
                    ];
                }
                return [
                    "pop rax",
                    `mov rbx, [rax + ${offset}]`,
                    "push rbx",
                ];
        }

    }
    console.log(`target system '${target}' unknown`);
    exit();


}

function getAsmForSetWordGlobal(varType: ValueType, asmVarName: string, offset: number, target: Target): Assembly {
    if (target === "c64") {
        switch (varType) {
            case "bool":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                ];
            case "number":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,
                ];
            case "byte":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                ];
            case "string":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset + 0}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,

                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset + 2}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 3}`,
                ];
            case "addr":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,
                ];
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 0}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 1}`,

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 2}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 3}`,
                    ]
                }
                if (varType[0] === "word") {
                    return [
                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 0}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 1}`,

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 2}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 3}`,
                    ];
                }
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,
                ];
            //logError(token.loc, `cannot compile asm to retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
            //exit();
        }
    }
    if (target === "freebsd") {
        if (offset > 0) {
            console.log("cannot store with offset yet");
            exit();
        }
        switch (varType) {
            case "number":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]
            case "byte":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]

            case "string":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                    "pop rax",
                    `mov [${asmVarName}+8], rax`,
                ]
            case "bool":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]
            case "addr":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        "pop rax",
                        `mov [${asmVarName}], rax`,
                        "pop rax",
                        `mov [${asmVarName}+8], rax`,
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "pop rax",
                        `mov [${asmVarName}], rax`,
                        "pop rax",
                        `mov [${asmVarName}+8], rax`,
                    ]
                }
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]

        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmForSetWordFixed(token: Token, address: number, varType: ValueType, asmVarName: string, offset: number, target: Target): Assembly {
    if (target === "c64") {
        const size = sizeOfValueType(token.context!, varType, target, true, 1);
        switch (size) {
            case 1:
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset}`,
                ];
            case 2:
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${address + offset + 1}`,
                ];
            case 4:
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${address + offset + 1}`,

                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset + 2}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${address + offset + 3}`,
                ];
            default:
                logError(token.loc, `size ${size} is not correct for '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
        }
    }
    if (target === "freebsd") {
        console.log(`target system '${target}' not yet implemented`);
        exit();
    }

    console.log(`target system '${target}' unknown`);
    exit();

}

function simSetWordGlobal(simEnv: SimEnvironment, varType: ValueType, varName: string) {
    switch (varType) {
        case "number":
        case "byte":
        case "bool":
        case "addr": {
            simEnv.vars[varName] = storeNumberOnHeap(simEnv, wrapForType(varType, stackPop(simEnv)), simEnv.vars[varName]);
            return;
        }
        case "string": {
            if (simEnv.vars[varName] === undefined) {
                simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
            } else {
                storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
                storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName] + 8);
            }
            return;
        }
        case "record":
        case "void":
            return;
        default:
            if (varType[0] === "array") {
                if (simEnv.vars[varName] === undefined) {
                    simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                } else {
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName] + 8);
                }
            } else if (varType[0] === "word") {
                if (simEnv.vars[varName] === undefined) {
                    simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                } else {
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName] + 8);
                }

            } else {
                simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
            }
            return;
    }
}

function getAsmForSetWordLocal(varType: ValueType, offset: number, target: Target): Assembly {

    if (target === "c64") {
        const popAndOffsetStack = [
            `JSR POP16`,
            "LDX CTX_SP16",
        ];
        const contextPage = CTX_PAGE * 256;
        const finalAddress = contextPage + offset + 1;
        switch (varType) {
            case "number":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`
                ]);
            case "string":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`,
                    "JSR POP16",
                    "LDX CTX_SP16",
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 2},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 3},X`,
                ]);
            case "byte":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                ]);
            case "bool":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                ]);
            case "addr":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`,
                ]);
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return popAndOffsetStack.concat([
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 0},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 1},X`,
                        "JSR POP16",
                        "LDX CTX_SP16",
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 2},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 3},X`,
                    ]);
                }
                if (varType[0] === "word") {
                    return popAndOffsetStack.concat([
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 0},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 1},X`,
                        "JSR POP16",
                        "LDX CTX_SP16",
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 2},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 3},X`,
                    ]);
                }
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`,
                ]);
        }
    }
    if (target === "freebsd") {
        switch (varType) {
            case "number":
            case "bool":
            case "byte":
            case "addr":
                return [
                    "pop rbx",
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov [rax], rbx",
                ];
            case "string":
                return [
                    "pop rbx",
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov [rax], rbx",
                    "pop rbx",
                    "add rax, 8",
                    "mov [rax], rbx",
                ];
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        "pop rbx",
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov [rax], rbx",
                        "pop rbx",
                        "add rax, 8",
                        "mov [rax], rbx",
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "pop rbx",
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov [rax], rbx",
                        "pop rbx",
                        "add rax, 8",
                        "mov [rax], rbx",
                    ];
                }
                return [
                    "pop rbx",
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov [rax], rbx",
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmPutWordAddressOnTOS(valueType: ValueType, caller: Token, callee: Token, offset: number, saveStaticContextOnStack: boolean, target: Target): Assembly {
    if (target !== "c64") {
        console.log(`target system '${target}' unknown`);
        exit();
    }

    const callerLevel = caller.context?.level;
    const calleeLevel = callee.context?.level;

    if (calleeLevel === undefined || callerLevel === undefined) {
        logError(caller.loc, `Cannot find levels in context: caller level ${callerLevel}, callee level ${calleeLevel}`);
        exit();
    }

    if (callerLevel < calleeLevel) {
        logError(caller.loc, `caller context level could not be lesser than callee context level: caller level ${callerLevel}, callee level ${calleeLevel}`);
        exit();
    }

    let levelsToClimb = callerLevel - calleeLevel;
    let currentContext: Context | undefined = caller.context!;
    const ret: Assembly = [];
    const sizeOfCurrentContext = sizeOfContextWithMetadata(currentContext, target);

    // todo: make this optimization works !
    if (levelsToClimb === 0) {
        if (saveStaticContextOnStack) {
            const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
            return [
                `LDA #${CTX_PAGE}`,
                "STA STACKACCESS + 1",
                "LDA CTX_SP16",
                "CLC",
                `ADC #${sizeOfCurrentContext}`,
                "STA STACKACCESS",
                "; save the start of the static context on the 6502 stack",
                "PHA",
                "SEC",
                `SBC #${offsetFromBottom}`,
                "STA STACKACCESS",
                "JSR PUSH16"
            ];
        } else {
            const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
            const offsetFromTop = sizeOfCurrentContext - offsetFromBottom;
            return [
                `LDA #${CTX_PAGE}`,
                "STA STACKACCESS + 1",
                "LDA CTX_SP16",
                "CLC",
                `ADC #${offsetFromTop}`,
                "STA STACKACCESS",
                "JSR PUSH16"
            ];
        }


        //     const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
        //     if (saveStaticContextOnStack) {
        //         ret.push(...[
        //             `LDA #${CTX_PAGE}`,
        //             "STA STACKACCESS + 1",
        //             "LDA CTX_SP16",
        //             "CLC",
        //             `ADC #${sizeOfCurrentContext}`,
        //             "; save the start of the static context on the 6502 stack",
        //             "PHA",
        //             "SEC",
        //             `SBC #${offsetFromBottom}`,
        //             "STA STACKACCESS"
        //         ]);
        //     } else {
        //         ret.push(...[
        //             `LDA #${CTX_PAGE}`,
        //             "STA STACKACCESS + 1",
        //             "LDA CTX_SP16",
        //             "CLC",
        //             `ADC #${sizeOfCurrentContext - offsetFromBottom}`,
        //             "STA STACKACCESS"
        //         ]);
        //     }
        //     return ret;
    }

    //let currentAddress = simEnv.ctxStack.length - sizeOfContextWithMetadata(currentContext, "sim");

    ret.push(...[
        "LDY #0",
        `LDA #${CTX_PAGE}`,
        "STA STACKACCESS + 1",
        "LDA CTX_SP16",
        "CLC",
        `ADC #${sizeOfCurrentContext}`,
        "STA STACKACCESS",
    ]);

    while (levelsToClimb > 0) {
        if (currentContext === undefined) {
            logError(caller.loc, `cannot climb thru the contexts: caller level ${callerLevel}, callee level ${calleeLevel}, levels to climb: ${levelsToClimb}`);
            exit();
        }
        currentContext = currentContext.parent;
        levelsToClimb--;

        //currentAddress = simEnv.ctxStack[currentAddress];
        ret.push("LDA (STACKACCESS),Y");
        if (levelsToClimb > 0) ret.push("STA STACKACCESS");
    }

    // In case of a function call, push the start of static context in the stack
    ret.push(saveStaticContextOnStack ? `; word '${caller.txt}' is a function` : `; no need to save the static context address on stack for word '${caller.txt}'`);
    if (saveStaticContextOnStack) ret.push(...[
        "; save the start of the static context on the 6502 stack",
        "PHA",
    ]);

    // in stackaccess now we have the start of the static context containing the word
    // now is time to add the offset
    // currentAddress += sizeOfContextWithMetadata(currentContext!, "sim") - offset - 1;
    const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
    if (offsetFromBottom !== 0) {
        ret.push(...[
            "SEC",
            `SBC #${offsetFromBottom}`,
            "STA STACKACCESS",
        ]);
    }
    ret.push(...[
        "JSR PUSH16"
    ]);

    return ret;
}

function simSetWordLocal(simEnv: SimEnvironment, varType: ValueType, indexInStack: number) {
    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "addr":
            const valueToStore = wrapForType(varType, stackPop(simEnv));
            simEnv.ctxStack[indexInStack] = valueToStore;
            return;
        case "string":
            const address = stackPop(simEnv);
            const lenght = stackPop(simEnv);
            simEnv.ctxStack[indexInStack] = address;
            simEnv.ctxStack[indexInStack - 1] = lenght;
            return;
        case "record":
        case "void":
            return;
        default:
            if (varType[0] === "array") {
                const address = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                simEnv.ctxStack[indexInStack] = address;
                simEnv.ctxStack[indexInStack - 1] = lenght;
            } else if (varType[0] === "word") {
                const address = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                simEnv.ctxStack[indexInStack] = address;
                simEnv.ctxStack[indexInStack - 1] = lenght;

            } else {
                // struct or address
                const valueToStore = stackPop(simEnv);
                simEnv.ctxStack[indexInStack] = valueToStore;
            }
            return;
    }
}

function getAsmForGetWordGlobal(token: Token, varType: ValueType, asmVarName: string, isFunction: boolean, target: Target): Assembly {
    if (target === "c64") {
        if (isFunction) {
            return [
                `LDA ${asmVarName}`,
                `STA CALL_FUN_@ + 1`,
                `LDA ${asmVarName} + 1`,
                `STA CALL_FUN_@ + 2`,

                // Push the static context address onto stack
                // since we are getting a global function we store 0
                "; Push the static context address onto stack (1 byte)",
                "LDY CTX_SP16",
                "LDA #0",
                `STA ${CTX_PAGE * 256},Y`,
                "DEY",
                "STY CTX_SP16",

                "CALL_FUN_@:",
                `JSR $1111 ; will be overwritten`
            ];
        }
        switch (varType) {
            case "bool":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "number":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "byte":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "string":
                return [
                    `LDA ${asmVarName} + 2`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 3`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                    `LDA ${asmVarName} + 0`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "addr":
                return [
                    `LDA ${asmVarName}`,
                    `STA CALL_FUN_@ + 1`,
                    `LDA ${asmVarName} + 1`,
                    `STA CALL_FUN_@ + 2`,
                    "CALL_FUN_@:",
                    `JSR $1111 ; will be overwritten`
                ]
            case "record":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "void":
                logError(token.loc, `cannot compile asm to retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
            default:
                if (varType[0] === "array") {
                    return [
                        `LDA ${asmVarName} + 2`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 3`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`,
                        `LDA ${asmVarName} + 0`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 1`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`
                    ]
                }

                if (varType[0] === "word") {
                    return [
                        `LDA ${asmVarName} + 2`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 3`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`,
                        `LDA ${asmVarName} + 0`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 1`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`
                    ];
                }

                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];

        }
    }
    if (target === "freebsd") {
        if (isFunction) {
            return [
                `mov rbx, [${asmVarName}]`,
                "mov rax, rsp",
                "mov rsp, [ret_stack_rsp]",
                `call rbx`,
                "mov [ret_stack_rsp], rsp",
                "mov rsp, rax",
            ];
        }
        switch (varType) {
            case "number":
            case "bool":
            case "byte":
            case "addr":
                return [
                    `mov rax, [${asmVarName}]`,
                    `push rax`,
                ]
            case "string":
                return [
                    `mov rax, [${asmVarName} + 8]`,
                    `push rax`,
                    `mov rax, [${asmVarName}]`,
                    `push rax`,
                ]
            case "void":
            case "record":
                logError(token.loc, `cannot compile asm to retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
            default:
                if (varType[0] === "array") {
                    return [
                        `mov rax, [${asmVarName} + 8]`,
                        `push rax`,
                        `mov rax, [${asmVarName}]`,
                        `push rax`,
                    ]
                }
                if (varType[0] === "word") {
                    return [
                        `mov rax, [${asmVarName} + 8]`,
                        `push rax`,
                        `mov rax, [${asmVarName}]`,
                        `push rax`,
                    ]
                }
                return [
                    //`mov rax, ${asmVarName}`,
                    `mov rax, [${asmVarName}]`,
                    `push rax`,
                ];

        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmForGetWordFixed(token: Token, address: number, varType: ValueType, asmVarName: string, isFunction: boolean, target: Target): Assembly {
    if (target === "c64") {
        if (isFunction) {
            return [
                `LDA ${address}`,
                `STA CALL_FUN_@ + 1`,
                `LDA ${address + 1}`,
                `STA CALL_FUN_@ + 2`,
                "CALL_FUN_@:",
                `JSR $DEAD ; will be overwritten`
            ];
        }
        const size = sizeOfValueType(token.context!, varType, target, true, 1);
        switch (size) {
            case 1:
                return [
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case 2:
                return [
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA ${address + 1}`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case 4:
                return [
                    `LDA ${address + 2}`,
                    `STA STACKACCESS`,
                    `LDA ${address + 3}`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA ${address + 1}`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            default:
                logError(token.loc, `size ${size} not correct for token '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
        }
    }

    if (target === "freebsd") {
        logError(token.loc, `getwordfixed for ${target} is not implemented yet`);
        exit();
    }

    console.log(`target system '${target}' unknown`);
    exit();

}

function simGetWordGlobal(simEnv: SimEnvironment, token: Token, varType: ValueType, varName: string) {

    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "addr": {
            const addr = simEnv.vars[varName];
            if (addr === undefined) {
                logError(token.loc, `'${token.txt}' vars is undefined`);
                exit();
            }
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
        } break;

        case "string": {
            const addr = simEnv.vars[varName];
            if (addr === undefined) {
                logError(token.loc, `'${token.txt}' vars is undefined`);
                exit();
            }
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
        } break;

        case "void":
        case "record":
            logError(token.loc, `cannot sim retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
            exit();
        default:
            if (varType[0] === "array") {
                const addr = simEnv.vars[varName];
                if (addr === undefined) {
                    logError(token.loc, `'${token.txt}' vars is undefined`);
                    exit();
                }
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
            } else if (varType[0] === "word") {
                const addr = simEnv.vars[varName];
                if (addr === undefined) {
                    logError(token.loc, `'${token.txt}' vars is undefined`);
                    exit();
                }
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
            } else {
                const addr = simEnv.vars[varName];
                if (addr === undefined) {
                    logError(token.loc, `'${token.txt}' vars is undefined`);
                    exit();
                }
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
            }
    }
}

function getAsmForGetWordLocal(varType: ValueType, offset: number, isFunction: boolean, target: Target): Assembly {

    if (target === "c64") {
        const asmOffset = [
            "LDX CTX_SP16",
        ];
        const contextPage = CTX_PAGE * 256;
        const finalAddress = contextPage + offset;

        if (isFunction) {
            return asmOffset.concat([
                `LDA ${finalAddress + 0},X`,
                `STA CALL_FUN_@ + 1`,
                `LDA ${finalAddress + 1},X`,
                `STA CALL_FUN_@ + 2`,
                "CALL_FUN_@:",
                `JSR $1111 ; will be overwritten`
            ]);
        }
        switch (varType) {
            case "number":
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 1},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16"
                ]);
            case "string":
                return asmOffset.concat([
                    `LDA ${finalAddress + 2},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 3},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    "LDX CTX_SP16",
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 1},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16"
                ]);
            case "byte":
            case "bool":
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    "LDA #0",
                    "STA STACKACCESS + 1",
                    "JSR PUSH16"
                ]);
            case "addr":
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    `STA CALL_FUN_@ + 1`,
                    `LDA ${finalAddress + 1},X`,
                    `STA CALL_FUN_@ + 2`,
                    "CALL_FUN_@:",
                    `JSR $1111 ; will be overwritten`
                ]);
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return asmOffset.concat([
                        `LDA ${finalAddress + 2},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 3},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        "LDX CTX_SP16",
                        `LDA ${finalAddress + 0},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 1},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16"
                    ]);
                }
                if (varType[0] === "word") {
                    return asmOffset.concat([
                        `LDA ${finalAddress + 2},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 3},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        "LDX CTX_SP16",
                        `LDA ${finalAddress + 0},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 1},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16"
                    ]);
                }
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 1},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                ]);
        }
    }
    if (target === "freebsd") {

        if (isFunction) {
            return [
                "mov rax, [ctx_stack_rsp]",
                `add rax, ${offset}`,
                "mov rbx, [rax]",
                "mov rax, rsp",
                "mov rsp, [ret_stack_rsp]",
                `call rbx`,
                "mov [ret_stack_rsp], rsp",
                "mov rsp, rax",
            ];
        }
        switch (varType) {
            case "number":
            case "bool":
            case "byte":
            case "addr":
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov rbx, [rax]",
                    "push rbx",
                ];
            case "string":
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov rcx, [rax]",
                    "mov rbx, [rax + 8]",
                    "push rbx",
                    "push rcx",
                ];
            case "record":
            case "void":
                return [];
            default:
                if (varType[0] === "array") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov rcx, [rax]",
                        "mov rbx, [rax + 8]",
                        "push rbx",
                        "push rcx"
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov rcx, [rax]",
                        "mov rbx, [rax + 8]",
                        "push rbx",
                        "push rcx",
                    ];
                }
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov rbx, [rax]",
                    "push rbx",
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmForGetWordLocalUsingOffsetAndLevel(valueType: ValueType, caller: Token, callee: Token, isFunction: boolean, offset: number, target: Target): Assembly {

    if (target !== "c64") {
        console.log(`target system '${target}' unknown`);
        exit();
    }

    const ret: Assembly = [];

    ret.push(...getAsmPutWordAddressOnTOS(valueType, caller, callee, offset, isFunction, target));
    ret.push(...getAsmForGetWordPointedByTOS(isFunction ? "addr" : valueType, 0, target));

    if (isFunction) {
        ret.push(...[
            // set the address for the call
            "JSR POP16",
            `LDA STACKACCESS`,
            `STA CALL_FUN_@ + 1`,
            `LDA STACKACCESS + 1`,
            `STA CALL_FUN_@ + 2`,

            // Push the static context address onto stack
            // CTXPAGE * 256,X
            "; Push the static context address onto stack (1 byte)",
            "LDY CTX_SP16",

            "PLA",
            `STA ${CTX_PAGE * 256},Y`,
            "DEY",
            "STY CTX_SP16",

            "CALL_FUN_@:",
            `JSR $1111 ; will be overwritten`
        ]);
    }

    return ret;

}

function simGetWordLocal(simEnv: SimEnvironment, token: Token, varType: ValueType, indexInStack: number) {

    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "addr":
            const valueToPush = simEnv.ctxStack.at(indexInStack);
            if (valueToPush === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${indexInStack} is undefined`);
                exit();
            }
            simEnv.dataStack.push(valueToPush);
            return;
        case "string":
            const address = simEnv.ctxStack.at(indexInStack);
            if (address === undefined) {
                logError(token.loc, `'${token.txt}' ${varType} address in the context stack at position ${indexInStack} is undefined`);
                exit();
            }
            const lenght = simEnv.ctxStack.at(indexInStack - 1);
            if (lenght === undefined) {
                logError(token.loc, `'${token.txt}' ${varType} lenght in the context stack at position ${indexInStack - 1} is undefined`);
                exit();
            }
            simEnv.dataStack.push(lenght);
            simEnv.dataStack.push(address);
            return;

        case "record":
        case "void":
            logError(token.loc, `cannot get '${token.txt}' value of type ${humanReadableType(varType)}`);
            exit();

        default:
            if (varType[0] === "array") {
                const address = simEnv.ctxStack.at(indexInStack);
                if (address === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} address in the context stack at position ${indexInStack} is undefined`);
                    exit();
                }
                const lenght = simEnv.ctxStack.at(indexInStack - 1);
                if (lenght === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} lenght in the context stack at position ${indexInStack - 1} is undefined`);
                    exit();
                }
                simEnv.dataStack.push(lenght);
                simEnv.dataStack.push(address);
            } else if (varType[0] === "word") {
                const address = simEnv.ctxStack.at(indexInStack);
                if (address === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} address in the context stack at position ${indexInStack} is undefined`);
                    exit();
                }
                const lenght = simEnv.ctxStack.at(indexInStack - 1);
                if (lenght === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} lenght in the context stack at position ${indexInStack - 1} is undefined`);
                    exit();
                }
                simEnv.dataStack.push(lenght);
                simEnv.dataStack.push(address);
                return;
            } else {
                const valueToPush = simEnv.ctxStack.at(indexInStack);
                if (valueToPush === undefined) {
                    logError(token.loc, `'${token.txt}' value in the context stack at position ${indexInStack} is undefined`);
                    exit();
                }
                simEnv.dataStack.push(valueToPush);
            }
            return;
    }

}

function getVarNamesInText(txt: string): Array<string> {
    const reFindVar = /{(.+?)}/gm;
    const ret = [];
    let findVarName;
    while ((findVarName = reFindVar.exec(txt)) !== null) {
        ret.push(findVarName[1]);
    }
    return ret;
}

// Value of one {name} interpolation inside a template token,
// with provenance. Array Word and Word values keep the
// metadata of their elements (segments flattened with
// offsets); scalar and string values are synthetic at the
// macro call site. Returns undefined when the name is not
// defined in the macro context: the interpolation then stays
// literal, which is how a macro generating another macro
// writes the inner macro's {e}.
function simGetInterpolationValue(simEnv: SimEnvironment, token: Token, context: Context, varName: string): { text: string, metadata: WordMetadata, segments: WordSegment[] } | undefined {
    const varDef = getWordDefinition(context, varName);
    if (varDef === undefined) return undefined;
    const varType = varDef.internalType;
    const synthetic = syntheticWordMetadata(simEnv, token);
    const plain = (text: string) => {
        const segments = [{ start: 0, end: text.length, metadata: synthetic }];
        return { text, metadata: { ...synthetic, segments }, segments };
    };

    // Read the variable slot: pair types (string, word, array)
    // travel as address+length, scalars as one number.
    let pair: [number, number] | undefined;
    let scalar: number | undefined;
    if (varDef.global) {
        const addr = simEnv.vars[varName];
        if (addr === undefined) {
            logError(token.loc, `'${token.txt}' vars is undefined`);
            exit();
        }
        if (varType === "string" || (varType instanceof Array && (varType[0] === "word" || varType[0] === "array"))) {
            pair = [readNumberFromHeap(simEnv, addr), readNumberFromHeap(simEnv, addr + 8)];
        } else {
            scalar = readNumberFromHeap(simEnv, addr);
        }
    } else {
        const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
        const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
        if (varType === "string" || (varType instanceof Array && (varType[0] === "word" || varType[0] === "array"))) {
            const address = simEnv.ctxStack.at(addressInStack);
            const length = simEnv.ctxStack.at(addressInStack - 1);
            if (address === undefined || length === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${addressInStack} is undefined`);
                exit();
            }
            pair = [address, length];
        } else {
            scalar = simEnv.ctxStack.at(addressInStack);
            if (scalar === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${addressInStack} is undefined`);
                exit();
            }
        }
    }

    if (varType === "number" || varType === "bool" || varType === "byte" || varType === "addr") {
        return plain(varType === "bool" ? (scalar === 0 ? "false" : "true") : String(scalar));
    }
    if (varType === "void" || varType === "record" || varType === "never") {
        logError(token.loc, `cannot sim retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
        exit();
    }
    if (varType === "string") {
        return plain(readStringFromHeap(simEnv, pair![0], pair![1]));
    }
    if (varType instanceof Array && varType[0] === "word") {
        const [addr, len] = pair!;
        const text = readStringFromHeap(simEnv, addr, len);
        const metadata = lookupWordMetadata(simEnv, addr, len) ?? synthetic;
        const segments = metadata.segments
            ? metadata.segments.map(seg => ({ ...seg }))
            : [{ start: 0, end: text.length, metadata }];
        return { text, metadata: { ...metadata, segments }, segments };
    }
    if (varType instanceof Array && varType[0] === "array") {
        const elemType = varType[1];
        if (elemType !== "string" && !(elemType instanceof Array && elemType[0] === "word")) {
            return plain("[ARRAY...]");
        }
        const [arrAddress, arrLen] = pair!;
        let text = "";
        const segments: WordSegment[] = [];
        for (let i = 0; i < arrLen; i++) {
            const elemAddr = readNumberFromHeap(simEnv, arrAddress + i * 16);
            const elemLen = readNumberFromHeap(simEnv, arrAddress + i * 16 + 8);
            const elemText = readStringFromHeap(simEnv, elemAddr, elemLen);
            if (i > 0) text += " ";
            const offset = text.length;
            const elemMetadata = lookupWordMetadata(simEnv, elemAddr, elemLen) ?? synthetic;
            if (elemMetadata.segments) {
                for (const seg of elemMetadata.segments) {
                    segments.push({ start: offset + seg.start, end: offset + seg.end, metadata: seg.metadata });
                }
            } else {
                segments.push({ start: offset, end: offset + elemText.length, metadata: elemMetadata });
            }
            text += elemText;
        }
        return { text, metadata: { ...synthetic, segments }, segments };
    }
    return plain(String(scalar));
}

function simGetWordValue(simEnv: SimEnvironment, token: Token, context: Context): string {
    let tokenText = token.txt;
    for (const varName of getVarNamesInText(tokenText)) {
        const value = simGetInterpolationValue(simEnv, token, context, varName);
        if (value === undefined) return token.sourceTxt;
        tokenText = tokenText.replace("{" + varName + "}", value.text);
    }
    if (token.type === "lit_word") {
        tokenText = "'" + tokenText;
    } else if (token.type === "set_word") {
        tokenText = tokenText + ":";
    } else if (token.type === "literal") {
        if (token.internalValueType instanceof Array && token.internalValueType[0] === "word") {
            tokenText = "'" + tokenText + "'";
        } else if (token.internalValueType === "string") {
            tokenText = '"' + tokenText + '"';
        }
    }
    return tokenText;
}

// Materialise one template token as a word value with
// provenance segments (metadata design step 2). The text is
// exactly what the old textual interpolation produced, and
// one template token still becomes one array element; the
// segments only remember where each character range came
// from: template chunks keep the macro definition location,
// spliced captured elements keep their source locations, a
// single interpolation surrounded by punctuation ('{var},
// '{v}', "{n}") inherits the interpolated provenance.
function materializeTemplateToken(simEnv: SimEnvironment, token: Token, context: Context): { text: string, metadata: WordMetadata } {
    const joinParts = (parts: { text: string, metadata: WordMetadata }[], separator: string) => {
        let text = "";
        const segments: WordSegment[] = [];
        parts.forEach((part, i) => {
            if (i > 0) text += separator;
            const offset = text.length;
            if (part.metadata.segments) {
                for (const seg of part.metadata.segments) {
                    segments.push({ start: offset + seg.start, end: offset + seg.end, metadata: seg.metadata });
                }
            } else if (part.text.length > 0) {
                segments.push({ start: offset, end: offset + part.text.length, metadata: part.metadata });
            }
            text += part.text;
        });
        return { text, segments };
    };
    const born = bornWordMetadata(simEnv, token);
    const literalPart = (text: string) => ({ text, metadata: born });

    // A group node inside a template (a splice inside quoted
    // code for a generated macro) materialises as its childs
    // joined by spaces, keeping their provenance segments and
    // the group boundary.
    if (token.type === "group") {
        const joined = joinParts(token.childs.map(child => materializeTemplateToken(simEnv, child, context)), " ");
        const groupId = token.metadata?.groupId ?? ++macroGroupIndex;
        const segments = joined.segments.map(seg => ({
            ...seg,
            metadata: { ...seg.metadata, groupId: seg.metadata.groupId ?? groupId },
        }));
        return { text: joined.text, metadata: { ...born, segments, groupId } };
    }

    if (isABlock(token)) {
        if (token.type === "prog") {
            const joined = joinParts(token.childs.map(child => materializeTemplateToken(simEnv, child, context)), " ");
            return { text: joined.text, metadata: { ...born, segments: joined.segments } };
        }
        const prefix = token.type === "ref_block" ? ":[" : token.type === "word_block" ? "'[" : "[";
        // tokenToString puts no space after the prefix or
        // before the closing bracket; rebuild exactly.
        const inner = joinParts(token.childs.map(child => materializeTemplateToken(simEnv, child, context)), " ");
        const segments: WordSegment[] = [
            { start: 0, end: prefix.length, metadata: born },
            ...inner.segments.map(seg => ({ start: seg.start + prefix.length, end: seg.end + prefix.length, metadata: seg.metadata })),
            { start: prefix.length + inner.text.length, end: prefix.length + inner.text.length + 1, metadata: born },
        ];
        return { text: prefix + inner.text + "]", metadata: { ...born, segments } };
    }
    if (token.childs.length > 0) {
        const childParts = token.childs.map(child => materializeTemplateToken(simEnv, child, context));
        let parts: { text: string, metadata: WordMetadata }[];
        if (token.position === "prefix") {
            parts = [literalPart(token.sourceTxt), ...childParts];
        } else if (token.position === "infix") {
            parts = [childParts[0], literalPart(token.sourceTxt), ...childParts.slice(1)];
        } else if (token.position === "postfix") {
            parts = [...childParts, literalPart(token.sourceTxt)];
        } else {
            logError(token.loc, `'${token.txt}' Cannot determine the instruction position`);
            exit();
        }
        const joined = joinParts(parts, " ");
        return { text: joined.text, metadata: { ...born, segments: joined.segments } };
    }

    const varNames = getVarNamesInText(token.txt);
    if (varNames.length === 0) {
        const text = tokenToString(token);
        return { text, metadata: { ...born, segments: [{ start: 0, end: text.length, metadata: born }] } };
    }
    const values = varNames.map(varName => simGetInterpolationValue(simEnv, token, context, varName));
    if (values.some(value => value === undefined)) {
        // Undefined interpolation stays literal (inner macro
        // template): template provenance, definition loc.
        const text = token.sourceTxt;
        return { text, metadata: { ...born, segments: [{ start: 0, end: text.length, metadata: born }] } };
    }
    let prefix = "";
    let suffix = "";
    if (token.type === "lit_word") prefix = "'";
    else if (token.type === "set_word") suffix = ":";
    else if (token.type === "literal" && token.internalValueType instanceof Array && token.internalValueType[0] === "word") { prefix = "'"; suffix = "'"; }
    else if (token.type === "literal" && token.internalValueType === "string") { prefix = '"'; suffix = '"'; }

    // Split token.txt around the {name} placeholders.
    const chunks: { text: string, metadata: WordMetadata, segments?: WordSegment[] }[] = [];
    let rest = token.txt;
    varNames.forEach((varName, i) => {
        const placeholder = "{" + varName + "}";
        const at = rest.indexOf(placeholder);
        if (at > 0) chunks.push({ text: rest.substring(0, at), metadata: born });
        chunks.push(values[i]!);
        rest = rest.substring(at + placeholder.length);
    });
    if (rest.length > 0) chunks.push({ text: rest, metadata: born });

    const joined = joinParts([
        ...(prefix ? [literalPart(prefix)] : []),
        ...chunks,
        ...(suffix ? [literalPart(suffix)] : []),
    ], "");
    // One interpolation and only punctuation around it: the
    // element inherits the interpolated provenance ('{var}
    // is a definition of the caller's binder, source origin).
    const onlyPunctuation = chunks.every(chunk =>
        values.includes(chunk as never) || /^[^A-Za-z0-9_]*$/.test(chunk.text));
    let metadata = varNames.length === 1 && onlyPunctuation
        ? { ...values[0]!.metadata, segments: joined.segments }
        : { ...syntheticWordMetadata(simEnv, token), segments: joined.segments };
    // Structural splice (step 4): a template token that is
    // exactly {name}, where name holds an array Word or a
    // Word, splices its elements with a common groupId.
    // Element count and text are unchanged (one template
    // token still materialises as one array element, so
    // template length/at observability is exactly as in
    // step 2); the group boundary is carried by the segment
    // metadata and becomes a transparent group node in the
    // expansion output. Embedded interpolation ('{var},
    // x{name}) and scalar/string splices stay textual.
    const exactSplice = token.type === "word" && varNames.length === 1
        && token.txt === "{" + varNames[0] + "}";
    if (exactSplice) {
        const varDef = getWordDefinition(context, varNames[0]);
        const varType = varDef?.internalType;
        // Only an array Word splice gets a group: a Word
        // splice is one name in the normal case and must stay
        // a plain word token for syntactic positions
        // (inc {var}, foreach {arr}); a multi-token Word
        // value spliced this way regroups as before.
        const isWordOrArray = varType instanceof Array
            && varType[0] === "array" && varType[1] instanceof Array && varType[1][0] === "word";
        if (isWordOrArray) {
            const groupId = ++macroGroupIndex;
            const segments = joined.segments.map(seg => ({
                ...seg,
                metadata: { ...seg.metadata, groupId },
            }));
            metadata = { ...metadata, segments, groupId };
        }
    }
    return { text: joined.text, metadata };
}

function getReturnTypeOfAWord(token: Token): ValueType {

    if (token.type === "ref_block") return "addr";
    if (token.type === "record") return "record";
    if (token.type === "word_block") {
        return ["array", ["word", "any"]];
    }


    if (token.out === undefined) {
        if (token.type === "word") {
            const varDef = getWordDefinition(token.context, token.txt);
            if (varDef?.type === "value") return varDef.out;
            if (varDef?.type === "function") {
                const signature = findSuitableSignature(token.childs, varDef.signatures);
                if (signature) return signature.out;
            }
        }

        logError(token.loc, `the type of word '${token.txt}' is undefined`);
        exit();
    }

    return token.out;
}

// Byte literal adaptation. An integer literal is a number by
// default, and it only becomes a byte where a byte type is
// already declared by somebody else: the other operand of a
// plus/minus, the variable (or struct field) being assigned,
// a function parameter declared Byte, or another return path
// of the same function. It never decides on its own: print,
// comparisons, multiplication/division/modulo, change and at
// indexes keep the literal a number, and the !< cast stays the
// explicit way to truncate a computed value. A literal outside
// 0..255 in a byte context is a compile error, never a silent
// truncation. This runs in the shared type checker, so it
// applies to every target and to both code paths.
function isIntegerLiteral(token: Token): boolean {
    return token.type === "literal" && token.out === "number" &&
        token.internalValueType === "number" &&
        /^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(token.txt);
}

function adaptLiteralToByte(token: Token, context: string): boolean {
    if (!isIntegerLiteral(token)) return false;
    const value = getNumberFromLiteral(token.txt);
    if (value < 0 || value > 255) {
        logError(token.loc, `the literal ${token.txt} does not fit in a byte (0..255) where ${context} expects a byte; use the !< cast if truncation is intended`);
        exit();
    }
    token.out = "byte";
    token.internalValueType = "byte";
    return true;
}

// plus/minus with one byte operand and one integer literal:
// the literal is elaborated as a byte, so the result is a
// byte wrapping modulo 256 like byte op byte.
function adaptByteLiteralOperands(token: Token) {
    if (token.childs.length !== 2) return;
    const [left, right] = token.childs;
    if (getReturnTypeOfAWord(left) === "byte") adaptLiteralToByte(right, `'${token.txt}' with a byte operand`);
    if (getReturnTypeOfAWord(right) === "byte") adaptLiteralToByte(left, `'${token.txt}' with a byte operand`);
}

type Spec = Array<["type", ValueType] | ["token", TokenType] | "any">

function assertChildNumber(token: Token, spec: number | Spec) {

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
                    const strParamType = humanReadableType(getReturnTypeOfAWord(token.childs[i]));
                    const strExpectedParamType = humanReadableType(paramSpec[1]);
                    logError(token.childs[i].loc, `'${token.txt}' expects ${strParams} as parameters, but ${token.childs[i].txt} is a ${strParamType} (should be ${strExpectedParamType})`);
                    dumpAst(token);
                    exit();
                }
            }

        }

    }

}

function getAsmPrintTopOfStack(type: ValueType, newLine: boolean, target: Target): Assembly {

    if (target === "c64") {
        const newLineAsm = newLine ? ["LDA #13", "JSR EMIT"] : [];

        switch (type) {
            case "number":
                return [
                    "JSR POP16",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "string":
                return [
                    "JSR PRINT_STRING",
                    ...newLineAsm
                ]
            case "byte":
                return [
                    "JSR POP16",
                    "LDA #0",
                    "STA STACKACCESS + 1",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "bool":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BNE print_true@",
                    "LDA STACKACCESS + 1",
                    "BNE print_true@",
                    "LDA #78 ; 'N'",
                    "JMP print_bool@",
                    "print_true@:",
                    "LDA #89 ; 'Y'",
                    "print_bool@:",
                    "JSR EMIT",
                    ...newLineAsm
                ]
            case "addr":
                return [
                    "; print addr ?",
                    "JSR POP16",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "void":
            case "record":
                console.log(`printing '${humanReadableType(type)}' is not implemented`);
                exit();
            default:
                if (type[0] === "word") {
                    return [
                        "JSR PRINT_STRING",
                        ...newLineAsm
                    ];
                }
                if (type[0] === "array") {
                    return [
                        "JSR POP16",
                        "LDA #91", // [
                        "JSR EMIT",
                        "LDA #46", // dot
                        "JSR EMIT",
                        "LDA #46", // dot
                        "JSR EMIT",
                        "LDA #46", // dot
                        "JSR EMIT",
                        "LDA #93", // ]
                        "JSR EMIT",
                        ...newLineAsm
                    ];
                }
                if (type[0] === "usertype") {
                    return [
                        "JSR POP16",
                        "LDA #91", // [
                        "JSR EMIT",
                        "LDA #46", // dot
                        "JSR EMIT",
                        "LDA #46", // dot
                        "JSR EMIT",
                        "LDA #46", // dot
                        "JSR EMIT",
                        "LDA #93", // ]
                        "JSR EMIT",
                        ...newLineAsm
                    ];
                }
                if (type[0] === "addr") {
                    return [
                        "; print addr ?",
                        "JSR POP16",
                        "JSR PRINT_INT",
                        ...newLineAsm
                    ];
                }
        }
    }
    if (target === "freebsd") {
        const newLineAsm = newLine ? ["call print_lf"] : [];
        switch (type) {
            case "number":
            case "byte":
            case "addr":
                return [
                    "pop rax",
                    "call print_uint",
                    ...newLineAsm
                ]
            case "string":
                return [
                    "pop rax",
                    "mov rsi, rax",
                    "pop rax",
                    "mov rdx, rax",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    ...newLineAsm
                ];
            case "bool":
                return [
                    "pop rax",
                    "cmp rax, 0",
                    "jne .not_zero@",
                    "push 'N'",
                    "jmp .print@",
                    ".not_zero@:",
                    "push 'Y'",
                    ".print@:",
                    "mov rsi, rsp",
                    "mov rdx, 1",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    "pop rax",
                    ...newLineAsm
                ]
            case "void":
            case "record":
                console.log(`printing '${humanReadableType(type)}' is not implemented`);
                exit();

            default:
                if (type[0] === "word") {
                    return [
                        "pop rax",
                        "mov rsi, rax",
                        "pop rax",
                        "mov rdx, rax",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall",
                        ...newLineAsm
                    ];
                }
                return [
                    "pop rax",
                    "mov rsi, str__cantprint",
                    "mov rdx, 5",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    ...newLineAsm
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function simPrintTopOfStack(simEnv: SimEnvironment, type: ValueType, newLine: boolean) {

    let toPrint = "";
    switch (type) {
        case "number":
        case "byte":
        case "addr":
            toPrint = String(stackPop(simEnv));
            break;
        case "string":
            const addr = stackPop(simEnv);
            const len = stackPop(simEnv);
            toPrint = readStringFromHeap(simEnv, addr, len);
            break;
        case "bool":
            toPrint = stackPop(simEnv) === 0 ? "N" : "Y";
            break;
        case "void":
        case "record":
            console.log(`printing '${humanReadableType(type)}' is not implemented`);
            exit();

        default:
            if (type[0] === "word") {
                const addr = stackPop(simEnv);
                const len = stackPop(simEnv);
                toPrint = readStringFromHeap(simEnv, addr, len);
            }
            if (type[0] === "array") {
                toPrint = "[...]";
            }
            break;
    }
    for (let i = 0; i < toPrint.length; i++) {
        emit(simEnv, toPrint.charCodeAt(i));
    }
    if (newLine) emit(simEnv, 10);
}

function simPrintStruct(simEnv: SimEnvironment, token: Token, structName: string, newline: boolean) {
    const structDef = getWordDefinition(token.context, structName);
    if (structDef === undefined) {
        logError(token.childs[0].loc, `Cannot find definition for '${structName}'`);
        exit();
    }
    if (structDef.type !== "struct") {
        logError(token.childs[0].loc, `'${structName}' is not a struct`);
        exit();
    }

    // print struct
    let structAddress = stackPop(simEnv);
    for (let i = 0; i < structDef.elements.length; i++) {
        const element = structDef.elements[i];
        if (i > 0) {
            const previousElement = structDef.elements[i - 1];
            const prevSize = sizeOfValueType(token.context!, previousElement.type, "sim", true, 1);
            structAddress += prevSize * 8;
        }
        simEnv.dataStack.push(structAddress);
        simGetWordPointedByTOS(simEnv, element.def.internalType, 0);
        simPrintTopOfStack(simEnv, element.def.internalType, newline);
        if (!newline) emit(simEnv, 32);
    }
}

function getAsmAddressOfLiteral(context: Context, type: ValueType, target: Target) {
    if (target === "c64") {
        switch (type) {
            case "addr":
            case "bool":
            case "byte":
            case "number":
                const size = sizeOfValueType(context, type, target);
                const ret: Assembly = [];
                ret.push(...[
                    NO_PEEPHOLE_OPT_DIRECTIVE,
                    "JSR POP16",
                    "LDX SP16",
                    "DEX",
                    "STX STACKACCESS",
                    "LDX #0",
                    "STX STACKACCESS + 1",
                    "JSR PUSH16",
                    //"INX",
                ]);
                return ret;
            case "record":
            case "string":
                return [
                    "LDX SP16",
                    "LDA STACKBASE + 1,X",
                    "STA STACKBASE + 3,X",
                    "LDA STACKBASE + 2,X",
                    "STA STACKBASE + 4,X",
                    "INX",
                    "INX",
                    "STX SP16",
                ];
            default:
                if (type?.[0] === "word") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                } else if (type?.[0] === "array") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                } else if (type?.[0] === "usertype") {
                    return [];
                } else {
                    console.log(`unable to get address for word of type ${humanReadableType(type)}`);
                    exit();
                }
        }
    }
    if (target === "freebsd") {
        console.log(`address of literal is not implemented yet!`);
        exit();
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmAddressOfWord(token: Token, varDef: VarDefinitionValue, varName: string, target: Target) {

    if (target === "c64") {
        if (WORD_ADDRESSING_SCHEME === "FIXED") {
            const address = varDef.address;
            if (varDef.internalType === "addr" || varDef.internalType === "bool" || varDef.internalType === "byte" || varDef.internalType === "number") {
                return [
                    `; get address of ${token.txt} which is ${address}`,
                    `LDA #<${address}`,
                    `STA STACKACCESS`,
                    `LDA #>${address}`,
                    `STA STACKACCESS+1`,
                    "JSR PUSH16",
                ]
            } else {
                return [
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA ${address}+1`,
                    `STA STACKACCESS+1`,
                    "JSR PUSH16",
                ]
            }
        } else {
            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
            switch (varDef.internalType) {
                case "addr":
                case "bool":
                case "byte":
                case "number":
                    return getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                case "record":
                case "string":
                    const ret = getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                    ret.push(...getAsmForGetWordPointedByTOS(varDef.internalType, 0, target));
                    ret.push(...[
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ]);
                    return ret;
                case "void":
                    console.log(`unable to get address for word '${token.txt}' of type 'void'`);
                    exit();
                default:
                    switch (varDef.internalType[0]) {
                        case "addr":
                            break;
                        case "array": {
                            const ret = getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                            ret.push(...getAsmForGetWordPointedByTOS(varDef.internalType, 0, target));
                            ret.push(...[
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                "STA STACKBASE + 3,X",
                                "LDA STACKBASE + 2,X",
                                "STA STACKBASE + 4,X",
                                "INX",
                                "INX",
                                "STX SP16",
                            ]);
                            return ret;
                        }
                        case "word": {
                            const ret = getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                            ret.push(...getAsmForGetWordPointedByTOS(varDef.internalType, 0, target));
                            ret.push(...[
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                "STA STACKBASE + 3,X",
                                "LDA STACKBASE + 2,X",
                                "STA STACKBASE + 4,X",
                                "INX",
                                "INX",
                                "STX SP16",
                            ]);
                            return ret;
                        }
                        case "usertype":
                            return getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                            break;
                    }
                    console.log(`unable to get address for word '${token.txt}' of type ${humanReadableType(varDef.internalType)}`);
                    exit();
            }
        }
    } else if (target === "freebsd") {
        if (WORD_ADDRESSING_SCHEME === "FIXED") {
            console.log(`FIXED addressing mode for '${target}' is not implemented yet`);
            exit();
        } else {
            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
            return [
                "mov rax, [ctx_stack_rsp]",
                `add rax, ${offset}`,
                "push rax",
            ];
        }
    } else {
        console.log(`target system '${target}' unknown`);
        exit();
    }

}

function simGetAddressOfStaticContext(simEnv: SimEnvironment, caller: Token, callee: Token): number {

    const callerLevel = caller.context?.level!;
    const calleeLevel = callee.context?.level! - 1;

    if (calleeLevel === undefined || callerLevel === undefined) {
        logError(caller.loc, `Cannot find levels in context: caller level ${callerLevel}, callee level ${calleeLevel}`);
        exit();
    }
    if (callerLevel < calleeLevel) {
        logError(caller.loc, `caller context level could not be lesser than callee context level: caller level ${callerLevel}, callee level ${calleeLevel}`);
        exit();
    }

    let levelsToClimb = callerLevel - calleeLevel;
    let currentContext: Context | undefined = caller.context!;
    let currentAddress = simEnv.ctxStack.length - sizeOfContextWithMetadata(currentContext, "sim");
    while (levelsToClimb > 0) {
        if (currentContext === undefined) {
            logError(caller.loc, `cannot climb thru the contexts: caller level ${callerLevel}, callee level ${calleeLevel}, levels to climb: ${levelsToClimb}`);
            exit();
        }
        currentContext = currentContext.parent;
        levelsToClimb--;
        currentAddress = simEnv.ctxStack[currentAddress];
    }
    return currentAddress;
}

function simGetIndexFromOffsetAndLevel(simEnv: SimEnvironment, context: Context, offset: number, levelToSkip: number): number {

    let currentContext: Context | undefined = context;
    let currentAddress = simEnv.ctxStack.length - sizeOfContextWithMetadata(currentContext, "sim");
    while (levelToSkip > 0) {
        if (currentContext === undefined) {
            logError(context.element!.loc, `cannot climb thru the contexts: still ${levelToSkip} level to climb `);
            exit();
        }
        currentContext = currentContext.parent;
        levelToSkip--;
        currentAddress = simEnv.ctxStack[currentAddress];
    }
    currentAddress += sizeOfContextWithMetadata(currentContext!, "sim") - offset - 1;
    return currentAddress;
}

function simGetValueFromOffsetAndLevel(simEnv: SimEnvironment, context: Context, offset: number, levelToSkip: number): number {
    const index = simGetIndexFromOffsetAndLevel(simEnv, context, offset, levelToSkip);
    return simEnv.ctxStack[index];
}

function simPrintContextStack(simEnv: SimEnvironment, context: Context) {

    const stk = simEnv.ctxStack.slice();
    console.log(stk);
    const parts = [];
    const contextSize = sizeOfContextWithMetadata(context, "sim");
    const part = stk.splice(- contextSize, contextSize);
    parts.unshift([stk.length, part]);
    console.log(parts);
}

function getAsmCtxToHeap(size: Number, target: Target, label: number): Assembly {
    const strLabel = String(label) + "_@";
    if (target === "c64") {
        if (size === 1) {
            return [
                "JSR POP16",
                "LDY #0",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INC HEAPADD",
                `BNE CTX_TO_HEAP_NO_CARRY_${strLabel}`,
                "INC HEAPADD+1",
                `CTX_TO_HEAP_NO_CARRY_${strLabel}:`
            ]
        }
        if (size === 2) {
            return [
                "JSR POP16",
                "LDY #0",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INY",
                "LDA STACKACCESS + 1",
                "STA (HEAPADD),Y",
                "LDA HEAPADD",
                "CLC",
                "ADC #2",
                "STA HEAPADD",
                "LDA HEAPADD + 1",
                "ADC #0",
                "STA HEAPADD + 1",
            ]
        }
        if (size === 4) {
            return [
                "JSR POP16",
                "LDY #0",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INY",
                "LDA STACKACCESS + 1",
                "STA (HEAPADD),Y",
                "INY",
                "JSR POP16",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INY",
                "LDA STACKACCESS + 1",
                "STA (HEAPADD),Y",
                "LDA HEAPADD",
                "CLC",
                "ADC #4",
                "STA HEAPADD",
                "LDA HEAPADD + 1",
                "ADC #0",
                "STA HEAPADD + 1",
            ]
        }

        console.log(`Error in getAsmCtxToHeap, size of ${size} is not handled!`);
        exit();
    }
    console.log(`Error in getAsmCtxToHeap, target ${target} is not implemented!`);
    exit();
}

function getAsmPosition(token: Token): InstructionPosition {

    if (token.type !== "array_block" && token.type !== "literal" && token.type !== "block") {
        logError(token.loc, `This should be an array of strings with the asm code, instead is ${humanReadableToken(token.type)}`);
        exit();
    }
    if (token.type === "literal") {
        return "prefix";
    }

    const arrayCode = token.childs;
    let position: InstructionPosition = "prefix";
    let out: ValueType = "void";
    for (const code of arrayCode) {
        const currentInstruction = code.txt.toLowerCase();
        if (currentInstruction.startsWith("; infix")) {
            position = "infix";
            break;
        } else if (code.txt.startsWith("; postfix")) {
            position = "postfix";
            break;
        } else if (code.txt.startsWith("; infix")) {
            position = "infix";
            break;
        }
    }
    return position;
}

function getAsmSignature(token: Token): { ins: ValueType[], out: ValueType } {
    if (token.type === "literal" && token.out === "string") {
        return { ins: [], out: "void" };
    }
    if (token.type !== "array_block" && token.type !== "block") {
        logError(token.loc, `This should be an array of strings with the asm code, instead is ${humanReadableToken(token.type)}`);
        exit();
    }
    const arrayCode = token.childs;
    let ins: ValueType[] = [];
    let out: ValueType = "void";
    for (const code of arrayCode) {
        if (code.txt.startsWith("; ins:")) {
            ins = code.txt.slice(6).split(" ").filter(s => s !== "").map(s => s.toLowerCase()) as ValueType[];
        } else if (code.txt.startsWith("; out:")) {
            const strOut = code.txt.slice(6).trim().toLowerCase();
            out = strOut === "" ? "void" : strOut as ValueType;
        }
    }
    const functionPosition = getAsmPosition(token);
    if (functionPosition === "infix") {
        ins = [ins[0], "addr", ...ins.slice(1)];
    } else if (functionPosition === "postfix") {
        ins = [ins[0], "addr"];
    } else {
        ins = ["addr", ...ins];
    }

    return { ins, out };
}

function createVocabulary(): Vocabulary {
    const voc: Vocabulary = {
        "literal": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 1000,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: () => [],
        },
        "print": {
            txt: "print",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: (token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the type of '${token.txt}'`);
                    exit();
                }
                return [valueType];
            },
            out: () => "void",
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof valueType === "string") {
                    simPrintTopOfStack(simEnv, valueType, true);
                    return;
                }

                if (valueType[0] === "word") {
                    simPrintTopOfStack(simEnv, valueType, true);
                    return;
                }
                if (valueType[0] === "array") {
                    logError(token.loc, `'${token.txt}' is an array, can't print array yet`);
                    exit();
                }
                if (valueType[0] === "addr") {
                    logError(token.loc, `'${token.txt}' is an address, can't print address yet`);
                    exit();
                }

                const structName = valueType[1];
                simPrintStruct(simEnv, token, structName, true);
            },
            generateAsm: (token, target) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof valueType === "string" || valueType[0] === "word") return getAsmPrintTopOfStack(valueType, true, target);
                if (valueType[0] === "array") {
                    logError(token.loc, `'${token.txt}' is an array, can't print array yet`);
                    exit();
                }
                if (valueType[0] === "addr") {
                    logError(token.loc, `'${token.txt}' is an address, can't print address yet`);
                    exit();
                }
                const structName = valueType[1];
                const structDef = getWordDefinition(token.context, structName);
                if (structDef === undefined) {
                    logError(token.childs[0].loc, `Cannot find definition for '${structName}'`);
                    exit();
                }
                if (structDef.type !== "struct") {
                    logError(token.childs[0].loc, `'${structName}' is not a struct`);
                    exit();
                }
                // print struct
                if (target === "c64") {
                    let ret: string[] = [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKACCESS",
                        "LDA STACKBASE + 2,X",
                        "STA STACKACCESS + 1",
                    ];
                    for (let i = 0; i < structDef.elements.length; i++) {
                        const element = structDef.elements[i];
                        if (i > 0) {
                            const previousElement = structDef.elements[i - 1];
                            const prevSize = sizeOfValueType(token.context!, previousElement.type, target);
                            ret = ret.concat([
                                "JSR POP16",
                                // in stackaccess the pointer to the field in the record
                                "CLC",
                                "LDA STACKACCESS",
                                `ADC #${prevSize}`,
                                "STA STACKACCESS",
                                "LDA STACKACCESS+1",
                                `ADC #0`,
                                "STA STACKACCESS+1",
                                "JSR PUSH16",
                            ])
                        }
                        ret = ret.concat(["JSR PUSH16"]);
                        ret = ret.concat(getAsmForGetWordPointedByTOS(element.def.internalType, 0, target));
                        ret = ret.concat(getAsmPrintTopOfStack(element.def.internalType, true, target));
                    }
                    ret = ret.concat(["JSR POP16"]);
                    return ret;
                }

                if (target === "freebsd") {
                    //let ret: string[] = ["pop rax", "push rax"];
                    let ret: string[] = ["mov rax, [rsp]"];
                    for (let i = 0; i < structDef.elements.length; i++) {
                        const element = structDef.elements[i];
                        if (i > 0) {
                            const previousElement = structDef.elements[i - 1];
                            const prevSize = sizeOfValueType(token.context!, previousElement.type, target);
                            ret = ret.concat([
                                // in stackaccess the pointer to the field in the record
                                "pop rax",
                                `add rax, ${prevSize} ; adding ${previousElement.name} size`,
                                "push rax",
                            ]);
                        }
                        ret = ret.concat(["push rax"]);
                        ret = ret.concat(getAsmForGetWordPointedByTOS(element.def.internalType, 0, target));
                        ret = ret.concat(getAsmPrintTopOfStack(element.def.internalType, true, target));
                    }
                    ret = ret.concat(["pop rax"]);
                    return ret;
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "prin": {
            txt: "prin",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the type of '${token.txt}'`);
                    exit();
                }
                return [valueType]
            },
            out: () => "void",
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof valueType === "string" || valueType[0] === "word") {
                    // simPrintContextStack(simEnv, token.context!);
                    simPrintTopOfStack(simEnv, valueType, false);
                    return;
                }
                if (valueType[0] === "array") {
                    logError(token.loc, `'${token.txt}' is an array, can't print array yet`);
                    exit();
                }
                if (valueType[0] === "addr") {
                    logError(token.loc, `'${token.txt}' is an address, can't print address yet`);
                    exit();
                }
                const structName = valueType[1];
                simPrintStruct(simEnv, token, structName, false);

            },
            generateAsm: (token, target) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof valueType === "string" || valueType[0] === "word") return getAsmPrintTopOfStack(valueType, false, target);
                if (valueType[0] === "array") {
                    logError(token.loc, `'${token.txt}' is an array, can't prin array yet`);
                    exit();
                }
                if (valueType[0] === "addr") {
                    logError(token.loc, `'${token.txt}' is an addr, can't prin addr yet`);
                    exit();
                }
                const structName = valueType[1];
                const structDef = getWordDefinition(token.context, structName);
                if (structDef === undefined) {
                    logError(token.loc, `Cannot find definition for '${token.txt}'`);
                    exit();
                }
                if (structDef.type !== "struct") {
                    logError(token.loc, `'${token.txt}' is not a struct`);
                    exit();
                }
                if (target === "c64") {
                    let ret: string[] = [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKACCESS",
                        "LDA STACKBASE + 2,X",
                        "STA STACKACCESS + 1",
                    ];
                    for (let i = 0; i < structDef.elements.length; i++) {
                        const element = structDef.elements[i];
                        if (i > 0) {
                            const previousElement = structDef.elements[i - 1];
                            const prevSize = sizeOfValueType(token.context!, previousElement.type, target);
                            ret = ret.concat([
                                "LDA #32",
                                "JSR EMIT",

                                "JSR POP16",
                                // in stackaccess the pointer to the field in the record
                                "CLC",
                                "LDA STACKACCESS",
                                `ADC #${prevSize}`,
                                "STA STACKACCESS",
                                "LDA STACKACCESS+1",
                                `ADC #0`,
                                "STA STACKACCESS+1",
                                "JSR PUSH16",
                            ])
                        }
                        ret = ret.concat(["JSR PUSH16"]);
                        ret = ret.concat(getAsmForGetWordPointedByTOS(element.def.internalType, 0, target));
                        ret = ret.concat(getAsmPrintTopOfStack(element.def.internalType, false, target));
                    }
                    ret = ret.concat("JSR POP16");
                    return ret;
                }
                if (target === "freebsd") {
                    let ret: string[] = ["pop rax", "push rax"];
                    for (let i = 0; i < structDef.elements.length; i++) {
                        const element = structDef.elements[i];
                        if (i > 0) {
                            const previousElement = structDef.elements[i - 1];
                            const prevSize = sizeOfValueType(token.context!, previousElement.type, target);
                            ret = ret.concat([
                                // in stackaccess the pointer to the field in the record
                                "mov rcx, 32",
                                "call emit",
                                "pop rax",
                                `add rax, ${prevSize}`,
                                "push rax",
                            ]);
                        }
                        ret = ret.concat(["push rax"]);
                        ret = ret.concat(getAsmForGetWordPointedByTOS(element.def.internalType, 0, target));
                        ret = ret.concat(getAsmPrintTopOfStack(element.def.internalType, false, target));
                    }
                    ret = ret.concat("pop rax");
                    return ret;
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "emit": {
            txt: "emit",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["byte"],
            out: () => "void",
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "JSR EMIT",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rcx",
                        "call emit",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, _token) => {
                emit(simEnv, stackPop(simEnv));
            }
        },
        "plus": {
            txt: "+",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 80,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 2, "The childs of a plus operand should be 2, compiler error");
                adaptByteLiteralOperands(token);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: token => {
                console.assert(token.childs.length === 2, "The childs of a plus operand should be 2, compiler error");
                adaptByteLiteralOperands(token);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (type1 === "byte" && type2 === "byte") return "byte";
                return "number";
            },
            generateChildPreludeAsm: (token, n, target) => {
                if (target === "c64") {
                    if (n === 0 && token.childs[0].type === "literal") {
                        return undefined;
                    }
                    return [];
                }
                if (target === "freebsd") {
                    return []
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, token) => {
                const result = stackPop(simEnv) + stackPop(simEnv);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), result));
            },
            generateAsm: (token, target) => {
                console.assert(token.childs.length === 2, "The childs of a plus operand should be 2, compiler error");
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);

                if (target === "c64") {
                    if (token.childs[0].type === "literal") {
                        const childValue = getNumberFromLiteral(token.childs[0].txt);
                        if (type1 === "byte" && type2 === "byte") {
                            return [
                                `; add byte with ${childValue}`,
                                "LDX SP16",
                                "CLC",
                                "LDA STACKBASE + 1,X",
                                `ADC #<${childValue}`,
                                "STA STACKBASE + 1,X",
                                "LDA #0",
                                "STA STACKBASE + 2,X",
                            ];
                        }
                        return [
                            `; add number with ${childValue}`,
                            "LDX SP16",
                            "CLC",
                            "LDA STACKBASE + 1,X",
                            `ADC #<${childValue}`,
                            "STA STACKBASE + 1,X",
                            "LDA STACKBASE + 2,X",
                            `ADC #>${childValue}`,
                            "STA STACKBASE + 2,X",
                        ];

                    }
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "CLC",
                            "LDA STACKBASE + 3,X",
                            "ADC STACKBASE + 1,X",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS+1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ];
                    }
                    return [
                        "LDX SP16",
                        "CLC",
                        "LDA STACKBASE + 1,X",
                        "ADC STACKBASE + 3,X",
                        "STA STACKACCESS",
                        "LDA STACKBASE + 2,X",
                        "ADC STACKBASE + 4,X",
                        "STA STACKACCESS+1",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",
                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "pop rbx",
                        "add rax, rbx",
                        // byte + byte wraps modulo 256
                        ...(getReturnTypeOfAWord(token) === "byte" ? ["and rax, 0xff"] : []),
                        "push rax",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "minus": {
            txt: "-",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 80,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 2, "The childs of a minus operand should be 2, compiler error");
                adaptByteLiteralOperands(token);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: token => {
                // Byte minus byte is a byte, wrapping modulo 256,
                // exactly like byte plus byte. No promotion to
                // number: that is what the !n cast is for.
                adaptByteLiteralOperands(token);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (type1 === "byte" && type2 === "byte") return "byte";
                return "number";
            },
            sim: (simEnv, token) => {
                const result = - stackPop(simEnv) + stackPop(simEnv);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), result));
            },
            generateAsm: (token, target) => {
                if (target === "c64") {
                    if (getReturnTypeOfAWord(token) === "byte") {
                        return [
                            "LDX SP16",
                            "SEC",
                            "LDA STACKBASE + 3,X",
                            "SBC STACKBASE + 1,X",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS+1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ];
                    }
                    return ["JSR SUB16"];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "sub rax, rbx",
                        // byte - byte wraps modulo 256
                        ...(getReturnTypeOfAWord(token) === "byte" ? ["and rax, 0xff"] : []),
                        "push rax"
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "mult": {
            txt: "*",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 2, "The childs of a multiply operand should be 2, compiler error");
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: () => "number",
            sim: (simEnv, _token) => {
                // BigInt product: exact at width 16, and at
                // width 64 it does not add rounding beyond
                // what the double operands already carry.
                const a = BigInt(Math.trunc(stackPop(simEnv)));
                const b = BigInt(Math.trunc(stackPop(simEnv)));
                simEnv.dataStack.push(Number((a * b) & numberMask()));
            },
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return ["JSR MUL16"];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "mul rbx",
                        "push rax"
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "div": {
            txt: "/",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: token => {
                // A byte dividend stays byte: the quotient can
                // never exceed it. No promotion to number.
                return getReturnTypeOfAWord(token.childs[0]) === "byte" ? "byte" : "number";
            },
            sim: (simEnv, token) => {
                const divisor = stackPop(simEnv);
                const dividend = stackPop(simEnv);
                // Division by zero is defined: quotient all
                // ones at the result width (255 for a byte
                // dividend, 65535 for a number on the C64).
                const quotient = divisor === 0
                    ? (getReturnTypeOfAWord(token) === "byte" ? 255 : Number(numberMask()))
                    : Math.floor(dividend / divisor);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), quotient));
            },
            generateAsm: (token, target) => {
                if (target === "c64") {
                    assertChildNumber(token, 2);
                    const divisor = token.childs[1];
                    if (divisor.type === "literal") {
                        const divisorValue = divisor.txt;
                        const powersOfTwo: Record<string, number> = {
                            "1": 0,
                            "2": 1,
                            "4": 2,
                            "8": 3,
                            "16": 4,
                            "32": 5,
                            "64": 6,
                            "128": 7,
                            "256": 8,
                        }
                        if (divisorValue in powersOfTwo) {
                            const shiftValue = powersOfTwo[divisorValue];
                            if (shiftValue === 0) {
                                // Division by 1 is the identity: just
                                // drop the divisor. (The shift loop
                                // below with a 0 count would run 256
                                // times and zero the dividend.)
                                return [
                                    "LDX SP16",
                                    "INX",
                                    "INX",
                                    "STX SP16",
                                ]
                            }
                            if (shiftValue === 8) {
                                return [
                                    "LDX SP16",
                                    "INX",
                                    "INX",
                                    "STX SP16",
                                    "LDA STACKBASE + 2,X",
                                    "STA STACKBASE + 1,X",
                                    "LDA #0",
                                    "STA STACKBASE + 2,X",
                                ]
                            }
                            return [
                                "LDX SP16",
                                "INX",
                                "INX",
                                "STX SP16",
                                `LDY #${shiftValue}`,
                                "LOOP_SHIFT_@:",
                                "LSR STACKBASE + 2,X",
                                "ROR STACKBASE + 1,X",
                                "DEY",
                                "BNE LOOP_SHIFT_@"
                            ];
                        }
                    }
                    // A byte dividend gives a byte quotient:
                    // DIV16 by zero yields 65535, so clear the
                    // high byte to leave 255.
                    return getReturnTypeOfAWord(token) === "byte"
                        ? ["JSR DIV16", "LDX SP16", "LDA #0", "STA STACKBASE + 2,X"]
                        : ["JSR DIV16"];
                }

                if (target === "freebsd") {
                    // Unsigned division; by zero the quotient
                    // is all ones (255 after the byte mask),
                    // matching the C64 routine.
                    return [
                        "pop rbx",
                        "pop rax",
                        "test rbx, rbx",
                        "jnz .div@",
                        "mov rax, -1",
                        "jmp .end@",
                        ".div@:",
                        "xor rdx, rdx",
                        "div rbx",
                        ".end@:",
                        ...(getReturnTypeOfAWord(token) === "byte" ? ["and rax, 0xff"] : []),
                        "push rax"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "mod": {
            txt: "%",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 2, "The childs of a plus operand should be 2, compiler error");
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: token => {
                // A byte dividend stays byte: the remainder can
                // never exceed it. No promotion to number.
                return getReturnTypeOfAWord(token.childs[0]) === "byte" ? "byte" : "number";
            },
            sim: (simEnv, token) => {
                const divisor = stackPop(simEnv);
                const dividend = stackPop(simEnv);
                // Modulo by zero is defined: remainder is the
                // dividend, like the C64 routine.
                const remainder = divisor === 0 ? dividend : dividend % divisor;
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), remainder));
            },
            generateAsm: (token, target) => {
                if (target === "c64") {
                    return ["JSR MOD16"];
                }
                if (target === "freebsd") {
                    // Unsigned modulo; by zero the remainder
                    // is the dividend, matching the C64.
                    return [
                        "pop rbx",
                        "pop rax",
                        "test rbx, rbx",
                        "jz .end@",
                        "xor rdx, rdx",
                        "div rbx",
                        "mov rax, rdx", // modulo in rdx
                        ".end@:",
                        ...(getReturnTypeOfAWord(token) === "byte" ? ["and rax, 0xff"] : []),
                        "push rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "not": {
            txt: "!",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 1, "The childs of a not operand should be 1, compiler error");
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "byte" || valueType === "number" || valueType === "bool") return [valueType];
                return ["number"];
            },
            out: token => {
                console.assert(token.childs.length === 1, "The childs of a not operand should be 1, compiler error");
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "byte" || valueType === "number" || valueType === "bool") return valueType;
                return "number";
            },
            sim: (simEnv, token) => {
                // ! is 1 - x at the operand width, not a
                // bitwise NOT: bool flips, byte wraps modulo
                // 256, number wraps modulo 2^w.
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), 1 - stackPop(simEnv)));
            },
            generateAsm: (token, target) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (target === "c64") {
                    if (valueType === "number") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "LDA STACKBASE + 2,X",
                            "EOR #$FF",
                            "STA STACKBASE + 2,X",
                            "LDA #2",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS + 1",
                            "JSR PUSH16",
                            "JSR ADD16",
                        ]
                    } else if (valueType === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "INC STACKBASE + 1,X",
                            "INC STACKBASE + 1,X"
                        ]
                    } else if (valueType === "bool") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "INC STACKBASE + 1,X",
                            "INC STACKBASE + 1,X"
                        ]
                    } else {
                        logError(token.loc, `'not' operator for value ${humanReadableType(valueType)} is not implemented`);
                        exit();
                    }
                }
                if (target === "freebsd") {
                    if (valueType === "number" || valueType === "byte" || valueType === "bool") {
                        return [
                            "pop rax",
                            "xor rax, 0xFFFFFFFFFFFFFFFF",
                            "inc rax",
                            "inc rax",
                            // ! is 1 - x at the operand width:
                            // byte and bool wrap modulo 256
                            ...(valueType === "number" ? [] : ["and rax, 0xff"]),
                            "push rax"
                        ]
                    } else {
                        logError(token.loc, `'not' operator is not implemented for ${humanReadableType(valueType)}`);
                        exit();
                    }
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "lt": {
            txt: "__lt",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: () => "bool",
            sim: (simEnv, _token) => {
                const b = stackPop(simEnv);
                const a = stackPop(simEnv);
                simEnv.dataStack.push(a < b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (target === "c64") {
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BCC less@",
                            "LDA #00",
                            "JMP store@",
                            "less@:",
                            "LDA #01",
                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    }
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 4,X",
                        "CMP STACKBASE + 2,X",
                        "BCC less@",
                        "BNE greaterorequal@",
                        "LDA STACKBASE + 3,X",
                        "CMP STACKBASE + 1,X",
                        "BCC less@",

                        "greaterorequal@:",
                        "LDA #00",
                        "JMP store@",

                        "less@:",
                        "LDA #01",

                        "store@:",
                        "STA STACKACCESS",
                        "LDA #00",
                        "STA STACKACCESS + 1",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",

                        "JSR PUSH16",

                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "jb .less@",
                        "push 0",
                        "jmp .end@",
                        ".less@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "lteq": {
            txt: "__lteq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: () => "bool",
            sim: (simEnv, _token) => {
                const b = stackPop(simEnv);
                const a = stackPop(simEnv);
                simEnv.dataStack.push(a <= b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (target === "c64") {
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BCC less_or_eq@",
                            "BEQ less_or_eq@",
                            "LDA #00",
                            "JMP store@",
                            "less_or_eq@:",
                            "LDA #01",
                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    }
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 4,X",
                        "CMP STACKBASE + 2,X",
                        "BCC less_or_equal@",
                        "BNE greater@",
                        "LDA STACKBASE + 3,X",
                        "CMP STACKBASE + 1,X",
                        "BCC less_or_equal@",
                        "BEQ less_or_equal@",

                        "greater@:",
                        "LDA #00",
                        "JMP store@",

                        "less_or_equal@:",
                        "LDA #01",

                        "store@:",
                        "STA STACKACCESS",
                        "LDA #00",
                        "STA STACKACCESS + 1",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",

                        "JSR PUSH16",

                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "jbe .less_or_eq@",
                        "push 0",
                        "jmp .end@",
                        ".less_or_eq@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "eq": {
            txt: "__eq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: () => "bool",
            generateChildPreludeAsm: (token, n, target) => {
                if (target === "c64") {
                    if (n === 0 && token.childs[0].type === "literal") return undefined
                    return [];
                }
                if (target === "freebsd") {
                    return [];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(stackPop(simEnv) === stackPop(simEnv) ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const isChild1Literal = token.childs[0].type === "literal";
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (target === "c64") {
                    if (isChild1Literal) {
                        // only the second child on the stack
                        const child1Value = getNumberFromLiteral(token.childs[0].txt);
                        if (type1 === "byte" && type2 === "byte") {
                            return [
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                `CMP #<${child1Value}`,
                                "BNE notequal@",
                                "LDA #01",
                                "JMP store@",

                                "notequal@:",
                                "LDA #00",

                                "store@:",
                                "STA STACKBASE + 1,X",
                                "LDA #00",
                                "STA STACKBASE + 2,X",
                            ]
                        } else {
                            return [
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                `CMP #<${child1Value}`,
                                "BNE notequal@",
                                "LDA STACKBASE + 2,X",
                                `CMP #>${child1Value}`,
                                "BNE notequal@",
                                "LDA #01",
                                "JMP store@",

                                "notequal@:",
                                "LDA #00",

                                "store@:",
                                "STA STACKBASE + 1,X",
                                "LDA #00",
                                "STA STACKBASE + 2,X",
                            ]
                        }
                    }

                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BNE notequal@",
                            "LDA #01",
                            "JMP store@",

                            "notequal@:",
                            "LDA #00",

                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    } else {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 4,X",
                            "CMP STACKBASE + 2,X",
                            "BNE notequal@",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BNE notequal@",
                            "LDA #01",
                            "JMP store@",

                            "notequal@:",
                            "LDA #00",

                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    }
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "pop rbx",
                        "cmp rax, rbx",
                        "jne .not_equal@",
                        "push 1",
                        "jmp .end@",
                        ".not_equal@:",
                        "push 0",
                        ".end@:",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();

            }
        },
        "gt": {
            txt: "__gt",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 2, "The childs of a greater-than operand should be 2, compiler error");
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: () => "bool",
            sim: (simEnv, _token) => {
                const b = stackPop(simEnv);
                const a = stackPop(simEnv);
                simEnv.dataStack.push(a > b ? 1 : 0);
            },
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 2,X",
                        "CMP STACKBASE + 4,X",
                        "BCC greater@",       //b > a
                        "BNE lessorequal@",
                        "LDA STACKBASE + 1,X",
                        "CMP STACKBASE + 3,X",
                        "BCC greater@",

                        "lessorequal@:",
                        "LDA #00",
                        "JMP result@",

                        "greater@:",
                        "LDA #01",

                        "result@:",
                        "INX",
                        "INX",
                        "STA STACKBASE + 1,X",
                        "LDA #00",
                        "STA STACKBASE + 2,X",
                        "STX SP16",
                    ]
                };
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "ja .greater@",
                        "push 0",
                        "jmp .end@",
                        ".greater@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "gteq": {
            txt: "__gteq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 2, "The childs of a greater-than operand should be 2, compiler error");
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if ((type1 === "byte" || type1 === "number") && (type2 === "byte" || type2 === "number")) {
                    return [type1, type2]
                }
                return ["number", "number"];
            },
            out: () => "bool",
            sim: (simEnv, _token) => {
                const b = stackPop(simEnv);
                const a = stackPop(simEnv);
                simEnv.dataStack.push(a >= b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (target === "c64") {
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BCS greater_or_equal@",
                            "LDA #00",
                            "BEQ result@",
                            "greater_or_equal@:",
                            "LDA #01",
                            "result@:",
                            "INX",
                            "INX",
                            "STA STACKBASE + 1,X",
                            "LDA #00",
                            "STA STACKBASE + 2,X",
                            "STX SP16",
                        ]
                    }
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 4,X", // a
                        "CMP STACKBASE + 2,X", // cmp b
                        "BCC less@", //
                        "BNE greater_or_equal@",
                        "LDA STACKBASE + 3,X",
                        "CMP STACKBASE + 1,X",
                        "BCS greater_or_equal@",
                        "less@:",
                        "LDA #00",
                        "JMP result@",
                        "greater_or_equal@:",
                        "LDA #01",
                        "result@:",
                        "INX",
                        "INX",
                        "STA STACKBASE + 1,X",
                        "LDA #00",
                        "STA STACKBASE + 2,X",
                        "STX SP16",
                    ]
                };
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "jae .greater_or_equal@",
                        "push 0",
                        "jmp .end@",
                        ".greater_or_equal@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "and": {
            txt: "__and",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 60,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, [["type", "bool"], ["type", "bool"]]);
                return ["bool", "bool"];
            },
            out: () => "bool",
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "AND STACKBASE + 3,X",
                        "BEQ and_zero@",
                        "LDA #1",
                        "JMP result@",
                        "and_zero@:",
                        "LDA #0",
                        "result@:",
                        "STA STACKACCESS",
                        "LDA #00",
                        "STA STACKBASE + 2,X",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",
                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "and rax, rbx",
                        "push rax",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, _token) => {
                const b = stackPop(simEnv);
                const a = stackPop(simEnv);
                simEnv.dataStack.push(a && b ? 1 : 0);
            }
        },
        "or": {
            txt: "__or",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 50,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, [["type", "bool"], ["type", "bool"]]);
                return ["bool", "bool"];
            },
            out: () => "bool",
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "ORA STACKBASE + 3,X",
                        "BEQ or_zero@",
                        "LDA #1",
                        "JMP result@",
                        "or_zero@:",
                        "LDA #0",
                        "result@:",
                        "STA STACKACCESS",
                        "LDA #00",
                        "STA STACKBASE + 2,X",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",
                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "or rax, rbx",
                        "push rax",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, _token) => {
                const b = stackPop(simEnv);
                const a = stackPop(simEnv);
                simEnv.dataStack.push(a || b ? 1 : 0);
            }
        },
        "if": {
            txt: "if",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 8,
            userFunction: false,
            ins: () => ["bool", "void"],
            out: () => "void",
            simPreludeChild: (simEnv, _ast, childIndex) => {
                if (childIndex === 1) {
                    // the second child (the true branch) is executed only
                    // if the stack contains "1" the true value
                    return stackPop(simEnv) === 1;
                }
                return true;
            },
            sim: (_simEnv, _token) => { },
            generateChildPreludeAsm: (_ast, n, target) => {
                if (target === "c64") {
                    // prelude for the true branch
                    if (n === 1) return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "BNE trueblock@",
                        // "LDA STACKACCESS + 1",
                        // "BNE trueblock@",
                        "JMP endblock@ ; if all zero",
                        "trueblock@:",
                    ];
                    return [];
                }
                if (target === "freebsd") {
                    if (n === 1) return [
                        "pop rax",
                        "cmp rax, 0",
                        "jne trueblock@",
                        "jmp endblock@",
                        "trueblock@:",
                    ];
                    return [];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generateAsm: (_token) => [
                "endblock@:"
            ],
        },
        // Internal conditional primitive. The user-facing word
        // `either` is a lib/core.cazz macro capturing the
        // condition as `array Word Bool` and expanding to this;
        // the double-underscore name keeps it out of the surface
        // vocabulary (a user definition cannot shadow a
        // vocabulary word, so the macro needs the name free).
        "either": {
            txt: "__either",
            expectedArity: 3,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 3, "'Either' should have 3 childs");

                const typeThen = getReturnTypeOfAWord(token.childs[1]);
                const typeElse = getReturnTypeOfAWord(token.childs[2]);

                if (typeThen === undefined) {
                    logError(token.childs[1].loc, `cannot determine the type of '${token.childs[1].txt}'`);
                    exit();
                }
                if (typeElse === undefined) {
                    logError(token.childs[2].loc, `cannot determine the type of '${token.childs[2].txt}'`);
                    exit();
                }
                if (!areTypesEqual(typeThen, typeElse) && typeThen !== "never" && typeElse !== "never") {
                    logError(token.childs[1].loc, `the then branch returns '${humanReadableType(typeThen)}'`);
                    logError(token.childs[2].loc, `while the 'else' branch returns '${humanReadableType(typeElse)}'`);
                    exit();
                }
                const branchType = typeThen === "never" ? typeElse : typeThen;
                return ["bool", branchType, branchType];
            },
            out: token => {
                console.assert(token.childs.length === 3, "'Either' should have 3 childs");
                const typeThen = getReturnTypeOfAWord(token.childs[1]);
                return typeThen === "never" ? getReturnTypeOfAWord(token.childs[2]) : typeThen;
            },
            simPreludeChild: (simEnv, token, childIndex) => {
                if (childIndex === 0) return true;
                if (childIndex === 1) {
                    token.auxSimValue = stackPop(simEnv);
                    return token.auxSimValue === 1;
                }
                if (childIndex === 2) {
                    return token.auxSimValue === 0;
                }
                logError(token.loc, `'${token.txt}' does have more than 3 child`);
                exit();
            },
            sim: (_simEnv, _token) => { },
            generateChildPreludeAsm: (_ast, n, target) => {
                if (target === "c64") {
                    // no prelude for condition
                    if (n === 0) return [];

                    // prelude for true branch
                    if (n === 1) return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "BNE trueblock@",
                        // "LDA STACKACCESS + 1",
                        // "BNE trueblock@",
                        "JMP elseblock@ ; if all zero",
                        "trueblock@:"
                    ]
                    // prelude for else branch
                    return [
                        "JMP endblock@",
                        "elseblock@:"
                    ];
                }
                if (target === "freebsd") {
                    if (n === 0) return [];

                    // prelude for true branch
                    if (n === 1) return [
                        "pop rax",
                        "cmp rax, 0",
                        "jne trueblock@",
                        "jmp elseblock@",
                        "trueblock@:"
                    ]
                    // prelude for else branch
                    return [
                        "jmp endblock@",
                        "elseblock@:"
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generateAsm: (_token) => [
                "endblock@:",
            ],
        },
        "open_brackets": {
            txt: "[",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: (_token) => []
        },
        "open_ref_brackets": {
            txt: ":[",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: (_token) => []
        },
        "open_lit_brackets": {
            txt: ":[",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: (_token) => []
        },
        "close_brackets": {
            txt: "]",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "postfix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: (_token) => []
        },
        // Transparent group node (structural splice, step 4):
        // the spliced captured expression as one unit. No
        // scope, no context, no code: childs compile/simulate
        // in sequence in the enclosing context and the group
        // value is the last child's value (void when empty or
        // statement-shaped). Priority grouping never crosses
        // it, which is what makes [{e}] redundant.
        "group": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: (token) => getReturnValueByGroup(token),
            generateAsm: (_token) => [],
            sim: (_simEnv, _token) => {
            },
        },
        "block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => {
                // const childNumber = token.childs.length;
                // if (childNumber === 0) return [];
                // //return new Array(childNumber).fill("void");
                // return token.childs.map((child, index) => index === childNumber - 1 ? getReturnTypeOfAWord(child) : "void");
                console.log("should not be called ever!");
                exit();
            },
            out: getReturnValueByBlock,
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (WORD_ADDRESSING_SCHEME === "FIXED") return [];

                if (token.context.parent === undefined) return []; // the global context

                let sizeToRelease = sizeOfContextWithMetadata(token.context, target);
                if (sizeToRelease === 0) return ["; no stack memory to release"];
                if (target === "c64") {
                    return [
                        `; release ${sizeToRelease} on the stack`,
                        "LDA CTX_SP16",
                        "CLC",
                        `ADC #${sizeToRelease}`,
                        "STA CTX_SP16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        `; release ${sizeToRelease} on the stack`,
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${sizeToRelease}`,
                        "mov [ctx_stack_rsp], rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generatePreludeAsm: (token, target) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (WORD_ADDRESSING_SCHEME === "FIXED") return [];
                const context = token.context;
                if (context.parent === undefined) return []; // the global context

                const sizeToReserve = sizeOfContextWithMetadata(context, target);
                if (sizeToReserve === 0) return ["; no stack memory to reserve"];

                const strVariables = Object.entries(context.varsDefinition)
                    .filter(([_name, varDef]) => varDef.type !== "struct")
                    .map(
                        ([name, varDef]) => {
                            if (varDef.type === "value") {
                                const addr = sizeOfContextWithMetadata(context, target) - getWordOffsetAndLevel(token, name, target).offset - 1;
                                return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                            } else if (varDef.type === "function") {
                                return varDef.signatures.map(
                                    sig => {
                                        const addr = sizeOfContextWithMetadata(context, target) - getWordOffsetAndLevel(sig.token, name, target).offset - 1
                                        return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                                    }
                                ).join(", ");
                            }
                        }
                    ).join(", ");


                const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, target);

                if (target === "c64") {
                    const ret: Assembly = sizeOfParentContext > 0 ? [
                        "; save the address of the parent context",
                        "LDA CTX_SP16",
                        "TAY",
                        "CLC",
                        `ADC #${sizeOfParentContext}`,
                        `STA ${CTX_PAGE * 256},Y`,
                    ] : [
                        "; this is the top context pointer is 0",
                        "LDY CTX_SP16",
                        "LDA #0",
                        `STA ${CTX_PAGE * 256},Y`,
                    ]
                    ret.push(...[
                        `; reserve ${sizeToReserve} on the stack for: context metadata, ${strVariables}`,
                        "LDA CTX_SP16",
                        "SEC",
                        `SBC #${sizeToReserve}`,
                        "STA CTX_SP16"
                    ]);
                    return ret;
                }
                if (target === "freebsd") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `sub rax, ${sizeToReserve}`,
                        "mov [ctx_stack_rsp], rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            simPrelude: (simEnv, token) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                const context = token.context;
                if (context.parent === undefined) return; // the global context

                const sizeToReserve = sizeOfContextWithMetadata(context, "sim");
                if (sizeToReserve === 0) return; // no stack memory to reserve

                const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, "sim");

                const addrOfStaticContext = sizeOfParentContext > 0 ? simEnv.ctxStack.length - sizeOfParentContext : 0;
                simEnv.ctxStack.push(addrOfStaticContext);
                for (let i = 0; i < sizeToReserve - 1; i++) {
                    simEnv.ctxStack.push(0);
                }
                //simEnv.ctxStack.length += sizeToReserve - 1;

                // A foreach body: the context is reserved, now the
                // binders get the current index and element copy.
                if (token.parent?.type === "foreach") {
                    foreachSimWriteBinders(simEnv, token.parent);
                }
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) return;
                const sizeToRelease = sizeOfContextWithMetadata(token.context, "sim");
                simEnv.ctxStack.length -= sizeToRelease;

                // when closing a block we need to assign token.functionIndex = undefined for each ref block
                // because their context is closed
                resetRecurFunctionIndex(token);
            }
        },
        "ref_block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => {
                console.log("should not be called ever!");
                exit();
            },
            //out: getReturnValueByBlock,
            //out: () => ["array", "word"],
            out: () => "addr",
            generatePreludeAsm: (token, target) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is the global context, compiler error`);
                    exit();
                }
                // let sizeToReserve = 0;
                // for (const [key, varDef] of Object.entries(token.context.varsDefinition)) {
                //     sizeToReserve += sizeForValueType(varDef.internalType, target);
                // }
                const sizeToReserve = sizeOfContext(token.context, target);
                const strVariables = Object.entries(token.context.varsDefinition)
                    .filter(([_name, varDef]) => varDef.type !== "struct")
                    .map(
                        ([name, varDef]) => {
                            if (varDef.type === "value") {
                                const addr = sizeOfContextWithMetadata(token.context!, target) - getWordOffsetAndLevel(token, name, target).offset - 1;
                                return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                            } else if (varDef.type === "function") {
                                return varDef.signatures.map(
                                    sig => {
                                        const addr = sizeOfContextWithMetadata(token.context!, target) - getWordOffsetAndLevel(sig.token, name, target).offset - 1
                                        return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                                    }
                                ).join(", ");
                            }
                        }
                    ).join(", ");

                if (token.functionIndex === undefined) token.functionIndex = getFunctionIndex();
                const asmFunctionName = getFunctionName(token.functionIndex);
                const asmAfterFunctionName = getAfterFunctionName(token.functionIndex);

                if (target === "c64") {
                    if (WORD_ADDRESSING_SCHEME === "FIXED") {
                        return [
                            `JMP ${asmAfterFunctionName}`,
                            `${asmFunctionName}:`,
                        ];
                    }

                    const asmReserveStackSpace = sizeToReserve === 0 ?
                        ["; no stack memory to reserve"] :
                        [
                            `; reserve ${sizeToReserve} on the stack for: ${strVariables}`,
                            "LDA CTX_SP16",
                            "SEC",
                            `SBC #${sizeToReserve}`,
                            "STA CTX_SP16"
                        ];
                    return [
                        `JMP ${asmAfterFunctionName}`,
                        `${asmFunctionName}:`,
                    ].concat(asmReserveStackSpace);
                }
                if (target === "freebsd") {
                    return [
                        `jmp ${asmAfterFunctionName}`,
                        `${asmFunctionName}:`,
                        `mov [ret_stack_rsp], rsp`,
                        "mov rsp, rax", // data stack was in rax before the call
                    ].concat((sizeToReserve > 0 ? [
                        `mov rbx, [ctx_stack_rsp]`,
                        `sub rbx, ${sizeToReserve}`,
                        "mov [ctx_stack_rsp], rbx",
                    ] : []));
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) return []; // the global context
                if (token.functionIndex === undefined) {
                    logError(token.loc, `'${token.txt}' function index is not defined`);
                    exit();
                }
                const sizeToRelease = sizeOfContextWithMetadata(token.context, target);
                const asmFunctionName = getFunctionName(token.functionIndex);
                const asmAfterFunctionName = getAfterFunctionName(token.functionIndex);

                if (target === "c64") {
                    if (WORD_ADDRESSING_SCHEME === "FIXED") return [
                        `RTS`,
                        `${asmAfterFunctionName}:`,
                        `LDA #<${asmFunctionName}`,
                        "STA STACKACCESS",
                        `LDA #>${asmFunctionName}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                    ];

                    const asmReleaseSpace = sizeToRelease === 0 ? ["; no stack memory to release"] : [
                        `; release ${sizeToRelease} on the stack`,
                        "LDA CTX_SP16",
                        "CLC",
                        `ADC #${sizeToRelease}`,
                        "STA CTX_SP16"
                    ];
                    return asmReleaseSpace.concat([
                        `RTS`,
                        `${asmAfterFunctionName}:`,
                        `LDA #<${asmFunctionName}`,
                        "STA STACKACCESS",
                        `LDA #>${asmFunctionName}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                    ]);
                }
                if (target === "freebsd") {

                    return (sizeToRelease > 0 ? [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${sizeToRelease}`,
                        "mov [ctx_stack_rsp], rax",
                    ] : []).concat([
                        "mov rax, rsp",
                        "mov rsp, [ret_stack_rsp]",
                        "ret",
                        `${asmAfterFunctionName}:`,
                        `push ${asmFunctionName}`
                    ]);
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            simPrelude: (simEnv, token) => {
                // if we are defining the function we don't need to execute anything
                if (token.functionIndex === undefined) return;

                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of ${token.txt} is global ? sim error`);
                    exit();
                }

                // reserve the context stack
                for (let i = 0; i < sizeOfContext(token.context, "sim"); i++) {
                    simEnv.ctxStack.push(0);
                }

                //simEnv.ctxStack.length += sizeOfContext(token.context, "sim");

            },
            simPreludeChild: (_simEnv, token, _childIndex) => {
                // if we are defining the function we don't need to execute anything
                if (token.functionIndex === undefined) return false;
                return true;
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) {
                    logError(token.loc, `'${token.txt}' the context does not have a parent`);
                    exit();
                }
                if (token.functionIndex === undefined) {
                    token.functionIndex = getFunctionIndex();
                    simEnv.dataStack.push(token.functionIndex);
                    simEnv.addresses[token.functionIndex] = token;
                } else {
                    // release the context stack
                    simEnv.ctxStack.length -= sizeOfContextWithMetadata(token.context, "sim");

                    // when closing a block we need to assign token.functionIndex = undefined for each ref block
                    // because their context is closed
                    resetRecurFunctionIndex(token);

                    const retAddress = simEnv.retStack.pop();
                    if (retAddress === undefined) {
                        logError(token.loc, `'${token.txt}' return stack is empty`);
                        exit();
                    }
                    return [retAddress, true];
                }
            }
        },
        "array_block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => [],
            out: () => "addr",
            generatePreludeAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is the global context, compiler error`);
                    exit();
                }
                if (token.childs.length === 0) {
                    logError(token.loc, `'${token.txt}' should have at least one element, cannot determine the type`);
                    exit();
                }

                const elementType = getReturnTypeOfAWord(token.childs[0]);
                for (let i = 1; i < token.childs.length; i++) {
                    const child = token.childs[i];
                    const currentType = getReturnTypeOfAWord(child);
                    if (!areTypesEqual(elementType, currentType)) {
                        logError(child.loc, `'${child.txt}' should be ${humanReadableType(elementType)} but it's a ${humanReadableType(currentType)}`);
                        exit();
                    }
                }

                const arraySize = token.childs.length * sizeOfValueType(token.context, elementType, target, true, 1);
                if (target === "c64") {
                    return [
                        `LDA #${token.childs.length & 255}`,
                        "STA STACKACCESS",
                        `LDA #${(token.childs.length >> 8) & 255}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",

                        `; Array len =${token.childs.length}, element size = ${sizeOfValueType(token.context, elementType, target, true, 1)}, total size = ${arraySize}`,
                        "LDA HEAPTOP",
                        "STA HEAPADD",
                        "STA STACKACCESS",
                        "CLC",
                        `ADC #<${arraySize}`,
                        "STA HEAPTOP",

                        "LDA HEAPTOP + 1",
                        "STA HEAPADD + 1",
                        "STA STACKACCESS + 1",
                        `ADC #>${arraySize}`,
                        "STA HEAPTOP + 1",

                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            simPrelude: (_simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is the global context, compiler error`);
                    exit();
                }

                let elementType;
                for (let i = 0; i < token.childs.length; i++) {
                    const child = token.childs[i];
                    const currentType = getReturnTypeOfAWord(child);
                    if (elementType === undefined) elementType = currentType;
                    if (!areTypesEqual(elementType, currentType)) {
                        logError(child.loc, `'${child.txt}' should be ${humanReadableType(elementType)} but it's a ${humanReadableType(currentType)}`);
                        exit();
                    }
                }
            },
            generateChildPreludeAsm: (ast, childIndex, target) => {
                if (target === "c64") {
                    return [
                        "; save the current heapadd",
                        "LDA HEAPADD",
                        "PHA",
                        "LDA HEAPADD + 1",
                        "PHA"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateChildEpilogueAsm: (ast: Token, childIndex: number, target: Target) => {
                const child = ast.childs[childIndex];
                const elementType = getReturnTypeOfAWord(child);
                const size = sizeOfValueType(child.context!, elementType, target, true, 1);
                if (target === "c64") {
                    return [
                        "PLA",
                        "STA HEAPADD + 1",
                        "PLA",
                        "STA HEAPADD",
                    ].concat(getAsmCtxToHeap(size, target, 0));
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateAsm: () => [],
            sim: (simEnv, token) => {
                if (token.childs.length === 0) {
                    logError(token.loc, `'${token.txt}' should have at least one element, cannot determine the type`);
                    exit();
                }
                // Elements were pushed in source order, so they
                // pop in reverse: store each one at its own index
                // to keep the array in source order, like the
                // classic path. A pair element pops address first,
                // then length. Struct elements are addresses.
                const elementType = getReturnTypeOfAWord(token.childs[0]);
                const componentCount = sizeOfValueType(token.context!, elementType, "sim", true, 1);
                const arrayLen = token.childs.length;
                const startHeapAddress = simEnv.heapTop;
                simEnv.heapTop += arrayLen * componentCount * 8;
                for (let i = arrayLen - 1; i >= 0; i--) {
                    for (let c = 0; c < componentCount; c++) {
                        const value = stackPop(simEnv);
                        storeNumberOnHeap(simEnv, value, startHeapAddress + (i * componentCount + c) * 8);
                    }
                }
                simEnv.dataStack.push(arrayLen);
                simEnv.dataStack.push(startHeapAddress);
            },

        },
        "word_block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => [],
            out: () => ["array", ["word", "any"]],
            generatePreludeAsm: (_token, _target) => {
                console.log(`Using array of words is only available in simulation mode`);
                exit();
            },
            generateChildEpilogueAsm: (_token, _childIndex, _target) => {
                console.log(`Using array of words is only available in simulation mode`);
                exit();
            },
            simPreludeChild: () => {
                return false;
            },
            simPrelude: (_simEnv, _token) => {
            },
            generateAsm: (_token, _target) => {
                console.log(`Using array of words is only available in simulation mode`);
                exit();
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `'${token.txt}' the context is undefined`);
                    exit();
                }

                const arrayLen = token.childs.length;
                const sizeOfTypeInBytes = sizeOfValueType(token.context, ["word", "any"], "sim") * 16;
                const totalSize = arrayLen * sizeOfTypeInBytes;

                const startArray = simEnv.heapTop;
                simEnv.heapTop += totalSize;
                for (let i = 0; i < token.childs.length; i++) {
                    const wordToken = token.childs[i];
                    // Compile-time macro execution materialises
                    // each template token with provenance
                    // segments (step 2): same text, same one
                    // element per template token, so template
                    // length and `at` observability are
                    // unchanged. The simulator as target keeps
                    // the legacy textual form.
                    let tokenSource: string;
                    let metadata: WordMetadata;
                    if (simEnv.compileTimeMacro) {
                        const materialized = materializeTemplateToken(simEnv, wordToken, token.context);
                        tokenSource = materialized.text;
                        metadata = materialized.metadata;
                    } else {
                        const needToInterpolate = getVarNamesInText(wordToken.txt).length > 0;
                        tokenSource = needToInterpolate ? simGetWordValue(simEnv, wordToken, token.context) : tokenToString(wordToken);
                        metadata = needToInterpolate && !wordToken.metadata
                            ? syntheticWordMetadata(simEnv, wordToken)
                            : bornWordMetadata(simEnv, wordToken);
                    }
                    const addr = storeStringOnHeap(simEnv, tokenSource);
                    registerWordMetadata(simEnv, addr, tokenSource.length, metadata);
                    storeNumberOnHeap(simEnv, addr, startArray + i * 16);
                    storeNumberOnHeap(simEnv, tokenSource.length, startArray + i * 16 + 8);
                }
                simEnv.dataStack.push(arrayLen);
                simEnv.dataStack.push(startArray);
            }
        },
        "set_word": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                const valueType = getReturnTypeOfAWord(child);
                if (valueType === undefined) {
                    logError(child.loc, `cannot determine the type of '${child.txt}'`);
                    exit();
                }
                if (valueType === "void") {
                    logError(token.loc, `can't store 'void' values in variables`);
                    exit();
                }
                // never assigned to a variable declared in
                // advance is fine: the trap never returns.
                const varDef = getValueDefinition(token);
                if (varDef.out === "byte") adaptLiteralToByte(child, `the assignment to byte variable '${token.txt}'`);
                return [varDef.out];
            },
            out: () => "void",
            generateAsm: (token, target) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }

                if (varDef.type === "struct") {
                    logError(token.loc, `cannot generate asm for set word for a struct '${varName}', compiler error`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const address = varDef.type === "function" ? token.functionSignature!.address : varDef.address;
                    return getAsmForSetWordFixed(token, address, varDef.internalType, getAsmVarName(token), 0, target);
                }

                if (varDef.global) return getAsmForSetWordGlobal(varDef.internalType, getAsmVarName(token), 0, target);

                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                const ret: Assembly = [];
                const callee = varDef.type === "function" ? token.functionSignature?.token : varDef.token;
                if (callee === undefined) {
                    logError(token.loc, `SET_WORD generateAsm cannot find callee for '${varName}', compiler error`);
                    exit();
                }
                ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, callee, offset, false, target));
                ret.push(...getAsmForSetWordPointedByTOS(varDef.internalType, 0, "NO", target));
                return ret;
            },
            sim: (simEnv, token) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }
                if (varDef.global) return simSetWordGlobal(simEnv, varDef.internalType, getAsmVarName(token));

                //const offset = getWordOffset(token.context, varName, "sim");
                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                return simSetWordLocal(simEnv, varDef.internalType, addressInStack);
            }
        },
        "lit_word": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                const valueType = getReturnTypeOfAWord(child);
                if (valueType === undefined) {
                    logError(child.loc, `cannot determine the type of '${child.txt}'`);
                    exit();
                }
                if (valueType === "void" || valueType === "never") {
                    logError(token.loc, `can't store '${valueType}' values in variables: declare the variable with a type first, then assign`);
                    exit();
                }
                return [valueType];
            },
            out: () => "void",
            generateAsm: (token, target) => {
                if (target !== "c64") {
                    console.log(`target system '${target}' not yet implemented`);
                    exit();
                }

                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `LIT_WORD generateAsm cannot find declaration for '${varName}', compiler error`);
                    exit();
                }

                if (varDef.type === "struct") {
                    logError(token.loc, `cannot generate asm for set word for a struct '${varName}', compiler error`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const address = varDef.type === "function" ? token.functionSignature!.address : varDef.address;
                    return getAsmForSetWordFixed(token, address, varDef.internalType, getAsmVarName(token), 0, target);
                }

                if (varDef.global) return getAsmForSetWordGlobal(varDef.internalType, getAsmVarName(token), 0, target);

                //const offset = getWordOffset(token.context, varName, target);
                //return getAsmForSetWordLocal(varDef.internalType, offset, target);
                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);

                const ret: Assembly = [];
                const callee = varDef.type === "function" ? token.functionSignature?.token : varDef.token;
                if (callee === undefined) {
                    logError(token.loc, `LIT_WORD generateAsm cannot find callee for '${varName}', compiler error`);
                    exit();
                }
                ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, callee, offset, false, target));
                ret.push(...getAsmForSetWordPointedByTOS(varDef.internalType, 0, "NO", target));
                return ret;

            },
            sim: (simEnv, token) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `LIT_WORD sim cannot find declaration for '${varName}', compiler error`);
                    console.log(token.context);
                    exit();
                }

                if (varDef.global) {
                    simSetWordGlobal(simEnv, varDef.internalType, getAsmVarName(token));
                } else {
                    const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                    const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                    simSetWordLocal(simEnv, varDef.internalType, addressInStack);
                }
            },
        },
        "word": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: (token) => {
                const varDef = getWordDefinition(token.context, token.txt);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find definition for function '${token.txt}', compiler error`);
                    exit();
                }

                if (varDef.type === "function") {
                    const signature = findSuitableSignature(token.childs, varDef.signatures);
                    if (signature === undefined) {
                        const strSignatures = varDef.signatures.map(
                            signature => "    " + token.txt + "(" + signature.ins.map(type => humanReadableType(type)).join(", ") + ")"
                        ).join("\n");
                        const actualSignature = token.txt + "(" + token.childs.map(child => humanReadableType(child.out)).join(", ") + ")";
                        logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
                        exit();
                    }
                    return signature.ins;
                }
                return [];
            },
            out: token => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find definition for function '${token.txt}', compiler error`);
                    exit();
                }

                if (varDef.type === "function") {
                    const signature = findSuitableSignature(token.childs, varDef.signatures);
                    if (signature === undefined) {
                        const strSignatures = varDef.signatures.map(
                            signature => signature.ins.map(type => humanReadableType(type)).join(",")
                        ).join("\n");
                        logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}, no one found!`);
                        exit();
                    }
                    return signature.out;
                } else {
                    if (varDef !== undefined) return varDef.out;
                    logError(token.loc, `word '${varName}' not defined`);
                    exit();
                }
            },
            generateAsm: (token, target) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }

                if (varDef.type === "struct") {
                    return [
                        "; no asm for constructor"
                    ];
                }

                const valueType = varDef.type === "function" ? token.functionSignature?.out : token.out;
                const asmVarName = getAsmVarName(token);
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the result type of function '${varName}', compiler error`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const address = varDef.type === "function" ? token.functionSignature!.address : varDef.address;
                    return getAsmForGetWordFixed(token, address, valueType, asmVarName, varDef.type === "function", target);
                }


                if (varDef.global) return getAsmForGetWordGlobal(token, valueType, asmVarName, varDef.type === "function", target);

                //const offset = getWordOffset(token.context, varName, target);
                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                const callee = varDef.type === "function" ? token.functionSignature?.token : varDef.token;
                if (callee === undefined) {
                    logError(token.loc, `cannot determine the callee of the word '${varName}', compiler error`);
                    exit();
                }
                return getAsmForGetWordLocalUsingOffsetAndLevel(valueType, token, callee, varDef.type === "function", offset, target);

                //return getAsmForGetWordLocal(valueType, offset, varDef.type === "function", target);
            },
            sim: (simEnv, token) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }
                // no need to sim struct values ?
                if (varDef.type === "struct") return;

                const valueType = varDef.type === "function" ? token.functionSignature?.out : varDef.out;
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the result type of function '${varName}', compiler error`);
                    exit();
                }

                if (varDef.global) {
                    if (varDef.type === "function") {
                        const addr = simEnv.vars[getAsmVarName(token)];
                        if (addr === undefined) {
                            logError(token.loc, `'${token.txt}' word is undefined`);
                            exit();
                        }
                        const addressIndex = readNumberFromHeap(simEnv, addr);
                        const functionToken = simEnv.addresses[addressIndex];
                        simEnv.retStack.push(token);

                        // before calling the procedure
                        // we push the pointers of the static context
                        const addrOfStaticContext = -1;
                        simEnv.ctxStack.push(addrOfStaticContext);

                        return [functionToken, false];
                    } else {
                        simGetWordGlobal(simEnv, token, valueType, getAsmVarName(token));
                    }

                } else {
                    const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                    if (varDef.type === "function") {
                        const addressIndex = simGetValueFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                        const functionToken = simEnv.addresses[addressIndex];
                        simEnv.retStack.push(token);

                        // before calling the procedure
                        // we push the pointers of the static context
                        const addrOfStaticContext = simGetAddressOfStaticContext(simEnv, token, functionToken);
                        simEnv.ctxStack.push(addrOfStaticContext);
                        return [functionToken, false];
                    } else {
                        const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                        simGetWordLocal(simEnv, token, varDef.internalType, addressInStack);
                    }
                }
            },
            // preprocessTokens: (sequence, _createVocabulary) => {
            //     const varName = sequence[0].txt;
            //     const varDef = getWordDefinition(sequence[0].context, varName);

            //     //if (varDef === undefined || varDef.type !== "function" || !varDef.isMacro) return;
            //     if (varDef?.type === "function" && varDef?.isMacro) {
            //         sequence[0].priority = 1000;

            //         const signature = findSignature(sequence.slice(1), varDef.signatures);
            //         const parameterList = signature?.ins;

            //         if (parameterList === undefined) {
            //             logError(sequence[0].loc, `cannot determine the parameter list of function '${varName}', compiler error`);
            //             exit();
            //         }
            //         for (let i = 0; i < parameterList.length; i++) {
            //             const paramType = parameterList[i];
            //             const token = sequence[1 + i];
            //             if (paramType === "word" && token.type === "word") {
            //                 // try to convert word to word literal
            //                 createLiteralFromToken(token, "word");
            //             } else if (paramType === "word" && (token.type === "literal" && token.internalValueType !== "word")) {
            //                 createLiteralFromToken(token, "word");
            //                 token.txt = token.sourceTxt;
            //             } else if (areTypesEqual(paramType, ["array", "word"]) && token.type === "block") {
            //                 token.type = "word_block";
            //             }
            //         }
            //     }
            // }
        },
        "while": {
            txt: "while",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["bool", "void"],
            out: () => "void",
            simPreludeChild: (simEnv, token, childIndex) => {
                if (childIndex === 1) {
                    token.auxSimValue = stackPop(simEnv);
                    return token.auxSimValue === 1;
                } else {
                    return true;
                }
            },
            sim: (_simEnv, token) => {
                // if the condition is true, must repeat the while
                if (token.auxSimValue === 1) {
                    return [token, false];
                }
            },
            generateChildPreludeAsm: (_ast, n, target) => {
                if (target === "c64") {
                    // prelude for the true branch
                    if (n === 0) {
                        return [
                            "startloop@:"
                        ];
                    } else {
                        return [
                            "JSR POP16",
                            "LDA STACKACCESS",
                            "BNE trueblock@",
                            // "LDA STACKACCESS + 1",
                            // "BNE trueblock@",
                            "JMP endblock@ ; if all zero",
                            "trueblock@:",
                        ];
                    }
                }
                if (target === "freebsd") {
                    // prelude for the true branch
                    if (n === 0) {
                        return [
                            "startloop@:"
                        ];
                    } else {
                        return [
                            "pop rax",
                            "cmp rax, 0",
                            "jne trueblock@",
                            "jmp endblock@",
                            "trueblock@:",
                        ];
                    }
                }

            },
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "JMP startloop@",
                        "endblock@:",
                    ]
                }
                if (target === "freebsd") {
                    return [
                        "jmp startloop@",
                        "endblock@:",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
            ,
        },
        "foreach": {
            txt: "foreach",
            expectedArity: 4,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 4);
                const info = token.foreachInfo;
                if (info === undefined) {
                    logError(token.loc, `foreach was not preprocessed, compiler error`);
                    exit();
                }
                return [info.iterableType,
                    getReturnTypeOfAWord(token.childs[1]),
                    getReturnTypeOfAWord(token.childs[2]),
                    "void"];
            },
            out: () => "void",
            preprocessTokens: (ast, vocabulary) => {
                preprocessForeach(ast, vocabulary);
            },
            // Code generation is intercepted in compile() by
            // compileForeach(), which needs to compile the body
            // child itself between the scan test and the advance.
            generateAsm: (token, target) => {
                logError(token.loc, `foreach is not implemented for target '${target}' yet`);
                exit();
            },
            simPreludeChild: (simEnv, token, childIndex) => {
                const info = token.foreachInfo!;
                if (childIndex === 1 || childIndex === 2) return false; // binders are not executed
                if (childIndex === 0) {
                    // The iterable is evaluated once, on entry.
                    return foreachSimHiddenGet(simEnv, token, info.startedName) === 0;
                }
                // Body: on entry, snapshot address and length from
                // the pair the iterable pushed; then run the body
                // only while the cursor is before the end.
                if (foreachSimHiddenGet(simEnv, token, info.startedName) === 0) {
                    const address = stackPop(simEnv);
                    const length = stackPop(simEnv);
                    foreachSimHiddenSet(simEnv, token, info.cursorName, address);
                    foreachSimHiddenSet(simEnv, token, info.endName,
                        address + length * foreachSimElementSize(token, info));
                    foreachSimHiddenSet(simEnv, token, info.hiddenIndexName, 0);
                    foreachSimHiddenSet(simEnv, token, info.startedName, 1);
                }
                const cursor = foreachSimHiddenGet(simEnv, token, info.cursorName);
                const end = foreachSimHiddenGet(simEnv, token, info.endName);
                if (cursor >= end) {
                    foreachSimHiddenSet(simEnv, token, info.startedName, 0);
                    return false;
                }
                return true;
            },
            sim: (simEnv, token) => {
                const info = token.foreachInfo!;
                if (foreachSimHiddenGet(simEnv, token, info.startedName) === 0) return;
                foreachSimHiddenSet(simEnv, token, info.cursorName,
                    foreachSimHiddenGet(simEnv, token, info.cursorName) + foreachSimElementSize(token, info));
                foreachSimHiddenSet(simEnv, token, info.hiddenIndexName,
                    foreachSimHiddenGet(simEnv, token, info.hiddenIndexName) + 1);
                return [token, false];
            },
        },
        "poke": {
            txt: "poke",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["number", "byte"],
            out: () => "void",
            generateAsm: (_token) => [
                "JSR POP16",
                "LDY STACKACCESS",
                "JSR POP16",
                "TYA",
                "LDY #0",
                "STA (STACKACCESS),Y"
            ],
            sim: (simEnv, _token) => {
                const value = stackPop(simEnv);
                const addr = stackPop(simEnv);
                if (addr >= 0 && addr < SIM_MEMORY_MAX) ensureSimMemory(simEnv, addr + 1);
                simEnv.memory[addr] = value;
            },
        },
        "peek": {
            txt: "peek",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["number"],
            out: () => "byte",
            sim: (simEnv, _token) => {
                const addr = stackPop(simEnv);
                if (addr >= 0 && addr < SIM_MEMORY_MAX) ensureSimMemory(simEnv, addr + 1);
                simEnv.dataStack.push(simEnv.memory[addr]);
            },
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "JSR POP16",
                        "LDY #0",
                        "LDA (STACKACCESS),Y",
                        "STA STACKACCESS",
                        "STY STACKACCESS+1",
                        "JSR PUSH16"
                    ]
                } else {
                    return [
                        "pop rbx",
                        "mov rax, [rbx]",
                        "push rax"
                    ]
                }
            }
        },
        "cast_byte": {
            txt: "!<",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const type = getReturnTypeOfAWord(token.childs[0]);
                if (!(type === "number" || type === "byte" || type === "bool")) {
                    logError(token.childs[0].loc, `expected Number, Byte or Boolean, but '${token.childs[0].txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: () => "byte",
            generateAsm: (_token, target) => {
                // The byte value is the low byte zero-extended:
                // clear what sits above it, so a following !n
                // or print sees 44 for 300 !<, not 300.
                if (target === "c64") {
                    return [
                        "LDX SP16",
                        "LDA #0",
                        "STA STACKBASE + 2,X",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "and rax, 0xff",
                        "push rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(wrapByte(stackPop(simEnv)));
            },
        },
        "cast_number": {
            txt: "!n",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: () => ["byte"],
            out: () => "number",
            generateAsm: () => [],
            sim: () => { }
        },
        "cast_string": {
            txt: "!str",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "record" || valueType === "void" || (valueType instanceof Array && (valueType[0] === "array" || valueType[0] === "addr" || valueType[0] === "usertype"))) {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                return [valueType];
            },
            out: () => "string",
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return [];
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                if (target === "c64") {
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR NUM2STR",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR BOOL2STR",
                        ]
                    }
                }
                if (target === "freebsd") {
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR num2str",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR bool2str",
                        ]
                    }
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return;
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }

                const value = stackPop(simEnv);
                if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                    const str = String(value);
                    simEnv.dataStack.push(str.length);
                    const addr = storeStringOnHeap(simEnv, str);
                    registerWordMetadata(simEnv, addr, str.length, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(addr);
                } else {
                    simEnv.dataStack.push(value === 1 ? "Y".charCodeAt(0) : "N".charCodeAt(0));
                }
            }
        },
        "cast_word": {
            txt: "!word",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                return [valueType];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                return ["word", valueType];
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return [];
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                if (target === "c64") {
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR NUM2STR",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR BOOL2STR",
                        ]
                    }
                }
                if (target === "freebsd") {
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR num2str",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR bool2str",
                        ]
                    }
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string") {
                    // A word built from a string is synthetic
                    // at the macro call site, even when the
                    // string is a literal in the macro body.
                    if (simEnv.compileTimeMacro) {
                        const addr = simEnv.dataStack.at(-1)!;
                        const len = simEnv.dataStack.at(-2)!;
                        registerWordMetadata(simEnv, addr, len, syntheticWordMetadata(simEnv, token));
                    }
                    return;
                }
                if (valueType instanceof Array && valueType[0] === "word") return;
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }

                const value = stackPop(simEnv);
                if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                    const str = String(value);
                    simEnv.dataStack.push(str.length);
                    const addr = storeStringOnHeap(simEnv, str);
                    registerWordMetadata(simEnv, addr, str.length, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(addr);
                } else {
                    simEnv.dataStack.push(value === 1 ? "Y".charCodeAt(0) : "N".charCodeAt(0));
                }
            }
        },
        "cast_bool": {
            txt: "!bool",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const type = getReturnTypeOfAWord(token.childs[0]);
                if (!(type === "number" || type === "byte" || type === "bool")) {
                    logError(token.childs[0].loc, `expected Number, Byte or Boolean, but '${token.childs[0].txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: () => "bool",
            generateAsm: () => [],
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(stackPop(simEnv) !== 0 ? 1 : 0);
            },
        },
        "number": {
            txt: "Number",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "number",
            generateAsm: _token => {
                return []
            },
            sim: (_simEnv, _token) => { }
        },
        "word_type": {
            txt: "Word",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                if (!isTypeToken(child)) {
                    logError(child.loc, `'${child.txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (childType?.[0] === "word" && childType?.[1] === "any") {
                    return ["word", "any"];
                } else {
                    return ["word", getReturnTypeOfAWord(token.childs[0])];
                }

            },
            generateAsm: _token => {
                return []
            },
            sim: () => { }
        },
        "string": {
            txt: "String",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "string",
            generateAsm: () => [],
            sim: () => { }
        },
        "byte": {
            txt: "Byte",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "byte",
            generateAsm: () => [],
            sim: () => { }
        },
        "bool": {
            txt: "Bool",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "bool",
            generateAsm: () => [],
            sim: () => { }
        },
        "addr": {
            txt: "!addr",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const childReturnType = getReturnTypeOfAWord(token.childs[0]);
                //if (childReturnType === "word" || childReturnType === "void") {
                if (childReturnType === "void") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' cannot get the address of ${humanReadableType(childReturnType)}`);
                    exit();
                }
                return [childReturnType];
            },
            out: () => "number",
            generateChildPreludeAsm: (token) => {
                assertChildNumber(token, 1);
                const tokenVar = token.childs[0];
                if (tokenVar.type === "word" && tokenVar.childs.length === 0) {
                    const varName = tokenVar.txt;
                    const varDef = getWordDefinition(tokenVar.context, varName);
                    if (varDef?.type === "value") {
                        return undefined;
                    }
                }
                return [];
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const tokenVar = token.childs[0];

                // the child token is not executed
                if (tokenVar.type === "word" && tokenVar.childs.length === 0) {
                    const varName = tokenVar.txt;
                    const varDef = getWordDefinition(token.context, varName);
                    if (varDef?.type === "value") {
                        return getAsmAddressOfWord(tokenVar, varDef, varName, target);
                    }
                }

                // we have the value on the stack
                return getAsmAddressOfLiteral(token.context!, getReturnTypeOfAWord(tokenVar), target);

            },
            sim: (simEnv, token) => {
                const childReturnType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof childReturnType === "string" && (childReturnType !== "string" && childReturnType[0] !== "word")) {
                    logError(token.childs[0].loc, `the return type of '${token.childs[0].txt}' is ${humanReadableType(token.childs[0].out)} but it should be a struct type or a string`);
                    exit();
                }
                if (childReturnType === "string" || childReturnType[0] === "array" || childReturnType[0] === "word") {
                    const addr = stackPop(simEnv);
                    stackPop(simEnv); // get rif of the len
                    simEnv.dataStack.push(addr);
                }
            }
        },
        "str_join": {
            txt: ".",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 2);
                const childType1 = getReturnTypeOfAWord(token.childs[0]);
                const childType2 = getReturnTypeOfAWord(token.childs[1]);
                if (childType1 !== "string" && !(childType1 instanceof Array && childType1[0] === "word")) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be a word or a string, but it's '${humanReadableType(childType1)}'`);
                    exit();
                }
                if (childType2 !== "string" && !(childType2 instanceof Array && childType2[0] === "word")) {
                    logError(token.childs[1].loc, `'${token.childs[1].txt}' should be a word or a string, but it's '${humanReadableType(childType2)}'`);
                    exit();
                }
                return [childType1, childType2];
            },
            out: () => "string",
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return [
                        "LDA HEAPTOP",
                        "STA HEAPSAVE",
                        "LDA HEAPTOP + 1",
                        "STA HEAPSAVE + 1",
                        "LDX SP16",

                        // start of first string in AUX
                        "LDA STACKBASE + 5,X",
                        "STA AUX",
                        "LDA STACKBASE + 6,X",
                        "STA AUX + 1",

                        // DESTINATION
                        "LDA HEAPTOP",
                        "STA STACKACCESS",
                        "LDA HEAPTOP + 1",
                        "STA STACKACCESS + 1",

                        // LEN first string (and save first len)
                        "LDA STACKBASE + 7,X",
                        "STA HEAPSAVE + 2",
                        "STA LEN",
                        "LDA STACKBASE + 8,X",
                        "STA HEAPSAVE + 3",
                        "STA LEN + 1",

                        "JSR COPYMEM2",

                        "LDX SP16",
                        // start of second string in AUX
                        "LDA STACKBASE + 1,X",
                        "STA AUX",
                        "LDA STACKBASE + 2,X",
                        "STA AUX+1",

                        // DESTINATION OF SECOND STRING
                        "CLC",
                        "LDA HEAPTOP",
                        "ADC LEN",
                        "STA STACKACCESS",
                        "LDA HEAPTOP + 1",
                        "ADC LEN + 1",
                        "STA STACKACCESS + 1",

                        // LEN second string ( and save total len )
                        "LDA STACKBASE + 3,X",
                        "STA LEN",
                        "CLC",
                        "ADC HEAPSAVE + 2",
                        "STA HEAPSAVE + 2",
                        "LDA STACKBASE + 4,X",
                        "STA LEN+1",
                        "ADC HEAPSAVE + 3",
                        "STA HEAPSAVE + 3",

                        "JSR COPYMEM2",

                        // POP 8 BYTE
                        "CLC",
                        "LDA SP16",
                        "ADC #8",
                        "STA SP16",

                        // len on the stack
                        "LDA HEAPSAVE + 2",
                        "STA STACKACCESS",
                        "LDA HEAPSAVE + 3",
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",

                        // ADDRESS
                        "LDA HEAPSAVE",
                        "STA STACKACCESS",
                        "LDA HEAPSAVE+1",
                        "STA STACKACCESS+1",
                        "JSR PUSH16",

                        // ADJUST HEAPTOP
                        "LDA HEAPSAVE",
                        "CLC",
                        "ADC HEAPSAVE + 2",
                        "STA HEAPTOP",
                        "LDA HEAPSAVE + 1",
                        "ADC HEAPSAVE + 3",
                        "STA HEAPTOP + 1",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop r8", // add2
                        "pop r9", // len2
                        "pop r10", // add1
                        "pop r11", // len1
                        "mov rax, r9",
                        "add rax, r11",
                        "call allocate",
                        "mov rsi, r10",
                        "mov rdi, rbx",
                        "mov rcx, r11",
                        "rep movsb",
                        "mov rsi, r8",
                        "mov rcx, r9",
                        "rep movsb",
                        "push rax",
                        "push rbx",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, token) => {
                const addr2 = stackPop(simEnv);
                const len2 = stackPop(simEnv);
                const addr1 = stackPop(simEnv);
                const len1 = stackPop(simEnv);
                // if the two strings are adjacent then simply returns the address of the first and the sum of the lenghts
                if (addr2 === addr1 + len1) {
                    simEnv.dataStack.push(len1 + len2);
                    simEnv.dataStack.push(addr1);
                } else if (addr1 + len1 === simEnv.heapTop) {
                    // Extend the first operand in place, copying
                    // the second string's bytes directly instead
                    // of round-tripping through a JS string.
                    ensureSimMemory(simEnv, simEnv.heapTop + Math.max(len2, 1));
                    simEnv.memory.copyWithin(simEnv.heapTop, addr2, addr2 + len2);
                    simEnv.heapTop += Math.max(len2, 1);
                    simEnv.dataStack.push(len1 + len2);
                    simEnv.dataStack.push(addr1);
                } else {
                    const addr = simEnv.heapTop;
                    ensureSimMemory(simEnv, addr + Math.max(len1 + len2, 1));
                    simEnv.memory.copyWithin(addr, addr1, addr1 + len1);
                    simEnv.memory.copyWithin(addr + len1, addr2, addr2 + len2);
                    simEnv.heapTop = addr + Math.max(len1 + len2, 1);
                    simEnv.dataStack.push(len1 + len2);
                    simEnv.dataStack.push(addr);
                }
                // Concatenation result is synthetic even when it
                // extends the first operand in place: the
                // (address, length) key keeps the original
                // operand's provenance untouched.
                registerWordMetadata(simEnv, simEnv.dataStack.at(-1)!, len1 + len2,
                    syntheticWordMetadata(simEnv, token));
            }
        },
        "stack": {
            txt: "stack",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, [["token", "literal"]]);
                return ["number"];
            },
            out: () => "number",
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(simEnv.dataStack.length);
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, [["token", "literal"]]);
                if (target === "c64") {
                    const what = parseInt(token.childs[0].txt, 10);
                    if (what === 0) {
                        // stack
                        return [
                            "LDA SP16",
                            "STA STACKACCESS",
                            "LDA #3",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",
                        ];
                    } else if (what === 1) {
                        // context stack
                        return [
                            "LDA CTX_SP16",
                            "STA STACKACCESS",
                            "LDA #3",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",
                        ];
                    } else if (what === 2) {
                        // heap start
                        return [
                            "LDA #<HEAPSTART",
                            "STA STACKACCESS",
                            "LDA #>HEAPSTART",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",
                        ];
                    } else if (what === 3) {
                        // heap top
                        return [
                            "; push heap top",
                            "LDA HEAPTOP",
                            "STA STACKACCESS",
                            "LDA HEAPTOP+1",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",
                        ];
                    }

                }
                if (target === "freebsd") {
                    return [
                        // "push rsp"
                        "push qword [ret_stack_rsp]"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateChildPreludeAsm: () => undefined
        },
        "lenght": {
            txt: "#",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || childType?.[0] === "word" || (childType instanceof Array && childType[0] === "array"))) {
                    logError(token.loc, `'${token.txt}' length expects a string or an array`);
                    exit();
                }
                return [childType];
            },
            out: () => "number",
            generateAsm: (_token, target) => {
                if (target === "c64") {
                    return ["JSR POP16"];
                }
                if (target === "freebsd") {
                    return ["pop rax"];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, _token) => {
                stackPop(simEnv);
            }
        },
        "prog": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: token => {
                if (token.childs.length === 0) return "void";
                const lastChild = token.childs[token.childs.length - 1];
                const valueType = getReturnTypeOfAWord(lastChild);
                if (valueType === undefined) {
                    logError(lastChild.loc, `cannot determine the type of '${lastChild.txt}'`);
                    exit();
                }
                return valueType;
            },
            generateAsm: (token, target) => {
                if (target === "c64") {
                    const lib = [
                        "END_PRG:",
                        "JMP END_PRG",
                        ...zpSpillSlotDefinitions,
                        "BCD DS 3 ; USED IN BIN TO BCD",
                        "ASCIIBCD DS 6; USED IN NUM TO STR",
                        "HEAPSAVE DS 4 ; USED IN COPYSTRING",
                        "AUXMUL DS 2",
                        //"HEAPTOP DS 2",
                        "TEST_UPPER_BIT: BYTE $80",
                        // Zero-page EQU definitions live in the prelude
                        // (ZP_EQU_DEFINITIONS), before first use.

                        // FROM AUX
                        // TO STACKACCESS
                        // LEN
                        "COPYMEM2:",
                        "LDY #0",
                        "LDX LEN+1",
                        "BEQ REMAINING_BYTES",
                        "COPY_PAGES:",
                        "LDA (AUX),Y",
                        "STA (STACKACCESS),Y",
                        "INY",
                        "BNE COPY_PAGES",
                        "INC AUX+1",
                        "INC STACKACCESS+1",
                        "DEX",
                        "BNE COPY_PAGES",
                        "REMAINING_BYTES:",
                        "LDX LEN",
                        "BEQ END_COPYMEM2",
                        "LOOP_BYTES:",
                        "LDA (AUX),Y",
                        "STA (STACKACCESS),Y",
                        "INY",
                        "DEX",
                        "BNE LOOP_BYTES",
                        "END_COPYMEM2:",
                        "RTS",

                        "PRINT_STRING:",
                        "JSR POP16",
                        "LDX SP16",
                        "LDA STACKBASE + 1,X; SIZEL",
                        "STA AUX",
                        "LDA STACKBASE + 2,X; SIZEH",
                        "STA AUX + 1",
                        "INX",
                        "INX",
                        "STX SP16",
                        "LDY #0",
                        "LDX AUX + 1",
                        "BEQ MD2",
                        "MD1:",
                        "LDA (STACKACCESS),Y",
                        "JSR EMIT",
                        "INY",
                        "BNE MD1",
                        "INC STACKACCESS+1",
                        "DEX",
                        "BNE MD1",
                        "MD2:",
                        "LDX AUX",
                        "BEQ EXIT_PRINT_STR",
                        "MD3:",
                        "LDA (STACKACCESS),Y",
                        "JSR EMIT",
                        "INY",
                        "DEX",
                        "BNE MD3",
                        "EXIT_PRINT_STR:",
                        "RTS",


                        // "TAX; NOW IN X WE HAVE THE LO BYTE OF LEN IN STACKBASE + 1 THE HI BYTE",
                        // "CHECK_LEN:",
                        // "BNE CONTINUE_LOOP",
                        // "CMP STACKBASE + 1",
                        // "BEQ EXIT_PRINT_STR",
                        // "CONTINUE_LOOP:",
                        // "LDY #0",
                        // "LOOP_PRINT_STRING:",
                        // "LDA (STACKACCESS),Y",
                        // "JSR EMIT",
                        // "INY",
                        // "DEX",
                        // "BNE LOOP_PRINT_STRING",
                        // "EXIT_PRINT_STR:",
                        // "RTS",

                        "; stack.a65 from https://github.com/dourish/mitemon/blob/master/stack.a65",
                        "INITSTACK:",
                        "LDX #$FF",
                        "STX SP16",
                        "RTS",

                        "PUSH16:",
                        "LDX SP16",
                        "LDA STACKACCESS + 1",
                        "STA STACKBASE,X",
                        "DEX",
                        "LDA STACKACCESS",
                        "STA STACKBASE,X",
                        "DEX",
                        "STX SP16",
                        "RTS",

                        "POP16:",
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKACCESS",
                        "INX",
                        "LDA STACKBASE + 1,X",
                        "STA STACKACCESS + 1",
                        "INX",
                        "STX SP16",
                        "RTS",

                        "DUP16:",
                        "LDX SP16",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE,X",
                        "DEX",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE,X",
                        "DEX",
                        "STX SP16",
                        "RTS",

                        "SWAP16:",
                        "LDX SP16",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE,X",
                        "DEX",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE,X",
                        "DEX",
                        "LDA STACKBASE + 5,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 6,X",
                        "STA STACKBASE + 4,X",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 5,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 6,X",
                        "RTS",

                        "ADD16:",
                        "LDX SP16",
                        "CLC",
                        "LDA STACKBASE + 1,X;",
                        "ADC STACKBASE + 3,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "ADC STACKBASE + 4,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                        "RTS",

                        "SUB16:",
                        "LDX SP16",
                        "SEC",
                        "LDA STACKBASE + 3,X",
                        "SBC STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 4,X",
                        "SBC STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                        "RTS",

                        // CTX_STACK
                        "CTX_INITSTACK:",
                        "LDX #$FF",
                        "STX CTX_SP16",
                        "RTS",

                        //SCREEN
                        "CLS:",
                        "LDX #4",
                        "STX CURSOR+1",
                        "LDX #0",
                        "STX CURX",
                        "STX CURY",
                        "STX CURSOR",
                        "LDA #$20",
                        "LOOP_CLS:",
                        "STA $0400,X", // write 4 bytes per loop
                        "STA $04FA,X",
                        "STA $05F4,X",
                        "STA $06EE,X",
                        "INX",
                        "CPX #$FA",
                        "BNE LOOP_CLS",
                        "RTS",

                        "EMIT:",
                        "STX SAVE_X",
                        "STY SAVE_Y",
                        "CMP #13",
                        "BNE EMIT_IS_CLS",
                        "SEC",
                        "LDA #40",
                        "SBC CURX",
                        "CLC",
                        "ADC CURSOR",
                        "BCC EMIT_NO_CARRY_ON_NL",
                        "INC CURSOR+1",
                        "EMIT_NO_CARRY_ON_NL:",
                        "STA CURSOR",
                        "JMP NEW_LINE",
                        "EMIT_IS_CLS:",
                        "CMP #147",
                        "BEQ CLS",
                        "LDY #0",
                        "CMP #$20",
                        "BCC DDREV",
                        "CMP #$60",
                        "BCC DD1",
                        "CMP #$80",
                        "BCC DD2",
                        "CMP #$A0",
                        "BCC DD3",
                        "CMP #$C0",
                        "BCC DD4",
                        "CMP #$FF",
                        "BCC DDREV",
                        "LDA #$7E",
                        "BNE DDEND",
                        "DD2:",
                        "AND #$5F",
                        "BNE DDEND",
                        "DD3:",
                        "ORA #$40",
                        "BNE DDEND",
                        "DD4:",
                        "EOR #$C0",
                        "BNE DDEND",
                        "DD1:",
                        "AND #$3F",
                        "BPL DDEND",
                        "DDREV:",
                        "EOR #$80",
                        "DDEND:",
                        "STA (CURSOR),Y",
                        "INC CURSOR",
                        "BNE EMIT_NO_CARRY",
                        "INC CURSOR+1",
                        "EMIT_NO_CARRY:",
                        "INC CURX",
                        "LDA #40",
                        "CMP CURX",
                        "BNE EMIT_EXIT",
                        "NEW_LINE:",
                        "LDA #0",
                        "STA CURX",
                        "INC CURY",
                        "LDX #25",
                        "CPX CURY",
                        "BNE EMIT_EXIT",
                        "DEX",
                        "TXA",
                        "STA CURY",
                        "LDA #$C0",
                        "STA CURSOR",
                        "LDA #$07",
                        "STA CURSOR+1",
                        "JSR SCROLL_UP",
                        "EMIT_EXIT:",
                        "LDX SAVE_X",
                        "LDY SAVE_Y",
                        "RTS",

                        "BINBCD16: SED",
                        "LDA #0",
                        "STA BCD + 0",
                        "STA BCD + 1",
                        "STA BCD + 2",
                        "LDX #16",
                        "CNVBIT: ASL STACKACCESS + 0",
                        "ROL STACKACCESS + 1",
                        "LDA BCD + 0",
                        "ADC BCD + 0",
                        "STA BCD + 0",
                        "LDA BCD + 1",
                        "ADC BCD + 1",
                        "STA BCD + 1",
                        "LDA BCD + 2",
                        "ADC BCD + 2",
                        "STA BCD + 2",
                        "DEX",
                        "BNE CNVBIT",
                        "CLD",
                        "RTS",

                        "PRINT_INT:",
                        "LDY #0",
                        "JSR BINBCD16",
                        "LDA BCD+2",
                        "AND #$0F",
                        "BEQ DIGIT2",
                        "TAY",
                        "CLC",
                        "ADC #$30",
                        "JSR EMIT",

                        "DIGIT2:",
                        "LDA BCD+1",
                        "LSR",
                        "LSR",
                        "LSR",
                        "LSR",
                        "BNE DO_DIGIT_2",
                        "CPY #00",
                        "BEQ DIGIT_3",
                        "DO_DIGIT_2:",
                        "LDY #1",
                        "CLC",
                        "ADC #$30",
                        "JSR EMIT",

                        "DIGIT_3:",
                        "LDA BCD+1",
                        "AND #$0F",
                        "BNE DO_DIGIT_3",
                        "CPY #00",
                        "BEQ DIGIT_4",
                        "DO_DIGIT_3:",
                        "LDY #1",
                        "CLC",
                        "ADC #$30",
                        "JSR EMIT",

                        "DIGIT_4:",
                        "LDA BCD+0",
                        "LSR",
                        "LSR",
                        "LSR",
                        "LSR",
                        "BNE DO_DIGIT_4",
                        "CPY #00",
                        "BEQ DIGIT_5",
                        "DO_DIGIT_4:",
                        "CLC",
                        "ADC #$30",
                        "JSR EMIT",

                        "DIGIT_5:",
                        "LDA BCD+0",
                        "AND #$0F",
                        "CLC",
                        "ADC #$30",
                        "JSR EMIT",
                        "RTS",

                        "BOOL2STR:",
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "BNE B2S_true",
                        "LDA #78 ; 'N'",
                        "JMP B2S_memo",
                        "B2S_true:",
                        "LDA #89 ; 'Y'",

                        "B2S_memo:",
                        "LDY #0",
                        "STA (HEAPTOP),Y",
                        "LDA #1",
                        "STA STACKACCESS",
                        "LDA #0",
                        "STA STACKACCESS+1",
                        "JSR PUSH16",               // push len

                        "CLC",
                        "LDA HEAPTOP",
                        "STA STACKACCESS",
                        "ADC #1",
                        "STA HEAPTOP",
                        "LDA HEAPTOP+1",
                        "STA STACKACCESS+1",
                        "ADC #0",
                        "STA HEAPTOP+1",
                        "JSR PUSH16",               // push addr
                        "RTS",

                        "NUM2STR:",
                        "JSR POP16",
                        "LDY #0",
                        "JSR BINBCD16",
                        "LDA BCD+2",
                        "AND #$0F",
                        "BEQ N2S_DIGIT2",
                        "CLC",
                        "ADC #$30",
                        "STA ASCIIBCD,Y",
                        "INY",

                        "N2S_DIGIT2:",
                        "LDA BCD+1",
                        "LSR",
                        "LSR",
                        "LSR",
                        "LSR",
                        "BNE N2S_DO_DIGIT_2",
                        "CPY #00",
                        "BEQ N2S_DIGIT_3",
                        "N2S_DO_DIGIT_2:",
                        "CLC",
                        "ADC #$30",
                        "STA ASCIIBCD,Y",
                        "INY",

                        "N2S_DIGIT_3:",
                        "LDA BCD+1",
                        "AND #$0F",
                        "BNE N2S_DO_DIGIT_3",
                        "CPY #00",
                        "BEQ N2S_DIGIT_4",
                        "N2S_DO_DIGIT_3:",
                        "CLC",
                        "ADC #$30",
                        "STA ASCIIBCD,Y",
                        "INY",

                        "N2S_DIGIT_4:",
                        "LDA BCD+0",
                        "LSR",
                        "LSR",
                        "LSR",
                        "LSR",
                        "BNE N2S_DO_DIGIT_4",
                        "CPY #00",
                        "BEQ N2S_DIGIT_5",
                        "N2S_DO_DIGIT_4:",
                        "CLC",
                        "ADC #$30",
                        "STA ASCIIBCD,Y",
                        "INY",

                        "N2S_DIGIT_5:",
                        "LDA BCD+0",
                        "AND #$0F",
                        "CLC",
                        "ADC #$30",
                        "STA ASCIIBCD,Y",
                        "INY",
                        "STY STACKACCESS",
                        "LDA #0",
                        "STA STACKACCESS+1",
                        "JSR PUSH16",           // push len

                        // copy source ASCIIBCD in AUX, length in LEN
                        // (Y still holds the digit count: PUSH16
                        // preserves it), destination in STACKACCESS
                        // for COPYMEM2. No self-modifying code: the
                        // generated code stays ROM-able.
                        "LDA #<ASCIIBCD",
                        "STA AUX",
                        "LDA #>ASCIIBCD",
                        "STA AUX + 1",
                        "STY LEN",
                        "LDA #0",
                        "STA LEN + 1",

                        // DESTINATION
                        "LDA HEAPTOP",
                        "STA STACKACCESS",
                        "LDA HEAPTOP + 1",
                        "STA STACKACCESS+1",
                        "JSR PUSH16",           // push addr

                        "CLC",
                        "TYA",
                        "ADC HEAPTOP",
                        "STA HEAPTOP",
                        "LDA HEAPTOP+1",
                        "ADC #0",
                        "STA HEAPTOP+1",

                        "JSR COPYMEM2",
                        "RTS",

                        "MUL16:",
                        "LDX SP16",
                        "LDA STACKBASE + 3,X",  // Get the multiplicand and",
                        "STA AUXMUL",           // put it in the scratchpad.",
                        "LDA STACKBASE + 4,X",
                        "STA AUXMUL + 1",
                        "PHA",
                        "LDA #0",
                        "STA STACKBASE + 3,X",  // Zero - out the original multiplicand area",
                        "STA STACKBASE + 4,X",
                        "PLA",
                        "LDY #$10",             // We'll loop 16 times
                        "shift_loop:",
                        "ASL STACKBASE + 3,X",  // Shift the entire 32 bits over one bit position
                        "ROL STACKBASE + 4,X",
                        "ROL STACKBASE + 1,X",
                        "ROL STACKBASE + 2,X",
                        "BCC skip_add",          // Skip the adding -in to the result if the high bit shifted out was 0
                        "CLC",                   // Else, add multiplier to intermediate result
                        "LDA AUXMUL",
                        "ADC STACKBASE + 3,X",
                        "STA STACKBASE + 3,X",
                        "LDA AUXMUL + 1",
                        "ADC STACKBASE + 4,X",
                        "STA STACKBASE + 4,X",
                        "LDA #0",
                        "ADC STACKBASE + 1,X",
                        "STA STACKBASE + 1,X",
                        "skip_add:",
                        "DEY",                      // If we haven't done 16 iterations yet
                        "BNE shift_loop",           // then go around again
                        "INX",
                        "INX",
                        "STX SP16",
                        "RTS",

                        "DIV16WITHMOD:",
                        "LDX SP16",
                        // ADD TWO SPACES ON STACK
                        "DEX",
                        "DEX",

                        // REMAINDER        STACKBASE + 1,X
                        // REMAINDER + 1    STACKBASE + 2,X
                        // DIVISOR          STACKBASE + 3,X
                        // DIVISOR + 1      STACKBASE + 4,X
                        // DIVIDEND         STACKBASE + 5,X
                        // DIVIDEND + 1     STACKBASE + 6,X
                        // RESULT           STACKBASE + 5,X (the same as dividend)
                        // RESULT + 1       STACKBASE + 6,X

                        "LDA #0",	                    // PRESET REMAINDER TO 0
                        "STA STACKBASE + 1,X",
                        "STA STACKBASE + 2,X",
                        "LDY #16",                      // REPEAT FOR EACH BIT: ...

                        "DIV16WITHMOD_DIVLOOP:",
                        "ASL STACKBASE + 5,X",	        // DIVIDEND LB & HB * 2, MSB -> CARRY
                        "ROL STACKBASE + 6,X",
                        "ROL STACKBASE + 1,X",          // REMAINDER LB & HB * 2 + MSB FROM CARRY
                        "ROL STACKBASE + 2,X",
                        "LDA STACKBASE + 1,X",
                        "SEC",
                        "SBC STACKBASE + 3,X",          // SUBSTRACT DIVISOR TO SEE IF IT FITS IN
                        "STA SAVE_Y",                   // LB RESULT -> SAVE_Y, FOR WE MAY NEED IT LATER
                        "LDA STACKBASE + 2,X",
                        "SBC STACKBASE + 4,X",
                        "BCC DIV16WITHMOD_SKIP",        // IF CARRY = 0 THEN DIVISOR DIDN'T FIT IN YET

                        "STA STACKBASE + 2,X",          // ELSE SAVE SUBSTRACTION RESULT AS NEW REMAINDER,
                        "LDA SAVE_Y",
                        "STA STACKBASE + 1,X",
                        "INC STACKBASE + 5,X",          // AND INCREMENT RESULT CAUSE DIVISOR FIT IN 1 TIMES

                        "DIV16WITHMOD_SKIP:",
                        "DEY",
                        "BNE DIV16WITHMOD_DIVLOOP",

                        // CLEANUP
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "RTS",


                        // https://www.ahl27.com/posts/2023/01/SIXTH-div/
                        // MAX ITERATIONS IS 16 = 0X10, SINCE WE HAVE 16 BIT NUMBERS
                        "DIV16WITHMOD_OLD:",
                        "LDX SP16",
                        "LDY #$10",
                        // ADD TWO SPACES ON STACK
                        "DEX",
                        "DEX",
                        "DEX",
                        "DEX",

                        "LDA #0",
                        "STA STACKBASE + 1,X", // REMAINDER
                        "STA STACKBASE + 2,X",
                        "STA STACKBASE + 3,X", // QUOTIENT
                        "STA STACKBASE + 4,X",
                        // +5 - 6 IS DENOMINATOR",
                        // +7 - 8 IS NUMERATOR",

                        // SET UP THE NUMERATOR
                        "LDA #0",
                        "ORA STACKBASE + 8,X",
                        "ORA STACKBASE + 7,X",
                        "BEQ EARLYEXIT",

                        // CHECKING IS DENOMINATOR IS ZERO(IF SO WE'LL JUST STORE ZEROS)",
                        "LDA #0",
                        "ORA STACKBASE + 6,X",
                        "ORA STACKBASE + 5,X",
                        "BNE DIVMODLOOP1",

                        "EARLYEXIT:",
                        // NUMERATOR OR DENOMINATOR ARE ZERO, JUST RETURN
                        "LDA #0",
                        "STA STACKBASE + 6,X",
                        "STA STACKBASE + 5,X",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "RTS",

                        // TRIM DOWN TO LEADING BIT
                        "DIVMODLOOP1:",
                        "LDA STACKBASE + 8,X",
                        "BIT TEST_UPPER_BIT",
                        "BNE END",
                        "CLC",
                        "ASL STACKBASE + 7,X",
                        "ROL STACKBASE + 8,X",
                        "DEY",
                        "JMP DIVMODLOOP1",
                        "END:",

                        // MAIN DIVISION LOOP
                        // LEFT - SHIFT THE REMAINDER
                        "DIVMODLOOP2:",
                        "CLC",
                        "ASL STACKBASE + 1,X",
                        "ROL STACKBASE + 2,X",

                        // LEFT - SHIFT THE QUOTIENT
                        "CLC",
                        "ASL STACKBASE + 3,X",
                        "ROL STACKBASE + 4,X",

                        // SET LEAST SIGNIFICANT BIT TO BIT I OF NUMERATOR
                        "CLC",
                        "ASL STACKBASE + 7,X",
                        "ROL STACKBASE + 8,X",
                        "LDA STACKBASE + 1,X",
                        "ADC #0",
                        "STA STACKBASE + 1,X",
                        "LDA STACKBASE + 2,X",
                        "ADC #0",
                        "STA STACKBASE + 2,X",

                        // COMPARE REMAINDER TO DENOMINATOR
                        // UPPER BYTE(STACKBASE + 2 IS ALREADY IN A)
                        "CMP STACKBASE + 6,X",
                        "BMI SKIP",                     // IF R < D, SKIP TO NEXT ITERATION ",
                        "BNE SUBTRACT",                 // IF R > D, WE CAN SKIP COMPARING LOWER BYTE",
                        // IF R = D, WE HAVE TO CHECK THE LOWER BYTE",

                        // LOWER BYTE
                        "LDA STACKBASE + 1,X",
                        "CMP STACKBASE + 5,X",
                        "BMI SKIP",

                        // SUBTRACT DENOMINATOR FROM REMAINDER
                        // SUBTRACT LOWER BYTE
                        "SUBTRACT:",
                        "SEC",
                        "LDA STACKBASE + 1,X",
                        "SBC STACKBASE + 5,X",
                        "STA STACKBASE + 1,X",

                        // SUBTRACT UPPER BYTE
                        "LDA STACKBASE + 2,X",
                        "SBC STACKBASE + 6,X",
                        "STA STACKBASE + 2,X",

                        // ADD ONE TO QUOTIENT
                        "INC STACKBASE + 3,X",
                        "SKIP:",
                        "DEY",
                        "BEQ EXIT",
                        "JMP DIVMODLOOP2",

                        // CLEANUP
                        "EXIT:",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 5,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 6,X",
                        "LDA STACKBASE + 3,X",
                        "STA STACKBASE + 7,X",
                        "LDA STACKBASE + 4,X",
                        "STA STACKBASE + 8,X",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "RTS",

                        "DIV16:",
                        "JSR DIV16WITHMOD",
                        "LDX SP16",
                        "INX",
                        "INX",
                        "STX SP16",
                        "RTS",

                        "MOD16:",
                        "JSR DIV16WITHMOD",
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                        "RTS",

                        "PUSHHEAP8:",
                        "LDA HEAPTOP",
                        "STA AUX",
                        "LDA HEAPTOP+1",
                        "STA AUX+1",
                        "LDY #0",
                        "LDA STACKACCESS",
                        "STA (AUX),Y",
                        "INC HEAPTOP",
                        "BNE PUSHHEAP8_NO_CARRY",
                        "INC HEAPTOP+1",
                        "PUSHHEAP8_NO_CARRY:",
                        "RTS",

                        "PUSHHEAP16:",
                        "LDA HEAPTOP",
                        "STA AUX",
                        "LDA HEAPTOP+1",
                        "STA AUX+1",
                        "LDY #0",
                        "LDA STACKACCESS",
                        "STA (AUX),Y",
                        "INY",
                        "LDA STACKACCESS+1",
                        "STA (AUX),Y",
                        "CLC",
                        "LDA HEAPTOP",
                        "ADC #02",
                        "STA HEAPTOP",
                        "LDA HEAPTOP+1",
                        "ADC #0",
                        "STA HEAPTOP+1",
                        "RTS",

                        "SCROLL_UP:",
                        "LDX #39",
                        "LOOP_SCROLL_COLUMN:",
                        "LDA 1064,X",
                        "STA 1024,X",
                        "LDA 1104,X",
                        "STA 1064,X",
                        "LDA 1144,X",
                        "STA 1104,X",
                        "LDA 1184,X",
                        "STA 1144,X",
                        "LDA 1224,X",
                        "STA 1184,X",
                        "LDA 1264,X",
                        "STA 1224,X",
                        "LDA 1304,X",
                        "STA 1264,X",
                        "LDA 1344,X",
                        "STA 1304,X",
                        "LDA 1384,X",
                        "STA 1344,X",
                        "LDA 1424,X",
                        "STA 1384,X",
                        "LDA 1464,X",
                        "STA 1424,X",
                        "LDA 1504,X",
                        "STA 1464,X",
                        "LDA 1544,X",
                        "STA 1504,X",
                        "LDA 1584,X",
                        "STA 1544,X",
                        "LDA 1624,X",
                        "STA 1584,X",
                        "LDA 1664,X",
                        "STA 1624,X",
                        "LDA 1704,X",
                        "STA 1664,X",
                        "LDA 1744,X",
                        "STA 1704,X",
                        "LDA 1784,X",
                        "STA 1744,X",
                        "LDA 1824,X",
                        "STA 1784,X",
                        "LDA 1864,X",
                        "STA 1824,X",
                        "LDA 1904,X",
                        "STA 1864,X",
                        "LDA 1944,X",
                        "STA 1904,X",
                        "LDA 1984,X",
                        "STA 1944,X",
                        "DEX",
                        "BMI EXIT_LOOP_SCROLL_COLUMN",
                        "JMP LOOP_SCROLL_COLUMN",
                        "EXIT_LOOP_SCROLL_COLUMN:",
                        "LDA #32",
                        "STA 1984",
                        "STA 1985",
                        "STA 1986",
                        "STA 1987",
                        "STA 1988",
                        "STA 1989",
                        "STA 1990",
                        "STA 1991",
                        "STA 1992",
                        "STA 1993",
                        "STA 1994",
                        "STA 1995",
                        "STA 1996",
                        "STA 1997",
                        "STA 1998",
                        "STA 1999",
                        "STA 2000",
                        "STA 2001",
                        "STA 2002",
                        "STA 2003",
                        "STA 2004",
                        "STA 2005",
                        "STA 2006",
                        "STA 2007",
                        "STA 2008",
                        "STA 2009",
                        "STA 2010",
                        "STA 2011",
                        "STA 2012",
                        "STA 2013",
                        "STA 2014",
                        "STA 2015",
                        "STA 2016",
                        "STA 2017",
                        "STA 2018",
                        "STA 2019",
                        "STA 2020",
                        "STA 2021",
                        "STA 2022",
                        "STA 2023",
                        "RTS",
                    ];

                    const literalStrings = stringTable.map((str, index) => {
                        const parts = str.match(/(.{0,50})/g);
                        if (parts === null) return "";
                        let strAsBytes = `str${index}:` + "\n";
                        for (let j = 0; j < parts!.length; j++) {
                            const bytes: string[] = [];
                            for (let i = 0; i < parts[j].length; i++) {
                                bytes.push(String(parts[j][i].charCodeAt(0) & 255));
                            }
                            const strBytes = bytes.join(",");
                            strAsBytes += `    BYTE ${strBytes}` + "\n";
                        }
                        return strAsBytes;
                    });

                    const vars: string[] = [];
                    if (token.context !== undefined) {
                        for (let i = 0; i < Object.entries(token.context.varsDefinition).length; i++) {
                            const [name, varDef] = Object.entries(token.context.varsDefinition)[i];
                            if (isDefinitionAlias(token.context, name)) continue;
                            if (varDef.type === "function") {
                                const size = sizeOfValueType(token.context, "addr", target, true, 1);
                                for (let i = 0; i < varDef.signatures.length; i++) {
                                    const variableName = getAsmVarName(varDef.signatures[i].token);
                                    vars.push(`${variableName} DS ${size}`);
                                }
                            } else if (varDef.type === "value") {
                                const variableName = getAsmVarName(varDef.token);
                                const size = sizeOfValueType(token.context, varDef.out, target, true, 1);
                                vars.push(`${variableName} DS ${size}`);
                            }
                        }
                    }

                    // Static array storage: writable DS regions
                    // after the variable slots, before the heap,
                    // with literal init images as BYTE data next
                    // to the string table. The assignment copies
                    // image to region, so code and image can live
                    // in ROM while the region is RAM.
                    const staticInit: string[] = [];
                    const staticData: string[] = [];
                    if (zpRegistersEnabled) {
                        for (const entry of zpStaticArrays) {
                            if (entry.initBytes !== undefined
                                && entry.initLabel !== undefined) {
                                staticInit.push(`${entry.initLabel}:`);
                                for (let i = 0; i < entry.initBytes.length; i += 50) {
                                    staticInit.push(
                                        `    BYTE ${entry.initBytes.slice(i, i + 50).join(",")}`);
                                }
                            }
                            staticData.push(
                                `; static array ${entry.name}, ${entry.length} elements of ${entry.elementSize} byte(s)`,
                                `${entry.label} DS ${entry.length * entry.elementSize}`);
                        }
                    }

                    const heap = [
                        "HEAPSTART:",
                    ]

                    return lib.concat(literalStrings).concat(staticInit)
                        .concat(vars).concat(staticData).concat(heap);
                }
                if (target === "freebsd") {
                    const lib = [
                        "mov rax, 1",
                        "mov rdi, 0",
                        "syscall",

                        "print_uint:",
                        "; division in 64bit save the quotient into rax and the reminder in rdx",
                        "xor rcx, rcx",
                        "mov r8, 10",
                        ".loop:",
                        "xor rdx, rdx; clearing the register that is going to be used as holder for the reminder",
                        "div r8",
                        "add dl, 0x30; make the reminder printable in ascii conversion 0x30 is '0'",
                        "dec rsp; reduce one byte from the address placed in rsp(freeing one byte of memory)",
                        "mov[rsp], dl; pour one byte into the address pointed",
                        "inc rcx",
                        "test rax, rax",
                        "jnz .loop",
                        ".print_chars_on_stack:",
                        "xor rax, rax",
                        "mov rsi, rsp;",
                        "mov rdx, rcx",
                        "push rcx",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall; rsi e rdx are respectively buffer starting point and length in byte",
                        "; the syscall is going to look at what is in memory at the address loaded in rsi(BE CAREFULL) and not at the content of rdi",
                        "pop rcx",
                        "add rsp, rcx; when printed we can free the stack",
                        "ret",

                        "print_lf:",
                        "mov rcx, 10",
                        "call emit",
                        "ret",

                        "emit:", // emit ascii char in rcx
                        "push rdx",
                        "push rax",
                        "push rdi",
                        "push rsi",
                        "push rcx",
                        "mov rsi, rsp",
                        "mov rdx, 1",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall",
                        "pop rcx",
                        "pop rsi",
                        "pop rdi",
                        "pop rax",
                        "pop rdx",
                        "ret",

                        "allocate:",          // rax: number of bytes to allocate
                        "mov rbx, [mem_top]", // return the starting address in rbx
                        "add [mem_top], rax",
                        "ret",
                    ];
                    const literalStrings = ["section .data"]
                        .concat(
                            stringTable.map((str, index) => {
                                const bytes = [];
                                for (let i = 0; i < str.length; i++) {
                                    bytes.push(String(str[i].charCodeAt(0) & 255));
                                }
                                const strBytes = bytes.join(",");
                                return `str${index} db ${strBytes}`;
                            })
                        );
                    // hello	db	'Hello, World!', 0Ah
                    literalStrings.push("str__cantprint db '[...]'");

                    const vars = ["section .bss"];
                    if (token.context !== undefined) {
                        for (let i = 0; i < Object.entries(token.context.varsDefinition).length; i++) {
                            const [name, varDef] = Object.entries(token.context.varsDefinition)[i];
                            if (isDefinitionAlias(token.context, name)) continue;
                            if (varDef.type === "function") {
                                const size = sizeOfValueType(token.context, "addr", target);
                                for (let i = 0; i < varDef.signatures.length; i++) {
                                    const variableName = getAsmVarName(varDef.signatures[i].token);
                                    vars.push(`${variableName}: resb ${size}`);
                                }
                            } else if (varDef.type === "value") {
                                const variableName = getAsmVarName(varDef.token);
                                const size = sizeOfValueType(token.context, varDef.out, target);
                                vars.push(`${variableName}: resb ${size}`);
                            }
                        }
                    }

                    vars.push("mem_top: resb 8");
                    vars.push("ctx_stack_rsp: resb 8");
                    vars.push("ret_stack_rsp: resb 8");
                    vars.push(`ret_stack: resb ${CTX_STACK_CAPACITY}`);
                    vars.push("ctx_stack_end:");
                    vars.push(`ctx_stack: resb ${RET_STACK_CAPACITY}`);
                    vars.push("ret_stack_end:");
                    vars.push(`mem: resb ${MEM_CAPACITY}`);
                    return lib.concat(literalStrings).concat(vars);
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generatePreludeAsm: (_ast, target) => {
                if (target === "c64") return [
                    "processor 6502 ; TEH BEAST",
                    ...ZP_EQU_DEFINITIONS,
                    "ORG $0801 ; BASIC STARTS HERE",
                    "HEX 0C 08 0A 00 9E 20 32 30 36 34 00 00 00",
                    "ORG $0810 ; MY PROGRAM STARTS HERE",
                    "; INIT HEAP",
                    "LDA #<HEAPSTART",
                    "STA HEAPTOP",
                    "LDA #>HEAPSTART",
                    "STA HEAPTOP+1",
                    "JSR INITSTACK",
                    "JSR CTX_INITSTACK",
                    "JSR CLS",
                ];
                if (target === "freebsd") return [
                    "BITS 64",
                    "section .text",
                    "global	_start",
                    "_start:",
                    // init ret_stack_rsp and ctx_stack_rsp
                    "mov rax, ret_stack_end",
                    "mov [ret_stack_rsp], rax",
                    "mov rax, ctx_stack_end",
                    "mov [ctx_stack_rsp], rax",
                    "mov rax, mem",
                    "mov [mem_top], rax",
                ];
                console.log(`target system '${target}' unknown`);
                exit();
            },
            simPrelude: (simEnv, _ast) => {
                simEnv.addresses = [];
                simEnv.buffer = "";
                simEnv.dataStack = [];
                simEnv.ctxStack = [];
                simEnv.retStack = [];
                simEnv.memory = new Uint8Array(SIM_MEMORY_INITIAL);
                simEnv.heapTop = 0;
                simEnv.vars = {};

                // The string table image is cached and copied
                // in one go: storing every string char by char
                // on every macro expansion was most of the
                // simulator cost (the table only grows during
                // a compilation). Heap layout is unchanged.
                const image = stringTableHeapImage();
                ensureSimMemory(simEnv, image.bytes.length);
                simEnv.memory.set(image.bytes);
                simEnv.heapTop = image.bytes.length;
                for (let i = 0; i < image.offsets.length; i++) {
                    simEnv.vars["str" + i] = image.offsets[i];
                }
            },
            sim: (_simEnv, _token) => {

            },
        },
        "inc": {
            txt: "inc",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 80,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                if (child.type !== "word") {
                    logError(child.loc, `'INC' expects a word as parameter, but '${child.txt}' is a '${humanReadableToken(child.type)}' `);
                    exit();
                }
                const wordDef = getWordDefinition(token.context, child.txt);
                if (wordDef === undefined) {
                    logError(child.loc, `unknown word '${child.txt}'`);
                    exit();
                }
                if (wordDef.internalType !== "number" && wordDef.internalType !== "byte") {
                    logError(child.loc, `'INC' expects a word of type 'number' or 'byte', but word '${child.txt}' has type '${humanReadableType(wordDef.internalType)}'`);
                    exit();
                }
                return [wordDef.internalType];
            },
            out: () => "void",
            simPreludeChild: (_simEnv, _token, _n) => {
                return false;
            },
            generateChildPreludeAsm: () => { return undefined }, // no child generation asm
            sim: (simEnv, token) => {
                const child = token.childs[0]
                const varName = child.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(child.loc, `INC generateAsm cannot find declaration for '${varName}', sim error`);
                    exit();
                }
                if (varDef.global) {
                    const addr = simEnv.vars[getAsmVarName(child)];
                    storeNumberOnHeap(simEnv, wrapForType(varDef.internalType, readNumberFromHeap(simEnv, addr) + 1), addr);
                } else {
                    // LOCAL CONTEXT
                    // const offset = getWordOffset(token.context, varName, "sim");
                    // const indexOnCtxStack = simEnv.ctxStack.length - 1 - offset;

                    const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                    const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                    simEnv.ctxStack[addressInStack] = wrapForType(varDef.internalType, simEnv.ctxStack[addressInStack] + 1);
                }
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const child = token.childs[0]
                const varName = child.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(child.loc, `INC generateAsm cannot find declaration for '${varName}', compiler error`);
                    exit();
                }
                if (varDef.type === "function") {
                    logError(child.loc, `Cannot increment a function '${varName}', compiler error`);
                    exit();
                }
                if (varDef.type === "struct") {
                    logError(child.loc, `Cannot increment a struct '${varName}', compiler error`);
                    exit();
                }

                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                if (target === "c64") {
                    if (WORD_ADDRESSING_SCHEME === "FIXED") {
                        const address = varDef.address;
                        if (varDef.internalType === "byte") return [
                            `INC ${address}`,
                        ];

                        return [
                            `INC ${address}`,
                            "BNE not_carry_@",
                            `INC ${address + 1}`,
                            `not_carry_@:`,
                        ]
                    }


                    if (varDef.global) {
                        const asmVarName = getAsmVarName(child);

                        if (varDef.internalType === "byte") return [
                            `INC ${asmVarName}`,
                        ];

                        return [
                            `INC ${asmVarName}`,
                            "BNE not_carry_@",
                            `INC ${asmVarName} + 1`,
                            `not_carry_@:`,
                        ]
                    }

                    // LOCAL CONTEXT
                    const ret: Assembly = [];
                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));

                    if (varDef.internalType === "byte") {
                        ret.push(...[
                            "JSR POP16",
                            "LDY #0",
                            "CLC",
                            "LDA (STACKACCESS),Y",
                            "ADC #1",
                            "STA (STACKACCESS),Y",
                        ]);
                    } else {
                        ret.push(...[
                            "JSR POP16",
                            "LDY #0",
                            "CLC",
                            "LDA (STACKACCESS),Y",
                            "ADC #1",
                            "STA (STACKACCESS),Y",
                            "INY",
                            "LDA (STACKACCESS),Y",
                            "ADC #0",
                            "STA (STACKACCESS),Y"
                        ]);
                    }
                    return ret;
                }
                if (target === "freebsd") {
                    if (varDef.global) {
                        const asmVarName = getAsmVarName(child);
                        return [
                            `add qword [${asmVarName}], 1`,
                        ];
                    }

                    // LOCAL CONTEXT

                    if (offset === undefined) {
                        logError(token.loc, `INC generateAsm can't compute the offset of '${varName}' onto the stack, compiler error`);
                        exit();
                    }
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "add qword [rax], 1",
                    ];

                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
        },
        "struct": {
            txt: "struct",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const firstChild = token.childs[0];
                const secondChild = token.childs[1];
                const valueType = getReturnTypeOfAWord(secondChild);
                if (firstChild.internalValueType?.[0] !== "word") {
                    logError(firstChild.loc, `the first parameter of struct should be a 'word', but '${firstChild.txt}' is a ${humanReadableToken(firstChild.type)}`);
                    exit();
                }
                return [["word", "any"], valueType];
            },
            out: () => "void",
            generateChildPreludeAsm: (_token, _n) => {
                // childs does not generate asm
                return undefined;
            },
            generateAsm: () => {
                return [];
            },
            preprocessTokens: (ast, _vocabulary) => {
                if (ast[1].type === "word") {
                    createLiteralFromToken(ast[1], ["word", "any"]);
                }
                if (ast[2].type === "block") {
                    ast[2].type = "record";
                }
            },
            sim: () => { },
            simPreludeChild: () => {
                // childs does not generate asm
                return false;
            },

        },
        "arrow": {
            txt: "->",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 130,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                return [structChild.out, ["word", "any"]];
            },
            out: token => {
                assertChildNumber(token, 2);
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || structChild.out[0] === "array" || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                const secondChild = token.childs[1];
                const componentName = secondChild.txt;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                }
                if (type === undefined) {
                    logError(secondChild.loc, `'${secondChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }

                return type.internalType;
            },
            generateChildPreludeAsm: (_token, n) => {
                if (n === 1) return undefined;
                return [];
            },
            generateAsm: (token, target) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || structChild.out[0] === "array" || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const secondChild = token.childs[1];
                if (secondChild.out?.[0] !== "word") {
                    logError(secondChild.loc, `'${secondChild.txt}' is not a word`);
                    exit();
                }
                const componentName = secondChild.txt;
                let offset = 0;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, target, true, 1);
                }
                if (type === undefined) {
                    logError(secondChild.loc, `'${secondChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }
                if (target === "c64") {
                    return [
                        "LDX SP16",
                        "CLC",
                        "LDA STACKBASE + 1,X",
                        `ADC #${offset}`,
                        "STA STACKBASE + 1,X",
                        "LDA STACKBASE + 2,X",
                        `ADC #0`,
                        "STA STACKBASE + 2,X",
                    ].concat(getAsmForGetWordPointedByTOS(type.internalType, 0, target));
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        `add rax, ${offset}`,
                        "push rax",
                    ].concat(getAsmForGetWordPointedByTOS(type.internalType, 0, target));
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            preprocessTokens: (ast, vocabulary) => {
                if (ast[2].type === "word") {
                    createLiteralFromToken(ast[2], ["word", "any"]);
                } else if (ast[2].type === "set_word") {
                    createLiteralFromToken(ast[2], ["word", "any"]);
                    ast[1].type = "set_arrow";
                    addInstrData(ast[1], vocabulary);
                }
            },
            simPreludeChild: (_simEnv, _token, childNumber) => {
                if (childNumber === 1) return false;
                return true;
            },
            sim: (simEnv, token) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || structChild.out[0] === "array" || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const secondChild = token.childs[1];
                if (secondChild.out?.[0] !== "word") {
                    logError(secondChild.loc, `'${secondChild.txt}' is not a word`);
                    exit();
                }
                const componentName = secondChild.txt;
                let offset = 0;
                let type: VarDefinitionSpec | undefined = undefined;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, "sim");
                }
                if (type === undefined) {
                    logError(secondChild.loc, `'${secondChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }
                simEnv.dataStack.push(stackPop(simEnv));
                simGetWordPointedByTOS(simEnv, type.internalType, offset * 8);
            }
        },
        "set_arrow": {
            txt: "",
            expectedArity: 3,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "infix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 3);
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || structChild.out[0] === "array" || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                const componentChild = token.childs[1];
                const componentName = componentChild.txt;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                }
                if (type === undefined) {
                    logError(componentChild.loc, `'${componentChild.txt}' is not part of ${structName}`);
                    exit();
                }

                if (type.internalType === "byte") adaptLiteralToByte(token.childs[2], `the assignment to byte field '${componentName}'`);
                return [["usertype", structName], ["word", "any"], type.internalType];
            },
            out: () => {
                return "void";
            },
            generateChildPreludeAsm: (_token, n, _target) => {
                if (n === 0) return undefined; // struct name
                if (n === 1) return undefined; //set word
                if (n === 2) return [];
            },
            generateAsm: (token, target) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || structChild.out[0] === "array" || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                const varDef = getWordDefinition(structChild.context, structChild.txt);
                if (varDef === undefined) {
                    logError(structChild.loc, `cannot find definition for '${structChild.txt}'`);
                    exit();
                }
                if (varDef.type === "function") {
                    logError(structChild.loc, `cannot assign to a method '${structChild.txt}'`);
                    exit();
                }

                if (varDef.type === "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is a struct word? Perhaps is a compiler error?`);
                    exit();
                }


                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const componentChild = token.childs[1];
                if (componentChild.out?.[0] !== "word") {
                    logError(componentChild.loc, `'${componentChild.txt}' is not a symbol`);
                    exit();
                }
                const componentName = componentChild.txt;
                let offset = 0;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, target, true, 1);
                }
                if (type === undefined) {
                    logError(componentChild.loc, `'${componentChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const addr = varDef.address;
                    return [
                        `LDA ${addr}`,
                        `STA STACKACCESS`,
                        `LDA ${addr} + 1`,
                        `STA STACKACCESS+1`,
                        "JSR PUSH16"
                    ].concat(getAsmForSetWordPointedByTOS(type.internalType, offset, "NO", target));
                }

                if (varDef.global) {
                    const asmVarName = getAsmVarName(structChild);
                    return [
                        `LDA ${asmVarName}`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 1`,
                        `STA STACKACCESS+1`,
                        "JSR PUSH16"
                    ].concat(getAsmForSetWordPointedByTOS(type.internalType, offset, "NO", target));
                }

                return getAsmPutWordAddressOnTOS("addr", structChild, varDef.token, 0, false, target)
                    .concat(getAsmForSetWordPointedByTOS(type.internalType, offset, "YES", target));
            },
            simPreludeChild: (_simEnv, _token, n) => {
                if (n === 1) return false; //set word
                return true;
            },
            sim: (simEnv, token) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || structChild.out[0] === "array" || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const componentChild = token.childs[1];
                if (componentChild.out?.[0] !== "word") {
                    logError(componentChild.loc, `'${componentChild.txt}' is not a symbol`);
                    exit();
                }
                const componentName = componentChild.txt;
                let offset = 0;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, "sim");
                }
                if (type === undefined) {
                    logError(componentChild.loc, `'${componentChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }
                simSetWordPointedByTOS(simEnv, type.internalType, offset * 8);
            }

        },
        "new": {
            txt: "new",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => {
                return [["word", "any"], "record"];
            },
            out: token => {
                const structName = token.childs[0].txt;
                return ["usertype", structName];
            },
            generateAsm: () => [],
            generateChildPreludeAsm: (_ast, n) => {
                if (n === 0) return undefined
                return [];
            },
            preprocessTokens: (ast, _vocabulary) => {
                if (ast[1].type === "word") {
                    createLiteralFromToken(ast[1], ["word", "any"]);
                }
                if (ast[2].type === "block") {
                    ast[2].type = "record";
                }
            },
            sim: () => { },
            simPreludeChild: (_simEnv, _token, childNumber) => {
                if (childNumber === 0) return false;
                return true;
            }

        },
        "record": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: _token => {
                // const childNumber = token.childs.length;
                // if (childNumber === 0) return [];
                // //return new Array(childNumber).fill("void");
                // return token.childs.map(() => "void");
                console.log("should not be called ever!");
                exit();
            },
            out: () => "record",
            generatePreludeAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                const context = token.context;
                const ret: Assembly = [];
                const structSize = sizeOfValueType(token.context!, token!.parent!.out!, target, true);
                if (target === "c64") {
                    if (context.parent !== undefined) {
                        // we are not in the top context
                        const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, target);
                        ret.push("; this is a record, one byte for the parent context");
                        if (sizeOfParentContext > 0) {
                            ret.push(...[
                                "; save the address of the parent context",
                                "LDA CTX_SP16",
                                "TAY",
                                "CLC",
                                `ADC #${sizeOfParentContext}`,
                                `STA ${CTX_PAGE * 256},Y`,
                                "DEY",
                                "STY CTX_SP16",
                            ]);
                        } else {
                            ret.push(...[
                                "; this is the top context pointer is 0",
                                "LDY CTX_SP16",
                                "LDA #0",
                                `STA ${CTX_PAGE * 256},Y`,
                                "DEY",
                                "STY CTX_SP16",
                            ]);
                        }
                    }
                    // push the current heap on the stack, this will be the address of the record
                    // and add the size of the struct so the allocation from the childs does not
                    // interfere with the struct
                    ret.push(...[
                        "; push the current heap on the stack, this will be the address of the record",
                        "; the heaptop is set ready fon the next allocation",
                        "LDA HEAPTOP",
                        "STA HEAPADD",
                        "STA STACKACCESS",
                        "CLC",
                        `ADC #<${structSize}`,
                        "STA HEAPTOP",

                        "LDA HEAPTOP + 1",
                        "STA HEAPADD + 1",
                        "STA STACKACCESS + 1",
                        `ADC #>${structSize}`,
                        "STA HEAPTOP + 1",
                        "JSR PUSH16"
                    ]);
                    return ret;
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateChildPreludeAsm: () => undefined,
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }

                const typeOfRecord = token.parent?.out!;
                if (typeof typeOfRecord === "string" || typeOfRecord?.[0] !== "usertype") {
                    logError(token.loc, `Type not correct for a struct ${humanReadableType(typeOfRecord)}, compiler error`);
                    exit();
                }
                const structName = typeOfRecord[1];
                const structDef = getWordDefinition(token.context, structName);
                if (structDef?.type !== "struct") {
                    logError(token.loc, `Cannot find the definition of ${structName}, compiler error`);
                    exit();
                }
                let ret: Assembly = [];
                for (let i = 0; i < structDef.elements.length; i++) {
                    const component = structDef.elements[i];
                    const child = token.childs.find(child => child.txt === component.name);
                    const type = component.def.out;
                    const size = type?.[0] === "usertype" ? 2 : sizeOfValueType(token.context!, type, target);
                    if (child) {
                        assertChildNumber(child, 1);
                        const componentElement = child.childs[0];
                        if (!areTypesEqual(type, getReturnTypeOfAWord(componentElement))) {
                            logError(child.loc, `Component should be of type ${humanReadableType(type)}, instead is ${humanReadableType(getReturnTypeOfAWord(componentElement))}`);
                            exit();
                        }

                        const code = compile(vocabulary, componentElement, target);
                        const transferStackToHeap = getAsmCtxToHeap(size, target, i);
                        ret = ret.concat([
                            "; save the current heapadd",
                            "LDA HEAPADD",
                            "PHA",
                            "LDA HEAPADD + 1",
                            "PHA",
                        ].concat(
                            code
                        ).concat([
                            "PLA",
                            "STA HEAPADD + 1",
                            "PLA",
                            "STA HEAPADD",
                        ]).concat(
                            transferStackToHeap
                        ).concat([
                            `; END GENERATING CHILD ${i}, COMPONENT ${component.name}:${humanReadableType(type)} (size ${size})`
                        ]));
                    } else {
                        // If the component is not here, fill it with zeroes
                        if (size === 1) {
                            ret = ret.concat([
                                "LDY #0",
                                "LDA #0",
                                "STA (HEAPADD),Y",
                                "INC HEAPADD",
                                // Component index in the label: @ alone is
                                // numbered once per compile() call, so two
                                // missing one-byte fields in the same record
                                // would define the same label twice.
                                `BNE NO_CARRY_@_${i}`,
                                "INC HEAPADD+1",
                                `NO_CARRY_@_${i}:`
                            ]);
                        } else if (size === 2) {
                            ret = ret.concat([
                                "LDY #0",
                                "LDA #0",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "LDA HEAPADD",
                                "CLC",
                                "ADC #2",
                                "STA HEAPADD",
                                "LDA HEAPADD + 1",
                                "ADC #0",
                                "STA HEAPADD + 1",
                            ]);
                        } else if (size === 4) {
                            ret = ret.concat([
                                "LDY #0",
                                "LDA #0",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "LDA HEAPADD",
                                "CLC",
                                "ADC #4",
                                "STA HEAPADD",
                                "LDA HEAPADD + 1",
                                "ADC #0",
                                "STA HEAPADD + 1",
                            ]);
                        } else {
                            console.log(`Error compiling RECORD, size of ${size} is not handled!`);
                            exit();
                        }
                    }
                }


                if (target === "c64") {
                    return ret.concat([
                        `; this is a record, release one byte on the stack`,
                        "INC CTX_SP16"
                    ]);
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }

                const typeOfRecord = token.parent?.out!;
                if (typeof typeOfRecord === "string" || typeOfRecord?.[0] !== "usertype") {
                    logError(token.loc, `Type not correct for a struct ${humanReadableType(typeOfRecord)}, compiler error`);
                    exit();
                }
                const structName = typeOfRecord[1];
                const structDef = getWordDefinition(token.context, structName);
                if (structDef?.type !== "struct") {
                    logError(token.loc, `Cannot find the definition of ${structName}, compiler error`);
                    exit();
                }

                const structSize = sizeOfValueType(token.context!, token!.parent!.out!, "sim", true);
                let heapAdd = simEnv.heapTop;
                simEnv.heapTop += structSize * 8;

                for (let i = 0; i < structDef.elements.length; i++) {
                    const component = structDef.elements[i];
                    const child = token.childs.find(child => child.txt === component.name);
                    const type = component.def.out;
                    const size = type?.[0] === "usertype" ? sizeOfValueType(token.context!, "addr", "sim") : sizeOfValueType(token.context!, type, "sim");
                    if (child) {
                        assertChildNumber(child, 1);
                        const componentElement = child.childs[0];
                        if (!areTypesEqual(type, getReturnTypeOfAWord(componentElement))) {
                            logError(child.loc, `Component should be of type ${humanReadableType(type)}, instead is ${humanReadableType(getReturnTypeOfAWord(componentElement))}`);
                            exit();
                        }
                        sim(vocabulary, componentElement, false, simEnv, true);
                    }
                    for (let i = 0; i < size; i++) {
                        const number = child ? stackPop(simEnv) : 0;
                        if (number === undefined) {
                            logError(token.loc, `'${token.txt}' context stack underflow`);
                            exit();
                        }
                        storeNumberOnHeap(simEnv, number, heapAdd);
                        heapAdd += 8
                    }
                }

                // pop the context stack with the static context offset
                simEnv.ctxStack.pop();
                simEnv.pc = token.sibling ?? token.parent;
            },
            simPrelude: (simEnv, token) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of ${token.txt} is global ? sim error`);
                    exit();
                }
                //console.log("token:", token.txt);
                const addrOfStaticContext = token.context!.level <= 1 ? 0 : simEnv.ctxStack.length - sizeOfContextWithMetadata(token.context!.parent, "sim");
                simEnv.ctxStack.push(addrOfStaticContext);

                // this will be the return address of the record
                simEnv.dataStack.push(simEnv.heapTop);




            },
            simPreludeChild: () => false,
        },
        "array": {
            txt: "array",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: token => {
                if (token.childs.length === 1) {
                    const child = token.childs[0];
                    if (child.type === "array_block") return ["addr"];
                    if (child.type === "word_type") return [getReturnTypeOfAWord(child)];

                    logError(child.loc, `'${child.txt}' should be an array block ora a word type, but it's a ${humanReadableToken(child.type)}`);
                    exit();
                } else if (token.childs.length === 2) {
                    const firstChild = token.childs[0];
                    const firstChildType = getReturnTypeOfAWord(firstChild);
                    if (firstChildType !== "number") {
                        logError(firstChild.loc, `'${firstChild.txt}' should be a number, but it's a ${humanReadableType(firstChildType)}`);
                        exit();
                    }
                    const secondChild = token.childs[1];
                    if (!isTypeToken(secondChild)) {
                        logError(secondChild.loc, `'${secondChild.txt}' should be a type, but it's a ${humanReadableToken(secondChild.type)}`);
                        exit();
                    }
                    return ["number", getReturnTypeOfAWord(secondChild)];
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            },
            out: (token) => {
                if (token.childs.length === 1) {
                    const firstChild = token.childs[0].childs[0];
                    return ["array", getReturnTypeOfAWord(firstChild)];
                } else if (token.childs.length === 2) {
                    const secondChild = token.childs[1];
                    return ["array", getReturnTypeOfAWord(secondChild)];
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            },
            preprocessTokens: (sequence, vocabulary) => {
                if (sequence.length < 2) {
                    logError(sequence[0].loc, `'${sequence[0].txt}' expects at least one parameter but none found`);
                    exit();
                }
                const currentToken = sequence[0];
                const nextToken = sequence[1];
                if (nextToken.type === "block" || nextToken.type === "array_block") {
                    // array_block reaches here already formed
                    // when a definition enters a macro expansion
                    // as flattened tokens instead of text.
                    currentToken.expectedArity = 1;
                    nextToken.type = "array_block";
                    addInstrData(nextToken, vocabulary);
                    return;
                }

                if (isTypeToken(nextToken)) {
                    currentToken.expectedArity = 1;
                    currentToken.type = "array_type";
                    addInstrData(currentToken, vocabulary);
                    return;
                }

                if (sequence.length < 3) {
                    logError(sequence[0].loc, `'${sequence[0].txt}' expects at least two parameter but one found`);
                    exit();
                }

                if (nextToken.type === "array") {
                    sequence[0].type = "array_type";
                    addInstrData(sequence[0], vocabulary);
                    return;
                }
            },
            generateChildPreludeAsm: (_token, n) => {
                if (n === 1) return undefined;
                return [];
            },
            simPreludeChild: (_simEnv, _token, n) => {
                if (n === 1) return false;
                return true;
            },
            generateAsm: (token, target) => {
                if (token.childs.length === 1) {
                    return [];
                } else if (token.childs.length === 2) {
                    if (token.context === undefined) {
                        logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                        exit();
                    }

                    const secondChild = token.childs[1];
                    const secontChildType = getReturnTypeOfAWord(secondChild);
                    const structSize = sizeOfValueType(token.context, secontChildType, target);
                    if (target === "c64") {
                        return [
                            // size is on the stack
                            // push the heap
                            "JSR DUP16", // push the len (will be returned)
                            "LDA HEAPTOP",
                            "STA STACKACCESS",
                            "LDA HEAPTOP+1",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",
                            "JSR SWAP16",
                            "JSR PUSH16",
                            "JSR SWAP16", // heap heap size
                            // push structsize
                            `LDA #${structSize}`,
                            "STA STACKACCESS",
                            `LDA #0`,
                            "STA STACKACCESS + 1",
                            "JSR PUSH16", // heap heap size structsize
                            "JSR MUL16", // heap heap (size * structsize)
                            "JSR ADD16", // heap (heap + size * structsize)
                            // store the new heap
                            "JSR POP16",
                            "LDA STACKACCESS",
                            "STA HEAPTOP",
                            "LDA STACKACCESS + 1",
                            "STA HEAPTOP + 1", // the array address is on the stack
                        ];
                    }
                    if (target === "freebsd") {
                        return [
                            // size is on the stack
                            "pop rax", // the size
                            "push rax", // the len will be returned
                            `imul rax, ${structSize}`,
                            "call allocate",
                            "push rbx", // the array address is on the stack
                        ];
                    }
                    console.log(`target system '${target}' unknown`);
                    exit();
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            },
            sim: (simEnv, token) => {
                if (token.childs.length === 1) return

                if (token.childs.length === 2) {
                    if (token.context === undefined) {
                        logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                        exit();
                    }

                    const secondChild = token.childs[1];
                    const secontChildType = getReturnTypeOfAWord(secondChild);
                    const structSize = sizeOfValueType(token.context, secontChildType, "sim");

                    const size = stackPop(simEnv);
                    simEnv.dataStack.push(size);
                    const totalSize = size * structSize * 8;
                    const address = simEnv.heapTop;
                    simEnv.heapTop += totalSize
                    simEnv.dataStack.push(address);
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            }
        },
        "array_type": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                if (!isTypeToken(token.childs[0])) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: token => {
                assertChildNumber(token, 1);
                if (!isTypeToken(token.childs[0])) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return ["array", getReturnTypeOfAWord(token.childs[0])];
            },
            generateAsm: _token => {
                return [
                    "; DO NOTHING"
                ]
            },
            sim: () => { }
        },
        "change": {
            txt: "change",
            expectedArity: 3,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 3);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                return [arrayType, getReturnTypeOfAWord(token.childs[1]) === "byte" ? "byte" : "number", arrayType[1]]
            },
            out: () => "void",
            generateChildPreludeAsm: (token, n, target) => {
                if (n === 2) {
                    assertChildNumber(token, 3);
                    const arrayType = getReturnTypeOfAWord(token.childs[0]);
                    if (typeof arrayType === "string" || arrayType[0] !== "array") {
                        logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                        exit();
                    }
                    const sizeOfElement = sizeOfValueType(token.context!, arrayType[1], target, true, 1);
                    if (target === "c64") {
                        return [
                            // len, address, index on the stack
                            ...c64IndexTimesElementSizeAsm(sizeOfElement),
                            "JSR ADD16",                // len, address + index * sizeof(el)

                            "LDX SP16",
                            "; HERE WE STORE AUX!",
                            "LDA STACKBASE + 1,X",     // save the final address on the normal stack
                            "PHA",
                            "INX",
                            "LDA STACKBASE + 1,X",
                            "PHA",
                            "INX",

                            "INX",
                            "INX",
                            "STX SP16"                  // empty the stack
                        ];
                    }
                    if (target === "freebsd") {
                        return [
                            // len, address, index on the stack
                            "pop rcx", // index
                            "pop rax", // address
                            "pop rbx", // len

                            `imul rcx, ${sizeOfElement}`, // index * sizeof(el)
                            "add rax, rcx",               // address + index * sizeof(el)
                            "push rax",                   // push on the stack
                        ];
                    }
                    console.log(`target system '${target}' unknown`);
                    exit();
                }
                return [];
            },
            simPreludeChild: (simEnv, token, n) => {
                if (n === 2) {
                    assertChildNumber(token, 3);
                    const arrayType = getReturnTypeOfAWord(token.childs[0]);
                    if (typeof arrayType === "string" || arrayType[0] !== "array") {
                        logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                        exit();
                    }
                    const sizeOfElement = sizeOfValueType(token.context!, arrayType[1], "sim") * 8;

                    const index = stackPop(simEnv);
                    const address = stackPop(simEnv);
                    const length = stackPop(simEnv);
                    if (index < 0 || index >= length) {
                        logError(token.loc, `'${token.txt}' index ${index} is out of range [0..${length}]`);
                        exit();
                    }
                    simEnv.dataStack.push(address + index * sizeOfElement);
                }
                return true;
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, 3);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                return ["; HERE WE NEED AUX!"].concat(getAsmForSetWordPointedByTOS(arrayType[1], 0, "AUXISONSTACK", target));
            },
            sim: (simEnv, token) => {
                assertChildNumber(token, 3);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                simSetWordPointedByTOS(simEnv, arrayType[1], 0);
            }
        },
        "at": {
            txt: "at",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 120,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || childType?.[0] === "word" || (childType instanceof Array && childType[0] === "array"))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string, it's a ${humanReadableType(childType)}`);
                    exit();
                }
                return [childType, getReturnTypeOfAWord(token.childs[1]) === "byte" ? "byte" : "number"]
            },
            out: token => {
                assertChildNumber(token, 2);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (!(arrayType === "string" || (arrayType instanceof Array && (arrayType[0] === "array" || arrayType[0] === "word")))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                return arrayType === "string" || arrayType?.[0] === "word" ? "string" : arrayType[1];
            },
            sim: (simEnv, token) => {
                assertChildNumber(token, 2);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || (childType instanceof Array && (childType[0] === "array" || childType[0] === "word")))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string or word, it's a ${humanReadableType(childType)}`);
                    exit();
                }
                if (childType instanceof Array && childType[0] === "array") {
                    const sizeOfElement = sizeOfValueType(token.context!, childType[1], "sim") * 8;
                    const index = stackPop(simEnv);
                    const address = stackPop(simEnv);
                    const len = stackPop(simEnv);

                    // 2024-03-21 This cannot stay: when there is a  parameter substitution in a macro
                    //            like 'a array Number => 'a array [0] we cannot infer the array lenght
                    // if (index < 0 || index >= len) {
                    //     logError(token.loc, `'${token.txt}' the index ${index} is out of array bounds [0..${len}]`);
                    //     exit();
                    // }

                    simEnv.dataStack.push(address + index * sizeOfElement);
                    simGetWordPointedByTOS(simEnv, childType[1], 0);
                } else {
                    const index = stackPop(simEnv);
                    const addr = stackPop(simEnv);
                    const len = stackPop(simEnv);

                    // 2024-03-21 This cannot stay: when there is a  parameter substitution in a macro
                    //            like 'a String => 'a "" we cannot infer the string lenght
                    // if (index < 0 || index >= len) {
                    //     logError(token.loc, `'${token.txt}' the index ${index} is out of string bounds [0..${len}]`);
                    //     exit();
                    // }
                    const newAddr = storeStringOnHeap(simEnv, String.fromCharCode(simEnv.memory[addr + index]));
                    registerWordMetadata(simEnv, newAddr, 1, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(1);
                    simEnv.dataStack.push(newAddr);
                }
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, 2);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || (childType instanceof Array && (childType[0] === "array" || childType[0] === "word")))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string or word, it's a ${humanReadableType(childType)}`);
                    exit();
                }

                if (childType instanceof Array && childType[0] === "array") {
                    const sizeOfElement = sizeOfValueType(token.context!, childType[1], target, true, 1);
                    if (target === "c64") {
                        return [
                            // len, address, index on the stack
                            ...c64IndexTimesElementSizeAsm(sizeOfElement),
                            "JSR ADD16",                // len, address + index * sizeof(el)
                            "LDA STACKBASE + 1,X",
                            "STA STACKBASE + 3,X",
                            "LDA STACKBASE + 2,X",
                            "STA STACKBASE + 4,X",      // overwrite len with final address
                            "JSR POP16",
                            `; now get the ${humanReadableType(childType[1])} pointed by the tos`
                        ].concat(getAsmForGetWordPointedByTOS(childType[1], 0, target));
                    }

                    if (target === "freebsd") {
                        return [
                            // len, address and index on the stack
                            "pop rbx", // index
                            "pop rax", // address
                            "pop rcx", // len
                            `imul rbx, ${sizeOfElement}`,
                            "add rax, rbx",
                            "push rax",
                            `; now get the ${humanReadableType(childType[1])} pointed by the tos`
                        ].concat(getAsmForGetWordPointedByTOS(childType[1], 0, target));
                    }

                    console.log(`target system '${target}' unknown`);
                    exit();
                } else {
                    if (target === "c64") {
                        // len, address, index on the stack
                        return [
                            "JSR POP16",
                            "LDY STACKACCESS",      // index in Y
                            "JSR SWAP16",           // address, len
                            "JSR POP16",            // drop len
                            "JSR POP16",            // address in STACKACCESS
                            "LDA (STACKACCESS),Y",
                            "TAY",                  // char in Y
                            "LDA #1",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",           // PUSH len 1
                            "LDA HEAPTOP",
                            "STA STACKACCESS",
                            "LDA HEAPTOP+1",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",           // PUSH addr (HEAPTOP)
                            "TYA",
                            "LDY #0",
                            "STA (STACKACCESS),Y",  // save in (HEAPTOP) location
                            "INC STACKACCESS",
                            "BNE AT_STRING_NO_CARRY_@",
                            "INC STACKACCESS+1",
                            "AT_STRING_NO_CARRY_@:",
                        ];
                    }
                    if (target === "freebsd") {
                        return [
                            "pop rbx", // index
                            "pop rax", // address
                            "pop rcx", // len
                            `add rax, rbx`,
                            "mov rcx, [rax]",
                            "mov rax, 1",
                            "push rax",             // push len = 1
                            "call allocate",
                            "push rbx",             // push address
                            "mov [rbx], rcx",       // save the char
                        ]
                    }
                    console.log(`target system '${target}' unknown`);
                    exit();
                }


            }
        },
        "include": {
            txt: "include",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: () => ["string"],
            out: () => "void",
            generateChildPreludeAsm: () => [],
            generateAsm: () => []
        },
        "return": {
            txt: "return",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                return getReturnTypeOfAWord(token.childs[0]);
            },
            generateChildPreludeAsm: () => [],
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) return []; // the global context

                // return should release all the contexts space until reach the ref block
                let sizeToRelease = sizeOfContextWithMetadata(token.context, target);
                let context = token.context;
                while (context.element?.type !== "ref_block" && context.parent !== undefined) {
                    context = context.parent;
                    sizeToRelease += sizeOfContextWithMetadata(context, target);
                    if (context.element === undefined) {
                        logError(token.loc, `'${token.txt}' is not inside a function`);
                        exit();
                    }
                    token = context.element;
                }
                if (target === "c64") {
                    const asmReleaseSpace = sizeToRelease === 0 ? ["; no stack memory to release"] : [
                        `; release ${sizeToRelease} on the stack`,
                        "LDA CTX_SP16",
                        "CLC",
                        `ADC #${sizeToRelease}`,
                        "STA CTX_SP16",
                    ];
                    return asmReleaseSpace.concat([
                        `RTS`,
                    ]);
                }
                if (target === "freebsd") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${sizeToRelease}`,
                        "mov [ctx_stack_rsp], rax",
                        "mov rax, rsp",
                        "mov rsp, [ret_stack_rsp]",
                        "ret",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is global?`);
                    exit();
                }

                // return should release all the contexts space until reach the ref block
                let context = token.context;
                let sizeToRelease = sizeOfContextWithMetadata(token.context, "sim");
                while (context.element?.type !== "ref_block" && context.parent !== undefined) {
                    context = context.parent;
                    sizeToRelease += sizeOfContextWithMetadata(context, "sim");
                    if (context.element === undefined) {
                        logError(token.loc, `'${token.txt}' is not inside a function`);
                        exit();
                    }
                    token = context.element;
                }

                simEnv.ctxStack.length -= sizeToRelease;
                const retToken = simEnv.retStack.pop();
                if (retToken === undefined) {
                    logError(token.loc, `'${token.txt}' ret stack underflow`);
                    exit();
                }
                return [retToken, true];
            }
        },
        "syscall3": {
            txt: "syscall3",
            expectedArity: 3,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["number", "number", "number"],
            out: () => "number",
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) return []; // the global context

                if (target === "c64") {
                    logError(token.loc, `'${token.txt}' is not implemented in C64`);
                    exit();
                }
                if (target === "freebsd") {
                    return [
                        "pop rsi",
                        "pop rdi",
                        "pop rax",
                        "syscall",
                        "push rax"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "syscall4": {
            txt: "syscall4",
            expectedArity: 4,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["number", "number", "number", "number"],
            out: () => "number",
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) return []; // the global context

                if (target === "c64") {
                    logError(token.loc, `'${token.txt}' is not implemented in C64`);
                    exit();
                }
                if (target === "freebsd") {
                    return [
                        "pop rdx",
                        "pop rsi",
                        "pop rdi",
                        "pop rax",
                        "syscall",
                        "push rax"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
        },
        "asm": {
            txt: "asm",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 40,
            userFunction: false,
            ins: (token) => {
                if (token.childs.length === 0) {
                    logError(token.loc, `'${token.txt}' is supposed to have at least one parameter`);
                    exit();
                }
                const codeTokenIndex = token.position === "prefix" ? 0 : 1;
                if ((token.childs[codeTokenIndex].type !== "literal" || getReturnTypeOfAWord(token.childs[codeTokenIndex]) !== "string") && (token.childs[codeTokenIndex].type !== "array_block")) {
                    logError(token.childs[codeTokenIndex].loc, `'${token.childs[codeTokenIndex].txt}' is not a literal string nor an array of string`);
                    exit();
                }

                if (token.childs[codeTokenIndex].type === "array_block") {
                    const { ins, out: _out } = getAsmSignature(token.childs[codeTokenIndex]);
                    return ins;
                }
                return [getReturnTypeOfAWord(token.childs[codeTokenIndex])];
            },
            out: (token) => {
                const { ins: _ins, out } = token.position === "prefix" ? getAsmSignature(token.childs[0]) : getAsmSignature(token.childs[1]);
                return out;
            },
            generateChildPreludeAsm: (ast: Token, childIndex: number) => {
                const codeTokenIndex = ast.position === "prefix" ? 0 : 1;
                if (childIndex === codeTokenIndex) return undefined;
                return [];
            },
            generateAsm: (token, target) => {
                const codeTokenIndex = token.position === "prefix" ? 0 : 1;
                if (token.childs[codeTokenIndex].type === "array_block") {
                    const { ins, out } = getAsmSignature(token.childs[codeTokenIndex]);
                    assertChildNumber(token, ins.length);
                } else {
                    assertChildNumber(token, 1);
                }

                const allCode = token.childs[codeTokenIndex].type === "literal" ? [token.childs[codeTokenIndex].txt] : token.childs[codeTokenIndex].childs.map(token => token.txt);

                const regex = /[\!\&](\w+)\b/m;
                const ret = [];
                for (let i = 0; i < allCode.length; i++) {
                    const code = allCode[i];
                    const result = regex.exec(code);
                    if (result === null) {
                        ret.push(code); // no var interpolation
                        continue;
                    }

                    if (result.length !== 2) {
                        logError(token.loc, `'${code}' cannot extract variable name in this code`);
                        exit();
                    }

                    ret.push(`; ASM FOR '${code}'`);
                    const captured = result[0];
                    const varName = result[1];
                    const getAddress = captured[0] === "&";
                    const varDef = getWordDefinition(token.context, varName);
                    if (varDef === undefined) {
                        logError(token.loc, `Cannot find declaration for word '${varName}' inside ASM instruction '${code}', compiler error`);
                        exit();
                    }
                    if (varDef.type !== "value") {
                        logError(token.loc, `the word '${varName}' inside ASM instruction '${code}' refers to a '${varDef.type}', compiler error`);
                        exit();
                    }
                    //const offset = getWordOffset(token.context, varName, target);
                    if (target === "c64") {
                        const instruction = code.trim().substring(0, 3).toUpperCase();
                        if (WORD_ADDRESSING_SCHEME === "FIXED") {
                            const address = varDef.address;
                            const pushAddressOnSA = [`LDY ${address}`, `STY STACKACCESS`, `LDY ${address + 1}`, `STY STACKACCESS+1`];
                            switch (instruction) {
                                case "ADR":
                                    ret.push(...[
                                        `LDY #<${address}`,
                                        `STY STACKACCESS`,
                                        `LDY #>${address + 1}`,
                                        `STY STACKACCESS+1`
                                    ]);
                                    break;
                                case "INC":
                                    ret.push(code.replace(captured, String(address)));
                                    break;
                                case "DEC":
                                    ret.push(code.replace(captured, String(address)));
                                    break;
                                case "LDY":
                                    if (getAddress) {
                                        // LDY &n
                                        ret.push(code.replace(captured, String(address)));
                                    } else {
                                        // LDY !add
                                        ret.push(...pushAddressOnSA);
                                        ret.push(`LDY #0`, `LDA (STACKACCESS),Y`, `TAY`);
                                    }
                                    break;
                                case "LDA":
                                    if (getAddress) {
                                        // LDA &n
                                        ret.push(code.replace(captured, String(address)));
                                    } else {
                                        // LDA !add
                                        ret.push(...pushAddressOnSA);
                                        ret.push(`LDY #0`, `LDA (STACKACCESS),Y`);
                                    }
                                    break;
                                case "STA":
                                    if (getAddress) {
                                        // STA &n
                                        ret.push(code.replace(captured, String(address)));
                                    } else {
                                        // STA !n
                                        ret.push(...pushAddressOnSA);
                                        ret.push("LDY #0", "STA (STACKACCESS),Y");
                                    }
                                    break;
                                default:
                                    logError(token.loc, `No var interpolation for this asm code '${code}' `);
                                    exit();
                            }
                        } else if (varDef.global) {
                            switch (instruction) {
                                case "ADR":
                                    ret.push(...[
                                        `LDA #<${getAsmVarName(varDef.token)}`,
                                        'STA STACKACCESS',
                                        `LDA #>${getAsmVarName(varDef.token)}`,
                                        `STA STACKACCESS+1`,
                                        "JSR PUSH16"
                                    ]);
                                    break;
                                case "INC":
                                    ret.push(`INC ${getAsmVarName(varDef.token)}`);
                                    break;
                                case "DEC":
                                    ret.push(`DEC ${getAsmVarName(varDef.token)}`);
                                    break;
                                case "LDA":
                                    ret.push(`LDA ${getAsmVarName(varDef.token)}`);
                                    break;
                                case "STA":
                                    ret.push(
                                        `LDY ${getAsmVarName(varDef.token)}`,
                                        `STY STACKACCESS`,
                                        `LDY ${getAsmVarName(varDef.token)}+1`,
                                        `STY STACKACCESS+1`,
                                        "LDY #0",
                                        "STA (STACKACCESS),Y"
                                    );
                                    break;
                                default:
                                    logError(token.loc, `No var interpolation for this asm code '${code}' `);
                                    exit();
                            }
                        } else {
                            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                            switch (instruction) {
                                case "ADR":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    break;
                                case "INC":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "CLC",
                                        "LDA (STACKACCESS),Y",
                                        "ADC #1",
                                        "STA (STACKACCESS),Y",
                                    );
                                    break;

                                case "DEC":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "SEC",
                                        "LDA (STACKACCESS),Y",
                                        "SBC #1",
                                        "STA (STACKACCESS),Y",
                                    );
                                    break;

                                case "LDA":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "LDA (STACKACCESS),Y"
                                    );
                                    break;
                                case "STA":
                                    ret.push("PHA");
                                    ret.push(...getAsmForGetWordLocalUsingOffsetAndLevel(varDef.internalType, token, varDef.token, false, offset, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "PLA",
                                        "STA (STACKACCESS),Y"
                                    );
                                    break;
                                default:
                                    logError(token.loc, `No var interpolation for this asm code '${code}' `);
                                    exit();

                            }
                        }
                    } else if (target === "freebsd") {
                        const asmGetAddr = getAsmAddressOfWord(token, varDef, varName, target);
                        logError(token.loc, `'${token.txt}' asm in freebsd tbd`);
                        exit();
                    } else {
                        console.log(`target system '${target}' unknown`);
                        exit();
                    }

                }
                return ret;

            },
            preprocessTokens: (sequence, vocabulary) => {
                if (sequence[0].type === "asm") {
                    // prefix
                    if (sequence[1].type === "block") {
                        sequence[1].type = "array_block";
                        addInstrData(sequence[1], vocabulary);
                        return;
                    }
                } else if (sequence[1].type === "asm") {
                    // infix or postfix
                    if (sequence[2].type === "block") {
                        sequence[2].type = "array_block";
                        addInstrData(sequence[2], vocabulary);
                        return;
                    }
                }

            },
            sim: (simEnv, token) => {
                stackPop(simEnv);
                stackPop(simEnv);
            }
        },
        "debug": {
            txt: "debug",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 1000,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: (token, target) => {
                return [
                    "__debug:",
                    "JMP __debug"
                ];
            },
            sim: (simEnv, ast) => {

            },
        },
        "typeof": {
            txt: "typeof",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 1000,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                return [child.out!];
            },
            out: () => "string",
            generateAsm: (token) => {
                logError(token.loc, "typeof is  implemented only in sim mode");
                exit();
            },
            sim: (simEnv, token) => {
                const child = token.childs[0];
                const typeToPush = humanReadableType(child.out);
                simEnv.dataStack.push(typeToPush.length);
                const addr = storeStringOnHeap(simEnv, typeToPush);
                registerWordMetadata(simEnv, addr, typeToPush.length, syntheticWordMetadata(simEnv, token));
                simEnv.dataStack.push(addr);
            },
            simPreludeChild: () => false
        },
        "error": {
            // error, in two forms with different arity (see
            // resolveErrorArity), returning the internal never
            // type so it works as statement and in expression
            // position:
            // - error Word String: compile-time only, inside a
            //   macro. Stops compilation reporting the message
            //   at the provenance location of the word passed
            //   (e.g. error vals at i "..." points at the
            //   offending captured token). Reaching runtime
            //   codegen is a clear compile error.
            // - error String: runtime trap. Blocks execution
            //   printing the message and this token's source
            //   position: exception in the simulator as target,
            //   print and halt on C64, print and exit(1) on
            //   FreeBSD. Executed inside a macro at compile
            //   time it is a clear misuse error.
            txt: "error",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            preprocessTokens: (ast) => {
                const token = ast[0];
                if (token.type === "error" && token.childs.length === 0) {
                    token.expectedArity = resolveErrorArity(token, ast[1], ast[2]);
                    token.expectedArityOut = 1;
                }
            },
            ins: (token) => token.childs.length === 2 ? [["word", "any"], "string"] : ["string"],
            out: () => "never",
            generateAsm: (token, target) => {
                if (token.childs.length === 2) {
                    logError(token.loc, "error with a Word argument can only be used inside a macro at compile time");
                    exit();
                }
                const loc = `${token.loc.filename}:${token.loc.row}:${token.loc.col}`;
                const ret: Assembly = [
                    ...getAsmPrintTopOfStack("string", true, target),
                    ...getAsmPushStringLiteral(loc, target),
                    ...getAsmPrintTopOfStack("string", true, target),
                ];
                if (target === "c64") {
                    ret.push("error_halt@:", "JMP error_halt@");
                } else if (target === "freebsd") {
                    ret.push("mov rax, 1", "mov rdi, 1", "syscall");
                } else {
                    console.log(`target system '${target}' unknown`);
                    exit();
                }
                return ret;
            },
            sim: (simEnv, token) => {
                const msgAddr = stackPop(simEnv);
                const msgLen = stackPop(simEnv);
                const message = readStringFromHeap(simEnv, msgAddr, msgLen);
                if (token.childs.length === 2) {
                    const wordAddr = stackPop(simEnv);
                    const wordLen = stackPop(simEnv);
                    if (!simEnv.compileTimeMacro) {
                        throw new MacroCompileError(
                            "error with a Word argument can only be used inside a macro at compile time",
                            token.loc);
                    }
                    const metadata = lookupWordMetadata(simEnv, wordAddr, wordLen);
                    throw new MacroCompileError(message,
                        metadata?.loc ?? simEnv.macroCallLoc ?? token.loc);
                }
                if (simEnv.compileTimeMacro) {
                    throw new MacroCompileError(
                        `error "${message}" executed inside a macro at compile time: use error word "message" to stop compilation, or splice error "message" into the expansion for a runtime trap`,
                        token.loc);
                }
                throw new MacroCompileError(message, token.loc);
            },
        },
        "gensym": {
            // gensym: usable inside a macro body at compile
            // time; returns a Word (__g1, __g2, ...) unique
            // across the whole compilation, so macro
            // temporaries cannot collide with caller names or
            // with nested expansions. The __ prefix is reserved:
            // user source may neither define nor reference such
            // names (see tokenizer), so a generated name cannot
            // be written or guessed in user code. It never
            // generates runtime code: reaching codegen is a
            // compile error, like error with a Word. In a plain
            // simulator program it simply returns the unique
            // word, which is harmless and useful for testing.
            txt: "gensym",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => [],
            out: () => ["word", "any"],
            generateAsm: (token) => {
                logError(token.loc, "gensym can only be used inside a macro at compile time");
                exit();
            },
            sim: (simEnv, token) => {
                const name = `__g${++gensymIndex}`;
                simEnv.dataStack.push(name.length);
                const addr = storeStringOnHeap(simEnv, name);
                registerWordMetadata(simEnv, addr, name.length, {
                    loc: token.loc,
                    origin: "gensym",
                    expansionId: simEnv.expansionId,
                    scope: token.context,
                });
                simEnv.dataStack.push(addr);
            },
        },
        "any": {
            txt: "any",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => ["word", "any"],
            generateAsm: _token => {
                return []
            },
            sim: (_simEnv, _token) => { }
        },
        "postfix": {
            txt: "postfix",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: _token => {
                return []
            },
            sim: (_simEnv, _token) => { }
        },
        "infix": {
            txt: "infix",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: _token => {
                return []
            },
            sim: (_simEnv, _token) => { }
        },
        "prefix": {
            txt: "prefix",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            generateAsm: _token => {
                return []
            },
            sim: (_simEnv, _token) => { }
        },
        "priority": {
            txt: "priority",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => ["number"],
            out: () => "void",
            generateAsm: _token => {
                return []
            },
            sim: (simEnv, _token) => { stackPop(simEnv) }
        },

    }
    return voc;
}

// ---------------------------------------------------------------------------
// Host interface (Cazzillo Studio spike)
//
// The compiler engine below is host-agnostic except for a handful of
// touchpoints: reading source files (entry + includes), reporting errors,
// and stopping on a fatal error. The Deno CLI (main, at the bottom) uses
// the real filesystem and process exit. An embedding host (the browser
// studio, running in a Web Worker) instead calls compileCazzillo() with
// an in-memory virtual filesystem and receives diagnostics as data.
//
// While a host compilation is running, hostVirtualFiles/hostDiagnostics
// are non-null and logError/exit/readFile/absoluteFileName route through
// them. Outside a host compilation behaviour is exactly the CLI's.
// ---------------------------------------------------------------------------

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
let hostOnProgress: ((progress: CompileProgress) => void) | null = null;
let progressNodesCompiled = 0;
let progressNodesTotal = 0;
function reportProgress(progress: CompileProgress) {
    if (hostOnProgress) hostOnProgress(progress);
}
function countAstNodes(token: Token): number {
    let count = 1;
    for (const child of token.childs) count += countAstNodes(child);
    return count;
}

let hostVirtualFiles: Map<string, string> | null = null;
let hostDiagnostics: CazzilloDiagnostic[] | null = null;
let hostCwd: string | null = null;

function logError(loc: Location, msg: string, warning: boolean = false) {
    if (hostDiagnostics !== null) {
        hostDiagnostics.push({ filename: loc.filename, row: loc.row, col: loc.col, message: msg, warning });
        return;
    }
    const line = loc.filename in sourceCode ? sourceCode[loc.filename].split("\n")[loc.row - 1] : `<cannot retrieve the source line in file ${loc.filename}>`;
    console.log(line);
    console.log(" ".repeat(loc.col - 1) + `^ (row: ${loc.row} col: ${loc.col})`);
    if (warning) {
        console.warn(`(file://${loc.filename}:${loc.row}:${loc.col}) WARNING: ${msg}`);
    } else {
        console.error(`(file://${loc.filename}:${loc.row}:${loc.col}) ERROR: ${msg}`);
    }
}

function exit(): never {
    if (hostDiagnostics !== null) {
        throw new CazzilloCompileError(hostDiagnostics);
    }
    console.trace();
    Deno.exit(1);
}

function identifyToken(vocabulary: Vocabulary, txt: string): { type: TokenType, literalType: ValueType | undefined } | undefined {
    for (const [tokenType, instr] of Object.entries(vocabulary)) {
        if (txt === instr.txt) return { type: tokenType as TokenType, literalType: undefined };
    }

    if (txt.match(/^-?\d+$/)) return { type: "literal", literalType: "number" };
    if (txt.match(/^0x[\dabcdefABCDEF]+$/)) {
        if (txt.length === 4) {
            return { type: "literal", literalType: "byte" };
        } else {
            return { type: "literal", literalType: "number" };
        }
    }
    if (txt.match(/^0b[01]+$/)) return { type: "literal", literalType: "number" };
    if (txt[0] === '"' && txt[txt.length - 1] === '"') return { type: "literal", literalType: "string" };
    if (txt[0] === "'" && txt[txt.length - 1] === "'") return { type: "literal", literalType: ["word", "any"] };
    if (txt[txt.length - 1] === ":") return { type: "set_word", literalType: undefined };
    if (txt[0] === "'") return { type: "lit_word", literalType: undefined };
    if (txt === "true" || txt === "false") return { type: "literal", literalType: "bool" };

    return { type: "word", literalType: undefined };
}

function absoluteFileName(path: string): string {
    path = path.trim();
    if (path[0] !== "/") {
        const cwd = hostCwd ?? (typeof Deno !== "undefined" ? Deno.cwd() : "");
        path = cwd + "/" + path;
    }

    const parts = path.split("/").filter(part => part !== "" && part !== ".");
    for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i] === ".." && i > 0) {
            parts.splice(i - 1, 2);
            i--;
        }
    }
    return "/" + parts.join("/");
}

// Synchronous on purpose: the whole parse pipeline below is sync, so a
// compilation is one straight-line computation with no promise churn in
// the hot recursion (groupFunctionToken/parseBlock run tens of thousands
// of times per program, and per-call async overhead is far higher on
// SpiderMonkey than on V8). The only real I/O is include files, read
// synchronously here; the studio's virtual filesystem is in memory.
function readFile(filename: string): string {
    if (hostVirtualFiles !== null) {
        const source = hostVirtualFiles.get(filename);
        if (source === undefined) {
            logError({ filename, row: 1, col: 1 }, `file not found in virtual filesystem: ${filename}`);
            exit();
        }
        sourceCode[filename] = source;
        return source;
    }
    const source = Deno.readTextFileSync(filename);
    sourceCode[filename] = source;
    return source;
}

// exemptReservedWords is for macro expansion output pieces
// (step 2): generated names (__either, gensym temporaries)
// are tokenised piece by piece with their true provenance
// filename, so the reserved-prefix ban needs an explicit
// exemption instead of a pseudo-file name.
function tokenizer(source: string, filename: string, vocabulary: Vocabulary, exemptReservedWords = false): AST {

    let index = 0;
    let tokenStart = -1;
    let colStart = -1;
    let ret: AST = [];
    let row = 1;
    let col = 1;
    let stringStart = -1;

    const isSpace = (x: string) => " \t\n\r".includes(x);
    const pushToken = (tokenText: string) => {
        const loc = { row, col: colStart, filename };
        const token = identifyToken(vocabulary, tokenText);
        if (token === undefined) {
            logError(loc, `unknown token '${tokenText}'`);
            exit();
        }
        // Out-of-range numeric literal: compile-time error,
        // never a silent truncation. Negatives are modulo
        // notation, so the magnitude may reach the all-ones
        // value (-65535 is 1 on the C64); past that the
        // literal does not fit the target Number width.
        if (token.type === "literal" && token.literalType === "number") {
            const value = parseLiteralBigInt(tokenText);
            const magnitude = value < 0n ? -value : value;
            if (magnitude > numberMask()) {
                logError(loc, `the literal ${tokenText} does not fit in a ${targetNumberWidth}-bit unsigned Number (0..${numberMask()}); negative literals are modulo notation down to -${numberMask()}`);
                exit();
            }
        }
        let txt = tokenText;
        if (token.type === "literal" && (token.literalType === "string" || token.literalType?.[0] === "word")) {
            txt = tokenText.substring(1, tokenText.length - 1);
        } else if (token.type === "set_word") {
            txt = tokenText.substring(0, tokenText.length - 1);
        } else if (token.type === "lit_word") {
            txt = tokenText.substring(1);
        }
        // Reserved __ prefix: user source may neither define
        // nor reference a word starting with __, so gensym
        // temporaries (__g1, ...) and compiler internals
        // (__either, __foreach_*) cannot be written, guessed
        // or captured by user code. Exempt are macro expansion
        // output pieces (exemptReservedWords, generated
        // definitions and references pass through here) and
        // lib/core.cazz, the system library file that
        // legitimately mentions __either. String literals
        // containing __ are not word mentions and stay legal.
        const isWordMention = token.type === "word" || token.type === "lit_word" || token.type === "set_word"
            || (token.type === "literal" && token.literalType?.[0] === "word");
        const isExemptFile = exemptReservedWords
            || filename.endsWith("/lib/core.cazz");
        if (isWordMention && txt.startsWith("__") && !isExemptFile) {
            logError(loc, `word '${txt}' starts with '__', which is reserved for compiler and macro-generated names`);
            exit();
        }
        const toPush = { type: token.type, txt, sourceTxt: tokenText, loc, internalValueType: token.literalType, childs: [] };
        ret.push(toPush);
        return toPush;
    };

    let previousToken: Token | undefined = undefined;
    let currentToken: Token | undefined = undefined;
    while (index < source.length) {
        const char = source[index];

        if (isSpace(char)) {
            if (tokenStart > -1) {
                // space but was parsing a word
                previousToken = currentToken;
                currentToken = pushToken(source.substring(tokenStart, index));
                tokenStart = -1;
                colStart = -1;
            }
        } else {
            // not space, start parsing a word
            if (char === "/" && index + 1 < source.length && source[index + 1] === "/") {
                while (index < source.length && source[index] !== "\n") index++;
                col = 0;
                row++;
            } else if (char === ";") {
                while (index < source.length && source[index] !== "\n") index++;
                col = 0;
                row++;
            } else if (char === ":" && index + 1 < source.length && source[index + 1] === "[") {
                const loc = { row, col, filename };
                ret.push({ type: "open_ref_brackets", txt: ":[", sourceTxt: ":[", loc, childs: [] });
                index++;
                col++;
            } else if (char === "'" && index + 1 < source.length && source[index + 1] === "[") {
                const loc = { row, col, filename };
                ret.push({ type: "open_lit_brackets", txt: "'[", sourceTxt: "'[", loc, childs: [] });
                index++;
                col++;
            } else if (char === "[") {
                const loc = { row, col, filename };
                ret.push({ type: "open_brackets", txt: "[", sourceTxt: "[", loc, childs: [] });
            } else if (char === "]") {
                if (tokenStart > -1) {
                    // space but was parsing a word
                    previousToken = currentToken;
                    currentToken = pushToken(source.substring(tokenStart, index));
                    tokenStart = -1;
                    colStart = -1;
                }
                const loc = { row, col, filename };
                ret.push({ type: "close_brackets", txt: "]", sourceTxt: "]", loc, childs: [] });
            } else if (char === '"' && tokenStart === -1) {
                // starting a string
                colStart = col;
                stringStart = index;
                index++;
                col++;
                let collectString = "\"";
                while (index < source.length && source[index] !== '"') {
                    if (source[index] === "\\") {
                        index++;
                        col++;
                    }
                    collectString += source[index];
                    index++;
                    col++;
                }
                collectString += "\"";
                previousToken = currentToken;
                //currentToken = pushToken(source.substring(stringStart, index + 1));
                currentToken = pushToken(collectString);
                if (previousToken?.type === "include" && currentToken.type === "literal" && currentToken.internalValueType === "string") {
                    //do include
                    const filename = absoluteFileName(currentToken.txt);
                    const source = readFile(filename);
                    const included = tokenizer(source, filename, vocabulary);
                    ret.pop(); // pop the string
                    ret.pop(); // ... and "include"
                    ret = ret.concat(included);
                }
            } else {
                if (tokenStart === -1) {
                    colStart = col;
                    tokenStart = index;
                }
            }
        }

        index++;
        col++;
        if (char === "\n") {
            col = 1;
            row++;
        }
    }
    if (tokenStart > -1) {
        previousToken = currentToken;
        currentToken = pushToken(source.substring(tokenStart));
    }

    return ret;
}

function traverseAst(ast: AST, filter: (t: Token) => boolean, prevent: (t: Token) => boolean): Token[] {
    const ret: Token[] = [];
    for (let i = 0; i < ast.length; i++) {
        const token = ast[i];
        if (prevent(token)) continue;
        if (filter(token)) ret.push(token);
        ret.push(...traverseAst(token.childs, filter, prevent));
    }
    return ret;
}

function resetRecurFunctionIndex(token: Token) {
    const refBlocks = traverseAst(token.childs, token => token.type === "ref_block", _token => false);
    refBlocks.forEach(refBlock => refBlock.functionIndex = undefined);
}

function assignTopContext(token: Token, context: Context) {
    if (isABlock(token)) return;
    token.context = context;
    for (let i = 0; i < token.childs.length; i++) {
        assignTopContext(token.childs[i], context);
    }
}

function tokenToString(token: Token): string {

    if (token.type === "group") {
        return token.childs.map(child => tokenToString(child)).join(" ");
    }
    if (isABlock(token)) {
        if (token.type === "prog") return token.childs.map(child => tokenToString(child)).join(" ");
        const prefix = token.type === "ref_block" ? ":[" : token.type === "word_block" ? "'[" : "[";
        return prefix + token.childs.map(child => tokenToString(child)).join(" ") + "]";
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

function typeToStrType(type: ValueType): string {
    switch (type) {
        case "number": return "Number";
        case "byte": return "Byte";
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
            if (type[0] === "usertype") return type[1];
            if (type[0] === "array") return "array " + typeToStrType(type[1]);
            if (type[0] === "word") {
                return type[1] === "any" ? "Word any" : "Word " + typeToStrType(type[1]);
            }
    }
    console.log(`Cannot get the Type of ${humanReadableType(type)}`);
    exit();

}


function typeToDefaultValueCode(varName: String, type: ValueType): string {

    if (type === "string") return `'${varName} ""`;
    if (type === "bool") return `'${varName} false`;
    if (type === "byte") return `'${varName} 0 !<`;
    if (type === "number") return `'${varName} 0`;
    if (type === "void" || type === "never" || type === "addr" || type === "record") {
        console.log(`Cannot get a default value for type '${humanReadableType(type)}'`);
        exit();
    }
    if (type[0] === "array") {
        const arrayType = typeToStrType(type[1]);
        return `'${varName} array 0 ${arrayType}`;
    }
    if (type[0] === "word") {
        const auxDef = "'$$ " + typeToStrType(type);
        return `${auxDef} '${varName} '$$'`;
    }
    if (type[0] === "usertype") {
        return `'${varName} new ${typeToStrType(type)} []`;
    }
    console.log(`Cannot get a default value for type '${humanReadableType(type)}'`);
    exit();
}

function getLastTokenBlock(ast: Token): Token {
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

// Deep clone of a token tree for macro expansion input: loc,
// txt, type and metadata are preserved (this is what lets
// macro body tokens keep the true location of the macro
// definition), while links into the original program
// (parent/sibling, function signature, sim caches) are cut.
// Contexts are cut too: the expansion program rebuilds a
// fresh context tree (assignExpansionContexts), otherwise
// re-registering definitions would collide with the original
// program's definitions. Captured tokens keep their scope
// identity in their metadata instead.
function cloneTokenTree(token: Token): Token {
    return {
        ...token,
        context: undefined,
        childs: token.childs.map(child => cloneTokenTree(child)),
        parent: undefined,
        sibling: undefined,
        index: undefined,
        functionSignature: undefined,
        auxSimValue: undefined,
    };
}

function markCapturedTokens(token: Token, expansionId: number) {
    // Captured tokens are source relative to this expansion
    // even when an outer template produced them (their names
    // were already renamed by the outer expansion's hygiene):
    // keep their true location, but this expansion must not
    // rename them again. A binder passed to an inner macro
    // (loop 'k' from a template) therefore stays the name
    // the outer expansion chose.
    token.metadata = {
        ...token.metadata,
        loc: token.metadata?.loc ?? token.loc,
        origin: "source",
        expansionId,
        scope: token.metadata?.scope ?? token.context,
        // A group boundary from an outer splice does not
        // travel into this expansion through capture: the
        // inner splice creates its own group.
        groupId: undefined,
        segments: undefined,
    };
    token.childs.forEach(child => markCapturedTokens(child, expansionId));
}

// Fresh context tree for the expansion program: blocks,
// ref_blocks, records and array_blocks open a child context,
// word_blocks share the enclosing one, every other token
// belongs to the enclosing context.
function assignExpansionContexts(token: Token, parent: Context) {
    if (token.type === "block" || token.type === "ref_block" || token.type === "record" || token.type === "array_block") {
        const own = createNewContext(parent);
        token.context = own;
        token.childs.forEach(child => assignExpansionContexts(child, own));
    } else if (token.type === "word_block" || token.type === "group") {
        token.context = parent;
        token.childs.forEach(child => assignExpansionContexts(child, parent));
    } else {
        token.context = parent;
        token.childs.forEach(child => assignExpansionContexts(child, parent));
    }
}

// Definition-site aliases must also resolve inside the
// expansion program: definitions in scope are re-grouped
// there, and a definition whose body contains an alias
// reference (from an earlier expansion) would otherwise fail
// with unknown word. Register each alias at the
// expansion-program context of the owner's level, as a
// placeholder pointing at the caller definition;
// refreshDefinitionAliases repoints it at the fresh
// definition when the original registers there. Called when
// a template is built (before grouping the appended
// definition) and again on each expansion's clone, so
// aliases created after the template was built are present
// too.
function registerDefinitionAliasPlaceholders(astProgram: Token) {
    if (definitionAliasRegistry.size === 0) return;
    const rootContext = astProgram.context!;
    const levelContexts = new Map<number, Context>([[0, rootContext]]);
    const collectLevels = (token: Token) => {
        if (token.context !== undefined && !levelContexts.has(token.context.level)) {
            levelContexts.set(token.context.level, token.context);
        }
        token.childs.forEach(collectLevels);
    };
    astProgram.childs.forEach(collectLevels);
    for (const [alias, info] of definitionAliasRegistry) {
        const ctx = levelContexts.get(info.ownerContext.level) ?? rootContext;
        if (ctx.varsDefinition[alias] === undefined) {
            ctx.varsDefinition[alias] = info.ownerContext.varsDefinition[info.originalName];
            let aliases = contextAliasNames.get(ctx);
            if (aliases === undefined) {
                aliases = new Set();
                contextAliasNames.set(ctx, aliases);
            }
            aliases.add(alias);
        }
    }
}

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
type ExpansionClonePlan = {
    tokens: Token[],
    childIndices: number[][],
    tokenContextIndex: number[],
    contexts: Context[],
    contextParentIndex: number[],
    contextElementIndex: number[],
};
function buildExpansionClonePlan(template: Token): ExpansionClonePlan {
    const tokens: Token[] = [];
    const childIndices: number[][] = [];
    const tokenContextIndex: number[] = [];
    const contexts: Context[] = [];
    const contextIndex = new Map<Context, number>();
    const tokenIndex = new Map<Token, number>();
    const indexContext = (context: Context | undefined): number => {
        if (context === undefined) return -1;
        let index = contextIndex.get(context);
        if (index === undefined) {
            index = contexts.length;
            contextIndex.set(context, index);
            contexts.push(context);
        }
        return index;
    };
    const walk = (token: Token): number => {
        const index = tokens.length;
        tokens.push(token);
        tokenIndex.set(token, index);
        childIndices.push([]);
        tokenContextIndex.push(indexContext(token.context));
        childIndices[index] = token.childs.map(walk);
        return index;
    };
    walk(template);
    // Ancestor contexts not carried by any token.
    for (let i = 0; i < contexts.length; i++) {
        indexContext(contexts[i].parent);
    }
    return {
        tokens,
        childIndices,
        tokenContextIndex,
        contexts,
        contextParentIndex: contexts.map(c => indexContext(c.parent)),
        contextElementIndex: contexts.map(c =>
            c.element === undefined ? -1 : tokenIndex.get(c.element) ?? -1),
    };
}
function cloneExpansionProgram(node: ExpansionScopeNode, loc: Location): Token {
    const plan = node.clonePlan!;
    const contexts: Context[] = plan.contexts.map(context => ({
        parent: undefined,
        element: undefined,
        varsDefinition: { ...context.varsDefinition },
        level: context.level,
    }));
    for (let i = 0; i < contexts.length; i++) {
        const parentIndex = plan.contextParentIndex[i];
        if (parentIndex >= 0) contexts[i].parent = contexts[parentIndex];
        const aliases = contextAliasNames.get(plan.contexts[i]);
        if (aliases !== undefined) contextAliasNames.set(contexts[i], new Set(aliases));
    }
    const tokens: Token[] = plan.tokens.map(token => ({
        ...token,
        childs: [],
        parent: undefined,
        sibling: undefined,
        index: undefined,
        auxSimValue: undefined,
    }));
    for (let i = 0; i < tokens.length; i++) {
        tokens[i].childs = plan.childIndices[i].map(j => tokens[j]);
        const contextIndex = plan.tokenContextIndex[i];
        tokens[i].context = contextIndex >= 0 ? contexts[contextIndex] : undefined;
        if (tokens[i].expansionLevelBlock) tokens[i].loc = loc;
    }
    for (let i = 0; i < contexts.length; i++) {
        const elementIndex = plan.contextElementIndex[i];
        if (elementIndex >= 0) contexts[i].element = tokens[elementIndex];
    }
    tokens[0].loc = loc;
    return tokens[0];
}

type ExpansionProgramSnapshot = {
    childs: Array<[Token, Token[], boolean | undefined]>,
    vars: Array<[Context, Record<string, VarDefinitionSpec>]>,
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
type ExpansionSnapshotPlan = {
    tokens: Token[],
    contexts: Context[],
};
const expansionSnapshotPlans = new WeakMap<Token, ExpansionSnapshotPlan>();
function snapshotExpansionProgram(astProgram: Token): ExpansionProgramSnapshot {
    let plan = expansionSnapshotPlans.get(astProgram);
    if (plan === undefined) {
        const tokens: Token[] = [];
        const contexts: Context[] = [];
        const seenContexts = new Set<Context>();
        const walk = (token: Token) => {
            if (token === astProgram || token.expansionLevelBlock || token.type === "ref_block"
                || token.childs.some(child => child.type === "lit_word" || child.type === "struct")) {
                tokens.push(token);
            }
            let context = token.context;
            while (context !== undefined && !seenContexts.has(context)) {
                seenContexts.add(context);
                contexts.push(context);
                context = context.parent;
            }
            token.childs.forEach(walk);
        };
        walk(astProgram);
        plan = { tokens, contexts };
        expansionSnapshotPlans.set(astProgram, plan);
    }
    return {
        childs: plan.tokens.map(token => [token, [...token.childs], token.parameterReversed] as [Token, Token[], boolean | undefined]),
        vars: plan.contexts.map(context => [context, context.varsDefinition] as [Context, Record<string, VarDefinitionSpec>]),
    };
}
function restoreExpansionProgram(snapshot: ExpansionProgramSnapshot) {
    for (const [token, childs, parameterReversed] of snapshot.childs) {
        token.childs = childs;
        token.parameterReversed = parameterReversed;
    }
    for (const [context, varsDefinition] of snapshot.vars) {
        context.varsDefinition = varsDefinition;
    }
}

// Build (once) the expansion-program template for a scope
// node: clone the nearest ancestor scope that already has a
// template, then append every definition between there and
// this node, grouping and typechecking each one once.
// Batching the appends matters: grouping one definition is
// cheap, cloning a library-sized template is not, so a scope
// first reached 55 definitions deep costs one clone, not 55.
// Intermediate scope nodes get no template until an
// expansion actually asks for that exact scope (leaving a
// block returns to a checkpoint node, which then builds from
// its own nearest templated ancestor). Context levels become
// nested blocks, as the old serialized form did with
// brackets: a container's trailing expansionLevelBlock holds
// the next level, and definitions are inserted before it.
function buildExpansionScopeTemplate(
    node: ExpansionScopeNode,
    completeCode: AST,
    vocabulary: Vocabulary,
    loc: Location,
): Token {
    if (node.template !== undefined) return node.template;
    if (node.parent === undefined) {
        const rootContext = createNewContext(undefined);
        const astProgram: Token = {
            type: "prog", txt: "[PROG]", sourceTxt: "[PROG]", loc,
            internalValueType: "void", ins: [], position: "prefix", priority: 0,
            childs: [], context: rootContext,
        } as Token;
        typeCheckBlock(astProgram);
        node.template = astProgram;
        node.clonePlan = buildExpansionClonePlan(astProgram);
        return astProgram;
    }
    // Nearest ancestor with a template (the root always
    // builds immediately, so this terminates).
    let ancestor = node.parent;
    let ancestorDepth = completeCode.length - 1;
    while (ancestor.template === undefined && ancestor.parent !== undefined) {
        ancestor = ancestor.parent;
        ancestorDepth--;
    }
    buildExpansionScopeTemplate(
        ancestor, completeCode.slice(0, ancestorDepth), vocabulary, loc);
    const astProgram = cloneExpansionProgram(ancestor, loc);

    // Appending an overload pushes a signature into the
    // shared function spec it finds; clone the function
    // specs in the existing containers first so new
    // signatures do not leak into the ancestor scope's
    // template, where the overloads are not in scope yet.
    // (A macro expansion inside an appended definition could
    // also define an overload; cloning the container specs
    // covers that too. Containers created during the batch
    // start empty, and specs created during the batch belong
    // to this template already.)
    const cloneFunctionSpecs = (container: Token) => {
        const vars = container.context!.varsDefinition;
        for (const [name, spec] of Object.entries(vars)) {
            if (spec.type === "function") {
                vars[name] = { ...spec, signatures: [...spec.signatures] };
            }
        }
    };
    cloneFunctionSpecs(astProgram);
    {
        let container = astProgram;
        while (container.childs.at(-1)?.expansionLevelBlock) {
            container = container.childs.at(-1)!;
            cloneFunctionSpecs(container);
        }
    }

    const touchedContainers = new Set<Token>([astProgram]);
    let aliasRegistrySize = -1;
    for (let i = ancestorDepth; i < completeCode.length; i++) {
        const definition = completeCode[i];
        const level = definition.context?.level ?? 0;
        // Navigate to (creating if needed) the container
        // holding this context level's definitions.
        let container = astProgram;
        for (let l = 1; l <= level; l++) {
            let nested = container.childs.at(-1);
            if (nested === undefined || !nested.expansionLevelBlock) {
                nested = {
                    type: "block", txt: "[ ]", sourceTxt: "[ ]", loc,
                    position: "prefix", priority: 10, ins: [], childs: [],
                    expansionLevelBlock: true,
                } as Token;
                nested.context = createNewContext(container.context);
                nested.context.element = nested;
                container.childs.push(nested);
            }
            container = nested;
            touchedContainers.add(container);
        }

        // Token input (metadata design step 1): the
        // definition enters as cloned, flattened tokens, not
        // serialized text, keeping its true source location.
        const flattened = flattenTokens([cloneTokenTree(definition)]);
        flattened.forEach(child => assignExpansionContexts(child, container.context!));
        if (definitionAliasRegistry.size !== aliasRegistrySize) {
            registerDefinitionAliasPlaceholders(astProgram);
            aliasRegistrySize = definitionAliasRegistry.size;
        }
        // Group only the appended definition. The definitions
        // argument is the scope prefix, so a macro call
        // inside the new definition expands with the same
        // scope the old whole-program regroup gave it
        // (definitions before it, plus statements accumulated
        // inside its own body).
        groupByExpectedArityOutZero(flattened, vocabulary, completeCode.slice(0, i), true);
        const insertAt = container.childs.at(-1)?.expansionLevelBlock
            ? container.childs.length - 1
            : container.childs.length;
        container.childs.splice(insertAt, 0, ...flattened);
    }
    // Deepest container first: a container's type is its
    // last child's, and the nested level block is that child.
    for (const container of [...touchedContainers]
        .sort((a, b) => (b.context?.level ?? 0) - (a.context?.level ?? 0))) {
        typeCheckBlock(container);
    }
    node.template = astProgram;
    node.clonePlan = buildExpansionClonePlan(astProgram);
    return astProgram;
}

// Hygiene phase 2 (metadata design step 3): rename the
// binders a macro template introduces, and the template
// references to them, uniquely per expansion, before the
// expansion tokens are grouped into the caller program.
// Captured (source) tokens are never renamed, so a caller's
// tmp inside a captured body is not captured by the
// template's tmp, and a binder the caller passed explicitly
// ('{var} in loop, '{v} in forval, the name in def/define)
// keeps meeting the captured references. Gensym names are
// already unique and synthetic (string-built) names are the
// macro author's responsibility (computed names are the
// deferred case of the design); both act as blocking
// declarations that shadow an outer template binder of the
// same name without being renamed themselves. Free template
// references (no template binder in scope) are left alone:
// resolving them in the macro definition context is phase 3.
//
// The walk is scope-aware over the flat expansion tokens:
// bracket sequences are scopes, declarations take effect
// from their position in their sequence (the language has
// no forward references), nested sequences inherit a
// snapshot, and a declaration in an inner sequence shadows
// the outer one with a distinct renamed name. Renamed names
// use the reserved __ prefix, which user source cannot
// write, and keep the original name as a suffix
// (__h<expansionId>_<n>_<name>) so errors mentioning them
// stay readable next to the template location they carry.
type ExpansionSeq = {
    kind: "root" | "block" | "ref_block" | "word_block" | "group",
    items: (Token | ExpansionSeq)[],
};
type TemplateBinding = {
    renamed: string | undefined, // undefined: blocking declaration
    seq: number,
};

function renameTemplateBinders(tokens: AST, expansionId: number): Token[] {
    const isTemplate = (token: Token) =>
        token.metadata?.origin === "template" && token.metadata.expansionId === expansionId;
    const isWordLiteral = (item: Token | ExpansionSeq | undefined): item is Token =>
        item !== undefined && !("items" in item) && item.type === "literal"
        && item.internalValueType instanceof Array && item.internalValueType[0] === "word";
    const isBinderToken = (item: Token | ExpansionSeq | undefined): item is Token =>
        item !== undefined && !("items" in item) && (item.type === "lit_word" || isWordLiteral(item));

    // Bracket tree over the flat tokens. Unbalanced brackets
    // are left for groupSequence to report: the rename then
    // simply sees a best-effort tree.
    const buildSeq = (flat: AST, kind: ExpansionSeq["kind"]): ExpansionSeq => {
        const seqRoot: ExpansionSeq = { kind, items: [] };
        const seqStack: ExpansionSeq[] = [seqRoot];
        for (const token of flat) {
            if (token.type === "group") {
                seqStack.at(-1)!.items.push(buildSeq(token.childs, "group"));
                continue;
            }
            if (token.type === "open_brackets" || token.type === "open_ref_brackets" || token.type === "open_lit_brackets") {
                const seq: ExpansionSeq = {
                    kind: token.type === "open_ref_brackets" ? "ref_block"
                        : token.type === "open_lit_brackets" ? "word_block" : "block",
                    items: [token],
                };
                seqStack.at(-1)!.items.push(seq);
                seqStack.push(seq);
            } else if (token.type === "close_brackets") {
                seqStack.at(-1)!.items.push(token);
                if (seqStack.length > 1) seqStack.pop();
            } else {
                seqStack.at(-1)!.items.push(token);
            }
        }
        return seqRoot;
    };
    const root = buildSeq(tokens, "root");
    let seqIndex = 0;
    let renameIndex = 0;
    const renameToken = (token: Token, renamed: string) => {
        token.txt = renamed;
        token.sourceTxt = token.type === "lit_word" ? "'" + renamed
            : token.type === "set_word" ? renamed + ":"
            : isWordLiteral(token) ? "'" + renamed + "'"
            : renamed;
    };
    // Declare `name` in `env` for sequence `seq`. A template
    // declaration gets a fresh renamed name (reused when the
    // same sequence redeclares it, e.g. function overloads);
    // any other origin blocks the name without renaming.
    const declare = (env: Map<string, TemplateBinding>, seq: number, token: Token): TemplateBinding => {
        const name = token.txt;
        if (isTemplate(token)) {
            const existing = env.get(name);
            if (existing?.renamed !== undefined && existing.seq === seq) {
                renameToken(token, existing.renamed);
                return existing;
            }
            const binding: TemplateBinding = {
                renamed: `__h${expansionId}_${++renameIndex}_${name}`,
                seq,
            };
            env.set(name, binding);
            renameToken(token, binding.renamed!);
            return binding;
        }
        const binding: TemplateBinding = { renamed: undefined, seq };
        env.set(name, binding);
        return binding;
    };
    // Free template references (phase 3): template word /
    // set_word tokens with no template binder in scope and
    // not inside quoted code. doMacro resolves them in the
    // macro definition context.
    const freeReferences: Token[] = [];
    const renameReference = (env: Map<string, TemplateBinding>, token: Token, inWordBlock: boolean) => {
        if (!isTemplate(token)) return;
        const binding = env.get(token.txt);
        if (binding?.renamed !== undefined) {
            renameToken(token, binding.renamed);
        } else if (binding === undefined && !inWordBlock
            && (token.type === "word" || token.type === "set_word")) {
            freeReferences.push(token);
        }
    };

    const walk = (seq: ExpansionSeq, env: Map<string, TemplateBinding>, inWordBlock: boolean, fields: boolean, inheritedSeqId?: number) => {
        const seqId = inheritedSeqId ?? ++seqIndex;
        const items = seq.items;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if ("items" in item) {
                if (item.kind === "group") {
                    // A splice group is not a scope: same env,
                    // same sequence, declarations inside it
                    // stay visible after it.
                    walk(item, env, inWordBlock, fields, seqId);
                } else {
                    walk(item, new Map(env), inWordBlock || item.kind === "word_block", false);
                }
                continue;
            }
            const token = item;
            // {name} placeholders inside quoted code belong to
            // a macro generated by this template: rename them
            // with the binder they refer to.
            if (inWordBlock && isTemplate(token) && token.txt.includes("{")) {
                for (const [name, binding] of env) {
                    if (binding.renamed !== undefined) {
                        token.txt = token.txt.split("{" + name + "}").join("{" + binding.renamed + "}");
                        token.sourceTxt = token.sourceTxt.split("{" + name + "}").join("{" + binding.renamed + "}");
                    }
                }
            }
            // Field names after -> / ->: are not variables.
            if (token.type === "arrow" || token.type === "set_arrow") {
                i++; // skip the field name token
                continue;
            }
            // foreach arr 'i' 'v' [body]: binders scope over
            // the body block only.
            if (token.type === "foreach" && isBinderToken(items[i + 2]) && isBinderToken(items[i + 3])
                && items[i + 4] !== undefined && "items" in items[i + 4]) {
                const bodyEnv = new Map(env);
                const bodySeq = ++seqIndex;
                for (const binder of [items[i + 2] as Token, items[i + 3] as Token]) {
                    if (binder.txt !== "_") declare(bodyEnv, bodySeq, binder);
                }
                const iterable = items[i + 1];
                if (iterable !== undefined && "items" in iterable) walk(iterable, new Map(env), inWordBlock, false);
                else if (iterable !== undefined) renameReference(env, iterable, inWordBlock);
                walk(items[i + 4] as ExpansionSeq, bodyEnv, inWordBlock, false);
                i += 4;
                continue;
            }
            // loop 'k' n '[body] / forval arr 'v' '[body]: the
            // binder scopes over the quoted body only, it is
            // not a definition in the enclosing sequence.
            if (token.type === "word" && (token.txt === "loop" || token.txt === "forval")) {
                const binderAt = token.txt === "loop" ? i + 1 : i + 2;
                const binder = items[binderAt];
                let bodyAt = -1;
                for (let j = binderAt + 1; j < items.length; j++) {
                    const candidate = items[j];
                    if ("items" in candidate && candidate.kind === "word_block") { bodyAt = j; break; }
                    if ("items" in candidate) break;
                }
                if (isBinderToken(binder) && bodyAt > 0) {
                    renameReference(env, token, inWordBlock);
                    const bodyEnv = new Map(env);
                    declare(bodyEnv, ++seqIndex, binder);
                    for (let j = i + 1; j < bodyAt; j++) {
                        if (j === binderAt) continue;
                        const between = items[j];
                        if ("items" in between) walk(between, new Map(env), inWordBlock, false);
                        else renameReference(env, between, inWordBlock);
                    }
                    walk(items[bodyAt] as ExpansionSeq, bodyEnv, inWordBlock, false);
                    i = bodyAt;
                    continue;
                }
            }
            // define 'name '[body]: the defined name is a
            // binder of the enclosing sequence.
            if (token.type === "word" && token.txt === "define" && isWordLiteral(items[i + 1])) {
                renameReference(env, token, inWordBlock);
                declare(env, seqId, items[i + 1] as Token);
                i++;
                continue;
            }
            // struct Name [ 'field Type ... ]: the struct
            // name is a binder, the field names are not.
            if (token.type === "struct" && items[i + 1] !== undefined && !("items" in items[i + 1])) {
                declare(env, seqId, items[i + 1] as Token);
                const fieldSeq = items[i + 2];
                if (fieldSeq !== undefined && "items" in fieldSeq) {
                    walk(fieldSeq, new Map(env), inWordBlock, true);
                    i += 2;
                } else {
                    i++;
                }
                continue;
            }
            // new Name [ 'field value ... ]: Name is a
            // reference, field names are not variables but
            // field values are ordinary code.
            if (token.type === "new" && items[i + 1] !== undefined && !("items" in items[i + 1])) {
                renameReference(env, items[i + 1] as Token, inWordBlock);
                const fieldSeq = items[i + 2];
                if (fieldSeq !== undefined && "items" in fieldSeq) {
                    walk(fieldSeq, new Map(env), inWordBlock, true);
                    i += 2;
                } else {
                    i++;
                }
                continue;
            }
            if (token.type === "lit_word") {
                // In a struct/record field sequence a lit_word
                // is a field name, not a binder. Everywhere
                // else it defines a variable, a function or a
                // parameter of the enclosing sequence.
                if (!fields) declare(env, seqId, token);
                continue;
            }
            if (token.type === "word" || token.type === "set_word") {
                renameReference(env, token, inWordBlock);
            }
        }
    };
    walk(root, new Map(), false, false);
    return freeReferences;
}

function doMacro(vocabulary: Vocabulary, sequence: AST, macroCall: Token): AST {

    // filter definitions and struct
    //const completeCode = sequence.filter(token => token.type === "lit_word" || token.type === "struct");
    const completeCode = sequence.filter(token => token.type === "lit_word" || token.type === "set_word" || token.type === "struct");

    // parameters substitutions
    // A parameter whose name is already defined by an earlier
    // definition in the expansion program (e.g. a function
    // parameter shadowing a global) gets no default declaration:
    // emitting one would be a redefinition error, and the
    // default value is irrelevant because captured/quoted
    // arguments are not executed in the expansion program.
    // A set_word is not a definition, though: it assigns to a
    // variable declared elsewhere, so it must not suppress the
    // parameter's default declaration. Counting it did exactly
    // that, and the assignment carried into the expansion
    // program then referenced a name that was never declared
    // there (Life: parameter assigned, then a comparison macro).
    const definedNames = new Set(
        completeCode
            .filter(token => !isParameter(token) && token.type !== "set_word")
            .map(token => token.txt)
    );
    for (let i = completeCode.length - 1; i >= 0; i--) {
        const token = completeCode[i];
        if (isParameter(token)) {
            if (definedNames.has(token.txt)) {
                completeCode.splice(i, 1);
                continue;
            }
            definedNames.add(token.txt);
            let defaultDefinition = parameterDefaultCache.get(token);
            if (defaultDefinition === undefined) {
                const declareCode = typeToDefaultValueCode(token.txt, getReturnTypeOfAWord(token.childs[0]));
                const tokens = tokenizer(declareCode, token.loc.filename, vocabulary);
                tokens.forEach(t => t.loc = token.loc);
                let definition = groupSequence(token.loc.filename, tokens, vocabulary);
                groupByExpectedArityOutZero(definition.childs, vocabulary, [], false);
                definition.childs[0].context = token.context;
                defaultDefinition = definition.childs[0];
                parameterDefaultCache.set(token, defaultDefinition);
            }
            completeCode[i] = defaultDefinition;
        }
    }

    // Incremental expansion scope: the definitions in scope
    // are one persistent structure growing with the parser
    // (see ExpansionScopeNode). The template for this exact
    // scope prefix was built by appending definitions one at
    // a time, each grouped once; this expansion runs on
    // the template and restores it. The expansion id
    // is allocated before building, as before, so macro calls
    // nested inside a definition being appended expand after
    // their outer expansion.
    const expansionId = ++macroExpansionIndex;
    reportProgress({ phase: "parsing", macrosExpanded: macroExpansionIndex });
    const scopeNode = expansionScopeNodeFor(completeCode);
    const astProgram = buildExpansionScopeTemplate(scopeNode, completeCode, vocabulary, macroCall.loc);
    astProgram.loc = macroCall.loc;
    registerDefinitionAliasPlaceholders(astProgram);

    // Captured/quoted arguments and word literals passed by the
    // caller carry source provenance into the expansion, so
    // error can point at the exact captured token.
    macroCall.childs.forEach(child => {
        if (child.type === "word_block") child.childs.forEach(element => markCapturedTokens(element, expansionId));
        else if (child.type === "literal" && child.out instanceof Array && child.out[0] === "word") markCapturedTokens(child, expansionId);
    });
    const newCall = cloneTokenTree(macroCall);
    // A definition-site alias call executes in the expansion
    // program under the original name: the alias entry lives
    // in the caller program's contexts, not in the fresh
    // expansion-program contexts.
    const callAlias = definitionAliasRegistry.get(macroCall.txt);
    if (callAlias !== undefined) {
        newCall.txt = callAlias.originalName;
        newCall.sourceTxt = callAlias.originalName;
    }
    const block = getLastTokenBlock(astProgram);
    assignTopContext(newCall, block.context!);
    newCall.childs.forEach(child => {
        if (child.type === "word_block") assignExpansionContexts(child, block.context!);
    });
    typeCheck(newCall, vocabulary);
    // Run on the shared template, restoring it afterwards:
    // the call append, unused-definition removal, link
    // building and simulator caches must not leak into the
    // next expansion with this scope.
    const snapshot = snapshotExpansionProgram(astProgram);
    let returnedWords: MacroExpansionWord[];
    try {
        block.childs.push(newCall);
        checkForUnusedCode(astProgram);

        if (verboseLogging()) {
            console.log("------------------------");
            console.log(tokenToString(astProgram));
        }

        buildLinks(astProgram, undefined);
        returnedWords = sim(vocabulary, astProgram, true, undefined, false, false, true, expansionId, macroCall.loc);
    } catch (e) {
        if (e instanceof MacroCompileError) {
            // The macro rejected its input: report at the
            // provenance location carried by the error (the
            // exact captured token, or the macro definition).
            logError(e.loc, e.message);
            exit();
        }
        throw e;
    } finally {
        restoreExpansionProgram(snapshot);
    }

    // Expansion output as word+metadata (step 2): each
    // returned word is tokenised on its own and every token
    // inherits the provenance of the segment it came from,
    // so errors in the expansion point at true locations
    // (template at the macro definition, captured tokens at
    // the caller source, synthetic words at the call site)
    // and no macro_expanded_at_... pseudo-file exists. A
    // multi-token word is tokenised as one piece and its
    // tokens inherit that word's metadata.
    const flatTokens: AST = [];
    for (const word of returnedWords) {
        const pieceTokens = tokenizer(word.text, word.metadata.loc.filename, vocabulary, true);
        if (pieceTokens.length === 0 && word.metadata.groupId !== undefined) {
            // Splice of an empty array Word: an empty group,
            // a no-op as statement and a void type error in
            // expression position.
            flatTokens.push({
                type: "group", txt: "", sourceTxt: "", loc: word.metadata.loc,
                position: "prefix", priority: 150, ins: [], out: "void",
                expectedArity: 0, expectedArityOut: 0, childs: [],
                metadata: word.metadata,
            } as Token);
            continue;
        }
        const lines = word.text.split("\n");
        for (const token of pieceTokens) {
            let offset = token.loc.col - 1;
            for (let row = 1; row < token.loc.row; row++) offset += lines[row - 1].length + 1;
            // Provenance of the token name, not of leading
            // punctuation: in '{var} the quote is a template
            // chunk but the binder name carries the passed
            // word's provenance, and hygiene must see that.
            const nameAt = word.text.substring(offset, offset + token.sourceTxt.length).search(/[A-Za-z0-9_]/);
            if (nameAt > 0) offset += nameAt;
            const segment = word.metadata.segments?.find(seg => offset >= seg.start && offset < seg.end);
            const metadata = segment?.metadata ?? word.metadata;
            token.loc = metadata.loc;
            token.metadata = metadata;
            flatTokens.push(token);
        }
    }
    // Structural splice (step 4): wrap each maximal run of
    // tokens carrying the same groupId in a transparent
    // group node. The group has no scope and no context of
    // its own; it only stops priority grouping from crossing
    // the splice boundary. Duplicating a splice duplicates
    // the group (each {name} occurrence materialised with a
    // fresh groupId).
    const tokens: AST = [];
    for (let i = 0; i < flatTokens.length; i++) {
        const groupId = flatTokens[i].metadata?.groupId;
        if (groupId === undefined || flatTokens[i].type === "group") {
            tokens.push(flatTokens[i]);
            continue;
        }
        const childs: AST = [];
        while (i < flatTokens.length && flatTokens[i].metadata?.groupId === groupId
            && flatTokens[i].type !== "group") {
            childs.push(flatTokens[i]);
            i++;
        }
        i--;
        tokens.push({
            type: "group", txt: childs.map(t => t.txt).join(" "),
            sourceTxt: childs.map(t => t.sourceTxt).join(" "),
            loc: childs[0].loc, position: "prefix", priority: 150,
            ins: [], expectedArity: 0, childs,
            metadata: { ...childs[0].metadata!, groupId },
        } as Token);
    }
    // Hygiene phase 2: rename template binders (and their
    // template references) uniquely for this expansion.
    const freeReferences = renameTemplateBinders(tokens, expansionId);
    // Hygiene phase 3: free template references resolve in
    // the context where the macro was defined, not at the
    // call site. Each is renamed to a reserved alias
    // registered in the owning context of the definition
    // visible there (see definitionAliasRegistry), so caller
    // shadowing of the same name does not capture the
    // template, while captured (source) references keep
    // resolving at the call site. A free template reference
    // with no definition in the definition context is an
    // error: a dependency on the caller must be passed
    // explicitly (binder-explicit principle, no introduce).
    // Resolution happens at expansion time in the definition
    // context, so a definition added to that same context
    // after the macro definition but before the call (or an
    // overload added then) is the one seen; there is no
    // snapshot at definition time.
    if (freeReferences.length > 0) {
        const macroAlias = definitionAliasRegistry.get(macroCall.txt);
        let definitionContext: Context | undefined;
        if (macroAlias !== undefined) {
            definitionContext = macroAlias.ownerContext;
        } else {
            const candidates = sequence.filter(token =>
                token.type === "lit_word" && token.txt === macroCall.txt
                && token.childs[0]?.type === "ref_block");
            definitionContext = candidates.at(-1)?.context ?? macroCall.context;
        }
        for (const token of freeReferences) {
            const name = token.txt;
            if (name.startsWith("__")) continue;
            let ownerContext: Context | undefined = definitionContext;
            while (ownerContext !== undefined
                && ownerContext.varsDefinition[name] === undefined) {
                ownerContext = ownerContext.parent;
            }
            if (ownerContext === undefined) {
                logError(token.loc, `macro '${macroCall.txt}': template reference '${name}' is not defined where the macro is defined; pass it explicitly from the call site`);
                exit();
            }
            const alias = definitionAliasName(ownerContext, name);
            if (ownerContext.varsDefinition[alias] === undefined) {
                ownerContext.varsDefinition[alias] = ownerContext.varsDefinition[name];
                definitionAliasRegistry.set(alias, { originalName: name, ownerContext });
                let aliases = contextAliasNames.get(ownerContext);
                if (aliases === undefined) {
                    aliases = new Set();
                    contextAliasNames.set(ownerContext, aliases);
                }
                aliases.add(alias);
            }
            token.txt = alias;
            token.sourceTxt = token.type === "set_word" ? alias + ":" : alias;
        }
    }
    if (verboseLogging()) {
        const callStr = (macroCall.txt + " " + macroCall.childs.map(t => tokenToString(t)).join(" ")).trim();
        const expandStr = tokens.map(token => tokenToString(token)).join(" ");
        console.log(`macro ${callStr} expanded as ${expandStr}`);
    }
    const ast = groupSequence(macroCall.loc.filename, tokens, vocabulary, macroCall.context);
    return ast.childs;
}

function flattenTokens(tokens: AST): AST {
    const ret: AST = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === undefined) continue;
        const childs = token.childs;
        token.ins = token.type === "literal" ? token.ins : undefined;
        // token.ins = undefined;
        // A record is block-like: its childs are the field
        // definitions, already grouped. Flattening it as a leaf
        // would empty the record and scatter the fields into the
        // surrounding sequence, where checkForUnusedCode then
        // removes them as unused definitions (new Entity inside
        // a loop macro expansion lost every field this way).
        // Flattening inside instead restores the source form
        // ('pos 1024 'life 100 ...), which regroups as fields.
        if (token.type === "block" || token.type === "ref_block" || token.type === "prog" || token.type === "array_block" || token.type === "word_block" || token.type === "record") {
            token.childs = flattenTokens(token.childs);
            ret.push(token);
        } else if (token.type === "group") {
            // A group is block-like for flattening (its childs
            // are a sequence), but it is not a scope: the node
            // itself is kept so the splice boundary survives
            // a macro-expansion rescan.
            token.childs = flattenTokens(token.childs);
            ret.push(token);
        } else {
            token.childs = [];
            if (token.position === "infix") {
                ret.push(...flattenTokens([childs[0]]));
                ret.push(token);
                ret.push(...flattenTokens(childs.slice(1)));
            } else if (token.position === "postfix") {
                ret.push(...flattenTokens(childs));
                ret.push(token);
            } else {
                ret.push(token);
                ret.push(...flattenTokens(childs));
            }
        }
    }
    return ret;
};

type ReturnGroupFunctionToken = {
    macroExpansion: false;
    result: Token;
} | {
    macroExpansion: true;
    result: Token[];
}

function changeMacroTokensBasedBySign(functionCall: Token, funcDef: VarDefinitionFunction) {

    const signature = findSuitableSignature(functionCall.childs, funcDef.signatures);
    if (signature === undefined) {
        const strSignatures = funcDef.signatures.map(
            signature => "    " + functionCall.txt + "(" + signature.ins.map(type => humanReadableType(type)).join(", ") + ")"
        ).join("\n");

        const actualSignature = functionCall.txt + "(" + functionCall.childs.map(child => humanReadableType(getReturnTypeOfAWord(child))).join(", ") + ")";
        logError(functionCall.loc, `the word '${functionCall.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
        exit();
    }

    const currentParameters = signature.ins;

    // modify any word in literal and any block in word block
    for (let i = 0; i < currentParameters.length; i++) {
        const currentSignatureType = currentParameters[i];
        const child = functionCall.childs[i];
        const childOuputType = getReturnTypeOfAWord(child);

        if (currentSignatureType instanceof Array) {
            const [sign1, sign2] = currentSignatureType;
            if (sign1 === "array" && sign2 instanceof Array && sign2[0] === "word" && sign2[1] !== "any"
                && !areTypesEqual(currentSignatureType, childOuputType)) {
                // Expression capture (see findSuitableSignature):
                // wrap the unevaluated expression in a word_block
                // so the macro receives it as an array of words
                // and splices it with {param}; it is not executed
                // in the expansion program. Tokens are flattened
                // so the macro can also inspect them one by one.
                if (child.type === "word_block") {
                    // already quoted: '[expr]
                    child.out = currentSignatureType;
                } else if (isABlock(child)) {
                    // cloneTokenTree, not structuredClone: tokens now
                    // carry metadata whose scope references whole
                    // context graphs, and structuredClone would
                    // drag (and blow up) that graph. Contexts are
                    // rebuilt by doMacro for captured tokens.
                    child.childs = flattenTokens(child.childs.map(cloneTokenTree));
                    child.type = "word_block";
                    child.out = currentSignatureType;
                } else {
                    functionCall.childs[i] = {
                        type: "word_block",
                        txt: "",
                        sourceTxt: "'[",
                        loc: child.loc,
                        context: child.context,
                        childs: flattenTokens([cloneTokenTree(child)]),
                        out: currentSignatureType,
                        position: "prefix",
                    } as Token;
                }
            } else if (isABlock(child)) {
                if (areTypesEqual(currentSignatureType, ["array", ["word", "any"]])) {
                    functionCall.childs[i].type = "word_block";
                }
            } else {
                if (sign1 === "word" && (sign2 === "any" || areTypesEqual(sign2, childOuputType))) {
                    functionCall.childs[i].type = "literal";
                    functionCall.childs[i].out = ["word", childOuputType];
                }
            }
        }


    }

}

function groupFunctionToken(ast: AST, index: number, vocabulary: Vocabulary, sequence: AST): ReturnGroupFunctionToken {
    const functionElement = ast[index];
    if (functionElement.type === "word") {
        const funcDef = getWordDefinition(functionElement.context, functionElement.txt);
        if (funcDef?.type === "function") {
            functionElement.position = funcDef.position;
        }
    }
    let functionPosition = getInstructionPosition(functionElement);

    // asm arity is defined in the word block that follows
    if (functionElement.type === "asm") {
        if (ast[index + 1].type === "literal" && ast[index + 1].out === "string") {
            functionElement.ins = ["string"];
            functionElement.expectedArity = 1;
            functionElement.out = "void";
            functionElement.expectedArityOut = 0;
        } else {
            const { ins, out } = getAsmSignature(ast[index + 1]);
            functionElement.position = functionPosition;
            functionElement.expectedArity = ins.length;
            functionElement.out = out;
            functionElement.expectedArityOut = out === "void" ? 0 : 1;
        }

    }

    // error arity depends on the form (see resolveErrorArity)
    if (functionElement.type === "error" && functionElement.childs.length === 0) {
        functionElement.expectedArity = resolveErrorArity(functionElement, ast[index + 1], ast[index + 2]);
        functionElement.expectedArityOut = 1;
        functionElement.out = "never";
    }

    let arity = getArity(functionElement, vocabulary);
    const currentNumOfChilds = isABlock(functionElement) || functionElement.type === "group" ? 0 : functionElement.childs.length;

    // already grouped
    //if (currentNumOfChilds === arity) return functionElement;

    let childs: AST = [];
    let startPos: number = index;
    // NB. function element could already have childs ( from one-word macro substitution )

    const arityNeeded = arity - currentNumOfChilds;

    if (functionPosition === "infix") {
        // p1 <op> p2 p3 ... pn
        if (arityNeeded > 0) {
            if (currentNumOfChilds === 0) {
                if (index === 0) {
                    logError(functionElement.loc, `cannot find the left parameters of the operator '${functionElement.txt}'`);
                    exit();
                }
                childs = [ast[index - 1]];
                startPos = index - 1;
            }
            childs = childs.concat(ast.slice(index + 1, index + 1 + arityNeeded - childs.length));
            const lastChild = childs.at(-1);
            if (lastChild === undefined) {
                logError(functionElement.loc, `cannot find childs of '${functionElement.txt}'`);
                exit();
            }

            const lastParameterArity = getArity(lastChild, vocabulary);
            if (lastParameterArity > 0 && lastChild.childs.length !== lastParameterArity) {
                const ret = groupFunctionToken(ast, index + arity - 1, vocabulary, sequence);
                if (ret.macroExpansion) return ret;
            }
            if (arityNeeded !== childs.length) {
                logError(functionElement.loc, `the operator ${functionElement.txt} expects ${arity} parameters, but got ${currentNumOfChilds}!`);
                exit();
            }
        }
    } else if (functionPosition === "postfix") {
        if (arityNeeded > 0) {
            if (index === 0) {
                logError(functionElement.loc, `postfix operator '${humanReadableFunction(functionElement)}' does not have a left parameters`);
                exit();
            }
            //childs = [ast[index - 1]];
            childs = ast.slice(index - arityNeeded, index)
            startPos = index - arityNeeded;

            if (childs.length !== arityNeeded) {
                logError(functionElement.loc, `the word ${humanReadableFunction(functionElement)} expects ${arityNeeded} parameters, but got only ${childs.length}!`);
                dumpAst(functionElement);
                exit();
            }

        }

    } else {
        childs = ast.slice(index + 1, index + 1 + arityNeeded);
        if (arityNeeded > 0) {
            const lastChild = childs.at(-1);
            if (lastChild === undefined) {
                logError(functionElement.loc, `cannot find childs of '${functionElement.txt}'`);
                exit();
            }
            const lastParameterArity = getArity(lastChild, vocabulary);
            if (lastParameterArity > 0 && lastChild.childs.length !== lastParameterArity) {
                const ret = groupFunctionToken(ast, index + arity, vocabulary, sequence);
                if (ret.macroExpansion) return ret;
                childs = ast.slice(index + 1, index + 1 + arityNeeded);
            }
        }

        if (childs.length !== arityNeeded) {
            logError(functionElement.loc, `the word ${humanReadableFunction(functionElement)} expects ${arity} parameters, but got only ${childs.length}!`);
            dumpAst(functionElement);
            exit();
        }

        startPos = index;
    }

    functionElement.childs = functionElement.childs.concat(childs);

    // old macro call was here!
    if (functionElement.type === "word") {
        const wordDef = getWordDefinition(functionElement.context, functionElement.txt);
        if (wordDef?.type === "function" && wordDef.isMacro) {

            changeMacroTokensBasedBySign(functionElement, wordDef);

            const tokensExpanded = doMacro(vocabulary, sequence, functionElement);
            ast.splice(startPos, childs.length + 1, ...tokensExpanded);
            return {
                macroExpansion: true,
                result: ast
            }
        }
    }

    ast.splice(startPos, childs.length + 1, functionElement);
    if (functionElement.type !== "word_block") {
        functionElement.childs.forEach(token => {
            if (token.ins === undefined) token.ins = vocabulary[token.type]?.ins(token);
            if (token.ins === undefined) {
                logError(token.loc, `'cannot determine the parameter list for function ${token.txt}'`);
                exit();
            }
            if (token.out === undefined) token.out = vocabulary[token.type]?.out(token);
            if (token.out === undefined) {
                logError(token.loc, `'cannot determine the return type for function ${token.txt}'`);
                exit();
            }
        });
    }
    if (functionElement.ins === undefined) functionElement.ins = vocabulary[functionElement.type]?.ins(functionElement);
    if (functionElement.ins === undefined) {
        logError(functionElement.loc, `'cannot determine the parameter list for function ${functionElement.txt}'`);
        exit();
    }

    if (functionElement.out === undefined) functionElement.out = vocabulary[functionElement.type]?.out(functionElement);
    if (functionElement.out === undefined) {
        logError(functionElement.loc, `'cannot determine the return type for function ${functionElement.txt}'`);
        exit();
    }

    optimize(functionElement);

    if (functionElement.type === "lit_word") {
        setWordDefinition(functionElement);
    } else if (functionElement.type === "struct") {
        setStructDefinition(functionElement);
    }

    return {
        macroExpansion: false,
        result: functionElement
    };
}



function getFunctionPositionFromARefBlock(block: Token): InstructionPosition {
    const positionToken = block.childs.filter(token => token.type === "postfix" || token.type === "prefix" || token.type === "infix");
    if (positionToken.length > 1) {
        logError(positionToken[1].loc, `position '${positionToken[1].txt}' should not be here, since '${positionToken[0].txt}' was already specified before`);
        exit();
    }
    if (positionToken.length === 0) return "prefix";
    switch (positionToken[0].type) {
        case "postfix":
            return "postfix";
        case "infix":
            return "infix";
        case "prefix":
            return "prefix";
        default:
            logError(positionToken[0].loc, `position '${positionToken[1].txt}' is not handled yet`);
            exit();
    }
}

function getPriorityFromARefBlock(block: Token): number {
    const positionToken = block.childs.filter(token => token.type === "priority");
    if (positionToken.length > 0) {
        assertChildNumber(positionToken[0], 1);
        return parseInt(positionToken[0].childs[0].txt);
    }
    // default priority for a function
    return 10;
}

function getParametersRequestedByBlock(block: Token) {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }

    let ins: ValueType[] = [];

    // let's search for something like ['x Number 'y Number] where Number accepts a value but does not have child
    ins = block.childs
        .filter(token => {
            if (token.type !== "lit_word") return false;
            if (token.childs.length !== 1) return false;
            if (!isTypeToken(token.childs[0])) return false;
            if (token.childs[0].out === undefined) {
                logError(token.childs[0].loc, `the value of '${token.childs[0].txt}' is undefined`);
                exit();
            }
            if (block.type !== "ref_block" && block.type !== "record") {
                logError(token.childs[0].loc, `'${token.childs[0].txt}' should be used only as parameter type in functions or in a struct definition`);
                exit();
            }
            return true;
        }
        ).map(token => token.childs[0].out!);

    return ins;

}

function getReturnValueByRefBlock(block: Token): ValueType {
    if (block.type !== "ref_block") {
        logError(block.loc, `the token '${block.txt}' is not a REF_BLOCK`);
        exit();
    }
    if (block.childs.length === 0) return "void";

    // getTokensByTypeRecur recurs only in BLOCK not in REF_BLOCK
    // so every return here is related to the ref block as parameter
    const returns = getTokensByTypeRecur(block, "return");
    const lastChild = block.childs.at(-1);
    if (lastChild && lastChild?.type !== "return") {
        returns.unshift(lastChild);
    }
    if (returns.length === 0) {
        logError(block.loc, `Cannot determine the type of '${block.txt}'`);
        exit();
    }

    // A literal on one return path adapts to byte when another
    // return path of the same function already returns a byte:
    // the byte type is declared there, not by the literal.
    if (returns.some(token => getReturnTypeOfAWord(token) === "byte")) {
        for (const token of returns) {
            const literal = token.type === "return" ? token.childs[0] : token;
            if (literal && adaptLiteralToByte(literal, "a function returning byte on another path")) {
                if (token.type === "return") {
                    token.out = "byte";
                    token.ins = ["byte"];
                }
            }
        }
    }

    const returnTypes = returns.map(token => getReturnTypeOfAWord(token));
    const firstType = returnTypes.find(type => type !== "never") ?? "never";
    for (let i = 1; i < returns.length; i++) {
        const currentReturnType = returnTypes[i];
        if (currentReturnType !== "never" && !areTypesEqual(firstType, currentReturnType)) {
            logError(returns[0].loc, `return types mismatch: '${returns[0].txt}' returns ${humanReadableType(firstType)}...`);
            logError(returns[i].loc, `... while '${returns[i].txt}' returns ${humanReadableType(currentReturnType)}`);
            exit();
        }
    }
    return firstType;

}

function getReturnValueByBlock(block: Token): ValueType {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }
    if (block.type === "word_block") return ["array", ["word", "any"]];

    for (let i = 0; i < block.childs.length - 1; i++) {
        if (block.childs[i].type === "return") {
            logError(block.childs[i + 1].loc, `'${block.childs[i + 1].txt}' is unreachable code`);
            exit();
        } else if (block.childs[i].out !== "void" && block.childs[i].out !== "never") {
            dumpAst(block);
            logError(block.childs[i].loc, `the expression '${block.childs[i].txt}' should not return unhandled data, currently it returns ${humanReadableType(block.childs[i].out)}`);
            exit();
        }
    }
    if (block.type === "ref_block") return getReturnValueByRefBlock(block);

    const lastChild = block.childs.at(-1);
    if (lastChild === undefined || lastChild.type === "return") return "void";

    const lastChildType = lastChild.out;
    if (lastChildType === undefined) {
        logError(lastChild.loc, `the return type of '${lastChild.txt}' is undefined`);
        exit();
    }
    return lastChildType;
}

function getReturnValueByGroup(group: Token): ValueType {
    for (let i = 0; i < group.childs.length - 1; i++) {
        if (group.childs[i].type === "return") {
            logError(group.childs[i + 1].loc, `'${group.childs[i + 1].txt}' is unreachable code`);
            exit();
        } else if (group.childs[i].out !== "void" && group.childs[i].out !== "never") {
            logError(group.childs[i].loc, `the expression '${group.childs[i].txt}' should not return unhandled data, currently it returns ${humanReadableType(group.childs[i].out)}`);
            exit();
        }
    }
    const lastChild = group.childs.at(-1);
    if (lastChild === undefined || lastChild.type === "return") return "void";
    if (lastChild.out === undefined) {
        logError(lastChild.loc, `the return type of '${lastChild.txt}' is undefined`);
        exit();
    }
    return lastChild.out;
}

function typeCheckGroup(group: Token) {
    group.ins = [];
    group.expectedArity = 0;
    group.out = getReturnValueByGroup(group);
    group.expectedArityOut = group.out === "void" ? 0 : 1;
}

function typeCheckBlock(block: Token) {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }

    // let's search for something like ['x Number 'y Number] where Number accepts a value but does not have child
    // this will become a function
    const ins = getParametersRequestedByBlock(block);

    block.ins = [];
    block.expectedArity = ins.length;
    block.out = block.type === "ref_block" ? "addr" : getReturnValueByBlock(block);
    block.expectedArityOut = block.out === "void" ? 0 : 1;

}

function typeCheckArrayBlock(block: Token) {
    if (block.type !== "array_block") {
        logError(block.loc, `the token '${block.txt}' is not a '${humanReadableToken("array_block")}'`);
        exit();
    }
    if (block.childs.length === 0) {
        logError(block.loc, `'${block.txt}' is empty. Cannot infer its type`);
        exit();
    }
    let elementType;
    for (let i = 0; i < block.childs.length; i++) {
        const child = block.childs[i];
        const currentType = getReturnTypeOfAWord(child);
        if (elementType === undefined) elementType = currentType;
        if (!areTypesEqual(elementType, currentType)) {
            logError(child.loc, `'${child.txt}' should be ${humanReadableType(elementType)} but it's a ${humanReadableType(currentType)}`);
            exit();
        }
    }
}

// Constant folding, run from groupFunctionToken as each node
// is grouped (there is no final pass; macro expansions fold
// when the expanded tokens regroup). Folding follows the
// numeric semantics exactly: results wrap modulo 2^w at the
// target width for Number and modulo 256 for Byte, the type
// already computed by ins/out is preserved (byte op byte
// stays byte), division is integer division and division by
// zero folds to the defined RISC-V value, so a folded
// expression can never diverge from the runtime. The plus
// folds under --zp-registers too: leaving it unfolded made
// macro capture see different tokens per backend and kept
// addresses like 1024 + 24 from becoming known literals.
function foldToLiteral(token: Token, txt: string, outType: ValueType, sourceTxt: string = txt) {
    token.type = "literal";
    token.txt = txt;
    token.sourceTxt = sourceTxt;
    token.expectedArity = 0;
    token.expectedArityOut = 1;
    token.internalValueType = outType;
    token.originalOutType = token.out;
    token.out = outType;
    token.ins = [];
    token.position = "prefix";
    token.priority = 1000;
    token.isUserFunction = false;
    token.childs = [];
}

// A literal operand, unwrapping the transparent group a
// macro splice puts around a captured expression: after a
// comparison macro expands, __lt sees [{65535}] __lt [{1}],
// and the fold must still see the literals inside.
function literalOperand(token: Token): Token | undefined {
    if (token.type === "group" && token.childs.length === 1) {
        return literalOperand(token.childs[0]);
    }
    return token.type === "literal" ? token : undefined;
}

function numericLiteralValue(token: Token): bigint | undefined {
    const literal = literalOperand(token);
    if (literal === undefined) return undefined;
    if (literal.out !== "number" && literal.out !== "byte") return undefined;
    if (!/^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(literal.txt)) return undefined;
    const mask = literal.out === "byte" ? 255n : numberMask();
    return parseLiteralBigInt(literal.txt) & mask;
}

function boolLiteralValue(token: Token): boolean | undefined {
    const literal = literalOperand(token);
    if (literal === undefined || literal.out !== "bool") return undefined;
    return literal.txt === "true";
}

function stringLiteralValue(token: Token): string | undefined {
    const literal = literalOperand(token);
    if (literal === undefined || literal.out !== "string") return undefined;
    return literal.txt;
}

// Step B: identities, reassociation with a literal and
// discarding a pure operand. Every rewrite preserves the
// type already computed by ins/out exactly: byte op byte
// stays byte, multiplication still promotes to number (so
// byte x * 1 becomes x !n, never x), and constants combine
// modulo the result width. Reassociation only covers the
// shapes macro expansions generate in address and index
// arithmetic, (x + c1) + c2 and (x * c1) * c2 and their
// minus variants; division and modulo do not reassociate
// under integer division with a defined zero divisor.
function unwrapGroup(token: Token): Token {
    let current = token;
    while (current.type === "group" && current.childs.length === 1) {
        current = current.childs[0];
    }
    return current;
}

// The token becomes its kept operand, in place: the parent
// already holds this object, so its fields are replaced by
// the operand's. A single-child splice group is unwrapped
// so codegen shapes see the operand itself.
function becomeOperand(token: Token, operand: Token) {
    const kept = unwrapGroup(operand);
    for (const key of Object.keys(token)) {
        delete (token as Record<string, unknown>)[key];
    }
    Object.assign(token, kept);
}

function isNumericType(type: ValueType | undefined): boolean {
    return type === "byte" || type === "number";
}

// Conservative purity for discarding an operand: and/or are
// eager and calls have effects, so only literals, variable
// reads and pure operations over pure operands qualify.
// peek is volatile, at/change/arrow read through pointers
// whose aliasing is not proven here, string join allocates
// on the arena: all excluded, with calls, inc, assignments,
// asm, error and control flow.
function isPureExpression(token: Token): boolean {
    const node = unwrapGroup(token);
    switch (node.type) {
        case "literal":
            return true;
        case "word": {
            if (node.childs.length !== 0) return false;
            const definition = getWordDefinition(node.context, node.txt);
            return definition?.type === "value";
        }
        case "group":
            return node.childs.every(isPureExpression);
        case "plus":
        case "minus":
        case "mult":
        case "div":
        case "mod":
        case "lt":
        case "lteq":
        case "eq":
        case "gt":
        case "gteq":
        case "and":
        case "or":
        case "not":
        case "cast_byte":
        case "cast_number":
        case "lenght":
            return node.childs.every(isPureExpression);
        default:
            return false;
    }
}

function combinedLiteral(template: Token, value: bigint, outType: ValueType): Token {
    const literal = literalOperand(template) ?? template;
    return {
        ...literal,
        type: "literal",
        txt: String(value),
        sourceTxt: String(value),
        internalValueType: outType,
        originalOutType: undefined,
        out: outType,
        ins: [],
        expectedArity: 0,
        expectedArityOut: 1,
        position: "prefix",
        priority: 1000,
        isUserFunction: false,
        metadata: undefined,
        childs: [],
    };
}

function rewriteBinary(token: Token, type: TokenType, left: Token, right: Token) {
    token.type = type;
    token.txt = type === "plus" ? "+" : type === "minus" ? "-" : "*";
    token.sourceTxt = token.txt;
    token.childs = [left, right];
    token.ins = [getReturnTypeOfAWord(left), getReturnTypeOfAWord(right)];
    token.expectedArity = 2;
    token.expectedArityOut = 1;
    token.position = "infix";
    token.priority = type === "mult" ? 90 : 80;
    token.isUserFunction = false;
    token.internalValueType = undefined;
    token.originalOutType = undefined;
    token.functionIndex = undefined;
}

// (x +/- c1) +/- c2 and c2 + (x +/- c1) become x +/- c with
// c combined modulo the result width. The minus form is
// kept when a subtraction produced a small negative total,
// so decrement shapes survive; a wrapped sum of two plus
// constants stays a plus, so index+constant shapes survive.
function reassociateAddSub(token: Token): boolean {
    const [left, right] = token.childs;
    const a = numericLiteralValue(left);
    const b = numericLiteralValue(right);
    let inner: Token;
    let outerConstant: bigint;
    let outerTemplate: Token;
    if (b !== undefined) {
        inner = unwrapGroup(left);
        outerConstant = token.type === "plus" ? b : -b;
        outerTemplate = right;
    } else if (a !== undefined && token.type === "plus") {
        inner = unwrapGroup(right);
        outerConstant = a;
        outerTemplate = left;
    } else {
        return false;
    }
    if (inner.type !== "plus" && inner.type !== "minus") return false;
    const innerA = numericLiteralValue(inner.childs[0]);
    const innerB = numericLiteralValue(inner.childs[1]);
    let x: Token;
    let innerConstant: bigint;
    if (innerB !== undefined) {
        x = inner.childs[0];
        innerConstant = inner.type === "plus" ? innerB : -innerB;
    } else if (innerA !== undefined && inner.type === "plus") {
        x = inner.childs[1];
        innerConstant = innerA;
    } else {
        return false;
    }
    const outType = token.out === "byte" ? "byte" : "number";
    const mask = outType === "byte" ? 255n : numberMask();
    if (!isNumericType(unwrapGroup(x).out) || !isNumericType(token.out)) return false;
    const combined = (innerConstant + outerConstant) & mask;
    if (combined === 0n) {
        if (token.out !== unwrapGroup(x).out) return false;
        becomeOperand(token, x);
        return true;
    }
    const signed = combined > mask / 2n ? combined - (mask + 1n) : combined;
    const hadMinus = inner.type === "minus" || token.type === "minus";
    if (signed < 0n && hadMinus) {
        rewriteBinary(token, "minus", unwrapGroup(x),
            combinedLiteral(outerTemplate, -signed, outType));
    } else {
        rewriteBinary(token, "plus", unwrapGroup(x),
            combinedLiteral(outerTemplate, combined, outType));
    }
    return true;
}

// (x * c1) * c2 becomes x * (c1 * c2) modulo the number
// width. A combined 1 is the multiplication identity (with
// byte promotion to !n), a combined 0 discards x only when
// x is pure.
function reassociateMult(token: Token): boolean {
    const [left, right] = token.childs;
    const a = numericLiteralValue(left);
    const b = numericLiteralValue(right);
    let inner: Token;
    let outerConstant: bigint;
    let outerTemplate: Token;
    if (b !== undefined) {
        inner = unwrapGroup(left);
        outerConstant = b;
        outerTemplate = right;
    } else if (a !== undefined) {
        inner = unwrapGroup(right);
        outerConstant = a;
        outerTemplate = left;
    } else {
        return false;
    }
    if (inner.type !== "mult") return false;
    const innerA = numericLiteralValue(inner.childs[0]);
    const innerB = numericLiteralValue(inner.childs[1]);
    let x: Token;
    let innerConstant: bigint;
    if (innerB !== undefined) {
        x = inner.childs[0];
        innerConstant = innerB;
    } else if (innerA !== undefined) {
        x = inner.childs[1];
        innerConstant = innerA;
    } else {
        return false;
    }
    if (!isNumericType(unwrapGroup(x).out)) return false;
    const combined = (innerConstant * outerConstant) & numberMask();
    if (combined === 1n) {
        return multByOne(token, x);
    }
    if (combined === 0n && isPureExpression(x)) {
        foldToLiteral(token, "0", "number");
        return true;
    }
    rewriteBinary(token, "mult", unwrapGroup(x),
        combinedLiteral(outerTemplate, combined, "number"));
    return true;
}

// x * 1: identity for a number, the !n promotion for a
// byte, since multiplication always promotes to number.
function multByOne(token: Token, x: Token): boolean {
    const kept = unwrapGroup(x);
    if (kept.out === "number") {
        becomeOperand(token, x);
        return true;
    }
    if (kept.out === "byte") {
        token.type = "cast_number";
        token.txt = "!n";
        token.sourceTxt = "!n";
        token.childs = [kept];
        token.ins = ["byte"];
        token.out = "number";
        token.expectedArity = 1;
        token.expectedArityOut = 1;
        token.position = "postfix";
        token.priority = 100;
        token.isUserFunction = false;
        token.internalValueType = undefined;
        token.originalOutType = undefined;
        token.functionIndex = undefined;
        return true;
    }
    return false;
}

function optimize(token: Token) {
    switch (token.type) {
        case "plus":
        case "minus":
        case "mult":
        case "div":
        case "mod": {
            const a = numericLiteralValue(token.childs[0]);
            const b = numericLiteralValue(token.childs[1]);
            const outType = token.out === "byte" ? "byte" : "number";
            const mask = outType === "byte" ? 255n : numberMask();
            if (a !== undefined && b !== undefined) {
                let result: bigint;
                switch (token.type) {
                    case "plus": result = a + b; break;
                    case "minus": result = a - b; break;
                    case "mult": result = a * b; break;
                    // Division by zero folds to the defined
                    // value: quotient all ones, remainder the
                    // dividend, exactly like the runtime.
                    case "div": result = b === 0n ? mask : a / b; break;
                    case "mod": result = b === 0n ? a : a % b; break;
                }
                foldToLiteral(token, String(result & mask), outType);
                break;
            }
            const [left, right] = token.childs;
            if (token.type === "plus" || token.type === "minus") {
                if (reassociateAddSub(token)) break;
                // x + 0, 0 + x, x - 0: the literal already
                // adapted to a byte operand where needed, so
                // the result type is the kept operand type.
                if (b === 0n && token.out === unwrapGroup(left).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (token.type === "plus" && a === 0n
                    && token.out === unwrapGroup(right).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, right);
                }
            } else if (token.type === "mult") {
                if (reassociateMult(token)) break;
                if (b === 1n) multByOne(token, left);
                else if (a === 1n) multByOne(token, right);
                else if (b === 0n && isNumericType(unwrapGroup(left).out) && isPureExpression(left)) {
                    foldToLiteral(token, "0", "number");
                } else if (a === 0n && isNumericType(unwrapGroup(right).out) && isPureExpression(right)) {
                    foldToLiteral(token, "0", "number");
                }
            } else if (token.type === "div") {
                // x / 1 keeps the dividend type (byte stays
                // byte); x / 0 is the defined all-ones value
                // and discards x only when x is pure. 0 / x
                // is not 0 in general (0 / 0 is all ones).
                if (b === 1n && token.out === unwrapGroup(left).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (b === 0n && isNumericType(unwrapGroup(left).out) && isPureExpression(left)) {
                    foldToLiteral(token, String(mask), outType);
                }
            } else if (token.type === "mod") {
                // x % 0 is x by the defined semantics, x % 1
                // is 0 discarding a pure x, and 0 % x is 0
                // for every x, zero included, discarding a
                // pure x.
                if (b === 0n && token.out === unwrapGroup(left).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (b === 1n && isNumericType(unwrapGroup(left).out) && isPureExpression(left)) {
                    foldToLiteral(token, "0", outType);
                } else if (a === 0n && isNumericType(unwrapGroup(right).out) && isPureExpression(right)) {
                    foldToLiteral(token, "0", outType);
                }
            }
            break;
        }
        case "lt":
        case "lteq":
        case "eq":
        case "gt":
        case "gteq": {
            const a = numericLiteralValue(token.childs[0]);
            const b = numericLiteralValue(token.childs[1]);
            if (a === undefined || b === undefined) break;
            const result = token.type === "lt" ? a < b
                : token.type === "lteq" ? a <= b
                : token.type === "eq" ? a === b
                : token.type === "gt" ? a > b
                : a >= b;
            foldToLiteral(token, result ? "true" : "false", "bool");
            break;
        }
        case "and":
        case "or": {
            const a = boolLiteralValue(token.childs[0]);
            const b = boolLiteralValue(token.childs[1]);
            if (a !== undefined && b !== undefined) {
                const result = token.type === "and" ? a && b : a || b;
                foldToLiteral(token, result ? "true" : "false", "bool");
                break;
            }
            // Identities keep the other operand; the
            // absorbing forms discard it, which needs purity
            // because and/or evaluate both sides eagerly.
            const [left, right] = token.childs;
            const identity = token.type === "and";
            if (a === identity && unwrapGroup(right).out === "bool") {
                becomeOperand(token, right);
            } else if (b === identity && unwrapGroup(left).out === "bool") {
                becomeOperand(token, left);
            } else if (a === !identity && unwrapGroup(right).out === "bool" && isPureExpression(right)) {
                foldToLiteral(token, identity ? "false" : "true", "bool");
            } else if (b === !identity && unwrapGroup(left).out === "bool" && isPureExpression(left)) {
                foldToLiteral(token, identity ? "false" : "true", "bool");
            }
            break;
        }
        case "not": {
            const boolValue = boolLiteralValue(token.childs[0]);
            if (boolValue !== undefined) {
                foldToLiteral(token, boolValue ? "false" : "true", "bool");
                break;
            }
            const value = numericLiteralValue(token.childs[0]);
            if (value !== undefined) {
                // ! on a number or byte is 1 - x at the operand
                // width, not a bitwise NOT.
                const outType = token.out === "byte" ? "byte" : "number";
                const mask = outType === "byte" ? 255n : numberMask();
                foldToLiteral(token, String((1n - value) & mask), outType);
                break;
            }
            // x ! ! is x: bool flips twice, and numerically
            // 1 - (1 - x) is x modulo the operand width.
            const inner = unwrapGroup(token.childs[0]);
            if (inner.type === "not" && inner.childs.length === 1) {
                const kept = unwrapGroup(inner.childs[0]);
                if ((kept.out === "bool" || isNumericType(kept.out))
                    && token.out === kept.out) {
                    becomeOperand(token, inner.childs[0]);
                }
            }
            break;
        }
        case "cast_byte": {
            const boolValue = boolLiteralValue(token.childs[0]);
            if (boolValue !== undefined) {
                foldToLiteral(token, boolValue ? "1" : "0", "byte");
                break;
            }
            const value = numericLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value & 255n), "byte",
                token.childs[0].sourceTxt + " !<");
            break;
        }
        case "cast_number": {
            const value = numericLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value & numberMask()), "number",
                token.childs[0].sourceTxt + " !n");
            break;
        }
        case "lenght": {
            const value = stringLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value.length), "number");
            break;
        }
        case "str_join": {
            const a = stringLiteralValue(token.childs[0]);
            const b = stringLiteralValue(token.childs[1]);
            if (a === undefined || b === undefined) break;
            foldToLiteral(token, a + b, "string", '"' + a + b + '"');
            break;
        }
    }
}

function areTypesCompatible(signatureType: ValueType, actualParameter: ValueType): boolean {
    // never is the bottom type: an error expression is
    // compatible with any expected type, never the reverse.
    if (actualParameter === "never") return true;
    if (signatureType instanceof Array && signatureType[0] === "word") {
        if (signatureType[1] === "any" || areTypesEqual(signatureType[1], actualParameter)) return true;
    }
    return areTypesEqual(signatureType, actualParameter);
}

function areTypesEqual(signatureType: ValueType, actualParameter: ValueType): boolean {
    if (typeof signatureType === "string") {
        return signatureType === actualParameter;
    }
    if (typeof actualParameter === "string") return false; // to make tsc happy

    if (signatureType[0] !== actualParameter[0]) return false
    if (signatureType[0] === "usertype") {
        return signatureType[1] === actualParameter[1];
    }
    if (actualParameter[0] === "usertype") return false; // to make tsc happy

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

    if (signatureType[0] === "array") {
        return areTypesEqual(signatureType[1], actualParameter[1]);
    }
    if (actualParameter[0] === "array") return false; // to make tsc happy

    if (signatureType[0] === "addr") {
        return areTypesEqual(signatureType[1], actualParameter[1]);
    }
    if (actualParameter[0] === "addr") return false; // to make tsc happy

    return false;
    //return areTypesEqual(t1[1], t2[1]);
}

function getTokenByName(name: string, tokens: Token[]): Token | undefined {
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].txt === name) return tokens[i];
    }
    return undefined;
}

function typeCheck(token: Token, vocabulary: Vocabulary) {

    // if some of the childs has no childs we shuld typecheck them because
    // they could be a function with lower priority not grouped and checked yet
    if (token.type !== "word_block") {
        for (let i = 0; i < token.childs.length; i++) {
            typeCheck(token.childs[i], vocabulary);
        }
    }

    if (token.out === undefined || token.ins === undefined) {
        const instr = vocabulary[token.type];
        if (instr === undefined) {
            logError(token.loc, `unknown keyword '${token.txt}', can't do the typecheck`);
            exit();
        }
        if (token.ins === undefined) token.ins = instr.ins(token);
        if (token.out === undefined) token.out = instr.out(token);

    }

    const arity = getArity(token, vocabulary);
    if (isABlock(token) || token.type === "group") {
        // in block/group the number of ins is not the number of childs
    } else {
        if (arity !== token.childs.length && !(token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) {
            logError(token.loc, `the word '${token.txt}' expects ${arity} parameters, but got ${token.childs.length}`);
            dumpAst(token);
            exit();
        }
    }

    storeSignatureThatMatches(token);

    if (token.type === "new") {
        assertChildNumber(token, 2);
        const childName = token.childs[0];
        const structDef = getWordDefinition(token.context, childName.txt);
        if (structDef?.type !== "struct") {
            logError(childName.loc, `cannot find the definition for '${childName.txt}'`);
            exit();
        }

        const varDefElements = structDef.elements;
        const childRecord = token.childs[1];
        if (childRecord.context === undefined) {
            logError(childRecord.loc, `'${childRecord.txt}' does not have a context`);
            exit();
        }

        // check if all of the record entries are in the struct definition
        for (let i = 0; i < childRecord.childs.length; i++) {
            const child = childRecord.childs[i];
            if (child.type !== "lit_word") {
                logError(child.loc, `'${child.txt}' should be a LIT_WORD`);
                exit();
            }
            let found = false;
            for (let j = 0; j < varDefElements.length; j++) {
                if (child.txt === varDefElements[j].name) {
                    if (varDefElements[j].def.out === "byte" &&
                        adaptLiteralToByte(child.childs[0], `the byte field '${child.txt}'`)) {
                        child.ins = ["byte"];
                        const recordVarDef = childRecord.context.varsDefinition[child.txt];
                        if (recordVarDef?.type === "value") {
                            recordVarDef.out = "byte";
                            recordVarDef.internalType = "byte";
                        }
                    }
                    const childType = getReturnTypeOfAWord(child.childs[0]);
                    if (areTypesEqual(varDefElements[j].def.out, childType)) {
                        found = true;
                        break;
                    }
                    logError(child.loc, `in struct '${childName.txt}' the component '${child.txt}' is supposed to be '${humanReadableType(varDefElements[j].def.out)}' but here it is '${humanReadableType(childType)}'`);
                    exit();
                }
            }
            if (!found) {
                logError(child.loc, `'${child.txt}' is not part of '${childName.txt}' struct`);
                exit();
            }
        }

        const childNotRecognized = childRecord.childs.find(
            child => !structDef.elements
                .map(component => component.name)
                .includes(child.txt)
        );

        if (childNotRecognized) {
            logError(childNotRecognized.loc, `${childNotRecognized.txt} is not a part of '${childName.txt}'`);
            exit();
        }


    } // end check struct

}

function setFunctionDefinition(token: Token) {

    const functionName = token.txt;
    const refBlock = token.childs[0];

    if (token.context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }

    assertChildNumber(token, [["token", "ref_block"]]);

    const outType = getReturnValueByBlock(refBlock);
    const isMacro = outType?.[0] === "word" || (outType?.[0] === "array" && outType?.[1][0] === "word");
    const ins = getParametersRequestedByBlock(refBlock);
    const arityOut = outType === "void" ? 0 : 1;
    const position = getFunctionPositionFromARefBlock(refBlock);
    const priority = getPriorityFromARefBlock(refBlock);

    const presentDefinition = getFunctionDefinition(token);
    if (presentDefinition !== undefined) {
        if (presentDefinition.arity !== ins.length) {
            logError(token.loc, `The function '${functionName}' needs to have arity ${presentDefinition.arity}, but currently it is ${ins.length}`);
            exit();
        }
        if (presentDefinition.arityOut !== arityOut && !isMacro) {
            if (arityOut === 0) {
                logError(token.loc, `The function '${functionName}' needs to return a value (as defined before)`);
                exit();
            }
            logError(token.loc, `The function '${functionName}' must not return a value (as defined before)`);
            exit();
        }
        if (presentDefinition.position !== position) {
            logError(token.loc, `The function '${functionName}' must be '${presentDefinition.position}' as the previous definition`);
            exit();
        }
    }
    const signatureToStore: FunctionSignature = {
        index: 0,
        ins,
        out: outType,
        token,
        address: -1
    };

    if (presentDefinition !== undefined) {
        signatureToStore.index = presentDefinition.signatures.length;
        presentDefinition.signatures.push(signatureToStore);
    } else {
        token.context.varsDefinition[functionName] = {
            type: "function",
            global: token.context.parent === undefined,
            arity: ins.length,
            arityOut,
            position,
            internalType: "addr",
            priority,
            isMacro,
            reference: [],
            signatures: [signatureToStore]
        }
    }
    refreshDefinitionAliases(token.context, functionName);
    token.functionSignature = signatureToStore;
}

function setWordDefinition(token: Token) {

    if (token.type !== "lit_word") {
        logError(token.loc, `'${token.txt}' is not a 'LIT WORD'`);
        exit();
    }

    if (token.context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }

    assertChildNumber(token, 1);

    const child = token.childs[0];
    if (child.out === undefined) {
        logError(child.loc, `The word '${child.txt}' does not have a return value`);
        exit();
    }

    const isUserFunction = child.type === "ref_block";
    if (isUserFunction) {
        setFunctionDefinition(token);
    } else {
        // if (child.internalValueType === undefined) {
        //     logError(child.loc, `the internal type of '${child.txt}' is undefined`);
        //     exit();
        // }
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef !== undefined) {
            if (varDef.type === "function" || varDef.token.context === token.context) {
                logError(token.loc, `Can't redefine the word '${token.txt}'`);
                exit();
            }
            // else {
            //     logError(token.loc, `Can't overshadow the word '${token.txt}'`);
            // }
        }

        token.context.varsDefinition[token.txt] = {
            type: "value",
            global: token.context.parent === undefined,
            out: child.out,
            token,
            priority: child.priority!,
            internalType: child.internalValueType ?? child.out,
            reference: [],
            address: -1
        };
        refreshDefinitionAliases(token.context, token.txt);

    }


}

function setStructDefinition(token: Token) {

    if (token.type !== "struct") {
        logError(token.loc, `'${token.txt}' is not a 'STRUCT'`);
        exit();
    }

    if (token.context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }

    assertChildNumber(token, 2);
    if (token.childs[0].internalValueType?.[0] !== "word") {
        logError(token.childs[0].loc, `struct expects the first parameters to be a 'word' but '${token.childs[0].txt}' is a ${humanReadableType(token.childs[0].internalValueType)}`);
        exit();
    }
    if (token.childs[1].type !== "record") {
        logError(token.childs[1].loc, `struct expects the second parameters to be a 'BLOCK' but '${token.childs[1].txt}' is a ${humanReadableToken(token.childs[1].type)}`);
        exit();
    }

    const name = token.childs[0].txt;
    const block = token.childs[1];

    const structDefPresent = getWordDefinition(token.context, name);
    if (structDefPresent !== undefined) {
        logError(token.childs[0].loc, `the word '${name}' was already defined`);
        exit();
    }

    if (block.context === undefined) {
        logError(block.loc, `The context for the block is undefined`);
        exit();
    }

    const elements = [];
    for (const [name, varDef] of Object.entries(block.context.varsDefinition)) {
        if (isDefinitionAlias(block.context, name)) continue;
        if (varDef.type !== "function") {
            elements.push({
                name,
                type: varDef.internalType,
                def: varDef,
            });
        }
    }

    const structDef: VarDefinitionStruct = {
        type: "struct",
        global: token.context.parent === undefined,
        out: ["usertype", name],
        token,
        position: "prefix",
        priority: 100,
        internalType: "addr",
        elements,
        reference: []
    };
    token.context.varsDefinition[name] = structDef;
    refreshDefinitionAliases(token.context, name);
    if (verboseLogging()) console.log("created struct word " + name);
}

type ReturnParseBlock = {
    macroExpansion: boolean,
    result: AST
}

function getTokenPriority(token: Token): number {

    if (token.type === "word") {
        const wordDef = getWordDefinition(token.context, token.txt);
        if (wordDef?.type === "function") {
            return wordDef.priority;
        }
    }
    if (token.priority === undefined) {
        logError(token.loc, `'${token.txt}' does not have a priority`);
        exit();
    }

    return token.priority;
}

function parseBlock(ast: AST, vocabulary: Vocabulary, sequence: AST, doTypeCheck: boolean): ReturnParseBlock {

    const priorityList = [...new Set(
        ast.filter(element => element.priority !== undefined)
            .map(element => getTokenPriority(element))
            .sort((a, b) => b - a)
    )];

    for (let i = 0; i < priorityList.length; i++) {
        const priority = priorityList[i];
        for (let j = 0; j < ast.length; j++) {
            //for (let j = ast.length - 1; j >= 0; j--) {
            const token = ast[j];
            //const tokenPosition = token.position; // save the token position since the original token could be replaced by optimization
            if (getTokenPriority(token) !== priority) continue;
            if (token.type === "literal") {
                if (token.out instanceof Array && token.out[0] === "word" && token.out[1] === "any") {
                    const varDef = getWordDefinition(token.context, token.txt);
                    if (varDef?.type === "value") {
                        token.out = ["word", varDef.out];
                    }
                }
                continue;
            }

            if (token.type === "open_brackets" || token.type === "close_brackets") {
                logError(token.loc, `found open or closed brackets in parse, compiler error`);
                exit();
            }

            const group = groupFunctionToken(ast, j, vocabulary, sequence);
            if (group.macroExpansion) {
                return {
                    macroExpansion: true,
                    result: group.result
                }
            }

            if (j > 0 && ast[j - 1] === group.result) j = j - 1;
            //if (tokenPosition !== "prefix") j = j - 1; // we already take as child the token before this
        }
    }

    if (doTypeCheck) {
        for (let i = 0; i < ast.length; i++) {
            typeCheck(ast[i], vocabulary);
            // optimize(ast[i]);
        }
    }

    return {
        macroExpansion: false,
        result: ast
    };
}

function getInsOutArity(sequence: Token[]): { ins: number, out: number } {
    const token = sequence[0];
    if (token.type === "literal") return { ins: 0, out: 1 };
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
            logError(token.loc, `unknown word '${token.txt}'`);
            exit();
        }
        if (varDef.type === "function") {
            return { ins: varDef.arity, out: varDef.arityOut };
        } else {
            return { ins: 0, out: varDef.out === "void" ? 0 : 1 };
        }
    }

    // asm arity is defined in the word block that follows
    if (token.type === "asm") {
        const { ins, out } = getAsmSignature(sequence[1]);
        return { ins: ins.length, out: out === "void" ? 0 : 1 };
    }

    if (token.type === "ref_block" || token.type === "block" ||
        token.type === "record" || token.type === "word_block") {
        return { ins: 0, out: 1 };
    }
    if (token.type === "group") {
        // Out is known once the group childs are grouped
        // (groupByExpectedArityOutZero does that first); an
        // empty/statement group produces no value.
        return { ins: 0, out: token.out === undefined || token.out === "void" ? 0 : 1 };
    }
    // instruction
    if (token.expectedArity === undefined) {
        logError(token.loc, `the arity of '${token.txt}' is undefined`);
        exit();
    }
    if (token.expectedArityOut === undefined) {
        logError(token.loc, `the type result of '${token.txt}' is undefined`);
        exit();
    }

    if (token.type === "either") return { ins: token.expectedArity, out: 0 };
    if (token.type === "error") return { ins: token.expectedArity ?? 1, out: 0 };
    return { ins: token.expectedArity, out: token.expectedArityOut };
}

function getTokensRecur(token: Token, pred: (token: Token) => boolean): Token[] {
    const wordUsed = token.childs.filter(pred);
    //const wordUsedByChild = token.childs.filter(child => child.type === "block").map(child => getTokensRecur(child, pred));
    const wordUsedByChild = token.childs.map(child => getTokensRecur(child, pred));
    return wordUsed.concat(wordUsedByChild.flat());
}

function getTokensByTypeRecur(token: Token, type: TokenType): Token[] {
    return getTokensRecur(token, (token: Token) => token.type === type);

    // const wordUsed = token.childs.filter(child => child.type === type);
    // const wordUsedByChild = token.childs.filter(child => child.type === "block").map(child => getTokensByTypeRecur(child, type));
    // return wordUsed.concat(wordUsedByChild.flat());
}

function getWordUsedButNotDefinedInABlock(token: Token): string[] {
    if (token.type === "word_block") return [];

    const wordsUsed = getTokensRecur(token, (token) => token.type === "word" || token.type === "set_word").map(token => token.txt);

    const wordsDefined = getTokensByTypeRecur(token, "lit_word").map(token => token.txt);
    const wordsUsedButNotDefined = wordsUsed.filter(x => !wordsDefined.includes(x));
    const freeWords = wordsUsedButNotDefined.filter(name => getWordDefinition(token.context, name) === undefined);
    return freeWords;
}

function groupByExpectedArityOutZero(sequence: AST, vocabulary: Vocabulary, definitions: AST, doTypeCheck: boolean) {
    let childLeft = 0;
    let lastPointer = 0;
    let startingNewSequence = true;
    const currentDefinitions: AST = [];
    for (let j = 0; j < sequence.length; j++) {
        let token = sequence[j];

        if (token.type === "word") {
            const wordDef = getWordDefinition(token.context, token.txt);

            // preprocess macro with no params
            if (wordDef?.type === "function" && wordDef.isMacro && wordDef.arity === 0) {
                const tokensExpanded = doMacro(vocabulary, definitions.concat(currentDefinitions), token);
                // groupByExpectedArityOutZero(tokensExpanded, vocabulary, sequence, true);
                sequence.splice(j, 1, ...tokensExpanded);
                token = sequence[j];
                j--;
                continue;
            }

        }


        if (token.type === "group") {
            // Group childs are grouped in the enclosing
            // context (no scope): definitions inside the
            // splice register where the splice sits and stay
            // visible after it, so they join currentDefinitions
            // for a later macro call in this sequence.
            groupByExpectedArityOutZero(token.childs, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
            typeCheckGroup(token);
            currentDefinitions.push(...token.childs);
        }

        token.position = getTokenPosition(sequence.slice(j));
        const startingIndex = token.position === "prefix" ? j : token.position === "infix" ? j - 1 : j - (token.expectedArity ?? 0);

        // preprocess token
        changeTokenTypeOnContext(vocabulary, token, sequence.slice(startingIndex));
        let { ins, out } = getInsOutArity(sequence.slice(j));
        token = sequence[j];

        if (token.type === "ref_block" || token.type === "block" || token.type === "record") {
            const childs = token.childs;
            groupByExpectedArityOutZero(childs, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
            typeCheckBlock(token);
        }
        if (token.type === "array_block") {
            const childs = token.childs;
            groupByExpectedArityOutZero(childs, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
            typeCheckArrayBlock(token);
        }
        if (token.type === "either") out = (childLeft > 0 ? 1 : 0);
        // error returns never: it counts as a value only where
        // a value is expected, as a statement it produces none.
        if (token.type === "error") out = (childLeft > 0 ? 1 : 0);

        if (childLeft > 0 && out === 0) {
            logError(token.loc, `expected a value but '${token.txt}' returns 'void'`);
            exit();
        }

        // at the start of a new sequence, we dont count out values
        childLeft = childLeft + ins - (startingNewSequence && ins > 0 ? 0 : out);
        if (token.position === "prefix") {
            if (ins > 0 && childLeft < ins) childLeft = ins;
        } else if (token.position === "infix") {
            if (ins > 1 && childLeft < ins - 1) childLeft = ins - 1;
        } else if (token.position === "postfix") {
            // no check for additional parameters
        }

        // naive one:
        // childLeft = childLeft + ins - out;

        //console.log(`${token.txt} ins: ${ins} out: ${out} childleft: ${childLeft}`);
        if ((childLeft <= 0 && !startingNewSequence) || j === sequence.length - 1) {
            let endOfBlock = true;
            if (j < sequence.length - 1) {
                const nextTokenPosition = getTokenPosition(sequence.slice(j + 1));
                if (nextTokenPosition === "infix" || nextTokenPosition === "postfix") {
                    // example 'a 1 + 1 and j is 1
                    endOfBlock = false;
                } else if (ins > 0 && token.position !== "postfix") {
                    endOfBlock = false;
                }

                // check if the next token is a macro call (that could return an infix or postfix operator)
                // example:
                // '++ :[ '[ + ]]
                // print 1 ++ 2
                const nextToken = sequence[j + 1];
                if (nextToken.type === "word") {
                    const wordDef = getWordDefinition(nextToken.context, nextToken.txt);
                    if (wordDef?.type === "function" && wordDef.isMacro && wordDef.position !== "prefix") {
                        endOfBlock = false;
                    }
                }

            }
            // if there is one more token that give one result on the stack before the end
            // this could be part of current sequence as return value of the block
            if (j === sequence.length - 2) {
                const nextToken = sequence[j + 1];
                if (nextToken.type === "ref_block" || nextToken.type === "block" ||
                    nextToken.type === "record" || nextToken.type === "word_block" || nextToken.type === "word") {

                    const freeWords = nextToken.type === "word" ? [nextToken.txt] : getWordUsedButNotDefinedInABlock(nextToken);
                    const currentlyDefinedWords = sequence.slice(lastPointer, j + 1)
                        .filter(token => token.type === "lit_word" || (token.type === "literal" && token.internalValueType?.[0] === "word"))
                        .map(token => token.txt);
                    const wordsInBlockDefinedCurrently = freeWords.filter(x => currentlyDefinedWords.includes(x));

                    // If there are words in the block that are defined in the current sequence
                    // we must parse it before the block.
                    // If there are not such words we can grab the last item in the sequence as child
                    if (wordsInBlockDefinedCurrently.length === 0) {
                        endOfBlock = false;
                    }
                } else {
                    const { ins, out } = getInsOutArity(sequence.slice(j + 1));
                    if (ins === 0 && out === 1) endOfBlock = false
                }
            }

            // we check if the remaning part of the sequence yield a value, it could be the
            // return value for the block
            // as in the example :['tio Termios syscall4 54 0 21505 tio !addr]
            // in this case we get childLeft = 0 at token "21505" but the last two tokens are needed
            // if (j < sequence.length - 2) {
            //     if (sequence[j + 2].position === "infix" || sequence[j + 2].position === "postfix") {
            //         endOfBlock = false;
            //     } else if (ins > 0 && token.position !== "postfix") {
            //         endOfBlock = false;
            //     }
            // }

            if (endOfBlock) {
                childLeft = 0;
                //console.log("----------");
                let toParse = sequence.slice(lastPointer, j + 1);
                const numberToParse = toParse.length;
                //dumpSequence(toParse, `from ${lastPointer} to ${j} :`);
                if (toParse.length === 1 && toParse[0].type === "block") {
                    // already parsed
                    sequence.splice(lastPointer, numberToParse, ...toParse);
                    j = lastPointer + toParse.length - 1;
                    lastPointer = lastPointer + toParse.length;
                } else {
                    const parseResult = parseBlock(toParse, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
                    if (parseResult.macroExpansion) {
                        const flattenedTokens = flattenTokens(parseResult.result);
                        for (let i = 0; i < flattenedTokens.length; i++) {
                            removeWordsDefinition(flattenedTokens[i]);
                        }
                        sequence.splice(lastPointer, numberToParse, ...flattenedTokens);
                        j = lastPointer - 1;
                    } else {
                        currentDefinitions.push(...toParse);
                        sequence.splice(lastPointer, numberToParse, ...toParse);
                        j = lastPointer + toParse.length - 1;
                        lastPointer = lastPointer + toParse.length;
                    }

                }
                startingNewSequence = true;
            }
        } else {
            startingNewSequence = false;
        }
    }
}

function createLiteralFromToken(token: Token, valueType: ValueType | undefined) {
    token.type = "literal";
    token.internalValueType = valueType;
    token.ins = [];
    token.originalOutType = token.out;
    token.out = valueType;
    token.position = "prefix";
    token.priority = 1000;
    token.isUserFunction = false;
    token.childs = [];
}

function createNewContext(parent: Context | undefined): Context {
    return {
        parent,
        element: undefined,
        varsDefinition: {},
        level: parent === undefined ? 0 : parent.level + 1
    };
}

function addInstrData(token: Token, vocabulary: Vocabulary) {
    const instr = vocabulary[token.type];
    if (instr) {
        token.expectedArity = instr.expectedArity;
        token.expectedArityOut = instr.expectedArityOut;
        token.grabFromStack = instr.grabFromStack;
        token.ins = undefined;
        token.out = undefined;
        token.position = instr.position;
        token.priority = instr.priority;
        token.isUserFunction = false;
    }
}

function groupSequence(filename: string, program: AST, vocabulary: Vocabulary, startingContext?: Context): Token {

    let currentContext: Context = startingContext ? startingContext : createNewContext(undefined);
    const ast: AST = [];
    const stack: { pos: number, context: Context, loc: Location, type: TokenType }[] = [];
    let inLitBlock: "NO" | Number = "NO";
    for (let j = 0; j < program.length; j++) {
        const token = program[j];
        if (token.type === "open_brackets") {
            stack.push({ pos: ast.length, context: currentContext, loc: token.loc, type: token.type });
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }
            currentContext = createNewContext(currentContext);
        } else if (token.type === "open_ref_brackets") {
            stack.push({ pos: ast.length, context: currentContext, loc: token.loc, type: token.type });
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }
            currentContext = createNewContext(currentContext);
        } else if (token.type === "open_lit_brackets") {
            const pos = ast.length;
            stack.push({ pos, context: currentContext, loc: token.loc, type: token.type });
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }
            // dont need new context here !
            //currentContext = createNewContext(currentContext);
            inLitBlock = pos;
        } else if (token.type === "close_brackets") {
            const state = stack.pop();
            if (state === undefined) {
                logError(token.loc, "close brackets not bilanced");
                exit();
            }
            const matchingType = state.type;
            if (matchingType === "open_lit_brackets" && inLitBlock === state.pos) inLitBlock = "NO";
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }

            const matchingIndex = state.pos;
            const matchingLoc = state.loc;
            const sequence = ast.splice(matchingIndex, j - matchingIndex + 1);
            // in word block every word context is the context of the block
            if (matchingType === "open_lit_brackets") sequence.forEach(token => token.context = currentContext);
            const blockToken: Token = {
                type: matchingType === "open_ref_brackets" ? "ref_block" :
                    (matchingType === "open_lit_brackets" ? "word_block" : "block"),
                loc: matchingLoc,
                txt: (matchingType === "open_ref_brackets" ? ":" : "") + "[" + sequence.map(t => t.txt).join(" ") + "]",
                sourceTxt: (matchingType === "open_ref_brackets" ? ":" : matchingType === "open_lit_brackets" ? "'" : "") + "[" + sequence.map(t => t.sourceTxt).join(" ") + "]",
                childs: sequence,
                position: "prefix",
                context: currentContext,
                ins: [],
                out: undefined,
                priority: 10,
                functionIndex: undefined,
                internalValueType: undefined,
                isUserFunction: undefined
            };
            currentContext.element = blockToken;
            ast.push(blockToken);
            currentContext = state.context;
        } else if (token.type === "group" && inLitBlock === "NO") {
            // Transparent group: childs are grouped with the
            // enclosing context (brackets inside still open
            // their own contexts), no new context for the
            // group itself.
            const inner = groupSequence(filename, token.childs, vocabulary, currentContext);
            const tokenToPush = { ...token, childs: inner.childs };
            addInstrData(tokenToPush, vocabulary);
            tokenToPush.context = currentContext;
            ast.push(tokenToPush);
        } else {
            const tokenToPush = { ...token };
            if (token.type === "literal") {
                createLiteralFromToken(tokenToPush, token.internalValueType);
            } else {
                addInstrData(tokenToPush, vocabulary);
            }
            tokenToPush.context = currentContext;
            ast.push(tokenToPush);
        }
    }

    const state = stack.pop();
    if (state !== undefined) {
        const token = program[state.pos];
        logError(token.loc, "open brackets not bilanced");
        exit();
    }

    const prog: Token = {
        loc: { col: 1, row: 1, filename },
        txt: "[PROG]",
        sourceTxt: "[PROG]",
        type: "prog",
        internalValueType: "void",
        ins: [],
        out: undefined,
        isUserFunction: false,
        priority: 0,
        position: "prefix",
        functionIndex: undefined,
        childs: ast,
        context: currentContext
    };

    return prog;
}

function changeTokenTypeOnContext(vocabulary: Vocabulary, token: Token, ast: AST) {
    if (ast.length === 0) return;
    const instr = vocabulary[token.type];
    if (instr === undefined) return;
    if (instr.preprocessTokens) instr.preprocessTokens(ast, vocabulary);
}

function parse(vocabulary: Vocabulary, program: AST, filename: string): Token {

    let astProgram = groupSequence(filename, program, vocabulary);
    groupByExpectedArityOutZero(astProgram.childs, vocabulary, [], true);
    typeCheckBlock(astProgram);
    return astProgram;
}

function checkForUnusedCode(ast: Token) {
    const setWordRefInContexts = (token: Token) => {
        if (token.type === "block"
            || token.type === "ref_block"
            || token.type === "prog"
            || token.type === "array_block"
            // || token.type === "word_block"
        ) {
            const context = token.context;
            if (!context) {
                logError(token.loc, `'${token.txt}' does not have a context`);
                exit();
            }
            for (const [name, def] of Object.entries(context.varsDefinition)) {
                def.reference = [];
            }
        }

        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            if (child.type === "word"
                || child.type === "set_word"
                || (child.type === "literal" && child.out?.[0] === "word" && token.type !== "struct")
            ) {
                const def = getWordDefinition(child.context, child.txt);
                // todo: find component definition in case of a struct
                // print a -> name , name as word is not found
                // if (def === undefined) {
                //     logError(child.loc, `cannot find the definition of word '${child.txt}'`);
                //     exit();
                // }
                if (def) def.reference.push(child);
            }

            if (child.type === "word_block" || child.type === "array_block") {
                for (let i = 0; i < child.childs.length; i++) {
                    const wordToken = child.childs[i];
                    const varNames = wordToken.txt.includes("{") ? getVarNamesInText(wordToken.txt) : [];
                    if (varNames.length > 0) {
                        for (let j = 0; j < varNames.length; j++) {
                            const varName = varNames[j];
                            const varDef = getWordDefinition(child.context, varName);
                            // if (varDef === undefined) {
                            //     logError(wordToken.loc, `${varName} is undefined in the context of '${wordToken.txt}'`);
                            //     exit();
                            // }
                            if (varDef) varDef.reference.push(wordToken);

                        }
                    }

                    // in case of asm block check if there is a word reference with ! prefix
                    if (token.type === "asm" && (wordToken.txt.includes("!") || wordToken.txt.includes("&"))) {
                        const regex = /[\!\&](\w+)\b/m;
                        const result = regex.exec(wordToken.txt);
                        if (result) {
                            const varName = result[1];
                            const varDef = getWordDefinition(child.context, varName);
                            // if (varDef === undefined) {
                            //     logError(wordToken.loc, `${varName} is undefined in the context of '${wordToken.txt}'`);
                            //     exit();
                            // }
                            if (varDef) varDef.reference.push(child);
                        }
                    }
                }
            }



            // Quoted word_block contents are data, not
            // references: captured tokens must not keep caller
            // definitions alive in a macro expansion program
            // (interpolated {var} names are counted above).
            if (child.type !== "word_block") setWordRefInContexts(child);
        }
    }
    const removeUnusedWord = (token: Token) => {
        if (token.type === "record" || token.type === "word_block") return 0;
        let ret = 0;
        // depth first
        for (let i = token.childs.length - 1; i >= 0; i--) {
            const child = token.childs[i];
            ret += removeUnusedWord(child);
            if (child.type === "lit_word") {
                if (child.childs.length === 1 && child.childs[0].grabFromStack) continue;
                const def = getWordDefinition(child.context, child.txt);
                if (def === undefined) {
                    logError(child.loc, `cannot find the definition of word '${child.txt}'`);
                    exit();
                }
                if (def.reference.length === 0) {
                    if (isTypeToken(child.childs[0])) {
                        logError(child.loc, `unused parameter '${child.txt}'`, true);
                    } else {
                        //logError(child.loc, `removed definition of unused word '${child.txt}'`, true);
                        token.childs.splice(i, 1);
                        ret++;
                    }

                }
            }
            if (child.type === "struct") {
                const structName = child.childs[0].txt;
                const def = getWordDefinition(child.context, structName);
                if (def === undefined) {
                    logError(child.loc, `cannot find the definition of struct '${structName}'`);
                    exit();
                }
                if (def.reference.length === 0) {
                    token.childs.splice(i, 1);
                    ret++;
                }
            }
        }
        return ret;
    }
    const removeUnusedDefinitions = (token: Token) => {
        if (token.type === "record" || token.type === "word_block") return 0;
        const context = token.context;
        if (!context) {
            logError(token.loc, `'${token.txt}' does not have a context`);
            exit();
        }
        context.varsDefinition = Object.fromEntries(
            Object.entries(context.varsDefinition)
                .filter(([key, def]) => {
                    // Definition-site aliases are not variables
                    // and must survive unused-definition removal
                    // (including removal walks over expansion
                    // programs that leak into caller contexts);
                    // refreshDefinitionAliases repoints them
                    // when the original is re-registered.
                    if (isDefinitionAlias(context, key)) return true;
                    if (def.type === "function") {
                        return def.reference.length > 0
                    } else {
                        // Hidden foreach scan state: no source word
                        // references it, but the loop needs the slots.
                        if (def.token.type === "foreach") return true;
                        return (def.token.childs.length === 1 && def.token.childs[0].grabFromStack) || def.reference.length > 0
                    }
                })
        );
        for (let i = token.childs.length - 1; i >= 0; i--) {
            const child = token.childs[i];
            removeUnusedDefinitions(child);
        }
    }

    let tryToRemove = true;
    while (tryToRemove) {
        setWordRefInContexts(ast);
        const numRemoved = removeUnusedWord(ast);
        tryToRemove = numRemoved > 0;
    }

    removeUnusedDefinitions(ast);

}

// function memoryLayout(ast: Token, startAddress: number) {
//     let ret: [name: string, type: ValueType, addr: number][] = [];
//     let addr = startAddress;
//     for (let i = 0; i < ast.childs.length; i++) {
//         const token = ast.childs[i];
//         let functionDefinition = false;
//         if (token.type === "lit_word") {
//             const worddef = getWordDefinition(token.context, token.txt)!;
//             functionDefinition = worddef.type === "function";
//             ret.push([token.txt, worddef?.internalType, addr]);
//             addr += sizeForValueType(worddef?.internalType, "c64");
//         }
//         if (token.type === "word") {
//             const worddef = getWordDefinition(token.context, token.txt)!;
//             const isFunctionCall = worddef.type === "function";
//             if (isFunctionCall) {
//                 console.log(token.txt, "is a function call", worddef.token.childs[0].txt);
//                 ret.concat(memoryLayout(worddef.token.childs[0], addr));
//             }
//         }
//         if (!functionDefinition) ret = ret.concat(memoryLayout(token, addr));

//     }
//     return ret;
// }

function getFunctionIndex(): number {
    return functionIndex++;
}

function getFunctionName(n: number): string {
    return "CALL_" + n;
}

function getAfterFunctionName(n: number): string {
    return "AFTER_" + n;
}

// The value of a numeric literal at the target width:
// negative literals are modulo notation, so -1 reads back as
// 65535 on the C64 (and as 2^64-1, rounded to a double, on
// FreeBSD). Range checking happened at tokenize time.
function getNumberFromLiteral(txt: string): number {
    return Number(parseLiteralBigInt(txt) & numberMask());
}

function compileLiteral(ast: Token, target: Target): Assembly {
    let ret: Assembly = [];

    if (target === "c64") {
        if (ast.out === "number") {
            const number = getNumberFromLiteral(ast.txt);
            ret.push(`; ${ast.loc.row}:${ast.loc.col} NUMBER ${ast.txt}`);
            const LSB = number & 255;
            ret.push(`LDA #${LSB}`);
            ret.push(`STA STACKACCESS`);
            const MSB = (number >> 8) & 255;
            ret.push(`LDA #${MSB}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);

        } else if (ast.out === "byte") {
            const number = getNumberFromLiteral(ast.txt);
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BYTE ${ast.txt}`);
            const LSB = number & 255;
            ret.push(`LDA #${LSB}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #0`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);

        } else if (ast.out === "string" || ast.out?.[0] === "word") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} STRING "${ast.txt}"`);

            // push string len (max 65535)
            const stringToPush = ast.txt;
            ret.push(`LDA #<${ast.txt.length}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #>${ast.txt.length}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);

            // push string address
            const labelIndex = stringTable.length;
            stringTable.push(ast.txt);
            ret.push(`LDA #>str${labelIndex}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`LDA #<str${labelIndex}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`JSR PUSH16`);

        } else if (ast.out === "bool") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BOOL ${ast.txt}`);
            ret.push(`LDA #${ast.txt === "true" ? "1" : "0"}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #0`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);
        } else if (ast.out === "addr") {
            logError(ast.loc, `'Addr' should not be compiled as a value, compiler error`);
            exit();
        } else if (ast.out === "void") {
            logError(ast.loc, `'Void' should not be compiled as a value, compiler error`);
            exit();
        } else {
            logError(ast.loc, `compiling the type '${ast.out}' is not supported yet`);
            exit();
        }
        return ret;

    } else if (target === "freebsd") {
        if (ast.out === "number") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} NUMBER ${ast.txt}`);
            // Exact 64-bit value (negatives are modulo
            // notation): push only takes a sign-extended
            // imm32, anything else goes through rax.
            const num = parseLiteralBigInt(ast.txt) & numberMask();
            if (num <= 0x7fffffffn) {
                ret.push(`push ${num}`);
            } else if (num >= (1n << 64n) - 0x80000000n) {
                ret.push(`push ${num - (1n << 64n)}`);
            } else {
                ret.push(`mov rax, ${num}`);
                ret.push(`push rax`);
            }
        } else if (ast.out === "byte") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BYTE ${ast.txt}`);
            const LSB = getNumberFromLiteral(ast.txt) & 255;
            ret.push(`push ${LSB}`);
        } else if (ast.out === "string" || ast.out?.[0] === "word") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} STRING "${ast.txt}"`);
            // push lenght
            const stringToPush = ast.txt;
            ret.push(`push ${ast.txt.length}`);
            // push address
            const labelIndex = stringTable.length;
            stringTable.push(ast.txt);
            ret.push(`push str${labelIndex}`);
        } else if (ast.out === "bool") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BOOL ${ast.txt}`);
            ret.push(`push ${ast.txt === "true" ? "1" : "0"}`);
        } else if (ast.out === "addr") {
            logError(ast.loc, `'Addr' should not be compiled as a value, compiler error`);
            exit();
        } else if (ast.out === "void") {
            logError(ast.loc, `'Void' should not be compiled as a value, compiler error`);
            exit();
        } else {
            logError(ast.loc, `compiling the type '${ast.out}' is not supported yet`);
            exit();
        }
        return ret;
    }
    console.log(`target system unknown ${target}`);
    exit();
}

function isTypeToken(token: Token): boolean {
    if (token.grabFromStack) return true;
    const varDef = getWordDefinition(token.context, token.txt);
    return varDef?.type === "struct";
}

function labelNumbering(code: Assembly) {
    // LABEL NUMBERING, EACH @ found in instructions is changed to labelIndex
    for (let i = 0; i < code.length; i++) {
        code[i] = code[i].replace("@", String(labelIndex));
    }
    labelIndex++;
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
function zpScalarVariable(ast: Token): { address: number, size: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (varDef.internalType !== "number" && varDef.internalType !== "byte" && varDef.internalType !== "bool") return undefined;
    // For a read, the token type must match the stored type, so the
    // load below mirrors getAsmForGetWordFixed exactly.
    if (ast.type === "word" && ast.out !== varDef.internalType) return undefined;
    return { address: varDef.address, size: varDef.internalType === "number" ? 2 : 1 };
}

// A scalar variable already living in zero page (a hot-pool
// slot): it can be used directly as a 6502 zero-page operand
// (ADC/CMP/LDY address, STA (address),Y for a number pointer)
// instead of being copied into an expression register first.
// The read still happens at the same point in evaluation order:
// the direct operand is only used where the copy into R<reg+1>
// would have happened, after the left operand is evaluated.
function zpDirectScalar(ast: Token): { address: number, size: number } | undefined {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    if (token.type !== "word") return undefined;
    if (zpIsXIndex(token)) return undefined;
    const variable = zpScalarVariable(token);
    if (variable === undefined || variable.address >= 256) return undefined;
    return variable;
}

// An array variable the register path can index directly: a value
// of type array of number/byte at a fixed address. The fixed slot
// holds the data pointer at address, address+1 and the length at
// address+2, address+3 (see getAsmForGetWordFixed, size 4 case:
// length pushed first, then address). A consumer that wants only
// an element never materialises the length+address pair: it loads
// the data pointer alone. Anything else falls back to the stack.
function zpArrayVariable(ast: Token): { address: number, elementSize: number, defToken: Token } | undefined {
    if (ast.type !== "word" || ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    const internalType = varDef.internalType;
    if (typeof internalType === "string" || internalType[0] !== "array") return undefined;
    const elementType = internalType[1];
    if (elementType !== "number" && elementType !== "byte") return undefined;
    return { address: varDef.address, elementSize: elementType === "number" ? 2 : 1, defToken: varDef.token };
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
function zpIsPairType(t: ValueType | undefined): boolean {
    return t === "string" || (Array.isArray(t) && t[0] === "array");
}

function zpPairVariable(ast: Token): { address: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (!zpIsPairType(varDef.internalType)) return undefined;
    if (ast.type === "word" && (ast.out === undefined || !areTypesEqual(ast.out, varDef.internalType))) return undefined;
    return { address: varDef.address };
}

// A struct value is the address of its record: one 16-bit word,
// in a fixed slot like a number. In registers it occupies one
// virtual register, exactly like a scalar, so struct parameters
// and results travel the same path as numbers; field access
// dereferences the address in the register through TOS.
function zpIsStructType(t: ValueType | undefined): boolean {
    return Array.isArray(t) && t[0] === "usertype";
}

function zpStructVariable(ast: Token): { address: number } | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.type === "word" && ast.childs.length !== 0) return undefined;
    const varDef = getWordDefinition(ast.context, ast.txt);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    if (!zpIsStructType(varDef.internalType)) return undefined;
    if (ast.type === "word" && (ast.out === undefined || !areTypesEqual(ast.out, varDef.internalType))) return undefined;
    return { address: varDef.address };
}

// Field of a struct expression: p -> x. Returns the byte offset
// of the field in the record and its type, mirroring the classic
// arrow layout (sizeOfValueType with struct-as-address). Fields
// past the 6502 indirect-index range fall back to classic.
function zpStructField(ast: Token): { offset: number, type: ValueType } | undefined {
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
            if (offset + sizeOfValueType(ast.context!, type, "c64", true, 1) > 256) return undefined;
            return { offset, type };
        }
        offset += sizeOfValueType(ast.context!, element.type, "c64", true, 1);
    }
    return undefined;
}

// Scale the index in R<reg> by the element size, in place. Same
// specialisation as the classic path (c64IndexTimesElementSizeAsm):
// size 1 is the identity, 2/4/8/16 are left shifts. The register
// path only supports element sizes 1 and 2, so no generic
// multiplication is ever needed here.
function zpScaleIndexAsm(reg: number, elementSize: number): Assembly {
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
function zpElementPointerAsm(reg: number, arrayAddress: number): Assembly {
    const cached = zpBaseCache.get(arrayAddress);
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
function zpByteIndexBaseAsm(reg: number, array: { address: number, elementSize: number }, directIndexAddress?: number, indexInX = false, indexToken?: Token):
    { asm: Assembly, pointer: string, pagePointer?: string } {
    const cached = zpBaseCache.get(array.address);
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
    const pagePointer = cached !== undefined ? zpBaseCachePage.get(array.address) : undefined;
    if (cached !== undefined && pagePointer !== undefined
        && !(indexToken !== undefined && zpByteMaxOf(indexToken) <= 127)) {
        // Carry from ASL selects base vs base+256 at the caller.
        return { pointer: cached, pagePointer, asm: [loadIndex, "ASL", "TAY"] };
    }
    if (cached !== undefined && indexToken !== undefined && zpByteMaxOf(indexToken) <= 127) {
        return { pointer: cached, asm: [loadIndex, "ASL", "TAY"] };
    }
    const id = zpLabelIndex++;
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
function zpComparisonTruth(type: TokenType): { less: boolean, equal: boolean, greater: boolean } | undefined {
    switch (type) {
        case "lt": return { less: true, equal: false, greater: false };
        case "lteq": return { less: true, equal: true, greater: false };
        case "eq": return { less: false, equal: true, greater: false };
        case "gt": return { less: false, equal: false, greater: true };
        case "gteq": return { less: false, equal: true, greater: true };
        default: return undefined;
    }
}

let zpLabelIndex = 0;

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
let zpBaseCache = new Map<number, string>();
let zpBaseCachePage = new Map<number, string>();
let zpBaseCacheSlotsUsed = 0;
const ZP_BASE_CACHE_SLOTS = 4;

// Loop index in the X register (see zpXIndexPlan): while a
// counted byte loop compiles its body, the index variable lives
// in X, not in its slot. Reads of the variable compile to TXA,
// at/change with the variable as byte index transfer X to Y,
// inc is INX and the guard/remainder tests are CPX. The slot is
// written back once after the loop, so the variable is correct
// for whatever reads it next. Direct zero-page operand use of
// the variable is disabled while X holds it: the slot is stale.
let zpXIndex: { address: number, name: string } | undefined;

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
type ZpSeqPtr = {
    name: string, address: number, factor: number,
    incToken: Token, pokeTokens: Set<Token>, peekTokens: Set<Token>,
};
let zpSeqPtrs: ZpSeqPtr[] = [];
let zpSeqCopyOffset: number | undefined;
// Remainder loop of a counted form: sequential element
// accesses keep the pointer form at copy offset 0 and the
// index inc advances the pointer by one element, while
// sequential poke/peek pointers keep their plain form.
let zpSeqRemainder = false;
// Group countdown form: X counts unrolled groups down, not
// the index, which is dead in the body (only sequential
// accesses and the inc mention it). The index inc in a group
// copy is a no-op; the remainder index is reconstructed at
// entry and loaded into X for the remainder loop.
let zpXCountdown = false;

function zpSeqPoke(ast: Token): ZpSeqPtr | undefined {
    if (zpSeqCopyOffset === undefined || zpSeqRemainder) return undefined;
    return zpSeqPtrs.find((seq) => seq.pokeTokens.has(ast));
}

function zpSeqPeek(ast: Token): ZpSeqPtr | undefined {
    if (zpSeqCopyOffset === undefined || zpSeqRemainder) return undefined;
    return zpSeqPtrs.find((seq) => seq.peekTokens.has(ast));
}

// Sequential element pointer (see zpSeqArrayPlan): inside a
// counted X loop, an array whose every at/change in the body
// indexes with the loop index or index+constant gets a ZPC
// pointer to element[index] at loop entry. Unrolled copy k
// addresses index+constant as ptr+(k+constant)*elementSize
// with an immediate Y, the last copy advances ptr by
// factor*elementSize once, and the remainder loop keeps the
// plain indexed form. Adjacent accesses (a at j, a at [j+1])
// share the one pointer computation, which is the point.
type ZpSeqArray = {
    name: string, address: number, elementSize: number,
    pointer: string, factor: number,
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
let zpSeqArrays: ZpSeqArray[] = [];
// Absolute,Y sequential form: Y holds the byte offset of the
// current element from the static label, unrolled copies add
// their copy offset to the label, and no LDY/INY per access
// is emitted. Only bodies that cannot clobber Y take it.
let zpSeqAbsoluteY = false;
// The loop index inc statement advances the sequential
// element pointers in the last unrolled copy, whether the
// index lives in X or in its slot.
let zpSeqIndexInc: { name: string, address: number } | undefined;
// Number index in its slot, dead in the body (every mention
// is the inc or a sequential access index expression): the
// slot is advanced by the whole unroll factor in the last
// copy instead of a 16-bit INC per copy, and the remainder
// loop increments it per iteration as usual, so the slot
// holds the exact index at every guard, remainder and exit
// point and is only stale inside an unrolled group, where
// nothing reads it.
let zpSeqIndexGroupAdd: { name: string, address: number, factor: number } | undefined;
// Page form of the sequential counted loop (see
// zpSeqPageBodyOk): Y holds the offset within the current
// 256-element page, accesses are LDA/STA (pointer),Y with
// no LDY, and the index inc is absorbed into the page
// advance. Only byte elements at constant offset zero.
let zpSeqPageY = false;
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
type ZpForeachValue = {
    name: string, address: number, pointer: string,
    staticLabel?: string, elementSize: number,
};
let zpForeachValue: ZpForeachValue | undefined;

function zpIsForeachValue(ast: Token): boolean {
    if (zpForeachValue === undefined || zpSeqCopyOffset === undefined) return false;
    const token = zpUnwrapExpr(ast);
    return token.type === "word" && token.childs.length === 0
        && token.txt === zpForeachValue.name
        && zpScalarVariable(token)?.address === zpForeachValue.address;
}

function zpSeqArrayAccess(ast: Token):
    { seq: ZpSeqArray, offset: number } | undefined {
    if (zpSeqCopyOffset === undefined) return undefined;
    for (const seq of zpSeqArrays) {
        const constant = seq.accesses.get(ast);
        if (constant !== undefined) {
            return { seq, offset: (zpSeqCopyOffset + constant) * seq.elementSize };
        }
    }
    return undefined;
}

function zpIsXIndex(ast: Token): boolean {
    if (zpXIndex === undefined) return false;
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    return token.type === "word" && token.childs.length === 0
        && token.txt === zpXIndex.name
        && zpScalarVariable(token)?.address === zpXIndex.address;
}

function zpCachedBasePointer(array: { address: number, elementSize: number }): string {
    return zpBaseCache.get(array.address) ?? "TOS";
}

// Arrays whose base can be hoisted out of this loop body, as
// slot address -> { name, page }, where page asks for a second
// slot holding base+256 (element size 2 reached through a byte
// index). Empty when the body may invalidate a cached base.
function zpLoopBaseCachePlan(body: Token):
    Map<number, { name: string, page: boolean }> {
    const candidates = new Map<number, { name: string, page: boolean }>();
    let forbidden = false;
    const scan = (token: Token) => {
        if (token.type === "asm" || token.type === "ref_block") forbidden = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && !def.isMacro) forbidden = true;
        }
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined && address >= 0xa3 && address <= 0xaa) {
                forbidden = true;
            }
        }
        if ((token.type === "at" || token.type === "change") && token.childs.length >= 2) {
            const array = zpArrayVariable(token.childs[0]);
            const byteIndex = zpIsByteExpr(token.childs[1]);
            if (array !== undefined && !zpBaseCache.has(array.address)
                && (array.elementSize === 2 || byteIndex)) {
                const page = array.elementSize === 2 && byteIndex;
                const existing = candidates.get(array.address);
                if (existing === undefined) {
                    candidates.set(array.address, { name: token.childs[0].txt, page });
                } else if (page) {
                    existing.page = true;
                }
            }
        }
        for (const child of token.childs) scan(child);
    };
    scan(body);
    if (forbidden || candidates.size === 0) return new Map();
    let reassigned = false;
    const scanAssign = (token: Token) => {
        if (token.type === "set_word" || token.type === "lit_word") {
            const pair = zpPairVariable(token);
            if (pair !== undefined && candidates.has(pair.address)) {
                reassigned = true;
            }
        }
        for (const child of token.childs) scanAssign(child);
    };
    scanAssign(body);
    return reassigned ? new Map() : candidates;
}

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
let zpByteScalarMax = new Map<Token, number>();
let zpByteArrayElemMax = new Map<Token, number>();
let zpScalarReads = new Map<Token, Token[]>();
let zpByteArraysPoisoned = false;
let zpRangeUnknownDefs = new Set<Token>();
// Compile-time known length of an array/string variable, when
// every assignment in the program gives it the same literal
// length. Any other assignment (alias, call result, parameter,
// a different length) makes it unknown. Consumers: counted-loop
// bounds (while i < tab # unrolls and takes X like a literal
// bound) and the byte range of a lenght expression.
let zpKnownLengths = new Map<Token, number>();
let zpUnknownLengths = new Set<Token>();

function zpKnownLengthOf(ast: Token): number | undefined {
    const token = zpUnwrapExpr(ast);
    if (token.type !== "lenght" || token.childs.length !== 1) return undefined;
    const child = zpUnwrapExpr(token.childs[0]);
    if (child.type === "literal" && child.out === "string") return child.txt.length;
    const def = child.type === "word" ? zpValueDef(child) : undefined;
    if (def === undefined || zpUnknownLengths.has(def.token)) return undefined;
    return zpKnownLengths.get(def.token);
}

function zpValueDef(ast: Token): VarDefinitionValue | undefined {
    if (ast.type !== "word" && ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    const def = getWordDefinition(ast.context, ast.txt);
    return def?.type === "value" ? def : undefined;
}

function zpIsByteArrayDef(def: VarDefinitionValue): boolean {
    return Array.isArray(def.internalType) && def.internalType[0] === "array"
        && def.internalType[1] === "byte";
}

// Sound upper bound (0..255) on a byte expression's value. For a
// plus whose operands may sum past 255 this returns 255, which
// is a valid bound on the wrapped result and, used as
// exprMax + invariantMax <= 255, exactly the no-wrap proof the
// derived pointer needs.
function zpByteMaxOf(ast: Token): number {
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
            if (zpRangeUnknownDefs.has(def.token)) return 255;
            return zpByteScalarMax.get(def.token) ?? 255;
        }
        return 255;
    }
    if (token.type === "lenght") {
        const length = zpKnownLengthOf(token);
        return length === undefined ? 255 : Math.min(length, 255);
    }
    if (token.type === "at" && token.childs.length === 2) {
        const def = token.childs[0].type === "word" ? zpValueDef(token.childs[0]) : undefined;
        if (def !== undefined && zpIsByteArrayDef(def) && !zpByteArraysPoisoned
            && !zpRangeUnknownDefs.has(def.token)) {
            return zpByteArrayElemMax.get(def.token) ?? 255;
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
    if (token.out === "bool") return 1;
    return 255;
}

function zpExprReferencesDef(ast: Token, defToken: Token): boolean {
    if (ast.type === "word" && ast.childs.length === 0
        && zpValueDef(ast)?.token === defToken) return true;
    return ast.childs.some(child => zpExprReferencesDef(child, defToken));
}

function analyzeZpByteRanges(ast: Token) {
    zpByteScalarMax = new Map();
    zpByteArrayElemMax = new Map();
    zpScalarReads = new Map();
    zpByteArraysPoisoned = false;
    zpRangeUnknownDefs = new Set();
    zpKnownLengths = new Map();
    zpUnknownLengths = new Set();
    type RangeEvent = {
        map: Map<Token, number>, key: Token,
        expr?: Token, constant?: number, arrayKey?: Token,
    };
    const events: RangeEvent[] = [];
    const seed = (map: Map<Token, number>, key: Token) => {
        if (!map.has(key)) map.set(key, 0);
    };
    const scan = (token: Token) => {
        // Macro definitions run at compile time; quoted code is
        // data. Neither writes runtime storage in a way this
        // analysis can or needs to track.
        if (token.type === "word_block") return;
        if (token.type === "lit_word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && def.isMacro) return;
        }
        if (token.type === "word" && token.childs.length === 0) {
            const def = zpValueDef(token);
            if (def !== undefined && (def.internalType === "byte" || def.internalType === "bool"
                || def.internalType === "number")) {
                const reads = zpScalarReads.get(def.token) ?? [];
                reads.push(token);
                zpScalarReads.set(def.token, reads);
            }
            if (def !== undefined && zpIsByteArrayDef(def)
                && token.parent?.type === "word" && token.parent.childs.includes(token)) {
                // Byte array passed to a function: the callee may
                // change its elements through the parameter.
                zpByteArraysPoisoned = true;
            }
            if (def !== undefined && token.parent?.type === "addr") {
                zpRangeUnknownDefs.add(def.token);
                if (zpIsByteArrayDef(def)) zpByteArraysPoisoned = true;
            }
        }
        if ((token.type === "set_word" || token.type === "lit_word") && token.childs.length === 1) {
            const def = zpValueDef(token);
            const child = token.childs[0];
            if (def !== undefined && child.type !== "ref_block") {
                if (zpIsPairType(def.internalType)) {
                    let length: number | undefined;
                    if (child.type === "array" && child.childs.length === 1
                        && child.childs[0].type === "array_block") {
                        length = child.childs[0].childs.length;
                    } else if (child.type === "literal" && child.out === "string") {
                        length = child.txt.length;
                    }
                    if (length === undefined
                        || (zpKnownLengths.has(def.token)
                            && zpKnownLengths.get(def.token) !== length)) {
                        zpUnknownLengths.add(def.token);
                        zpKnownLengths.delete(def.token);
                    } else if (!zpUnknownLengths.has(def.token)) {
                        zpKnownLengths.set(def.token, length);
                    }
                }
                if (child.grabFromStack || child.type.endsWith("_type")) {
                    // Function parameter: initial value unknown.
                    zpRangeUnknownDefs.add(def.token);
                } else if (def.internalType === "byte" || def.internalType === "bool") {
                    seed(zpByteScalarMax, def.token);
                    events.push({ map: zpByteScalarMax, key: def.token, expr: child });
                } else if (zpIsByteArrayDef(def)) {
                    seed(zpByteArrayElemMax, def.token);
                    if (child.type === "array" && child.childs.length === 1
                        && child.childs[0].type === "array_block") {
                        for (const element of child.childs[0].childs) {
                            events.push({ map: zpByteArrayElemMax, key: def.token, expr: element });
                        }
                    } else if (child.type === "word" && zpValueDef(child) !== undefined
                        && zpIsByteArrayDef(zpValueDef(child)!)) {
                        // Alias: writes through either name must
                        // bound both, which this analysis does not
                        // track. Poison rather than guess.
                        zpByteArraysPoisoned = true;
                        events.push({ map: zpByteArrayElemMax, key: def.token, constant: 255 });
                    } else {
                        events.push({ map: zpByteArrayElemMax, key: def.token, constant: 255 });
                    }
                }
            }
        }
        if (token.type === "inc" && token.childs.length === 1) {
            const def = zpValueDef(token.childs[0]);
            if (def !== undefined && def.internalType === "byte") {
                // Repeated inc reaches 255; a tighter bound would
                // need the loop condition, which no consumer
                // currently needs.
                seed(zpByteScalarMax, def.token);
                events.push({ map: zpByteScalarMax, key: def.token, constant: 255 });
            }
        }
        if (token.type === "change" && token.childs.length === 3) {
            const target = token.childs[0];
            const def = target.type === "word" ? zpValueDef(target) : undefined;
            if (def !== undefined && zpIsByteArrayDef(def)) {
                if (def.global) {
                    seed(zpByteArrayElemMax, def.token);
                    events.push({ map: zpByteArrayElemMax, key: def.token, expr: token.childs[2] });
                } else {
                    zpByteArraysPoisoned = true;
                }
            } else if (target.type === "arrow" || target.type === "set_arrow") {
                const field = zpStructField(target);
                if (field !== undefined && Array.isArray(field.type)
                    && field.type[0] === "array" && field.type[1] === "byte") {
                    zpByteArraysPoisoned = true;
                }
            } else if (Array.isArray(target.out) && target.out[0] === "array"
                && target.out[1] === "byte") {
                zpByteArraysPoisoned = true;
            }
        }
        if (token.type === "foreach" && token.foreachInfo !== undefined) {
            const valueDef = foreachBinderDef(token, token.foreachInfo.valueName);
            const iterable = token.childs[0];
            const iterableDef = iterable?.type === "word" ? zpValueDef(iterable) : undefined;
            if (valueDef !== undefined && valueDef.internalType === "byte") {
                if (iterableDef !== undefined && zpIsByteArrayDef(iterableDef)) {
                    seed(zpByteScalarMax, valueDef.token);
                    seed(zpByteArrayElemMax, iterableDef.token);
                    events.push({
                        map: zpByteScalarMax, key: valueDef.token, arrayKey: iterableDef.token,
                    });
                } else {
                    zpRangeUnknownDefs.add(valueDef.token);
                }
            }
        }
        for (const child of token.childs) scan(child);
    };
    scan(ast);
    // Least fixpoint: bounds only grow, capped at 255. A
    // self-referential assignment not capped by mod/div would
    // climb one step per round, so it jumps straight to 255.
    for (let round = 0; round < 300; round++) {
        let changed = false;
        for (const event of events) {
            if (zpRangeUnknownDefs.has(event.key)) continue;
            let value: number;
            if (event.constant !== undefined) value = event.constant;
            else if (event.arrayKey !== undefined) {
                value = zpByteArraysPoisoned ? 255
                    : zpByteArrayElemMax.get(event.arrayKey) ?? 255;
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
        if (!changed) break;
    }
}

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
type ZpStaticArray = {
    defToken: Token, name: string, slotAddress: number,
    label: string, initLabel?: string,
    length: number, elementSize: number, initBytes?: number[],
};
let zpStaticArrays: ZpStaticArray[] = [];
let zpStaticByAssignment = new Map<Token, ZpStaticArray>();
let zpStaticByDef = new Map<Token, ZpStaticArray>();
const ZP_STATIC_MAX_BYTES = 4096;
const ZP_STATIC_MAX_TOTAL = 16384;

function analyzeZpStaticArrays(ast: Token) {
    zpStaticArrays = [];
    zpStaticByAssignment = new Map();
    zpStaticByDef = new Map();
    type Candidate = {
        def: VarDefinitionValue, name: string,
        assignments: Token[], length?: number,
        initBytes?: number[], ok: boolean,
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
        def !== undefined && Array.isArray(def.internalType)
        && def.internalType[0] === "array"
        && (def.internalType[1] === "byte" || def.internalType[1] === "number");
    const scan = (token: Token) => {
        if (token.type === "word_block") return;
        if ((token.type === "set_word" || token.type === "lit_word")
            && token.childs.length === 1) {
            const def = zpValueDef(token);
            if (isArrayDef(def)) {
                const candidate = candidateFor(def, token.txt);
                candidate.assignments.push(token);
                const elementSize = def.internalType[1] === "number" ? 2 : 1;
                const child = zpUnwrapExpr(token.childs[0]);
                let length: number | undefined;
                let initBytes: number[] | undefined;
                if (child.type === "array" && child.childs.length === 2) {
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
        const elementSize = candidate.def.internalType[1] === "number" ? 2 : 1;
        const bytes = candidate.length * elementSize;
        if (total + bytes > ZP_STATIC_MAX_TOTAL) continue;
        total += bytes;
        const index = zpStaticArrays.length;
        const entry: ZpStaticArray = {
            defToken: candidate.def.token,
            name: candidate.name,
            slotAddress: candidate.def.address,
            label: `ZPSTATIC_${index}`,
            initLabel: candidate.initBytes !== undefined
                ? `ZPSTATIC_INIT_${index}` : undefined,
            length: candidate.length,
            elementSize,
            initBytes: candidate.initBytes,
        };
        zpStaticArrays.push(entry);
        zpStaticByDef.set(entry.defToken, entry);
        for (const assignment of candidate.assignments) {
            zpStaticByAssignment.set(assignment, entry);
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
type ZpDerivedCandidate = {
    key: string,
    arrayAddress: number,
    arrayName: string,
    invAddress?: number,
    invName?: string,
    invLiteral?: number,
    uses: Token[],
    fusedAssignments: Token[],
};
let zpDerivedCache = new Map<string, string>();
let zpFusedAssignments = new Set<Token>();
let zpFusedIndexExpr = new Map<Token, { expr: Token, key: string }>();
// Arrays whose base slot currently holds a derived pointer for
// an enclosing loop: a nested derived candidate for the same
// array must take a free slot or skip, never reuse (its restore
// would write the plain base over the outer derived pointer).
let zpDerivedReusedArrays = new Set<number>();

function zpUnwrapExpr(ast: Token): Token {
    let token = ast;
    while ((token.type === "block" || token.type === "group") && token.childs.length === 1) {
        token = token.childs[0];
    }
    return token;
}

// Split a byte plus into (expr, invariant) when one operand is
// a byte variable or a literal and the range analysis proves
// the sum cannot wrap. Either operand order qualifies.
function zpDerivedPlusParts(ast: Token): {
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

function zpStatementZpCompilable(ast: Token): boolean {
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
            statement.type === "inc" || zpStatementZpCompilable(statement));
    }
    if (ast.type === "poke" && ast.childs.length === 2) {
        const value = zpExprRegistersNeeded(ast.childs[1]);
        const address = zpExprRegistersNeeded(ast.childs[0]);
        return value !== undefined && address !== undefined
            && Math.max(value, 1 + address) <= ZP_REGISTER_COUNT;
    }
    if (ast.type === "set_word" || ast.type === "lit_word") {
        if (ast.childs.length !== 1 || zpScalarVariable(ast) === undefined) return false;
        const needed = zpExprRegistersNeeded(ast.childs[0]);
        return needed !== undefined && needed <= ZP_REGISTER_COUNT;
    }
    if ((ast.type === "print" || ast.type === "prin") && ast.childs.length === 1) {
        const needed = zpExprRegistersNeeded(ast.childs[0]);
        return needed !== undefined && needed <= ZP_REGISTER_COUNT;
    }
    if (ast.type === "change" && ast.childs.length === 3) {
        if (zpArrayVariable(ast.childs[0]) === undefined) return false;
        const value = zpExprRegistersNeeded(ast.childs[2]);
        const index = zpExprRegistersNeeded(ast.childs[1]);
        return value !== undefined && index !== undefined
            && Math.max(value, 1 + index) <= ZP_REGISTER_COUNT;
    }
    return false;
}

function zpLoopDerivedPlan(body: Token): {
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
            if (def?.type === "function" && !def.isMacro) forbidden = true;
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
                && zpScalarVariable(token)?.address === parts.invAddress) ok = false;
            if (token.type === "inc" && token.childs.length === 1
                && zpScalarVariable(token.childs[0])?.address === parts.invAddress) ok = false;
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
                const allReads = zpScalarReads.get(indexDef.token) ?? [];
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
            if (info !== undefined) zpFusedIndexExpr.set(use, info);
        }
    }
    return { candidates: [...candidates.values()], plainArrayUses };
}

// The derived pointer and residual index expression for an
// at/change access, when this loop allocated one.
function zpDerivedIndex(atToken: Token, array: { address: number, elementSize: number }):
    { pointer: string, expr: Token } | undefined {
    if (array.elementSize !== 1) return undefined;
    const fused = zpFusedIndexExpr.get(atToken);
    if (fused !== undefined) {
        const pointer = zpDerivedCache.get(fused.key);
        return pointer === undefined ? undefined : { pointer, expr: fused.expr };
    }
    const parts = zpDerivedPlusParts(atToken.childs[1]);
    if (parts === undefined) return undefined;
    const pointer = zpDerivedCache.get(`${array.address}:${parts.invKey}`);
    return pointer === undefined ? undefined : { pointer, expr: parts.expr };
}

// The one primitive: unsigned three-way compare of R<reg> against
// R<reg+1>, materialising the selected boolean (0 or 1) in R<reg>.
// High byte first, like the classic stack code, so the common
// case where the high bytes differ decides in a few cycles.
function zpCompareToBoolAsm(reg: number, type: TokenType, byteOperands = false, needHigh = true, rightRef?: string, rightHighRef?: string): Assembly {
    const truth = zpComparisonTruth(type)!;
    const id = zpLabelIndex++;
    const less = `zp_cmp_less_${id}`;
    const equal = `zp_cmp_equal_${id}`;
    const greater = `zp_cmp_greater_${id}`;
    const done = `zp_cmp_done_${id}`;
    const outcome = (label: string, value: boolean) => [
        `${label}:`,
        `LDA #${value ? 1 : 0}`,
        `JMP ${done}`,
    ];
    return [
        `; zp: unsigned three-way compare R${reg} against ${rightRef ?? `R${reg + 1}`}${byteOperands ? " (byte operands)" : ""}, select ${type}`,
        ...(byteOperands ? [] : [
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
        ...outcome(greater, truth.greater),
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
function zpCompareBranchAsm(reg: number, type: TokenType, negate: boolean, body: string, end: string, byteOperands = false, rightRef?: string, rightHighRef?: string, leftRef?: string, leftHighRef?: string, fallthrough: "body" | "end" = "body"): Assembly {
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
        const id = zpLabelIndex++;
        const skip = `zp_br_sub_${id}`;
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
    const id = zpLabelIndex++;
    const less = `zp_br_less_${id}`;
    const equal = `zp_br_equal_${id}`;
    const greater = `zp_br_greater_${id}`;
    const outcome = (label: string, value: boolean) => [
        `${label}:`,
        `JMP ${(value !== negate) ? body : end}`,
    ];
    return [
        `; zp: unsigned three-way compare ${leftRef ?? `R${reg}`} against ${rightRef ?? `R${reg + 1}`}${byteOperands ? " (byte operands)" : ""}, branch on ${negate ? "not " : ""}${type}`,
        ...(byteOperands ? [] : [
            `LDA ${leftHighRef ?? `R${reg}+1`}`,
            `CMP ${rightHighRef ?? `R${reg + 1}+1`}`,
            `BCC ${less}`,
            `BNE ${greater}`,
        ]),
        `LDA ${leftRef ?? `R${reg}`}`,
        `CMP ${rightRef ?? `R${reg + 1}`}`,
        `BCC ${less}`,
        `BNE ${greater}`,
        ...outcome(equal, truth.equal),
        ...outcome(less, truth.less),
        ...outcome(greater, truth.greater),
    ];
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
function zpPow2DivisorShift(ast: Token): number | undefined {
    if (ast.type !== "literal") return undefined;
    const k = getNumberFromLiteral(ast.txt);
    if (k < 1 || k > 32768 || (k & (k - 1)) !== 0) return undefined;
    return Math.log2(k);
}

// R<reg> = R<reg> / 2^shift, unsigned: logical shift right of
// the 16-bit pair. Shift 8 or more just moves the high byte down.
function zpShiftRightAsm(reg: number, shift: number): Assembly {
    if (shift === 0) return [];
    if (shift === 8) {
        return [`LDA R${reg}+1`, `STA R${reg}`, "LDA #0", `STA R${reg}+1`];
    }
    if (shift > 8) {
        const asm: Assembly = [`LDA R${reg}+1`];
        for (let i = 8; i < shift; i++) asm.push("LSR");
        asm.push(`STA R${reg}`, "LDA #0", `STA R${reg}+1`);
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
function zpMaskAsm(reg: number, shift: number): Assembly {
    if (shift === 0) return ["LDA #0", `STA R${reg}`, `STA R${reg}+1`];
    if (shift < 8) {
        return [`LDA R${reg}`, `AND #${(1 << shift) - 1}`, `STA R${reg}`, "LDA #0", `STA R${reg}+1`];
    }
    if (shift === 8) return ["LDA #0", `STA R${reg}+1`];
    return [`LDA R${reg}+1`, `AND #${(1 << (shift - 8)) - 1}`, `STA R${reg}+1`];
}

// A byte-typed sub-expression: its register result is a byte in
// the low half, zero-extended. Blocks are transparent.
function zpIsByteExpr(ast: Token): boolean {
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
type ZpMultTerm = { shift: number, sign: 1 | -1 };
type ZpMultPlan = {
    k: number,
    // In-place forms need no scratch register: multiply by 0, 1
    // or a power of two is a clear, the identity or a shift.
    inPlaceShift?: number,
    terms: ZpMultTerm[],
    finalShift: number,
    estimatedCycles: number,
};

function zpConstantLiteral(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpConstantLiteral(ast.childs[0]);
    }
    if ((ast.type === "cast_byte" || ast.type === "cast_number") && ast.childs.length === 1) {
        return zpConstantLiteral(ast.childs[0]);
    }
    if (ast.type !== "literal" || (ast.out !== "number" && ast.out !== "byte")) return undefined;
    const value = getNumberFromLiteral(ast.txt);
    if (!Number.isFinite(value)) return undefined;
    return ((value % 65536) + 65536) % 65536;
}

function zpMultPlan(k: number): ZpMultPlan | undefined {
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

function zpMultConstant(ast: Token): { plan: ZpMultPlan, operand: Token } | undefined {
    if (ast.type !== "mult" || ast.childs.length !== 2 || ast.out !== "number") return undefined;
    const leftK = zpConstantLiteral(ast.childs[0]);
    const rightK = zpConstantLiteral(ast.childs[1]);
    // Exactly one side constant: both literal is constant folded
    // by the parser, neither is generic multiplication.
    if ((leftK === undefined) === (rightK === undefined)) return undefined;
    const plan = zpMultPlan((leftK ?? rightK)!);
    if (plan === undefined) return undefined;
    return { plan, operand: leftK === undefined ? ast.childs[0] : ast.childs[1] };
}

// R<reg> = R<reg> << shift, modulo 65536. Eight or more places
// only move the low byte up, shifted, and clear the low byte.
function zpShiftLeftAsm(reg: number, shift: number): Assembly {
    if (shift === 0) return [];
    if (shift >= 16) return ["LDA #0", `STA R${reg}`, `STA R${reg}+1`];
    if (shift >= 8) {
        const asm: Assembly = [`LDA R${reg}`];
        for (let i = 8; i < shift; i++) asm.push("ASL");
        asm.push(`STA R${reg}+1`, "LDA #0", `STA R${reg}`);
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
function zpIsPureExpr(ast: Token): boolean {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) return zpIsPureExpr(ast.childs[0]);
    if (ast.type === "literal") return true;
    if (zpScalarVariable(ast) !== undefined) return true;
    if (ast.type === "at" || ast.type === "peek" || ast.type === "lenght"
        || ast.type === "cast_byte" || ast.type === "cast_number" || ast.type === "not") {
        return ast.childs.every(child => zpIsPureExpr(child)
            || (ast.type === "at" && zpArrayVariable(child) !== undefined)
            || (ast.type === "lenght" && zpPairVariable(child) !== undefined));
    }
    if (ast.type === "plus" || ast.type === "minus" || ast.type === "mult"
        || ast.type === "div" || ast.type === "mod"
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
function prepareZpFunctionCalls(ast: Token): void {
    zpUnsafeSignatures = new Set();
    zpSpillSlotDefinitions = [];
    zpRegisterResultBodies = new Map();
    zpRegisterVoidBodies = new Set();
    // Preassign function indices so a call site compiled before
    // the callee definition (a function calling a later-defined
    // one) already knows its ZPCALL label.
    let nextIndex = 0;
    const assignIndices = (token: Token) => {
        if (token.type === "ref_block") token.functionIndex = nextIndex++;
        for (const child of token.childs) assignIndices(child);
    };
    assignIndices(ast);
    functionIndex = nextIndex;

    const signatureOf = (token: Token): FunctionSignature | undefined => {
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type !== "function" || def.isMacro) return undefined;
        if (token.functionSignature !== undefined
            && def.signatures.includes(token.functionSignature)) {
            return token.functionSignature;
        }
        return findSuitableSignature(token.childs, def.signatures);
    };
    const markUnsafeByName = (context: Context | undefined, name: string) => {
        const def = getWordDefinition(context, name);
        if (def?.type === "function") {
            for (const signature of def.signatures) zpUnsafeSignatures.add(signature);
        }
    };

    // Call graph between signatures, for cycle (recursion)
    // detection, plus the unsafe markings.
    const edges = new Map<FunctionSignature, Set<FunctionSignature>>();
    const allSignatures = new Set<FunctionSignature>();
    const scan = (token: Token, enclosing: FunctionSignature | undefined) => {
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
            // Inline asm anywhere in the body can clobber registers
            // and hot slots invisibly: keep the whole function on
            // the classic path when called from a register
            // expression.
            const hasAsm = (t: Token): boolean =>
                t.type === "asm" || t.type === "syscall3" || t.type === "syscall4"
                || t.childs.some(hasAsm);
            if (current !== undefined && hasAsm(token)) {
                zpUnsafeSignatures.add(current);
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
        if (token.type === "word" && current !== undefined) {
            const callee = signatureOf(token);
            if (callee !== undefined) {
                if (!edges.has(current)) edges.set(current, new Set());
                edges.get(current)!.add(callee);
            }
        }
        for (const child of token.childs) scan(child, current);
    };
    scan(ast, undefined);

    // A signature that can reach itself is recursive (directly or
    // mutually): parameter slots and spill slots would be
    // overwritten by the inner activation, so it falls back.
    for (const start of edges.keys()) {
        const seen = new Set<FunctionSignature>();
        const stack = [...(edges.get(start) ?? [])];
        while (stack.length > 0) {
            const node = stack.pop()!;
            if (node === start) {
                zpUnsafeSignatures.add(start);
                break;
            }
            if (seen.has(node)) continue;
            seen.add(node);
            for (const next of edges.get(node) ?? []) stack.push(next);
        }
    }

    // A body can return its result in registers to a register-path
    // caller when the function is otherwise call-eligible (scalar,
    // string/array pair or struct parameters and result, not
    // unsafe) and its final non-parameter child is an expression
    // the register path supports within R0..R7: a scalar or struct
    // address into R0, a pair with address in R0 and length in R1.
    // A void body is duplicated as plain statements plus RTS, so
    // a void call as a statement also stays off the data stack.
    // Statements before the final expression are compiled normally
    // in the duplicated zp body (see compileRefBlockZpRegister);
    // anything else keeps the result on the data stack exactly as
    // before.
    const scalar = (t: ValueType) => t === "number" || t === "byte" || t === "bool";
    const eligible = (t: ValueType) => scalar(t) || zpIsPairType(t) || zpIsStructType(t);
    for (const signature of allSignatures) {
        if (zpUnsafeSignatures.has(signature)) continue;
        if (!(eligible(signature.out) || signature.out === "void")) continue;
        if (!signature.ins.every(eligible)) continue;
        const body = signature.token.childs[0];
        if (body?.type !== "ref_block" || body.context === undefined) continue;
        const nonParams = body.childs.filter(child => !isParameter(child));
        const finalExpr = nonParams[nonParams.length - 1];
        if (signature.out !== "void") {
            if (finalExpr === undefined || finalExpr.out === undefined
                || !areTypesEqual(finalExpr.out, signature.out)) continue;
            const needed = zpIsPairType(signature.out)
                ? zpPairExprRegistersNeeded(finalExpr)
                : zpIsStructType(signature.out)
                    ? zpStructExprRegistersNeeded(finalExpr)
                    : zpExprRegistersNeeded(finalExpr);
            if (needed === undefined || needed > ZP_REGISTER_COUNT) continue;
        }
        // An early return leaves its value on the data stack and
        // returns straight from the body, bypassing the register
        // epilogue: such bodies keep the stack convention. A
        // return inside a nested function belongs to that
        // function, so the scan does not descend into ref_blocks.
        const hasReturn = (t: Token): boolean =>
            t.type === "return"
            || (t.type !== "ref_block" && t.childs.some(hasReturn));
        if (body.childs.some(hasReturn)) continue;
        if (signature.out === "void") zpRegisterVoidBodies.add(body);
        else zpRegisterResultBodies.set(body, finalExpr);
    }
}

type ZpFunctionCall = {
    entryLabel: string,
    // size is the slot size in bytes: 1 byte/bool, 2 number or
    // struct address, 4 string/array pair (address then length).
    // kind says how the argument expression is evaluated: a pair
    // takes two registers, scalar and struct one each.
    params: Array<{ name: string, address: number, size: number, kind: "scalar" | "pair" | "struct" }>,
    // True when the callee body leaves its result in registers
    // (R0, plus R1 for a pair) instead of on the data stack
    // (see zpRegisterResultBodies). Always false for void, where
    // there is no result to leave anywhere.
    resultInRegister: boolean,
    resultIsPair: boolean,
    resultIsStruct: boolean,
    resultIsVoid: boolean,
};

// A direct call the register path can emit: a non-macro user
// function with scalar (number/byte/bool), string/array pair or
// struct parameters and scalar, pair, struct or void result, not
// marked unsafe. Anything else returns undefined and the whole
// expression falls back to the classic stack path.
function zpFunctionCall(ast: Token): ZpFunctionCall | undefined {
    if (ast.type !== "word") return undefined;
    const def = getWordDefinition(ast.context, ast.txt);
    if (def?.type !== "function" || def.isMacro) return undefined;
    const signature = ast.functionSignature !== undefined
        && def.signatures.includes(ast.functionSignature)
        ? ast.functionSignature
        : findSuitableSignature(ast.childs, def.signatures);
    if (signature === undefined || zpUnsafeSignatures.has(signature)) return undefined;
    const scalar = (t: ValueType) => t === "number" || t === "byte" || t === "bool";
    const eligible = (t: ValueType) => scalar(t) || zpIsPairType(t) || zpIsStructType(t);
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
        } else if (scalar(paramDef.internalType)) {
            params.push({
                name: paramTokens[i].txt,
                address: paramDef.address,
                size: paramDef.internalType === "number" ? 2 : 1,
                kind: "scalar",
            });
        } else return undefined;
    }
    return {
        entryLabel: `ZPCALL_${body.functionIndex}`,
        params,
        resultInRegister: zpRegisterResultBodies.has(body),
        resultIsPair: zpIsPairType(signature.out),
        resultIsStruct: zpIsStructType(signature.out),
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
function zpCallRegistersNeeded(ast: Token, call: ZpFunctionCall): number | undefined {
    const widths = call.params.map(p => p.size === 4 ? 2 : 1);
    const totalWidth = widths.reduce((a, b) => a + b, 0);
    let offset = 0;
    let stagedNeeded = call.resultIsPair ? 2 : 1;
    let staticNeeded = call.resultIsPair ? 2 : 1;
    for (let i = 0; i < ast.childs.length; i++) {
        const childNeeded = call.params[i].kind === "pair"
            ? zpPairExprRegistersNeeded(ast.childs[i])
            : call.params[i].kind === "struct"
                ? zpStructExprRegistersNeeded(ast.childs[i])
                : zpExprRegistersNeeded(ast.childs[i]);
        if (childNeeded === undefined) return undefined;
        stagedNeeded = Math.max(stagedNeeded, offset + childNeeded);
        staticNeeded = Math.max(staticNeeded, childNeeded);
        offset += widths[i];
    }
    // Register staging is used when it fits within R0..R7 from a
    // zero base; at a nonzero destination the emitter may still
    // choose static staging, whose need is the smaller bound
    // already accounted by the caller's register arithmetic.
    return stagedNeeded <= ZP_REGISTER_COUNT ? stagedNeeded : staticNeeded;
}

// Registers needed for a string/array pair expression, address
// and length landing in two consecutive registers: a pair
// variable, a string literal, or a call returning a pair.
function zpPairExprRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpPairExprRegistersNeeded(ast.childs[0]);
    }
    if (!zpIsPairType(ast.out)) return undefined;
    if (zpPairVariable(ast) !== undefined) return 2;
    if (ast.type === "literal" && ast.out === "string") return 2;
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsPair) {
        return zpCallRegistersNeeded(ast, call);
    }
    return undefined;
}

// Registers needed for a struct expression, the record address
// landing in one register: a struct variable, a call returning a
// struct, or a struct-typed field of another struct expression.
function zpStructExprRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpStructExprRegistersNeeded(ast.childs[0]);
    }
    if (!zpIsStructType(ast.out)) return undefined;
    if (zpStructVariable(ast) !== undefined) return 1;
    if (ast.type === "arrow") {
        const field = zpStructField(ast);
        if (field === undefined || !zpIsStructType(field.type)) return undefined;
        return zpStructExprRegistersNeeded(ast.childs[0]);
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsStruct) {
        return zpCallRegistersNeeded(ast, call);
    }
    return undefined;
}

function zpExprRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        // A bracketed sub-expression, [tab at j]: transparent.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "literal" && (ast.out === "number" || ast.out === "byte" || ast.out === "bool")) {
        return 1;
    }
    if (zpScalarVariable(ast) !== undefined) {
        return 1;
    }
    if (ast.type === "at" && ast.childs.length === 2
        && (ast.out === "number" || ast.out === "byte")
        && zpArrayVariable(ast.childs[0]) !== undefined) {
        // Index evaluated into the result register itself.
        return zpExprRegistersNeeded(ast.childs[1]);
    }
    if (ast.type === "peek" && ast.childs.length === 1 && ast.out === "byte") {
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "cast_byte" && ast.childs.length === 1 && ast.out === "byte") {
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "cast_number" && ast.childs.length === 1 && ast.out === "number") {
        // Byte to number: registers already hold the zero-extended
        // value, so the cast is transparent. This is what lets a
        // byte-array element feed a number context (an index, a
        // number variable) without leaving the register path.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "div" || ast.type === "mod") && ast.childs.length === 2 && (ast.out === "number" || ast.out === "byte")
        && zpPow2DivisorShift(ast.childs[1]) !== undefined) {
        // The divisor is a compile-time constant: only the
        // dividend needs registers, the shift/mask is in place.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "plus" || ast.type === "minus") && ast.childs.length === 2 && (ast.out === "number" || ast.out === "byte")) {
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right);
    }
    if (zpComparisonTruth(ast.type) !== undefined && ast.childs.length === 2 && ast.out === "bool") {
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right);
    }
    if (ast.type === "not" && ast.childs.length === 1
        && (ast.out === "bool" || ast.out === "byte" || ast.out === "number")) {
        // Postfix ! on bool, byte or number, in place: 1 - x
        // modulo the type width, as the classic path computes.
        return zpExprRegistersNeeded(ast.childs[0]);
    }
    if ((ast.type === "and" || ast.type === "or") && ast.childs.length === 2 && ast.out === "bool") {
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
    if (ast.type === "mult" && ast.childs.length === 2 && ast.out === "number") {
        // Generic multiplication: both operands, plus one
        // scratch register for the accumulator.
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right, 3);
    }
    if ((ast.type === "div" || ast.type === "mod") && ast.childs.length === 2
        && (ast.out === "number" || ast.out === "byte")) {
        // Generic division: both operands, plus remainder and
        // trial-subtraction scratch registers. The power-of-two
        // divisor case above needs neither.
        const left = zpExprRegistersNeeded(ast.childs[0]);
        const right = zpExprRegistersNeeded(ast.childs[1]);
        if (left === undefined || right === undefined) return undefined;
        return Math.max(left, 1 + right, 4);
    }
    if (ast.type === "lenght" && ast.childs.length === 1 && ast.out === "number") {
        // Length of a pair expression: the pair lands in the
        // destination and the next register, length is the second.
        return zpPairExprRegistersNeeded(ast.childs[0]);
    }
    if (ast.type === "arrow" && (ast.out === "number" || ast.out === "byte" || ast.out === "bool")) {
        // Scalar field of a struct expression: the record address
        // lands in the destination register and is dereferenced
        // in place through TOS.
        const field = zpStructField(ast);
        if (field === undefined) return undefined;
        return zpStructExprRegistersNeeded(ast.childs[0]);
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && !call.resultIsPair && !call.resultIsStruct && !call.resultIsVoid) {
        return zpCallRegistersNeeded(ast, call);
    }
    return undefined;
}

// Emit a zp call with result at R<reg> (scalar) or R<reg>/R<reg+1>
// (string/array pair, address then length). Arguments, scalar or
// pair in any order, are staged before any parameter slot is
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
function compileZpCall(ast: Token, call: ZpFunctionCall, reg: number, needHigh = true): Assembly {
    const widths = call.params.map(p => p.size === 4 ? 2 : 1);
    const offsets: number[] = [];
    let totalWidth = 0;
    for (const w of widths) { offsets.push(totalWidth); totalWidth += w; }
    const needed = zpCallRegistersNeeded(ast, call)!;
    const stageInRegisters = ast.childs.length > 1
        && reg + needed <= ZP_REGISTER_COUNT
        && reg + totalWidth <= ZP_REGISTER_COUNT;
    const asm: Assembly = [
        `; zp: call ${ast.txt}, arguments into parameter slots, ${call.resultIsVoid ? "void result" : call.resultIsPair ? `pair result into R${reg}/R${reg + 1}` : `result into R${reg}`}`,
    ];
    let argsLabel = "";
    if (ast.childs.length > 1 && !stageInRegisters) {
        argsLabel = `ZP_ARGS_${zpLabelIndex++}`;
        zpSpillSlotDefinitions.push(`${argsLabel} DS ${2 * totalWidth}`);
    }
    for (let i = 0; i < ast.childs.length; i++) {
        const stageReg = stageInRegisters ? reg + offsets[i] : reg;
        asm.push(...(call.params[i].kind === "pair"
            ? compilePairExprToZpRegisters(ast.childs[i], stageReg)
            : call.params[i].kind === "struct"
                ? compileStructExprToZpRegister(ast.childs[i], stageReg)
                : compileExprToZpRegister(ast.childs[i], stageReg, call.params[i].size === 2)));
        if (argsLabel !== "") {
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
    for (let i = 0; i < ast.childs.length; i++) {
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
            if (param.size === 2 || param.size === 4) {
                asm.push(load[1], `STA ${param.address + 2 * k + 1}`);
            }
        }
    }
    let spillLabel = "";
    if (reg > 0) {
        spillLabel = `ZP_SPILL_${zpLabelIndex++}`;
        zpSpillSlotDefinitions.push(`${spillLabel} DS ${2 * reg}`);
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
    asm.push(`JSR ${call.entryLabel}`);
    if (call.resultIsVoid) {
        // Nothing to collect: the callee left no result on the
        // data stack and none in registers.
    } else if (call.resultInRegister) {
        if (call.resultIsPair) {
            if (reg !== 0) {
                // Copy length first when the destination overlaps
                // R1 (reg === 1), so it is not overwritten by the
                // address copy.
                asm.push(
                    "; zp: pair result in R0/R1, copy to destination registers",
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
    if (reg > 0) {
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
    if (!call.resultInRegister && !call.resultIsPair && !call.resultIsVoid && needHigh) {
        asm.push(
            "LDA TOS",
            `STA R${reg}`,
            ...(ast.out === "byte" || ast.out === "bool"
                ? ["LDA #0"]
                : ["LDA TOS+1"]),
            `STA R${reg}+1`,
        );
    } else if (!call.resultInRegister && !call.resultIsPair && !call.resultIsVoid) {
        asm.push("LDA TOS", `STA R${reg}`);
    }
    return asm;
}

// Evaluate a struct expression into R<reg>: the record address
// from a struct variable slot, a call returning a struct, or a
// struct-typed field dereferenced through TOS.
function compileStructExprToZpRegister(ast: Token, reg: number): Assembly {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compileStructExprToZpRegister(ast.childs[0], reg);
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
            `LDA R${reg}`,
            "STA TOS",
            `LDA R${reg}+1`,
            "STA TOS+1",
            `LDY #${field.offset}`,
            "LDA (TOS),Y",
            `STA R${reg}`,
            "INY",
            "LDA (TOS),Y",
            `STA R${reg}+1`,
        ];
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsStruct) {
        return compileZpCall(ast, call, reg);
    }
    // Unreachable when zpStructExprRegistersNeeded accepted the
    // expression; keep a loud marker instead of silent bad code.
    return [`; zp: unsupported struct expression ${ast.txt}`];
}

// Evaluate a string/array pair expression into R<reg> (address)
// and R<reg+1> (length): a pair variable loaded from its fixed
// slot, a string literal, or a call returning a pair.
function compilePairExprToZpRegisters(ast: Token, reg: number): Assembly {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compilePairExprToZpRegisters(ast.childs[0], reg);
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
        const labelIndex = stringTable.length;
        stringTable.push(ast.txt);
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
    const call = zpFunctionCall(ast);
    if (call !== undefined && call.resultIsPair) {
        return compileZpCall(ast, call, reg);
    }
    // Unreachable when zpPairExprRegistersNeeded accepted the
    // expression; keep a loud marker instead of silent bad code.
    return [`; zp: unsupported pair expression ${ast.txt}`];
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
function compileAtZp(ast: Token, reg: number, destLow: string, destHigh: string, needHigh = true): Assembly {
    const array = zpArrayVariable(ast.childs[0])!;
    const seqAccess = zpSeqArrayAccess(ast);
    if (seqAccess !== undefined) {
        const { seq, offset } = seqAccess;
        if (zpSeqPageY) {
            return [
                `; zp: ${seq.name} page sequential element at (${seq.pointer}),Y, LDA (${seq.pointer}),Y`,
                `LDA (${seq.pointer}),Y`,
                `STA ${destLow}`,
                ...(needHigh ? ["LDA #0", `STA ${destHigh}`] : []),
            ];
        }
        if (zpSeqAbsoluteY && seq.staticLabel !== undefined) {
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
    if (zpIsByteExpr(ast.childs[1])) {
        // Byte index: LDA (base),Y with the index in Y, no
        // scaling and no element-address addition. A hot
        // index variable loads Y directly from zero page.
        const directIndex = zpDirectScalar(ast.childs[1]);
        const indexInX = zpIsXIndex(ast.childs[1]);
        const base = zpByteIndexBaseAsm(reg, array, directIndex?.address, indexInX, ast.childs[1]);
        const load = (pointer: string): Assembly => [
            `LDA (${pointer}),Y`,
            `STA ${destLow}`,
            ...(array.elementSize === 2
                ? (needHigh ? ["INY", `LDA (${pointer}),Y`, `STA ${destHigh}`] : [])
                : (needHigh ? ["LDA #0", `STA ${destHigh}`] : [])),
        ];
        if (base.pagePointer !== undefined) {
            const id = zpLabelIndex++;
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
    return [
        ...compileExprToZpRegister(ast.childs[1], reg),
        `; zp: ${ast.childs[0].txt} at index in R${reg}, element size ${array.elementSize}, no len+address pair`,
        ...zpScaleIndexAsm(reg, array.elementSize),
        ...zpElementPointerAsm(reg, array.address),
        "LDY #0",
        "LDA (TOS),Y",
        `STA ${destLow}`,
        ...(array.elementSize === 2
            ? (needHigh ? ["INY", "LDA (TOS),Y", `STA ${destHigh}`] : [])
            : (needHigh ? ["LDA #0", `STA ${destHigh}`] : [])),
    ];
}

function compileExprToZpRegister(ast: Token, reg: number, needHigh = true): Assembly {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return compileExprToZpRegister(ast.childs[0], reg, needHigh);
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
                : (needHigh ? ["LDA #0", `STA R${reg}+1`] : [])),
        ];
    }
    const call = zpFunctionCall(ast);
    if (call !== undefined && !call.resultIsPair) {
        return compileZpCall(ast, call, reg, needHigh);
    }
    if (ast.type === "arrow") {
        const field = zpStructField(ast)!;
        const size = ast.out === "number" ? 2 : 1;
        return [
            ...compileStructExprToZpRegister(ast.childs[0], reg),
            `; zp: struct field ${ast.childs[1].txt} at offset ${field.offset} through TOS into R${reg}`,
            `LDA R${reg}`,
            "STA TOS",
            `LDA R${reg}+1`,
            "STA TOS+1",
            `LDY #${field.offset}`,
            "LDA (TOS),Y",
            `STA R${reg}`,
            ...(size === 2
                ? (needHigh ? ["INY", "LDA (TOS),Y", `STA R${reg}+1`] : [])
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
    if (ast.type === "literal") {
        const number = ast.out === "bool" ? (ast.txt === "true" ? 1 : 0) : getNumberFromLiteral(ast.txt);
        const lsb = number & 255;
        const msb = ast.out === "number" ? (number >> 8) & 255 : 0;
        return [
            `; zp: load literal ${ast.txt} into R${reg}`,
            `LDA #${lsb}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA #${msb}`, `STA R${reg}+1`] : []),
        ];
    }
    if (zpComparisonTruth(ast.type) !== undefined) {
        const byteOperands = zpIsByteExpr(ast.childs[0]) && zpIsByteExpr(ast.childs[1]);
        const direct = zpDirectScalar(ast.childs[1]);
        if (direct !== undefined) {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, !byteOperands),
                ...zpCompareToBoolAsm(reg, ast.type, byteOperands, needHigh,
                    `${direct.address}`, direct.size === 2 ? `${direct.address + 1}` : "#0"),
            ];
        }
        const literal = zpConstantLiteral(ast.childs[1]);
        if (literal !== undefined) {
            return [
                ...compileExprToZpRegister(ast.childs[0], reg, !byteOperands),
                ...zpCompareToBoolAsm(reg, ast.type, byteOperands, needHigh,
                    `#${literal & 255}`, `#${(literal >> 8) & 255}`),
            ];
        }
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, !byteOperands),
            ...compileExprToZpRegister(ast.childs[1], reg + 1, !byteOperands),
            ...zpCompareToBoolAsm(reg, ast.type, byteOperands, needHigh),
        ];
    }
    if (ast.type === "not") {
        // Postfix ! is 1 - x modulo the type width, the value
        // the classic complement-and-add-two computes: bool
        // negation, and the same byte/number arithmetic.
        if (ast.out === "number") {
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
        // Both operands evaluated, left then right, as in the
        // classic path; the result is normalised to 0/1.
        const id = zpLabelIndex++;
        const zero = `zp_logic_zero_${id}`;
        const done = `zp_logic_done_${id}`;
        const direct = zpDirectScalar(ast.childs[1]);
        return [
            ...compileExprToZpRegister(ast.childs[0], reg, false),
            ...(direct !== undefined ? [] : compileExprToZpRegister(ast.childs[1], reg + 1, false)),
            `; zp: R${reg} ${ast.type} ${direct !== undefined ? `zp ${direct.address}` : `R${reg + 1}`} into R${reg}, normalised to 0/1`,
            `LDA R${reg}`,
            `${ast.type === "and" ? "AND" : "ORA"} ${direct !== undefined ? direct.address : `R${reg + 1}`}`,
            `BEQ ${zero}`,
            "LDA #1",
            `JMP ${done}`,
            `${zero}:`,
            "LDA #0",
            `${done}:`,
            `STA R${reg}`,
            ...(needHigh ? ["LDA #0", `STA R${reg}+1`] : []),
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
        return compileAtZp(ast, reg, `R${reg}`, `R${reg}+1`, needHigh);
    }
    if (ast.type === "peek") {
        const seq = zpSeqPeek(ast);
        if (seq !== undefined) {
            return [
                `; zp: sequential peek ${seq.name}+${zpSeqCopyOffset} through zp pointer ${seq.address}`,
                `LDY #${zpSeqCopyOffset}`,
                `LDA (${seq.address}),Y`,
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
    if (ast.type === "cast_number") {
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
        const shift = zpPow2DivisorShift(ast.childs[1]);
        if (shift === undefined) {
            // Generic unsigned division, the same shift/subtract
            // algorithm as DIV16WITHMOD, in registers: dividend
            // in R<reg> becomes the quotient, divisor in
            // R<reg+1>, remainder in R<reg+2>, trial subtraction
            // low byte in R<reg+3>. Division by zero matches the
            // classic routine: quotient 65535, remainder the
            // dividend.
            const id = zpLabelIndex++;
            const loop = `zp_div_loop_${id}`;
            const skip = `zp_div_skip_${id}`;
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
        // Generic unsigned multiplication, low 16 bits, the
        // same shift/add algorithm as MUL16, in registers:
        // multiplicand in R<reg> shifted left each step,
        // multiplier in R<reg+1> shifted right, accumulator in
        // R<reg+2>. A constant operand with a cheap chain took
        // the zpMultConstant path above instead.
        const id = zpLabelIndex++;
        const loop = `zp_mul_loop_${id}`;
        const skip = `zp_mul_skip_${id}`;
        return [
            ...compileExprToZpRegister(ast.childs[0], reg),
            ...compileExprToZpRegister(ast.childs[1], reg + 1),
            `; zp: R${reg} * R${reg + 1} by shift/add, low 16 bits, no MUL16`,
            "LDA #0",
            `STA R${reg + 2}`,
            `STA R${reg + 2}+1`,
            "LDY #16",
            `${loop}:`,
            `LSR R${reg + 1}+1`,
            `ROR R${reg + 1}`,
            `BCC ${skip}`,
            "CLC",
            `LDA R${reg + 2}`,
            `ADC R${reg}`,
            `STA R${reg + 2}`,
            `LDA R${reg + 2}+1`,
            `ADC R${reg}+1`,
            `STA R${reg + 2}+1`,
            `${skip}:`,
            `ASL R${reg}`,
            `ROL R${reg}+1`,
            "DEY",
            `BNE ${loop}`,
            `LDA R${reg + 2}`,
            `STA R${reg}`,
            ...(needHigh ? [`LDA R${reg + 2}+1`, `STA R${reg}+1`] : []),
        ];
    }
    if (ast.type === "minus") {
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
    // clear the high byte, no promotion to number.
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
function compileByteExprToAccumulator(ast: Token): Assembly | undefined {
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
            const value = zpForeachValue!;
            if (zpSeqPageY) {
                return [
                    `; zp: foreach element ${value.name} from source cursor (${value.pointer}),Y into accumulator`,
                    `LDA (${value.pointer}),Y`,
                ];
            }
            if (zpSeqAbsoluteY && value.staticLabel !== undefined) {
                return [
                    `; zp: foreach element ${value.name} from static source ${value.staticLabel}+${zpSeqCopyOffset! * value.elementSize},Y into accumulator`,
                    `LDA ${value.staticLabel}+${zpSeqCopyOffset! * value.elementSize},Y`,
                ];
            }
            return [
                `; zp: foreach element ${value.name} from source cursor (${value.pointer})+${zpSeqCopyOffset} into accumulator`,
                `LDY #${zpSeqCopyOffset! * value.elementSize}`,
                `LDA (${value.pointer}),Y`,
            ];
        }
        return zpIsXIndex(token) ? ["TXA"] : [`LDA ${variable.address}`];
    }
    if (token.type === "at" && token.childs.length === 2 && zpIsByteExpr(token.childs[1])) {
        const array = zpArrayVariable(token.childs[0]);
        if (array === undefined || array.elementSize !== 1) return undefined;
        const seqAccess = zpSeqArrayAccess(token);
        if (seqAccess !== undefined) {
            if (zpSeqPageY) {
                return [
                    `; zp: ${seqAccess.seq.name} page sequential element into accumulator, LDA (${seqAccess.seq.pointer}),Y`,
                    `LDA (${seqAccess.seq.pointer}),Y`,
                ];
            }
            if (zpSeqAbsoluteY && seqAccess.seq.staticLabel !== undefined) {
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
        if (directIndex === undefined && literalIndex === undefined && !indexInX) return undefined;
        return [
            `; zp: ${token.childs[0].txt} at byte index into accumulator, LDA (${pointer}),Y`,
            ...zpByteIndexBaseAsm(0, array, directIndex?.address, indexInX).asm,
            ...(directIndex !== undefined || indexInX ? [] : [`LDY #${literalIndex! & 255}`]),
            `LDA (${pointer}),Y`,
        ];
    }
    if (token.type === "peek" && token.childs.length === 1) {
        const seq = zpSeqPeek(token);
        if (seq !== undefined) {
            return [`LDY #${zpSeqCopyOffset}`, `LDA (${seq.address}),Y`];
        }
        const direct = zpDirectScalar(token.childs[0]);
        if (direct === undefined || direct.size !== 2) return undefined;
        return ["LDY #0", `LDA (${direct.address}),Y`];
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
    if ((token.type === "plus" || token.type === "minus") && token.out === "byte"
        && token.childs.length === 2) {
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
                    if (zpSeqAbsoluteY && seqAccess.seq.staticLabel !== undefined) {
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

function compilePrintZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "print" && ast.type !== "prin") return undefined;
    if (ast.childs.length !== 1) return undefined;
    const needed = zpExprRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    const ret: Assembly = [
        `; zp-registers: ${ast.txt} of a register expression, no 16-bit stack`,
        ...compileExprToZpRegister(ast.childs[0], 0, ast.childs[0].out !== "bool"),
    ];
    if (ast.childs[0].out === "bool") {
        // Booleans print as Y/N, exactly like the classic path.
        const id = zpLabelIndex++;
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
    if (ast.type === "print") {
        ret.push("LDA #13");
        ret.push("JSR EMIT");
    }
    return ret;
}

// Assignment of a register expression to a fixed-address scalar
// variable: c: a + b, and the declaration form 'c a + b. The
// expression is evaluated into R0 and stored straight to the
// variable address, truncating to one byte for byte variables,
// exactly like getAsmForSetWordFixed does with the popped value.
function compileSetWordZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "set_word" && ast.type !== "lit_word") return undefined;
    if (ast.childs.length !== 1) return undefined;
    const staticArray = zpStaticByAssignment.get(ast);
    if (staticArray !== undefined) {
        // Static storage: (re)initialise the fixed region --
        // copy from the ROM init image for a literal, zero-fill
        // for a sized array -- and store label+length into the
        // pair slot, where every existing access form finds it.
        // No heap space is consumed and no code is modified.
        const size = staticArray.length * staticArray.elementSize;
        const id = zpLabelIndex++;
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
    if (zpFusedAssignments.has(ast)) {
        // Dead index assignment: every read of the variable is a
        // derived-pointer access in this loop, which evaluates
        // the residual expression itself. See zpLoopDerivedPlan.
        return [`; zp: ${ast.txt} assignment strength-reduced into derived pointer, store skipped`];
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
function compileChangeZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "change" || ast.childs.length !== 3) return undefined;
    const array = zpArrayVariable(ast.childs[0]);
    if (array === undefined) return undefined;
    const valueNeeded = zpExprRegistersNeeded(ast.childs[2]);
    const indexNeeded = zpExprRegistersNeeded(ast.childs[1]);
    if (valueNeeded === undefined || indexNeeded === undefined) return undefined;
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
    const seqAccess = zpSeqArrayAccess(ast);
    if (seqAccess !== undefined) {
        const { seq, offset } = seqAccess;
        if (zpSeqPageY) {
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
                    `; zp-registers: change ${seq.name} page sequential element at (${seq.pointer}),Y, value is foreach element ${zpForeachValue!.name} at (${zpForeachValue!.pointer}),Y, LDA/STA (${seq.pointer}),Y, no 16-bit stack`,
                    `LDA (${zpForeachValue!.pointer}),Y`,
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
        if (zpSeqAbsoluteY && seq.staticLabel !== undefined) {
            const label = seq.staticLabel;
            if (zpIsForeachValue(ast.childs[2])
                && zpForeachValue!.staticLabel !== undefined) {
                const srcLabel = zpForeachValue!.staticLabel;
                const srcOffset = zpSeqCopyOffset! * zpForeachValue!.elementSize;
                return [
                    `; zp-registers: change ${seq.name} static sequential element at ${label}+${offset},Y, value is foreach element ${zpForeachValue!.name} at ${srcLabel}+${srcOffset},Y, LDA/STA absolute,Y, no 16-bit stack`,
                    `LDA ${srcLabel}+${srcOffset},Y`,
                    `STA ${label}+${offset},Y`,
                    ...(seq.elementSize === 2 ? [
                        zpForeachValue!.elementSize === 2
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
            const value = zpForeachValue!;
            const srcOffset = zpSeqCopyOffset! * value.elementSize;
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
        return [
            `; zp-registers: change ${seq.name} sequential element at (${seq.pointer})+${offset}, STA (${seq.pointer}),Y, no 16-bit stack`,
            ...compileExprToZpRegister(ast.childs[2], 0, seq.elementSize === 2),
            `LDY #${offset}`,
            "LDA R0",
            `STA (${seq.pointer}),Y`,
            ...(seq.elementSize === 2 ? ["INY", "LDA R0+1", `STA (${seq.pointer}),Y`] : []),
        ];
    }
    if (zpIsByteExpr(ast.childs[1])) {
        // Byte index: STA (base),Y. Value (R0) and index (R1) are
        // evaluated first; Y and the TOS base are set up after
        // both, so a nested access in either sub-expression
        // cannot clobber them, and R0 survives the setup.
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
            const id = zpLabelIndex++;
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
    return [
        `; zp-registers: change ${ast.childs[0].txt} element, no 16-bit stack`,
        ...(useDirect ? [] : compileExprToZpRegister(ast.childs[2], 0, array.elementSize === 2)),
        ...compileExprToZpRegister(ast.childs[1], 1),
        ...zpScaleIndexAsm(1, array.elementSize),
        ...zpElementPointerAsm(1, array.address),
        "LDY #0",
        ...(useDirect ? storeDirect("TOS") : [
            "LDA R0",
            "STA (TOS),Y",
            ...(array.elementSize === 2 ? ["INY", "LDA R0+1", "STA (TOS),Y"] : []),
        ]),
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
type ZpCmpSwap = {
    pointer: string, offset: number, elementSize: number,
    staticLabel?: string,
    leftAddress: number, rightAddress: number,
    relation: TokenType, readTokens: Set<Token>,
    leftDef: Token, rightDef: Token,
};

function zpCmpSwapShape(statements: Token[], i: number): ZpCmpSwap | undefined {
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
        if (zpSeqIndexInc !== undefined && variable.address === zpSeqIndexInc.address) return undefined;
        if (zpXIndex !== undefined && variable.address === zpXIndex.address) return undefined;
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
function zpCmpSwapReadOk(read: Token): boolean {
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

function zpCmpSwapPlan(statements: Token[], i: number): ZpCmpSwap | undefined {
    const shape = zpCmpSwapShape(statements, i);
    if (shape === undefined) return undefined;
    for (const def of [shape.leftDef, shape.rightDef]) {
        const reads = zpScalarReads.get(def) ?? [];
        if (!reads.every((read) => shape.readTokens.has(read)
            || zpCmpSwapReadOk(read))) return undefined;
    }
    return shape;
}

function zpCmpSwapAsm(plan: ZpCmpSwap): Assembly {
    const { pointer, offset: o, relation } = plan;
    const id = zpLabelIndex++;
    const done = `zp_cmpswap_done_${id}`;
    const swapLow = `zp_cmpswap_swap_${id}`;
    const swapHigh = `zp_cmpswap_swaphi_${id}`;
    const comment = `; zp: compare-swap adjacent elements at (${pointer})+${o}, relation ${relation}, right element compared in accumulator, no 16-bit stack`;
    if (zpSeqAbsoluteY && plan.staticLabel !== undefined) {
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

// A statement block containing a compare-swap pattern: the
// three pattern statements compile to the idiom, everything
// else through the normal machinery. Blocks without a pattern
// keep the generic compilation untouched.
function compileBlockZpCmpSwap(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "block") return undefined;
    const plans = new Map<number, ZpCmpSwap>();
    for (let i = 0; i + 2 < ast.childs.length; i++) {
        const plan = zpCmpSwapPlan(ast.childs, i);
        if (plan !== undefined) {
            plans.set(i, plan);
            i += 2;
        }
    }
    if (plans.size === 0) return undefined;
    const ret: Assembly = [];
    for (let i = 0; i < ast.childs.length; i++) {
        const plan = plans.get(i);
        if (plan !== undefined) {
            ret.push(...zpCmpSwapAsm(plan));
            i += 2;
        } else {
            ret.push(...compile(vocabulary, ast.childs[i], target));
        }
    }
    return ret;
}

// poke address value: same shape as change. The value (usually
// cast to byte with !<) goes into R0, the address into R1 and
// then through the TOS pointer. This is the plasma inner loop's
// output instruction, so it belongs in the register subset.
function compilePokeZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "poke" || ast.childs.length !== 2) return undefined;
    const valueNeeded = zpExprRegistersNeeded(ast.childs[1]);
    const addressNeeded = zpExprRegistersNeeded(ast.childs[0]);
    if (valueNeeded === undefined || addressNeeded === undefined) return undefined;
    if (Math.max(valueNeeded, 1 + addressNeeded) > ZP_REGISTER_COUNT) return undefined;
    const direct = zpDirectScalar(ast.childs[0]);
    if (direct !== undefined && direct.size === 2) {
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
                ...(yReady ? [] : [`LDY #${seq !== undefined ? zpSeqCopyOffset : 0}`]),
                `STA (${direct.address}),Y`,
            ];
        }
        if (seq !== undefined) {
            return [
                `; zp-registers: sequential poke ${seq.name}+${zpSeqCopyOffset} through zp pointer ${direct.address}, no 16-bit stack`,
                ...compileExprToZpRegister(ast.childs[1], 0, false),
                `LDY #${zpSeqCopyOffset}`,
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
function compileCallStatementZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "word" || ast.out !== "void") return undefined;
    const call = zpFunctionCall(ast);
    if (call === undefined || !call.resultIsVoid) return undefined;
    const needed = zpCallRegistersNeeded(ast, call);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    return [
        `; zp-registers: void call ${ast.txt} as a statement, no 16-bit stack`,
        ...compileZpCall(ast, call, 0),
    ];
}

// p -> x: value, scalar field of a struct variable: the value
// expression into R0, the record address through TOS, store
// indirectly at the field offset, truncating to one byte for
// byte/bool fields like the classic path.
function compileSetArrowZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "set_arrow" || ast.childs.length !== 3) return undefined;
    const structVariable = zpStructVariable(ast.childs[0]);
    if (structVariable === undefined) return undefined;
    const field = zpStructField(ast);
    if (field === undefined) return undefined;
    if (field.type !== "number" && field.type !== "byte" && field.type !== "bool") return undefined;
    const needed = zpExprRegistersNeeded(ast.childs[2]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    return [
        `; zp-registers: ${ast.childs[0].txt} -> ${ast.childs[1].txt}: from a register expression, no 16-bit stack`,
        ...compileExprToZpRegister(ast.childs[2], 0, field.type === "number"),
        `LDA ${structVariable.address}`,
        "STA TOS",
        `LDA ${structVariable.address + 1}`,
        "STA TOS+1",
        `LDY #${field.offset}`,
        "LDA R0",
        "STA (TOS),Y",
        ...(field.type === "number" ? ["INY", "LDA R0+1", "STA (TOS),Y"] : []),
    ];
}

// Registers a pure boolean condition needs when branched on
// directly: operands are evaluated one at a time into R0, so
// and/or need the larger side, not one register per side.
function zpBoolBranchRegistersNeeded(ast: Token): number | undefined {
    if ((ast.type === "block" || ast.type === "group") && ast.childs.length === 1) {
        return zpBoolBranchRegistersNeeded(ast.childs[0]);
    }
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

// Branch straight to body or end on a boolean condition. Pure
// and/or/not short-circuit, each comparison leaf branching from
// the three-way primitive with no boolean materialised; anything
// else is evaluated into R0 and tested. The caller checks purity
// before short-circuiting: the classic path evaluates both
// operands of and/or, so a side effect must never be skipped.
function compileZpBoolBranch(condition: Token, body: string, end: string, fallthrough: "body" | "end" = "body"): Assembly {
    if ((condition.type === "block" || condition.type === "group") && condition.childs.length === 1) {
        return compileZpBoolBranch(condition.childs[0], body, end, fallthrough);
    }
    if (zpIsPureExpr(condition)) {
        if ((condition.type === "and" || condition.type === "or") && condition.childs.length === 2) {
            const mid = `zp_logic_mid_${zpLabelIndex++}`;
            return condition.type === "and"
                ? [
                    ...compileZpBoolBranch(condition.childs[0], mid, end, "body"),
                    `${mid}:`,
                    ...compileZpBoolBranch(condition.childs[1], body, end, fallthrough),
                ]
                : [
                    ...compileZpBoolBranch(condition.childs[0], body, mid, "end"),
                    `${mid}:`,
                    ...compileZpBoolBranch(condition.childs[1], body, end, fallthrough),
                ];
        }
        if (condition.type === "not" && condition.childs.length === 1 && condition.out === "bool") {
            return compileZpBoolBranch(condition.childs[0], end, body,
                fallthrough === "body" ? "end" : "body");
        }
        if (zpComparisonTruth(condition.type) !== undefined && condition.childs.length === 2) {
            const byteOperands = zpIsByteExpr(condition.childs[0]) && zpIsByteExpr(condition.childs[1]);
            // A plain variable on the left compares straight
            // from its slot when the right side is also a direct
            // operand: both reads are side-effect free, so the
            // evaluation order between them is unobservable.
            const leftToken = zpUnwrapExpr(condition.childs[0]);
            const leftScalar = zpScalarVariable(leftToken);
            const leftDirect = leftScalar !== undefined && !zpIsXIndex(leftToken)
                ? leftScalar : undefined;
            const leftAsm = leftDirect !== undefined
                ? [] : compileExprToZpRegister(condition.childs[0], 0, !byteOperands);
            const leftRef = leftDirect !== undefined ? `${leftDirect.address}` : undefined;
            const leftHighRef = leftDirect !== undefined
                ? leftDirect.size === 2 ? `${leftDirect.address + 1}` : "#0" : undefined;
            const direct = zpDirectScalar(condition.childs[1]);
            if (direct !== undefined) {
                return [
                    ...leftAsm,
                    ...zpCompareBranchAsm(0, condition.type, false, body, end, byteOperands,
                        `${direct.address}`, direct.size === 2 ? `${direct.address + 1}` : "#0",
                        leftRef, leftHighRef, fallthrough),
                ];
            }
            const literal = zpConstantLiteral(condition.childs[1]);
            if (literal !== undefined) {
                return [
                    ...leftAsm,
                    ...zpCompareBranchAsm(0, condition.type, false, body, end, byteOperands,
                        `#${literal & 255}`, `#${(literal >> 8) & 255}`,
                        leftRef, leftHighRef, fallthrough),
                ];
            }
            return [
                ...compileExprToZpRegister(condition.childs[0], 0, !byteOperands),
                ...compileExprToZpRegister(condition.childs[1], 1, !byteOperands),
                ...zpCompareBranchAsm(0, condition.type, false, body, end, byteOperands,
                    undefined, undefined, undefined, undefined, fallthrough),
            ];
        }
    }
    const trampoline = `zp_logic_true_${zpLabelIndex++}`;
    return [
        ...compileExprToZpRegister(condition, 0, false),
        "LDA R0",
        // Branch over jumps, not straight to body or end: both
        // can exceed the 6502 branch range (a not swaps them, an
        // and/or mid label is near but the final targets are not).
        `BNE ${trampoline}`,
        `JMP ${end}`,
        `${trampoline}:`,
        `JMP ${body}`,
    ];
}

// if/while with a register condition. A pure boolean condition
// branches directly (comparisons from the three-way compare,
// and/or/not short-circuiting), with no boolean materialised in
// R0; any other supported boolean expression is evaluated into
// R0 and tested. The body compiles with the normal machinery,
// which may itself use the register path, so nested loops and
// the assignments, prints and inc inside them stay off the data
// stack. No POP16 to test the condition, unlike the classic path.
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
function zpUnrollPlan(ast: Token): { varToken: Token, limit?: number, limitToken?: Token, factor: number } | undefined {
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
    if (body.type !== "block" || body.childs.length === 0 || body.childs.length > 8) return undefined;
    const last = body.childs[body.childs.length - 1];
    if (last.type !== "inc" || last.childs[0]?.txt !== varToken.txt) return undefined;
    let ok = true;
    const scan = (token: Token, isLast: boolean) => {
        if (!ok) return;
        if (token.type === "return" || token.type === "ref_block" || token.type === "struct"
            || token.type === "while" || token.type === "foreach" || token.type === "lit_word"
            || token.type === "asm" || token.type === "word_block") {
            ok = false;
            return;
        }
        if (!isLast && (token.type === "set_word" || token.type === "inc")
            && (token.txt === varToken.txt || token.childs[0]?.txt === varToken.txt)) {
            ok = false;
            return;
        }
        if (limitToken !== undefined && (token.type === "set_word" || token.type === "inc")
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
function zpXIndexPlan(ast: Token, unroll: { varToken: Token, limit?: number, limitToken?: Token, factor: number }):
    { address: number, name: string } | undefined {
    if (zpXIndex !== undefined) return undefined;
    if (unroll.limit !== undefined && unroll.limit > 255) return undefined;
    if (unroll.limitToken !== undefined && unroll.limitToken.out !== "byte") {
        return undefined;
    }
    // Variable bound needs a free ZPC slot for the guard value.
    if (unroll.limitToken !== undefined && zpBaseCacheSlotsUsed >= ZP_BASE_CACHE_SLOTS) {
        return undefined;
    }
    const variable = zpScalarVariable(unroll.varToken);
    if (variable === undefined) return undefined;
    const body = ast.childs[1];
    for (let i = 0; i < body.childs.length - 1; i++) {
        const statement = body.childs[i];
        if (statement.type === "inc") continue;
        if (statement.type !== "set_word" && statement.type !== "poke"
            && statement.type !== "change" && statement.type !== "if") return undefined;
        if (!zpStatementZpCompilable(statement)) return undefined;
    }
    let ok = true;
    const scan = (token: Token) => {
        if (!ok) return;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && !def.isMacro) ok = false;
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
function zpSeqPtrPlan(body: Token, indexName: string, indexAddress: number,
    limitName: string | undefined, factor: number): ZpSeqPtr[] {
    // A poke to a literal ZPC cache slot address would corrupt
    // hoisted bases; no sequential transform in such a body.
    let zpcPoke = false;
    const scanZpc = (token: Token) => {
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined && address >= 0xa3 && address <= 0xaa) zpcPoke = true;
        }
        for (const child of token.childs) scanZpc(child);
    };
    scanZpc(body);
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
            if (token.type === "inc" && token.childs.length === 1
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
                const scalar = zpScalarVariable(token);
                if (scalar !== undefined && scalar.address === direct.address) ok = false;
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
function zpSeqArrayPlan(body: Token, indexName: string, indexAddress: number,
    limit: number | undefined, factor: number, slotsAvailable: number): ZpSeqArray[] {
    let zpcPoke = false;
    const scanZpc = (token: Token) => {
        if (token.type === "poke" && token.childs.length === 2) {
            const address = zpConstantLiteral(token.childs[0]);
            if (address !== undefined && address >= 0xa3 && address <= 0xaa) zpcPoke = true;
        }
        for (const child of token.childs) scanZpc(child);
    };
    scanZpc(body);
    if (zpcPoke) return [];
    const indexConstant = (token: Token): number | undefined => {
        const expr = zpUnwrapExpr(token);
        const isIndex = (side: Token) => {
            const word = zpUnwrapExpr(side);
            return word.type === "word" && word.childs.length === 0
                && word.txt === indexName
                && zpScalarVariable(word)?.address === indexAddress;
        };
        if (isIndex(expr)) return 0;
        if (expr.type === "plus" && expr.childs.length === 2) {
            for (const [indexSide, constSide] of [[0, 1], [1, 0]] as const) {
                if (!isIndex(expr.childs[indexSide])) continue;
                const constant = zpConstantLiteral(expr.childs[constSide]);
                if (constant === undefined || constant < 0 || constant > 64) return undefined;
                if (expr.out === "byte") {
                    const maxIndex = limit !== undefined
                        ? limit + constant - 1 : 254 + constant;
                    if (maxIndex > 255) return undefined;
                }
                return constant;
            }
        }
        return undefined;
    };
    type Candidate = {
        name: string, names: Set<string>, address: number, elementSize: number,
        accesses: Map<Token, number>, maxConstant: number, disqualified: boolean,
        staticLabel?: string, staticLength?: number, staticMixed?: boolean,
    };
    const candidates = new Map<number, Candidate>();
    const accessArrayTokens = new Set<Token>();
    const scanAccesses = (token: Token) => {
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
                    };
                    candidates.set(array.address, candidate);
                }
                candidate.names.add(token.childs[0].txt);
                const staticEntry = zpStaticByDef.get(array.defToken);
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
                const constant = indexConstant(token.childs[1]);
                if (constant === undefined) {
                    candidate.disqualified = true;
                } else {
                    candidate.accesses.set(token, constant);
                    candidate.maxConstant = Math.max(candidate.maxConstant, constant);
                }
            }
        }
        for (const child of token.childs) scanAccesses(child);
    };
    scanAccesses(body);
    const scanMentions = (token: Token) => {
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
                const scalar = zpScalarVariable(token);
                if (scalar !== undefined && scalar.address === candidate.address) {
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
            }
        }
        for (const child of token.childs) scanMentions(child);
    };
    scanMentions(body);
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
            // factor.
            && (candidate.accesses.size >= 2 || candidate.elementSize === 2
                || (factor === 8
                    && ([...candidate.accesses.keys()]
                        .some((access) => access.type === "change")
                        || limit === undefined || limit >= 64)))
            && (factor - 1 + candidate.maxConstant) * candidate.elementSize <= 255)
        .sort((a, b) => b.accesses.size - a.accesses.size);
    const result: ZpSeqArray[] = [];
    let freeSlots = slotsAvailable;
    for (const candidate of qualified) {
        // A slot an enclosing loop reused for a derived pointer
        // does not hold the plain base: never reuse it here.
        const cachedBase = zpDerivedReusedArrays.has(candidate.address)
            ? undefined : zpBaseCache.get(candidate.address);
        if (freeSlots > 0) {
            result.push({
                name: candidate.name, address: candidate.address,
                elementSize: candidate.elementSize,
                pointer: `ZPC${zpBaseCacheSlotsUsed + (slotsAvailable - freeSlots)}`,
                factor, accesses: candidate.accesses, restoreBase: false,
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
                factor, accesses: candidate.accesses, restoreBase: true,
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
// poke names those slots or a ZPC cache slot.
function zpCountedSlotBodyOk(body: Token, indexName: string, indexAddress: number,
    limitName: string | undefined, limitAddress: number | undefined): boolean {
    for (let i = 0; i < body.childs.length - 1; i++) {
        const statement = body.childs[i];
        if (statement.type === "inc") continue;
        if (statement.type !== "set_word" && statement.type !== "poke"
            && statement.type !== "change" && statement.type !== "if") {
            return false;
        }
        if (!zpStatementZpCompilable(statement)) return false;
    }
    let ok = true;
    const scan = (token: Token) => {
        if (!ok) return;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && !def.isMacro) ok = false;
            if (token.txt !== indexName && token.txt !== limitName) {
                const scalar = zpScalarVariable(token);
                if (scalar !== undefined
                    && (scalar.address === indexAddress
                        || scalar.address === limitAddress)) {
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
            const scalar = zpScalarVariable(token);
            if (scalar !== undefined
                && (scalar.address === indexAddress
                    || scalar.address === limitAddress)) {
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
        for (const child of token.childs) scan(child);
    };
    scan(body);
    return ok;
}

// The loop index is dead in the body when every mention is
// the final inc or the index expression of a sequential
// access (which the pointer form does not evaluate), and no
// peek/poke names the index slot by literal address. Then
// the slot may lag inside an unrolled group.
function zpSeqIndexDead(body: Token, seqArrays: ZpSeqArray[],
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
    const scan = (token: Token) => {
        if (!dead) return;
        if (token.type === "inc") return;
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
        for (const child of token.childs) scan(child);
    };
    scan(body);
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
function zpSeqPageBodyOk(body: Token, seqArrays: ZpSeqArray[],
    indexName: string, indexAddress: number): boolean {
    if (seqArrays.length === 0) return false;
    for (const seq of seqArrays) {
        if (seq.elementSize !== 1) return false;
        for (const constant of seq.accesses.values()) {
            if (constant !== 0) return false;
        }
    }
    if (!zpSeqIndexDead(body, seqArrays, indexName, indexAddress)) return false;
    zpSeqCopyOffset = 0;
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
    zpSeqCopyOffset = undefined;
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
function zpSeqPageAsm(vocabulary: Vocabulary, ast: Token, target: Target,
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
    zpSeqPageY = true;
    zpSeqCopyOffset = 0;
    zpSeqRemainder = false;
    const bodyAsm = compile(vocabulary, ast.childs[1], target);
    zpSeqCopyOffset = undefined;
    zpSeqPageY = false;
    const advanceChunk = (pointer: string): Assembly => {
        const skip = `zp_page_advance_${zpLabelIndex++}`;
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
function zpAdvancePointerAsm(pointer: string, amount: number): Assembly {
    const skip = `zp_advance_${zpLabelIndex++}`;
    return [
        "CLC",
        `LDA ${pointer}`,
        `ADC #${amount}`,
        `STA ${pointer}`,
        `BCC ${skip}`,
        `INC ${pointer}+1`,
        `${skip}:`,
    ];
}

// Sequential element pointer entry: ptr = base + size*index.
// The common entry index is zero (a fresh scan), where the
// pointer is just the base: a runtime zero test copies the
// base (12 cycles, or nothing when the pointer reuses the
// cached base slot) instead of the full scaled-index add.
// A nonzero index pays the test and takes the full entry.
function zpSeqEntryAsm(seqArrays: ZpSeqArray[], indexName: string,
    zeroTest: (fullLabel: string) => Assembly,
    fullEntry: (seqArray: ZpSeqArray, baseLo: string, baseHi: string) => Assembly): Assembly {
    if (seqArrays.length === 0) return [];
    const id = zpLabelIndex++;
    const full = `zp_seq_full_${id}`;
    const done = `zp_seq_done_${id}`;
    const bases = seqArrays.map((seqArray) => {
        const cachedBase = zpDerivedReusedArrays.has(seqArray.address)
            ? undefined : zpBaseCache.get(seqArray.address);
        return {
            seqArray,
            baseLo: cachedBase ?? `${seqArray.address}`,
            baseHi: cachedBase !== undefined
                ? `${cachedBase}+1` : `${seqArray.address + 1}`,
        };
    });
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

function compileIncZpRegister(ast: Token): Assembly | undefined {
    if (ast.type !== "inc" || ast.childs.length !== 1) return undefined;
    if (zpSeqPageY && zpSeqIndexInc !== undefined
        && zpUnwrapExpr(ast.childs[0]).txt === zpSeqIndexInc.name) {
        return [`; zp: inc loop index ${zpSeqIndexInc.name} absorbed into page offset in Y`];
    }
    if (zpSeqAbsoluteY && zpSeqIndexInc !== undefined
        && zpUnwrapExpr(ast.childs[0]).txt === zpSeqIndexInc.name) {
        // Y holds the byte offset: group copies fold the inc
        // into the copy offset and the group advance, the
        // remainder steps Y by one element.
        if (!zpSeqRemainder) {
            return [`; zp: inc loop index ${zpSeqIndexInc.name} absorbed into absolute,Y group offset`];
        }
        const size = zpSeqArrays[0]?.elementSize ?? 1;
        return [
            `; zp: inc loop index ${zpSeqIndexInc.name} steps Y by one element`,
            ...Array.from({ length: size }, () => "INY"),
        ];
    }
    const seq = zpSeqPtrs.find((candidate) => candidate.incToken === ast);
    if (seq !== undefined && zpSeqCopyOffset !== undefined && !zpSeqRemainder) {
        if (zpSeqCopyOffset < seq.factor - 1) {
            return [`; zp: sequential inc ${seq.name} absorbed into group offset ${zpSeqCopyOffset + 1}`];
        }
        return [
            `; zp: sequential pointer ${seq.name} += ${seq.factor} once per unrolled group`,
            ...zpAdvancePointerAsm(`${seq.address}`, seq.factor),
        ];
    }
    const incToken = zpUnwrapExpr(ast.childs[0]);
    const isSeqIndexInc = zpSeqIndexInc !== undefined
        && incToken.type === "word" && incToken.txt === zpSeqIndexInc.name
        && zpScalarVariable(incToken)?.address === zpSeqIndexInc.address;
    if (!zpIsXIndex(ast.childs[0]) && !isSeqIndexInc) return undefined;
    const groupAdd = zpSeqIndexGroupAdd !== undefined && isSeqIndexInc
        && !zpSeqRemainder && zpSeqCopyOffset !== undefined
        ? zpSeqIndexGroupAdd : undefined;
    const ret: Assembly = zpIsXIndex(ast.childs[0])
        ? zpXCountdown && !zpSeqRemainder
            ? [`; zp: inc loop index ${zpXIndex!.name} absorbed into group countdown`]
            : [`; zp: inc loop index ${zpXIndex!.name} in X`, "INX"]
        : groupAdd !== undefined
            ? zpSeqCopyOffset! < groupAdd.factor - 1
                ? [`; zp: inc loop index ${groupAdd.name} absorbed into group offset ${zpSeqCopyOffset! + 1}`]
                : [
                    `; zp: loop index ${groupAdd.name} += ${groupAdd.factor} once per unrolled group`,
                    "CLC",
                    `LDA ${groupAdd.address}`,
                    `ADC #${groupAdd.factor}`,
                    `STA ${groupAdd.address}`,
                    `BCC zp_inc_done_${zpLabelIndex}`,
                    `INC ${groupAdd.address + 1}`,
                    `zp_inc_done_${zpLabelIndex++}:`,
                ]
            : [
                `; zp: inc loop index ${zpSeqIndexInc!.name} in its slot`,
                `INC ${zpSeqIndexInc!.address}`,
                `BNE zp_inc_done_${zpLabelIndex}`,
                `INC ${zpSeqIndexInc!.address + 1}`,
                `zp_inc_done_${zpLabelIndex++}:`,
            ];
    if (zpSeqCopyOffset !== undefined && isSeqIndexInc) {
        for (const seqArray of zpSeqArrays) {
            if (zpSeqRemainder) {
                ret.push(
                    `; zp: sequential element pointer ${seqArray.name} += ${seqArray.elementSize} per remainder iteration`,
                    ...zpAdvancePointerAsm(seqArray.pointer, seqArray.elementSize),
                );
            } else if (zpSeqCopyOffset === seqArray.factor - 1) {
                const advance = seqArray.factor * seqArray.elementSize;
                ret.push(
                    `; zp: sequential element pointer ${seqArray.name} += ${advance} once per unrolled group`,
                    ...zpAdvancePointerAsm(seqArray.pointer, advance),
                );
            }
        }
    }
    return ret;
}

function compileIfWhileZpRegisterInner(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "if" && ast.type !== "while") return undefined;
    if (ast.childs.length !== 2) return undefined;
    if (ast.childs[0].out !== "bool") return undefined;
    const pure = zpIsPureExpr(ast.childs[0]);
    const needed = pure
        ? zpBoolBranchRegistersNeeded(ast.childs[0])
        : zpExprRegistersNeeded(ast.childs[0]);
    if (needed === undefined || needed > ZP_REGISTER_COUNT) return undefined;
    const id = zpLabelIndex++;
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
                ? `ZPC${zpBaseCacheSlotsUsed}` : undefined;
            zpXIndex = xPlan;
            if (guardSlot !== undefined) zpBaseCacheSlotsUsed++;
            const seqPtrs = zpSeqPtrPlan(ast.childs[1], xPlan.name, xPlan.address,
                unroll.limitToken?.txt, unroll.factor);
            zpSeqPtrs = seqPtrs;
            const seqArrays = zpSeqArrayPlan(ast.childs[1], xPlan.name, xPlan.address,
                unroll.limit, unroll.factor,
                ZP_BASE_CACHE_SLOTS - zpBaseCacheSlotsUsed);
            zpSeqArrays = seqArrays;
            zpSeqIndexInc = { name: xPlan.name, address: xPlan.address };
            const seqSlotsUsed = seqArrays.filter((seq) => !seq.restoreBase).length;
            zpBaseCacheSlotsUsed += seqSlotsUsed;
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
                if (token.type === "inc") return;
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
                && zpBaseCacheSlotsUsed < ZP_BASE_CACHE_SLOTS) {
                countdownSlot = `ZPC${zpBaseCacheSlotsUsed}`;
                zpBaseCacheSlotsUsed++;
                countdownSlotAllocated = true;
            }
            const countdown = indexDead && countdownSlot !== undefined;
            const limitRef = limitAddress !== undefined
                ? `${limitAddress}` : `#${unroll.limit}`;
            const seqEntry = zpSeqEntryAsm(seqArrays, xPlan.name,
                (full) => ["TXA", `BNE ${full}`],
                (seqArray, baseLo, baseHi) => [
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
            zpXCountdown = countdown;
            for (let i = 0; i < unroll.factor; i++) {
                zpSeqCopyOffset = i;
                ret.push(...compile(vocabulary, ast.childs[1], target));
            }
            zpXCountdown = false;
            zpSeqCopyOffset = 0;
            zpSeqRemainder = true;
            const remAsm = compile(vocabulary, ast.childs[1], target);
            zpSeqCopyOffset = undefined;
            zpSeqRemainder = false;
            ret.push(
                ...(countdown ? [
                    "DEX",
                    `BEQ zp_countdown_rem_${id}`,
                    `JMP ${start}`,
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
                    && seq.elementSize === absSize
                    && (seq.staticLength ?? 0) * absSize! <= 256)
                && absMaxLimit >= 1
                && (unroll.limit === undefined || unroll.limit <= absMaxLimit);
            if (absOk) {
                zpSeqCopyOffset = 0;
                const statements = ast.childs[1].childs;
                for (let i = 0; i < statements.length && absOk; i++) {
                    const statement = statements[i];
                    if (statement.type === "inc") continue;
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
                zpSeqCopyOffset = undefined;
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
                zpSeqAbsoluteY = true;
                zpSeqRemainder = false;
                for (let i = 0; i < unroll.factor; i++) {
                    zpSeqCopyOffset = i;
                    absAsm.push(...compile(vocabulary, ast.childs[1], target));
                }
                zpSeqCopyOffset = 0;
                zpSeqRemainder = true;
                const absRemAsm = compile(vocabulary, ast.childs[1], target);
                zpSeqCopyOffset = undefined;
                zpSeqRemainder = false;
                zpSeqAbsoluteY = false;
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
                zpSeqPtrs = [];
                zpSeqArrays = [];
                zpSeqIndexInc = undefined;
                zpBaseCacheSlotsUsed -= seqSlotsUsed;
                if (countdownSlotAllocated) zpBaseCacheSlotsUsed--;
                if (guardSlot !== undefined) zpBaseCacheSlotsUsed--;
                zpXIndex = undefined;
                return absAsm;
            }
            zpSeqPtrs = [];
            zpSeqArrays = [];
            zpSeqIndexInc = undefined;
            zpBaseCacheSlotsUsed -= seqSlotsUsed;
            if (countdownSlotAllocated) zpBaseCacheSlotsUsed--;
            if (guardSlot !== undefined) zpBaseCacheSlotsUsed--;
            zpXIndex = undefined;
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
                && zpBaseCacheSlotsUsed < ZP_BASE_CACHE_SLOTS
                && zpCountedSlotBodyOk(ast.childs[1], unroll.varToken.txt,
                    indexDirect.address, unroll.limitToken.txt, limitDirect.address);
            if (bodyOk) {
                const guardSlot = `ZPC${zpBaseCacheSlotsUsed}`;
                zpBaseCacheSlotsUsed++;
                const seqPtrs = zpSeqPtrPlan(ast.childs[1], unroll.varToken.txt,
                    indexDirect!.address, unroll.limitToken.txt, unroll.factor);
                zpSeqPtrs = seqPtrs;
                const seqArrays = zpSeqArrayPlan(ast.childs[1], unroll.varToken.txt,
                    indexDirect!.address, undefined, unroll.factor,
                    ZP_BASE_CACHE_SLOTS - zpBaseCacheSlotsUsed);
                zpSeqArrays = seqArrays;
                zpSeqIndexInc = { name: unroll.varToken.txt, address: indexDirect!.address };
                if (seqArrays.length > 0 && zpSeqIndexDead(ast.childs[1], seqArrays,
                    unroll.varToken.txt, indexDirect!.address)) {
                    zpSeqIndexGroupAdd = {
                        name: unroll.varToken.txt,
                        address: indexDirect!.address, factor: unroll.factor,
                    };
                }
                const seqSlotsUsed = seqArrays.filter((seq) => !seq.restoreBase).length;
                zpBaseCacheSlotsUsed += seqSlotsUsed;
                const seqEntry = zpSeqEntryAsm(seqArrays, unroll.varToken.txt,
                    (full) => [
                        `LDA ${indexDirect!.address}`,
                        `ORA ${indexDirect!.address + 1}`,
                        `BNE ${full}`,
                    ],
                    (seqArray, baseLo, baseHi) => [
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
                    zpSeqPtrs = [];
                    zpSeqArrays = [];
                    zpSeqIndexInc = undefined;
                    zpSeqIndexGroupAdd = undefined;
                    zpBaseCacheSlotsUsed -= seqSlotsUsed;
                    zpBaseCacheSlotsUsed--;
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
                    zpSeqCopyOffset = i;
                    ret.push(...compile(vocabulary, ast.childs[1], target));
                }
                zpSeqCopyOffset = 0;
                zpSeqRemainder = true;
                const remAsm = compile(vocabulary, ast.childs[1], target);
                zpSeqCopyOffset = undefined;
                zpSeqRemainder = false;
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
                zpSeqPtrs = [];
                zpSeqArrays = [];
                zpSeqIndexInc = undefined;
                zpSeqIndexGroupAdd = undefined;
                zpBaseCacheSlotsUsed -= seqSlotsUsed;
                zpBaseCacheSlotsUsed--;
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
                ZP_BASE_CACHE_SLOTS - zpBaseCacheSlotsUsed);
            if (seqArrays.length > 0) {
                zpSeqPtrs = seqPtrs;
                zpSeqArrays = seqArrays;
                zpSeqIndexInc = {
                    name: unroll.varToken.txt, address: seqIndexDirect.address,
                };
                if (zpSeqIndexDead(ast.childs[1], seqArrays,
                    unroll.varToken.txt, seqIndexDirect.address)) {
                    zpSeqIndexGroupAdd = {
                        name: unroll.varToken.txt,
                        address: seqIndexDirect.address, factor: unroll.factor,
                    };
                }
                const seqSlotsUsed = seqArrays
                    .filter((seq) => !seq.restoreBase).length;
                zpBaseCacheSlotsUsed += seqSlotsUsed;
                const seqEntry = zpSeqEntryAsm(seqArrays, unroll.varToken.txt,
                    (full) => [
                        `LDA ${seqIndexDirect.address}`,
                        `ORA ${seqIndexDirect.address + 1}`,
                        `BNE ${full}`,
                    ],
                    (seqArray, baseLo, baseHi) => [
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
                    zpSeqPtrs = [];
                    zpSeqArrays = [];
                    zpSeqIndexInc = undefined;
                    zpSeqIndexGroupAdd = undefined;
                    zpBaseCacheSlotsUsed -= seqSlotsUsed;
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
                    zpSeqCopyOffset = i;
                    seqRet.push(...compile(vocabulary, ast.childs[1], target));
                }
                zpSeqCopyOffset = 0;
                zpSeqRemainder = true;
                const seqRemAsm = compile(vocabulary, ast.childs[1], target);
                zpSeqCopyOffset = undefined;
                zpSeqRemainder = false;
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
                zpSeqPtrs = [];
                zpSeqArrays = [];
                zpSeqIndexInc = undefined;
                zpSeqIndexGroupAdd = undefined;
                zpBaseCacheSlotsUsed -= seqSlotsUsed;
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
            ret.push(...compile(vocabulary, ast.childs[1], target));
        }
        ret.push(
            `JMP ${start}`,
            `${end}:`,
            `${remStart}:`,
            ...compileZpBoolBranch(condition, remBody, `zp_end_rem_${id}`),
            `${remBody}:`,
            ...compile(vocabulary, ast.childs[1], target),
            `JMP ${remStart}`,
            `zp_end_rem_${id}:`,
        );
        return ret;
        }
    }
    const ret: Assembly = [
        `; zp-registers: ${ast.txt} condition in registers, no 16-bit stack`,
    ];
    if (ast.type === "while") ret.push(`${start}:`);
    ret.push(...compileZpBoolBranch(condition, body, end));
    ret.push(
        `${body}:`,
        ...compile(vocabulary, ast.childs[1], target),
    );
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
function compileIfWhileZpRegister(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    if (ast.type !== "while" || ast.childs.length !== 2) {
        return compileIfWhileZpRegisterInner(vocabulary, ast, target);
    }
    const body = ast.childs[1];
    const plan = zpLoopBaseCachePlan(body);
    const derivedPlan = zpLoopDerivedPlan(body);
    const pageSlots = [...plan.values()].filter((entry) => entry.page).length;
    const baseFits = plan.size > 0
        && zpBaseCacheSlotsUsed + plan.size <= ZP_BASE_CACHE_SLOTS;
    // Page slots (base+256 for number arrays) are taken only
    // when they all fit; without one the access copies the
    // cached base to TOS and advances the page there.
    const pagesFit = baseFits
        && zpBaseCacheSlotsUsed + plan.size + pageSlots <= ZP_BASE_CACHE_SLOTS;
    if (!baseFits && derivedPlan.candidates.length === 0) {
        return compileIfWhileZpRegisterInner(vocabulary, ast, target);
    }
    const hoist: Assembly = [];
    const restore: Assembly = [];
    const saved = new Map<number, string | undefined>();
    const savedPage = new Map<number, string | undefined>();
    let slotsUsed = 0;
    if (baseFits) {
        let slot = zpBaseCacheSlotsUsed;
        for (const [address, entry] of plan) {
            const pointer = `ZPC${slot++}`;
            saved.set(address, zpBaseCache.get(address));
            zpBaseCache.set(address, pointer);
            hoist.push(
                `; zp LICM: ${entry.name} base from slot ${address} into ${pointer}, hoisted out of the loop`,
                `LDA ${address}`,
                `STA ${pointer}`,
                `LDA ${address + 1}`,
                `STA ${pointer}+1`,
            );
            if (entry.page && pagesFit) {
                const pagePointer = `ZPC${slot++}`;
                savedPage.set(address, zpBaseCachePage.get(address));
                zpBaseCachePage.set(address, pagePointer);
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
        slotsUsed += plan.size + (pagesFit ? pageSlots : 0);
    }
    const savedDerived = new Map<string, string | undefined>();
    const addedFused: Token[] = [];
    const reusedArrays = new Set<number>();
    for (const candidate of derivedPlan.candidates) {
        if (zpDerivedCache.has(candidate.key)) {
            // Hoisted by an enclosing loop; fusion was registered
            // there. Nothing to allocate here.
            continue;
        }
        const cachedBase = zpBaseCache.get(candidate.arrayAddress);
        let pointer: string | undefined;
        let reuse = false;
        if (cachedBase !== undefined
            && !derivedPlan.plainArrayUses.has(candidate.arrayAddress)
            && !reusedArrays.has(candidate.arrayAddress)
            && !zpDerivedReusedArrays.has(candidate.arrayAddress)) {
            pointer = cachedBase;
            reuse = true;
        } else if (zpBaseCacheSlotsUsed + slotsUsed < ZP_BASE_CACHE_SLOTS) {
            pointer = `ZPC${zpBaseCacheSlotsUsed + slotsUsed}`;
            slotsUsed++;
        }
        if (pointer === undefined) continue;
        if (reuse) reusedArrays.add(candidate.arrayAddress);
        savedDerived.set(candidate.key, zpDerivedCache.get(candidate.key));
        zpDerivedCache.set(candidate.key, pointer);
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
            if (!zpFusedAssignments.has(assignment)) {
                zpFusedAssignments.add(assignment);
                addedFused.push(assignment);
            }
        }
    }
    for (const address of reusedArrays) zpDerivedReusedArrays.add(address);
    zpBaseCacheSlotsUsed += slotsUsed;
    const ret = compileIfWhileZpRegisterInner(vocabulary, ast, target);
    zpBaseCacheSlotsUsed -= slotsUsed;
    for (const address of reusedArrays) zpDerivedReusedArrays.delete(address);
    for (const [address, previous] of saved) {
        if (previous === undefined) zpBaseCache.delete(address);
        else zpBaseCache.set(address, previous);
    }
    for (const [address, previous] of savedPage) {
        if (previous === undefined) zpBaseCachePage.delete(address);
        else zpBaseCachePage.set(address, previous);
    }
    for (const [key, previous] of savedDerived) {
        if (previous === undefined) zpDerivedCache.delete(key);
        else zpDerivedCache.set(key, previous);
    }
    for (const assignment of addedFused) zpFusedAssignments.delete(assignment);
    if (ret === undefined) return undefined;
    return [...hoist, ...ret, ...restore];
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
// into the shared body, result on the stack as before.
function compileRefBlockZpRegister(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    const inst = vocabulary[ast.type];
    const finalExpr = zpRegisterResultBodies.get(ast);
    const voidBody = zpRegisterVoidBodies.has(ast);
    let ret: Assembly = [];
    if (inst.generatePreludeAsm) {
        ret.push("; Prelude for:");
        ret = ret.concat(inst.generatePreludeAsm(ast, target));
    }
    let entryEmitted = false;
    const emitEntry = () => {
        if (entryEmitted || finalExpr !== undefined || voidBody) return;
        entryEmitted = true;
        ret.push(
            "; zp: entry with parameter slots already written",
            `ZPCALL_${ast.functionIndex}:`,
        );
    };
    for (let i = 0; i < ast.childs.length; i++) {
        if (!isParameter(ast.childs[i])) emitEntry();
        let generateAssemblyChild = true;
        if (inst.generateChildPreludeAsm) {
            const childPrelude = inst.generateChildPreludeAsm(ast, i, target);
            if (childPrelude !== undefined) {
                ret = ret.concat(childPrelude);
            } else {
                ret = ret.concat([`; no child generation for '${ast.txt}'`]);
                generateAssemblyChild = false;
            }
        }
        if (generateAssemblyChild) ret = ret.concat(compile(vocabulary, ast.childs[i], target));
        if (inst.generateChildEpilogueAsm) {
            const childEpilogue = inst.generateChildEpilogueAsm(ast, i, target);
            labelNumbering(childEpilogue);
            ret = ret.concat(childEpilogue);
        }
    }
    emitEntry();
    ret = ret.concat(inst.generateAsm(ast, target));
    labelNumbering(ret);
    if (finalExpr !== undefined || voidBody) {
        // Duplicated zp body, placed after the classic RTS and
        // before the AFTER_<n> definition-point code, so neither
        // entry falls through into it.
        const zpBody: Assembly = [
            voidBody
                ? "; zp: entry with parameter slots already written, void result"
                : "; zp: entry with parameter slots already written, result in R0",
            `ZPCALL_${ast.functionIndex}:`,
        ];
        for (const child of ast.childs) {
            if (isParameter(child) || child === finalExpr) continue;
            zpBody.push(...compile(vocabulary, child, target));
        }
        if (voidBody) {
            zpBody.push("RTS");
        } else if (zpIsPairType(finalExpr!.out)) {
            zpBody.push(
                "; zp: final pair expression into R0/R1, address then length",
                ...compilePairExprToZpRegisters(finalExpr!, 0),
                "RTS",
            );
        } else if (zpIsStructType(finalExpr!.out)) {
            zpBody.push(
                "; zp: final struct expression into R0",
                ...compileStructExprToZpRegister(finalExpr!, 0),
                "RTS",
            );
        } else {
            zpBody.push(
                "; zp: final expression into R0",
                ...compileExprToZpRegister(finalExpr!, 0),
                "RTS",
            );
        }
        labelNumbering(zpBody);
        const afterIndex = ret.indexOf(`AFTER_${ast.functionIndex}:`);
        if (afterIndex === -1) {
            ret = ret.concat(zpBody);
        } else {
            ret.splice(afterIndex, 0, ...zpBody);
        }
    }
    return ret;
}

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
// fixed-address slots, not in R0-R7/TOS/Y, which body statements
// and calls clobber. The element copy goes through TOS as the
// indirect pointer, reloaded from the cursor slot every
// iteration, so correctness never depends on the cursor winning
// a zero-page hot-pool slot. Nothing is pushed on the data stack
// across the body, so return inside the body needs no cleanup.
let foreachLabelIndex = 0;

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
type ZpForeachDualPlan = {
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

function zpForeachDualPlan(ast: Token, knownLength: number | undefined):
    ZpForeachDualPlan | undefined {
    const info = ast.foreachInfo!;
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    if (info.indexName === undefined) return undefined;
    const indexDef = foreachBinderDef(ast, info.indexName);
    if (indexDef === undefined) return undefined;
    const valueDef = foreachBinderDef(ast, info.valueName);
    const elementSize = foreachElementSize(ast, info);
    if (zpBaseCacheSlotsUsed + 2 > ZP_BASE_CACHE_SLOTS) return undefined;
    // Inside a page/absolute,Y counted body Y holds the loop
    // offset; the dual skeletons clobber it. (The counted
    // body plans admit no foreach statement, so this is a
    // belt-and-braces guard.)
    if (zpSeqPageY || zpSeqAbsoluteY) return undefined;
    const iterableDef = zpValueDef(iterable);
    const sourceStatic = iterableDef !== undefined
        ? zpStaticByDef.get(iterableDef.token) : undefined;
    if ((knownLength !== undefined && knownLength < 4)
        || (sourceStatic !== undefined && sourceStatic.length < 4)) {
        return undefined;
    }
    const defTokenOf = (token: Token) =>
        getWordDefinition(token.context, token.txt)?.token;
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
            || token.type === "print" || token.type === "prin") forbidden = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && !def.isMacro) forbidden = true;
            if (isBinder(token, valueDef)) valueUsed = true;
        }
        if ((token.type === "set_word" || token.type === "lit_word")) {
            if (defTokenOf(token) === indexDef.token) forbidden = true;
            if (valueDef !== undefined && defTokenOf(token) === valueDef.token) {
                valueAssigned = true;
            }
        }
        if (token.type === "inc" && token.childs.length === 1
            && isBinder(zpUnwrapExpr(token.childs[0]), indexDef)) {
            forbidden = true;
        }
        if (token.type === "inc" && token.childs.length === 1
            && isBinder(zpUnwrapExpr(token.childs[0]), valueDef)) {
            valueAssigned = true;
        }
        if ((token.type === "word" || token.type === "set_word"
            || token.type === "lit_word") && !isBinder(token, indexDef)
            && defTokenOf(token) !== indexDef.token) {
            const scalar = zpScalarVariable(token);
            const pair = zpPairVariable(token);
            const array = zpArrayVariable(token);
            if (scalar?.address === indexDef.address
                || pair?.address === indexDef.address
                || array?.address === indexDef.address) indexShared = true;
        }
        if (valueDef !== undefined
            && (token.type === "word" || token.type === "set_word"
                || token.type === "lit_word") && !isBinder(token, valueDef)
            && defTokenOf(token) !== valueDef.token) {
            const scalar = zpScalarVariable(token);
            const pair = zpPairVariable(token);
            const array = zpArrayVariable(token);
            if (scalar?.address === valueDef.address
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
    zpBaseCacheSlotsUsed++;
    const seqArrays = zpSeqArrayPlan(body, info.indexName, indexDef.address,
        undefined, 8, ZP_BASE_CACHE_SLOTS - zpBaseCacheSlotsUsed);
    zpBaseCacheSlotsUsed--;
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
        const savedArrays = zpSeqArrays;
        const savedOffset = zpSeqCopyOffset;
        zpSeqArrays = seqArrays;
        zpSeqCopyOffset = 0;
        const access = zpSeqArrayAccess(token);
        zpSeqArrays = savedArrays;
        zpSeqCopyOffset = savedOffset;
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
        && zpXIndex === undefined;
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

function compileForeachDualZp(vocabulary: Vocabulary, ast: Token,
    target: Target, slot: number, plan: ZpForeachDualPlan): Assembly {
    const info = ast.foreachInfo!;
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    const pointer = `ZPC${zpBaseCacheSlotsUsed}`;
    const id = foreachLabelIndex++;
    const saved = {
        seqArrays: zpSeqArrays, seqPtrs: zpSeqPtrs,
        copyOffset: zpSeqCopyOffset, remainder: zpSeqRemainder,
        pageY: zpSeqPageY, absoluteY: zpSeqAbsoluteY,
        indexInc: zpSeqIndexInc, groupAdd: zpSeqIndexGroupAdd,
        foreachValue: zpForeachValue,
    };
    zpSeqArrays = plan.seqArrays;
    zpSeqPtrs = [];
    zpSeqRemainder = false;
    zpSeqPageY = plan.pageOk && !plan.countedOk;
    zpSeqAbsoluteY = plan.absoluteOk;
    zpSeqIndexInc = undefined;
    zpSeqIndexGroupAdd = undefined;
    zpForeachValue = plan.fuseValue && plan.valueDef !== undefined ? {
        name: info.valueName, address: plan.valueDef.address,
        pointer, staticLabel: plan.sourceStaticLabel,
        elementSize: plan.elementSize,
    } : undefined;
    zpBaseCacheSlotsUsed += 1 + plan.seqArrays.length;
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
        zpSeqCopyOffset = copy;
        return [...materialiseCopy(copy), ...compile(vocabulary, body, target)];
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
        zpSeqCopyOffset = 0;
        bodyAsm = compile(vocabulary, body, target);
    }
    zpBaseCacheSlotsUsed -= 1 + plan.seqArrays.length;
    zpSeqArrays = saved.seqArrays;
    zpSeqPtrs = saved.seqPtrs;
    zpSeqCopyOffset = saved.copyOffset;
    zpSeqRemainder = saved.remainder;
    zpSeqPageY = saved.pageY;
    zpSeqAbsoluteY = saved.absoluteY;
    zpSeqIndexInc = saved.indexInc;
    zpSeqIndexGroupAdd = saved.groupAdd;
    zpForeachValue = saved.foreachValue;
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
        const done = `foreach_advance_${foreachLabelIndex++}`;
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
        return [
            `; foreach ${iterable.sourceTxt} ${info.indexName} ${info.valueName}: dual-cursor counted form, known length ${plan.countedLength}, unrolled by ${factor}${plan.absoluteOk ? ", static absolute,Y with byte offset in Y" : `, source in ${pointer}, destination${plan.seqArrays.length > 1 ? "s" : ""} ${plan.seqArrays.map((seq) => seq.pointer).join(", ")}`}, index binder eliminated`,
            ...(plan.absoluteOk ? ["LDY #0"] : entry),
            `LDX #${groups}`,
            `BNE ${group}`,
            `JMP ${rem}`,
            `${group}:`,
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
            "DEX",
            `BEQ ${rem}`,
            `JMP ${group}`,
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
    );
    if (!plan.indexDead) {
        ret.push(
            `LDA ${hiddenIndex}`,
            `STA ${plan.indexDef.address}`,
            `LDA ${hiddenIndex + 1}`,
            `STA ${plan.indexDef.address + 1}`,
        );
    }
    if (plan.valueDef !== undefined) {
        for (let offset = 0; offset < plan.elementSize; offset++) {
            ret.push(
                `LDY #${offset}`,
                `LDA (${pointer}),Y`,
                `STA ${plan.valueDef.address + offset}`,
            );
        }
    }
    ret.push(...bodyAsm);
    ret.push(...advance(pointer, plan.elementSize));
    for (const seq of plan.seqArrays) {
        ret.push(...advance(seq.pointer, seq.elementSize));
    }
    if (!plan.indexDead) {
        const indexDone = `foreach_index_${id}`;
        ret.push(
            `INC ${hiddenIndex}`,
            `BNE ${indexDone}`,
            `INC ${hiddenIndex + 1}`,
            `${indexDone}:`,
        );
    }
    ret.push(`JMP ${start}`, `${endLabel}:`);
    return ret;
}

function compileForeachZpFast(vocabulary: Vocabulary, ast: Token, target: Target): Assembly | undefined {
    const info = ast.foreachInfo!;
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    if (iterable.type !== "word" || info.iterableType === "string") return undefined;
    if (info.elementType !== "byte" && info.elementType !== "number") return undefined;
    if (zpBaseCacheSlotsUsed >= ZP_BASE_CACHE_SLOTS) return undefined;
    let forbidden = false;
    const scan = (token: Token) => {
        if (token.type === "asm" || token.type === "ref_block"
            || token.type === "print" || token.type === "prin") forbidden = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && !def.isMacro) forbidden = true;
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
    const knownLength = iterableDef !== undefined && !zpUnknownLengths.has(iterableDef.token)
        ? zpKnownLengths.get(iterableDef.token) : undefined;
    // Dual-cursor form first: a second array accessed at the
    // index binder gets its own cursor (page streaming shape
    // included), which beats both the counted form with an
    // index binder (factor one, address recomputed per
    // element) and the single-cursor scan below.
    const dualPlan = zpForeachDualPlan(ast, knownLength);
    if (dualPlan !== undefined) {
        return compileForeachDualZp(vocabulary, ast, target, slot, dualPlan);
    }
    if (knownLength !== undefined && knownLength <= 255 && zpXIndex === undefined) {
        const indexDef0 = foreachBinderDef(ast, info.indexName);
        const valueDef0 = foreachBinderDef(ast, info.valueName);
        const elementSize0 = foreachElementSize(ast, info);
        let countedOk = true;
        for (const statement of body.childs) {
            if (statement.type === "inc") {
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
                    const scalar = zpScalarVariable(token);
                    if (scalar !== undefined && scalar.address === indexDef0.address) countedOk = false;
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
            const pointer0 = `ZPC${zpBaseCacheSlotsUsed}`;
            const id0 = foreachLabelIndex++;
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
                zpBaseCacheSlotsUsed++;
                for (let copy = 0; copy < factor0; copy++) {
                    retU.push(...valueCopy(copy));
                    retU.push(...compile(vocabulary, body, target));
                }
                retU.push(
                    ...zpAdvancePointerAsm(pointer0, factor0 * elementSize0),
                    "DEX",
                    `BEQ foreach_rem_${id0}`,
                    `JMP ${start0}`,
                    `foreach_rem_${id0}:`,
                );
                for (let copy = 0; copy < remainder0; copy++) {
                    retU.push(...valueCopy(copy));
                    retU.push(...compile(vocabulary, body, target));
                }
                retU.push(`${end0}:`);
                zpBaseCacheSlotsUsed--;
                return retU;
            }
            const ret0: Assembly = [
                `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: counted in X, known length ${knownLength}, cursor in ${pointer0}`,
                `LDA ${slot}`,
                `STA ${pointer0}`,
                `LDA ${slot + 1}`,
                `STA ${pointer0}+1`,
            ];
            // Trampolined entry/exit: the body can exceed the
            // 6502 branch range, so no conditional branch here
            // may span it. The branch only skips a JMP.
            const body0 = `foreach_body_${id0}`;
            if (indexDef0 !== undefined) {
                ret0.push("LDX #0", `${start0}:`, `CPX #${knownLength}`, `BCC ${body0}`,
                    `JMP ${end0}`, `${body0}:`,
                    "TXA", `STA ${indexDef0.address}`, "LDA #0", `STA ${indexDef0.address + 1}`);
            } else {
                ret0.push(`LDX #${knownLength}`, `BNE ${body0}`, `JMP ${end0}`,
                    `${body0}:`, `${start0}:`);
            }
            if (valueDef0 !== undefined) {
                for (let offset = 0; offset < elementSize0; offset++) {
                    ret0.push(`LDY #${offset}`, `LDA (${pointer0}),Y`,
                        `STA ${valueDef0.address + offset}`);
                }
            }
            zpBaseCacheSlotsUsed++;
            if (indexDef0 !== undefined) {
                zpXIndex = { address: indexDef0.address, name: info.indexName! };
            }
            ret0.push(...compile(vocabulary, body, target));
            zpXIndex = undefined;
            zpBaseCacheSlotsUsed--;
            const advanceDone0 = `foreach_advance_${id0}`;
            if (elementSize0 === 1) {
                ret0.push(`INC ${pointer0}`, `BNE ${advanceDone0}`,
                    `INC ${pointer0}+1`, `${advanceDone0}:`);
            } else {
                ret0.push("CLC", `LDA ${pointer0}`, `ADC #${elementSize0}`,
                    `STA ${pointer0}`, `BCC ${advanceDone0}`,
                    `INC ${pointer0}+1`, `${advanceDone0}:`);
            }
            if (indexDef0 !== undefined) ret0.push("INX", `JMP ${start0}`);
            else ret0.push("DEX", `BEQ ${end0}`, `JMP ${start0}`);
            ret0.push(`${end0}:`);
            return ret0;
        }
    }
    const end = foreachHiddenDef(ast, info.endName).address;
    const hiddenIndex = foreachHiddenDef(ast, info.hiddenIndexName).address;
    const indexDef = foreachBinderDef(ast, info.indexName);
    const valueDef = foreachBinderDef(ast, info.valueName);
    const elementSize = foreachElementSize(ast, info);
    const pointer = `ZPC${zpBaseCacheSlotsUsed}`;
    const id = foreachLabelIndex++;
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
        for (let offset = 0; offset < elementSize; offset++) {
            ret.push(
                `LDY #${offset}`,
                `LDA (${pointer}),Y`,
                `STA ${valueDef.address + offset}`,
            );
        }
    }
    zpBaseCacheSlotsUsed++;
    ret.push(...compile(vocabulary, body, target));
    zpBaseCacheSlotsUsed--;
    if (elementSize === 1) {
        const advanceDone = `foreach_advance_${id}`;
        ret.push(
            `INC ${pointer}`,
            `BNE ${advanceDone}`,
            `INC ${pointer}+1`,
            `${advanceDone}:`,
        );
    } else {
        const advanceDone = `foreach_advance_${id}`;
        ret.push(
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
        ret.push(
            `INC ${hiddenIndex}`,
            `BNE ${indexDone}`,
            `INC ${hiddenIndex + 1}`,
            `${indexDone}:`,
        );
    }
    ret.push(`JMP ${start}`, `${endLabel}:`);
    return ret;
}

function compileForeach(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    if (target !== "c64") {
        logError(ast.loc, `foreach is not implemented for target '${target}' yet`);
        exit();
    }
    const info = ast.foreachInfo;
    if (info === undefined) {
        logError(ast.loc, `foreach was not preprocessed, compiler error`);
        exit();
    }
    if (zpRegistersEnabled) {
        const fast = compileForeachZpFast(vocabulary, ast, target);
        if (fast !== undefined) return fast;
    }
    const iterable = ast.childs[0];
    const body = ast.childs[3];
    const cursor = foreachHiddenDef(ast, info.cursorName).address;
    const end = foreachHiddenDef(ast, info.endName).address;
    const hiddenIndex = foreachHiddenDef(ast, info.hiddenIndexName).address;
    const indexDef = foreachBinderDef(ast, info.indexName);
    const valueDef = foreachBinderDef(ast, info.valueName);
    const elementSize = foreachElementSize(ast, info);
    const id = foreachLabelIndex++;
    const start = `foreach_start_${id}`;
    const bodyLabel = `foreach_body_${id}`;
    const trampoline = `foreach_done_${id}`;
    const endLabel = `foreach_end_${id}`;

    const ret: Assembly = [
        `; foreach ${iterable.sourceTxt} ${info.indexName ?? "_"} ${info.valueName}: sequential cursor scan`,
    ];

    // Snapshot the iterable pair into cursor/end.
    if (iterable.type === "word") {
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
    } else {
        // String literal: cursor at the string table entry, end
        // one past the last character.
        const labelIndex = stringTable.length;
        stringTable.push(iterable.txt);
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

    ret.push(...compile(vocabulary, body, target));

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

function compile(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    if (hostOnProgress) {
        progressNodesCompiled++;
        if (progressNodesCompiled % 128 === 0 || progressNodesCompiled === progressNodesTotal) {
            reportProgress({
                phase: "generating",
                nodesCompiled: progressNodesCompiled,
                nodesTotal: progressNodesTotal,
            });
        }
    }

    if (ast.type === "foreach") return compileForeach(vocabulary, ast, target);

    if (zpRegistersEnabled && target === "c64") {
        if (ast.type === "ref_block") return compileRefBlockZpRegister(vocabulary, ast, target);
        const cmpSwapAsm = compileBlockZpCmpSwap(vocabulary, ast, target);
        if (cmpSwapAsm !== undefined) return cmpSwapAsm;
        const zpAsm = compilePrintZpRegister(ast) ?? compileSetWordZpRegister(ast) ?? compileChangeZpRegister(ast) ?? compilePokeZpRegister(ast) ?? compileIncZpRegister(ast) ?? compileCallStatementZpRegister(ast) ?? compileSetArrowZpRegister(ast) ?? compileIfWhileZpRegister(vocabulary, ast, target);
        if (zpAsm !== undefined) return zpAsm;
    }

    let ret: Assembly = [];
    const inst = vocabulary[ast.type];

    const loc = `${ast.loc.row}: ${ast.loc.col}`;
    const wordtype = prettyPrintFunctionSignature(ast);
    const tokenType = humanReadableToken(ast.type);
    const instructionLabel = `; ${loc} ${tokenType} ${ast.sourceTxt.substring(0, 20) + (ast.sourceTxt.length > 20 ? "..." : "")} type: ${wordtype}`;

    // PRELUDE
    if (ast.type !== "literal") {
        if (inst.generatePreludeAsm) {
            ret.push("; Prelude for:");
            ret.push(instructionLabel);
            ret = ret.concat(inst.generatePreludeAsm(ast, target));
        }
    }

    for (let i = 0; i < ast.childs.length; i++) {
        let generateAssemblyChild: boolean = true;
        if (inst.generateChildPreludeAsm) {
            const retAsseblyChild = inst.generateChildPreludeAsm(ast, i, target);
            if (retAsseblyChild !== undefined) {
                ret = ret.concat(retAsseblyChild);
            } else {
                ret = ret.concat([
                    `; no child generation for '${ast.txt}'`
                ]);
                generateAssemblyChild = false;
            }
        }
        if (generateAssemblyChild) ret = ret.concat(compile(vocabulary, ast.childs[i], target));
        if (inst.generateChildEpilogueAsm) {
            const retAsseblyChildEpilogue = inst.generateChildEpilogueAsm(ast, i, target);
            labelNumbering(retAsseblyChildEpilogue);
            ret = ret.concat(retAsseblyChildEpilogue);
        }
    }

    // lets' compile for real
    if (ast.type === "literal") {
        ret = ret.concat(compileLiteral(ast, target));
    } else {
        ret.push(instructionLabel);
        const inst = vocabulary[ast.type];
        ret = ret.concat(inst.generateAsm(ast, target));
    }

    labelNumbering(ret);

    return ret;
}

function optimizeAsm(asm: Assembly, target: Target) {
    // simple peephole optimization
    let lastInstruction = "";
    let lastInstructionIndex = -1;
    // Registers provably holding zero on the fall-through path,
    // for removing redundant LD? #0. Reset at labels and calls;
    // removal also requires the next instruction not to consume
    // the flags the load would set.
    const knownZero = { A: false, X: false, Y: false };
    for (let i = 0; i < asm.length; i++) {
        const instruction = asm[i];
        if (instruction === NO_PEEPHOLE_OPT_DIRECTIVE) lastInstruction = "";
        switch (target) {
            case "c64": {
                if (instruction[0] === ";") continue;
                if (instruction === "JSR POP16" && lastInstruction === "JSR PUSH16") {
                    asm[lastInstructionIndex] = "; " + asm[lastInstructionIndex];
                    asm[i] = "; " + asm[i];
                }
                // Store forwarding on zero-page RAM operands:
                // STA addr / LDY addr is TAY (A still holds the
                // stored value, flags identical), STA addr /
                // LDX addr is TAX, and STA addr / LDA addr is a
                // redundant reload, removed unless the next
                // instruction reads the flags LDA would set
                // (conditional branch, PHP) or is a label, where
                // another path could arrive. A label between the
                // pair already breaks it: lastInstruction is the
                // label, not the STA.
                const zpOperand = "(?:R\\d+(?:\\+1)?|TOS(?:\\+1)?|NOS(?:\\+1)?|ZPC\\d(?:\\+1)?|\\d{1,3})";
                const store = lastInstruction.match(new RegExp(`^STA (${zpOperand})$`));
                const load = instruction.match(new RegExp(`^(LDA|LDX|LDY) (${zpOperand})$`));
                const sameZpOperand = store !== null && load !== null && store[1] === load[2]
                    && (!/^\d+$/.test(store[1]) || parseInt(store[1]) < 256);
                const zeroLoad = instruction.match(/^LD([AXY]) #0(\s*;.*)?$/);
                if (zeroLoad !== null && knownZero[zeroLoad[1] as "A" | "X" | "Y"]) {
                    let next = "";
                    for (let j = i + 1; j < asm.length; j++) {
                        if (asm[j][0] !== ";") { next = asm[j]; break; }
                    }
                    if (!/^(BCC|BCS|BEQ|BNE|BMI|BPL|BVC|BVS|PHP)\b/.test(next)
                        && !/^\S+:$/.test(next)) {
                        asm[i] = "; " + asm[i] + " ; peephole: register already zero";
                    }
                }
                if (sameZpOperand) {
                    if (load[1] === "LDY") asm[i] = "TAY";
                    else if (load[1] === "LDX") asm[i] = "TAX";
                    else {
                        let next = "";
                        for (let j = i + 1; j < asm.length; j++) {
                            if (asm[j][0] !== ";") { next = asm[j]; break; }
                        }
                        if (!/^(BCC|BCS|BEQ|BNE|BMI|BPL|BVC|BVS|PHP)\b/.test(next)
                            && !/^\S+:$/.test(next)) {
                            asm[i] = "; " + asm[i] + " ; peephole: redundant reload";
                        }
                    }
                }
                break;
            }
            case "freebsd": {
                if (instruction[0] === ";") continue;
                if (instruction === "pop rax" && lastInstruction === "push rax") {
                    asm[lastInstructionIndex] = "; " + asm[lastInstructionIndex];
                    asm[i] = "; " + asm[i];
                }
                break;
            }
        }
        if (target === "c64" && asm[i][0] !== ";") {
            const line = asm[i];
            const mnemonic = (line.match(/^([A-Z]{3})\b/) ?? [])[1] ?? "";
            if (/^\S+:$/.test(line) || mnemonic === "JSR" || mnemonic === "RTS"
                || mnemonic === "RTI" || mnemonic === "JMP"
                || instruction === NO_PEEPHOLE_OPT_DIRECTIVE) {
                knownZero.A = knownZero.X = knownZero.Y = false;
            } else if (mnemonic === "TAX") knownZero.X = knownZero.A;
            else if (mnemonic === "TXA") knownZero.A = knownZero.X;
            else if (mnemonic === "TAY") knownZero.Y = knownZero.A;
            else if (mnemonic === "TYA") knownZero.A = knownZero.Y;
            else if (mnemonic === "TSX") knownZero.X = false;
            else if (/^LD[AXY]$/.test(mnemonic)) {
                knownZero[mnemonic[2] as "A" | "X" | "Y"] = /^LD[AXY] #0(\s*;.*)?$/.test(line);
            } else if (mnemonic === "INX" || mnemonic === "DEX") knownZero.X = false;
            else if (mnemonic === "INY" || mnemonic === "DEY") knownZero.Y = false;
            else if (["ADC", "SBC", "AND", "ORA", "EOR", "PLA"].includes(mnemonic)
                || /^(ASL|LSR|ROL|ROR) A\b/.test(line)) knownZero.A = false;
        }
        lastInstruction = instruction;
        lastInstructionIndex = i;
    }
}

function addIndent(code: Assembly) {
    for (let i = 0; i < code.length; i++) {
        const isAssignment = code[i].includes(" = ");
        if (isAssignment) continue;
        const isDeclareSpace = code[i].includes(" DS ");
        if (isDeclareSpace) continue;
        const hasLabel = /^\S+\:/.test(code[i]);
        if (hasLabel) continue;

        code[i] = "\t" + code[i];
    }
}

function dumpProgram(program: AST) {
    if (!verboseLogging()) return;
    console.log(`Token listing:`);
    for (let i = 0; i < program.length; i++) {
        const token = program[i];
        //logError(token.loc, `istr: ${token.type}, ${token.txt}`)
        console.log(`${token.loc.row}:${token.loc.col} \t'${token.txt}' \t${humanReadableToken(token.type)}`);
    }
}

function dumpAst(ast: AST | Token, prefix = "") {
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
            defType = varDef?.type === "function" ? (varDef.isMacro ? "macro" : "function") : (varDef?.type === "struct" ? "struct" : "value");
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

function assignAddressToLocalWords(ast: Token, target: Target): void {

    let address = 256 * 2 + 1;
    const traverseContext = (token: Token) => {
        const context = token.context;
        if (context === undefined) {
            logError(token.loc, `'${token.txt}' context is undefined`);
            exit();
        }

        if (token.type === "block"
            || token.type === "ref_block"
            || token.type === "record"
            || token.type === "array_block"
            || token.type === "prog") {

            if (verboseLogging()) console.log("Traversing " + token.sourceTxt);
            const varDefs = context.varsDefinition;
            for (const key of Object.keys(varDefs)) {
                if (isDefinitionAlias(context, key)) continue;
                const varDef = varDefs[key];
                if (verboseLogging()) console.log(`${key}  ${varDef.type}`)
                if (varDef.type === "function") {
                    const size = sizeOfValueType(context, "addr", target, true, 1);
                    for (let i = 0; i < varDef.signatures.length; i++) {
                        if (varDef.signatures[i].address === -1) {
                            varDef.signatures[i].address = address;
                            if (verboseLogging()) console.log(`Computed the address of ${key}, size ${size} address: ${address}`);
                            address += size;
                        }
                    }
                } else if (varDef.type === "value") {
                    if (varDef.address === -1) {
                        varDef.address = address;
                        const size = sizeOfValueType(context, varDef.out, target, true, 1);
                        if (verboseLogging()) console.log(`Computed the address of ${key}, size ${size} address: ${address}`);
                        address += size;
                    }
                }
            }

        }

        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            traverseContext(child);
        }
    };

    traverseContext(ast);

}


// ------------------------------------------------------------------
// Allocation analysis report (--alloc-report)
//
// Read-only whole-program analysis: which variables could share one
// address because their lifetimes never overlap? Local variables
// have fixed, progressively allocated addresses today, and recursion
// is out of scope, so a local's lifetime is the activation of its
// context. Two variables interfere when their contexts can be active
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
//   - unreachable functions and call-graph cycles (recursion) are
//     reported and their variables are not proposed for sharing.
//
// The packing is greedy by decreasing size with byte/number
// alignment. With --zp-registers, allocateHotVariables() below acts
// on this analysis: shared slots containing hot variables first,
// then hot global scalars by score, into the 12-byte R8..R13 pool.
// Expression temporaries are limited to R0..R7 so the pool is never
// clobbered by expression evaluation. A hot variable keeps its
// identity in VarDefinitionValue.address, simply moved into zero
// page before code generation, so every classic template that
// touches it (load, store, inc) addresses the zero-page slot too.
// ------------------------------------------------------------------

type AllocVar = {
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

type AllocSlot = { size: number, vars: AllocVar[] };
type AllocAnalysis = {
    vars: AllocVar[],
    slots: AllocSlot[],
    slotOffsets: number[],
    lines: string[],
};

function analyzeAllocation(ast: Token, target: Target): AllocAnalysis {
    // ---- collect contexts and name them --------------------------
    const contexts: Context[] = [];
    const contextSeen = new Set<Context>();
    const contextLabel = new Map<Context, string>();
    // root: the main context, or the function context whose
    // activation contains this context (nested blocks inherit it).
    const contextRoot = new Map<Context, Context>();
    const functionContexts = new Map<Context, { name: string, def: VarDefinitionFunction }>();
    const macroContexts = new Set<Context>();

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
                    if (def.isMacro) macroContexts.add(body.context);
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

        if (token.type === "word" || token.type === "set_word" || token.type === "inc") {
            const nameToken = token.type === "inc" ? token.childs[0] : token;
            if (nameToken !== undefined) {
                const def = getWordDefinition(nameToken.context, nameToken.txt);
                if (def?.type === "value") {
                    const weight = Math.pow(10, Math.min(depth, 3));
                    hotScore.set(def, (hotScore.get(def) ?? 0) + weight);
                }
                if (token.type === "word" && def?.type === "function" && !def.isMacro) {
                    const caller = enclosingRoot(token);
                    for (const signature of def.signatures) {
                        if (signature.ins.length !== token.childs.length
                            && def.signatures.length > 1) continue;
                        const body = signature.token.childs[0];
                        if (body?.context !== undefined) addEdge(caller, body.context);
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
                functionSlotBytes += sizeOfValueType(context, "addr", target, true, 1)
                    * def.signatures.length;
                continue;
            }
            if (def.type !== "value") continue;
            const size = sizeOfValueType(context, def.out, target, true, 1);
            const root = rootOf(context);
            if (macroContexts.has(root)) {
                macroVarCount++;
                macroVarBytes += size;
                continue;
            }
            const isGlobal = def.global || context.parent === undefined;
            const scalar = def.out === "number" || def.out === "byte" || def.out === "bool";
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
            if (!scalar || size > 2) zpReason = `${humanReadableType(def.out)} slot holds pointer/heap data`;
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
                hotScore: hotScore.get(def) ?? 0,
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
    // Virtual offsets with alignment: a 2-byte slot starts even.
    const slotOffsets: number[] = [];
    let slotBytes = 0;
    for (const slot of slots) {
        if (slot.size === 2 && slotBytes % 2 === 1) slotBytes++;
        slotOffsets.push(slotBytes);
        slotBytes += slot.size;
    }

    const currentVarBytes = vars.reduce((sum, v) => sum + v.size, 0);
    const nonShareableBytes = vars.filter(v => !v.shareable)
        .reduce((sum, v) => sum + v.size, 0);
    const shareableBytes = currentVarBytes - nonShareableBytes;
    const sharedVarBytes = nonShareableBytes + slotBytes;

    // ---- report ---------------------------------------------------
    const lines: string[] = [];
    lines.push("");
    lines.push(zpRegistersEnabled && target === "c64"
        ? "=== allocation report (with actual zero-page hot allocation) ==="
        : "=== allocation report (analysis only, allocation unchanged) ===");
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
    lines.push("-- proposed sharing slots --");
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
    // Zero-page pool estimate: R8-R13 is 12 bytes. Count distinct
    // slots (a shared slot is paid once) plus global hot variables,
    // which cannot share and would need their own zero-page bytes.
    const hotSlotBytes = new Set(hot.filter(v => v.shareable).map(v => v.slot));
    const zpEstimate = [...hotSlotBytes].reduce((sum, i) => sum + slots[i].size, 0)
        + hot.filter(v => v.isGlobal && v.size <= 2).reduce((sum, v) => sum + v.size, 0);
    lines.push(`zero-page pool estimate for hot variables: ${zpEstimate} bytes (R8-R13 pool is 12 bytes)`);

    lines.push("");
    lines.push("-- totals --");
    lines.push(`variables: ${vars.length} (${shareable.length} shareable, ${vars.length - shareable.length} not)`);
    lines.push(`variable bytes today: ${currentVarBytes} (shareable ${shareableBytes}, not shareable ${nonShareableBytes})`);
    lines.push(`variable bytes with sharing: ${sharedVarBytes} (saving ${currentVarBytes - sharedVarBytes})`);
    lines.push(`function signature slots (unchanged): ${functionSlotBytes} bytes`);
    lines.push(`static bytes today: ${currentVarBytes + functionSlotBytes}, with sharing: ${sharedVarBytes + functionSlotBytes}`);
    lines.push("=== end allocation report ===");
    lines.push("");
    return { vars, slots, slotOffsets, lines };
}

function printAllocReport(analysis: AllocAnalysis): void {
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
function allocateHotVariables(analysis: AllocAnalysis): void {
    type Candidate = {
        size: number,
        score: number,
        label: string,
        vars: AllocVar[],
    };
    const slotCandidates: Candidate[] = analysis.slots
        .map((slot, i) => ({
            size: slot.size,
            score: Math.max(...slot.vars.map(v => v.hotScore)),
            label: `shared slot ${i}`,
            vars: slot.vars,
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
        }))
        .sort((a, b) => b.score - a.score || a.size - b.size
            || a.vars[0].address - b.vars[0].address);
    const candidates = [...slotCandidates, ...globalCandidates];

    const free: Array<{ start: number, end: number }> = [
        { start: ZP_HOT_POOL_START, end: ZP_HOT_POOL_START + ZP_HOT_POOL_SIZE },
    ];
    const placed: Array<{ address: number, candidate: Candidate }> = [];
    for (const candidate of candidates) {
        let address = -1;
        for (let i = 0; i < free.length; i++) {
            const interval = free[i];
            const aligned = candidate.size === 2
                ? interval.start + (interval.start % 2)
                : interval.start;
            if (aligned + candidate.size > interval.end) continue;
            address = aligned;
            const rest: Array<{ start: number, end: number }> = [];
            if (aligned > interval.start) rest.push({ start: interval.start, end: aligned });
            if (aligned + candidate.size < interval.end) {
                rest.push({ start: aligned + candidate.size, end: interval.end });
            }
            free.splice(i, 1, ...rest);
            break;
        }
        if (address === -1) continue;
        for (const variable of candidate.vars) {
            variable.zpAddress = address;
            variable.def.address = address;
        }
        placed.push({ address, candidate });
    }
    placed.sort((a, b) => a.address - b.address);

    const hex = (n: number) => "$" + n.toString(16).toUpperCase().padStart(2, "0");
    const describe = (candidate: Candidate) => candidate.vars
        .map(v => `${v.name} (${v.rootLabel}, ${v.typeLabel}, score ${v.hotScore})`)
        .join(", ");
    zpAllocationComments = [
        "; zp hot-variable allocation (R8-R13 pool, $94-$9F;",
        "; expression temporaries limited to R0-R7):",
        ...(placed.length > 0
            ? placed.map(({ address, candidate }) =>
                `;   ${hex(address)} ${candidate.label}: ${describe(candidate)}`)
            : [";   (no hot variable allocated)"]),
    ];

    // Append the actual assignment to the report, before the end
    // marker, so --alloc-report --zp-registers shows what happened
    // rather than only the estimate.
    const section = [
        "",
        "-- zero-page hot allocation (actual, R8-R13 pool) --",
        ...(placed.length > 0
            ? placed.map(({ address, candidate }) =>
                `${hex(address)} size ${candidate.size} ${candidate.label}: ${describe(candidate)}`)
            : ["(no hot variable allocated)"]),
        `pool bytes used: ${placed.reduce((sum, p) => sum + p.candidate.size, 0)} of ${ZP_HOT_POOL_SIZE}`,
    ];
    const endIndex = analysis.lines.indexOf("=== end allocation report ===");
    analysis.lines.splice(endIndex, 0, ...section);
}

// brief help, show switches from command line
function usage() {
    console.log("USAGE:");
    console.log("    deno run --allow-all cazz.ts <target> <filename>");
    console.log("        <target> should be 'c64' or 'freebsd'");
    console.log("        <action> 'run' or 'compile'");
    console.log("        <filename> must have .cazz extension");
    console.log("        [--zp-registers] experimental zero-page register code generation (c64)");
    console.log("        [--alloc-report] print variable sharing analysis (read-only)");
    console.log("        [--quiet] suppress compiler tracing (AST dumps, macro expansion, simulator steps)");
    console.log("        [--verbose] full compiler tracing (the default)");
}

// SIM

type SimEnvironment = {
    addresses: Array<Token>,
    buffer: string,
    dataStack: Array<number>,
    ctxStack: Array<number>,
    retStack: Array<Token>,
    pc: Token | undefined,
    memory: Uint8Array,
    vars: Record<string, number>,
    heapTop: number,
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

function registerWordMetadata(simEnv: SimEnvironment, addr: number, len: number, metadata: WordMetadata) {
    simEnv.wordMetadata.set(`${addr},${len}`, metadata);
}

function lookupWordMetadata(simEnv: SimEnvironment, addr: number, len: number): WordMetadata | undefined {
    return simEnv.wordMetadata.get(`${addr},${len}`);
}

// Provenance for a word value born at `token`: the metadata the
// token already carries (captured source tokens, marked by
// doMacro) wins; otherwise a word literal in a macro body is
// template, and in a target program it is source.
function bornWordMetadata(simEnv: SimEnvironment, token: Token): WordMetadata {
    if (token.metadata) return token.metadata;
    return {
        loc: token.loc,
        origin: simEnv.compileTimeMacro ? "template" : "source",
        expansionId: simEnv.expansionId,
        scope: token.context,
    };
}

function syntheticWordMetadata(simEnv: SimEnvironment, token: Token): WordMetadata {
    return {
        loc: simEnv.macroCallLoc ?? token.loc,
        origin: "synthetic",
        expansionId: simEnv.expansionId,
        scope: token.context,
    };
}

function isParameter(token: Token): boolean {
    if (token.type !== "lit_word") return false;
    if (token.childs.length !== 1) return false;
    return isTypeToken(token.childs[0]);
}

function buildLinks(token: Token, parent: Token | undefined) {

    token.parent = parent;

    if (token.type === "ref_block" && !token.parameterReversed) {
        // reorder the child: first the params in reverse order, then the other childs
        const params = token.childs
            .filter(isParameter)
            .reverse();
        const nonParams = token.childs
            .filter(t => !isParameter(t));
        token.childs = params.concat(nonParams);
        token.parameterReversed = true;
    }
    // else if (token.type === "array_block" && !token.parameterReversed) {
    //     token.childs = token.childs.reverse();
    //     token.parameterReversed = true;
    // }

    for (let i = 0; i < token.childs.length; i++) {
        token.childs[i].parent = token;
        token.childs[i].sibling = i < token.childs.length - 1 ? token.childs[i + 1] : undefined;
        token.childs[i].index = i;
        token.childs[i].functionIndex = undefined;
        token.childs[i].auxSimValue = undefined;
        buildLinks(token.childs[i], token);
    }

}

// Simulator memory used to be a fresh 640 MB array on every
// macro expansion (and again in the prog prelude): allocation
// and GC of those arrays, plus re-storing the whole string
// table char by char, was most of the simulator cost in
// compile-time macro execution. Memory now starts small and
// grows on demand up to the same 640 MB cap, so heap layout
// and the out-of-memory limit are unchanged.
const SIM_MEMORY_INITIAL = 64 * 1024;
const SIM_MEMORY_MAX = 640 * 1024 * 1024;
function ensureSimMemory(simEnv: SimEnvironment, end: number) {
    if (end <= simEnv.memory.length) return;
    if (end > SIM_MEMORY_MAX) {
        logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' out of memory!`);
        exit();
    }
    let size = Math.max(simEnv.memory.length * 2, SIM_MEMORY_INITIAL);
    while (size < end) size *= 2;
    const memory = new Uint8Array(Math.min(size, SIM_MEMORY_MAX));
    memory.set(simEnv.memory);
    simEnv.memory = memory;
}

// Cached heap image of the string table (bytes + offset of
// each string), extended incrementally: within a compilation
// the table only grows by appends, and resetCompilerState
// replaces the array, which invalidates the cache by
// identity. Layout matches storing each string in order,
// empty strings occupying one byte.
let stringTableImageCache: {
    table: string[], count: number, bytes: Uint8Array, offsets: number[],
} | undefined;
function stringTableHeapImage(): { bytes: Uint8Array, offsets: number[] } {
    let cache = stringTableImageCache;
    if (cache === undefined || cache.table !== stringTable || cache.count > stringTable.length) {
        cache = { table: stringTable, count: 0, bytes: new Uint8Array(0), offsets: [] };
        stringTableImageCache = cache;
    }
    if (cache.count < stringTable.length) {
        let total = cache.bytes.length;
        for (let i = cache.count; i < stringTable.length; i++) {
            cache.offsets.push(total);
            total += Math.max(stringTable[i].length, 1);
        }
        const bytes = new Uint8Array(total);
        bytes.set(cache.bytes);
        for (let i = cache.count; i < stringTable.length; i++) {
            const str = stringTable[i];
            const offset = cache.offsets[i];
            for (let j = 0; j < str.length; j++) bytes[offset + j] = str.charCodeAt(j);
        }
        cache.bytes = bytes;
        cache.count = stringTable.length;
    }
    return cache;
}

function storeStringOnHeap(simEnv: SimEnvironment, str: string) {
    const ret = simEnv.heapTop;
    // Allocate at least one byte even for the empty string, so
    // every registered word owns its (address, length) key and
    // successive empty words do not share an address.
    ensureSimMemory(simEnv, ret + Math.max(str.length, 1));
    for (let i = 0; i < str.length; i++) {
        simEnv.memory[ret + i] = str.charCodeAt(i);
    }
    simEnv.heapTop = ret + Math.max(str.length, 1);
    return ret;
}

function readStringFromHeap(simEnv: SimEnvironment, addr: number, len: number) {
    // Reading never-written heap reads zeros, as it did when
    // the whole 640 MB was allocated up front.
    if (addr >= 0 && addr < SIM_MEMORY_MAX) {
        ensureSimMemory(simEnv, Math.min(addr + len, SIM_MEMORY_MAX));
    }
    let ret = "";
    for (let i = addr; i < addr + len; i += 8192) {
        ret += String.fromCharCode(...simEnv.memory.subarray(i, Math.min(i + 8192, addr + len)));
    }
    return ret;
}

function storeNumberOnHeap(simEnv: SimEnvironment, num: number, address: number | undefined): number {
    let addr = address ?? simEnv.heapTop;
    ensureSimMemory(simEnv, addr + 8);
    // BigInt byte extraction: JS >> is 32-bit and would
    // corrupt values past 2^31 on the 64-bit target.
    let value = BigInt(Math.trunc(num)) & ((1n << 64n) - 1n);
    for (let i = 0; i < 8; i++) {
        simEnv.memory[addr + i] = Number(value & 255n);
        value >>= 8n;
    }
    if (address === undefined) simEnv.heapTop = addr + 8;
    return addr;
}

function readNumberFromHeap(simEnv: SimEnvironment, addr: number): number {
    if (addr >= 0 && addr < SIM_MEMORY_MAX) {
        ensureSimMemory(simEnv, Math.min(addr + 8, SIM_MEMORY_MAX));
    }
    let ret = 0n;
    for (let i = 7; i >= 0; i--) {
        ret = (ret << 8n) + BigInt(simEnv.memory[addr + i]);
    }
    return Number(ret);
}

function stackPop(simEnv: SimEnvironment): number {
    const ret = simEnv.dataStack.pop();
    if (ret === undefined) {
        logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' stack underflow`);
        exit();
    }
    return ret;
}

function emit(simEnv: SimEnvironment, code: number) {
    if (code === 10) {
        console.log(simEnv.buffer);
        simEnv.buffer = "";
    } else {
        simEnv.buffer += String.fromCharCode(code);
    }
}

function simLiteral(simEnv: SimEnvironment, ast: Token) {
    switch (ast.out) {
        case "number":
            simEnv.dataStack.push(getNumberFromLiteral(ast.txt));
            break;
        case "byte":
            simEnv.dataStack.push(getNumberFromLiteral(ast.txt) & 255);
            break;
        case "bool":
            simEnv.dataStack.push(ast.txt === "true" ? 1 : 0);
            break;

        case "string":
            const stringToPush = ast.txt;
            if (ast.auxSimValue === undefined) {
                const addr = storeStringOnHeap(simEnv, stringToPush);
                registerWordMetadata(simEnv, addr, stringToPush.length,
                        ast.metadata?.origin === "source" ? ast.metadata : bornWordMetadata(simEnv, ast));
                ast.auxSimValue = [addr, stringToPush.length];
            }
            if (ast.auxSimValue instanceof Array && ast.auxSimValue.length === 2) {
                simEnv.dataStack.push(ast.auxSimValue[1]);
                simEnv.dataStack.push(ast.auxSimValue[0]);
            } else {
                logError(ast.loc, `'${ast.txt}' string literal does not have addr/len in auxSimValue`);
                exit();
            }
            break;

        default:
            if (ast.out?.[0] === "word") {
                //const stringToPush = ast.txt;
                const tokenSource = tokenToString(ast);
                const stringToPush = tokenSource[0] === "'" && tokenSource.at(-1) === "'" ? ast.txt : tokenSource;
                if (ast.auxSimValue === undefined) {
                    const addr = storeStringOnHeap(simEnv, stringToPush);
                    registerWordMetadata(simEnv, addr, stringToPush.length,
                        ast.metadata?.origin === "source" ? ast.metadata : bornWordMetadata(simEnv, ast));
                    ast.auxSimValue = [addr, stringToPush.length];
                }
                if (ast.auxSimValue instanceof Array && ast.auxSimValue.length === 2) {
                    simEnv.dataStack.push(ast.auxSimValue[1]);
                    simEnv.dataStack.push(ast.auxSimValue[0]);
                } else {
                    logError(ast.loc, `'${ast.txt}' string literal does not have addr/len in auxSimValue`);
                    exit();
                }
            } else {
                logError(ast.loc, `pushing type '${humanReadableType(ast.out)}' on the stack is not supported`);
                exit();
            }

    }
}

function localizeToken(token: Token) {
    const loc = token.loc;
    const line = loc.filename in sourceCode ? sourceCode[loc.filename].split("\n")[loc.row - 1] : `<cannot retrieve the source line in file ${loc.filename}>`;
    console.log(line);
    const info = `${humanReadableToken(token.type)} - ${token.txt}`;
    console.log(" ".repeat(loc.col - 1) + `^ (row: ${loc.row} col: ${loc.col}) ${info}`);

}

// Returns the macro expansion as word+metadata when
// returnOutput is set (metadata design step 2: the simulator
// no longer returns a string to re-tokenise); an empty list
// when running the program as target.
function sim(vocabulary: Vocabulary, ast: Token, returnOutput: boolean, simEnvironment?: SimEnvironment, forceExecute = false, debug = false, compileTimeMacro = false, expansionId = 0, macroCallLoc?: Location): MacroExpansionWord[] {

    const simEnv: SimEnvironment = simEnvironment ?? {
        addresses: [],
        buffer: "",
        dataStack: [],
        ctxStack: [],
        retStack: [],
        memory: new Uint8Array(SIM_MEMORY_INITIAL),
        heapTop: 0,
        vars: {},
        pc: ast,
        compileTimeMacro,
        wordMetadata: new Map(),
        expansionId,
        macroCallLoc
    };

    simEnv.pc = ast;

    const nextToken = (): boolean => {
        if (simEnv.pc?.sibling === undefined) {
            // console.log("to the parent");
            simEnv.pc = simEnv.pc?.parent;
            return true;
        } else {
            // console.log("to the sibling");
            simEnv.pc = simEnv.pc.sibling;
            return false;
        }
    }

    const interpretToken = (token: Token) => {
        // lets' sim for real
        if (token.type === "literal") {
            //console.log(`Literal ${ast.txt}`);
            simLiteral(simEnv, token);
            //console.log("stack:", simEnv.dataStack);
        } else {
            const inst = vocabulary[token.type];
            if (!inst.sim) {
                logError(token.loc, `'${humanReadableToken(token.type)}' is not simulated yet!`);
                exit();
            }
            const ret = inst.sim(simEnv, token);
            return ret;
        }
    };

    let returnedFromChilds = false;
    while (simEnv.pc !== undefined) {
        // console.log(`Execute ${humanReadableToken(simEnv.pc.type)} ${simEnv.pc.txt}`);
        // localizeToken(simEnv.pc);
        // if (simEnv.pc.txt === "i") {
        //     const vardef = getWordDefinition(simEnv.pc.context, "i");
        //     console.log("vardef offset of i", vardef?.offset);
        // }

        if (debug && verboseLogging()) console.log(`--- ${humanReadableToken(simEnv.pc.type)}  ${simEnv.pc.sourceTxt}`);


        if (!returnedFromChilds) {
            let simToken = true;
            if (simEnv.pc.parent) {
                const parentInst = vocabulary[simEnv.pc.parent.type];
                const tokenIndex = simEnv.pc.index;
                if (tokenIndex === undefined) {
                    logError(simEnv.pc.loc, `'${simEnv.pc.txt}' does not have an index`);
                    exit();
                }
                if (parentInst.simPreludeChild) {
                    simToken = parentInst.simPreludeChild(simEnv, simEnv.pc.parent, tokenIndex);
                }
            }
            if (!simToken && !forceExecute) {
                //console.log("not executed");
                returnedFromChilds = nextToken();
                continue;
            }
        }
        // PRELUDE
        if (!returnedFromChilds && simEnv.pc.type !== "literal") {
            const inst = vocabulary[simEnv.pc.type];
            if (inst.simPrelude) {
                inst.simPrelude(simEnv, simEnv.pc);
            }
        }

        // execute child only if the current instruction is not a literal (could be a word literal with childs)
        if (returnedFromChilds || simEnv.pc.childs.length === 0 || simEnv.pc.type === "literal") {
            const jumpInstruction = interpretToken(simEnv.pc);
            if (verboseLogging()) console.log(`After executing ${humanReadableToken(simEnv.pc.type)} ${simEnv.pc.sourceTxt}`, "Stack", simEnv.dataStack);
            if (debug && verboseLogging()) {
                console.log("CTX", simEnv.ctxStack, "len:" + simEnv.ctxStack.length);
                console.log("DATA", simEnv.dataStack, "len:" + simEnv.dataStack.length);
                for (let i = 0; i < simEnv.heapTop; i += 8) {
                    const block = [];
                    for (let j = i; j < i + 8; j++) {
                        if (j < simEnv.heapTop) block.push(simEnv.memory[j]);
                    }
                    console.log(`    ${i})`, block.join(", "), ":" + block.map(code => String.fromCharCode(code)).join(" "));
                }
            }
            if (simEnv.pc === ast) {
                // the program just executed the token passed as a start
                // we are done here
                break;
            }

            if (jumpInstruction) {
                const [tokenToJump, theNextOne] = jumpInstruction;
                simEnv.pc = tokenToJump;
                returnedFromChilds = theNextOne ? nextToken() : false;
            } else {
                returnedFromChilds = nextToken();
            }
        } else {
            if (verboseLogging()) console.log(`  goto the child of ${simEnv.pc.sourceTxt} of type ${simEnv.pc.type}, which is ${simEnv.pc.childs[0].sourceTxt}`);

            simEnv.pc = simEnv.pc.childs[0];
        }
    }
    if (simEnv.buffer !== "") emit(simEnv, 10);
    if (returnOutput) {
        const callElement = getLastTokenBlock(ast).childs.at(-1);
        if (!callElement) {
            logError({ col: 1, row: 1, filename: "" }, `the call does not return a lit block, btw cannot locate the call either`);
            exit();
        }
        if (simEnv.dataStack.length !== 2) {
            logError(callElement.loc, `the call '${callElement.txt}' did not return a lit block`);
            exit();
        }
        const outType = callElement.out;
        if (outType === undefined) {
            logError(callElement.loc, `the return type of '${callElement.txt}' is undefined`);
            exit();
        }

        const blockAdd = stackPop(simEnv);
        const blockLen = stackPop(simEnv);

        const fallback: WordMetadata = {
            loc: macroCallLoc ?? callElement.loc,
            origin: "synthetic",
            expansionId,
            scope: callElement.context,
        };
        const ret: MacroExpansionWord[] = [];
        if (outType?.[0] === "word") {
            ret.push({
                text: readStringFromHeap(simEnv, blockAdd, blockLen),
                metadata: lookupWordMetadata(simEnv, blockAdd, blockLen) ?? fallback,
            });
        } else {
            for (let i = 0; i < blockLen; i++) {
                const tokenAdd = readNumberFromHeap(simEnv, blockAdd + i * 16);
                const tokenLen = readNumberFromHeap(simEnv, blockAdd + i * 16 + 8);
                ret.push({
                    text: readStringFromHeap(simEnv, tokenAdd, tokenLen),
                    metadata: lookupWordMetadata(simEnv, tokenAdd, tokenLen) ?? fallback,
                });
            }
        }
        return ret;
    }
    return [];
}

async function executeShellCommand(cmd: string, args: string[] = []) {
    const command = new Deno.Command(cmd, {
        args,
        stdout: "piped",
        stderr: "piped"
    });
    if (compilerLogLevel !== "quiet") console.log(cmd + " " + args.join(" "));
    const ret = await command.output();
    if (!ret.success) {
        // dasm writes its errors to stdout, not stderr: report
        // both, or the failure arrives with an empty message.
        const errMsg = new TextDecoder().decode(ret.stderr);
        const outMsg = new TextDecoder().decode(ret.stdout);
        console.log(`ERROR: ${cmd} returned an error: ` + errMsg + outMsg);
        exit();
    }

}

let labelIndex = 0;
let stringTable: string[] = [];
let functionIndex = 0;
let sourceCode: Record<string, string> = {};
let vocabulary: Vocabulary;
const WORD_ADDRESSING_SCHEME: "STACK" | "FIXED" = "FIXED";

async function main() {

    if (Deno.args.length < 2 || Deno.args.length > 5) {
        usage();
        exit();
    }

    if (Deno.args[0] !== "c64" && Deno.args[0] !== "freebsd" && Deno.args[0] !== "sim" && Deno.args[0] !== "simdebug") {
        console.error(`ERROR: in the first parameter you need to specify the target 'c64', 'freebsd', 'sim', 'simdebug' : ${Deno.args[0]} is not a valid target`);
        usage();
        exit();
    }

    if (Deno.args[0] !== "sim" && Deno.args[0] !== "simdebug" && (Deno.args[1] !== "run" && Deno.args[1] !== "compile")) {
        console.error(`ERROR: in the second parameter you need to specify the action 'run' or 'compile': ${Deno.args[1]} is not a valid argument`);
        usage();
        exit();
    }

    const optionStart = (Deno.args[0] === "sim" || Deno.args[0] === "simdebug") ? 2 : 3;
    for (const option of Deno.args.slice(optionStart)) {
        if (option === "--zp-registers") {
            zpRegistersEnabled = true;
        } else if (option === "--alloc-report") {
            allocReportEnabled = true;
        } else if (option === "--quiet") {
            compilerLogLevel = "quiet";
        } else if (option === "--verbose") {
            compilerLogLevel = "verbose";
        } else {
            console.error(`ERROR: unknown option '${option}', supported options are '--zp-registers', '--alloc-report', '--quiet' and '--verbose'`);
            usage();
            exit();
        }
    }

    const target: Target = Deno.args[0] as Target;
    // Number width of the target; the standalone simulator
    // predicts the C64, so it stays 16 bit.
    targetNumberWidth = target === "freebsd" ? 64 : 16;
    const action = Deno.args[0] === "sim" || Deno.args[0] === "simdebug" ? Deno.args[0] : Deno.args[1];
    const argFilename = Deno.args[0] === "sim" || Deno.args[0] === "simdebug" ? Deno.args[1] : Deno.args[2];

    const basename = argFilename.substring(0, argFilename.lastIndexOf('.')) || argFilename;
    const filename = absoluteFileName(basename + ".cazz");

    if (compilerLogLevel !== "quiet") console.log("Cazzillo Lang: ", target);

    vocabulary = createVocabulary();
    const source = readFile(filename);
    const program = tokenizer(source, filename, vocabulary);
    const astProgram = parse(vocabulary, program, filename);
    checkForUnusedCode(astProgram);
    buildLinks(astProgram, undefined);
    assignAddressToLocalWords(astProgram, target);
    if (allocReportEnabled || (zpRegistersEnabled && target === "c64")) {
        const analysis = analyzeAllocation(astProgram, target);
        if (zpRegistersEnabled && target === "c64") {
            allocateHotVariables(analysis);
            analyzeZpByteRanges(astProgram);
            analyzeZpStaticArrays(astProgram);
        }
        if (allocReportEnabled) printAllocReport(analysis);
    }
    dumpAst(astProgram);

    if (verboseLogging()) console.log(tokenToString(astProgram));

    if (action === "sim" || action === "simdebug") {
        try {
            sim(vocabulary, astProgram, false, undefined, false, action === "simdebug");
        } catch (e) {
            if (e instanceof MacroCompileError) {
                // Runtime error trap (or error misuse) in a
                // plain simulator program: report at its own
                // location with the author's message.
                logError(e.loc, e.message);
                exit();
            }
            throw e;
        }
        Deno.exit(0);
    }

    if (zpRegistersEnabled && target === "c64") prepareZpFunctionCalls(astProgram);
    const asm = compile(vocabulary, astProgram, target);
    if (zpAllocationComments.length > 0) asm.unshift(...zpAllocationComments);
    if (target === "c64") {
        optimizeAsm(asm, target);
        addIndent(asm);
    }

    await Deno.writeTextFile(basename + ".asm", asm.join("\n"));

    if (target === "c64") {
        const args = [basename + ".asm", "-o" + basename + ".prg", "-s" + basename + ".sym"];
        await executeShellCommand("dasm", args);

        if (action === "run") {
            await executeShellCommand("x64", ["-silent", basename + ".prg"]);
        }
        if (compilerLogLevel !== "quiet") console.log("Done");
    } else if (target === "freebsd") {
        const args = ["-f", "elf64", "-w-db-empty", basename + ".asm"];
        await executeShellCommand("nasm", args);
        await executeShellCommand("ld", ["-m", "elf_amd64_fbsd", "-o", basename, basename + ".o"]);

        if (action === "run") {            
            await executeShellCommand("./" + basename);
        }
    }
}

// ---------------------------------------------------------------------------
// Embedding API (Cazzillo Studio spike)
//
// compileCazzillo() runs the same pipeline as `cazz.ts c64 compile`, but
// over an in-memory virtual filesystem: `files` maps paths ("/main.cazz",
// "/lib/core.cazz", ...) to source text, `entry` is the program to compile
// and include directives resolve against the same map, relative to the
// virtual root. Returns the dasm assembly text plus any diagnostics
// (warnings included); on a fatal error it throws CazzilloCompileError
// carrying the diagnostics collected up to that point.
//
// The compiler keeps mutable global state (label/string/function indexes,
// zp allocation, gensym and macro-expansion counters), so every call
// resets it first. Callers that also need isolation from compile-time
// macro execution (timeouts, crashes) should run each compilation in a
// fresh worker/process, as the studio does.
// ---------------------------------------------------------------------------

function resetCompilerState() {
    zpRegistersEnabled = false;
    targetNumberWidth = 16;
    zpAllocationComments = [];
    zpUnsafeSignatures = new Set<FunctionSignature>();
    zpSpillSlotDefinitions = [];
    zpRegisterResultBodies = new Map<Token, Token>();
    zpRegisterVoidBodies = new Set<Token>();
    allocReportEnabled = false;
    compilerLogLevel = "verbose";
    foreachSiteIndex = 0;
    gensymIndex = 0;
    macroExpansionIndex = 0;
    macroGroupIndex = 0;
    // Definition-site aliases (phase 3) name contexts of the
    // previous compilation: leaving them registered makes the
    // next compilation in the same process resolve alias
    // placeholders against dead contexts (checkForUnusedCode
    // crashed on a spec whose reference was never set), and
    // the context counter kept growing so alias names in the
    // asm differed from a fresh process. The WeakMaps keyed
    // by context (contextAliasNames, contextIds) need no
    // clearing: their entries die with the old contexts.
    definitionAliasRegistry.clear();
    contextIdIndex = 0;
    // Incremental expansion scope templates are per
    // compilation: they key on this compilation's definition
    // tokens and bake in compilation-wide switches.
    expansionScopeRoot = newExpansionScopeNode(undefined, undefined);
    parameterDefaultCache = new WeakMap();
    zpLabelIndex = 0;
    zpBaseCache = new Map<number, string>();
    zpBaseCachePage = new Map<number, string>();
    zpBaseCacheSlotsUsed = 0;
    zpXIndex = undefined;
    zpSeqPtrs = [];
    zpSeqArrays = [];
    zpSeqIndexInc = undefined;
    zpSeqCopyOffset = undefined;
    zpByteScalarMax = new Map();
    zpByteArrayElemMax = new Map();
    zpScalarReads = new Map();
    zpByteArraysPoisoned = false;
    zpRangeUnknownDefs = new Set();
    zpDerivedCache = new Map();
    zpFusedAssignments = new Set();
    zpFusedIndexExpr = new Map();
    zpDerivedReusedArrays = new Set();
    zpStaticArrays = [];
    zpStaticByAssignment = new Map();
    zpStaticByDef = new Map();
    zpSeqAbsoluteY = false;
    zpSeqPageY = false;
    zpSeqRemainder = false;
    zpXCountdown = false;
    zpForeachValue = undefined;
    foreachLabelIndex = 0;
    labelIndex = 0;
    stringTable = [];
    functionIndex = 0;
    sourceCode = {};
}

export interface CompileCazzilloOptions {
    files: Record<string, string>;
    entry: string;
    target?: Target;
    zpRegisters?: boolean;
    // Compiler tracing level (default "normal"): at "verbose" the
    // engine's AST dumps, macro-expansion tracing and simulator
    // step tracing are emitted; below that they are not even
    // formatted. The studio compiles at "quiet".
    logLevel?: CompilerLogLevel;
    // Whatever the engine still prints (simulator program output,
    // error-ish notices) is captured and forwarded here, one call
    // per line; without onLog it is swallowed. Diagnostics proper
    // come back as data either way.
    onLog?: (line: string) => void;
    // Pipeline progress, called synchronously from inside the
    // compilation (throttle in the host if forwarding over a
    // worker boundary, as the studio does).
    onProgress?: (progress: CompileProgress) => void;
}

export interface CompileCazzilloResult {
    asm: string;
    diagnostics: CazzilloDiagnostic[];
}

export async function compileCazzillo(options: CompileCazzilloOptions): Promise<CompileCazzilloResult> {
    const target: Target = options.target ?? "c64";
    resetCompilerState();
    compilerLogLevel = options.logLevel ?? "normal";
    zpRegistersEnabled = options.zpRegisters ?? false;
    targetNumberWidth = target === "freebsd" ? 64 : 16;
    hostCwd = "";
    hostVirtualFiles = new Map();
    for (const [path, text] of Object.entries(options.files)) {
        hostVirtualFiles.set(absoluteFileName(path), text);
    }
    hostDiagnostics = [];
    const savedConsole = { log: console.log, warn: console.warn, error: console.error };
    const capture = options.onLog
        ? (...args: unknown[]) => {
            options.onLog!(args.map(a => typeof a === "string" ? a : JSON.stringify(a) ?? String(a)).join(" "));
        }
        : () => { };
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    hostOnProgress = options.onProgress ?? null;
    try {
        const filename = absoluteFileName(options.entry);
        vocabulary = createVocabulary();
        reportProgress({ phase: "tokenizing" });
        const source = readFile(filename);
        const program = tokenizer(source, filename, vocabulary);
        reportProgress({ phase: "parsing", tokens: program.length, macrosExpanded: 0 });
        const astProgram = parse(vocabulary, program, filename);
        reportProgress({ phase: "checking", macrosExpanded: macroExpansionIndex });
        checkForUnusedCode(astProgram);
        buildLinks(astProgram, undefined);
        assignAddressToLocalWords(astProgram, target);
        if (zpRegistersEnabled && target === "c64") {
            const analysis = analyzeAllocation(astProgram, target);
            allocateHotVariables(analysis);
            analyzeZpByteRanges(astProgram);
            analyzeZpStaticArrays(astProgram);
            prepareZpFunctionCalls(astProgram);
        }
        progressNodesCompiled = 0;
        progressNodesTotal = hostOnProgress ? countAstNodes(astProgram) : 0;
        reportProgress({ phase: "generating", nodesCompiled: 0, nodesTotal: progressNodesTotal });
        const asm = compile(vocabulary, astProgram, target);
        if (zpAllocationComments.length > 0) asm.unshift(...zpAllocationComments);
        if (target === "c64") {
            reportProgress({ phase: "optimizing" });
            optimizeAsm(asm, target);
            addIndent(asm);
        }
        return { asm: asm.join("\n"), diagnostics: hostDiagnostics };
    } catch (e) {
        if (e instanceof MacroCompileError) {
            // Compile-time macro error / error word: report at its own
            // location, like the CLI does for the simulator target.
            logError(e.loc, e.message);
            throw new CazzilloCompileError(hostDiagnostics);
        }
        throw e;
    } finally {
        console.log = savedConsole.log;
        console.warn = savedConsole.warn;
        console.error = savedConsole.error;
        hostVirtualFiles = null;
        hostDiagnostics = null;
        hostCwd = null;
        hostOnProgress = null;
    }
}

// Run the CLI only when executed directly under Deno; importing this
// module (browser worker, tests) must not start main().
if (typeof Deno !== "undefined" && import.meta.main) {
    await main();
}

