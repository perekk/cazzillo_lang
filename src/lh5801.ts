// Sharp PC-1500 backend (LH5801), stage 1.
//
// Architecture, chosen for the ~1850 user bytes of the
// base machine and declared here so the numbers in the
// stage report can be read against it:
//
//   - One data stack in RAM, pointed by U (U addresses
//     the top byte; a word is stored high byte first, so
//     the top word is [U]=hi, [U+1]=lo). Every scalar
//     (Byte, Bool, Number, addr, struct reference) is
//     one 16-bit word on it, Byte/Bool with hi=0; a pair
//     (String, array, rom-array) is two words, address
//     below length. Expression code leaves its value on
//     the stack; statements discard intermediate values.
//   - Variables, parameters and locals live in fixed
//     slots emitted after the code (DS in the image, so
//     they count in the byte budget). Fixed slots make
//     nested-function capture free, exactly as on the
//     6502 classic backend. Direct recursion saves and
//     restores the function's slots around the self
//     call, the 6502 stage-1 mechanism.
//   - Calls: arguments evaluated left to right onto the
//     data stack, SJP to the body, the body pops its
//     parameters into their slots and leaves its result
//     on the stack before RTN. Entry is CALL &origin
//     from BASIC or the emulator injection stub; it
//     preserves the return address, moves the hardware
//     stack to $40BE and the data stack top to $40FE
//     (both below the origin, clear of the image), and
//     the program RTNs to the caller.
//   - Heap: bump allocation after the slots, never
//     freed (the language arena semantics), zero-filled.
//     Arrays and records live there; Byte/Bool array
//     elements are unpacked words in this stage (rom-
//     array tables stay packed bytes in the image).
//   - Runtime routines are emitted only when used
//     (arithmetic, print, LCD, allocation), each a
//     labelled block after the user code. Print writes
//     the 26-character LCD line directly through the
//     LCD driver RAM with an embedded 3x5 font; a
//     newline clears the line (there is only one).
//   - Interrupts are disabled for the program's run
//     (RIE at entry, SIE before RTN): the ROM timer
//     handler would clobber U/X/Y under the data stack.
//     Keyboard words poll the matrix directly.
//
// Covered in stage 1: Byte/Bool/Number/addr, arithmetic
// and comparisons, bitwise and shifts, if/while/either,
// and/or/not, functions (nested, direct recursion),
// locals, arrays and rom-arrays, foreach/forval, strings
// (join, length, at, !str), structs/records/arrow,
// poke/peek, emit/print/prin, inc/dec, naked and inline
// asm (inputs on the data stack, result left on it).
// Refused clearly: Long, signed types, 2Long/S2Long and
// therefore Decimal, indirect calls, !addr of a scalar
// expression. Number is 16 bit, as on the VIC-20.

import {
    exit, foreachBinderDef, getReturnTypeOfAWord, getWordDefinition,
    humanReadableType, isArrayLikeType, logError, nakedDefinitionOf,
    parseLiteralBigInt, printModeOf, romArrayBytes,
} from "./ast.ts";
import { assemble as assembleLh } from "./lh5801asm.ts";
import { sharpRomRevision } from "./sharprom.ts";
import type { SharpRomRevision } from "./sharprom.ts";
import type {
    Assembly, Context, FunctionSignature, Token, ValueType,
    VarDefinitionValue,
} from "./ast.ts";

export interface SharpOptions {
    origin: number;
    ramBytes: number;
    // Declared system ROM revision (mandatory, see
    // src/sharprom.ts) and the space-optimisation
    // switch. Compact pays speed for bytes, whole
    // program, libraries and runtime included.
    romRevision: string;
    compact: boolean;
}

export const SHARP_DEFAULT_ORIGIN = 0x4100;
// Honest budget: contiguous RAM from the $4100 origin
// to the base machine's $47FF end is 1792 bytes. The
// historical ~1850 BASIC user bytes are not contiguous
// space from our origin, so they are not the budget.
export const SHARP_DEFAULT_RAM = 1792;

const SUPPORTED_SCALARS = new Set([
    "byte", "bool", "number", "addr", "string", "void", "never",
]);

function isPair(type: ValueType | undefined): boolean {
    return type === "string"
        || (Array.isArray(type)
            && (type[0] === "array" || type[0] === "romarray"
                || type[0] === "word"));
}

// Element size in an array: compact packs Byte/Bool
// elements to one byte (rom-array tables always are).
function elemSize(type: ValueType | undefined): number {
    if (compact && (type === "byte" || type === "bool")) return 1;
    return wordsOf(type) * 2;
}

function wordsOf(type: ValueType | undefined): number {
    if (type === "void" || type === "never" || type === undefined) return 0;
    return isPair(type) ? 2 : 1;
}

// Words a compiled node actually leaves on the stack.
// A group/block around a recursive call can still carry
// the placeholder 'never' type while the call itself
// leaves its concrete result; discarding by the block
// type alone would throw that result away.
function valueWords(token: Token): number {
    const words = wordsOf(getReturnTypeOfAWord(token));
    if (words > 0) return words;
    if ((token.type === "block" || token.type === "group"
        || token.type === "prog") && token.childs.length > 0) {
        return valueWords(token.childs[token.childs.length - 1]);
    }
    if (token.type === "either" && token.childs.length > 2) {
        return Math.max(valueWords(token.childs[1]),
            valueWords(token.childs[2]));
    }
    if (token.type === "word" && token.functionSignature !== undefined) {
        return wordsOf(token.functionSignature.out);
    }
    return 0;
}

function checkType(token: Token, type: ValueType | undefined): void {
    if (type === undefined) return;
    if (typeof type === "string") {
        if (!SUPPORTED_SCALARS.has(type)) {
            logError(token.loc,
                `type ${humanReadableType(type)} is not supported on the Sharp PC-1500 yet (stage 1 covers Byte/Bool/Number/String/array/struct; Long, signed types, 2Long/S2Long and Decimal are refused)`);
            exit();
        }
        return;
    }
    if (type[0] === "array" || type[0] === "romarray") {
        checkType(token, type[1]);
    }
}

// --- codegen state (reset per compilation) -----------------

let labelIndex = 0;
let stringIndex = 0;
let strings: { label: string, text: string }[] = [];
let romTables: { label: string, bytes: number[] }[] = [];
let slotLabels = new Map<VarDefinitionValue, string>();
let slotSizes = new Map<string, number>();
let extraSlots: { label: string, size: number }[] = [];
let sigLabels = new Map<FunctionSignature, string>();
let reachable = new Set<FunctionSignature>();
let usedRuntime = new Set<string>();
let functionStack: { signature: FunctionSignature, endLabel: string }[] = [];
let origin = SHARP_DEFAULT_ORIGIN;
let compact = false;
let romRevision: SharpRomRevision | undefined;

function newLabel(prefix: string): string {
    return `${prefix}_${labelIndex++}`;
}

function slotLabel(def: VarDefinitionValue): string {
    let label = slotLabels.get(def);
    if (label === undefined) {
        checkType(def.token, def.out);
        label = `slot_${slotLabels.size}`;
        slotLabels.set(def, label);
        slotSizes.set(label, wordsOf(def.out) * 2);
    }
    return label;
}

function extraSlot(size: number): string {
    const label = `xslot_${extraSlots.length}`;
    extraSlots.push({ label, size });
    return label;
}

function sigLabel(signature: FunctionSignature): string {
    let label = sigLabels.get(signature);
    if (label === undefined) {
        label = `fn_${sigLabels.size}`;
        sigLabels.set(signature, label);
    }
    return label;
}

function refuse(token: Token, what: string): never {
    logError(token.loc, `${what} is not supported on the Sharp PC-1500 yet`);
    exit();
    throw new Error("unreachable");
}

// --- stack helpers (emitted inline, tiny) ------------------

// Push the word in Y. U points at the top byte after.
const PUSH_Y: Assembly = ["SJP RT_PUSHY"];
// Pop the top word into Y.
const POP_Y: Assembly = ["SJP RT_POPY"];

function pushImm(value: number): Assembly {
    const v = value & 0xffff;
    if (compact && v < 256) {
        // Threaded immediate: SJP + inline byte = 4 bytes
        // against LDA #imm + SJP = 5.
        usedRuntime.add("PUSHIMM8I");
        return ["SJP RT_PUSHIMM8I",
            `DB $${v.toString(16).toUpperCase().padStart(2, "0")}`];
    }
    if (v < 256) {
        usedRuntime.add("PUSHIMM8");
        return [
            `LDA #$${v.toString(16).toUpperCase().padStart(2, "0")}`,
            "SJP RT_PUSHIMM8",
        ];
    }
    return [
        `LD YH,#$${(v >> 8).toString(16).toUpperCase().padStart(2, "0")}`,
        `LD YL,#$${(v & 0xff).toString(16).toUpperCase().padStart(2, "0")}`,
        ...PUSH_Y,
    ];
}

function pushLabel(label: string): Assembly {
    if (compact) {
        // Threaded address: SJP + inline word = 5 bytes
        // against LD YH/YL + SJP = 7.
        usedRuntime.add("PUSHADDRI");
        return ["SJP RT_PUSHADDRI", `DW ${label}`];
    }
    return [
        `LD YH,#${label}>>8`,
        `LD YL,#${label}&255`,
        ...PUSH_Y,
    ];
}

// Compact threaded slot access: SJP + inline slot
// address = 5 bytes against LD YH/YL + SJP = 7, at
// every load/store site in user code and runtime.
function loadSlotAt(label: string, offset = 0): Assembly {
    if (compact) {
        usedRuntime.add("LOADSLOTI");
        return ["SJP RT_LOADSLOTI",
            offset === 0 ? `DW ${label}` : `DW ${label}+${offset}`];
    }
    usedRuntime.add("LOADSLOT");
    const lines: Assembly = [
        `LD YH,#${label}>>8`, `LD YL,#${label}&255`,
    ];
    for (let i = 0; i < offset; i++) lines.push("INC Y");
    lines.push("SJP RT_LOADSLOT");
    return lines;
}

function storeSlotAt(label: string, offset = 0): Assembly {
    if (compact) {
        usedRuntime.add("POPTOI");
        return ["SJP RT_POPTOI",
            offset === 0 ? `DW ${label}` : `DW ${label}+${offset}`];
    }
    usedRuntime.add("STORESLOT");
    const lines: Assembly = [
        `LD YH,#${label}>>8`, `LD YL,#${label}&255`,
    ];
    for (let i = 0; i < offset; i++) lines.push("INC Y");
    lines.push("SJP RT_STORESLOT");
    return lines;
}

function discardWords(words: number): Assembly {
    const lines: Assembly = [];
    for (let i = 0; i < words * 2; i++) lines.push("INC U");
    return lines;
}

function runtimeCall(name: string): Assembly {
    usedRuntime.add(name);
    return [`SJP RT_${name}`];
}

function maskByteIf(token: Token): Assembly {
    const type = getReturnTypeOfAWord(token);
    if (type === "byte" || type === "bool") return runtimeCall("MASK8");
    return [];
}

// --- variables ----------------------------------------------

function loadVar(def: VarDefinitionValue): Assembly {
    const label = slotLabel(def);
    const lines: Assembly = [...loadSlotAt(label)];
    if (isPair(def.out)) lines.push(...loadSlotAt(label, 2));
    return lines;
}

// Store the top value into the slot, consuming it.
function storeVar(def: VarDefinitionValue): Assembly {
    const label = slotLabel(def);
    const lines: Assembly = [];
    if (isPair(def.out)) lines.push(...storeSlotAt(label, 2));
    lines.push(...storeSlotAt(label));
    return lines;
}

function valueDef(token: Token, name: string): VarDefinitionValue {
    const def = getWordDefinition(token.context, name);
    if (def?.type !== "value") {
        logError(token.loc, `cannot find variable '${name}', compiler error`);
        exit();
    }
    return def as VarDefinitionValue;
}

// --- literals ------------------------------------------------

function compileLiteral(token: Token): Assembly {
    checkType(token, token.out);
    switch (token.out) {
        case "number": case "addr":
            return pushImm(Number(parseLiteralBigInt(token.txt) & 0xffffn));
        case "byte": case "bool":
            return pushImm(token.txt === "true" ? 1
                : token.txt === "false" ? 0
                : Number(parseLiteralBigInt(token.txt) & 0xffn));
        case "string": {
            const label = `str_${stringIndex++}`;
            strings.push({ label, text: token.txt });
            return [...pushLabel(label), ...pushImm(token.txt.length)];
        }
        default:
            if (Array.isArray(token.out) && token.out[0] === "word") {
                const label = `str_${stringIndex++}`;
                strings.push({ label, text: token.txt });
                return [...pushLabel(label), ...pushImm(token.txt.length)];
            }
            return refuse(token,
                `a literal of type ${humanReadableType(token.out)}`);
    }
}

// --- reachability (function DCE) ----------------------------

function markReachable(token: Token): void {
    if (token.simBody) return;
    if (token.type === "word" && token.functionSignature !== undefined) {
        const signature = token.functionSignature;
        if (!reachable.has(signature)) {
            reachable.add(signature);
            const body = signature.token.childs[0];
            if (body !== undefined) markReachable(body);
        }
    }
    if (token.type === "lit_word") {
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type === "function") {
            // A definition statement does not reach its body;
            // only calls do. Nested definitions inside a
            // reached body are found when their call is.
            return;
        }
    }
    for (const child of token.childs) markReachable(child);
}

// Slots of a function body (parameters and locals, not
// nested functions), for recursion save/restore.
function functionSlots(signature: FunctionSignature): VarDefinitionValue[] {
    const defs: VarDefinitionValue[] = [];
    const seen = new Set<Context>();
    const walk = (token: Token) => {
        if (token.simBody) return;
        if (token !== signature.token.childs[0]
            && token.type === "ref_block") return;
        const context = token.context;
        if (context !== undefined && !seen.has(context)) {
            seen.add(context);
            for (const def of Object.values(context.varsDefinition)) {
                if (def.type === "value" && !def.simOnly) defs.push(def);
            }
        }
        for (const child of token.childs) walk(child);
    };
    const body = signature.token.childs[0];
    if (body !== undefined) walk(body);
    return defs;
}

// --- main dispatch ------------------------------------------

function compileBlock(token: Token): Assembly {
    const lines: Assembly = [];
    token.childs.forEach((child, i) => {
        lines.push(...compileNode(child));
        const last = i === token.childs.length - 1;
        const words = valueWords(child);
        if (!last) lines.push(...discardWords(words));
    });
    return lines;
}

function compileCondJumpFalse(token: Token, label: string): Assembly {
    // Condition value on the stack: pop and test hi|lo.
    return [
        ...compileNode(token),
        ...runtimeCall("BOOL16"), ...POP_Y, "LDA YL", `BZ ${label}`,
    ];
}

const BINOPS: Record<string, string> = {
    plus: "ADD16", minus: "SUB16", mult: "MUL16",
    div: "DIV16", mod: "MOD16",
    band: "AND16", bor: "OR16", bxor: "XOR16",
    shl: "SHL16", shr: "SHR16",
    lt: "LT16", lteq: "LE16", eq: "EQ16", gt: "GT16", gteq: "GE16",
};

function asmBodyLines(token: Token): string[] {
    const code = token.childs[0];
    const lines: string[] = [];
    const collect = (t: Token) => {
        if (t.type === "literal" && t.out === "string") lines.push(t.txt);
        for (const child of t.childs) collect(child);
    };
    if (code !== undefined) collect(code);
    return lines;
}

function checkAsmLines(token: Token, lines: string[]): void {
    for (const line of lines) {
        if (/\{[A-Za-z_]/.test(line) || /&[A-Za-z_]/.test(line)) {
            refuse(token,
                "asm interpolation (&var/{var}); Sharp asm inputs travel on the data stack (U)");
        }
    }
}

function fieldInfo(token: Token, structType: ValueType | undefined,
    fieldName: string): { offset: number, type: ValueType } {
    if (structType === undefined || typeof structType === "string"
        || structType[0] !== "usertype") {
        logError(token.loc, `'${fieldName}' of a non-struct value, compiler error`);
        exit();
    }
    const def = getWordDefinition(token.context, structType[1]);
    if (def?.type !== "struct") {
        logError(token.loc, `cannot find struct '${structType[1]}', compiler error`);
        exit();
    }
    let offset = 0;
    for (const element of def.elements) {
        if (element.name === fieldName) {
            return { offset, type: element.def.out ?? element.type };
        }
        offset += wordsOf(element.type) * 2;
    }
    logError(token.loc, `'${fieldName}' is not a field of ${structType[1]}`);
    exit();
    throw new Error("unreachable");
}

function structSize(token: Token, structType: ValueType | undefined): number {
    if (structType === undefined || typeof structType === "string"
        || structType[0] !== "usertype") {
        logError(token.loc, "record of a non-struct type, compiler error");
        exit();
    }
    const def = getWordDefinition(token.context, structType[1]);
    if (def?.type !== "struct") {
        logError(token.loc, `cannot find struct '${structType[1]}', compiler error`);
        exit();
    }
    return def.elements.reduce(
        (sum, element) => sum + wordsOf(element.type) * 2, 0);
}

// Load wordsOf(type) words from address+offset (address
// word on the stack top, consumed), leaving the value.
function loadIndirect(type: ValueType, offset: number): Assembly {
    usedRuntime.add("LOADW");
    if (isPair(type)) {
        usedRuntime.add("DUP");
        return [
            "SJP RT_DUP",
            ...pushImm(offset), "SJP RT_LOADW",
            ...pushImm(offset + 2), "SJP RT_LOADW2",
        ];
    }
    return [...pushImm(offset), "SJP RT_LOADW"];
}

function compileNode(token: Token): Assembly {
    if (token.simBody) return [];
    checkType(token, getReturnTypeOfAWord(token));
    switch (token.type) {
        case "literal":
            return compileLiteral(token);
        case "prog":
        case "block":
        case "group":
            return compileBlock(token);
        case "open_brackets": case "close_brackets":
        case "open_ref_brackets": case "open_lit_brackets":
        case "word_block": case "gensym": case "any":
            return refuse(token, "a compile-time-only form");
        case "number": case "string": case "word_type":
        case "byte": case "bool": case "array_type":
        case "rom_array_type": case "infix": case "postfix":
        case "prefix": case "inline": case "noinline":
        case "naked": case "sim":
            return [];
        case "priority":
            return [];
        case "include":
            return [];
        case "long": case "sbyte": case "snumber": case "slong":
        case "2long": case "s2long":
            return refuse(token, `type ${token.txt}`);
        case "struct":
            return [`; struct '${token.childs[0]?.txt}' declared`];
        case "lit_word": {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" || def?.type === "struct") {
                return [`; definition of '${token.txt}'`];
            }
            if (def?.type !== "value") {
                logError(token.loc,
                    `cannot find declaration for '${token.txt}', compiler error`);
                exit();
            }
            // Parameter declaration: the prologue stored it.
            const child = token.childs[0];
            if (child !== undefined && child.childs.length === 0
                && (child.type === "number" || child.type === "byte"
                    || child.type === "bool" || child.type === "string"
                    || child.type === "array_type"
                    || child.type === "word_type"
                    || child.grabFromStack)) {
                return [];
            }
            if (token.parent?.type === "record") {
                // Field value: record address below on stack.
                const field = fieldInfo(token, token.parent.parent?.out,
                    token.txt);
                return [
                    ...compileNode(child),
                    ...pushImm(field.offset),
                    ...runtimeCall(isPair(field.type)
                        ? "STOREF2" : "STOREF"),
                ];
            }
            if (token.deadInit) return [`; dead initializer of '${token.txt}'`];
            return [...compileNode(child), ...storeVar(def)];
        }
        case "set_word": {
            const def = valueDef(token, token.txt);
            return [...compileNode(token.childs[0]), ...storeVar(def)];
        }
        case "word": {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "value") return loadVar(def);
            if (def?.type === "struct") {
                return refuse(token, "a struct name used as a value");
            }
            const signature = token.functionSignature;
            if (def?.type !== "function" || signature === undefined) {
                return refuse(token, `indirect call of '${token.txt}'`);
            }
            for (const type of signature.ins) checkType(token, type);
            checkType(token, signature.out);
            const recursive = functionStack.length > 0
                && functionStack[functionStack.length - 1].signature
                    === signature;
            const saved = recursive ? functionSlots(signature) : [];
            const lines: Assembly = [];
            for (const slot of saved) lines.push(...loadVar(slot));
            for (const arg of token.childs) lines.push(...compileNode(arg));
            lines.push(`SJP ${sigLabel(signature)} ; '${token.txt}'`);
            if (saved.length > 0) {
                // Result on top, saved slots below the args
                // area: park the result, restore in reverse,
                // push the result back.
                const park = extraSlot(4);
                if (wordsOf(signature.out) === 2) {
                    lines.push(...POP_Y, "LDA YH", `STA ${park}+2`,
                        "LDA YL", `STA ${park}+3`);
                }
                if (wordsOf(signature.out) >= 1) {
                    lines.push(...POP_Y, "LDA YH", `STA ${park}`,
                        "LDA YL", `STA ${park}+1`);
                }
                for (const slot of [...saved].reverse()) {
                    lines.push(...storeVar(slot));
                }
                if (wordsOf(signature.out) >= 1) {
                    lines.push(`LDA ${park}`, "STA YH",
                        `LDA ${park}+1`, "STA YL", ...PUSH_Y);
                }
                if (wordsOf(signature.out) === 2) {
                    lines.push(`LDA ${park}+2`, "STA YH",
                        `LDA ${park}+3`, "STA YL", ...PUSH_Y);
                }
            }
            return lines;
        }
        case "return": {
            const frame = functionStack[functionStack.length - 1];
            if (frame === undefined) {
                return refuse(token, "'return' outside a function");
            }
            const lines: Assembly = [];
            if (token.childs[0] !== undefined) {
                lines.push(...compileNode(token.childs[0]));
            }
            lines.push(`JMP ${frame.endLabel} ; early return`);
            return lines;
        }
        case "if": {
            const end = newLabel("if_end");
            return [
                ...compileCondJumpFalse(token.childs[0], end),
                ...compileNode(token.childs[1]),
                ...discardWords(valueWords(token.childs[1])),
                `${end}:`,
            ];
        }
        case "while": {
            const start = newLabel("while_start");
            const end = newLabel("while_end");
            return [
                `${start}:`,
                ...compileCondJumpFalse(token.childs[0], end),
                ...compileNode(token.childs[1]),
                ...discardWords(valueWords(token.childs[1])),
                `JMP ${start}`,
                `${end}:`,
            ];
        }
        case "either": {
            const elseLabel = newLabel("either_else");
            const end = newLabel("either_end");
            return [
                ...compileCondJumpFalse(token.childs[0], elseLabel),
                ...compileNode(token.childs[1]),
                `JMP ${end}`,
                `${elseLabel}:`,
                ...compileNode(token.childs[2]),
                `${end}:`,
            ];
        }
        case "and": {
            const end = newLabel("and_end");
            return [
                ...compileNode(token.childs[0]),
                ...runtimeCall("BOOL16"), ...POP_Y, "LDA YL", `BZ ${end}_false`,
                ...compileNode(token.childs[1]),
                `JMP ${end}`,
                `${end}_false:`,
                ...pushImm(0),
                `${end}:`,
            ];
        }
        case "or": {
            const end = newLabel("or_end");
            return [
                ...compileNode(token.childs[0]),
                ...runtimeCall("BOOL16"), ...POP_Y, "LDA YL", `BNZ ${end}_true`,
                ...compileNode(token.childs[1]),
                `JMP ${end}`,
                `${end}_true:`,
                ...pushImm(1),
                `${end}:`,
            ];
        }
        case "not": {
            const type = getReturnTypeOfAWord(token.childs[0]);
            if (type !== "bool") {
                return refuse(token, "'!' on a non-Bool operand");
            }
            return [...compileNode(token.childs[0]), ...runtimeCall("NOT16")];
        }
        case "bnot":
            return [
                ...compileNode(token.childs[0]),
                ...runtimeCall("BNOT16"), ...maskByteIf(token),
            ];
        case "plus": case "minus": case "mult": case "div":
        case "mod": case "band": case "bor": case "bxor":
        case "shl": case "shr": case "lt": case "lteq":
        case "eq": case "gt": case "gteq":
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...runtimeCall(BINOPS[token.type]),
                ...maskByteIf(token),
            ];
        case "inc": case "dec": {
            const child = token.childs[0];
            const def = valueDef(child, child.txt);
            return [
                ...loadVar(def), ...pushImm(1),
                ...runtimeCall(token.type === "inc" ? "ADD16" : "SUB16"),
                ...(def.out === "byte" || def.out === "bool"
                    ? runtimeCall("MASK8") : []),
                ...storeVar(def),
            ];
        }
        case "cast_byte":
            return [...compileNode(token.childs[0]), ...runtimeCall("MASK8")];
        case "cast_bool":
            return [...compileNode(token.childs[0]), ...runtimeCall("BOOL16")];
        case "cast_number":
            return compileNode(token.childs[0]);
        case "cast_string": case "cast_word": {
            const type = getReturnTypeOfAWord(token.childs[0]);
            if (type === "string"
                || (Array.isArray(type) && type[0] === "word")) {
                return compileNode(token.childs[0]);
            }
            if (type === "bool") {
                return [...compileNode(token.childs[0]),
                    ...runtimeCall("BOOL2STR")];
            }
            return [...compileNode(token.childs[0]),
                ...runtimeCall("NUM2STR")];
        }
        case "cast_long": case "cast_sbyte": case "cast_snumber":
        case "cast_slong": case "cast_2long": case "cast_s2long":
            return refuse(token, `cast ${token.txt}`);
        case "lenght":
            // Pair on stack (addr below len): drop the addr.
            return [
                ...compileNode(token.childs[0]),
                ...POP_Y, ...discardWords(1), ...PUSH_Y,
            ];
        case "str_join":
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...runtimeCall("STRJOIN"),
            ];
        case "emit":
            return [...compileNode(token.childs[0]),
                ...runtimeCall("EMIT")];
        case "__prin":
            return compilePrint(token);
        case "poke":
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...runtimeCall("POKE"),
            ];
        case "peek":
            return [...compileNode(token.childs[0]),
                ...runtimeCall("PEEK")];
        case "addr": {
            const child = token.childs[0];
            const type = getReturnTypeOfAWord(child);
            if (isPair(type)
                || (Array.isArray(type) && type[0] === "usertype")) {
                // Pair: drop the length, keep the address.
                return isPair(type)
                    ? [...compileNode(child), ...discardWords(1)]
                    : compileNode(child);
            }
            let inner = child;
            while ((inner.type === "group" || inner.type === "block")
                && inner.childs.length === 1) inner = inner.childs[0];
            if (inner.type === "word" && inner.childs.length === 0) {
                const def = valueDef(inner, inner.txt);
                return pushLabel(slotLabel(def));
            }
            return refuse(token,
                "!addr of a scalar expression (assign it to a variable first)");
        }
        case "array": {
            if (token.childs.length === 1) {
                return compileNode(token.childs[0]);
            }
            const type = (token.out as [string, ValueType])[1];
            checkType(token, type);
            const size = elemSize(type);
            return [
                ...compileNode(token.childs[0]),
                ...pushImm(size),
                ...runtimeCall("ARRAY_NEW"),
            ];
        }
        case "array_block": {
            if (token.childs.length === 0) {
                return refuse(token, "an empty array block");
            }
            const type = getReturnTypeOfAWord(token.childs[0]);
            checkType(token, type);
            const lines: Assembly = [];
            for (const child of token.childs) {
                lines.push(...compileNode(child));
            }
            lines.push(
                ...pushImm(token.childs.length),
                ...pushImm(elemSize(type)),
                ...runtimeCall(elemSize(type) === 1
                    ? "ARRAY_BLOCK_BYTE" : "ARRAY_BLOCK"),
            );
            return lines;
        }
        case "rom_array": {
            const bytes = romArrayBytes(token);
            const label = `rom_${romTables.length}`;
            romTables.push({ label, bytes });
            return [...pushLabel(label), ...pushImm(bytes.length)];
        }
        case "at": {
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (childType === "string"
                || (Array.isArray(childType) && childType[0] === "word")) {
                return [
                    ...compileNode(token.childs[0]),
                    ...compileNode(token.childs[1]),
                    ...runtimeCall("STR_AT"),
                ];
            }
            if (!isArrayLikeType(childType)) {
                return refuse(token,
                    `'at' of ${humanReadableType(childType)}`);
            }
            const type = childType[1];
            const packed = childType[0] === "romarray"
                || elemSize(type) === 1;
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...pushImm(elemSize(type)),
                ...runtimeCall(packed ? "AT_BYTE"
                    : isPair(type) ? "AT_PAIR" : "AT_WORD"),
            ];
        }
        case "change": {
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (!isArrayLikeType(childType) || childType[0] === "romarray") {
                return refuse(token,
                    `'change' of ${humanReadableType(childType)}`);
            }
            const type = childType[1];
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...compileNode(token.childs[2]),
                ...pushImm(elemSize(type)),
                ...runtimeCall(elemSize(type) === 1 ? "CHANGE_BYTE"
                    : isPair(type) ? "CHANGE_PAIR" : "CHANGE_WORD"),
            ];
        }
        case "foreach":
            return compileForeach(token);
        case "new":
            return compileNode(token.childs[1]);
        case "record": {
            const size = structSize(token, token.parent?.out);
            const lines: Assembly = [
                ...pushImm(size), ...runtimeCall("ALLOC"),
            ];
            // Record address stays on the stack while the
            // field definitions store through it.
            for (const child of token.childs) {
                lines.push(...compileNode(child));
            }
            return lines;
        }
        case "arrow": {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const field = fieldInfo(token, structType, token.childs[1].txt);
            return [
                ...compileNode(token.childs[0]),
                ...loadIndirect(field.type, field.offset),
            ];
        }
        case "set_arrow": {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const field = fieldInfo(token, structType, token.childs[1].txt);
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[2]),
                ...pushImm(field.offset),
                ...runtimeCall(isPair(field.type)
                    ? "STOREF2" : "STOREF"),
                ...discardWords(1),
            ];
        }
        case "asm": {
            const lines = asmBodyLines(token);
            checkAsmLines(token, lines);
            const out: Assembly = [];
            for (let i = 1; i < token.childs.length; i++) {
                out.push(...compileNode(token.childs[i]));
            }
            out.push("; inline asm (inputs on the data stack, U)",
                ...lines);
            return out;
        }
        case "error": {
            if (token.childs.length === 2) {
                return refuse(token,
                    "error with a Word argument outside a macro");
            }
            return [
                ...compileNode(token.childs[0]),
                ...runtimeCall("ERROR"),
            ];
        }
        case "ref_block":
            // A function body reached outside its definition
            // emission (should not happen: definitions skip).
            return refuse(token, "a bare function body");
        default:
            return refuse(token, `'${token.txt}' (${token.type})`);
    }
}

function compileForeach(token: Token): Assembly {
    const info = token.foreachInfo;
    if (info === undefined) return refuse(token, "foreach without info");
    checkType(token, info.elementType);
    const isString = info.iterableType === "string";
    const packed = Array.isArray(info.iterableType)
        && (info.iterableType[0] === "romarray"
            || elemSize(info.elementType) === 1);
    const size = isString || packed ? 1 : elemSize(info.elementType);
    // State block: cursor, end, index (6 bytes).
    // FOREACH_INIT pops len, addr and fills it from the
    // size word; FOREACH_NEXT advances cursor and index.
    const cursor = extraSlot(6);
    const start = newLabel("foreach_start");
    const done = newLabel("foreach_end");
    const lines: Assembly = [
        ...compileNode(token.childs[0]),
        ...pushImm(size),
        `LD YH,#${cursor}>>8`, `LD YL,#${cursor}&255`, ...PUSH_Y,
        ...runtimeCall("FOREACH_INIT"),
        `${start}:`,
        `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL", ...PUSH_Y,
        `LDA ${cursor}+2`, "STA YH", `LDA ${cursor}+3`, "STA YL", ...PUSH_Y,
        ...runtimeCall("GE16"),
        ...runtimeCall("BOOL16"), ...POP_Y, "LDA YL", `BNZ ${done}`,
    ];
    const valueDef = foreachBinderDef(token, info.valueName);
    if (valueDef !== undefined) {
        if (isString) {
            lines.push(
                `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
                ...PUSH_Y, ...runtimeCall("CHAR_STR"),
            );
        } else if (packed) {
            lines.push(
                `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
                ...PUSH_Y, ...runtimeCall("PEEK"),
            );
        } else {
            lines.push(
                `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
                ...PUSH_Y, ...loadIndirect(info.elementType, 0),
            );
        }
        lines.push(...storeVar(valueDef));
    }
    const indexDef = foreachBinderDef(token, info.indexName);
    if (indexDef !== undefined) {
        lines.push(
            `LDA ${cursor}+4`, "STA YH", `LDA ${cursor}+5`, "STA YL",
            ...PUSH_Y, ...storeVar(indexDef),
        );
    }
    lines.push(
        ...compileNode(token.childs[3]),
        ...discardWords(wordsOf(getReturnTypeOfAWord(token.childs[3]))),
        // cursor += size, index += 1 (runtime helper on
        // the cursor block address).
        `LD YH,#${cursor}>>8`, `LD YL,#${cursor}&255`, ...PUSH_Y,
        ...pushImm(size), ...runtimeCall("FOREACH_NEXT"),
        `JMP ${start}`,
        `${done}:`,
    );
    return lines;
}

// --- print ---------------------------------------------------

function compilePrintValue(token: Token, type: ValueType,
    mode: number): Assembly {
    // Value on the stack; consumed. Modes: 0 prin labels,
    // 1 prin values, 2 print labels, 3 print values;
    // the newline of modes 2/3 is the caller's.
    if (type === "string"
        || (Array.isArray(type) && type[0] === "word")) {
        return runtimeCall("PRINT_STR");
    }
    if (type === "bool") return runtimeCall("PRINT_BOOL");
    if (type === "number" || type === "byte" || type === "addr") {
        return runtimeCall("PRINT_NUM");
    }
    if (isArrayLikeType(type)) {
        const elem = type[1];
        const packed = type[0] === "romarray" || elemSize(elem) === 1;
        const size = elemSize(elem);
        const state = extraSlot(6);
        const start = newLabel("print_arr");
        const done = newLabel("print_arr_end");
        const lines: Assembly = [
            ...pushImm(size),
            `LD YH,#${state}>>8`, `LD YL,#${state}&255`, ...PUSH_Y,
            ...runtimeCall("FOREACH_INIT"),
            `${start}:`,
            `LDA ${state}`, "STA YH", `LDA ${state}+1`, "STA YL", ...PUSH_Y,
            `LDA ${state}+2`, "STA YH", `LDA ${state}+3`, "STA YL", ...PUSH_Y,
            ...runtimeCall("GE16"),
            ...runtimeCall("BOOL16"), ...POP_Y, "LDA YL", `BNZ ${done}`,
            // space between elements, not before the first
            `LDA ${state}+5`, `BZ ${start}_nospace`,
            ...pushImm(32), ...runtimeCall("EMIT"),
            `${start}_nospace:`,
        ];
        if (packed) {
            lines.push(
                `LDA ${state}`, "STA YH", `LDA ${state}+1`, "STA YL",
                ...PUSH_Y, ...runtimeCall("PEEK"),
            );
        } else {
            lines.push(
                `LDA ${state}`, "STA YH", `LDA ${state}+1`, "STA YL",
                ...PUSH_Y, ...loadIndirect(elem, 0),
            );
        }
        lines.push(
            ...compilePrintValue(token, elem, mode & 1),
            `LD YH,#${state}>>8`, `LD YL,#${state}&255`, ...PUSH_Y,
            ...pushImm(size), ...runtimeCall("FOREACH_NEXT"),
            `JMP ${start}`,
            `${done}:`,
        );
        return lines;
    }
    if (Array.isArray(type) && type[0] === "usertype") {
        const def = getWordDefinition(token.context, type[1]);
        if (def?.type !== "struct") {
            return refuse(token, `printing ${humanReadableType(type)}`);
        }
        const park = extraSlot(2);
        const lines: Assembly = [
            ...POP_Y, "LDA YH", `STA ${park}`, "LDA YL", `STA ${park}+1`,
        ];
        def.elements.forEach((element, i) => {
            if (i > 0) lines.push(...pushImm(32), ...runtimeCall("EMIT"));
            if (mode === 0 || mode === 2) {
                const label = `str_${stringIndex++}`;
                strings.push({ label, text: element.name + ":" });
                lines.push(...pushLabel(label),
                    ...pushImm(element.name.length + 1),
                    ...runtimeCall("PRINT_STR"));
            }
            lines.push(
                `LDA ${park}`, "STA YH", `LDA ${park}+1`, "STA YL",
                ...PUSH_Y,
                ...loadIndirect(element.type,
                    def.elements.slice(0, i).reduce(
                        (sum, e) => sum + wordsOf(e.type) * 2, 0)),
                ...compilePrintValue(token, element.type, mode & 1),
            );
        });
        return lines;
    }
    return refuse(token, `printing ${humanReadableType(type)}`);
}

function compilePrint(token: Token): Assembly {
    const type = getReturnTypeOfAWord(token.childs[0]);
    if (type === undefined || type === "void" || type === "record") {
        return refuse(token, `printing ${humanReadableType(type)}`);
    }
    checkType(token, type);
    const mode = printModeOf(token);
    const lines: Assembly = [
        ...compileNode(token.childs[0]),
        ...compilePrintValue(token, type, mode),
    ];
    if (mode >= 2) lines.push(...pushImm(10), ...runtimeCall("EMIT"));
    return lines;
}

// --- function bodies -----------------------------------------

function compileFunction(signature: FunctionSignature): Assembly {
    const body = signature.token.childs[0];
    const label = sigLabel(signature);
    const endLabel = `${label}_end`;
    const def = getWordDefinition(signature.token.context,
        signature.token.txt);
    const lines: Assembly = [
        `${label}: ; '${signature.token.txt}' (${signature.ins
            .map(humanReadableType).join(", ")}) -> ${
            humanReadableType(signature.out)}`,
    ];
    if (def?.type === "function" && def.naked) {
        const asmToken = body?.childs.find(child => child.type === "asm");
        if (asmToken === undefined) {
            return refuse(signature.token, "a naked body without asm");
        }
        const bodyLines = asmBodyLines(asmToken);
        checkAsmLines(asmToken, bodyLines);
        lines.push(...bodyLines);
        return lines;
    }
    // Pop parameters in reverse into their slots.
    const decls = body.childs.slice(0, signature.ins.length);
    for (let i = decls.length - 1; i >= 0; i--) {
        const paramDef = body.context?.varsDefinition[decls[i].txt];
        if (paramDef?.type === "value") lines.push(...storeVar(paramDef));
        else lines.push(...discardWords(wordsOf(signature.ins[i])));
    }
    functionStack.push({ signature, endLabel });
    const statements = body.childs.slice(signature.ins.length);
    statements.forEach((child, i) => {
        lines.push(...compileNode(child));
        const last = i === statements.length - 1;
        const words = valueWords(child);
        if (!last || wordsOf(signature.out) === 0) {
            lines.push(...discardWords(words));
        }
    });
    functionStack.pop();
    lines.push(`${endLabel}:`, "RTN");
    return lines;
}

// --- runtime -------------------------------------------------
//
// Scratch cells are DS in the image (counted). Routines
// preserve U except for their declared stack effect and
// may clobber A/X/Y. Binary routines pop right then left
// and push the result.

const RT_SCRATCH = [
    "RT_LFT", "RT_RGT", "RT_RES", "RT_TMP", "RT_TMP2",
    "RT_HEAP", "RT_CURSOR", "RT_COUNT", "RT_PTR", "RT_LEN",
];

function popTo(label: string): Assembly {
    if (compact) return storeSlotAt(label);
    usedRuntime.add("POPTO");
    return [`LD YH,#${label}>>8`, `LD YL,#${label}&255`, "SJP RT_POPTO"];
}
function pushFrom(label: string): Assembly {
    return loadSlotAt(label);
}

export const SHARP_FONT_3X5: Record<string, string[]> = {
    " ": ["...", "...", "...", "...", "..."],
    "A": [".#.", "#.#", "###", "#.#", "#.#"],
    "B": ["##.", "#.#", "##.", "#.#", "##."],
    "C": [".##", "#..", "#..", "#..", ".##"],
    "D": ["##.", "#.#", "#.#", "#.#", "##."],
    "E": ["###", "#..", "##.", "#..", "###"],
    "F": ["###", "#..", "##.", "#..", "#.."],
    "G": [".##", "#..", "#.#", "#.#", ".#."],
    "H": ["#.#", "#.#", "###", "#.#", "#.#"],
    "I": ["###", ".#.", ".#.", ".#.", "###"],
    "J": ["..#", "..#", "..#", "#.#", ".#."],
    "K": ["#.#", "#.#", "##.", "#.#", "#.#"],
    "L": ["#..", "#..", "#..", "#..", "###"],
    "M": ["#.#", "###", "###", "#.#", "#.#"],
    "N": ["#.#", "###", "###", "###", "#.#"],
    "O": [".#.", "#.#", "#.#", "#.#", ".#."],
    "P": ["##.", "#.#", "##.", "#..", "#.."],
    "Q": [".#.", "#.#", "#.#", "##.", ".##"],
    "R": ["##.", "#.#", "##.", "#.#", "#.#"],
    "S": [".##", "#..", ".#.", "..#", "##."],
    "T": ["###", ".#.", ".#.", ".#.", ".#."],
    "U": ["#.#", "#.#", "#.#", "#.#", "###"],
    "V": ["#.#", "#.#", "#.#", "#.#", ".#."],
    "W": ["#.#", "#.#", "###", "###", "#.#"],
    "X": ["#.#", "#.#", ".#.", "#.#", "#.#"],
    "Y": ["#.#", "#.#", ".#.", ".#.", ".#."],
    "Z": ["###", "..#", ".#.", "#..", "###"],
    "0": ["###", "#.#", "#.#", "#.#", "###"],
    "1": [".#.", "##.", ".#.", ".#.", "###"],
    "2": ["##.", "..#", ".#.", "#..", "###"],
    "3": ["##.", "..#", ".#.", "..#", "##."],
    "4": ["#.#", "#.#", "###", "..#", "..#"],
    "5": ["###", "#..", "##.", "..#", "##."],
    "6": [".##", "#..", "##.", "#.#", ".#."],
    "7": ["###", "..#", ".#.", ".#.", ".#."],
    "8": [".#.", "#.#", ".#.", "#.#", ".#."],
    "9": [".#.", "#.#", ".##", "..#", "##."],
    ".": ["...", "...", "...", "...", ".#."],
    ",": ["...", "...", "...", ".#.", "#.."],
    ":": ["...", ".#.", "...", ".#.", "..."],
    ";": ["...", ".#.", "...", ".#.", "#.."],
    "+": ["...", ".#.", "###", ".#.", "..."],
    "-": ["...", "...", "###", "...", "..."],
    "*": ["#.#", ".#.", "#.#", "...", "..."],
    "/": ["..#", "..#", ".#.", "#..", "#.."],
    "=": ["...", "###", "...", "###", "..."],
    "<": ["..#", ".#.", "#..", ".#.", "..#"],
    ">": ["#..", ".#.", "..#", ".#.", "#.."],
    "(": [".##", "#..", "#..", "#..", ".##"],
    ")": ["##.", "..#", "..#", "..#", "##."],
    "!": [".#.", ".#.", ".#.", "...", ".#."],
    "?": ["##.", "..#", ".#.", "...", ".#."],
    "'": [".#.", ".#.", "...", "...", "..."],
    "\"": ["#.#", "#.#", "...", "...", "..."],
    "#": ["#.#", "###", "#.#", "###", "#.#"],
    "$": [".##", "##.", ".#.", ".##", "##."],
    "%": ["#.#", "..#", ".#.", "#..", "#.#"],
    "&": [".#.", "#.#", ".#.", "#.#", ".##"],
    "@": [".#.", "#.#", "#.#", "#..", ".##"],
    "_": ["...", "...", "...", "...", "###"],
    "[": [".##", "#..", "#..", "#..", ".##"],
    "]": ["##.", "..#", "..#", "..#", "##."],
    "{": [".##", "#..", "##.", "#..", ".##"],
    "}": ["##.", "..#", ".##", "..#", "##."],
    "|": [".#.", ".#.", ".#.", ".#.", ".#."],
    "\\": ["#..", "#..", ".#.", "..#", "..#"],
    "^": [".#.", "#.#", "...", "...", "..."],
    "~": ["...", ".##", "##.", "...", "..."],
    "`": [".#.", "..#", "...", "...", "..."],
};
// Font table is ASCII 32..95 (lowercase folds up, past
// 95 is space): index = char-32, no search table.
const FONT_CHARS = Array.from({ length: 64 },
    (_, i) => String.fromCharCode(32 + i)).join("");

function fontBytes(): number[] {
    const bytes: number[] = [];
    for (const ch of FONT_CHARS) {
        const rows = SHARP_FONT_3X5[ch] ?? SHARP_FONT_3X5[" "];
        if (compact) {
            // 15 glyph bits in 2 bytes: column c at bits
            // c*5..c*5+4, low byte first. 128 bytes of
            // font instead of 192.
            let bits = 0;
            for (let col = 0; col < 3; col++) {
                for (let row = 0; row < 5; row++) {
                    if (rows[row][col] === "#") {
                        bits |= 1 << (col * 5 + row);
                    }
                }
            }
            bytes.push(bits & 0xff, (bits >> 8) & 0xff);
            continue;
        }
        for (let col = 0; col < 3; col++) {
            let bits = 0;
            for (let row = 0; row < 5; row++) {
                if (rows[row][col] === "#") bits |= 1 << row;
            }
            bytes.push(bits);
        }
    }
    return bytes;
}

function dbLines(label: string, bytes: number[]): Assembly {
    const lines: Assembly = [`${label}:`];
    for (let i = 0; i < bytes.length; i += 16) {
        lines.push("DB " + bytes.slice(i, i + 16)
            .map(b => "$" + b.toString(16).toUpperCase().padStart(2, "0"))
            .join(","));
    }
    return lines;
}

function runtimeAsm(): Assembly {
    usedRuntime.add("PUSHY");
    usedRuntime.add("POPY");
    const R: Record<string, { deps: string[], lines: Assembly }> = {};
    const def = (name: string, deps: string[], lines: Assembly) => {
        R[name] = { deps, lines: [`RT_${name}:`, ...lines, "RTN"] };
    };
    const popBoth = [...popTo("RT_RGT"), ...popTo("RT_LFT")];
    R["PUSHY"] = { deps: [], lines: [
        "RT_PUSHY:", "DEC U", "LDA YL", "STA (U)",
        "DEC U", "LDA YH", "STA (U)", "RTN",
    ] };
    R["PUSHIMM8"] = { deps: ["PUSHY"], lines: [
        "RT_PUSHIMM8:", "STA YL", "LD YH,#$00", "JMP RT_PUSHY",
    ] };
    R["POPY"] = { deps: [], lines: [
        "RT_POPY:", "LDA (U)", "STA YH", "INC U",
        "LDA (U)", "STA YL", "INC U", "RTN",
    ] };
    R["LOADSLOT"] = { deps: ["PUSHY"], lines: [
        "RT_LOADSLOT:", "LDA (Y)+", "STA RT_LOADTMP",
        "LDA (Y)", "STA RT_LOADTMP+1",
        "LDA RT_LOADTMP", "STA YH", "LDA RT_LOADTMP+1", "STA YL",
        "JMP RT_PUSHY",
    ] };
    R["POPTO"] = { deps: ["POPY"], lines: [
        "RT_POPTO:", "LDA YH", "STA RT_POPDEST",
        "LDA YL", "STA RT_POPDEST+1",
        "SJP RT_POPY",
        "LDA RT_POPDEST", "STA XH", "LDA RT_POPDEST+1", "STA XL",
        "LDA YH", "STA (X)+", "LDA YL", "STA (X)", "RTN",
    ] };
    R["STORESLOT"] = { deps: ["POPTO"], lines: [
        "RT_STORESLOT:", "JMP RT_POPTO",
    ] };
    // Compact threaded helpers: the operand (slot
    // address word, or immediate byte) sits inline
    // after the SJP; the helper reads it through the
    // return address on the hardware stack and returns
    // past it. X is the scratch pointer; callers keep
    // nothing live in X across a runtime call.
    R["LOADSLOTI"] = { deps: ["LOADSLOT"], lines: [
        "RT_LOADSLOTI:", "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL", "PSH X", "JMP RT_LOADSLOT",
    ] };
    R["POPTOI"] = { deps: ["POPTO"], lines: [
        "RT_POPTOI:", "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL", "PSH X", "JMP RT_POPTO",
    ] };
    R["PUSHADDRI"] = { deps: ["PUSHY"], lines: [
        "RT_PUSHADDRI:", "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL", "PSH X", "JMP RT_PUSHY",
    ] };
    R["PUSHIMM8I"] = { deps: ["PUSHY"], lines: [
        "RT_PUSHIMM8I:", "POP X", "LDA (X)+", "STA YL",
        "PSH X", "LD YH,#$00", "JMP RT_PUSHY",
    ] };
    const pushRes = pushFrom("RT_RES");

    def("MASK8", [], [
        ...POP_Y, "LDA #$00", "STA YH", ...PUSH_Y,
    ]);
    def("BOOL16", [], [
        ...POP_Y, "LDA YH", "BNZ RT_BOOL16_one",
        "LDA YL", "BZ RT_BOOL16_zero",
        "RT_BOOL16_one:",
        ...pushImm(1), "RTN",
        "RT_BOOL16_zero:", ...pushImm(0),
    ]);
    def("NOT16", ["BOOL16"], [
        "SJP RT_BOOL16", ...POP_Y, "LDA YL", "EOR #$01", "STA YL",
        ...PUSH_Y,
    ]);
    def("BNOT16", [], [
        ...POP_Y, "LDA YH", "EOR #$FF", "STA YH",
        "LDA YL", "EOR #$FF", "STA YL", ...PUSH_Y,
    ]);
    def("ADD16", [], [
        ...popBoth,
        "REC", "LDA RT_LFT+1", "ADC RT_RGT+1", "STA RT_RES+1",
        "LDA RT_LFT", "ADC RT_RGT", "STA RT_RES",
        ...pushRes,
    ]);
    def("SUB16", [], [
        ...popBoth,
        "SEC", "LDA RT_LFT+1", "SBC RT_RGT+1", "STA RT_RES+1",
        "LDA RT_LFT", "SBC RT_RGT", "STA RT_RES",
        ...pushRes,
    ]);
    def("AND16", [], [
        ...popBoth,
        "LDA RT_LFT", "AND RT_RGT", "STA RT_RES",
        "LDA RT_LFT+1", "AND RT_RGT+1", "STA RT_RES+1",
        ...pushRes,
    ]);
    def("OR16", [], [
        ...popBoth,
        "LDA RT_LFT", "ORA RT_RGT", "STA RT_RES",
        "LDA RT_LFT+1", "ORA RT_RGT+1", "STA RT_RES+1",
        ...pushRes,
    ]);
    def("XOR16", [], [
        ...popBoth,
        "LDA RT_LFT", "EOR RT_RGT", "STA RT_RES",
        "LDA RT_LFT+1", "EOR RT_RGT+1", "STA RT_RES+1",
        ...pushRes,
    ]);
    // Shift left/right by RT_RGT (low byte; >=16 gives 0).
    def("SHL16", [], [
        ...popBoth,
        "LDA RT_RGT", "BNZ RT_SHL16_zero",
        "LDA RT_RGT+1", "CPA #$10", "BNC RT_SHL16_go",
        "RT_SHL16_zero:", ...pushImm(0), "RTN",
        "RT_SHL16_go:", "STA RT_COUNT+1",
        "LDA RT_LFT", "STA RT_RES", "LDA RT_LFT+1", "STA RT_RES+1",
        "RT_SHL16_loop:", "LDA RT_COUNT+1", "BZ RT_SHL16_done",
        "REC", "LDA RT_RES+1", "ADC RT_RES+1", "STA RT_RES+1",
        "LDA RT_RES", "ADC RT_RES", "STA RT_RES",
        "LDA RT_COUNT+1", "DEA", "STA RT_COUNT+1",
        "JMP RT_SHL16_loop",
        "RT_SHL16_done:", ...pushRes,
    ]);
    def("SHR16", [], [
        ...popBoth,
        "LDA RT_RGT", "BNZ RT_SHR16_zero",
        "LDA RT_RGT+1", "CPA #$10", "BNC RT_SHR16_go",
        "RT_SHR16_zero:", ...pushImm(0), "RTN",
        "RT_SHR16_go:", "STA RT_COUNT+1",
        "LDA RT_LFT", "STA RT_RES", "LDA RT_LFT+1", "STA RT_RES+1",
        "RT_SHR16_loop:", "LDA RT_COUNT+1", "BZ RT_SHR16_done",
        "REC", "LDA RT_RES", "ROR", "STA RT_RES",
        "LDA RT_RES+1", "ROR", "STA RT_RES+1",
        "LDA RT_COUNT+1", "DEA", "STA RT_COUNT+1",
        "JMP RT_SHR16_loop",
        "RT_SHR16_done:", ...pushRes,
    ]);
    def("MUL16", [], [
        ...popBoth,
        "LDA #$00", "STA RT_RES", "STA RT_RES+1", "STA RT_COUNT+1",
        "RT_MUL16_loop:", "LDA RT_COUNT+1", "CPA #$10", "BC RT_MUL16_done",
        // if multiplier bit0 set, res += multiplicand
        "LDA RT_RGT+1", "AND #$01", "BZ RT_MUL16_skip",
        "REC", "LDA RT_RES+1", "ADC RT_LFT+1", "STA RT_RES+1",
        "LDA RT_RES", "ADC RT_LFT", "STA RT_RES",
        "RT_MUL16_skip:",
        // multiplicand <<= 1, multiplier >>= 1
        "REC", "LDA RT_LFT+1", "ADC RT_LFT+1", "STA RT_LFT+1",
        "LDA RT_LFT", "ADC RT_LFT", "STA RT_LFT",
        "REC", "LDA RT_RGT", "ROR", "STA RT_RGT",
        "LDA RT_RGT+1", "ROR", "STA RT_RGT+1",
        "LDA RT_COUNT+1", "INA", "STA RT_COUNT+1",
        "JMP RT_MUL16_loop",
        "RT_MUL16_done:", ...pushRes,
    ]);
    // Unsigned div/mod: quotient in RT_RES, remainder in
    // RT_TMP. Divisor 0: quotient $FFFF, remainder dividend
    // (the language's RISC-V-style rule).
    const divCore = (p: string): Assembly => [
        ...popBoth,
        "LDA RT_RGT", "ORA RT_RGT+1", "BNZ RT_DIV_go",
        "LDA #$FF", "STA RT_RES", "STA RT_RES+1",
        "LDA RT_LFT", "STA RT_TMP", "LDA RT_LFT+1", "STA RT_TMP+1",
        "JMP RT_DIV_done",
        `RT_${p}_go:`,
        "LDA #$00", "STA RT_RES", "STA RT_RES+1",
        "STA RT_TMP", "STA RT_TMP+1", "STA RT_COUNT+1",
        `RT_${p}_loop:`, "LDA RT_COUNT+1", "CPA #$10", "BC RT_DIV_done",
        // remainder = (remainder << 1) | dividend bit15
        "REC", "LDA RT_LFT+1", "ADC RT_LFT+1", "STA RT_LFT+1",
        "LDA RT_LFT", "ADC RT_LFT", "STA RT_LFT",
        "LDA RT_TMP+1", "ROL", "STA RT_TMP+1",
        "LDA RT_TMP", "ROL", "STA RT_TMP",
        // quotient <<= 1
        "REC", "LDA RT_RES+1", "ADC RT_RES+1", "STA RT_RES+1",
        "LDA RT_RES", "ADC RT_RES", "STA RT_RES",
        // if remainder >= divisor: remainder -= divisor, q |= 1
        "LDA RT_TMP", "CPA RT_RGT", "BNC RT_DIV_skip",
        "BNZ RT_DIV_sub",
        "LDA RT_TMP+1", "CPA RT_RGT+1", "BNC RT_DIV_skip",
        `RT_${p}_sub:`,
        "SEC", "LDA RT_TMP+1", "SBC RT_RGT+1", "STA RT_TMP+1",
        "LDA RT_TMP", "SBC RT_RGT", "STA RT_TMP",
        "LDA RT_RES+1", "ORA #$01", "STA RT_RES+1",
        `RT_${p}_skip:`,
        "LDA RT_COUNT+1", "INA", "STA RT_COUNT+1",
        "JMP RT_DIV_loop",
        `RT_${p}_done:`,
    ];
    R["DIVMOD"] = { deps: [], lines: [
        "RT_DIVMOD:", ...divCore("DIV"), "RTN",
    ] };
    def("DIV16", ["DIVMOD"], ["SJP RT_DIVMOD", ...pushRes]);
    def("MOD16", ["DIVMOD"], ["SJP RT_DIVMOD", ...pushFrom("RT_TMP")]);
    // Comparisons: CMP core sets RT_TMP+1 = 1 if left<right,
    // RT_TMP = 1 if equal.
    const cmpCore: Assembly = [
        ...popBoth,
        "LDA #$00", "STA RT_TMP", "STA RT_TMP+1",
        "LDA RT_LFT", "CPA RT_RGT", "BNC RT_CMP_less",
        "BNZ RT_CMP_done",
        "LDA RT_LFT+1", "CPA RT_RGT+1", "BNC RT_CMP_less",
        "BNZ RT_CMP_done",
        "LDA #$01", "STA RT_TMP", "JMP RT_CMP_done",
        "RT_CMP_less:", "LDA #$01", "STA RT_TMP+1",
        "RT_CMP_done:",
    ];
    R["CMP"] = { deps: [], lines: ["RT_CMP:", ...cmpCore, "RTN"] };
    const cmpPush = (expr: Assembly): Assembly =>
        ["SJP RT_CMP", ...expr];
    const pushTmpByte = (label: string): Assembly => [
        "LDA #$00", "STA YH", `LDA ${label}`, "STA YL", ...PUSH_Y,
    ];
    def("LT16", ["CMP"], cmpPush(pushTmpByte("RT_TMP+1")));
    def("EQ16", ["CMP"], cmpPush(pushTmpByte("RT_TMP")));
    def("LE16", ["CMP"], cmpPush([
        "LDA RT_TMP", "ORA RT_TMP+1", "STA YL",
        "LDA #$00", "STA YH", ...PUSH_Y,
    ]));
    def("GT16", ["CMP"], cmpPush([
        "LDA RT_TMP", "ORA RT_TMP+1", "EOR #$01", "STA YL",
        "LDA #$00", "STA YH", ...PUSH_Y,
    ]));
    def("GE16", ["CMP"], cmpPush([
        "LDA RT_TMP+1", "EOR #$01", "STA YL",
        "LDA #$00", "STA YH", ...PUSH_Y,
    ]));
    // Allocation: pop byte count, push address, zero-fill.
    def("ALLOC", [], [
        ...popTo("RT_COUNT"),
        "LDA RT_HEAP", "STA RT_RES", "LDA RT_HEAP+1", "STA RT_RES+1",
        "REC", "LDA RT_HEAP+1", "ADC RT_COUNT+1", "STA RT_HEAP+1",
        "LDA RT_HEAP", "ADC RT_COUNT", "STA RT_HEAP",
        // zero [RT_RES, RT_HEAP)
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "RT_ALLOC_loop:",
        "LDA YH", "CPA RT_HEAP", "BNC RT_ALLOC_body",
        "BNZ RT_ALLOC_done",
        "LDA YL", "CPA RT_HEAP+1", "BC RT_ALLOC_done",
        "RT_ALLOC_body:", "LDA #$00", "STA (Y)+",
        "JMP RT_ALLOC_loop",
        "RT_ALLOC_done:", ...pushRes,
    ]);
    def("ARRAY_NEW", ["MUL16", "ALLOC"], [
        // stack: len, elemsize -> alloc len*size, push addr,len
        ...popTo("RT_TMP2"), ...popTo("RT_LEN"),
        ...pushFrom("RT_LEN"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", "SJP RT_ALLOC", ...pushFrom("RT_LEN"),
    ]);
    def("ARRAY_BLOCK", ["ALLOC", "MUL16"], [
        // stack: elems..., count, elemsize. Elements are
        // contiguous words on the data stack, last on top,
        // so copy word by word in reverse element order.
        ...popTo("RT_TMP2"), ...popTo("RT_LEN"),
        ...pushFrom("RT_LEN"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", ...popTo("RT_COUNT"),
        ...pushFrom("RT_COUNT"), "SJP RT_ALLOC", ...popTo("RT_PTR"),
        // src = U+2 (top element), dst = ptr+(count-size)
        "LDX U",
        "LDA XH", "STA RT_TMP", "LDA XL", "STA RT_TMP+1",
        "REC", "LDA RT_PTR+1", "ADC RT_COUNT+1", "STA RT_RGT+1",
        "LDA RT_PTR", "ADC RT_COUNT", "STA RT_RGT",
        "SEC", "LDA RT_RGT+1", "SBC RT_TMP2+1", "STA RT_RGT+1",
        "LDA RT_RGT", "SBC RT_TMP2", "STA RT_RGT",
        "LDA RT_LEN", "STA RT_COUNT", "LDA RT_LEN+1", "STA RT_COUNT+1",
        "RT_AB_loop:", "LDA RT_COUNT", "ORA RT_COUNT+1", "BZ RT_AB_done",
        // copy elemsize bytes src -> dst
        "LDA RT_TMP", "STA XH", "LDA RT_TMP+1", "STA XL",
        "LDA RT_RGT", "STA YH", "LDA RT_RGT+1", "STA YL",
        "LDA RT_TMP2+1", "STA RT_LFT+1",
        "RT_AB_bytes:", "LDA (X)+", "STA (Y)+",
        "LDA RT_LFT+1", "DEA", "STA RT_LFT+1", "BNZ RT_AB_bytes",
        "LDA XH", "STA RT_TMP", "LDA XL", "STA RT_TMP+1",
        // dst -= elemsize
        "SEC", "LDA RT_RGT+1", "SBC RT_TMP2+1", "STA RT_RGT+1",
        "LDA RT_RGT", "SBC RT_TMP2", "STA RT_RGT",
        "SEC", "LDA RT_COUNT+1", "SBC #$01", "STA RT_COUNT+1",
        "LDA RT_COUNT", "SBC #$00", "STA RT_COUNT",
        "JMP RT_AB_loop",
        "RT_AB_done:",
        // drop element bytes: U += len*size
        ...pushFrom("RT_LEN"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", ...popTo("RT_COUNT"),
        "LDX U", "LDA RT_COUNT+1", "ADR X",
        "LDA RT_COUNT", "BZ RT_AB_nothi",
        "RT_AB_hi:", "INC XH", "DEA", "BNZ RT_AB_hi",
        "RT_AB_nothi:", "LDU X",
        ...pushFrom("RT_PTR"), ...pushFrom("RT_LEN"),
    ]);
    def("ARRAY_BLOCK_BYTE", ["ALLOC"], [
        // Compact packed Byte/Bool block: elements are
        // words on the stack (hi=0, lo=value), last on
        // top; copy each low byte in reverse order.
        // Stack: elems..., count, size=1.
        ...discardWords(1), ...popTo("RT_LEN"),
        ...pushFrom("RT_LEN"), "SJP RT_ALLOC", ...popTo("RT_PTR"),
        "REC", "LDA RT_PTR+1", "ADC RT_LEN+1", "STA RT_RGT+1",
        "LDA RT_PTR", "ADC RT_LEN", "STA RT_RGT",
        "LDA RT_LEN", "STA RT_COUNT", "LDA RT_LEN+1", "STA RT_COUNT+1",
        "RT_ABB_loop:", "LDA RT_COUNT", "ORA RT_COUNT+1", "BZ RT_ABB_done",
        ...POP_Y, "LDA YL", "STA RT_LFT+1",
        "SEC", "LDA RT_RGT+1", "SBC #$01", "STA RT_RGT+1",
        "LDA RT_RGT", "SBC #$00", "STA RT_RGT",
        "STA YH", "LDA RT_RGT+1", "STA YL",
        "LDA RT_LFT+1", "STA (Y)",
        "SEC", "LDA RT_COUNT+1", "SBC #$01", "STA RT_COUNT+1",
        "LDA RT_COUNT", "SBC #$00", "STA RT_COUNT",
        "JMP RT_ABB_loop",
        "RT_ABB_done:",
        ...pushFrom("RT_PTR"), ...pushFrom("RT_LEN"),
    ]);
    def("CHANGE_BYTE", [], [
        // addr,len,index,value,size=1, bounds trap.
        ...discardWords(1), ...popTo("RT_RES"),
        ...popTo("RT_TMP"), ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        "LDA RT_TMP", "CPA RT_LEN", "BNC RT_CB_ok",
        "BNZ RT_CB_trap",
        "LDA RT_TMP+1", "CPA RT_LEN+1", "BNC RT_CB_ok",
        "RT_CB_trap:", "HLT",
        "RT_CB_ok:",
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA RT_RES+1", "STA (Y)",
    ]);
    // at/change: stack addr,len,index,size (change: +value
    // below size). Bounds: change traps (HLT) out of range.
    def("DUP", [], [
        ...POP_Y, ...PUSH_Y, ...PUSH_Y,
    ]);
    def("AT_WORD", ["MUL16", "ADD16", "LOADW"], [
        ...popTo("RT_TMP2"), ...popTo("RT_TMP"), ...discardWords(1),
        ...pushFrom("RT_TMP"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", "SJP RT_ADD16",
        ...pushImm(0), "SJP RT_LOADW",
    ]);
    def("AT_PAIR", ["MUL16", "ADD16", "LOADW", "LOADW2", "DUP"], [
        ...popTo("RT_TMP2"), ...popTo("RT_TMP"), ...discardWords(1),
        ...pushFrom("RT_TMP"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", "SJP RT_ADD16", "SJP RT_DUP",
        ...pushImm(0), "SJP RT_LOADW",
        ...pushImm(2), "SJP RT_LOADW2",
    ]);
    def("AT_BYTE", [], [
        // addr,len,index,size=1: byte at addr+index
        ...discardWords(1),
        ...popTo("RT_TMP"), ...discardWords(1), ...popTo("RT_PTR"),
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA (Y)", "STA YL", "LDA #$00", "STA YH", ...PUSH_Y,
    ]);
    def("CHANGE_WORD", ["MUL16", "ADD16"], [
        // addr,len,index,value,size. The value waits in
        // RT_DIVIDEND: MUL16/ADD16 destroy RT_RES.
        ...popTo("RT_TMP2"), ...popTo("RT_DIVIDEND"),
        // bounds: index < len else trap
        ...POP_Y, "LDA YH", "STA RT_TMP", "LDA YL", "STA RT_TMP+1",
        ...POP_Y, "LDA YH", "STA RT_LEN", "LDA YL", "STA RT_LEN+1",
        "LDA RT_TMP", "CPA RT_LEN", "BNC RT_CW_ok",
        "BNZ RT_CW_trap",
        "LDA RT_TMP+1", "CPA RT_LEN+1", "BNC RT_CW_ok",
        "RT_CW_trap:", "HLT",
        "RT_CW_ok:",
        ...pushFrom("RT_TMP"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", ...runtimeCall("ADD16"),
        ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA RT_DIVIDEND", "STA (Y)+", "LDA RT_DIVIDEND+1", "STA (Y)",
    ]);
    def("CHANGE_PAIR", ["MUL16", "ADD16"], [
        // Pair value waits in RT_DIVIDEND/RT_DIGCOUNT:
        // MUL16/ADD16 destroy RT_RES and RT_LFT.
        ...popTo("RT_TMP2"),
        ...popTo("RT_DIGCOUNT"), ...popTo("RT_DIVIDEND"),
        ...POP_Y, "LDA YH", "STA RT_TMP", "LDA YL", "STA RT_TMP+1",
        ...POP_Y, "LDA YH", "STA RT_LEN", "LDA YL", "STA RT_LEN+1",
        "LDA RT_TMP", "CPA RT_LEN", "BNC RT_CP_ok",
        "BNZ RT_CP_trap",
        "LDA RT_TMP+1", "CPA RT_LEN+1", "BNC RT_CP_ok",
        "RT_CP_trap:", "HLT",
        "RT_CP_ok:",
        ...pushFrom("RT_TMP"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", ...runtimeCall("ADD16"),
        ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA RT_DIVIDEND", "STA (Y)+", "LDA RT_DIVIDEND+1", "STA (Y)+",
        "LDA RT_DIGCOUNT", "STA (Y)+", "LDA RT_DIGCOUNT+1", "STA (Y)",
    ]);
    // LOADW: stack addr,offset -> word at addr+offset.
    // LOADW2: stack value,addr?,offset form used by pair
    // loads: the address word is below the first value.
    def("LOADW", ["ADD16"], [
        "SJP RT_ADD16", ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA (Y)+", "STA RT_RES", "LDA (Y)", "STA RT_RES+1",
        ...pushRes,
    ]);
    def("LOADW2", [], [
        // stack: addr, first, offset -> addr stays? The
        // caller pushed addr, loaded first (consuming a
        // copy), so stack is addr, first, offset.
        ...popTo("RT_TMP"), ...popTo("RT_RES"), ...popTo("RT_PTR"),
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA (Y)+", "STA RT_LFT", "LDA (Y)", "STA RT_LFT+1",
        ...pushRes, ...pushFrom("RT_LFT"),
    ]);
    // STOREF: stack record,value,offset -> record.
    // STOREF2: stack record,addr,len,offset -> record.
    def("STOREF", [], [
        ...popTo("RT_TMP"), ...popTo("RT_RES"), ...popTo("RT_PTR"),
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA RT_RES", "STA (Y)+", "LDA RT_RES+1", "STA (Y)",
        ...pushFrom("RT_PTR"),
    ]);
    def("STOREF2", [], [
        ...popTo("RT_TMP"), ...popTo("RT_RES"), ...popTo("RT_LFT"),
        ...popTo("RT_PTR"),
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA RT_LFT", "STA (Y)+", "LDA RT_LFT+1", "STA (Y)+",
        "LDA RT_RES", "STA (Y)+", "LDA RT_RES+1", "STA (Y)",
        ...pushFrom("RT_PTR"),
    ]);
    def("FOREACH_INIT", ["MUL16", "ADD16"], [
        // stack addr,len,size,state
        ...popTo("RT_PTR"), ...popTo("RT_TMP2"),
        ...popTo("RT_LEN"), ...popTo("RT_RES"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA RT_RES", "STA (Y)+", "LDA RT_RES+1", "STA (Y)+",
        "LDA #$00", "STA (Y)+", "STA (Y)+", "STA (Y)+", "STA (Y)",
        ...pushFrom("RT_RES"), ...pushFrom("RT_LEN"),
        ...pushFrom("RT_TMP2"), "SJP RT_MUL16", "SJP RT_ADD16",
        ...popTo("RT_RES"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "INC Y", "INC Y",
        "LDA RT_RES", "STA (Y)+", "LDA RT_RES+1", "STA (Y)",
    ]);
    def("FOREACH_NEXT", ["ADD16"], [
        // stack state,size: cursor += size, index += 1
        ...popTo("RT_TMP2"), ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "SJP RT_LOADSLOT", ...pushFrom("RT_TMP2"), "SJP RT_ADD16",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "SJP RT_POPTO",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "INC Y", "INC Y", "INC Y", "INC Y",
        "SJP RT_LOADSLOT", ...pushImm(1), "SJP RT_ADD16",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "INC Y", "INC Y", "INC Y", "INC Y",
        "SJP RT_POPTO",
    ]);
    def("POKE", [], [
        ...popTo("RT_RES"), ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA RT_RES+1", "STA (Y)",
    ]);
    def("PEEK", [], [
        ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA (Y)", "STA YL", "LDA #$00", "STA YH", ...PUSH_Y,
    ]);
    def("ALLOC1", ["ALLOC"], [
        ...pushImm(1), "SJP RT_ALLOC",
    ]);
    def("CHAR_STR", ["ALLOC"], [
        // stack addr -> fresh 1-char string pair
        ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA (Y)", "STA RT_TMP+1",
        ...pushImm(1), "SJP RT_ALLOC", ...popTo("RT_RES"),
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA RT_TMP+1", "STA (Y)",
        ...pushRes, ...pushImm(1),
    ]);
    def("STR_AT", ["ADD16", "CHAR_STR"], [
        // addr,len,index -> 1-char string
        ...popTo("RT_TMP"), ...discardWords(1),
        ...pushFrom("RT_TMP"), "SJP RT_ADD16", "SJP RT_CHAR_STR",
    ]);
    def("STRJOIN", ["ALLOC"], [
        // laddr,llen,raddr,rlen -> fresh pair
        ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        ...popTo("RT_TMP2"), ...popTo("RT_LFT"),
        "REC", "LDA RT_TMP2+1", "ADC RT_LEN+1", "STA RT_COUNT+1",
        "LDA RT_TMP2", "ADC RT_LEN", "STA RT_COUNT",
        ...pushFrom("RT_COUNT"), "SJP RT_ALLOC", ...popTo("RT_RES"),
        // copy left
        "LDA RT_LFT", "STA RT_TMP", "LDA RT_LFT+1", "STA RT_TMP+1",
        "LDA RT_RES", "STA RT_RGT", "LDA RT_RES+1", "STA RT_RGT+1",
        "LDA RT_TMP2", "STA RT_COUNT", "LDA RT_TMP2+1", "STA RT_COUNT+1",
        "SJP RT_COPY",
        // copy right after left
        "LDA RT_PTR", "STA RT_TMP", "LDA RT_PTR+1", "STA RT_TMP+1",
        "REC", "LDA RT_RES+1", "ADC RT_TMP2+1", "STA RT_RGT+1",
        "LDA RT_RES", "ADC RT_TMP2", "STA RT_RGT",
        "LDA RT_LEN", "STA RT_COUNT", "LDA RT_LEN+1", "STA RT_COUNT+1",
        "SJP RT_COPY",
        ...pushRes,
        "REC", "LDA RT_TMP2+1", "ADC RT_LEN+1", "STA YL",
        "LDA RT_TMP2", "ADC RT_LEN", "STA YH", ...PUSH_Y,
    ]);
    // COPY: RT_TMP src, RT_RGT dst, RT_COUNT bytes.
    R["COPY"] = { deps: [], lines: [
        "RT_COPY:",
        "RT_COPY_loop:", "LDA RT_COUNT", "ORA RT_COUNT+1", "BZ RT_COPY_done",
        "LDA RT_TMP", "STA YH", "LDA RT_TMP+1", "STA YL",
        "LDA (Y)", "STA RT_LFT+1",
        "LDA RT_RGT", "STA YH", "LDA RT_RGT+1", "STA YL",
        "LDA RT_LFT+1", "STA (Y)",
        "LDA RT_TMP+1", "INA", "STA RT_TMP+1", "BNZ RT_COPY_a",
        "LDA RT_TMP", "INA", "STA RT_TMP",
        "RT_COPY_a:", "LDA RT_RGT+1", "INA", "STA RT_RGT+1",
        "BNZ RT_COPY_b", "LDA RT_RGT", "INA", "STA RT_RGT",
        "RT_COPY_b:",
        "SEC", "LDA RT_COUNT+1", "SBC #$01", "STA RT_COUNT+1",
        "LDA RT_COUNT", "SBC #$00", "STA RT_COUNT",
        "JMP RT_COPY_loop",
        "RT_COPY_done:", "RTN",
    ] };
    if (usedRuntime.has("STRJOIN")) usedRuntime.add("COPY");

    // LCD clear + emit + print routines are appended by
    // lcdRuntimeAsm below (font/table data included).
    lcdRuntime(R, def);

    // Dependency closure.
    let changed = true;
    while (changed) {
        changed = false;
        for (const name of [...usedRuntime]) {
            for (const dep of R[name]?.deps ?? []) {
                if (!usedRuntime.has(dep)) {
                    usedRuntime.add(dep);
                    changed = true;
                }
            }
        }
    }
    const lines: Assembly = ["; --- runtime (only used routines) ---"];
    for (const name of Object.keys(R)) {
        if (usedRuntime.has(name)) lines.push(...R[name].lines);
    }
    if (usedRuntime.has("EMIT") && !compact) {
        // Compact EMIT draws with the ROM font: no font
        // table, no bit masks in the image at all.
        lines.push(...dbLines("RT_FONT", fontBytes()));
        lines.push("RT_BITMASK:", "DB 2,4,8,1,2,32,64,128,16,32");
        lines.push("RT_ROWMASK:", "DB 1,2,4,8,16");
    }
    return lines;
}

// LCD/print runtime. Scratch: RT_CH char, RT_COL glyph
// column, RT_ROW glyph row, RT_GLYPH 3 glyph bytes,
// RT_XPIX pixel column. PRINT_STR keeps ptr/len in
// RT_PTR/RT_LEN, which EMIT does not touch.
function lcdRuntime(
    _R: Record<string, { deps: string[], lines: Assembly }>,
    def: (name: string, deps: string[], lines: Assembly) => void,
): void {
    def("LCD_CLEAR", [], compact ? [
        // ROM LCD_CLR (VEJ $FFF2, one byte): clears both
        // pages, annunciators preserved, X/Y preserved,
        // U destroyed so preserve the data stack.
        "PSH U", "VEJ $FFF2", "POP U",
        "LDA #$00", "STA RT_CURSOR+1", "STA $7875",
    ] : [
        "LD YH,#$70", "LD YL,#$00", "LD XH,#$00", "LD XL,#$4E",
        "RT_LCD_CLEAR_a:", "LDA #$00", "STA (Y)+",
        "DEC X", "LDA XH", "BNZ RT_LCD_CLEAR_a", "LDA XL", "BNZ RT_LCD_CLEAR_a",
        "LD YH,#$71", "LD YL,#$00", "LD XH,#$00", "LD XL,#$4E",
        "RT_LCD_CLEAR_b:", "LDA #$00", "STA (Y)+",
        "DEC X", "LDA XH", "BNZ RT_LCD_CLEAR_b", "LDA XL", "BNZ RT_LCD_CLEAR_b",
        "LDA #$00", "STA RT_CURSOR+1",
    ]);
    if (compact) {
        // ROM CHAR_OUT ($ED4D) with the ROM 5x7 font:
        // true lowercase, full 26 cells. Our cursor
        // count keeps the language semantics (newline
        // clears, wrap clears); CURSOR_PTR ($7875) is
        // the ROM's pixel column, kept in step. Codes
        // >= $80 become space (katakana font depends
        // on BASIC state). CHAR_OUT destroys U and
        // returns with interrupts on: preserve U, RIE
        // immediately after.
        def("EMIT", ["LCD_CLEAR"], [
            ...popTo("RT_CH"),
            "LDA RT_CH+1", "CPA #$0A", "BZ RT_EMIT_clear",
            "LDA RT_CURSOR+1", "CPA #$1A", "BNC RT_EMIT_go",
            "RT_EMIT_clear:", "SJP RT_LCD_CLEAR",
            "LDA RT_CH+1", "CPA #$0A", "BZ RT_EMIT_done",
            "RT_EMIT_go:",
            "LDA RT_CH+1", "CPA #$80", "BNC RT_EMIT_out",
            "LDA #$20",
            "RT_EMIT_out:", "STA RT_CH+1",
            "PSH U", "LDA RT_CH+1", "SJP $ED4D", "RIE", "POP U",
            "LDA RT_CURSOR+1", "INA", "STA RT_CURSOR+1",
            "RT_EMIT_done:",
        ]);
    }
    def(compact ? "EMIT_OWN" : "EMIT", ["LCD_CLEAR"], [
        ...popTo("RT_CH"),
        "LDA RT_CH+1", "CPA #$0A", "BZ RT_EMIT_clear",
        "LDA RT_CURSOR+1", "CPA #$1A", "BNC RT_EMIT_go",
        "RT_EMIT_clear:", "SJP RT_LCD_CLEAR",
        "LDA RT_CH+1", "CPA #$0A", "BZ RT_EMIT_done",
        "RT_EMIT_go:",
        // fold lowercase to uppercase
        "LDA RT_CH+1", "CPA #$61", "BNC RT_EMIT_find",
        "CPA #$7B", "BC RT_EMIT_find",
        "SEC", "SBC #$20", "STA RT_CH+1",
        "RT_EMIT_find:",
        "LDA RT_CH+1", "CPA #$20", "BNC RT_EMIT_space",
        "CPA #$60", "BC RT_EMIT_space",
        "SEC", "SBC #$20", "STA RT_COUNT+1", "JMP RT_EMIT_found",
        "RT_EMIT_space:", "LDA #$00", "STA RT_COUNT+1",
        "RT_EMIT_found:",
        // Glyph: normal mode 3 column bytes at
        // RT_FONT+index*3; compact 15 packed bits in
        // 2 bytes at RT_FONT+index*2, shifted right by
        // 5 after each column drawn.
        ...(compact ? [
            `LD XH,#RT_FONT>>8`, `LD XL,#RT_FONT&255`,
            "REC", "LDA RT_COUNT+1", "ADC RT_COUNT+1",
            "ADR X",
            "LDA (X)+", "STA RT_GLYPH", "LDA (X)", "STA RT_GLYPH+1",
        ] : [
            `LD XH,#RT_FONT>>8`, `LD XL,#RT_FONT&255`,
            "REC", "LDA RT_COUNT+1", "ADC RT_COUNT+1", "ADC RT_COUNT+1",
            "ADR X",
            "LDA (X)+", "STA RT_GLYPH", "LDA (X)+", "STA RT_GLYPH+1",
            "LDA (X)", "STA RT_GLYPH+2",
        ]),
        // draw columns 0..2 at pixel x = cursor*6+1+col
        "LDA #$00", "STA RT_COL+1",
        "RT_EMIT_col:",
        "REC", "LDA RT_CURSOR+1", "ADC RT_CURSOR+1", "ADC RT_CURSOR+1",
        "ADC RT_CURSOR+1", "ADC RT_CURSOR+1", "ADC RT_CURSOR+1",
        "ADC #$01", "ADC RT_COL+1", "STA RT_XPIX+1",
        "LDA #$00", "STA RT_ROW+1",
        "RT_EMIT_row:",
        // Glyph byte for this column (compact: the low
        // 5 bits of the packed word), bit for this row.
        ...(compact ? [
            "LDA RT_GLYPH", "STA RT_TMP2+1",
        ] : [
            `LD XH,#RT_GLYPH>>8`, `LD XL,#RT_GLYPH&255`,
            "LDA RT_COL+1", "ADR X", "LDA (X)", "STA RT_TMP2+1",
        ]),
        `LD XH,#RT_ROWMASK>>8`, `LD XL,#RT_ROWMASK&255`,
        "LDA RT_ROW+1", "ADR X", "LDA (X)",
        "AND RT_TMP2+1", "BZ RT_EMIT_next",
        // LCD address: local = xpix mod 39, page toggles
        "LDA #$00", "STA RT_TMP",
        "LDA RT_XPIX+1", "STA RT_TMP+1",
        "RT_EMIT_seg:", "LDA RT_TMP+1", "CPA #$27", "BNC RT_EMIT_addr",
        "SEC", "SBC #$27", "STA RT_TMP+1",
        "LDA RT_TMP", "EOR #$01", "STA RT_TMP",
        "JMP RT_EMIT_seg",
        "RT_EMIT_addr:",
        "REC", "LDA RT_TMP+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_ROW+1", "CPA #$03", "BNC RT_EMIT_even",
        "INC YL",
        "RT_EMIT_even:",
        "LD YH,#$70",
        "LDA RT_TMP", "BZ RT_EMIT_page0",
        "INC YH",
        "RT_EMIT_page0:",
        `LD XH,#RT_BITMASK>>8`, `LD XL,#RT_BITMASK&255`,
        "LDA RT_ROW+1", "STA RT_TMP+1",
        "LDA RT_XPIX+1", "CPA #$4E", "BNC RT_EMIT_bit",
        "REC", "LDA RT_TMP+1", "ADC #$05", "STA RT_TMP+1",
        "RT_EMIT_bit:", "LDA RT_TMP+1", "ADR X",
        "LDA (X)", "ORA (Y)", "STA (Y)",
        "RT_EMIT_next:",
        "LDA RT_ROW+1", "INA", "STA RT_ROW+1",
        "CPA #$05", "BNC RT_EMIT_row",
        ...(compact ? [
            // packed glyph >>= 5 for the next column
            "LDA #$05", "STA RT_ROW+1",
            "RT_EMIT_shift:", "REC",
            "LDA RT_GLYPH+1", "ROR", "STA RT_GLYPH+1",
            "LDA RT_GLYPH", "ROR", "STA RT_GLYPH",
            "LDA RT_ROW+1", "DEA", "STA RT_ROW+1",
            "BNZ RT_EMIT_shift",
        ] : []),
        "LDA RT_COL+1", "INA", "STA RT_COL+1",
        "CPA #$03", "BNC RT_EMIT_col",
        "LDA RT_CURSOR+1", "INA", "STA RT_CURSOR+1",
        "RT_EMIT_done:",
    ]);
    def("PRINT_STR", ["EMIT"], [
        ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        "RT_PS_loop:", "LDA RT_LEN", "ORA RT_LEN+1", "BZ RT_PS_done",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA (Y)", "STA YL", "LDA #$00", "STA YH", ...PUSH_Y,
        "SJP RT_EMIT",
        "LDA RT_PTR+1", "INA", "STA RT_PTR+1", "BNZ RT_PS_a",
        "LDA RT_PTR", "INA", "STA RT_PTR",
        "RT_PS_a:",
        "SEC", "LDA RT_LEN+1", "SBC #$01", "STA RT_LEN+1",
        "LDA RT_LEN", "SBC #$00", "STA RT_LEN",
        "JMP RT_PS_loop",
        "RT_PS_done:",
    ]);
    if (compact) {
        // ROM CONV_UREG (VEJ $FF10, format byte $40
        // inline: unsigned ASCII) into the BASIC out
        // buffer at $7B60, then PRINT_STR over it.
        // No allocation, no division code of ours.
        // CONV destroys U/X/A and AR-X scratch; Y ends
        // past the text, so length is YL-$60.
        def("PRINT_NUM", ["PRINT_STR"], [
            ...popTo("RT_TMP"),
            "PSH U",
            "LDA RT_TMP", "STA UH", "LDA RT_TMP+1", "STA UL",
            "LD YH,#$7B", "LD YL,#$60",
            "VEJ $FF10", "DB $40",
            "LDA YL", "SEC", "SBC #$60", "STA RT_TMP+1",
            "POP U",
            ...pushImm(0x7b60),
            "LDA #$00", "STA YH", "LDA RT_TMP+1", "STA YL",
            ...PUSH_Y,
            "SJP RT_PRINT_STR",
        ]);
    } else {
        def("PRINT_NUM", ["NUM2STR", "PRINT_STR"], [
            "SJP RT_NUM2STR", "SJP RT_PRINT_STR",
        ]);
    }
    def("PRINT_BOOL", ["PRINT_STR"], [
        ...popTo("RT_TMP"),
        "LDA RT_TMP", "ORA RT_TMP+1", "BZ RT_PB_false",
        ...pushLabel("RT_TRUE"), ...pushImm(4), "SJP RT_PRINT_STR", "RTN",
        "RT_PB_false:",
        ...pushLabel("RT_FALSE"), ...pushImm(5), "SJP RT_PRINT_STR",
    ]);
    def("NUM2STR", ["DIV16", "MOD16", "ALLOC"], [
        ...popTo("RT_DIVIDEND"),
        "LDA RT_DIVIDEND", "ORA RT_DIVIDEND+1", "BNZ RT_NS_go",
        ...pushImm(1), "SJP RT_ALLOC", ...popTo("RT_RES"),
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA #$30", "STA (Y)",
        ...pushFrom("RT_RES"), ...pushImm(1), "RTN",
        "RT_NS_go:", "LDA #$00", "STA RT_DIGCOUNT+1",
        "RT_NS_loop:", "LDA RT_DIVIDEND", "ORA RT_DIVIDEND+1", "BZ RT_NS_alloc",
        ...pushFrom("RT_DIVIDEND"), ...pushImm(10), "SJP RT_MOD16",
        ...popTo("RT_RES"),
        "REC", "LDA RT_RES+1", "ADC #$30",
        `LD XH,#RT_DIGITS>>8`, `LD XL,#RT_DIGITS&255`,
        "STA RT_LFT+1", "LDA RT_DIGCOUNT+1", "ADR X",
        "LDA RT_LFT+1", "STA (X)",
        "LDA RT_DIGCOUNT+1", "INA", "STA RT_DIGCOUNT+1",
        ...pushFrom("RT_DIVIDEND"), ...pushImm(10), "SJP RT_DIV16",
        ...popTo("RT_DIVIDEND"),
        "JMP RT_NS_loop",
        "RT_NS_alloc:",
        "LDA #$00", "STA YH", "LDA RT_DIGCOUNT+1", "STA YL", ...PUSH_Y,
        "SJP RT_ALLOC", ...popTo("RT_RES"),
        "LDA #$00", "STA RT_TMP2+1",
        "RT_NS_copy:", "LDA RT_TMP2+1", "CPA RT_DIGCOUNT+1", "BC RT_NS_done",
        // src digit = RT_DIGITS[count-1-i]
        "LDA RT_DIGCOUNT+1", "DEA", "SEC", "SBC RT_TMP2+1",
        `LD XH,#RT_DIGITS>>8`, `LD XL,#RT_DIGITS&255`,
        "ADR X", "LDA (X)", "STA RT_LFT+1",
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA RT_TMP2+1", "ADR Y",
        "LDA RT_LFT+1", "STA (Y)",
        "LDA RT_TMP2+1", "INA", "STA RT_TMP2+1",
        "JMP RT_NS_copy",
        "RT_NS_done:", ...pushFrom("RT_RES"),
        "LDA #$00", "STA YH", "LDA RT_DIGCOUNT+1", "STA YL", ...PUSH_Y,
    ]);
    def("BOOL2STR", ["ALLOC"], [
        ...popTo("RT_TMP"),
        "LDA RT_TMP", "ORA RT_TMP+1", "BZ RT_BS_false",
        ...pushImm(4), "SJP RT_ALLOC", ...popTo("RT_RES"),
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA #$74", "STA (Y)+", "LDA #$72", "STA (Y)+",
        "LDA #$75", "STA (Y)+", "LDA #$65", "STA (Y)",
        ...pushFrom("RT_RES"), ...pushImm(4), "RTN",
        "RT_BS_false:",
        ...pushImm(5), "SJP RT_ALLOC", ...popTo("RT_RES"),
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA #$66", "STA (Y)+", "LDA #$61", "STA (Y)+",
        "LDA #$6C", "STA (Y)+", "LDA #$73", "STA (Y)+",
        "LDA #$65", "STA (Y)",
        ...pushFrom("RT_RES"), ...pushImm(5),
    ]);
    def("ERROR", ["PRINT_STR"], [
        "SJP RT_PRINT_STR", "HLT",
    ]);
}

// --- program -------------------------------------------------

export function compileSharp(prog: Token, options: SharpOptions): Assembly {
    labelIndex = 0;
    stringIndex = 0;
    strings = [];
    romTables = [];
    slotLabels = new Map();
    slotSizes = new Map();
    extraSlots = [];
    sigLabels = new Map();
    reachable = new Set();
    usedRuntime = new Set();
    functionStack = [];
    origin = options.origin;
    compact = options.compact;
    romRevision = sharpRomRevision(options.romRevision);

    markReachable(prog);
    const body = compileBlock(prog);
    const functions: Assembly = [];
    for (const signature of reachable) {
        functions.push(...compileFunction(signature));
    }
    // Runtime after functions: usedRuntime is complete now.
    const runtime = runtimeAsm();

    const lines: Assembly = [
        `; Cazzillo Sharp PC-1500 (LH5801), origin $${
            origin.toString(16).toUpperCase()}, RAM budget ${
            options.ramBytes} bytes`,
        `ORG $${origin.toString(16).toUpperCase()}`,
        "SHARP_ENTRY:",
        "RIE ; ROM timer handler would clobber the data stack",
        "POP X ; caller return address",
        "LDS #$40BE ; hardware stack below the origin",
        "PSH X",
        "LD UH,#$40", "LD UL,#$FE ; data stack top, below the origin",
        "LD YH,#SHARP_HEAP>>8", "LD YL,#SHARP_HEAP&255",
        "LDA YH", "STA RT_HEAP", "LDA YL", "STA RT_HEAP+1",
        "LDA #$00", "STA RT_CURSOR+1",
        ...(compact && usedRuntime.has("EMIT") ? [
            // ROM display state: cursor blink off, so
            // BASIC's blinking cursor cannot redraw over
            // our text after return. KATAFLAGS needs no
            // init: compact EMIT clamps codes to < $80,
            // and LCD_CLEAR homes CURSOR_PTR.
            "LDA #$00", "STA $787C",
        ] : []),
        ...(usedRuntime.has("EMIT") ? ["SJP RT_LCD_CLEAR"] : []),
        ...body,
        "SIE",
        "RTN",
        ...functions,
        ...runtime,
    ];
    for (const s of strings) {
        lines.push(`${s.label}:`,
            "DB " + [...s.text].map(c =>
                "$" + (c.charCodeAt(0) & 0xff).toString(16)
                    .toUpperCase().padStart(2, "0")).join(","));
    }
    for (const table of romTables) {
        lines.push(...dbLines(table.label, table.bytes));
    }
    if (usedRuntime.has("PRINT_BOOL")) {
        lines.push("RT_TRUE:", 'DB "TRUE"', "RT_FALSE:", 'DB "FALSE"');
    }
    lines.push("; --- slots and scratch (counted in the budget) ---");
    for (const [label, size] of slotSizes) {
        lines.push(`${label}: DS ${size}`);
    }
    for (const slot of extraSlots) {
        lines.push(`${slot.label}: DS ${slot.size}`);
    }
    for (const name of RT_SCRATCH) lines.push(`${name}: DS 2`);
    lines.push("RT_POPDEST: DS 2", "RT_LOADTMP: DS 2", "RT_DIVIDEND: DS 2", "RT_DIGCOUNT: DS 2");
    lines.push("RT_CH: DS 2", "RT_COL: DS 2", "RT_ROW: DS 2",
        "RT_GLYPH: DS 3", "RT_XPIX: DS 2", "RT_DIGITS: DS 6");
    lines.push("SHARP_HEAP:");
    lines.push("END");
    return expandBranches(lines);
}

// LH5801 conditional branches reach only +-255 bytes.
// Assemble, find the branches whose target is out of
// range, expand just those to inverted-branch over JMP,
// and repeat (expansion shifts addresses). User blocks
// and runtime routines then have no size limit, and
// short branches stay short.
function expandBranches(lines: Assembly): Assembly {
    const inverse: Record<string, string> = {
        BZ: "BNZ", BNZ: "BZ", BC: "BNC", BNC: "BC",
        BH: "BNH", BNH: "BH", BV: "BNV", BNV: "BV",
    };
    let current = lines;
    for (let round = 0; round < 8; round++) {
        let result;
        try {
            result = assembleLh(current.join("\n"), origin,
                { allowFarBranches: true });
        } catch {
            return current; // the pipeline reports the error
        }
        const addrByLine = new Map<number, number>();
        for (const entry of result.listing) {
            addrByLine.set(entry.line, entry.addr);
        }
        const out: Assembly = [];
        let expanded = 0;
        current.forEach((line, i) => {
            const m = line.trim().match(
                /^(BZ|BNZ|BC|BNC|BH|BNH|BV|BNV)\s+(\S+)$/);
            const addr = addrByLine.get(i + 1);
            const target = m ? result.symbols.get(m[2]) : undefined;
            if (m === null || addr === undefined || target === undefined
                || Math.abs(target - (addr + 2)) <= 255) {
                out.push(line);
                return;
            }
            const skip = `br_skip_${round}_${expanded++}`;
            out.push(`${inverse[m[1]]} ${skip}`, `JMP ${m[2]}`, `${skip}:`);
        });
        if (expanded === 0) return current;
        current = out;
    }
    return current;
}
