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
//     call, the 6502 stage-1 mechanism; a self call in
//     tail position jumps back to the entry instead
//     (stage 4), reusing the activation.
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
//     Arrays and records live there; Byte/SByte/Bool
//     array elements are packed bytes in both modes.
//   - Runtime routines are emitted only when used
//     (arithmetic, print, LCD, allocation), each a
//     labelled block after the user code. Print is the
//     ROM CHAR_OUT 5x7 font in both modes (measured
//     smaller and several times faster than drawing
//     our own glyphs, with true lowercase as the
//     simulator prints); a newline clears the line
//     (there is only one). The old 3x5 font survives
//     only as the explicit opt-in library
//     lib/sharp-font3x5.cazz, DCE'd to zero unused.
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
    bitwiseOperandTypes, exit, foreachBinderDef, getReturnTypeOfAWord,
    getWordDefinition, humanReadableType, isArrayLikeType,
    isSignedType, logError, loopBodyHasAnyJump, loopBodyHasJump, nakedDefinitionOf, numericOperandTypes,
    parseLiteralBigInt, printModeOf, promoteNumeric, romArrayBytes,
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
    "long", "sbyte", "snumber", "slong", "2long", "s2long", "record",
]);

// Stack/slot bytes of a scalar: every value is big-endian
// bytes contiguous on the data stack (least significant
// byte on top) and in its slot. Byte/Bool/SByte/SNumber/
// Number/addr are one word (SByte sign-extended in its
// word), Long/SLong two, 2Long/S2Long four.
function scalarBytes(type: ValueType | undefined): number {
    // A derived type has its base scalar's representation.
    if (Array.isArray(type) && type[0] === "derived") {
        return scalarBytes(type[2]);
    }
    if (type === "long" || type === "slong") return 4;
    if (type === "2long" || type === "s2long") return 8;
    return 2;
}
function isWide(type: ValueType | undefined): boolean {
    return scalarBytes(type) > 2;
}

function isPair(type: ValueType | undefined): boolean {
    return type === "string"
        || (Array.isArray(type)
            && (type[0] === "array" || type[0] === "romarray"
                || type[0] === "word"));
}

// Element size in an array: Byte/SByte/Bool elements
// are packed to one byte in both modes (the x86 packed
// layout; rom-array tables always are). SByte sign-
// extends on load, its stored byte is the low byte.
function elemSize(type: ValueType | undefined): number {
    if (Array.isArray(type) && type[0] === "derived") {
        return elemSize(type[2]);
    }
    if (type === "byte" || type === "sbyte" || type === "bool") return 1;
    return wordsOf(type) * 2;
}

function wordsOf(type: ValueType | undefined): number {
    if (type === "void" || type === "never" || type === undefined) return 0;
    if (isPair(type)) return 2;
    return scalarBytes(type) / 2;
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
                `type ${humanReadableType(type)} is not supported on the Sharp PC-1500 yet`);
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
// Routine heads runtimeAsm actually emitted, so the
// single-site inliner can tell a routine head from
// an internal RT_ label inside a body.
let runtimeHeads = new Set<string>();
let functionStack: { signature: FunctionSignature, endLabel: string }[] = [];
// Loop jump frames for loop-exit / loop-next: the
// innermost loop being emitted owns the labels.
let loopJumpFrames: { exit: string, next: string, step?: string }[] = [];
let origin = SHARP_DEFAULT_ORIGIN;
let heapLimit = SHARP_DEFAULT_ORIGIN + SHARP_DEFAULT_RAM;
let compact = false;
let romRevision: SharpRomRevision | undefined;
let arrayBlockCount = 0;
// Counted-loop counter resident in X (see
// compileCountedWhile): loadVar of this definition
// reads X instead of its slot while the loop body
// compiles. Null outside such a loop.
let registerVar: VarDefinitionValue | null = null;
// Derived cursors inside a counted loop (see
// compileCountedWhile): peek/poke/at/change sites
// whose address is affine in the counter compile
// through a dedicated cursor cell instead of
// recomputing the 16-bit address every iteration.
type CursorSite = {
    cell: string,
    step: number,
    kind: "peekpoke" | "array",
    elemSize: number,
    elemType: ValueType,
    remaining: string | null,
    // Stride loops test the register counter against
    // the length slot at the change site instead of a
    // remaining count: a variable step can jump the
    // remaining count past zero into wrap territory,
    // while X < len is the plain trap exactly.
    lenSlot: string | null,
    // Bounds proven at compile time: the array's
    // length is a known literal at least the counted
    // limit, so counter < limit <= len at every
    // change site and the trap test is dead.
    boundsProven: boolean,
    yOffset: number,
    // Peek/poke sites a whole page apart (the two
    // display areas) share one cursor cell; YH
    // walks by this many pages at the site.
    yHighOffset: number,
};
let cursorSites = new Map<Token, CursorSite>();
// Arrays whose length is a compile-time literal: a
// top-level `'flags array 500 Byte` (or array block)
// never reassigned anywhere in the program or a
// reachable body, with no computed-address poke or
// set_arrow that could rewrite its length slot.
// Registered as the top-level statements compile, in
// execution order, so a loop above the definition
// never sees the proof. Cleared before function
// bodies compile (their call time is unknown).
let knownArrayLen = new Map<VarDefinitionValue, number>();
let unsafeArrayDefs = new Set<VarDefinitionValue>();
let pokeUnsafe = false;
let statementDepth = 0;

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
    const at = offset === 0 ? label : `${label}+${offset}`;
    return [
        `LD YH,#${at}>>8`, `LD YL,#${at}&255`,
        "SJP RT_LOADSLOT",
    ];
}

function storeSlotAt(label: string, offset = 0): Assembly {
    if (compact) {
        usedRuntime.add("POPTOI");
        return ["SJP RT_POPTOI",
            offset === 0 ? `DW ${label}` : `DW ${label}+${offset}`];
    }
    usedRuntime.add("STORESLOT");
    const at = offset === 0 ? label : `${label}+${offset}`;
    return [
        `LD YH,#${at}>>8`, `LD YL,#${at}&255`,
        "SJP RT_STORESLOT",
    ];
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
    if (type === "sbyte") return runtimeCall("SEXT8");
    return [];
}

// Constant-count shift of the stack-top value in
// place. n is the semantic byte width (1 for Byte/
// SByte, whose stack word keeps the value in its low
// byte; 2/4/8 otherwise). A literal count must not
// drag in the generic SATCOUNT + WSHL/WSHR machinery:
// compact mode calls one small shared routine per
// (kind, width, count), speed mode inlines the same
// body. Byte shifts by 4 are the LH5801 nibble swap
// (AEX) plus a mask; wider counts decompose into a
// byte move plus unrolled bit shifts. Semantics are
// the language rule: wrap modulo 2^width, arithmetic
// shr for signed types, count at/past the width is 0
// (the caller emits the zero body for that case).
function shiftStackBody(
    kind: "shl" | "shr", n: number, count: number,
    signed: boolean, prefix: string,
): Assembly {
    const lines: Assembly = [];
    let at = 0;
    const moveTo = (offset: number) => {
        while (at < offset) { lines.push("INC U"); at++; }
        while (at > offset) { lines.push("DEC U"); at--; }
    };
    if (n === 1) {
        // The byte rides in A: SHL/SHR are the logical
        // one-byte shifts, AEX covers the nibble at
        // count 4 and the counts past it. The old
        // memory form paid REC/LDA/ROR/STA per bit
        // (shr 6 was 26 bytes, this is 9).
        moveTo(1);
        lines.push("LDA (U)");
        if (kind === "shr" && signed && count !== 4) {
            if (count === 1) {
                lines.push("CPA #$80", `BC ${prefix}_neg`,
                    "REC", `BRA ${prefix}_shift`,
                    `${prefix}_neg:`, "SEC",
                    `${prefix}_shift:`, "ROR");
            } else {
                // Sign test on the original byte, then
                // the logical shift and the fill mask.
                const fill = (0xff << (8 - count)) & 0xff;
                const logical: Assembly = count < 4
                    ? Array.from({ length: count }, () => "SHR")
                    : ["AEX", "AND #$0F",
                        ...Array.from(
                            { length: count - 4 }, () => "SHR")];
                lines.push("CPA #$80", `BNC ${prefix}_pos`,
                    ...logical,
                    `ORA #$${fill.toString(16).toUpperCase()
                        .padStart(2, "0")}`,
                    `BRA ${prefix}_done`,
                    `${prefix}_pos:`, ...logical,
                    `${prefix}_done:`);
            }
        } else if (count < 4) {
            for (let i = 0; i < count; i++) {
                lines.push(kind === "shl" ? "SHL" : "SHR");
            }
        } else {
            lines.push("AEX",
                kind === "shl" ? "AND #$F0" : "AND #$0F");
            if (kind === "shr" && signed) {
                lines.push("CPA #$08",
                    `BNC ${prefix}_done`, "ORA #$F0",
                    `${prefix}_done:`);
            }
            for (let i = 4; i < count; i++) {
                lines.push(kind === "shl" ? "SHL" : "SHR");
            }
        }
        lines.push("STA (U)");
        moveTo(0);
        return lines;
    }
    // Stack offset of semantic byte i (0 = least
    // significant): words are word-reversed on the
    // stack, least significant word on top.
    const offsetOf = (i: number) =>
        Math.floor(i / 2) * 2 + (i % 2 === 0 ? 1 : 0);
    const byteShift = Math.floor(count / 8);
    const bitShift = count % 8;
    if (byteShift > 0 && !(kind === "shr" && signed)) {
        if (kind === "shl") {
            for (let dst = n - 1; dst >= 0; dst--) {
                const src = dst - byteShift;
                if (src < 0) {
                    lines.push("LDA #$00");
                } else {
                    moveTo(offsetOf(src));
                    lines.push("LDA (U)");
                }
                moveTo(offsetOf(dst));
                lines.push("STA (U)");
            }
        } else {
            for (let dst = 0; dst < n; dst++) {
                const src = dst + byteShift;
                if (src >= n) {
                    lines.push("LDA #$00");
                } else {
                    moveTo(offsetOf(src));
                    lines.push("LDA (U)");
                }
                moveTo(offsetOf(dst));
                lines.push("STA (U)");
            }
        }
    }
    const bits = byteShift > 0 && !(kind === "shr" && signed)
        ? bitShift : count;
    for (let i = 0; i < bits; i++) {
        if (kind === "shl") {
            // First byte SHL (carry is its bit 7),
            // the rest ROL through that carry: no REC
            // and no ADC (U) doubling form.
            for (let b = 0; b < n; b++) {
                moveTo(offsetOf(b));
                lines.push("LDA (U)", b === 0 ? "SHL" : "ROL",
                    "STA (U)");
            }
        } else if (signed) {
            moveTo(offsetOf(n - 1));
            lines.push("LDA (U)", "CPA #$80",
                `BC ${prefix}_neg${i}`, "REC",
                `BRA ${prefix}_shift${i}`,
                `${prefix}_neg${i}:`, "SEC",
                `${prefix}_shift${i}:`,
                // A still holds the top byte.
                "ROR", "STA (U)");
            for (let b = n - 2; b >= 0; b--) {
                moveTo(offsetOf(b));
                lines.push("LDA (U)", "ROR", "STA (U)");
            }
        } else {
            for (let b = n - 1; b >= 0; b--) {
                moveTo(offsetOf(b));
                lines.push("LDA (U)",
                    b === n - 1 ? "SHR" : "ROR", "STA (U)");
            }
        }
    }
    moveTo(0);
    return lines;
}

function zeroStackBody(n: number): Assembly {
    const stackBytes = n === 1 ? 2 : n;
    const lines: Assembly = ["LDA #$00"];
    for (let i = 0; i < stackBytes; i++) {
        lines.push("STA (U)");
        if (i + 1 < stackBytes) lines.push("INC U");
    }
    for (let i = 1; i < stackBytes; i++) lines.push("DEC U");
    return lines;
}

// Mask the stack-top n-byte value down to its low
// k bits (unsigned modulo by 2^k), in place through
// Y so U and the stack layout stay put. Stack byte
// offsets match stackScratchMove's word reversal.
function maskStackLowBits(n: number, k: number): Assembly {
    const lines: Assembly = [
        "LDA UH", "STA YH", "LDA UL", "STA YL"];
    let at = 0;
    for (let b = 0; b < n; b++) {
        const keep = Math.max(0, Math.min(8, k - b * 8));
        if (keep === 8) continue;
        const offset = Math.floor(b / 2) * 2
            + (b % 2 === 0 ? 1 : 0);
        while (at < offset) { lines.push("INC Y"); at++; }
        while (at > offset) { lines.push("DEC Y"); at--; }
        if (keep === 0) {
            lines.push("LDA #$00", "STA (Y)");
        } else {
            const mask = (1 << keep) - 1;
            lines.push("LDA (Y)",
                `AND #$${mask.toString(16).toUpperCase()
                    .padStart(2, "0")}`, "STA (Y)");
        }
    }
    return lines;
}

// A literal shift count, unwrapping a bare group:
// negative and past-width counts are the caller's
// zero case, exactly as the dynamic path saturates.
function literalShiftCount(token: Token): bigint | null {
    let inner = token;
    while ((inner.type === "group" || inner.type === "block")
        && inner.childs.length === 1) inner = inner.childs[0];
    if (inner.type !== "literal") return null;
    if (inner.out === "string" || inner.out === "bool") return null;
    return parseLiteralBigInt(inner.txt);
}

// --- constant multiply / divide ----------------------------
//
// A literal multiplier must not drag in the generic
// 16/32/64-iteration software multiply, and a literal
// divisor must not drag in restoring division over the
// full width. Multiply by constant is Horner over the
// non-adjacent form of the constant (shift/add/sub),
// wrap modulo the type width, signed types included:
// the bit pattern is the same. Divide/modulo by a
// constant is unrolled restoring over only the
// quotient bits that can be set: for each k, if the
// remainder reaches d<<k, subtract it and set
// quotient bit k. That is the reciprocal family's
// cheap end on this machine: a divisor like 10007
// has a 3-bit quotient, so three
// compare/subtract-constant steps replace sixteen
// loop iterations, with no magic-number multiply to
// pay for. Small divisors have many quotient bits and
// the unrolled body grows past the generic routine:
// compact mode (size first) takes it only up to 8
// quotient bits, speed mode up to 15, both subject
// to the body-size thresholds in constOp. Signed
// types (truncation toward zero, remainder takes the
// dividend's sign) divide the absolute value and
// negate the result when the signs demand it; the
// sign flag rides RT_RGT+1 (word) or RT_WSIGN+1
// (wide). Past the unrolled threshold a signed or
// wide constant divisor takes a restoring loop with
// immediate compare/subtract instead: one small
// shared body (~150-250 bytes) replaces the generic
// wide/signed division runtime (+478 bytes compact
// for Long, +511 for SNumber, measured), while
// unsigned Byte/Number keeps the already-small
// generic DIVMOD. Compact mode calls one shared
// routine per (width, constant), speed inlines the
// same body, exactly like constant shifts. When the
// generic routine loses its last caller it leaves
// the image through DCE.
let usedConstOps = new Set<string>();
// Element sizes an ARRAY_NEW site actually used, one
// specialised routine each (see runtimeAsm).
let usedArrayNewSizes = new Set<number>();

function nafDigits(value: bigint): number[] {
    const digits: number[] = [];
    let a = value;
    while (a > 0n) {
        if ((a & 1n) === 1n) {
            const digit = (a & 3n) === 1n ? 1 : -1;
            digits.push(digit);
            a = (a - BigInt(digit)) / 2n;
        } else {
            digits.push(0);
            a /= 2n;
        }
    }
    return digits;
}

// Byte b (0 = least significant) of an n-byte value
// in a right-aligned 8-byte scratch array.
function scratchByte(label: string, b: number): string {
    return `${label}+${7 - b}`;
}

function shlScratch(label: string, n: number): Assembly {
    const lines: Assembly = [];
    for (let b = 0; b < n; b++) {
        const at = scratchByte(label, b);
        lines.push(`LDA ${at}`, b === 0 ? "SHL" : "ROL",
            `STA ${at}`);
    }
    return lines;
}

function addSubScratch(
    dst: string, src: string, n: number, sub: boolean,
): Assembly {
    const lines: Assembly = [sub ? "SEC" : "REC"];
    for (let b = 0; b < n; b++) {
        lines.push(`LDA ${scratchByte(dst, b)}`,
            `${sub ? "SBC" : "ADC"} ${scratchByte(src, b)}`,
            `STA ${scratchByte(dst, b)}`);
    }
    return lines;
}

function copyScratch(dst: string, src: string, n: number): Assembly {
    const lines: Assembly = [];
    for (let b = 0; b < n; b++) {
        lines.push(`LDA ${scratchByte(src, b)}`,
            `STA ${scratchByte(dst, b)}`);
    }
    return lines;
}

function negScratch(label: string, n: number): Assembly {
    const lines: Assembly = [];
    for (let b = 0; b < n; b++) {
        lines.push(`LDA ${scratchByte(label, b)}`, "EOR #$FF",
            `STA ${scratchByte(label, b)}`);
    }
    lines.push("SEC");
    for (let b = 0; b < n; b++) {
        lines.push(`LDA ${scratchByte(label, b)}`, "ADC #$00",
            `STA ${scratchByte(label, b)}`);
    }
    return lines;
}

// Stack-top n-byte value (n = 4 or 8) to/from a
// right-aligned scratch array, through Y so U and
// the stack layout stay put. Stack bytes are
// word-reversed: byte b sits at offset
// floor(b/2)*2 + (b even ? 1 : 0).
function stackScratchMove(
    label: string, n: number, toScratch: boolean,
): Assembly {
    // Through Y, never X: inside a counted loop X is
    // the counter, and an inline speed body has no
    // SJP for the loop's spill wrapping to catch.
    // Y is scratch everywhere and cursor sites reload
    // it per access.
    const lines: Assembly = [
        "LDA UH", "STA YH", "LDA UL", "STA YL"];
    let at = 0;
    for (let b = 0; b < n; b++) {
        const offset = Math.floor(b / 2) * 2 + (b % 2 === 0 ? 1 : 0);
        while (at < offset) { lines.push("INC Y"); at++; }
        while (at > offset) { lines.push("DEC Y"); at--; }
        if (toScratch) {
            lines.push("LDA (Y)", `STA ${scratchByte(label, b)}`);
        } else {
            lines.push(`LDA ${scratchByte(label, b)}`, "STA (Y)");
        }
    }
    return lines;
}

// Word-cell (hi at label, lo at label+1) helpers for
// the n = 1 (lo byte only) and n = 2 bodies.
function shlWord(label: string, n: number): Assembly {
    if (n === 1) {
        return [`LDA ${label}+1`, "SHL", `STA ${label}+1`];
    }
    return [`LDA ${label}+1`, "SHL", `STA ${label}+1`,
        `LDA ${label}`, "ROL", `STA ${label}`];
}

function addSubWord(
    dst: string, src: string, n: number, sub: boolean,
): Assembly {
    const op = sub ? "SBC" : "ADC";
    const lines: Assembly = [sub ? "SEC" : "REC",
        `LDA ${dst}+1`, `${op} ${src}+1`, `STA ${dst}+1`];
    if (n === 2) {
        lines.push(`LDA ${dst}`, `${op} ${src}`, `STA ${dst}`);
    }
    return lines;
}

function constMulBody(
    n: number, constant: bigint, prefix: string,
): Assembly {
    const width = BigInt(n * 8);
    const c = constant & ((1n << width) - 1n);
    const signedValue = c >= (1n << (width - 1n))
        ? c - (1n << width) : c;
    const digits = nafDigits(
        signedValue < 0n ? -signedValue : signedValue);
    const lines: Assembly = [];
    if (n <= 2) {
        lines.push(...popTo("RT_LFT"),
            `LDA RT_LFT+1`, "STA RT_RES+1");
        if (n === 2) lines.push("LDA RT_LFT", "STA RT_RES");
        for (let bit = digits.length - 2; bit >= 0; bit--) {
            lines.push(...shlWord("RT_RES", n));
            if (digits[bit] !== 0) {
                lines.push(...addSubWord(
                    "RT_RES", "RT_LFT", n, digits[bit] < 0));
            }
        }
        if (signedValue < 0n) {
            // Negate the word/byte in RT_RES.
            lines.push("LDA RT_RES+1", "EOR #$FF", "STA RT_RES+1");
            if (n === 2) {
                lines.push("LDA RT_RES", "EOR #$FF", "STA RT_RES");
            }
            lines.push("SEC", "LDA RT_RES+1", "ADC #$00",
                "STA RT_RES+1");
            if (n === 2) {
                lines.push("LDA RT_RES", "ADC #$00", "STA RT_RES");
            }
        }
        lines.push(...pushFrom("RT_RES"));
        return lines;
    }
    lines.push(...stackScratchMove("RT_WL", n, true),
        ...copyScratch("RT_WRES", "RT_WL", n));
    for (let bit = digits.length - 2; bit >= 0; bit--) {
        lines.push(...shlScratch("RT_WRES", n));
        if (digits[bit] !== 0) {
            lines.push(...addSubScratch(
                "RT_WRES", "RT_WL", n, digits[bit] < 0));
        }
    }
    if (signedValue < 0n) lines.push(...negScratch("RT_WRES", n));
    lines.push(...stackScratchMove("RT_WRES", n, false));
    return lines;
}

function negWord(label: string, n: number): Assembly {
    const lines: Assembly = [
        `LDA ${label}+1`, "EOR #$FF", `STA ${label}+1`];
    if (n === 2) {
        lines.push(`LDA ${label}`, "EOR #$FF", `STA ${label}`);
    }
    lines.push("SEC", `LDA ${label}+1`, "ADC #$00",
        `STA ${label}+1`);
    if (n === 2) {
        lines.push(`LDA ${label}`, "ADC #$00", `STA ${label}`);
    }
    return lines;
}

// Signed constant division, word form: record in
// RT_RGT+1 whether the result must be negated
// (quotient: signs differ; remainder: dividend
// negative), then absolute-value the dividend in
// RT_LFT. The high byte is the sign extension for
// SByte, the sign byte for SNumber.
function signAbsWord(
    n: number, mod: boolean, divisorNegative: boolean,
    prefix: string,
): Assembly {
    return [
        "LDA RT_LFT", "AND #$80",
        ...(!mod && divisorNegative ? ["EOR #$80"] : []),
        "STA RT_RGT+1",
        "LDA RT_LFT", "CPA #$80", `BNC ${prefix}_pos`,
        ...negWord("RT_LFT", n),
        `${prefix}_pos:`,
    ];
}

function negateResultWord(
    label: string, n: number, prefix: string,
): Assembly {
    return [
        "LDA RT_RGT+1", `BZ ${prefix}_done`,
        ...negWord(label, n),
        `${prefix}_done:`,
    ];
}

// Wide form of the same: flag in RT_WSIGN+1,
// absolute value in the named scratch array.
function signAbsScratch(
    label: string, n: number, mod: boolean,
    divisorNegative: boolean, prefix: string,
): Assembly {
    const signByte = scratchByte(label, n - 1);
    return [
        `LDA ${signByte}`, "AND #$80",
        ...(!mod && divisorNegative ? ["EOR #$80"] : []),
        "STA RT_WSIGN+1",
        `LDA ${signByte}`, "CPA #$80", `BNC ${prefix}_pos`,
        ...negScratch(label, n),
        `${prefix}_pos:`,
    ];
}

function negateResultScratch(
    label: string, n: number, prefix: string,
): Assembly {
    return [
        "LDA RT_WSIGN+1", `BZ ${prefix}_done`,
        ...negScratch(label, n),
        `${prefix}_done:`,
    ];
}

function constDivBody(
    n: number, divisor: bigint, mod: boolean,
    prefix: string, signed = false,
    divisorNegative = false,
): Assembly {
    const imm = (b: number) =>
        `#$${b.toString(16).toUpperCase().padStart(2, "0")}`;
    const width = BigInt(n * 8);
    const maxDividend = signed
        ? (1n << (width - 1n)) : (1n << width) - 1n;
    let quotientBits = 0;
    while ((1n << BigInt(quotientBits))
        <= maxDividend / divisor) {
        quotientBits++;
    }
    if (n >= 4) {
        // Remainder in RT_WL, quotient in RT_WRES.
        const lines: Assembly = [
            ...stackScratchMove("RT_WL", n, true),
            "LDA #$00",
            ...Array.from({ length: n }, (_, b) =>
                `STA ${scratchByte("RT_WRES", b)}`),
        ];
        if (signed) {
            lines.push(...signAbsScratch(
                "RT_WL", n, mod, divisorNegative, prefix));
        }
        for (let k = quotientBits - 1; k >= 0; k--) {
            const scaled = divisor << BigInt(k);
            const skip = `${prefix}_skip${k}`;
            const sub = `${prefix}_sub${k}`;
            for (let b = n - 1; b >= 0; b--) {
                const byte = Number(
                    (scaled >> BigInt(b * 8)) & 0xffn);
                lines.push(
                    `LDA ${scratchByte("RT_WL", b)}`,
                    `CPA ${imm(byte)}`, `BNC ${skip}`);
                if (b > 0) lines.push(`BNZ ${sub}`);
            }
            lines.push(`${sub}:`, "SEC");
            for (let b = 0; b < n; b++) {
                const byte = Number(
                    (scaled >> BigInt(b * 8)) & 0xffn);
                lines.push(
                    `LDA ${scratchByte("RT_WL", b)}`,
                    `SBC ${imm(byte)}`,
                    `STA ${scratchByte("RT_WL", b)}`);
            }
            const qByte = scratchByte("RT_WRES", k >> 3);
            lines.push(`LDA ${qByte}`,
                `ORA ${imm(1 << (k & 7))}`, `STA ${qByte}`,
                `${skip}:`);
        }
        const result = mod ? "RT_WL" : "RT_WRES";
        if (signed) {
            lines.push(...negateResultScratch(
                result, n, prefix));
        }
        lines.push(...stackScratchMove(result, n, false));
        return lines;
    }
    const lines: Assembly = [...popTo("RT_LFT")];
    if (signed) {
        lines.push(...signAbsWord(
            n, mod, divisorNegative, prefix));
    }
    lines.push(
        "LDA RT_LFT+1", "STA RT_TMP+1",
        "LDA #$00", "STA RT_RES+1");
    if (n === 2) {
        lines.push("LDA RT_LFT", "STA RT_TMP",
            "LDA #$00", "STA RT_RES");
    }
    for (let k = quotientBits - 1; k >= 0; k--) {
        const scaled = Number(divisor << BigInt(k));
        const skip = `${prefix}_skip${k}`;
        if (n === 1) {
            lines.push("LDA RT_TMP+1", `CPA ${imm(scaled)}`,
                `BNC ${skip}`,
                "SEC", "LDA RT_TMP+1", `SBC ${imm(scaled)}`,
                "STA RT_TMP+1",
                "LDA RT_RES+1", `ORA ${imm(1 << k)}`,
                "STA RT_RES+1", `${skip}:`);
        } else {
            const sub = `${prefix}_sub${k}`;
            lines.push("LDA RT_TMP", `CPA ${imm(scaled >> 8)}`,
                `BNC ${skip}`, `BNZ ${sub}`,
                "LDA RT_TMP+1", `CPA ${imm(scaled & 0xff)}`,
                `BNC ${skip}`, `${sub}:`,
                "SEC", "LDA RT_TMP+1",
                `SBC ${imm(scaled & 0xff)}`, "STA RT_TMP+1",
                "LDA RT_TMP", `SBC ${imm(scaled >> 8)}`,
                "STA RT_TMP",
                k < 8
                    ? `LDA RT_RES+1`
                    : `LDA RT_RES`,
                `ORA ${imm(1 << (k % 8))}`,
                k < 8 ? "STA RT_RES+1" : "STA RT_RES",
                `${skip}:`);
        }
    }
    const result = mod ? "RT_TMP" : "RT_RES";
    if (signed) {
        lines.push(...negateResultWord(result, n, prefix));
    }
    lines.push(...pushFrom(result));
    return lines;
}

// Restoring-loop constant division for the signed
// and wide forms past the unrolled threshold: the
// combined {remainder, quotient} shifts left one
// bit per iteration, the constant divisor is
// compared and subtracted as immediates, and the
// quotient bit lands in bit 0. Width iterations
// exactly, the generic algorithm with the divisor
// folded in.
function constDivLoopBody(
    n: number, divisor: bigint, mod: boolean,
    prefix: string, signed = false,
    divisorNegative = false,
): Assembly {
    const imm = (b: number) =>
        `#$${b.toString(16).toUpperCase().padStart(2, "0")}`;
    const byteOf = (b: number) =>
        Number((divisor >> BigInt(b * 8)) & 0xffn);
    if (n >= 4) {
        const lines: Assembly = [
            ...stackScratchMove("RT_WRES", n, true),
            "LDA #$00",
            ...Array.from({ length: n }, (_, b) =>
                `STA ${scratchByte("RT_WL", b)}`),
        ];
        if (signed) {
            lines.push(...signAbsScratch(
                "RT_WRES", n, mod, divisorNegative, prefix));
        }
        lines.push(`LDA ${imm(n * 8)}`, "STA RT_WCNT+1",
            `${prefix}_loop:`);
        for (const label of ["RT_WRES", "RT_WL"]) {
            for (let b = 0; b < n; b++) {
                const at = scratchByte(label, b);
                lines.push(`LDA ${at}`,
                    label === "RT_WRES" && b === 0
                        ? "SHL" : "ROL",
                    `STA ${at}`);
            }
        }
        for (let b = n - 1; b >= 0; b--) {
            lines.push(`LDA ${scratchByte("RT_WL", b)}`,
                `CPA ${imm(byteOf(b))}`,
                `BNC ${prefix}_skip`);
            if (b > 0) lines.push(`BNZ ${prefix}_sub`);
        }
        lines.push(`${prefix}_sub:`, "SEC");
        for (let b = 0; b < n; b++) {
            const at = scratchByte("RT_WL", b);
            lines.push(`LDA ${at}`, `SBC ${imm(byteOf(b))}`,
                `STA ${at}`);
        }
        lines.push(`LDA ${scratchByte("RT_WRES", 0)}`,
            "ORA #$01", `STA ${scratchByte("RT_WRES", 0)}`,
            `${prefix}_skip:`,
            "ADM RT_WCNT+1,#$FF", `BNZ ${prefix}_loop`);
        const result = mod ? "RT_WL" : "RT_WRES";
        if (signed) {
            lines.push(...negateResultScratch(
                result, n, prefix));
        }
        lines.push(...stackScratchMove(result, n, false));
        return lines;
    }
    const lines: Assembly = [...popTo("RT_LFT")];
    if (signed) {
        lines.push(...signAbsWord(
            n, mod, divisorNegative, prefix));
    }
    lines.push(
        "LDA RT_LFT+1", "STA RT_RES+1",
        "LDA #$00", "STA RT_TMP+1");
    if (n === 2) {
        lines.push("LDA RT_LFT", "STA RT_RES",
            "LDA #$00", "STA RT_TMP");
    } else {
        lines.push("LDA #$00", "STA RT_RES", "STA RT_TMP");
    }
    lines.push(`LDA ${imm(n * 8)}`, "STA RT_COUNT+1",
        `${prefix}_loop:`,
        "LDA RT_RES+1", "SHL", "STA RT_RES+1",
        "LDA RT_RES", "ROL", "STA RT_RES",
        "LDA RT_TMP+1", "ROL", "STA RT_TMP+1",
        "LDA RT_TMP", "ROL", "STA RT_TMP",
        "LDA RT_TMP", `CPA ${imm(byteOf(1))}`,
        `BNC ${prefix}_skip`, `BNZ ${prefix}_sub`,
        "LDA RT_TMP+1", `CPA ${imm(byteOf(0))}`,
        `BNC ${prefix}_skip`,
        `${prefix}_sub:`, "SEC",
        "LDA RT_TMP+1", `SBC ${imm(byteOf(0))}`,
        "STA RT_TMP+1",
        "LDA RT_TMP", `SBC ${imm(byteOf(1))}`,
        "STA RT_TMP",
        "LDA RT_RES+1", "ORA #$01", "STA RT_RES+1",
        `${prefix}_skip:`,
        "ADM RT_COUNT+1,#$FF", `BNZ ${prefix}_loop`);
    const result = mod ? "RT_TMP" : "RT_RES";
    if (signed) {
        lines.push(...negateResultWord(result, n, prefix));
    }
    lines.push(...pushFrom(result));
    return lines;
}

function constOpBody(name: string): Assembly {
    const mul = name.match(/^CMUL([1248])_([0-9A-F]+)$/);
    if (mul) {
        return constMulBody(Number(mul[1]),
            BigInt("0x" + mul[2]), `RT_${name}`);
    }
    const div = name.match(
        /^C(DIV|MOD)([1248])_(\d+)([SU])(N?)(L?)$/);
    if (div) {
        const body = div[6] === "L"
            ? constDivLoopBody : constDivBody;
        return body(Number(div[2]), BigInt(div[3]),
            div[1] === "MOD", `RT_${name}`,
            div[4] === "S", div[5] === "N");
    }
    return [];
}

// Emit a constant-op body: shared routine in compact
// mode, inline in speed mode. Returns null when the
// body is past the size threshold for the mode and
// the generic routine should run instead. Thresholds
// measured on the bench probes: compact mul37 body
// is 57 lines (~120-byte shared routine, partly paid
// by MUL16 leaving through DCE) for a 3.4x cycle
// cut; compact div/mod bodies run 17 lines per
// quotient bit, so 96 lines is about 4 quotient
// bits (divisor above ~4096) before the shared
// routine outgrows DIVMOD by more than the cycles
// are worth in size mode. The loop form (name ends
// L) is one shared body replacing the signed/wide
// generic runtime, so compact admits it up to 192
// lines. Speed mode inlines up to 320 lines: div3
// at 15 quotient bits is ~270 lines and still
// several times faster than the generic loop.
function constOp(
    name: string, bodyLines: number,
): Assembly | null {
    const limit = compact
        ? (name.startsWith("CMUL") ? 80
            : name.endsWith("L") ? 192 : 96) : 320;
    if (bodyLines > limit) return null;
    if (compact) {
        usedConstOps.add(name);
        return runtimeCall(name);
    }
    const prefix = newLabel(name.toLowerCase());
    const body = constOpBody(name).map(line =>
        line.replaceAll(`RT_${name}`, prefix));
    return body;
}

// --- variables ----------------------------------------------

function loadVar(def: VarDefinitionValue): Assembly {
    if (def === registerVar) {
        // Push X register-direct, no runtime call:
        // stack word is hi below lo, U at the top byte.
        return ["DEC U", "LDA XL", "STA (U)",
            "DEC U", "LDA XH", "STA (U)"];
    }
    const label = slotLabel(def);
    if (wordsOf(def.out) > 2) {
        // One threaded helper call instead of four word
        // loads: SJP + inline slot address.
        return [...runtimeCall(`LOADSLOTWIDE${wordsOf(def.out) * 2}`),
            `DW ${label}`];
    }
    const lines: Assembly = [];
    for (let i = 0; i < wordsOf(def.out); i++) {
        lines.push(...loadSlotAt(label, i * 2));
    }
    return lines;
}

// Store the top value into the slot, consuming it. The
// least significant word is on top, so words store from
// the slot's last word backwards.
function storeVar(def: VarDefinitionValue): Assembly {
    const label = slotLabel(def);
    if (wordsOf(def.out) > 2) {
        return [...runtimeCall(`POPTOWIDE${wordsOf(def.out) * 2}`),
            `DW ${label}`];
    }
    const lines: Assembly = [];
    for (let i = wordsOf(def.out) - 1; i >= 0; i--) {
        lines.push(...storeSlotAt(label, i * 2));
    }
    return lines;
}

// Convert the stack-top scalar from one numeric type to
// another: widening sign-extends a signed source and
// zero-extends an unsigned one, narrowing keeps the low
// bytes, Byte masks and SByte sign-extends its low byte.
// Same-width sign changes are free. Generated runtime
// per (srcBytes,dstBytes,sign), DCE'd when unused, so
// programs without wide/signed types pay nothing.
function convertValue(from: ValueType, to: ValueType): Assembly {
    if (from === to) return [];
    if (to === "bool") return runtimeCall("BOOL16");
    if (to === "byte") {
        const lines: Assembly = [];
        if (scalarBytes(from) > 2) {
            lines.push(...runtimeCall(`CAST_${scalarBytes(from)}_2U`));
        }
        lines.push(...runtimeCall("MASK8"));
        return lines;
    }
    if (to === "sbyte") {
        const lines: Assembly = [];
        if (scalarBytes(from) > 2) {
            lines.push(...runtimeCall(`CAST_${scalarBytes(from)}_2U`));
        }
        lines.push(...runtimeCall("SEXT8"));
        return lines;
    }
    const src = scalarBytes(from), dst = scalarBytes(to);
    if (src === dst) return [];
    const sign = isSignedType(from) ? "S" : "U";
    return runtimeCall(`CAST_${src}_${dst}${sign}`);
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

// One emitted copy per string literal occurrence:
// literal storage is mutable (poke through !addr
// writes it, and the simulator gives each literal
// its own bytes), so identical or suffix literals
// must not share a copy.
function stringLabel(text: string): string {
    const label = `str_${stringIndex++}`;
    strings.push({ label, text });
    return label;
}

function compileLiteral(token: Token): Assembly {
    checkType(token, token.out);
    switch (token.out) {
        case "number": case "addr":
            return pushImm(Number(parseLiteralBigInt(token.txt) & 0xffffn));
        case "byte": case "bool":
            return pushImm(token.txt === "true" ? 1
                : token.txt === "false" ? 0
                : Number(parseLiteralBigInt(token.txt) & 0xffn));
        case "sbyte":
            return pushImm(Number(parseLiteralBigInt(token.txt) & 0xffn)
                | (parseLiteralBigInt(token.txt) < 0n ? 0xff00 : 0));
        case "snumber":
            return pushImm(Number(parseLiteralBigInt(token.txt) & 0xffffn));
        case "long": case "slong": case "2long": case "s2long": {
            const bytes = scalarBytes(token.out);
            const value = parseLiteralBigInt(token.txt)
                & ((1n << BigInt(bytes * 8)) - 1n);
            const lines: Assembly = [];
            for (let i = bytes / 2 - 1; i >= 0; i--) {
                lines.push(...pushImm(
                    Number((value >> BigInt(i * 16)) & 0xffffn)));
            }
            return lines;
        }
        case "string": {
            return [...pushLabel(stringLabel(token.txt)),
                ...pushImm(token.txt.length)];
        }
        default:
            if (Array.isArray(token.out) && token.out[0] === "word") {
                return [...pushLabel(stringLabel(token.txt)),
                    ...pushImm(token.txt.length)];
            }
            return refuse(token,
                `a literal of type ${humanReadableType(token.out)}`);
    }
}

// A numeric literal compiled directly at a wider
// target type: 1000000 !s2l must not truncate to a
// 16-bit Number first (the Decimal scale depends on it).
function compileLiteralAs(token: Token, type: ValueType): Assembly | null {
    if (token.type !== "literal") return null;
    if (token.out === "string" || token.out === "bool") return null;
    const bytes = scalarBytes(type);
    let value = parseLiteralBigInt(token.txt)
        & ((1n << BigInt(bytes * 8)) - 1n);
    // Byte/SByte literals fold here instead of paying
    // a runtime MASK8/SEXT8 call per literal cast
    // (300 !< pushed 300 and masked it at runtime).
    if (type === "byte") value &= 0xffn;
    if (type === "sbyte") {
        value &= 0xffn;
        if (value >= 0x80n) value |= 0xff00n;
    }
    const lines: Assembly = [];
    for (let i = bytes / 2 - 1; i >= 0; i--) {
        lines.push(...pushImm(Number((value >> BigInt(i * 16)) & 0xffffn)));
    }
    return lines;
}
function compileAs(token: Token, type: ValueType): Assembly {
    const literal = compileLiteralAs(token, type);
    if (literal !== null) return literal;
    const from = getReturnTypeOfAWord(token);
    return [...compileNode(token),
        ...(from === undefined ? [] : convertValue(from, type))];
}

// --- reachability (function DCE) ----------------------------

// The std library streq/strlt, recognised by
// provenance so a user function of the same name is
// never replaced. Compact only: the ROM COMPARE_STR
// wrapper replaces the library body there; normal
// mode keeps the portable body and its speed.
function stdStrCmpRuntime(token: Token): string | null {
    const signature = token.functionSignature;
    if (!compact || signature === undefined
        || signature.ins.length !== 2
        || signature.ins[0] !== "string"
        || signature.ins[1] !== "string"
        || !signature.token.loc.filename.endsWith("lib/std.cazz")) {
        return null;
    }
    if (token.txt.endsWith("streq")) return "STR_EQ";
    if (token.txt.endsWith("strlt")) return "STR_LT";
    return null;
}

function markReachable(token: Token): void {
    if (token.simBody) return;
    if (token.type === "array_block") arrayBlockCount++;
    if (token.type === "word" && token.functionSignature !== undefined) {
        const signature = token.functionSignature;
        if (stdStrCmpRuntime(token) !== null) {
            // Compact ROM string compare replaces the
            // library body; do not reach it.
        } else if (!reachable.has(signature)) {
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

// Add a compile-time constant to a scalar slot in
// memory with ADM, wrapping modulo the type width.
// This is the inc/dec form generalised: `a: a + 1`
// written as an assignment fuses to the same code as
// `inc a` instead of dragging in RT_ADD16, and any
// literal constant folds byte by byte with a carry
// chain. SByte re-sign-extends its word afterwards.
function addConstToSlot(
    def: VarDefinitionValue, delta: bigint,
): Assembly | null {
    let type = def.out;
    while (Array.isArray(type) && type[0] === "derived") type = type[2];
    if (type !== "byte" && type !== "sbyte" && type !== "number"
        && type !== "snumber" && type !== "long" && type !== "slong"
        && type !== "2long" && type !== "s2long") return null;
    const slot = slotLabel(def);
    const bytes = type === "byte" || type === "sbyte"
        ? 2 : scalarBytes(type);
    const width = type === "byte" || type === "sbyte"
        ? 8 : bytes * 8;
    const value = delta & ((1n << BigInt(width)) - 1n);
    if (value === 0n) return [];
    const imm = (b: number) =>
        `#$${b.toString(16).toUpperCase().padStart(2, "0")}`;
    if (type === "byte") {
        return [`ADM ${slot}+1,${imm(Number(value))}`];
    }
    if (type === "sbyte") {
        const neg = newLabel("addconst_neg");
        const done = newLabel("addconst_done");
        return [
            `ADM ${slot}+1,${imm(Number(value))}`,
            `LDA ${slot}+1`, "CPA #$80", `BC ${neg}`,
            "LDA #$00", `STA ${slot}`, `BRA ${done}`,
            `${neg}:`, "LDA #$FF", `STA ${slot}`,
            `${done}:`,
        ];
    }
    if (value === 1n || value === (1n << BigInt(width)) - 1n) {
        const inc = value === 1n;
        const done = newLabel("addconst_done");
        const lines: Assembly = [];
        for (let i = bytes - 1; i >= 0; i--) {
            lines.push(`ADM ${slot}+${i},${inc ? "#$01" : "#$FF"}`);
            if (i > 0) lines.push(inc ? `BNC ${done}` : `BC ${done}`);
        }
        lines.push(`${done}:`);
        return lines;
    }
    const lines: Assembly = [];
    for (let i = bytes - 1; i >= 0; i--) {
        const byte = Number((value >> BigInt((bytes - 1 - i) * 8)) & 0xffn);
        if (byte === 0) continue;
        lines.push(`ADM ${slot}+${i},${imm(byte)}`);
        if (i > 0) {
            const skip = newLabel("addconst_skip");
            const done = newLabel("addconst_done");
            lines.push(`BNC ${skip}`);
            for (let j = i - 1; j >= 0; j--) {
                lines.push(`ADM ${slot}+${j},#$01`);
                if (j > 0) lines.push(`BNC ${done}`);
            }
            lines.push(`${done}:`, `${skip}:`);
        }
    }
    return lines;
}

// `a: a + <literal>` / `a: a - <literal>` (and the
// commuted plus) as an in-memory ADM, or null when
// the assignment is not that shape.
function fusedSelfAdd(
    def: VarDefinitionValue, rhs: Token,
): Assembly | null {
    let inner = rhs;
    while ((inner.type === "group" || inner.type === "block")
        && inner.childs.length === 1) inner = inner.childs[0];
    if (inner.type !== "plus" && inner.type !== "minus") return null;
    const isSelf = (token: Token) => {
        let t = token;
        while ((t.type === "group" || t.type === "block")
            && t.childs.length === 1) t = t.childs[0];
        return t.type === "word" && t.childs.length === 0
            && getWordDefinition(t.context, t.txt) === def;
    };
    const [left, right] = inner.childs;
    if (isSelf(left)) {
        const count = literalShiftCount(right);
        if (count === null) return null;
        return addConstToSlot(def,
            inner.type === "plus" ? count : -count);
    }
    if (inner.type === "plus" && isSelf(right)) {
        const count = literalShiftCount(left);
        if (count === null) return null;
        return addConstToSlot(def, count);
    }
    return null;
}

// Nibble swap of a slot byte: [[s shl 4] bor
// [s shr 4]] is the LH5801 AEX instruction on the
// slot's low byte, not two shifts, an or and three
// masks through the stack. The display scroll tail
// re-inserts the saved edge bytes swapped; any
// byte/number slot in this shape gets the same
// two instructions. Returns the slot definition.
function nibbleSwapSlot(token: Token):
    VarDefinitionValue | null {
    let inner = unwrapGroup(token);
    while (inner.type.startsWith("cast_")) {
        inner = unwrapGroup(inner.childs[0]);
    }
    if (inner.type !== "bor" || inner.childs.length !== 2) {
        return null;
    }
    const shiftOf = (t: Token, kind: string) => {
        const u = unwrapGroup(t);
        if (u.type !== kind) return null;
        const count = literalShiftCount(u.childs[1]);
        if (count !== 4n) return null;
        const word = unwrapGroup(u.childs[0]);
        if (word.type !== "word" || word.childs.length !== 0) {
            return null;
        }
        const def = getWordDefinition(word.context, word.txt);
        return def?.type === "value"
            && ((def as VarDefinitionValue).out === "byte"
                || (def as VarDefinitionValue).out === "number")
            ? def as VarDefinitionValue : null;
    };
    const a = shiftOf(inner.childs[0], "shl");
    const b = shiftOf(inner.childs[1], "shr");
    const c = shiftOf(inner.childs[0], "shr");
    const d = shiftOf(inner.childs[1], "shl");
    if (a !== null && a === b) return a;
    if (c !== null && c === d) return c;
    return null;
}

// A plain slot byte/number word, for direct
// slot-to-address and slot-to-slot moves with no
// stack round trip.
function slotWordDef(token: Token):
    VarDefinitionValue | null {
    let u = unwrapGroup(token);
    while (u.type.startsWith("cast_")) {
        u = unwrapGroup(u.childs[0]);
    }
    if (u.type !== "word" || u.childs.length !== 0) return null;
    const def = getWordDefinition(u.context, u.txt);
    return def?.type === "value"
        && ((def as VarDefinitionValue).out === "byte"
            || (def as VarDefinitionValue).out === "number")
        && def !== registerVar
        ? def as VarDefinitionValue : null;
}

// Direct slot store for the shapes a tail/init
// writes: nibble swap in place, literal peek into
// a slot, slot-to-slot byte/number copy. No stack
// round trip, no runtime call to lose its caller.
function directSlotStore(
    def: VarDefinitionValue, child: Token,
): Assembly | null {
    if (def === registerVar) return null;
    if (def.out !== "byte" && def.out !== "number") return null;
    const slot = slotLabel(def);
    const swap = nibbleSwapSlot(child);
    if (swap === def) {
        return [`LDA ${slot}+1`, "AEX", `STA ${slot}+1`,
            ...(def.out === "number"
                ? ["LDA #$00", `STA ${slot}`] : [])];
    }
    const value = unwrapGroup(child);
    if (value.type === "peek") {
        const addr = unwrapGroup(value.childs[0]);
        if (addr.type === "literal" && addr.out !== "string"
            && addr.out !== "bool") {
            const at = `$${(Number(parseLiteralBigInt(addr.txt))
                & 0xffff).toString(16).toUpperCase()
                .padStart(4, "0")}`;
            return [`LDA ${at}`, `STA ${slot}+1`,
                "LDA #$00", `STA ${slot}`];
        }
    }
    // Sum of words and a constant into a slot
    // (`prime: [i + i] + 3`, `k: i + prime`): byte
    // ADC chains from slots and the X-resident
    // counter, no stack ADD16 round trip. Terms are
    // Byte/Number words; casts do not change the
    // low bytes kept.
    {
        let expr = value;
        while (expr.type.startsWith("cast_")) {
            expr = unwrapGroup(expr.childs[0]);
        }
        if (expr.type === "plus" && expr.childs.length === 2) {
            const terms: { hi: string, lo: string }[] = [];
            let constant = 0;
            let okSum = true;
            const collect = (t: Token) => {
                let u = unwrapGroup(t);
                while (u.type.startsWith("cast_")) {
                    u = unwrapGroup(u.childs[0]);
                }
                if (u.type === "plus" && u.childs.length === 2) {
                    collect(u.childs[0]);
                    collect(u.childs[1]);
                    return;
                }
                if (u.type === "literal" && u.out !== "string"
                    && u.out !== "bool") {
                    const v = parseLiteralBigInt(u.txt);
                    if (v < 0n || v > 65535n) { okSum = false; return; }
                    constant = (constant + Number(v)) & 0xffff;
                    return;
                }
                const src = slotWordDef(u) ?? (
                    u.type === "word" && u.childs.length === 0
                    && registerVar !== null
                    && getWordDefinition(u.context, u.txt)
                        === registerVar
                    ? registerVar : null);
                if (src === null) { okSum = false; return; }
                if (src === registerVar) {
                    terms.push({ hi: "XH", lo: "XL" });
                } else {
                    const from = slotLabel(src);
                    terms.push({
                        hi: src.out === "number" ? from : "#$00",
                        lo: `${from}+1` });
                }
            };
            collect(expr);
            if (okSum && terms.length >= 1
                && (terms.length >= 2 || constant !== 0)) {
                const imm = (b: number) =>
                    `#$${(b & 0xff).toString(16)
                        .toUpperCase().padStart(2, "0")}`;
                // Term by term full-width: an ADC
                // chain on the low byte alone loses
                // the intermediate carry when a later
                // add does not overflow again.
                const lines: Assembly = [
                    `LDA ${terms[0].lo}`, `STA ${slot}+1`,
                    `LDA ${terms[0].hi}`, `STA ${slot}`];
                for (const term of terms.slice(1)) {
                    lines.push("REC", `LDA ${slot}+1`,
                        `ADC ${term.lo}`, `STA ${slot}+1`,
                        `LDA ${slot}`, `ADC ${term.hi}`,
                        `STA ${slot}`);
                }
                if (constant !== 0) {
                    lines.push("REC", `LDA ${slot}+1`,
                        `ADC ${imm(constant)}`,
                        `STA ${slot}+1`,
                        `LDA ${slot}`,
                        `ADC ${imm(constant >> 8)}`,
                        `STA ${slot}`);
                }
                if (def.out === "byte"
                    && !terms.some(t => t.lo === `${slot}+1`)) {
                    lines.push("LDA #$00", `STA ${slot}`);
                }
                return lines;
            }
        }
    }
    // Slot op literal into another slot (`mix: crc
    // band 32768`, `dst: src + 3`): byte operations
    // slot to slot, no load/push/runtime/store round
    // trip. Promotion casts around the source or the
    // whole expression do not change the low bytes
    // the destination keeps.
    {
        let expr = value;
        while (expr.type.startsWith("cast_")) {
            expr = unwrapGroup(expr.childs[0]);
        }
        if (["band", "bor", "bxor", "plus", "minus"]
            .includes(expr.type) && expr.childs.length === 2) {
            const srcDef = slotWordDef(expr.childs[0]);
            const count = literalShiftCount(expr.childs[1]);
            if (srcDef !== null && count !== null) {
                const from = slotLabel(srcDef);
                const imm = (b: number) =>
                    `#$${(b & 0xff).toString(16)
                        .toUpperCase().padStart(2, "0")}`;
                const value16 = Number(count & 0xffffn);
                if (expr.type === "plus"
                    || expr.type === "minus") {
                    const delta = expr.type === "plus"
                        ? value16 : (-value16) & 0xffff;
                    const lines: Assembly = [
                        "REC", `LDA ${from}+1`,
                        `ADC ${imm(delta)}`, `STA ${slot}+1`];
                    if (def.out === "number") {
                        lines.push(srcDef.out === "number"
                            ? `LDA ${from}` : "LDA #$00",
                            `ADC ${imm(delta >> 8)}`,
                            `STA ${slot}`);
                    } else if (srcDef !== def) {
                        lines.push("LDA #$00", `STA ${slot}`);
                    }
                    return lines;
                }
                const op = ({ band: "AND", bor: "ORA",
                    bxor: "EOR" } as Record<string, string>)[expr.type];
                const lines: Assembly = [];
                const bytes = def.out === "byte" ? [1] : [0, 1];
                for (const i of bytes) {
                    const byte = i === 0
                        ? value16 >> 8 : value16 & 0xff;
                    const srcByte = i === 0
                        && srcDef.out === "byte"
                        ? null : `${from}+${i}`;
                    if (expr.type === "band" && byte === 0) {
                        lines.push("LDA #$00",
                            `STA ${slot}+${i}`);
                    } else if (srcByte === null) {
                        const folded = expr.type === "band"
                            ? 0 : byte;
                        lines.push(`LDA ${imm(folded)}`,
                            `STA ${slot}+${i}`);
                    } else if ((expr.type === "bor"
                        || expr.type === "bxor") && byte === 0
                        || expr.type === "band" && byte === 0xff) {
                        if (srcDef !== def) {
                            lines.push(`LDA ${srcByte}`,
                                `STA ${slot}+${i}`);
                        }
                    } else {
                        lines.push(`LDA ${srcByte}`,
                            `${op} ${imm(byte)}`,
                            `STA ${slot}+${i}`);
                    }
                }
                if (def.out === "byte" && srcDef !== def) {
                    lines.push("LDA #$00", `STA ${slot}`);
                }
                return lines;
            }
        }
    }
    const src = slotWordDef(child);
    if (src !== null && src !== def) {
        const from = slotLabel(src);
        return [`LDA ${from}+1`, `STA ${slot}+1`,
            ...(def.out === "number" && src.out === "number"
                ? [`LDA ${from}`, `STA ${slot}`]
                : ["LDA #$00", `STA ${slot}`])];
    }
    return null;
}

// --- main dispatch ------------------------------------------

// A literal assignment immediately before a counted
// while in the same block proves the counter's start
// value at loop entry: the assignment has just run,
// nothing intervenes, and the counted form itself
// refuses body writes to the counter. The loop can
// then initialise X, its derived cursors and the
// down-count trip register from the constant instead
// of reloading the slot it was just stored to (the
// scroll's `i: 0` before the loop, every `loop i n`
// macro expansion). Only the immediately preceding
// sibling counts; any other shape keeps the slot
// form, so no dataflow fact is ever guessed.
function literalAssignment(
    token: Token | undefined,
): { def: VarDefinitionValue, value: number } | null {
    if (token === undefined || token.deadInit) return null;
    const stmt = unwrapGroup(token);
    if (stmt.type !== "lit_word" && stmt.type !== "set_word") {
        return null;
    }
    const def = getWordDefinition(stmt.context, stmt.txt);
    if (def?.type !== "value") return null;
    const counter = def as VarDefinitionValue;
    if (counter.out !== "byte" && counter.out !== "number") {
        return null;
    }
    if (counter === registerVar) return null;
    let child = stmt.childs[0];
    if (child === undefined) return null;
    child = unwrapGroup(child);
    while (child.type.startsWith("cast_")) {
        child = unwrapGroup(child.childs[0]);
    }
    if (child.type !== "literal" || child.out === "string"
        || child.out === "bool") return null;
    const value = parseLiteralBigInt(child.txt);
    if (value < 0n || value > 65535n) return null;
    return { def: counter,
        value: counter.out === "byte"
            ? Number(value) & 0xff : Number(value) };
}

// Shift-carry fusion: `mix: crc band 32768` /
// `crc: crc shl 1` / `if mix = 32768 [body]` -- the
// carry out of the high-byte ADC is exactly the old
// top bit, so the temp store and compare vanish and
// BNC skips the body. The temp must not be read
// again in this block (its slot keeps the plain
// form's value only if nobody looks).
function carryShiftFusion(
    statements: Token[], i: number,
): Assembly | null {
    if (i + 2 >= statements.length) return null;
    const [s0, s1, s2] = statements.slice(i, i + 3)
        .map(unwrapGroup);
    if (s0.type !== "set_word" || s1.type !== "set_word"
        || s2.type !== "if") return null;
    const tempDef = getWordDefinition(s0.context, s0.txt);
    const varDef = getWordDefinition(s1.context, s1.txt);
    if (tempDef?.type !== "value" || varDef?.type !== "value"
        || tempDef === varDef) return null;
    const variable = varDef as VarDefinitionValue;
    if (variable === registerVar
        || (variable.out !== "number"
            && variable.out !== "byte")) return null;
    const topBit = variable.out === "number" ? 32768n : 128n;
    const band = unwrapGroup(s0.childs[0]);
    const shl = unwrapGroup(s1.childs[0]);
    const cond = unwrapGroup(s2.childs[0]);
    const isVar = (t: Token) => {
        const u = unwrapGroup(t);
        return u.type === "word" && u.childs.length === 0
            && getWordDefinition(u.context, u.txt) === varDef;
    };
    const isTemp = (t: Token) => {
        const u = unwrapGroup(t);
        return u.type === "word" && u.childs.length === 0
            && getWordDefinition(u.context, u.txt) === tempDef;
    };
    if (band.type !== "band" || band.childs.length !== 2
        || !isVar(band.childs[0])
        || literalShiftCount(band.childs[1]) !== topBit) return null;
    if (shl.type !== "shl" || shl.childs.length !== 2
        || !isVar(shl.childs[0])
        || literalShiftCount(shl.childs[1]) !== 1n) return null;
    if (cond.type !== "eq" || cond.childs.length !== 2
        || !isTemp(cond.childs[0])
        || literalShiftCount(cond.childs[1]) !== topBit) return null;
    // Temp dead after the if, in this block.
    let tempRead = false;
    const scan = (t: Token) => {
        if (t.type === "word" && t.childs.length === 0
            && getWordDefinition(t.context, t.txt) === tempDef) {
            tempRead = true;
        }
        for (const child of t.childs) scan(child);
    };
    scan(s2.childs[1]);
    for (const rest of statements.slice(i + 3)) scan(rest);
    if (tempRead) return null;
    const slot = slotLabel(variable);
    const done = newLabel("carry_shift_done");
    return [
        "REC", `LDA ${slot}+1`, `ADC ${slot}+1`,
        `STA ${slot}+1`,
        ...(variable.out === "number"
            ? [`LDA ${slot}`, `ADC ${slot}`, `STA ${slot}`]
            : []),
        `BNC ${done}`,
        ...compileNode(s2.childs[1]),
        ...discardWords(valueWords(s2.childs[1])),
        `${done}:`,
    ];
}

function compileStatements(
    statements: Token[], keepLastValue: boolean,
): Assembly {
    const lines: Assembly = [];
    statementDepth++;
    for (let i = 0; i < statements.length; i++) {
        const child = statements[i];
        const stmt = unwrapGroup(child);
        const fused = carryShiftFusion(statements, i);
        if (fused !== null) {
            lines.push(...fused);
            i += 2;
            continue;
        }
        const known = stmt.type === "while"
            ? literalAssignment(statements[i - 1]) : null;
        const counted = known !== null
            ? compileCountedWhile(stmt, known) : null;
        lines.push(...(counted ?? compileNode(child)));
        // A top-level literal array definition proves
        // its length from here on (see knownArrayLen).
        if (statementDepth === 1 && functionStack.length === 0
            && !pokeUnsafe && stmt.type === "lit_word") {
            const def = getWordDefinition(stmt.context, stmt.txt);
            const init = stmt.childs[0] !== undefined
                ? unwrapGroup(stmt.childs[0]) : undefined;
            if (def?.type === "value" && init !== undefined
                && !unsafeArrayDefs.has(
                    def as VarDefinitionValue)) {
                let len: number | null = null;
                if (init.type === "array"
                    && init.childs.length >= 1) {
                    const n = unwrapGroup(init.childs[0]);
                    if (n.type === "literal"
                        && n.out !== "string" && n.out !== "bool") {
                        const v = parseLiteralBigInt(n.txt);
                        if (v >= 0n && v <= 65535n) len = Number(v);
                    }
                } else if (init.type === "array_block") {
                    len = init.childs.length;
                }
                if (len !== null) {
                    knownArrayLen.set(
                        def as VarDefinitionValue, len);
                }
            }
        }
        const last = i === statements.length - 1;
        const words = valueWords(child);
        if (!last || !keepLastValue) {
            lines.push(...discardWords(words));
        }
    }
    statementDepth--;
    return lines;
}

function compileBlock(token: Token): Assembly {
    return compileStatements(token.childs, true);
}

// Test and discard the stack-top word: jump if zero.
// hi|lo in A, U walked past the word either way.
function testTopJumpFalse(label: string): Assembly {
    return [
        "LDA (U)", "INC U", "ORA (U)", "INC U", `BZ ${label}`,
    ];
}

function compileCondJumpFalse(token: Token, label: string): Assembly {
    const inline = inlineCondJumpFalse(token, label);
    if (inline !== null) return inline;
    return [
        ...compileNode(token),
        ...testTopJumpFalse(label),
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
    if (wordsOf(type) > 2) {
        return [...pushImm(offset),
            ...runtimeCall(`LOADWIDE${wordsOf(type) * 2}`)];
    }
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

// Counted loop with the counter resident in X.
//
// The counted forms the language actually writes --
// `loop i n [...]` (the std macro expands to a while
// with a hygienic limit slot) and the hand-written
// `while i < 76 [... i: i + 1]` -- share one shape:
// an unsigned Byte/Number variable compared against
// a literal or a same-type variable, incremented by
// one as the body's last statement, never assigned
// elsewhere in the body. That shape compiles to a
// register loop instead of the stack-machine test
// (load slot, push limit, SJP RT_LT16, test top):
//
//   - X holds the counter for the whole loop; reads
//     of the variable push X register-direct, the
//     increment is INC X, the test is an inline
//     unsigned compare of X against the limit (the
//     limit slot is re-read every test, so a body
//     that moves the limit variable keeps the plain
//     while semantics; the macro's hygienic limit
//     simply never moves).
//   - X is scratch for every runtime routine (the
//     threaded calls POP X for their inline operand),
//     so each SJP in the body is wrapped in PSH X /
//     POP X. A user-function call additionally syncs
//     the slot before and reloads X after: the callee
//     may read or assign the variable through its
//     slot, exactly as in the plain form.
//   - The slot is synced once at loop exit, so the
//     variable's value after the loop is the plain
//     form's (the first value failing the test).
//
// Nested loops are welcome: an inner counted loop
// syncs the outer counter to its slot, saves X on
// the hardware stack, runs with its own counter in
// X (outer reads inside go through the synced slot),
// then reloads X from the slot, so even a callee
// assigning the outer counter is honoured. Plain
// while/foreach bodies keep the outer counter in X
// with the usual spill around calls. The increment
// may also stride: `j: j + step` or `j: j + 3` on a
// Number counter compiles to an add of the step
// slot/immediate to X, which is what lets the sieve
// inner loop carry a derived cursor (below).
//
// Refused (plain while instead): assignment of the
// counter elsewhere, address-taking of the counter,
// asm, return, function definitions, tail calls,
// signed or wide counters, a Byte counter striding
// by more than one (its wrap is not X's wrap).
// Semantics are identical to the plain form in both
// modes; when this is the only comparison, RT_LT16
// leaves the image through the usual runtime DCE.
function unwrapGroup(token: Token): Token {
    let inner = token;
    while ((inner.type === "group" || inner.type === "block")
        && inner.childs.length === 1) inner = inner.childs[0];
    return inner;
}

function countedShape(token: Token): {
    def: VarDefinitionValue,
    limitImm: number | null,
    limitDef: VarDefinitionValue | null,
    stepImm: number | null,
    stepDef: VarDefinitionValue | null,
    body: Token[],
} | null {
    const cond = unwrapGroup(token.childs[0]);
    if (cond.type !== "lt" || cond.childs.length !== 2) return null;
    const left = unwrapGroup(cond.childs[0]);
    if (left.type !== "word" || left.childs.length !== 0) return null;
    const def = getWordDefinition(left.context, left.txt);
    if (def?.type !== "value") return null;
    const counter = def as VarDefinitionValue;
    if (counter.out !== "byte" && counter.out !== "number") return null;
    let limitImm: number | null = null;
    let limitDef: VarDefinitionValue | null = null;
    const right = unwrapGroup(cond.childs[1]);
    if (right.type === "literal" && right.out !== "string"
        && right.out !== "bool") {
        const value = parseLiteralBigInt(right.txt);
        if (value < 0n || value > 65535n) return null;
        limitImm = Number(value);
    } else if (right.type === "word" && right.childs.length === 0) {
        const rdef = getWordDefinition(right.context, right.txt);
        if (rdef?.type !== "value") return null;
        if ((rdef as VarDefinitionValue).out !== counter.out) return null;
        if (rdef === counter) return null;
        limitDef = rdef as VarDefinitionValue;
    } else return null;
    const bodyToken = token.childs[1];
    const statements = (bodyToken.type === "block"
        || bodyToken.type === "group")
        ? bodyToken.childs : [bodyToken];
    if (statements.length === 0) return null;
    // Last statement advances the counter: `inc i`,
    // `i: i + 1`, or a stride `i: i + step` /
    // `i: i + 3` with optional casts. A stride other
    // than one needs a Number counter: a Byte counter
    // wraps at 256, X does not, and the exit test
    // would diverge from the plain form.
    const last = unwrapGroup(statements[statements.length - 1]);
    let stepImm: number | null = null;
    let stepDef: VarDefinitionValue | null = null;
    if (last.type === "inc" && last.childs.length === 1) {
        const target = unwrapGroup(last.childs[0]);
        if (target.type === "word"
            && getWordDefinition(target.context, target.txt) === counter) {
            stepImm = 1;
        }
    } else if (last.type === "set_word"
        && getWordDefinition(last.context, last.txt) === counter) {
        let rhs = unwrapGroup(last.childs[0]);
        while (rhs.type.startsWith("cast_")) rhs = unwrapGroup(rhs.childs[0]);
        if (rhs.type === "plus" && rhs.childs.length === 2) {
            const [a, b] = rhs.childs.map(unwrapGroup);
            const isSelf = (t: Token) => t.type === "word"
                && t.childs.length === 0
                && getWordDefinition(t.context, t.txt) === counter;
            const other = isSelf(a) ? b : isSelf(b) ? a : null;
            if (other !== null && other.type === "literal"
                && other.out !== "string" && other.out !== "bool") {
                const value = parseLiteralBigInt(other.txt);
                if (value >= 0n && value <= 65535n) {
                    stepImm = Number(value);
                }
            } else if (other !== null && other.type === "word"
                && other.childs.length === 0) {
                const sdef = getWordDefinition(other.context, other.txt);
                if (sdef?.type === "value" && sdef !== counter
                    && (sdef as VarDefinitionValue).out === counter.out) {
                    stepDef = sdef as VarDefinitionValue;
                }
            }
        }
    }
    if (stepImm === null && stepDef === null) return null;
    if (counter.out === "byte" && stepImm !== 1) return null;
    // A Byte counter against a limit past 255 never
    // exits in the plain form (the increment wraps);
    // X would exit at the limit, so keep it plain.
    if (counter.out === "byte" && limitImm !== null
        && limitImm > 255) return null;
    // The rest of the body must not assign the counter,
    // take its address, or leave the loop sideways.
    // Nested loops are fine (see the header comment);
    // a foreach binder shadowing the counter's name
    // would overwrite it implicitly, so that one
    // shape stays plain.
    let ok = true;
    const scan = (t: Token) => {
        if (!ok || t.simBody) return;
        if (t.type === "asm" || t.type === "return"
            || t.type === "ref_block") ok = false;
        if (t.type === "foreach" && t.foreachInfo !== undefined
            && (t.foreachInfo.valueName === counter.token.txt
                || t.foreachInfo.indexName === counter.token.txt)) {
            ok = false;
        }
        if (t.type === "set_word" || t.type === "inc"
            || t.type === "dec") {
            const target = t.type === "set_word" ? t
                : unwrapGroup(t.childs[0]);
            if (getWordDefinition(target.context, target.txt)
                === counter) ok = false;
        }
        if (t.type === "lit_word"
            && getWordDefinition(t.context, t.txt) === counter) {
            ok = false;
        }
        if (t.type === "addr") {
            const inner = unwrapGroup(t.childs[0]);
            if (inner.type === "word"
                && getWordDefinition(inner.context, inner.txt)
                    === counter) ok = false;
        }
        if (t.type === "word" && t.tailCall === true) ok = false;
        for (const child of t.childs) scan(child);
    };
    for (const statement of statements.slice(0, -1)) scan(statement);
    if (!ok) return null;
    return { def: counter, limitImm, limitDef, stepImm, stepDef,
        body: statements.slice(0, -1) };
}

// Derived cursor: an access whose address moves
// with the counter every counted iteration --
// `poke 28749 - i peek 28748 - i` (the display
// scroll), `change flags i 1`, `data at i`, and the
// strided sieve inner loop `change flags j 0` with
// `j: j + step` -- keeps a cursor cell initialised
// once from the counter's starting value and
// advanced at the iteration end by the loop step
// (immediate ADM, or the step slot added in memory
// for a variable stride). The site itself is a
// direct Y-indirect load/store: no SUB16/ADD16
// address arithmetic, no PEEK/POKE/AT/CHANGE
// runtime call, and when those lose their last
// caller they leave the image through DCE. The
// cursor lives in memory, not Y, so runtime calls
// in the body cannot clobber it; Y is loaded per
// access. Only sites at the loop's own depth are
// cursor sites; a nested loop's accesses are its
// own business (its counted form plans its own
// cursors), and its element writes cannot disturb
// this cursor: the heap sits after every slot and
// cursor cell, so a bounds-trapped element store
// never reaches them.
//
// Conservative refusals (plain form instead): a
// user-function call anywhere in the body (the
// callee could reassign the array variable the
// cursor snapshots, or the counter itself), a
// non-cursor poke or set_arrow anywhere (unknown
// aliasing could write the base slot or the cursor
// cell), a non-cursor change at this depth,
// assignment of the array variable anywhere.
// Change bounds keep the plain trap: step-one loops
// maintain a remaining count (len - i) beside the
// cursor and test it at the store; stride loops
// compare the register counter against the length
// slot at the store, since a variable step can jump
// a remaining count past zero into wrap territory.
// Either way an out-of-range index traps at the
// same iteration, after the same earlier stores, as
// the plain form. At has no bounds check in the
// plain form and none here.
function affineAddress(
    token: Token, counter: VarDefinitionValue,
): { base: number, step: number } | null {
    const t = unwrapGroup(token);
    const isCounter = (x: Token) => {
        const u = unwrapGroup(x);
        return u.type === "word" && u.childs.length === 0
            && getWordDefinition(u.context, u.txt) === counter;
    };
    const literal = (x: Token): number | null => {
        const u = unwrapGroup(x);
        if (u.type !== "literal" || u.out === "string"
            || u.out === "bool") return null;
        const v = parseLiteralBigInt(u.txt);
        return v >= 0n && v <= 65535n ? Number(v) : null;
    };
    if (t.type === "plus" && t.childs.length === 2) {
        const [a, b] = t.childs;
        if (isCounter(a) && literal(b) !== null) {
            return { base: literal(b)!, step: 1 };
        }
        if (isCounter(b) && literal(a) !== null) {
            return { base: literal(a)!, step: 1 };
        }
    }
    if (t.type === "minus" && t.childs.length === 2) {
        const [a, b] = t.childs;
        if (isCounter(b) && literal(a) !== null) {
            return { base: literal(a)!, step: -1 };
        }
    }
    return null;
}

function planCursors(
    body: Token[], counter: VarDefinitionValue,
    stepImm: number | null, stepDef: VarDefinitionValue | null,
    startImm: number | null = null,
    limitImm: number | null = null,
): { sites: Map<Token, CursorSite>, init: Assembly,
    advance: Assembly, cursorAdvance: Assembly,
    cursorCells: { cell: string, amount: number }[],
    // Per-cell init lines and a direct-to-register
    // form of the same computation: a resident
    // cursor never needs its cell initialised, the
    // register is loaded straight from base +/-
    // counter, saving the cell store and reload.
    cellInit: Map<string, { lines: Assembly,
        reg: (r: string) => Assembly }> } | null {
    const sites = new Map<Token, CursorSite>();
    const byKey = new Map<string, CursorSite>();
    const init: Assembly = [];
    const cellInit = new Map<string, { lines: Assembly,
        reg: (r: string) => Assembly }>();
    const advance: Assembly = [];
    const cursorAdvance: Assembly = [];
    const slot = slotLabel(counter);
    const imm = (b: number) =>
        `#$${(b & 0xff).toString(16).toUpperCase().padStart(2, "0")}`;
    // cell = base +/- counter, in memory: no ADD16/
    // SUB16 runtime dragged in for the one-off init.
    const initAffine = (cell: string, base: number,
        step: number) => {
        // A proven start value makes the cursor's
        // first address a constant: load it direct
        // instead of base +/- counter slot arithmetic.
        if (startImm !== null) {
            const value = (base + step * startImm) & 0xffff;
            const lines: Assembly = [
                `LDA ${imm(value)}`, `STA ${cell}+1`,
                `LDA ${imm(value >> 8)}`, `STA ${cell}`];
            init.push(...lines);
            cellInit.set(cell, { lines, reg: (r) => [
                `LD ${r}L,${imm(value)}`,
                `LD ${r}H,${imm(value >> 8)}`] });
            return;
        }
        const op = step > 0 ? "ADC" : "SBC";
        const lines: Assembly = [
            step > 0 ? "REC" : "SEC", `LDA ${imm(base)}`,
            `${op} ${slot}+1`, `STA ${cell}+1`,
            `LDA ${imm(base >> 8)}`, `${op} ${slot}`,
            `STA ${cell}`];
        init.push(...lines);
        cellInit.set(cell, { lines, reg: (r) => [
            step > 0 ? "REC" : "SEC", `LDA ${imm(base)}`,
            `${op} ${slot}+1`, `STA ${r}L`,
            `LDA ${imm(base >> 8)}`, `${op} ${slot}`,
            `STA ${r}H`] });
    };
    // Advance a 16-bit cell by coeff * loop-step:
    // coeff is the element size (array cursor), -1
    // (remaining count) or the affine sign
    // (peek/poke cursor). An immediate step folds to
    // one ADM/ADC add; a variable step adds or
    // subtracts its slot |coeff| times in memory.
    // The step slot is read here, at the iteration
    // end, exactly where the counter increment reads
    // it, so a body that moves the step variable
    // moves cursor and counter together.
    const advanceBy = (cell: string, coeff: number,
        offset = 0, dest: Assembly = advance) => {
        const hi = offset === 0 ? cell : `${cell}+${offset}`;
        const lo = `${cell}+${offset + 1}`;
        if (stepImm !== null) {
            const total = (coeff * stepImm) & 0xffff;
            if (total === 0) return;
            if (total < 256 || total > 0xff00) {
                const done = newLabel("cursor_adv");
                if (total < 256) {
                    dest.push(
                        `ADM ${lo},${imm(total)}`,
                        `BNC ${done}`, `ADM ${hi},#$01`,
                        `${done}:`);
                } else {
                    dest.push(
                        `ADM ${lo},${imm(total)}`,
                        `BC ${done}`, `ADM ${hi},#$FF`,
                        `${done}:`);
                }
            } else {
                dest.push("REC", `LDA ${lo}`,
                    `ADC ${imm(total)}`, `STA ${lo}`,
                    `LDA ${hi}`, `ADC ${imm(total >> 8)}`,
                    `STA ${hi}`);
            }
            return;
        }
        const stepSlot = slotLabel(stepDef!);
        for (let n = 0; n < Math.abs(coeff); n++) {
            if (coeff > 0) {
                dest.push("REC", `LDA ${lo}`,
                    `ADC ${stepSlot}+1`, `STA ${lo}`,
                    `LDA ${hi}`, `ADC ${stepSlot}`,
                    `STA ${hi}`);
            } else {
                dest.push("SEC", `LDA ${lo}`,
                    `SBC ${stepSlot}+1`, `STA ${lo}`,
                    `LDA ${hi}`, `SBC ${stepSlot}`,
                    `STA ${hi}`);
            }
        }
    };
    let ok = true;
    const assigned = new Set<string>();
    const scan = (t: Token, depth: number) => {
        if (!ok || t.simBody) return;
        if (t.type === "word" && t.functionSignature) ok = false;
        if (t.type === "set_arrow") ok = false;
        if ((t.type === "poke" || t.type === "peek")
            && depth === 0) {
            const addr = affineAddress(t.childs[0], counter);
            if (addr === null) {
                if (t.type === "poke") ok = false;
            } else {
                // One cursor per step: sites whose base
                // differs by a small constant share it
                // with an INC/DEC Y offset at the site
                // (scroll dst = src + 1), halving the
                // init/advance/cell cost. In speed mode
                // a page-apart site keeps its own cursor
                // instead: the resident form then holds
                // the two areas in Y and U and the body
                // pays no INC/DEC YH walk per iteration,
                // which is the speed declaration. Compact
                // keeps the shared cursor, byte-first.
                let site: CursorSite | undefined;
                for (const candidate of byKey.values()) {
                    if (candidate.kind !== "peekpoke"
                        || candidate.step !== addr.step) continue;
                    const diff = addr.base
                        - (candidate as CursorSite & { base: number }).base;
                    const high = Math.round(diff / 256);
                    const offset = diff - high * 256;
                    if (Math.abs(offset) <= 4
                        && Math.abs(high) <= 2
                        && (compact || high === 0)) {
                        site = { ...candidate, yOffset: offset,
                            yHighOffset: high };
                        break;
                    }
                }
                if (site === undefined) {
                    const fresh = { cell: extraSlot(2),
                        step: addr.step, kind: "peekpoke" as const,
                        elemSize: 1, elemType: "byte" as ValueType,
                        remaining: null, lenSlot: null, boundsProven: false,
                        yOffset: 0, yHighOffset: 0, base: addr.base };
                    byKey.set(`pp:${addr.base}:${addr.step}`, fresh);
                    initAffine(fresh.cell, addr.base, addr.step);
                    advanceBy(fresh.cell, addr.step, 0, cursorAdvance);
                    site = fresh;
                }
                sites.set(t, site);
            }
        }
        if (t.type === "poke" && depth > 0) ok = false;
        if ((t.type === "at" || t.type === "change")
            && depth === 0) {
            const childType = getReturnTypeOfAWord(t.childs[0]);
            const index = unwrapGroup(t.childs[1]);
            const isCounterIndex = index.type === "word"
                && index.childs.length === 0
                && getWordDefinition(index.context, index.txt)
                    === counter;
            const baseWord = unwrapGroup(t.childs[0]);
            const baseDef = baseWord.type === "word"
                && baseWord.childs.length === 0
                ? getWordDefinition(baseWord.context, baseWord.txt)
                : undefined;
            const elemType = isArrayLikeType(childType)
                ? childType[1] : undefined;
            const size = elemType !== undefined
                ? elemSize(elemType) : 0;
            if (isCounterIndex && baseDef?.type === "value"
                && elemType !== undefined
                && (size === 1 || size === 2)
                && !(t.type === "change"
                    && Array.isArray(childType)
                    && childType[0] === "romarray")) {
                const key = `arr:${slotLabel(baseDef as VarDefinitionValue)}`;
                let site = byKey.get(key);
                if (site === undefined) {
                    const base = slotLabel(
                        baseDef as VarDefinitionValue);
                    const unit = stepImm === 1;
                    const knownLen = knownArrayLen.get(
                        baseDef as VarDefinitionValue);
                    const boundsProven = limitImm !== null
                        && knownLen !== undefined
                        && knownLen >= limitImm;
                    site = { cell: extraSlot(
                            unit && !boundsProven ? 4 : 2),
                        step: size, kind: "array",
                        elemSize: size, elemType,
                        remaining: null,
                        lenSlot: unit || boundsProven
                            ? null : `${base}+2`,
                        boundsProven,
                        yOffset: 0, yHighOffset: 0 };
                    byKey.set(key, site);
                    // cell = addr + counter*size;
                    // cell+2 = remaining = len - counter.
                    // A proven start turns counter*size
                    // and the remaining subtraction into
                    // immediate operands.
                    const offset = startImm === null
                        ? null : startImm * size;
                    const cellLines: Assembly = offset !== null
                        ? ["REC", `LDA ${base}+1`,
                            `ADC ${imm(offset)}`,
                            `STA ${site.cell}+1`,
                            `LDA ${base}`,
                            `ADC ${imm(offset >> 8)}`,
                            `STA ${site.cell}`]
                        : [];
                    if (offset === null) {
                        for (let n = 0; n < size; n++) {
                            if (n === 0) {
                                cellLines.push("REC",
                                    `LDA ${base}+1`,
                                    `ADC ${slot}+1`,
                                    `STA ${site.cell}+1`,
                                    `LDA ${base}`,
                                    `ADC ${slot}`,
                                    `STA ${site.cell}`);
                            } else {
                                cellLines.push("REC",
                                    `LDA ${site.cell}+1`,
                                    `ADC ${slot}+1`,
                                    `STA ${site.cell}+1`,
                                    `LDA ${site.cell}`,
                                    `ADC ${slot}`,
                                    `STA ${site.cell}`);
                            }
                        }
                    }
                    init.push(...cellLines);
                    cellInit.set(site.cell, {
                        lines: cellLines, reg: (r) => {
                            if (offset !== null) {
                                return ["REC", `LDA ${base}+1`,
                                    `ADC ${imm(offset)}`,
                                    `STA ${r}L`,
                                    `LDA ${base}`,
                                    `ADC ${imm(offset >> 8)}`,
                                    `STA ${r}H`];
                            }
                            const lines: Assembly = [
                                "REC", `LDA ${base}+1`,
                                `ADC ${slot}+1`, `STA ${r}L`,
                                `LDA ${base}`, `ADC ${slot}`,
                                `STA ${r}H`];
                            for (let n = 1; n < size; n++) {
                                lines.push("REC", `LDA ${r}L`,
                                    `ADC ${slot}+1`, `STA ${r}L`,
                                    `LDA ${r}H`, `ADC ${slot}`,
                                    `STA ${r}H`);
                            }
                            return lines;
                        } });
                    if (stepImm === 1 && !boundsProven) {
                        init.push("SEC", `LDA ${base}+3`,
                            startImm !== null
                                ? `SBC ${imm(startImm)}`
                                : `SBC ${slot}+1`,
                            `STA ${site.cell}+3`,
                            `LDA ${base}+2`,
                            startImm !== null
                                ? `SBC ${imm(startImm >> 8)}`
                                : `SBC ${slot}`,
                            `STA ${site.cell}+2`);
                        advanceBy(site.cell, -1, 2);
                    }
                    advanceBy(site.cell, size, 0, cursorAdvance);
                }
                if (t.type === "change" && stepImm === 1
                    && !site.boundsProven) {
                    site.remaining = `${site.cell}+2`;
                }
                sites.set(t, site);
            } else if (t.type === "change") {
                ok = false;
            }
        }
        if (t.type === "set_word" || t.type === "lit_word") {
            // Assigning an array variable a cursor
            // snapshots would diverge, wherever in the
            // body (nested loops included) and whether
            // before or after the site: collect every
            // assigned slot, check against the planned
            // bases after the scan.
            const def = getWordDefinition(t.context, t.txt);
            if (def?.type === "value") {
                assigned.add(
                    slotLabel(def as VarDefinitionValue));
            }
        }
        const childDepth = depth
            + (t.type === "while" || t.type === "foreach"
                ? 1 : 0);
        for (const child of t.childs) scan(child, childDepth);
    };
    for (const statement of body) scan(statement, 0);
    for (const key of byKey.keys()) {
        if (key.startsWith("arr:")
            && assigned.has(key.slice(4))) ok = false;
    }
    if (!ok || sites.size === 0) return null;
    const byCell = new Map<string, number>();
    for (const site of sites.values()) {
        if (!byCell.has(site.cell)) {
            byCell.set(site.cell,
                stepImm !== null ? site.step * stepImm : 0);
        }
    }
    return { sites, init, advance, cursorAdvance,
        cursorCells: stepImm !== null
            ? [...byCell].map(([cell, amount]) =>
                ({ cell, amount }))
            : [], cellInit };
}

function cursorLoadY(site: CursorSite): Assembly {
    return [`LDA ${site.cell}`, "STA YH",
        `LDA ${site.cell}+1`, "STA YL",
        ...Array.from({ length: Math.abs(site.yHighOffset) },
            () => site.yHighOffset > 0 ? "INC YH" : "DEC YH"),
        ...Array.from({ length: Math.abs(site.yOffset) },
            () => site.yOffset > 0 ? "INC Y" : "DEC Y")];
}

function compileCountedWhile(
    token: Token,
    known?: { def: VarDefinitionValue, value: number } | null,
): Assembly | null {
    // No X-resident counter across a sideways loop
    // jump: the slot writeback is a structured-exit
    // action a jump would strand. Plain while instead.
    if (loopBodyHasAnyJump(token)) return null;
    const shape = countedShape(token);
    if (shape === null) return null;
    const { def, limitImm, limitDef, stepImm, stepDef, body } = shape;
    const startImm = known !== null && known !== undefined
        && known.def === def ? known.value : null;
    // A proven start at or past a literal limit is a
    // zero-trip loop: the slot already holds the
    // plain form's exit value and the body never
    // runs, so nothing is emitted at all.
    if (startImm !== null && limitImm !== null
        && startImm >= limitImm) return [];
    const slot = slotLabel(def);
    const start = newLabel("counted_start");
    const bodyLabel = newLabel("counted_body");
    const end = newLabel("counted_end");
    const imm = (b: number) =>
        `#$${(b & 0xff).toString(16).toUpperCase().padStart(2, "0")}`;
    // Economical test, fallthrough into the body:
    // branch to end only, never jump over it. A byte
    // limit needs no high-byte compare against zero
    // (BNZ alone: XH nonzero means X >= 256 > limit),
    // and a Byte counter's XH is invariantly zero
    // (slot hi byte is masked on every store, reloads
    // after user calls included; the limit is at most
    // 255, so the increment exits before any wrap),
    // so its test is the low byte alone: three
    // instructions where the general form had eight.
    const test: Assembly = def.out === "byte"
        ? ["LDA XL",
            limitImm !== null
                ? `CPA ${imm(limitImm & 0xff)}`
                : `CPA ${slotLabel(limitDef!)}+1`,
            `BC ${end}`]
        : limitImm !== null && limitImm <= 255
        ? ["LDA XH", `BNZ ${end}`, "LDA XL",
            `CPA ${imm(limitImm)}`, `BC ${end}`]
        : limitImm !== null
        ? ["LDA XH", `CPA ${imm(limitImm >> 8)}`, `BNC ${bodyLabel}`,
            `BNZ ${end}`, "LDA XL", `CPA ${imm(limitImm & 0xff)}`,
            `BC ${end}`]
        : ["LDA XH", `CPA ${slotLabel(limitDef!)}`,
            `BNC ${bodyLabel}`, `BNZ ${end}`,
            "LDA XL", `CPA ${slotLabel(limitDef!)}+1`,
            `BC ${end}`];
    const cursors = planCursors(
        body, def, stepImm, stepDef, startImm, limitImm);
    const previous = registerVar;
    const previousSites = cursorSites;
    registerVar = def;
    if (cursors !== null) cursorSites = cursors.sites;
    const bodyLines: Assembly = [];
    for (const statement of body) {
        bodyLines.push(...compileNode(statement));
        bodyLines.push(...discardWords(valueWords(statement)));
    }
    registerVar = previous;
    cursorSites = previousSites;
    // Resident cursors: up to two cursor cells, an
    // immediate step and a straight-line body with no
    // call, branch or other Y/U writer keep the
    // cursors in Y and U across iterations, the way
    // the hand-written scroll keeps its pointers in
    // registers. U is the data-stack pointer, so the
    // two-cursor form saves it on the hardware stack
    // before the loop and restores it after; the body
    // must not touch the data stack at all (no call,
    // no (U) access outside a cursor site), which
    // the scan below enforces line by line. Site
    // reloads become INC/DEC walks from the tracked
    // register position; the cell advance becomes
    // the walk to the next iteration's origin. Any
    // doubt keeps the cell form: Y and U are scratch
    // and stack everywhere else.
    let resident: { init: Assembly, advance: Assembly,
        restore: Assembly, skipInit: Assembly[],
        lop: boolean } | null = null;
    // LOP allocation: a down-count loop whose body
    // never reads the counter can count trips in UL
    // with the LH5801 LOP instruction (decrement UL,
    // branch back while the old value was nonzero:
    // 11 cycles taken against DEC XL + BNZ at 16),
    // freeing X for the second resident cursor. The
    // cursors then live in X and Y (one cursor: Y)
    // and U is saved around the loop like the old
    // second-cursor form. Any X or U touch in the
    // body outside the cursor sites keeps the old
    // Y/U allocation and X counter, so this is a
    // pure register-allocation choice, never a
    // semantic one. The body-length bound keeps the
    // backward LOP offset inside its 255-byte range
    // (40 short straight-line instructions at most).
    const lopCandidate = cursors !== null
        && stepImm === 1 && limitImm !== null
        && limitImm >= 1 && limitImm <= 255
        && bodyLines.length <= 40
        && !bodyLines.some((line) =>
            line === "LDA XH" || line === "LDA XL"
            || /(^| )(XH|XL|UH|UL)( |$|,)|\(X\)|\(U\)|^(INC|DEC) [XU]$/
                .test(line));
    if (cursors !== null
        && cursors.cursorCells.length >= 1
        && cursors.cursorCells.length <= 2
        && cursors.cursorCells.every(
            (c) => Math.abs(c.amount) <= 4)) {
        const regs = lopCandidate
            ? (cursors.cursorCells.length === 2
                ? ["X", "Y"] : ["Y"])
            : ["Y", "U"];
        const cells = cursors.cursorCells;
        const out: Assembly = [];
        const pos = cells.map(() => ({ high: 0, off: 0 }));
        let current = -1, okResident = true;
        const walk = (k: number, toHigh: number,
            toOff: number) => {
            const r = regs[k], p = pos[k];
            while (p.high < toHigh) {
                out.push(`INC ${r}H`); p.high++;
            }
            while (p.high > toHigh) {
                out.push(`DEC ${r}H`); p.high--;
            }
            while (p.off < toOff) {
                out.push(`INC ${r}`); p.off++;
            }
            while (p.off > toOff) {
                out.push(`DEC ${r}`); p.off--;
            }
        };
        for (let i = 0; i < bodyLines.length && okResident; i++) {
            const line = bodyLines[i];
            const k = cells.findIndex((c) =>
                line === `LDA ${c.cell}`
                && bodyLines[i + 1] === "STA YH"
                && bodyLines[i + 2] === `LDA ${c.cell}+1`
                && bodyLines[i + 3] === "STA YL");
            if (k >= 0) {
                i += 3;
                let toHigh = 0, toOff = 0;
                while (bodyLines[i + 1] === "INC YH"
                    || bodyLines[i + 1] === "DEC YH") {
                    toHigh += bodyLines[++i] === "INC YH" ? 1 : -1;
                }
                while (bodyLines[i + 1] === "INC Y"
                    || bodyLines[i + 1] === "DEC Y") {
                    toOff += bodyLines[++i] === "INC Y" ? 1 : -1;
                }
                walk(k, toHigh, toOff);
                current = k;
                continue;
            }
            if (/^(SJP|PSH|POP) /.test(line) || line.endsWith(":")
                || /^(B[A-Z]+|JMP) /.test(line)
                || line.startsWith("; nested")) {
                okResident = false;
                break;
            }
            // Post-increment/decrement fold: the
            // LH5801 load/store through a register can
            // walk it in the same instruction, the way
            // the hand scroll copies with (X)-/(Y)-.
            // LDA (r) / INC r is LDA (r)+, STA (r) /
            // DEC r is STA (r)-, and the copy shape
            // DEC r / LDA (r) / INC r / STA (r) (walk
            // to src, load, walk to dst, store) is
            // DEC r / LDA (r)+ / STA (r)-, leaving the
            // register at src so the advance walk to
            // the next origin is often empty.
            if (current >= 0
                && (line === "LDA (Y)" || line === "STA (Y)")
                && (bodyLines[i + 1] === "INC Y"
                    || bodyLines[i + 1] === "DEC Y")) {
                const r = regs[current], p = pos[current];
                const step = bodyLines[i + 1] === "INC Y" ? 1 : -1;
                if (line === "LDA (Y)" && step === 1
                    && bodyLines[i + 2] === "STA (Y)"
                    && out[out.length - 1] === `DEC ${r}`) {
                    out.push(`LDA (${r})+`, `STA (${r})-`);
                    i += 2;
                    continue;
                }
                if (line === "LDA (Y)" && step === -1
                    && bodyLines[i + 2] === "STA (Y)"
                    && out[out.length - 1] === `INC ${r}`) {
                    out.push(`LDA (${r})-`, `STA (${r})`);
                    p.off--;
                    i += 2;
                    continue;
                }
                // Page-apart copy: INC rH walked to the
                // second area's src, the store walks
                // back a page after it. STA (r)- leaves
                // src, so the advance walk is empty.
                if (line === "LDA (Y)" && step === 1
                    && bodyLines[i + 2] === "STA (Y)"
                    && bodyLines[i + 3] === "DEC YH"
                    && out[out.length - 1] === `INC ${r}H`) {
                    out.push(`LDA (${r})+`, `STA (${r})-`,
                        `DEC ${r}H`);
                    p.high--;
                    i += 3;
                    continue;
                }
                if (line === "LDA (Y)" && step === -1
                    && bodyLines[i + 2] === "STA (Y)"
                    && bodyLines[i + 3] === "INC YH"
                    && out[out.length - 1] === `DEC ${r}H`) {
                    out.push(`LDA (${r})-`, `STA (${r})`,
                        `INC ${r}H`);
                    p.high++;
                    p.off--;
                    i += 3;
                    continue;
                }
                out.push(line.replace("(Y)",
                    `(${r})${step > 0 ? "+" : "-"}`));
                p.off += step;
                i += 1;
                continue;
            }
            // Cursor-site traffic through the current
            // register: INC/DEC and indirect load/store
            // spelled with Y in the cell form.
            if (current >= 0
                && /^(INC Y|DEC Y|INC YH|DEC YH|LDA \(Y\)|STA \(Y\))$/
                    .test(line)) {
                const r = regs[current], p = pos[current];
                if (line === "INC Y") p.off++;
                else if (line === "DEC Y") p.off--;
                else if (line === "INC YH") p.high++;
                else if (line === "DEC YH") p.high--;
                out.push(line.replace("Y", r));
                continue;
            }
            // Any other Y/U touch is a writer we do not
            // track: keep the cell form.
            if (/(^| )(YH|YL|UH|UL)( |$|,)|\(Y\)|\(U\)|^(INC|DEC) [YU]$/
                    .test(line)) {
                okResident = false;
                break;
            }
            out.push(line);
        }
        if (okResident) {
            const advanceOut: Assembly = [];
            const saved = out.length;
            cells.forEach((c, k) => walk(k, 0, c.amount));
            advanceOut.push(...out.splice(saved));
            // Fold a trailing store/load with the
            // advance walk across the body boundary:
            // STA (r) / DEC rH / DEC r is STA (r)- /
            // DEC rH (the page-apart second copy).
            const combined = [...out, ...advanceOut];
            advanceOut.length = 0;
            for (let i = 0; i + 2 < combined.length; i++) {
                const m = combined[i].match(
                    /^(LDA|STA) \(([XYU])\)$/);
                if (m && combined[i + 1]
                        .match(new RegExp(
                            `^(INC|DEC) ${m[2]}H$`))
                    && combined[i + 2]
                        .match(new RegExp(
                            `^(INC|DEC) ${m[2]}$`))) {
                    const sign = combined[i + 2]
                        .startsWith("INC") ? "+" : "-";
                    combined.splice(i, 3,
                        `${m[1]} (${m[2]})${sign}`,
                        combined[i + 1]);
                }
            }
            bodyLines.length = 0;
            bodyLines.push(...(cells.length === 2
                ? combined.map((line) =>
                    /^(INC|DEC) U[H]?$/.test(line)
                    || /^(LDA|STA) \(U\)[+-]?$/.test(line)
                        ? `${line} ; resident cursor U`
                        : line)
                : combined));
            // Direct register init: compute base +/-
            // counter straight into Y/U and skip the
            // cell init entirely (the cell is never
            // read while resident). Any cell without a
            // direct form keeps the load-from-cell.
            const direct = cells.every(
                (c) => cursors.cellInit.has(c.cell));
            resident = {
                lop: lopCandidate,
                init: [
                    ...(cells.length === 2 || lopCandidate
                        ? ["PSH U ; resident cursor U"] : []),
                    ...(direct
                        ? cells.flatMap((c, k) =>
                            cursors.cellInit.get(c.cell)!
                                .reg(regs[k]))
                        : cells.flatMap((c, k) => [
                            `LDA ${c.cell}`, `STA ${regs[k]}H`,
                            `LDA ${c.cell}+1`,
                            `STA ${regs[k]}L`])),
                ].map((line) => (cells.length === 2
                        || lopCandidate)
                    && /\b(UH|UL)\b/.test(line)
                    && !line.includes("; resident cursor U")
                    ? `${line} ; resident cursor U` : line),
                advance: advanceOut,
                restore: cells.length === 2 || lopCandidate
                    ? ["POP U ; resident cursor U"] : [],
                skipInit: direct ? cells.map((c) =>
                    cursors.cellInit.get(c.cell)!.lines) : [],
            };
        }
    }
    // Stride-resident cursor: one cursor cell, a
    // variable (or large immediate) step, and a body
    // with no call or stack traffic keeps the cursor
    // in Y across iterations, advanced by the step
    // slot in the register instead of reloading and
    // advancing its cell -- the sieve marking loop.
    // Branches inside the body (the bounds trap) are
    // fine: Y survives them. Any other Y/U writer
    // keeps the cell form.
    if (resident === null && cursors !== null
        && (stepDef !== null
            || (stepImm !== null && stepImm > 1))) {
        const cells = [...new Set(
            [...cursors.sites.values()].map(s => s.cell))];
        const site0 = [...cursors.sites.values()][0];
        if (cells.length === 1 && site0 !== undefined
            && site0.yOffset === 0 && site0.yHighOffset === 0
            && cursors.cellInit.has(cells[0])) {
            const cell = cells[0];
            const out: Assembly = [];
            let okStride = true;
            for (let i = 0; i < bodyLines.length && okStride; i++) {
                const line = bodyLines[i];
                if (line === `LDA ${cell}`
                    && bodyLines[i + 1] === "STA YH"
                    && bodyLines[i + 2] === `LDA ${cell}+1`
                    && bodyLines[i + 3] === "STA YL") {
                    i += 3;
                    continue;
                }
                if (/^(SJP|PSH|POP) /.test(line)
                    || line.startsWith("; nested")) {
                    okStride = false;
                    break;
                }
                if (/(^| )(YH|YL|UH|UL)( |$|,)|\(U\)|^(INC|DEC) [YU]$/
                        .test(line)) {
                    okStride = false;
                    break;
                }
                out.push(line);
            }
            if (okStride) {
                bodyLines.length = 0;
                bodyLines.push(...out);
                const advance: Assembly = [];
                for (let n = 0; n < Math.abs(site0.step); n++) {
                    if (stepDef !== null) {
                        const stepSlot = slotLabel(stepDef);
                        const carry = site0.step > 0
                            ? "REC" : "SEC";
                        const op = site0.step > 0 ? "ADC" : "SBC";
                        advance.push(carry, "LDA YL",
                            `${op} ${stepSlot}+1`, "STA YL",
                            "LDA YH", `${op} ${stepSlot}`,
                            "STA YH");
                    } else {
                        const amount = (site0.step * stepImm!)
                            & 0xffff;
                        advance.push("REC", "LDA YL",
                            `ADC ${imm(amount)}`, "STA YL",
                            "LDA YH", `ADC ${imm(amount >> 8)}`,
                            "STA YH");
                    }
                }
                resident = {
                    lop: false,
                    init: cursors.cellInit.get(cell)!.reg("Y"),
                    advance,
                    restore: [],
                    skipInit: [
                        cursors.cellInit.get(cell)!.lines],
                };
            }
        }
    }
    // Spill X around every call in the body. Threaded
    // calls carry inline DB/DW data after the SJP; the
    // POP X belongs after that data. User calls sync
    // the slot first and reload X after, so a callee
    // reading or assigning the counter sees and leaves
    // the plain-form value.
    // Runtime routines that provably never touch X
    // (audited bodies: A/U/Y only), plus the constant
    // shift bodies, need no spill. Consecutive
    // clobbering calls share one spill until X is read
    // again or a label could be jumped to.
    const xPreserving = (line: string) =>
        /^SJP RT_(PUSHY|POPY|PUSHIMM8|MASK8|BOOL16|NOT16|BNOT16|SEXT8)([ ;]|$)/.test(line) || /^SJP RT_C(SHL|SHR)/.test(line);
    const spilled: Assembly = [];
    let spilledX = false;
    let nestedDepth = 0;
    const unspill = () => {
        if (spilledX) { spilled.push("POP X"); spilledX = false; }
    };
    for (let i = 0; i < bodyLines.length; i++) {
        const line = bodyLines[i];
        // A nested counted loop saves and restores X
        // itself (markers below): spilling around its
        // calls again would only pay PSH/POP twice for
        // the inner counter.
        if (line === "; nested-counted-begin") {
            unspill();
            nestedDepth++;
            spilled.push(line);
            continue;
        }
        if (line === "; nested-counted-end") {
            nestedDepth--;
            spilled.push(line);
            continue;
        }
        if (nestedDepth > 0) {
            spilled.push(line);
            continue;
        }
        // A branch or label ends the spill run: a taken
        // branch must not skip the POP X, and a jump
        // target must not land inside a spilled region.
        if (line.endsWith(":")
            || /^(B[A-Z]+|JMP) /.test(line)) unspill();
        if (!line.startsWith("SJP ") || xPreserving(line)) {
            if (/^(LDA X[HL]|INC X|DEC X)/.test(line)) unspill();
            spilled.push(line);
            continue;
        }
        const userCall = line.startsWith("SJP fn_");
        if (userCall) {
            unspill();
            spilled.push("LDA XH", `STA ${slot}`,
                "LDA XL", `STA ${slot}+1`, "PSH X", line);
            while (i + 1 < bodyLines.length
                && /^(DB|DW) /.test(bodyLines[i + 1])) {
                spilled.push(bodyLines[++i]);
            }
            spilled.push("POP X",
                `LDA ${slot}`, "STA XH",
                `LDA ${slot}+1`, "STA XL");
            continue;
        }
        if (!spilledX) { spilled.push("PSH X"); spilledX = true; }
        spilled.push(line);
        while (i + 1 < bodyLines.length
            && /^(DB|DW) /.test(bodyLines[i + 1])) {
            spilled.push(bodyLines[++i]);
        }
    }
    unspill();
    const increment: Assembly = stepImm === 1 ? ["INC X"]
        : stepImm !== null
        ? ["REC", "LDA XL", `ADC ${imm(stepImm)}`, "STA XL",
            "LDA XH", `ADC ${imm(stepImm >> 8)}`, "STA XH"]
        : ["REC", "LDA XL", `ADC ${slotLabel(stepDef!)}+1`,
            "STA XL", "LDA XH", `ADC ${slotLabel(stepDef!)}`,
            "STA XH"];
    // Nested inside another counted loop: X holds the
    // outer counter. Sync it to its slot (outer reads
    // in here go through the slot), save X, and after
    // the loop reload X from the slot so a callee
    // that assigned the outer counter is honoured.
    // The markers tell the outer spill pass this
    // region already disciplines X itself.
    const outerSlot = previous !== null ? slotLabel(previous)
        : null;
    // Down-count form: a resident-cursor loop whose
    // body never reads the counter, stepping by one
    // to a byte limit, counts trips down in X instead
    // of testing up every iteration -- DEC XL / BNZ (DEC X itself sets no flags;
    // DEC XL does) replaces the five-instruction
    // test, the INC X and the JMP back, the way the
    // hand scroll loops on its counter register.
    // XL starts at limit - start; XH is don't-care
    // (nothing reads it: the body never reads the
    // counter, completion stores the limit itself,
    // a nested outer counter is reloaded from its
    // slot), so the entry guard is just the start
    // value against the byte limit: a nonzero high
    // byte (start >= 256 > limit; a Byte counter's
    // high byte is invariantly zero), a borrow
    // (start > limit) or a zero difference (start =
    // limit) skips to the exit with the slot
    // untouched, exactly the plain zero-trip value.
    // Completion stores the limit itself: the first
    // value failing the plain test. The body must
    // stay short enough for the backward branch
    // range; anything else keeps the up-count form.
    const downCount = resident !== null && stepImm === 1
        && limitImm !== null && limitImm >= 1
        && limitImm <= 255 && spilled.length <= 40
        && !spilled.some((line) =>
            line === "LDA XH" || line === "LDA XL");
    // LOP form of the down-count: UL starts at
    // trips - 1, because LOP branches while the
    // value before its decrement was nonzero, so a
    // single trip starts UL at zero and falls
    // through after the body. UH is don't-care:
    // LOP reads UL alone and the saved U is
    // restored after the loop.
    const lopCount = downCount && resident!.lop;
    const done = newLabel("counted_done");
    // Cursor init minus the cells a resident cursor
    // initialises straight into its register.
    const cursorInit: Assembly = [...(cursors?.init ?? [])];
    for (const skip of resident?.skipInit ?? []) {
        const at = cursorInit.findIndex((_, i) =>
            skip.every((line, j) => cursorInit[i + j] === line));
        if (at >= 0) cursorInit.splice(at, skip.length);
    }
    return [
        ...(outerSlot !== null
            ? ["; nested-counted-begin",
                "LDA XH", `STA ${outerSlot}`,
                "LDA XL", `STA ${outerSlot}+1`, "PSH X"]
            : []),
        ...cursorInit,
        ...(resident?.init ?? []),
        ...(downCount
            ? startImm !== null
                ? [lopCount
                    ? `LD UL,${imm(limitImm! - startImm - 1)} ; resident cursor U`
                    : `LD XL,${imm(limitImm! - startImm)}`]
                : [...(def.out === "byte" ? []
                    : [`LDA ${slot}`, `BNZ ${end}`]),
                    "SEC", `LDA ${imm(limitImm!)}`,
                    `SBC ${slot}+1`, `BNC ${end}`,
                    `BZ ${end}`,
                    ...(lopCount
                        ? ["DEA",
                            "STA UL ; resident cursor U"]
                        : ["STA XL"])]
            : startImm !== null
            ? [`LD XH,${imm(startImm >> 8)}`,
                `LD XL,${imm(startImm)}`]
            : [`LDA ${slot}`, "STA XH",
                `LDA ${slot}+1`, "STA XL"]),
        // A proven start below a literal limit makes
        // the first test true by construction: enter
        // the body direct, the test still guards every
        // later iteration.
        ...(startImm !== null && limitImm !== null
            && !downCount ? [`BRA ${bodyLabel}`] : []),
        `${start}:`,
        ...(downCount ? [] : test),
        `${bodyLabel}:`,
        ...spilled,
        ...(resident !== null ? resident.advance
            : cursors?.cursorAdvance ?? []),
        ...(cursors?.advance ?? []),
        ...(downCount
            ? [...(lopCount
                ? [`LOP ${bodyLabel} ; resident cursor U`]
                : ["DEC XL", `BNZ ${bodyLabel}`]),
                // Completion stores the limit's low
                // byte only: the guard already proved
                // the slot's high byte zero (a Byte
                // counter's invariant, or the BNZ end
                // path for Number), and the resident
                // body never writes the slot.
                `LDA ${imm(limitImm!)}`, `STA ${slot}+1`,
                `JMP ${done}`]
            : [...increment, `JMP ${start}`]),
        `${end}:`,
        ...(downCount ? [] : ["LDA XH", `STA ${slot}`,
            "LDA XL", `STA ${slot}+1`]),
        `${done}:`,
        ...(resident?.restore ?? []),
        ...(outerSlot !== null
            ? ["POP X", `LDA ${outerSlot}`, "STA XH",
                `LDA ${outerSlot}+1`, "STA XL",
                "; nested-counted-end"]
            : []),
    ];
}

// Hot local in place: `crc: crc shl 1`,
// `crc: [crc shl 1] bxor 4129` (the inner form is
// the same shape after one step), `x: x band 255`
// and friends compile to byte operations directly
// on the slot instead of load/push/runtime/store.
// This is the memory half of register allocation on
// a machine whose only free registers are scratch:
// the value never leaves its home, no stack traffic,
// no SJP, and when the runtime routine loses its
// last caller it leaves the image through DCE.
// Unsigned Byte/Number only; signed and wide types
// keep the generic path. The counted-loop counter
// is excluded: its home is X, not the slot.
function selfLiteralOp(
    def: VarDefinitionValue, rhs: Token,
): Assembly | null {
    if (def === registerVar) return null;
    if (def.out !== "byte" && def.out !== "number") return null;
    let inner = rhs;
    while (inner.type.startsWith("cast_")) {
        inner = unwrapGroup(inner.childs[0]);
    }
    inner = unwrapGroup(inner);
    if (!["band", "bor", "bxor", "shl", "shr"].includes(inner.type)) {
        return null;
    }
    let left = unwrapGroup(inner.childs[0]);
    while (left.type.startsWith("cast_")) {
        left = unwrapGroup(left.childs[0]);
    }
    const isSelf = left.type === "word" && left.childs.length === 0
        && getWordDefinition(left.context, left.txt) === def;
    if (!isSelf) {
        // `x: [x shl 1] bxor 4129`: do the inner
        // self-op in place first, then this one.
        if (inner.type === "bxor" || inner.type === "bor"
            || inner.type === "band") {
            const first = selfLiteralOp(def, inner.childs[0]);
            if (first === null) return null;
            const rest = selfLiteralOp(def, {
                ...inner,
                childs: [{ type: "word", txt: def.token.txt,
                    childs: [], context: def.token.context,
                    loc: inner.loc } as unknown as Token, inner.childs[1]],
            } as Token);
            return rest === null ? null : [...first, ...rest];
        }
        return null;
    }
    const slot = slotLabel(def);
    // `crc: crc bxor [[peek addr] shl 8]`: the byte
    // lands in the high half only, one EOR on the
    // slot instead of the stack XOR16 round trip.
    // Cursor peek/at and slot-byte sources alike.
    if (inner.type === "bxor" && def.out === "number") {
        let right = unwrapGroup(inner.childs[1]);
        while (right.type.startsWith("cast_")) {
            right = unwrapGroup(right.childs[0]);
        }
        if (right.type === "shl" && right.childs.length === 2
            && literalShiftCount(right.childs[1]) === 8n) {
            let src = unwrapGroup(right.childs[0]);
            while (src.type.startsWith("cast_")) {
                src = unwrapGroup(src.childs[0]);
            }
            const site = (src.type === "peek" || src.type === "at")
                ? cursorSites.get(src) : undefined;
            if (site !== undefined && site.elemSize === 1) {
                return [...cursorLoadY(site), "LDA (Y)",
                    `EOR ${slot}`, `STA ${slot}`];
            }
            const srcDef = slotWordDef(src);
            if (srcDef !== null && srcDef !== def) {
                return [`LDA ${slotLabel(srcDef)}+1`,
                    `EOR ${slot}`, `STA ${slot}`];
            }
        }
    }
    const count = literalShiftCount(inner.childs[1]);
    if (count === null) return null;
    const imm = (b: number) =>
        `#$${b.toString(16).toUpperCase().padStart(2, "0")}`;
    const bytes = def.out === "byte" ? [1] : [0, 1];
    if (inner.type === "shl" || inner.type === "shr") {
        const width = def.out === "byte" ? 8 : 16;
        if (count < 0n || count >= BigInt(width)) {
            return bytes.flatMap(i => ["LDA #$00", `STA ${slot}+${i}`]);
        }
        const lines: Assembly = [];
        for (let n = 0; n < Number(count); n++) {
            if (inner.type === "shl") {
                lines.push("REC",
                    `LDA ${slot}+1`, `ADC ${slot}+1`, `STA ${slot}+1`);
                if (def.out === "number") {
                    lines.push(`LDA ${slot}`, `ADC ${slot}`,
                        `STA ${slot}`);
                }
            } else {
                lines.push("REC");
                if (def.out === "number") {
                    lines.push(`LDA ${slot}`, "ROR", `STA ${slot}`);
                }
                lines.push(`LDA ${slot}+1`, "ROR", `STA ${slot}+1`);
            }
        }
        return lines;
    }
    const value = Number(count & 0xffffn);
    const op = ({ band: "AND", bor: "ORA", bxor: "EOR" } as Record<string, string>)[inner.type];
    const lines: Assembly = [];
    for (const i of bytes) {
        const byte = i === 0 ? value >> 8 : value & 0xff;
        if (inner.type === "band" && byte === 0xff) continue;
        if ((inner.type === "bor" || inner.type === "bxor")
            && byte === 0) continue;
        if (inner.type === "band" && byte === 0) {
            lines.push("LDA #$00", `STA ${slot}+${i}`);
            continue;
        }
        lines.push(`LDA ${slot}+${i}`, `${op} ${imm(byte)}`,
            `STA ${slot}+${i}`);
    }
    return lines;
}

// Inline condition test for the shapes hot loops
// write: `var < literal`, `var = literal` and the
// bit test `[var band <power of two>] = 0`, jumping
// to label when false, with no stack traffic and no
// comparison runtime. The counted counter compares
// in X; other unsigned Byte/Number variables compare
// in their slot. Returns null for every other shape.
function inlineCondJumpFalse(
    token: Token, label: string,
): Assembly | null {
    const cond = unwrapGroup(token);
    const imm = (b: number) =>
        `#$${b.toString(16).toUpperCase().padStart(2, "0")}`;
    // Bit test: [var band 2^k] = 0 is false when the
    // bit is set.
    if (cond.type === "eq" && cond.childs.length === 2) {
        const [a, b] = cond.childs.map(unwrapGroup);
        const band = a.type === "band" ? a : b.type === "band" ? b : null;
        const zero = band === a ? b : a;
        if (band !== null && zero.type === "literal"
            && parseLiteralBigInt(zero.txt) === 0n) {
            const target = unwrapGroup(band.childs[0]);
            const mask = literalShiftCount(band.childs[1]);
            if (target.type === "word" && target.childs.length === 0
                && mask !== null && mask > 0n
                && (mask & (mask - 1n)) === 0n && mask < 65536n) {
                const def = getWordDefinition(target.context, target.txt);
                if (def?.type === "value"
                    && ((def as VarDefinitionValue).out === "byte"
                        || (def as VarDefinitionValue).out === "number")) {
                    const bit = Number(mask);
                    const byteIndex = bit < 256 ? 1 : 0;
                    const byteMask = bit < 256 ? bit : bit >> 8;
                    if (def === registerVar) {
                        return [`LDA ${byteIndex === 0 ? "XH" : "XL"}`,
                            `AND ${imm(byteMask)}`, `BNZ ${label}`];
                    }
                    const slot = slotLabel(def as VarDefinitionValue);
                    return [`LDA ${slot}+${byteIndex}`,
                        `AND ${imm(byteMask)}`, `BNZ ${label}`];
                }
            }
        }
    }
    // Cursor byte compare: `[flags at i] = 1` inside
    // a counted loop tests the cursor byte direct,
    // no stack EQ16 round trip.
    if (cond.type === "eq" && cond.childs.length === 2) {
        const [a, b] = cond.childs.map(unwrapGroup);
        const at = a.type === "at" || a.type === "peek" ? a
            : b.type === "at" || b.type === "peek" ? b : null;
        const lit = at === a ? b : a;
        const site = at !== null ? cursorSites.get(at) : undefined;
        if (site !== undefined && site.elemSize === 1
            && lit.type === "literal" && lit.out !== "string"
            && lit.out !== "bool") {
            const v = parseLiteralBigInt(lit.txt);
            if (v >= 0n && v <= 255n) {
                return [...cursorLoadY(site), "LDA (Y)",
                    ...(v === 0n ? [] : [`CPA ${imm(Number(v))}`]),
                    `BNZ ${label}`];
            }
        }
    }
    if (!["lt", "lteq", "gt", "gteq", "eq"].includes(cond.type)
        || cond.childs.length !== 2) return null;
    const left = unwrapGroup(cond.childs[0]);
    if (left.type !== "word" || left.childs.length !== 0) return null;
    const def = getWordDefinition(left.context, left.txt);
    if (def?.type !== "value") return null;
    const variable = def as VarDefinitionValue;
    if (variable.out !== "byte" && variable.out !== "number") return null;
    const right = unwrapGroup(cond.childs[1]);
    if (right.type !== "literal" || right.out === "string"
        || right.out === "bool") return null;
    const value = parseLiteralBigInt(right.txt);
    if (value < 0n || value > 65535n) return null;
    const limit = Number(value);
    const hi = variable === registerVar ? "XH"
        : `${slotLabel(variable)}`;
    const lo = variable === registerVar ? "XL"
        : `${slotLabel(variable)}+1`;
    const body = newLabel("cond_true");
    // Byte-limit forms, fallthrough into the body the
    // way the counted test does: a nonzero high byte
    // decides alone against a limit under 256, and a
    // Byte variable's high byte is invariantly zero
    // (masked on every store), so its test is the low
    // byte alone -- and against a limit past 255 the
    // answer is constant. Jump to label when false.
    if (variable.out === "byte") {
        if (limit > 255) {
            return cond.type === "lt" || cond.type === "lteq"
                ? [] : [`JMP ${label}`];
        }
        switch (cond.type) {
            case "lt":
                return [`LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BC ${label}`];
            case "lteq":
                return limit === 255 ? []
                    : [`LDA ${lo}`, `CPA ${imm(limit + 1)}`,
                        `BC ${label}`];
            case "gt":
                return [`LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BNC ${label}`, `BZ ${label}`];
            case "gteq":
                return [`LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BNC ${label}`];
            case "eq":
                return [`LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BNZ ${label}`];
        }
    }
    if (limit <= 255) {
        switch (cond.type) {
            case "lt":
                return [`LDA ${hi}`, `BNZ ${label}`,
                    `LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BC ${label}`];
            case "lteq":
                return limit === 255
                    ? [`LDA ${hi}`, `BNZ ${label}`]
                    : [`LDA ${hi}`, `BNZ ${label}`,
                        `LDA ${lo}`, `CPA ${imm(limit + 1)}`,
                        `BC ${label}`];
            case "gt":
                return [`LDA ${hi}`, `BNZ ${body}`,
                    `LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BNC ${label}`, `BZ ${label}`, `${body}:`];
            case "gteq":
                return [`LDA ${hi}`, `BNZ ${body}`,
                    `LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BNC ${label}`, `${body}:`];
            case "eq":
                return [`LDA ${hi}`, `BNZ ${label}`,
                    `LDA ${lo}`, `CPA ${imm(limit)}`,
                    `BNZ ${label}`];
        }
    }
    // Jump to label when the comparison is false.
    // CPA sets carry when A >= operand.
    switch (cond.type) {
        case "lt":
            return [`LDA ${hi}`, `CPA ${imm(limit >> 8)}`,
                `BNC ${body}`, `BNZ ${label}`,
                `LDA ${lo}`, `CPA ${imm(limit & 0xff)}`,
                `BC ${label}`, `${body}:`];
        case "lteq":
            return [`LDA ${hi}`, `CPA ${imm(limit >> 8)}`,
                `BNC ${body}`, `BNZ ${label}`,
                `LDA ${lo}`, `CPA ${imm(limit & 0xff)}`,
                `BNC ${body}`, `BNZ ${label}`, `${body}:`];
        case "gt":
            return [`LDA ${hi}`, `CPA ${imm(limit >> 8)}`,
                `BNC ${label}`, `BNZ ${body}`,
                `LDA ${lo}`, `CPA ${imm(limit & 0xff)}`,
                `BNC ${label}`, `BZ ${label}`, `${body}:`];
        case "gteq":
            return [`LDA ${hi}`, `CPA ${imm(limit >> 8)}`,
                `BNC ${label}`, `BNZ ${body}`,
                `LDA ${lo}`, `CPA ${imm(limit & 0xff)}`,
                `BNC ${label}`, `${body}:`];
        case "eq":
            return [`LDA ${hi}`, `CPA ${imm(limit >> 8)}`,
                `BNZ ${label}`, `LDA ${lo}`,
                `CPA ${imm(limit & 0xff)}`, `BNZ ${label}`];
    }
    return null;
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
        case "word_block": case "syntax_block": case "cast_syntax":
        case "gensym": case "any":
            return refuse(token, "a compile-time-only form");
        case "number": case "string": case "word_type": case "syntax_type":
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
            return [];
        case "struct":
            return [`; struct '${token.childs[0]?.txt}' declared`];
        case "derive":
            return [`; derived type '${token.childs[0]?.txt}' declared`];
        case "literal_decl":
            return [`; literal pattern declared`];
        case "cast_derived":
            return compileNode(token.childs[0]);
        case "lit_word": {
            // A record field in a construction stores by
            // position: field names are not variables and
            // have no definition to look up (see x86).
            if (token.parent?.type === "record"
                && token.parent.parent?.txt === "new") {
                const field = fieldInfo(token,
                    token.parent.parent?.out, token.txt);
                return [
                    ...compileNode(token.childs[0]),
                    ...pushImm(field.offset),
                    ...runtimeCall(wordsOf(field.type) > 2
                        ? `STOREF_WIDE${wordsOf(field.type) * 2}`
                        : isPair(field.type) ? "STOREF2" : "STOREF"),
                ];
            }
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" || def?.type === "struct" || def?.type === "derived") {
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
                    || child.type === "long" || child.type === "sbyte"
                    || child.type === "snumber" || child.type === "slong"
                    || child.type === "2long" || child.type === "s2long"
                    || child.type === "array_type"
                    || child.type === "word_type"
                    || child.grabFromStack)) {
                return [];
            }
            if (token.deadInit) return [`; dead initializer of '${token.txt}'`];
            const direct = directSlotStore(
                def as VarDefinitionValue, child);
            if (direct !== null) return direct;
            return [...(def.out === undefined ? compileNode(child)
                : compileAs(child, def.out)), ...storeVar(def)];
        }
        case "set_word": {
            const def = valueDef(token, token.txt);
            const fused = fusedSelfAdd(def, token.childs[0]);
            if (fused !== null) return fused;
            const inPlace = selfLiteralOp(def, token.childs[0]);
            if (inPlace !== null) return inPlace;
            const direct = directSlotStore(def, token.childs[0]);
            if (direct !== null) return direct;
            return [...(def.out === undefined
                ? compileNode(token.childs[0])
                : compileAs(token.childs[0], def.out)),
                ...storeVar(def)];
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
            // Tail recursion guarantee, stage 4 (Sharp):
            // a direct self call in tail position jumps
            // back to the function entry instead of SJP.
            // The arguments are already evaluated on the
            // data stack, which is the temporaries area:
            // every argument reads the old parameter slots
            // before the entry prologue pops them into
            // those slots, so the swap case is safe. No
            // slot save/restore and no stack guard: the
            // hardware and data stack depth is constant,
            // locals re-initialise as the body re-runs,
            // captured outer slots are untouched, and the
            // final RTN returns straight to the original
            // caller, value on the stack or nothing for
            // void. Compact and non-compact share this
            // path; only the prologue store form differs.
            const tail = recursive && token.tailCall === true;
            const saved = recursive && !tail
                ? functionSlots(signature) : [];
            const lines: Assembly = [];
            if (recursive && !tail) {
                lines.push(...runtimeCall("STACK_GUARD"));
            }
            for (const slot of saved) lines.push(...loadVar(slot));
            token.childs.forEach((arg, i) => {
                const paramType = signature.ins[i];
                lines.push(...(paramType === undefined
                    ? compileNode(arg) : compileAs(arg, paramType)));
            });
            const strCmp = stdStrCmpRuntime(token);
            if (strCmp !== null) {
                lines.push(...runtimeCall(strCmp));
                return lines;
            }
            lines.push(tail
                ? `JMP ${sigLabel(signature)} ; tail '${token.txt}'`
                : `SJP ${sigLabel(signature)} ; '${token.txt}'`);
            if (saved.length > 0) {
                // Result on top, saved slots below the args
                // area: park the result, restore in reverse,
                // push the result back.
                const words = wordsOf(signature.out);
                const park = extraSlot(Math.max(2, words * 2));
                for (let i = words - 1; i >= 0; i--) {
                    lines.push(...POP_Y, "LDA YH", `STA ${park}+${i * 2}`,
                        "LDA YL", `STA ${park}+${i * 2 + 1}`);
                }
                for (const slot of [...saved].reverse()) {
                    lines.push(...storeVar(slot));
                }
                for (let i = 0; i < words; i++) {
                    lines.push(`LDA ${park}+${i * 2}`, "STA YH",
                        `LDA ${park}+${i * 2 + 1}`, "STA YL", ...PUSH_Y);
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
            const counted = compileCountedWhile(token);
            if (counted !== null) return counted;
            const start = newLabel("while_start");
            const end = newLabel("while_end");
            const step = newLabel("while_step");
            const hasJump = loopBodyHasAnyJump(token);
            const condLines = compileCondJumpFalse(token.childs[0], end);
            if (hasJump) {
                loopJumpFrames.push({
                    exit: end,
                    next: token.childs[1].childs.some(
                        child => child.type === "loop_step")
                        ? step : start,
                    step,
                });
            }
            const bodyLines = compileNode(token.childs[1]);
            if (hasJump) loopJumpFrames.pop();
            return [
                `${start}:`,
                ...condLines,
                ...bodyLines,
                ...discardWords(valueWords(token.childs[1])),
                `JMP ${start}`,
                `${end}:`,
            ];
        }
        case "loop_exit": {
            const frame = loopJumpFrames[loopJumpFrames.length - 1];
            if (frame === undefined) {
                return refuse(token,
                    "'loop-exit' outside a loop body");
            }
            return [`JMP ${frame.exit} ; loop-exit`];
        }
        case "loop_next": {
            const frame = loopJumpFrames[loopJumpFrames.length - 1];
            if (frame === undefined) {
                return refuse(token,
                    "'loop-next' outside a loop body");
            }
            return [`JMP ${frame.next} ; loop-next`];
        }
        case "loop_step": {
            const frame = loopJumpFrames[loopJumpFrames.length - 1];
            return frame?.step !== undefined ? [`${frame.step}:`] : [];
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
                ...testTopJumpFalse(`${end}_false`),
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
                "LDA (U)", "INC U", "ORA (U)", "INC U",
                `BNZ ${end}_true`,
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
        case "bnot": {
            const type = getReturnTypeOfAWord(token.childs[0]);
            if (type !== undefined && isWide(type)) {
                return [...compileNode(token.childs[0]),
                    ...runtimeCall(`WBNOT${scalarBytes(type)}`)];
            }
            return [
                ...compileNode(token.childs[0]),
                ...runtimeCall("BNOT16"), ...maskByteIf(token),
            ];
        }
        case "plus": case "minus": case "mult": case "div":
        case "mod": case "band": case "bor": case "bxor":
        case "shl": case "shr": case "lt": case "lteq":
        case "eq": case "gt": case "gteq": {
            const bitwise = ["band", "bor", "bxor", "shl", "shr"]
                .includes(token.type);
            const [lt, rt] = bitwise
                ? bitwiseOperandTypes(token)
                : numericOperandTypes(token, true);
            const shift = token.type === "shl" || token.type === "shr";
            const promoted = shift ? lt : promoteNumeric(lt, rt);
            const bytes = scalarBytes(promoted);
            const signed = isSignedType(promoted);
            if (shift) {
                const count = literalShiftCount(token.childs[1]);
                if (count !== null) {
                    const n = promoted === "byte"
                        || promoted === "sbyte" ? 1 : bytes;
                    const lines: Assembly = [
                        ...compileAs(token.childs[0], promoted),
                    ];
                    if (count < 0n || count >= BigInt(n * 8)) {
                        lines.push(...zeroStackBody(n));
                    } else if (count > 0n) {
                        const c = Number(count);
                        if (compact) {
                            lines.push(...runtimeCall(
                                `C${token.type.toUpperCase()}${n}${
                                    token.type === "shr" && signed
                                        ? "S" : "U"}_${c}`));
                        } else {
                            lines.push(...shiftStackBody(
                                token.type as "shl" | "shr", n, c,
                                signed, newLabel("cshift")));
                        }
                    }
                    if (promoted !== "byte") {
                        lines.push(...maskByteIf(token));
                    }
                    return lines;
                }
            }
            // Word +/- literal from a slot or the
            // X counter (`fib n - 1`): compute into Y
            // and push, no load/push/ADD16 round trip.
            // Compact pays a few bytes per site for
            // the cycle cut (measured on fib).
            if ((token.type === "plus"
                    || token.type === "minus")
                && promoted === "number" && !signed) {
                const src = slotWordDef(token.childs[0]);
                const count = literalShiftCount(token.childs[1]);
                const regSrc = src === null
                    && registerVar !== null
                    && unwrapGroup(token.childs[0]).type === "word"
                    && getWordDefinition(
                        unwrapGroup(token.childs[0]).context,
                        unwrapGroup(token.childs[0]).txt)
                        === registerVar;
                if ((src !== null || regSrc) && count !== null
                    && count <= 65535n) {
                    const delta = (token.type === "plus"
                        ? Number(count)
                        : (-Number(count)) & 0xffff) & 0xffff;
                    const imm = (b: number) =>
                        `#$${(b & 0xff).toString(16)
                            .toUpperCase().padStart(2, "0")}`;
                    const hi = regSrc ? "XH"
                        : src!.out === "number"
                        ? slotLabel(src!) : "#$00";
                    const lo = regSrc ? "XL"
                        : `${slotLabel(src!)}+1`;
                    return ["REC", `LDA ${lo}`,
                        `ADC ${imm(delta)}`, "STA YL",
                        `LDA ${hi}`, `ADC ${imm(delta >> 8)}`,
                        "STA YH", ...PUSH_Y];
                }
            }
            // Constant multiply/divide: Horner shift-add
            // and unrolled restoring (see constMulBody).
            // Bool keeps the generic path.
            if ((token.type === "mult" || token.type === "div"
                || token.type === "mod") && promoted !== "bool") {
                const n = promoted === "byte"
                    || promoted === "sbyte" ? 1 : bytes;
                const width = BigInt(n * 8);
                const mask = (1n << width) - 1n;
                if (token.type === "mult") {
                    const rightConst = literalShiftCount(
                        token.childs[1]);
                    const leftConst = rightConst === null
                        ? literalShiftCount(token.childs[0]) : null;
                    const constant = rightConst ?? leftConst;
                    if (constant !== null) {
                        const value = constant & mask;
                        const operand = rightConst !== null
                            ? token.childs[0] : token.childs[1];
                        const lines: Assembly = [
                            ...compileAs(operand, promoted)];
                        if (value === 0n) {
                            lines.push(...zeroStackBody(n));
                        } else if (value !== 1n) {
                            const name = `CMUL${n}_${
                                value.toString(16).toUpperCase()}`;
                            const body = constOp(name,
                                constMulBody(n, value, "x").length);
                            if (body === null) {
                                lines.push(...compileAs(
                                    rightConst !== null
                                        ? token.childs[1]
                                        : token.childs[0], promoted),
                                    ...runtimeCall(bytes === 2 && !signed
                                        ? "MUL16" : `WMUL${bytes}`));
                                lines.push(...maskByteIf(token));
                                return lines;
                            }
                            lines.push(...body);
                        }
                        lines.push(...maskByteIf(token));
                        return lines;
                    }
                } else {
                    const constant = literalShiftCount(
                        token.childs[1]);
                    if (constant !== null) {
                        const raw = constant & mask;
                        const signedValue = signed
                            && raw >= (1n << (width - 1n))
                            ? raw - (1n << width) : raw;
                        const divisor = signedValue < 0n
                            ? -signedValue : signedValue;
                        const divisorNegative = signedValue < 0n;
                        const mod = token.type === "mod";
                        const lines: Assembly = [
                            ...compileAs(token.childs[0], promoted)];
                        if (raw === 0n) {
                            // RISC-V rule: quotient all
                            // ones, remainder the dividend.
                            if (!mod) {
                                lines.push(...zeroStackBody(n)
                                    .map(line => line === "LDA #$00"
                                        ? "LDA #$FF" : line));
                            }
                            lines.push(...maskByteIf(token));
                            return lines;
                        }
                        if (divisor === 1n) {
                            if (mod) {
                                lines.push(...zeroStackBody(n));
                            } else if (divisorNegative) {
                                // x / -1 is -x, wrapping at
                                // the signed minimum.
                                if (n <= 2) {
                                    lines.push(...popTo("RT_RES"),
                                        ...negWord("RT_RES", n),
                                        ...pushFrom("RT_RES"));
                                } else {
                                    lines.push(
                                        ...stackScratchMove(
                                            "RT_WRES", n, true),
                                        ...negScratch("RT_WRES", n),
                                        ...stackScratchMove(
                                            "RT_WRES", n, false));
                                }
                            }
                            lines.push(...maskByteIf(token));
                            return lines;
                        }
                        if (!signed
                            && (divisor & (divisor - 1n)) === 0n) {
                            const k = divisor.toString(2).length - 1;
                            if (!mod) {
                                lines.push(...(compact
                                    ? runtimeCall(`CSHR${n}U_${k}`)
                                    : shiftStackBody("shr", n, k,
                                        false, newLabel("cdiv"))));
                            } else if (n === 1) {
                                lines.push("INC U", "LDA (U)",
                                    `AND #$${(Number(divisor) - 1)
                                        .toString(16).toUpperCase()
                                        .padStart(2, "0")}`,
                                    "STA (U)", "DEC U");
                            } else if (n === 2) {
                                const m = Number(divisor) - 1;
                                lines.push("LDA (U)",
                                    `AND #$${(m >> 8).toString(16)
                                        .toUpperCase().padStart(2, "0")}`,
                                    "STA (U)", "INC U", "LDA (U)",
                                    `AND #$${(m & 0xff).toString(16)
                                        .toUpperCase().padStart(2, "0")}`,
                                    "STA (U)", "DEC U");
                            } else {
                                lines.push(
                                    ...maskStackLowBits(n, k));
                            }
                            lines.push(...maskByteIf(token));
                            return lines;
                        }
                        const maxDividend = signed
                            ? (1n << (width - 1n))
                            : (1n << width) - 1n;
                        let quotientBits = 0;
                        while ((1n << BigInt(quotientBits))
                            <= maxDividend / divisor) {
                            quotientBits++;
                        }
                        const name = `C${mod ? "MOD" : "DIV"}${n}_${
                            divisor}${signed ? "S" : "U"}${
                            divisorNegative ? "N" : ""}`;
                        if (compact ? quotientBits <= 8
                            : quotientBits <= 15) {
                            const body = constOp(name,
                                constDivBody(n, divisor, mod,
                                    "x", signed,
                                    divisorNegative).length);
                            if (body !== null) {
                                lines.push(...body,
                                    ...maskByteIf(token));
                                return lines;
                            }
                        }
                        // Past the unrolled threshold the
                        // signed/wide forms take the
                        // constant restoring loop instead
                        // of the generic runtime.
                        if (signed || n >= 4) {
                            const body = constOp(name + "L",
                                constDivLoopBody(n, divisor, mod,
                                    "x", signed,
                                    divisorNegative).length);
                            if (body !== null) {
                                lines.push(...body,
                                    ...maskByteIf(token));
                                return lines;
                            }
                        }
                        // Generic path, operand already
                        // compiled.
                        lines.push(...compileAs(token.childs[1],
                            promoted),
                            ...runtimeCall(bytes === 2 && !signed
                                ? BINOPS[token.type]
                                : `${mod ? "WMOD" : "WDIV"}${bytes}${
                                    signed ? "S" : "U"}`),
                            ...maskByteIf(token));
                        return lines;
                    }
                }
            }
            const lines: Assembly = [
                ...compileAs(token.childs[0], promoted),
                ...(shift ? compileNode(token.childs[1])
                    : compileAs(token.childs[1], promoted)),
            ];
            if (shift) {
                // Count saturates: negative or huge counts
                // become 255, past every width, yielding 0
                // (the language rule, signed shr included).
                lines.push(...runtimeCall(
                    `SATCOUNT_${scalarBytes(rt)}${isSignedType(rt) ? "S" : "U"}`));
                if (promoted === "byte" || promoted === "sbyte") {
                    lines.push(...runtimeCall(
                        token.type === "shl" ? "WSHL1"
                        : promoted === "sbyte" ? "WSAR1" : "WSHR1"));
                    if (promoted !== "byte") {
                        lines.push(...maskByteIf(token));
                    }
                } else if (bytes === 2 && !signed) {
                    lines.push(...runtimeCall(BINOPS[token.type]));
                } else {
                    lines.push(...runtimeCall(
                        `${token.type === "shl" ? "WSHL"
                            : signed ? "WSAR" : "WSHR"}${bytes}`));
                }
                return lines;
            }
            const cmp = ["lt", "lteq", "eq", "gt", "gteq"]
                .includes(token.type);
            if (bytes === 2 && !signed) {
                lines.push(...runtimeCall(BINOPS[token.type]));
            } else if (cmp) {
                const name = { lt: "WLT", lteq: "WLE", eq: "WEQ",
                    gt: "WGT", gteq: "WGE" }[token.type as string];
                lines.push(...runtimeCall(
                    `${name}${bytes}${signed ? "S" : "U"}`));
            } else if (token.type === "div" || token.type === "mod") {
                lines.push(...runtimeCall(
                    `${token.type === "div" ? "WDIV" : "WMOD"}${bytes}${
                        signed ? "S" : "U"}`));
            } else {
                const name = { plus: "WADD", minus: "WSUB",
                    mult: "WMUL", band: "WAND", bor: "WOR",
                    bxor: "WXOR" }[token.type as string];
                lines.push(...runtimeCall(`${name}${bytes}`));
            }
            lines.push(...maskByteIf(token));
            return lines;
        }
        case "inc": case "dec": {
            const child = token.childs[0];
            const def = valueDef(child, child.txt);
            if (def.out === "bool") {
                return [`ADM ${slotLabel(def)}+1,${
                    token.type === "inc" ? "#$01" : "#$FF"}`];
            }
            const lines = addConstToSlot(def,
                token.type === "inc" ? 1n : -1n);
            if (lines === null) {
                return refuse(token,
                    `inc/dec of ${humanReadableType(def.out)}`);
            }
            return lines;
        }
        case "cast_byte": {
            const from = getReturnTypeOfAWord(token.childs[0]);
            return [...compileNode(token.childs[0]),
                ...(from === undefined ? runtimeCall("MASK8")
                    : convertValue(from, "byte"))];
        }
        case "cast_bool": {
            const from = getReturnTypeOfAWord(token.childs[0]);
            const lines: Assembly = [...compileNode(token.childs[0])];
            if (from !== undefined && scalarBytes(from) > 2) {
                lines.push(...runtimeCall(`CAST_${scalarBytes(from)}_2U`));
            }
            lines.push(...runtimeCall("BOOL16"));
            return lines;
        }
        case "cast_number": {
            const from = getReturnTypeOfAWord(token.childs[0]);
            return [...compileNode(token.childs[0]),
                ...(from === undefined ? []
                    : convertValue(from, "number"))];
        }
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
            if (type !== undefined
                && (isWide(type) || isSignedType(type))) {
                return [...compileNode(token.childs[0]),
                    ...runtimeCall(`NUM2STR_W${scalarBytes(type)}${
                        isSignedType(type) ? "S" : "U"}`)];
            }
            return [...compileNode(token.childs[0]),
                ...runtimeCall("NUM2STR")];
        }
        case "cast_long": case "cast_sbyte": case "cast_snumber":
        case "cast_slong": case "cast_2long": case "cast_s2long": {
            const from = getReturnTypeOfAWord(token.childs[0]);
            const to = getReturnTypeOfAWord(token);
            if (from === undefined || to === undefined) {
                return refuse(token, `cast ${token.txt}`);
            }
            return compileAs(token.childs[0], to);
        }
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
        case "poke": {
            const site = cursorSites.get(token);
            if (site !== undefined) {
                // Fused cursor copy: poke dst peek src,
                // both affine in the counter (the display
                // scroll), moves the byte through A with
                // no stack, no runtime call and no X
                // spill. Same cell: Y walks src -> dst by
                // the offset difference; different cells:
                // reload Y for the store.
                const value = unwrapGroup(token.childs[1]);
                const src = value.type === "peek"
                    ? cursorSites.get(value) : undefined;
                if (src !== undefined) {
                    if (src.cell === site.cell) {
                        const walk = site.yOffset - src.yOffset;
                        const walkHigh = site.yHighOffset
                            - src.yHighOffset;
                        return [
                            ...cursorLoadY(src), "LDA (Y)",
                            ...Array.from(
                                { length: Math.abs(walkHigh) },
                                () => walkHigh > 0
                                    ? "INC YH" : "DEC YH"),
                            ...Array.from(
                                { length: Math.abs(walk) },
                                () => walk > 0 ? "INC Y" : "DEC Y"),
                            "STA (Y)",
                        ];
                    }
                    return [
                        ...cursorLoadY(src), "LDA (Y)",
                        "STA RT_RES+1",
                        ...cursorLoadY(site),
                        "LDA RT_RES+1", "STA (Y)",
                    ];
                }
                const lit = value.type === "literal"
                    && value.out !== "string" && value.out !== "bool"
                    ? parseLiteralBigInt(value.txt) : null;
                if (lit !== null) {
                    const b = Number(lit & 0xffn);
                    return [
                        ...cursorLoadY(site),
                        `LDA #$${b.toString(16).toUpperCase().padStart(2, "0")}`,
                        "STA (Y)",
                    ];
                }
                return [
                    ...compileNode(token.childs[1]),
                    ...popTo("RT_RES"),
                    ...cursorLoadY(site),
                    "LDA RT_RES+1", "STA (Y)",
                ];
            }
            // Literal address: store direct, no stack
            // round trip through RT_POKE. A literal
            // value or a literal peek fuses to two
            // instructions; any other value parks in
            // RT_RES as the cursor form does.
            const addr = unwrapGroup(token.childs[0]);
            if (addr.type === "literal" && addr.out !== "string"
                && addr.out !== "bool") {
                const at = `$${(Number(parseLiteralBigInt(addr.txt))
                    & 0xffff).toString(16).toUpperCase()
                    .padStart(4, "0")}`;
                const value = unwrapGroup(token.childs[1]);
                const lit = value.type === "literal"
                    && value.out !== "string" && value.out !== "bool"
                    ? parseLiteralBigInt(value.txt) : null;
                if (lit !== null) {
                    return [
                        `LDA #$${Number(lit & 0xffn).toString(16)
                            .toUpperCase().padStart(2, "0")}`,
                        `STA ${at}`,
                    ];
                }
                const src = value.type === "peek"
                    ? unwrapGroup(value.childs[0]) : null;
                if (src !== null && src.type === "literal"
                    && src.out !== "string" && src.out !== "bool") {
                    return [
                        `LDA $${(Number(parseLiteralBigInt(src.txt))
                            & 0xffff).toString(16).toUpperCase()
                            .padStart(4, "0")}`,
                        `STA ${at}`,
                    ];
                }
                const swap = nibbleSwapSlot(token.childs[1]);
                if (swap !== null) {
                    return [`LDA ${slotLabel(swap)}+1`,
                        "AEX", `STA ${at}`];
                }
                const slotWord = slotWordDef(token.childs[1]);
                if (slotWord !== null) {
                    return [`LDA ${slotLabel(slotWord)}+1`,
                        `STA ${at}`];
                }
                return [
                    ...compileNode(token.childs[1]),
                    ...popTo("RT_RES"),
                    "LDA RT_RES+1", `STA ${at}`,
                ];
            }
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...runtimeCall("POKE"),
            ];
        }
        case "peek": {
            const site = cursorSites.get(token);
            if (site !== undefined) {
                return [
                    ...cursorLoadY(site),
                    "LDA (Y)", "STA YL", "LDA #$00", "STA YH",
                    ...PUSH_Y,
                ];
            }
            const addr = unwrapGroup(token.childs[0]);
            if (addr.type === "literal" && addr.out !== "string"
                && addr.out !== "bool") {
                const at = `LDA $${(Number(
                    parseLiteralBigInt(addr.txt)) & 0xffff)
                    .toString(16).toUpperCase().padStart(4, "0")}`;
                // Compact must not seed PUSHIMM8: it
                // falls through into PUSHY, and the
                // threaded PUSHIMM8I sits between them
                // when both are emitted.
                if (compact) {
                    return [at, "STA YL", "LDA #$00",
                        "STA YH", ...PUSH_Y];
                }
                usedRuntime.add("PUSHIMM8");
                return [at, "SJP RT_PUSHIMM8"];
            }
            return [...compileNode(token.childs[0]),
                ...runtimeCall("PEEK")];
        }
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
            usedArrayNewSizes.add(size);
            return [
                ...compileNode(token.childs[0]),
                ...runtimeCall(`ARRAY_NEW${size}`),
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
            const count = token.childs.length;
            const size = elemSize(type);
            if (compact && arrayBlockCount === 1 && count <= 8
                && (size === 1 || size === 2)) {
                // Single small array block: inline bump
                // allocation and unrolled reverse stores,
                // no ARRAY_BLOCK/ALLOC runtime at all.
                const bytes = count * size;
                const bumpDone = newLabel("array_bump");
                lines.push(
                    "LDA RT_HEAP", "STA RT_PTR",
                    "LDA RT_HEAP+1", "STA RT_PTR+1",
                    // Heap += bytes in memory; ADM carry is
                    // exactly the low byte overflowing.
                    `ADM RT_HEAP+1,#$${bytes.toString(16).toUpperCase().padStart(2, "0")}`,
                    `BNC ${bumpDone}`,
                    "ADM RT_HEAP,#$01",
                    `${bumpDone}:`,
                    ...runtimeCall("HEAP_GUARD"),
                    // X = last element; it stays there
                    // across the unrolled reverse stores
                    // (POP_Y does not touch X).
                    "LDA RT_HEAP", "STA XH",
                    "LDA RT_HEAP+1", "STA XL",
                    ...Array.from({ length: size }, () => "DEC X"),
                );
                for (let i = 0; i < count; i++) {
                    const last = i + 1 === count;
                    lines.push(...POP_Y,
                        ...(size === 2
                            ? ["LDA YH", "STA (X)+", "LDA YL",
                                last ? "STA (X)" : "STA (X)-"]
                            : ["LDA YL", last ? "STA (X)" : "STA (X)-"]));
                    if (!last && size === 2) {
                        lines.push("DEC X", "DEC X");
                    }
                }
                lines.push(...loadSlotAt("RT_PTR"), ...pushImm(count));
                return lines;
            }
            lines.push(
                ...pushImm(count),
                ...pushImm(size),
                ...runtimeCall(size === 1
                    ? "ARRAY_BLOCK_BYTE"
                    : size > 2 ? `ARRAY_BLOCK_WIDE${size}`
                    : compact && size === 2
                    ? "ARRAY_BLOCK_WORD" : "ARRAY_BLOCK"),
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
            const site = cursorSites.get(token);
            if (site !== undefined) {
                if (site.elemSize === 1) {
                    const neg = newLabel("cursor_sneg");
                    const done = newLabel("cursor_sdone");
                    return [
                        ...cursorLoadY(site),
                        "LDA (Y)", "STA YL",
                        ...(site.elemType === "sbyte"
                            ? ["CPA #$80", `BC ${neg}`,
                                "LDA #$00", `BRA ${done}`,
                                `${neg}:`, "LDA #$FF",
                                `${done}:`]
                            : ["LDA #$00"]),
                        "STA YH", ...PUSH_Y,
                    ];
                }
                return [
                    ...cursorLoadY(site),
                    "LDA (Y)+", "STA RT_RES",
                    "LDA (Y)", "STA RT_RES+1",
                    ...pushFrom("RT_RES"),
                ];
            }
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
            if (!compact && packed) {
                // Direct packed access in speed mode: the
                // base+index address is formed at the site,
                // no size word, no runtime call. Compact
                // keeps the shared AT_BYTE routine.
                const neg = newLabel("at_sneg");
                const done = newLabel("at_sdone");
                return [
                    ...compileNode(token.childs[0]),
                    ...compileNode(token.childs[1]),
                    ...popTo("RT_TMP"), ...discardWords(1),
                    ...popTo("RT_PTR"),
                    "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
                    "LDA RT_PTR", "ADC RT_TMP", "STA YH",
                    "LDA (Y)", "STA YL",
                    ...(type === "sbyte"
                        ? ["CPA #$80", `BC ${neg}`, "LDA #$00",
                            `BRA ${done}`, `${neg}:`, "LDA #$FF",
                            `${done}:`]
                        : ["LDA #$00"]),
                    "STA YH", ...PUSH_Y,
                ];
            }
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...pushImm(elemSize(type)),
                ...runtimeCall(packed
                    ? type === "sbyte" ? "AT_SBYTE" : "AT_BYTE"
                    : wordsOf(type) > 2 ? `AT_WIDE${wordsOf(type) * 2}`
                    : isPair(type) ? "AT_PAIR" : "AT_WORD"),
            ];
        }
        case "change": {
            const site = cursorSites.get(token);
            if (site !== undefined) {
                const ok = newLabel("cursor_change_ok");
                // Literal byte value (sieve `change flags
                // j 0`): no stack round-trip, the byte
                // loads immediate after the bounds test.
                const value = unwrapGroup(token.childs[2]);
                const lit = site.elemSize === 1
                    && value.type === "literal"
                    && value.out !== "string"
                    && value.out !== "bool"
                    ? parseLiteralBigInt(value.txt) : null;
                return [
                    ...(lit !== null ? [] : [
                        ...compileNode(token.childs[2]),
                        ...popTo("RT_RES"),
                    ]),
                    // Bounds, exactly where the plain
                    // CHANGE_BYTE would trap. Step-one
                    // loops test the remaining count
                    // (len - i) as a signed-positive
                    // value; stride loops compare the
                    // register counter against the length
                    // slot, since a variable step can
                    // jump a remaining count past zero
                    // into wrap territory.
                    ...(site.boundsProven ? []
                        : site.lenSlot !== null
                        ? ["LDA XH", `CPA ${site.lenSlot}`,
                            `BNC ${ok}`, `BNZ ${ok}_trap`,
                            "LDA XL", `CPA ${site.lenSlot}+1`,
                            `BNC ${ok}`,
                            `${ok}_trap:`, "HLT", `${ok}:`]
                        : [`LDA ${site.cell}+2`, "CPA #$80",
                            `BC ${ok}_trap`,
                            `ORA ${site.cell}+3`, `BNZ ${ok}`,
                            `${ok}_trap:`, "HLT", `${ok}:`]),
                    ...cursorLoadY(site),
                    ...(lit !== null
                        ? [`LDA #$${Number(lit & 0xffn).toString(16).toUpperCase().padStart(2, "0")}`,
                            "STA (Y)"]
                        : site.elemSize === 1
                        ? ["LDA RT_RES+1", "STA (Y)"]
                        : ["LDA RT_RES", "STA (Y)+",
                            "LDA RT_RES+1", "STA (Y)"]),
                ];
            }
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (!isArrayLikeType(childType) || childType[0] === "romarray") {
                return refuse(token,
                    `'change' of ${humanReadableType(childType)}`);
            }
            const type = childType[1];
            if (!compact && elemSize(type) === 1) {
                // Direct packed store in speed mode, bounds
                // trap identical to CHANGE_BYTE.
                const ok = newLabel("change_byte_ok");
                return [
                    ...compileNode(token.childs[0]),
                    ...compileNode(token.childs[1]),
                    ...compileNode(token.childs[2]),
                    ...popTo("RT_RES"), ...popTo("RT_TMP"),
                    ...popTo("RT_LEN"), ...popTo("RT_PTR"),
                    "REC", "LDA RT_LEN+1", "SBC RT_TMP+1",
                    "LDA RT_LEN", "SBC RT_TMP",
                    `BC ${ok}`, "HLT", `${ok}:`,
                    "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
                    "LDA RT_PTR", "ADC RT_TMP", "STA YH",
                    "LDA RT_RES+1", "STA (Y)",
                ];
            }
            return [
                ...compileNode(token.childs[0]),
                ...compileNode(token.childs[1]),
                ...compileNode(token.childs[2]),
                ...pushImm(elemSize(type)),
                ...runtimeCall(elemSize(type) === 1 ? "CHANGE_BYTE"
                    : wordsOf(type) > 2 ? `CHANGE_WIDE${wordsOf(type) * 2}`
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
                ...runtimeCall(wordsOf(field.type) > 2
                    ? `STOREF_WIDE${wordsOf(field.type) * 2}`
                    : isPair(field.type) ? "STOREF2" : "STOREF"),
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

// Foreach cursor: element sizes 1 and 2 inline the
// whole state machine at the call site (the state block
// address is a compile-time label, so direct addressing
// beats a generic runtime routine), and the cursor>=end
// test is inline too: no FOREACH/GE16/CMP/BOOL16/MUL16
// runtime at all for the common sizes.
function foreachInitCall(size: number, cursor: string,
    maintainIndex = true): Assembly {
    if (size !== 1 && size !== 2) {
        return [
            ...pushImm(size),
            `LD YH,#${cursor}>>8`, `LD YL,#${cursor}&255`, ...PUSH_Y,
            ...runtimeCall("FOREACH_INIT"),
        ];
    }
    // Inline state: cursor, remaining count, index.
    // Counting down replaces the end-pointer arithmetic
    // at init and the 16-bit compare at every test.
    // Stack: addr below len. Pop len, then addr.
    return [
        ...popTo(`${cursor}+2`),
        ...popTo(cursor),
        ...(maintainIndex
            ? ["LDA #$00", `STA ${cursor}+4`, `STA ${cursor}+5`] : []),
    ];
}
function foreachNextCall(size: number, cursor: string,
    maintainIndex = true): Assembly {
    if (size !== 1 && size !== 2) {
        return [
            `LD YH,#${cursor}>>8`, `LD YL,#${cursor}&255`, ...PUSH_Y,
            ...pushImm(size), ...runtimeCall("FOREACH_NEXT"),
        ];
    }
    const idx = newLabel("foreach_idx");
    const counted = newLabel("foreach_counted");
    const done = newLabel("foreach_next_done");
    return [
        // Cursor += size, index += 1, remaining -= 1,
        // all in memory: ADM carry is exactly the low
        // byte overflowing (or not borrowing).
        `ADM ${cursor}+1,#$0${size}`, `BNC ${idx}`,
        `ADM ${cursor},#$01`,
        `${idx}:`,
        ...(maintainIndex ? [
            `ADM ${cursor}+5,#$01`, `BNC ${counted}`,
            `ADM ${cursor}+4,#$01`,
            `${counted}:`,
        ] : []),
        `ADM ${cursor}+3,#$FF`, `BC ${done}`,
        `ADM ${cursor}+2,#$FF`,
        `${done}:`,
    ];
}
function foreachTest(cursor: string, done: string,
    size = 2): Assembly {
    if (size !== 1 && size !== 2) {
        return [
            `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL", ...PUSH_Y,
            `LDA ${cursor}+2`, "STA YH", `LDA ${cursor}+3`, "STA YL", ...PUSH_Y,
            ...runtimeCall("GE16"),
            ...runtimeCall("BOOL16"), ...POP_Y, "LDA YL", `BNZ ${done}`,
        ];
    }
    // Remaining count at cursor+2: zero means done.
    return [
        `LDA ${cursor}+2`, `ORA ${cursor}+3`, `BZ ${done}`,
    ];
}

// Does the foreach body mention this binder at all?
// A name match anywhere (nested functions included)
// counts as used: shadowing can only make this say
// yes when the answer is no, never the reverse.
function binderUsed(name: string | undefined, body: Token): boolean {
    if (name === undefined) return false;
    if (body.txt === name
        && (body.type === "word" || body.type === "set_word")) {
        return true;
    }
    return body.childs.some(child => binderUsed(name, child));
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
    const inline = size === 1 || size === 2;
    const indexUsed = !inline || binderUsed(info.indexName,
        token.childs[3]);
    const valueUsed = !inline || binderUsed(info.valueName,
        token.childs[3]);
    // State block: cursor, remaining/end, index. An
    // unused index binder inline pays neither the
    // index bytes nor its maintenance.
    const cursor = extraSlot(inline && !indexUsed ? 4 : 6);
    const start = newLabel("foreach_start");
    const done = newLabel("foreach_end");
    const lines: Assembly = [
        ...compileNode(token.childs[0]),
        ...foreachInitCall(size, cursor, indexUsed),
        `${start}:`,
        ...foreachTest(cursor, done, size),
    ];
    const valueDef = valueUsed
        ? foreachBinderDef(token, info.valueName) : undefined;
    if (valueDef !== undefined && inline && !isString
        && !isPair(info.elementType)) {
        // Direct element load into the binder slot: no
        // LOADW/PEEK runtime, no stack round trip.
        const slot = slotLabel(valueDef);
        lines.push(
            `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
            ...(packed
                ? info.elementType === "sbyte"
                    ? ["LDA (Y)", `STA ${slot}+1`, "CPA #$80",
                        `BC ${start}_sneg`, "LDA #$00",
                        `BRA ${start}_sdone`, `${start}_sneg:`,
                        "LDA #$FF", `${start}_sdone:`,
                        `STA ${slot}`]
                    : ["LDA (Y)", `STA ${slot}+1`, "LDA #$00",
                        `STA ${slot}`]
                : ["LDA (Y)+", `STA ${slot}`, "LDA (Y)", `STA ${slot}+1`]),
        );
    } else if (valueDef !== undefined) {
        if (isString) {
            lines.push(
                `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
                ...PUSH_Y, ...runtimeCall("CHAR_STR"),
            );
        } else if (packed) {
            lines.push(
                `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
                ...PUSH_Y, ...runtimeCall("PEEK"),
                ...(info.elementType === "sbyte"
                    ? runtimeCall("SEXT8") : []),
            );
        } else {
            lines.push(
                `LDA ${cursor}`, "STA YH", `LDA ${cursor}+1`, "STA YL",
                ...PUSH_Y, ...loadIndirect(info.elementType, 0),
            );
        }
        lines.push(...storeVar(valueDef));
    }
    const indexDef = indexUsed
        ? foreachBinderDef(token, info.indexName) : undefined;
    if (indexDef !== undefined && inline) {
        const slot = slotLabel(indexDef);
        lines.push(
            `LDA ${cursor}+4`, `STA ${slot}`,
            `LDA ${cursor}+5`, `STA ${slot}+1`,
        );
    } else if (indexDef !== undefined) {
        lines.push(
            `LDA ${cursor}+4`, "STA YH", `LDA ${cursor}+5`, "STA YL",
            ...PUSH_Y, ...storeVar(indexDef),
        );
    }
    const nextLabel = newLabel("foreach_next");
    if (loopBodyHasAnyJump(token)) {
        loopJumpFrames.push({ exit: done, next: nextLabel });
    }
    const bodyLines = compileNode(token.childs[3]);
    if (loopBodyHasAnyJump(token)) loopJumpFrames.pop();
    lines.push(
        ...bodyLines,
        ...discardWords(wordsOf(getReturnTypeOfAWord(token.childs[3]))),
        ...(loopBodyHasJump(token, "loop_next")
            ? [`${nextLabel}:`] : []),
        // cursor += size, index += 1, remaining -= 1.
        ...foreachNextCall(size, cursor, indexUsed),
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
    if (isWide(type) || isSignedType(type)) {
        return runtimeCall(`PRINT_W${scalarBytes(type)}${
            isSignedType(type) ? "S" : "U"}`);
    }
    if (isArrayLikeType(type)) {
        const elem = type[1];
        const packed = type[0] === "romarray" || elemSize(elem) === 1;
        const size = elemSize(elem);
        const state = extraSlot(6);
        const start = newLabel("print_arr");
        const done = newLabel("print_arr_end");
        const lines: Assembly = [
            ...foreachInitCall(size, state),
            `${start}:`,
            ...foreachTest(state, done, size),
            // space between elements, not before the first
            `LDA ${state}+5`, `BZ ${start}_nospace`,
            ...pushImm(32), ...runtimeCall("EMIT"),
            `${start}_nospace:`,
        ];
        if (packed) {
            lines.push(
                `LDA ${state}`, "STA YH", `LDA ${state}+1`, "STA YL",
                ...PUSH_Y, ...runtimeCall("PEEK"),
                ...(elem === "sbyte" ? runtimeCall("SEXT8") : []),
            );
        } else {
            lines.push(
                `LDA ${state}`, "STA YH", `LDA ${state}+1`, "STA YL",
                ...PUSH_Y, ...loadIndirect(elem, 0),
            );
        }
        lines.push(
            ...compilePrintValue(token, elem, mode & 1),
            ...foreachNextCall(size, state),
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
                const label = stringLabel(element.name + ":");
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
    // Pop parameters into their slots: the body's
    // parameter declarations are in stack order (last
    // parameter first), which is the order they pop.
    const decls = body.childs.slice(0, signature.ins.length);
    for (let i = 0; i < decls.length; i++) {
        const paramDef = body.context?.varsDefinition[decls[i].txt];
        if (paramDef?.type === "value") lines.push(...storeVar(paramDef));
        else lines.push(...discardWords(
            wordsOf(signature.ins[decls.length - 1 - i])));
    }
    functionStack.push({ signature, endLabel });
    const statements = body.childs.slice(signature.ins.length);
    lines.push(...compileStatements(
        statements, wordsOf(signature.out) !== 0));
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
    "RT_HEAP", "RT_COUNT", "RT_PTR", "RT_LEN",
];

// Offset of element index for a power-of-two element
// size known at compile time: shift the index word in
// place, never a generic MUL16 (16-iteration software
// multiply) for index*2/4/8.
function shiftWord(label: string, times: number): Assembly {
    return Array.from({ length: times }, () => [
        `LDA ${label}+1`, "SHL", `STA ${label}+1`,
        `LDA ${label}`, "ROL", `STA ${label}`,
    ]).flat();
}
// Bounds trap for change: index < len, else HLT.
// len-1-index borrows exactly when len <= index, so
// one SBC chain replaces the two CPA comparisons
// (16 bytes against 19, same trap).
function boundsTrap(tag: string, index = "RT_TMP"): Assembly {
    return [
        "REC", "LDA RT_LEN+1", `SBC ${index}+1`,
        "LDA RT_LEN", `SBC ${index}`,
        `BC ${tag}_ok`, "HLT", `${tag}_ok:`,
    ];
}
function popTo(label: string): Assembly {
    if (compact) return storeSlotAt(label);
    usedRuntime.add("POPTO");
    const match = label.match(/^(.+)\+(\d+)$/);
    if (match) {
        return [`LD YH,#${match[1]}+${match[2]}>>8`,
            `LD YL,#${match[1]}+${match[2]}&255`,
            "SJP RT_POPTO"];
    }
    return [`LD YH,#${label}>>8`, `LD YL,#${label}&255`, "SJP RT_POPTO"];
}
function pushFrom(label: string): Assembly {
    return loadSlotAt(label);
}

const SHARP_FONT_3X5: Record<string, string[]> = {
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
    // Building every definition below must not mark
    // routines used: the helpers that assemble a
    // routine body (pushImm, popTo, runtimeCall, ...)
    // record their target in usedRuntime as a side
    // effect, so constructing the whole table used to
    // pull a fixed block (PUSHY/POPY/LOADSLOT/POPTO/
    // PUSHADDRI/ADD16 and friends) into every program,
    // empty ones included. Snapshot the seeds from
    // user code and restore them before the closure:
    // a routine is emitted only if reached from those
    // seeds through the call graph.
    const seeds = new Set(usedRuntime);
    const R: Record<string, { deps: string[], lines: Assembly }> = {};
    const def = (name: string, deps: string[], lines: Assembly) => {
        R[name] = { deps, lines: [`RT_${name}:`, ...lines, "RTN"] };
    };
    const popBoth = [...popTo("RT_RGT"), ...popTo("RT_LFT")];
    // Helper order in R is emission order, and several
    // helpers fall through into the next routine
    // instead of jumping to it. Keep each fallthrough
    // pair adjacent here: PUSHIMM8/PUSHIMM8I (only one
    // is ever emitted) into PUSHY, POPTOI into
    // STORESLOT into POPTO.
    //
    // Compact threaded helpers: the operand (slot
    // address word, or immediate byte) sits inline
    // after the SJP; the helper reads it through the
    // return address on the hardware stack and returns
    // past it. X is the scratch pointer; callers keep
    // nothing live in X across a runtime call.
    R["PUSHIMM8"] = { deps: ["PUSHY"], lines: [
        "RT_PUSHIMM8:", "STA YL", "LD YH,#$00",
    ] };
    R["PUSHIMM8I"] = { deps: ["PUSHY"], lines: [
        "RT_PUSHIMM8I:", "POP X", "LDA (X)+", "STA YL",
        "PSH X", "LD YH,#$00",
    ] };
    R["PUSHY"] = { deps: [], lines: [
        "RT_PUSHY:", "DEC U", "LDA YL", "STA (U)",
        "DEC U", "LDA YH", "STA (U)", "RTN",
    ] };
    R["POPY"] = { deps: [], lines: [
        "RT_POPY:", "LDA (U)", "STA YH", "INC U",
        "LDA (U)", "STA YL", "INC U", "RTN",
    ] };
    R["LOADSLOTI"] = { deps: ["LOADSLOT"], lines: [
        "RT_LOADSLOTI:", "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL", "PSH X", "JMP RT_LOADSLOT",
    ] };
    // Slot helpers through X, the scratch pointer no
    // caller keeps live across a runtime call: copying
    // Y to X first lets the word move register-direct
    // instead of through scratch cells.
    R["LOADSLOT"] = { deps: ["PUSHY"], lines: [
        "RT_LOADSLOT:", "LDX Y",
        "LDA (X)+", "STA YH", "LDA (X)", "STA YL",
        "JMP RT_PUSHY",
    ] };
    R["POPTOI"] = { deps: ["POPTO"], lines: [
        "RT_POPTOI:", "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL", "PSH X",
    ] };
    R["STORESLOT"] = { deps: ["POPTO"], lines: [
        "RT_STORESLOT:",
    ] };
    R["POPTO"] = { deps: [], lines: [
        "RT_POPTO:", "LDX Y",
        "LDA (U)", "STA (X)+", "INC U",
        "LDA (U)", "STA (X)", "INC U", "RTN",
    ] };
    R["PUSHADDRI"] = { deps: ["PUSHY"], lines: [
        "RT_PUSHADDRI:", "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL", "PSH X", "JMP RT_PUSHY",
    ] };
    const pushRes = pushFrom("RT_RES");

    // Unary ops in place on the stack-top word.
    def("MASK8", [], [
        "LDA #$00", "STA (U)",
    ]);
    def("BOOL16", [], [
        "LDA (U)", "INC U", "ORA (U)", "DEC U",
        "BZ RT_BOOL16_done",
        "LDA #$00", "STA (U)", "INC U",
        "LDA #$01", "STA (U)", "DEC U",
        "RT_BOOL16_done:",
    ]);
    def("NOT16", [], [
        "INC U", "LDA (U)", "EOR #$01", "STA (U)", "DEC U",
    ]);
    def("BNOT16", [], [
        "LDA (U)", "EOR #$FF", "STA (U)",
        "INC U", "LDA (U)", "EOR #$FF", "STA (U)", "DEC U",
    ]);
    // Binary ops in place on the data stack: pop only
    // the right operand, then fold it into the left
    // word where it sits (U at its high byte, low byte
    // at U+1). No second pop, no result push.
    const binInPlace = (op: string, carry?: string): Assembly => [
        ...popTo("RT_RGT"),
        "INC U",
        ...(carry ? [carry] : []),
        "LDA (U)", `${op} RT_RGT+1`, "STA (U)",
        "DEC U",
        "LDA (U)", `${op} RT_RGT`, "STA (U)",
    ];
    def("ADD16", [], binInPlace("ADC", "REC"));
    def("SUB16", [], binInPlace("SBC", "SEC"));
    def("AND16", [], binInPlace("AND"));
    def("OR16", [], binInPlace("ORA"));
    def("XOR16", [], binInPlace("EOR"));
    // Shift left/right by RT_RGT (low byte; >=16 gives 0).
    def("SHL16", [], [
        ...popBoth,
        "LDA RT_RGT", "BNZ RT_SHL16_zero",
        "LDA RT_RGT+1", "CPA #$10", "BNC RT_SHL16_go",
        "RT_SHL16_zero:", ...pushImm(0), "RTN",
        "RT_SHL16_go:", "STA RT_COUNT+1",
        "LDA RT_LFT", "STA RT_RES", "LDA RT_LFT+1", "STA RT_RES+1",
        "LDA RT_COUNT+1", "BZ RT_SHL16_done",
        "RT_SHL16_loop:",
        "LDA RT_RES+1", "SHL", "STA RT_RES+1",
        "LDA RT_RES", "ROL", "STA RT_RES",
        "ADM RT_COUNT+1,#$FF", "BNZ RT_SHL16_loop",
        "RT_SHL16_done:", ...pushRes,
    ]);
    def("SHR16", [], [
        ...popBoth,
        "LDA RT_RGT", "BNZ RT_SHR16_zero",
        "LDA RT_RGT+1", "CPA #$10", "BNC RT_SHR16_go",
        "RT_SHR16_zero:", ...pushImm(0), "RTN",
        "RT_SHR16_go:", "STA RT_COUNT+1",
        "LDA RT_LFT", "STA RT_RES", "LDA RT_LFT+1", "STA RT_RES+1",
        "LDA RT_COUNT+1", "BZ RT_SHR16_done",
        "RT_SHR16_loop:",
        "LDA RT_RES", "SHR", "STA RT_RES",
        "LDA RT_RES+1", "ROR", "STA RT_RES+1",
        "ADM RT_COUNT+1,#$FF", "BNZ RT_SHR16_loop",
        "RT_SHR16_done:", ...pushRes,
    ]);
    def("MUL16", [], [
        ...popBoth,
        "LDA #$00", "STA RT_RES", "STA RT_RES+1",
        "LDA #$10", "STA RT_COUNT+1",
        "RT_MUL16_loop:",
        // if multiplier bit0 set, res += multiplicand
        "LDA RT_RGT+1", "AND #$01", "BZ RT_MUL16_skip",
        "REC", "LDA RT_RES+1", "ADC RT_LFT+1", "STA RT_RES+1",
        "LDA RT_RES", "ADC RT_LFT", "STA RT_RES",
        "RT_MUL16_skip:",
        // multiplicand <<= 1, multiplier >>= 1
        "LDA RT_LFT+1", "SHL", "STA RT_LFT+1",
        "LDA RT_LFT", "ROL", "STA RT_LFT",
        "LDA RT_RGT", "SHR", "STA RT_RGT",
        "LDA RT_RGT+1", "ROR", "STA RT_RGT+1",
        "ADM RT_COUNT+1,#$FF", "BNZ RT_MUL16_loop",
        ...pushRes,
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
        "STA RT_TMP", "STA RT_TMP+1",
        "LDA #$10", "STA RT_COUNT+1",
        `RT_${p}_loop:`,
        // remainder = (remainder << 1) | dividend bit15
        "LDA RT_LFT+1", "SHL", "STA RT_LFT+1",
        "LDA RT_LFT", "ROL", "STA RT_LFT",
        "LDA RT_TMP+1", "ROL", "STA RT_TMP+1",
        "LDA RT_TMP", "ROL", "STA RT_TMP",
        // quotient <<= 1
        "LDA RT_RES+1", "SHL", "STA RT_RES+1",
        "LDA RT_RES", "ROL", "STA RT_RES",
        // if remainder >= divisor: remainder -= divisor, q |= 1
        "LDA RT_TMP", "CPA RT_RGT", "BNC RT_DIV_skip",
        "BNZ RT_DIV_sub",
        "LDA RT_TMP+1", "CPA RT_RGT+1", "BNC RT_DIV_skip",
        `RT_${p}_sub:`,
        "SEC", "LDA RT_TMP+1", "SBC RT_RGT+1", "STA RT_TMP+1",
        "LDA RT_TMP", "SBC RT_RGT", "STA RT_TMP",
        "LDA RT_RES+1", "ORA #$01", "STA RT_RES+1",
        `RT_${p}_skip:`,
        "ADM RT_COUNT+1,#$FF", "BNZ RT_DIV_loop",
        `RT_${p}_done:`,
    ];
    R["DIVMOD"] = { deps: [], lines: [
        "RT_DIVMOD:", ...divCore("DIV"), "RTN",
    ] };
    def("DIV16", ["DIVMOD"], ["SJP RT_DIVMOD", ...pushRes]);
    def("MOD16", ["DIVMOD"], ["SJP RT_DIVMOD", ...pushFrom("RT_TMP")]);
    // Comparisons in place: pop only the right operand,
    // compare against the left word where it sits, and
    // overwrite it with the Bool result.
    const cmpInPlace = (name: string, less: number,
        equal: number, greater: number): Assembly => [
        ...popTo("RT_RGT"),
        "LDA (U)", "CPA RT_RGT",
        `BNC RT_${name}_less`, `BNZ RT_${name}_greater`,
        "INC U", "LDA (U)", "CPA RT_RGT+1", "DEC U",
        `BNC RT_${name}_less`, `BNZ RT_${name}_greater`,
        `LDA #$0${equal}`, `BRA RT_${name}_write`,
        `RT_${name}_less:`, `LDA #$0${less}`,
        `BRA RT_${name}_write`,
        `RT_${name}_greater:`, `LDA #$0${greater}`,
        `RT_${name}_write:`,
        "INC U", "STA (U)", "DEC U",
        "LDA #$00", "STA (U)",
    ];
    def("LT16", [], cmpInPlace("LT16", 1, 0, 0));
    def("EQ16", [], cmpInPlace("EQ16", 0, 1, 0));
    def("LE16", [], cmpInPlace("LE16", 1, 1, 0));
    def("GT16", [], cmpInPlace("GT16", 0, 0, 1));
    def("GE16", [], cmpInPlace("GE16", 0, 1, 1));
    // Zero-fill RT_COUNT bytes at RT_RES. Compact:
    // ROM DELU_FROMX ($D3C4) zeroes U bytes at X and
    // destroys U, the data-stack pointer, so preserve
    // it; a zero count skips the call (DELU with 0
    // wraps and zeroes 64K, emulator-probed
    // 2027-01-01). Speed: the plain loop. Callers
    // that overwrite every allocated byte use
    // ALLOC_BUMP instead and pay none of this.
    const allocZero: Assembly = compact ? [
        "LDA RT_COUNT", "ORA RT_COUNT+1", "BZ RT_ALLOC_done",
        "PSH U",
        "LDA RT_RES", "STA XH", "LDA RT_RES+1", "STA XL",
        "LDA RT_COUNT", "STA UH", "LDA RT_COUNT+1", "STA UL",
        "SJP $D3C4", "POP U",
        "RT_ALLOC_done:",
    ] : [
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "RT_ALLOC_loop:",
        "LDA YH", "CPA RT_HEAP", "BNC RT_ALLOC_body",
        "BNZ RT_ALLOC_done",
        "LDA YL", "CPA RT_HEAP+1", "BC RT_ALLOC_done",
        "RT_ALLOC_body:", "LDA #$00", "STA (Y)+",
        "JMP RT_ALLOC_loop",
        "RT_ALLOC_done:",
    ];
    // Allocation: pop byte count, push address, zero-fill.
    def("ALLOC", ["HEAP_GUARD"], [
        ...popTo("RT_COUNT"),
        "LDA RT_HEAP", "STA RT_RES", "LDA RT_HEAP+1", "STA RT_RES+1",
        "REC", "LDA RT_HEAP+1", "ADC RT_COUNT+1", "STA RT_HEAP+1",
        "LDA RT_HEAP", "ADC RT_COUNT", "STA RT_HEAP",
        "SJP RT_HEAP_GUARD",
        ...allocZero, ...pushRes,
    ]);
    // ARRAY_NEW per element size: the size is a
    // compile-time constant at every site, so a
    // power-of-two size shifts the length instead of
    // dragging MUL16 in (a 10-Number array paid the
    // whole multiply inline in compact). Zero-fill
    // is ALLOC's, unchanged. stack: len -> addr,len
    for (const size of [...usedArrayNewSizes].sort((a, b) => a - b)) {
        const pow2 = size > 0 && (size & (size - 1)) === 0;
        const lines: Assembly = [...popTo("RT_LEN")];
        if (size === 1) {
            lines.push(...pushFrom("RT_LEN"));
        } else if (pow2) {
            const k = Math.log2(size);
            lines.push("LDA RT_LEN+1", "SHL", "STA RT_COUNT+1",
                "LDA RT_LEN", "ROL", "STA RT_COUNT");
            for (let i = 1; i < k; i++) {
                lines.push("LDA RT_COUNT+1", "SHL",
                    "STA RT_COUNT+1",
                    "LDA RT_COUNT", "ROL", "STA RT_COUNT");
            }
            lines.push(...pushFrom("RT_COUNT"));
        } else {
            lines.push(...pushFrom("RT_LEN"), ...pushImm(size),
                "SJP RT_MUL16");
        }
        lines.push("SJP RT_ALLOC", ...pushFrom("RT_LEN"));
        def(`ARRAY_NEW${size}`,
            pow2 ? ["ALLOC"] : ["MUL16", "ALLOC"], lines);
    }
    def("ARRAY_BLOCK", ["ALLOC_BUMP", "MUL16"], [
        // stack: elems..., count, elemsize. Elements are
        // contiguous words on the data stack, last on top,
        // so copy word by word in reverse element order.
        ...popTo("RT_TMP2"), ...popTo("RT_LEN"),
        ...pushFrom("RT_LEN"), ...pushFrom("RT_TMP2"),
        "SJP RT_MUL16", ...popTo("RT_COUNT"),
        ...pushFrom("RT_COUNT"), "SJP RT_ALLOC_BUMP", ...popTo("RT_PTR"),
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
    def("ARRAY_BLOCK_BYTE", ["ALLOC_BUMP"], [
        // Compact packed Byte/Bool block: elements are
        // words on the stack (hi=0, lo=value), last on
        // top; copy each low byte in reverse order.
        // Stack: elems..., count, size=1.
        ...discardWords(1), ...popTo("RT_LEN"),
        ...pushFrom("RT_LEN"), "SJP RT_ALLOC_BUMP", ...popTo("RT_PTR"),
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
    def("ALLOC_BUMP", ["HEAP_GUARD"], [
        // Bump allocation without zero-fill, for the
        // callers that overwrite every byte: pop count,
        // push address. RT_BUMP_CORE is the same bump
        // with the count already in RT_COUNT, for the
        // shared ALLOC below.
        ...popTo("RT_COUNT"),
        "RT_BUMP_CORE:",
        "LDA RT_HEAP", "STA RT_RES", "LDA RT_HEAP+1", "STA RT_RES+1",
        "REC", "LDA RT_HEAP+1", "ADC RT_COUNT+1", "STA RT_HEAP+1",
        "LDA RT_HEAP", "ADC RT_COUNT", "STA RT_HEAP",
        "SJP RT_HEAP_GUARD",
        ...pushRes,
    ]);
    def("ARRAY_BLOCK_WORD", ["ALLOC_BUMP"], [
        // Compact word-element block: stack elems...,
        // count, size=2. No MUL16: byte count is len<<1,
        // elements pop in reverse order straight into
        // the fresh array from its end.
        ...discardWords(1), ...popTo("RT_LEN"),
        "REC", "LDA RT_LEN+1", "ADC RT_LEN+1", "STA RT_COUNT+1",
        "LDA RT_LEN", "ADC RT_LEN", "STA RT_COUNT",
        ...pushFrom("RT_COUNT"), "SJP RT_ALLOC_BUMP", ...popTo("RT_PTR"),
        // dst = ptr + count - 2, remaining = len
        "REC", "LDA RT_PTR+1", "ADC RT_COUNT+1", "STA RT_RGT+1",
        "LDA RT_PTR", "ADC RT_COUNT", "STA RT_RGT",
        "SEC", "LDA RT_RGT+1", "SBC #$02", "STA RT_RGT+1",
        "LDA RT_RGT", "SBC #$00", "STA RT_RGT",
        "LDA RT_LEN", "STA RT_TMP2", "LDA RT_LEN+1", "STA RT_TMP2+1",
        "RT_ABW_loop:", "LDA RT_TMP2", "ORA RT_TMP2+1", "BZ RT_ABW_done",
        ...POP_Y,
        "LDA RT_RGT", "STA XH", "LDA RT_RGT+1", "STA XL",
        "LDA YH", "STA (X)+", "LDA YL", "STA (X)",
        "SEC", "LDA RT_RGT+1", "SBC #$02", "STA RT_RGT+1",
        "LDA RT_RGT", "SBC #$00", "STA RT_RGT",
        "SEC", "LDA RT_TMP2+1", "SBC #$01", "STA RT_TMP2+1",
        "LDA RT_TMP2", "SBC #$00", "STA RT_TMP2",
        "JMP RT_ABW_loop",
        "RT_ABW_done:",
        ...pushFrom("RT_PTR"), ...pushFrom("RT_LEN"),
    ]);
    def("CHANGE_BYTE", [], [
        // addr,len,index,value,size=1, bounds trap.
        ...discardWords(1), ...popTo("RT_RES"),
        ...popTo("RT_TMP"), ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        ...boundsTrap("RT_CB"),
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA RT_RES+1", "STA (Y)",
    ]);
    // at/change: stack addr,len,index,size (change: +value
    // below size). Bounds: change traps (HLT) out of range.
    def("DUP", [], [
        ...POP_Y, ...PUSH_Y, ...PUSH_Y,
    ]);
    def("AT_WORD", ["ADD16", "LOADW"], [
        ...discardWords(1), ...popTo("RT_TMP"), ...discardWords(1),
        ...shiftWord("RT_TMP", 1), ...pushFrom("RT_TMP"),
        "SJP RT_ADD16",
        ...pushImm(0), "SJP RT_LOADW",
    ]);
    def("AT_PAIR", ["ADD16", "LOADW", "LOADW2", "DUP"], [
        ...discardWords(1), ...popTo("RT_TMP"), ...discardWords(1),
        ...shiftWord("RT_TMP", 2), ...pushFrom("RT_TMP"),
        "SJP RT_ADD16", "SJP RT_DUP",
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
    def("AT_SBYTE", [], [
        // addr,len,index,size=1: signed byte at addr+index,
        // sign-extended into the stack word.
        ...discardWords(1),
        ...popTo("RT_TMP"), ...discardWords(1), ...popTo("RT_PTR"),
        "REC", "LDA RT_PTR+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_TMP", "STA YH",
        "LDA (Y)", "STA YL", "CPA #$80", "BC RT_ATSB_neg",
        "LDA #$00", "BRA RT_ATSB_done",
        "RT_ATSB_neg:", "LDA #$FF",
        "RT_ATSB_done:", "STA YH", ...PUSH_Y,
    ]);
    def("CHANGE_WORD", ["ADD16"], [
        // addr,len,index,value,size=2. The value waits
        // in RT_DIVIDEND: ADD16 destroys RT_RES.
        ...discardWords(1), ...popTo("RT_DIVIDEND"),
        // bounds: index < len else trap
        ...POP_Y, "LDA YH", "STA RT_TMP", "LDA YL", "STA RT_TMP+1",
        ...POP_Y, "LDA YH", "STA RT_LEN", "LDA YL", "STA RT_LEN+1",
        ...boundsTrap("RT_CW"),
        ...shiftWord("RT_TMP", 1), ...pushFrom("RT_TMP"),
        ...runtimeCall("ADD16"),
        ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA RT_DIVIDEND", "STA (Y)+", "LDA RT_DIVIDEND+1", "STA (Y)",
    ]);
    def("CHANGE_PAIR", ["ADD16"], [
        // Pair value waits in RT_DIVIDEND/RT_DIGCOUNT:
        // ADD16 destroys RT_RES and RT_LFT. size=4.
        ...discardWords(1),
        ...popTo("RT_DIGCOUNT"), ...popTo("RT_DIVIDEND"),
        ...POP_Y, "LDA YH", "STA RT_TMP", "LDA YL", "STA RT_TMP+1",
        ...POP_Y, "LDA YH", "STA RT_LEN", "LDA YL", "STA RT_LEN+1",
        ...boundsTrap("RT_CP"),
        ...shiftWord("RT_TMP", 2), ...pushFrom("RT_TMP"),
        ...runtimeCall("ADD16"),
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
    def("CHAR_STR", ["ALLOC_BUMP"], [
        // stack addr -> fresh 1-char string pair
        ...popTo("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA (Y)", "STA RT_TMP+1",
        ...pushImm(1), "SJP RT_ALLOC_BUMP", ...popTo("RT_RES"),
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA RT_TMP+1", "STA (Y)",
        ...pushRes, ...pushImm(1),
    ]);
    def("STR_AT", ["ADD16", "CHAR_STR"], [
        // addr,len,index -> 1-char string
        ...popTo("RT_TMP"), ...discardWords(1),
        ...pushFrom("RT_TMP"), "SJP RT_ADD16", "SJP RT_CHAR_STR",
    ]);
    def("STRJOIN", ["ALLOC_BUMP"], [
        // laddr,llen,raddr,rlen -> fresh pair
        ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        ...popTo("RT_TMP2"), ...popTo("RT_LFT"),
        "REC", "LDA RT_TMP2+1", "ADC RT_LEN+1", "STA RT_COUNT+1",
        "LDA RT_TMP2", "ADC RT_LEN", "STA RT_COUNT",
        ...pushFrom("RT_COUNT"), "SJP RT_ALLOC_BUMP", ...popTo("RT_RES"),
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
    // Compact: ROM SYSMSG_3 ($D049) copies UL bytes
    // (X)->(Y) per call, so chunk at 255; it destroys
    // X, Y and UL (the data-stack low byte), hence
    // PSH/POP U around the calls and src/dst/count
    // kept in cells. A count under 256 is one call
    // and done; a full 255 chunk leaves count-255,
    // which is low+1 with high-1 unless low wrapped.
    R["COPY"] = { deps: [], lines: compact ? [
        "RT_COPY:",
        "LDA RT_TMP", "STA XH", "LDA RT_TMP+1", "STA XL",
        "LDA RT_RGT", "STA YH", "LDA RT_RGT+1", "STA YL",
        "PSH U",
        "RT_COPY_loop:",
        "LDA RT_COUNT", "BNZ RT_COPY_full",
        "LDA RT_COUNT+1", "BZ RT_COPY_done",
        "STA UL", "SJP $D049", "BRA RT_COPY_done",
        "RT_COPY_full:", "LDA #$FF", "STA UL", "SJP $D049",
        "LDA RT_COUNT+1", "INA", "STA RT_COUNT+1",
        "BZ RT_COPY_loop",
        "ADM RT_COUNT,#$FF", "BRA RT_COPY_loop",
        "RT_COPY_done:", "POP U", "RTN",
    ] : [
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
    // String compare through ROM COMPARE_STR ($D0F9):
    // CSI operands in AR-X/AR-Y, length one byte, so
    // compare in chunks of at most 255. No language
    // limit: strings of any length work, the chunk
    // loop is the price of the byte length. Cells:
    // RT_LFT aaddr, RT_TMP2 alen remaining, RT_PTR
    // baddr, RT_LEN blen remaining, RT_COUNT offset,
    // RT_RGT+1 chunk. Result BCD 1/0 at $7A02.
    // Stack: aaddr, alen, baddr, blen -> Bool.
    const strCmpChunk = (relation: number): Assembly => [
        // CSI AR-X: aaddr+offset, chunk
        "REC", "LDA RT_LFT+1", "ADC RT_COUNT+1", "STA $7A06",
        "LDA RT_LFT", "ADC RT_COUNT", "STA $7A05",
        "LDA #$D0", "STA $7A04",
        "LDA RT_RGT+1", "STA $7A07",
        // CSI AR-Y: baddr+offset, chunk
        "REC", "LDA RT_PTR+1", "ADC RT_COUNT+1", "STA $7A16",
        "LDA RT_PTR", "ADC RT_COUNT", "STA $7A15",
        "LDA #$D0", "STA $7A14",
        "LDA RT_RGT+1", "STA $7A17",
        "PSH U", `LDA #$0${relation}`, "SJP $D0F9", "POP U",
        "LDA $7A02",
    ];
    def("STR_EQ", [], [
        ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        ...popTo("RT_TMP2"), ...popTo("RT_LFT"),
        "LDA RT_TMP2", "CPA RT_LEN", "BNZ RT_SEQ_false",
        "LDA RT_TMP2+1", "CPA RT_LEN+1", "BNZ RT_SEQ_false",
        "LDA #$00", "STA RT_COUNT", "STA RT_COUNT+1",
        "RT_SEQ_loop:",
        "LDA RT_TMP2", "ORA RT_TMP2+1", "BZ RT_SEQ_true",
        // chunk = min(remaining, 255) in RT_RGT+1
        "LDA RT_TMP2", "BNZ RT_SEQ_full",
        "LDA RT_TMP2+1", "BRA RT_SEQ_chunk",
        "RT_SEQ_full:", "LDA #$FF",
        "RT_SEQ_chunk:", "STA RT_RGT+1",
        ...strCmpChunk(4), "BZ RT_SEQ_false",
        // offset += chunk, remaining -= chunk
        "REC", "LDA RT_COUNT+1", "ADC RT_RGT+1", "STA RT_COUNT+1",
        "LDA RT_COUNT", "ADC #$00", "STA RT_COUNT",
        "SEC", "LDA RT_TMP2+1", "SBC RT_RGT+1", "STA RT_TMP2+1",
        "LDA RT_TMP2", "SBC #$00", "STA RT_TMP2",
        "JMP RT_SEQ_loop",
        "RT_SEQ_true:", ...pushImm(1), "RTN",
        "RT_SEQ_false:", ...pushImm(0),
    ]);
    // Lexicographic unsigned-byte order, shorter
    // prefix smaller: per chunk ask ROM relation 1
    // (<) then 4 (=); neither means greater. When a
    // side runs out, the shorter prefix decides.
    def("STR_LT", [], [
        ...popTo("RT_LEN"), ...popTo("RT_PTR"),
        ...popTo("RT_TMP2"), ...popTo("RT_LFT"),
        "LDA #$00", "STA RT_COUNT", "STA RT_COUNT+1",
        "RT_SLT_loop:",
        // a exhausted: true iff b remains
        "LDA RT_TMP2", "ORA RT_TMP2+1", "BNZ RT_SLT_b",
        "LDA RT_LEN", "ORA RT_LEN+1", "BZ RT_SLT_false",
        "BRA RT_SLT_true",
        // b exhausted, a remains: false
        "RT_SLT_b:",
        "LDA RT_LEN", "ORA RT_LEN+1", "BZ RT_SLT_false",
        // chunk = min(alen, blen, 255) in RT_RGT+1
        "LDA RT_TMP2", "CPA RT_LEN", "BNC RT_SLT_amin",
        "BNZ RT_SLT_bmin",
        "LDA RT_TMP2+1", "CPA RT_LEN+1", "BC RT_SLT_bmin",
        "RT_SLT_amin:",
        "LDA RT_TMP2", "STA RT_RGT",
        "LDA RT_TMP2+1", "STA RT_RGT+1", "BRA RT_SLT_cap",
        "RT_SLT_bmin:",
        "LDA RT_LEN", "STA RT_RGT",
        "LDA RT_LEN+1", "STA RT_RGT+1",
        "RT_SLT_cap:",
        "LDA RT_RGT", "BNZ RT_SLT_full",
        "LDA RT_RGT+1", "BRA RT_SLT_chunk",
        "RT_SLT_full:", "LDA #$FF",
        "RT_SLT_chunk:", "STA RT_RGT+1",
        ...strCmpChunk(1), "BNZ RT_SLT_true",
        ...strCmpChunk(4), "BZ RT_SLT_false",
        // chunk equal: advance both sides
        "REC", "LDA RT_COUNT+1", "ADC RT_RGT+1", "STA RT_COUNT+1",
        "LDA RT_COUNT", "ADC #$00", "STA RT_COUNT",
        "SEC", "LDA RT_TMP2+1", "SBC RT_RGT+1", "STA RT_TMP2+1",
        "LDA RT_TMP2", "SBC #$00", "STA RT_TMP2",
        "SEC", "LDA RT_LEN+1", "SBC RT_RGT+1", "STA RT_LEN+1",
        "LDA RT_LEN", "SBC #$00", "STA RT_LEN",
        "JMP RT_SLT_loop",
        "RT_SLT_true:", ...pushImm(1), "RTN",
        "RT_SLT_false:", ...pushImm(0),
    ]);

    // Guards: heap bump must stay inside the declared
    // RAM budget (origin+ramBytes), and a recursive call
    // must leave the data stack clear of the hardware
    // stack below it and the hardware stack clear of the
    // RAM floor. Failure is a visible trap, never silent
    // corruption: ERR HEAP / ERR STACK on the LCD through
    // the verified ROM CHAR_OUT (the declared ROM
    // revision is mandatory on this target), then HLT.
    // The trap message rides inline after the SJP.
    const trap = (msg: string): Assembly => [
        "SJP RT_TRAP", `DB ${msg.length},"${msg}"`,
    ];
    // Terminal: no register preservation at all. Clear
    // the LCD (VEJ $FFF2, X preserved), home the ROM
    // cursor, print the inline message with the ROM
    // OUTBUF_2_LCD_1 (VEJ $FF92, U->text, A=length),
    // halt. About twenty bytes, paid only by programs
    // that allocate or recurse.
    R["TRAP"] = { deps: [], lines: [
        "RT_TRAP:", "POP X", "VEJ $FFF2",
        "LDA #$00", "STA $7875", "STA $787C",
        "LDA (X)+", "LDU X", "VEJ $FF92", "HLT",
    ] };
    def("HEAP_GUARD", ["TRAP"], [
        // limit-1-heap borrows exactly when the bump
        // passed the declared RAM budget.
        "REC",
        `LDA #$${(heapLimit & 0xff).toString(16).toUpperCase().padStart(2, "0")}`,
        "SBC RT_HEAP+1",
        `LDA #$${((heapLimit) >> 8).toString(16).toUpperCase().padStart(2, "0")}`,
        "SBC RT_HEAP", "BC RT_HEAP_GUARD_ok",
        ...trap("ERR HEAP"),
        "RT_HEAP_GUARD_ok:",
    ]);
    def("STACK_GUARD", ["TRAP"], [
        // Data stack (U, grows down from $40FE) must stay
        // above the hardware stack top $40BE plus margin
        // for return addresses and PSH pairs.
        "LDX U", "LDA XH", "CPA #$40", "BNZ RT_STACK_GUARD_hw",
        "LDA XL", "CPA #$D0", "BNC RT_STACK_GUARD_trap",
        "RT_STACK_GUARD_hw:",
        // Hardware stack (S, grows down from $40BE) must
        // stay clear of the $4000 RAM floor.
        "LDX S", "LDA XH", "CPA #$40", "BNZ RT_STACK_GUARD_ok",
        "LDA XL", "CPA #$10", "BC RT_STACK_GUARD_ok",
        "RT_STACK_GUARD_trap:", ...trap("ERR STACK"),
        "RT_STACK_GUARD_ok:",
    ]);

    wideRuntime(R, def);

    // LCD clear + emit + print routines are appended by
    // lcdRuntimeAsm below (font/table data included).
    lcdRuntime(R, def, seeds);

    // Dependency closure over the declared deps (the
    // fallthrough pairs, which no call names) plus
    // every RT_ routine a body actually references:
    // SJP/JMP targets and the helper expansions
    // (PUSH_Y, popTo, pushImm, ...) all appear as
    // text in the lines, so the graph needs no
    // hand-maintained mirror of them. Scratch cells
    // and internal labels are not in R and drop out.
    const computeRefs = () => {
        const map = new Map<string, string[]>();
        for (const [name, routine] of Object.entries(R)) {
            const found = new Set<string>();
            for (const line of routine.lines) {
                for (const m of line.matchAll(
                    /\bRT_([A-Z][A-Z0-9_]*)\b/g)) {
                    if (m[1] !== name && R[m[1]] !== undefined) {
                        found.add(m[1]);
                    }
                }
            }
            map.set(name, [...found]);
        }
        return map;
    };
    // ALLOC and ALLOC_BUMP share the bump: when a
    // program reaches both, ALLOC rides on the bump
    // core instead of duplicating it (the address it
    // pushes is the address ALLOC returns, RT_COUNT
    // survives it, RT_RES holds it for the
    // zero-fill). When only ALLOC is reached, its
    // self-contained body stays: no bump body is
    // pulled in for nothing.
    {
        const refs0 = computeRefs();
        const reach = new Set(seeds);
        let grew = true;
        while (grew) {
            grew = false;
            for (const name of [...reach]) {
                for (const dep of [...(R[name]?.deps ?? []),
                    ...(refs0.get(name) ?? [])]) {
                    if (!reach.has(dep)) {
                        reach.add(dep);
                        grew = true;
                    }
                }
            }
        }
        if (reach.has("ALLOC") && reach.has("ALLOC_BUMP")) {
            R["ALLOC"] = { deps: ["ALLOC_BUMP"], lines: [
                "RT_ALLOC:",
                ...popTo("RT_COUNT"),
                "SJP RT_BUMP_CORE",
                ...allocZero, "RTN",
            ] };
        }
    }
    usedRuntime = seeds;
    const refs = computeRefs();
    let changed = true;
    while (changed) {
        changed = false;
        for (const name of [...usedRuntime]) {
            const deps = [...(R[name]?.deps ?? []),
                ...(refs.get(name) ?? [])];
            for (const dep of deps) {
                if (!usedRuntime.has(dep)) {
                    usedRuntime.add(dep);
                    changed = true;
                }
            }
        }
    }
    const lines: Assembly = ["; --- runtime (only used routines) ---"];
    runtimeHeads = new Set();
    for (const name of Object.keys(R)) {
        if (usedRuntime.has(name)) {
            runtimeHeads.add(`RT_${name}`);
            lines.push(...R[name].lines);
        }
    }
    if (usedRuntime.has("EMIT_OWN")) {
        // Only the opt-in 3x5 library word pays the font
        // table and bit masks; base print is ROM.
        runtimeHeads.add("RT_FONT");
        runtimeHeads.add("RT_BITMASK");
        runtimeHeads.add("RT_ROWMASK");
        lines.push(...dbLines("RT_FONT", fontBytes()));
        lines.push("RT_BITMASK:", "DB 2,4,8,1,2,32,64,128,16,32");
        lines.push("RT_ROWMASK:", "DB 1,2,4,8,16");
    }
    return lines;
}


// Wide/signed runtime, generated per byte width and
// emitted only when used (dependency closure), so a
// program without Long/signed/2Long/Decimal pays zero
// bytes for all of it. Values are big-endian bytes
// contiguous on the data stack, least significant byte
// on top; scratch arrays are right-aligned 8-byte
// big-endian. Semantics match the other targets: wrap
// modulo 2^width, signed division truncates toward
// zero with the remainder taking the dividend's sign,
// division by zero is RISC-V style (quotient all ones,
// remainder the dividend), shr is arithmetic for signed
// types, and a shift count negative or past the width
// yields 0.
function wideRuntime(
    R: Record<string, { deps: string[], lines: Assembly }>,
    def: (name: string, deps: string[], lines: Assembly) => void,
): void {
    // Stack layout: words are pushed most significant
    // first, so the least significant word is on top
    // and ascending stack bytes are word-reversed
    // (LS hi, LS lo, next hi, next lo, ...). Scratch
    // arrays are plain big-endian. popBytes/pushBytes
    // translate between the two.
    const popBytes = (label: string, n: number): Assembly => {
        const lines: Assembly = [];
        for (let i = 0; i < n; i++) {
            const pos = 7 - (Math.floor(i / 2) * 2 + (1 - i % 2));
            lines.push("LDA (U)", "INC U", `STA ${label}+${pos}`);
        }
        return lines;
    };
    const pushBytes = (label: string, n: number): Assembly => {
        const lines: Assembly = [];
        for (let w = 0; w < n / 2; w++) {
            const hi = 8 - n + w * 2;
            lines.push("DEC U", `LDA ${label}+${hi + 1}`, "STA (U)",
                "DEC U", `LDA ${label}+${hi}`, "STA (U)");
        }
        return lines;
    };
    // Stack byte offsets from U, least significant first.
    const lsbOffsets = (n: number): number[] => {
        const offsets: number[] = [];
        for (let w = 0; w < n / 2; w++) offsets.push(w * 2 + 1, w * 2);
        return offsets;
    };
    const zeroBytes = (label: string): Assembly => [
        "LDA #$00",
        ...Array.from({ length: 8 }, (_, i) => `STA ${label}+${i}`),
    ];
    // Negate the right-aligned n-byte array at label.
    const negate = (label: string, n: number, tag: string): Assembly => {
        const lines: Assembly = [];
        for (let i = 8 - n; i < 8; i++) {
            lines.push(`LDA ${label}+${i}`, "EOR #$FF",
                `STA ${label}+${i}`);
        }
        lines.push("SEC");
        for (let i = 7; i >= 8 - n; i--) {
            lines.push(`LDA ${label}+${i}`, "ADC #$00",
                `STA ${label}+${i}`);
            if (i > 8 - n) lines.push(`BNC ${tag}_done`);
        }
        lines.push(`${tag}_done:`);
        return lines;
    };

    def("SEXT8", [], [
        "INC U", "LDA (U)", "DEC U", "CPA #$80", "BC RT_SEXT8_neg",
        "LDA #$00", "STA (U)", "RTN",
        "RT_SEXT8_neg:", "LDA #$FF", "STA (U)",
    ]);

    // Casts between widths.
    for (const src of [2, 4, 8]) {
        for (const dst of [2, 4, 8]) {
            if (src === dst) continue;
            for (const sign of ["S", "U"]) {
                const lines: Assembly = [...popBytes("RT_WCAST", src)];
                if (dst > src) {
                    lines.push(sign === "S"
                        ? `LDA RT_WCAST+${8 - src}` : "LDA #$00");
                    if (sign === "S") {
                        lines.push("CPA #$80", `BC RT_CAST_${src}_${dst}S_neg`,
                            "LDA #$00", `BRA RT_CAST_${src}_${dst}S_ext`,
                            `RT_CAST_${src}_${dst}S_neg:`, "LDA #$FF",
                            `RT_CAST_${src}_${dst}S_ext:`);
                    }
                    lines.push("STA RT_WSIGN+1");
                    for (let i = 0; i < dst - src; i++) {
                        lines.push("DEC U", "LDA RT_WSIGN+1", "STA (U)");
                    }
                }
                lines.push(...pushBytes("RT_WCAST", Math.min(src, dst)));
                def(`CAST_${src}_${dst}${sign}`, [], lines);
            }
        }
    }

    // Shift-count saturation to a word: negative or
    // above 255 becomes 255, past every width.
    for (const n of [2, 4, 8]) {
        for (const sign of ["S", "U"]) {
            const tag = `RT_SATCOUNT_${n}${sign}`;
            const lines: Assembly = [...popBytes("RT_WCAST", n)];
            if (sign === "S") {
                lines.push(`LDA RT_WCAST+${8 - n}`, "CPA #$80", `BC ${tag}_sat`);
            }
            for (let i = 8 - n; i < 7; i++) {
                lines.push(`LDA RT_WCAST+${i}`, `BNZ ${tag}_sat`);
            }
            lines.push("LDA RT_WCAST+7", `BRA ${tag}_push`,
                `${tag}_sat:`, "LDA #$FF",
                `${tag}_push:`, "STA RT_WCNT+1",
                "DEC U", "LDA RT_WCNT+1", "STA (U)",
                "DEC U", "LDA #$00", "STA (U)");
            def(`SATCOUNT_${n}${sign}`, [], lines);
        }
    }

    // Add/sub/bitwise in place: pop the right operand,
    // fold it into the left bytes where they sit.
    const fold = (n: number, op: string, carry?: string): Assembly => {
        const lines: Assembly = [
            ...popBytes("RT_WR", n), "LDX U",
            `LD YH,#RT_WR>>8`, "LD YL,#RT_WR&255", "LDA #$07", "ADR Y",
            ...(carry ? [carry] : []),
        ];
        let at = 0;
        for (const offset of lsbOffsets(n)) {
            while (at < offset) { lines.push("INC X"); at++; }
            while (at > offset) { lines.push("DEC X"); at--; }
            lines.push("LDA (X)", `${op} (Y)`, "STA (X)", "DEC Y");
        }
        return lines;
    };
    for (const n of [2, 4, 8]) {
        def(`WADD${n}`, [], fold(n, "ADC", "REC"));
        def(`WSUB${n}`, [], fold(n, "SBC", "SEC"));
        def(`WAND${n}`, [], fold(n, "AND"));
        def(`WOR${n}`, [], fold(n, "ORA"));
        def(`WXOR${n}`, [], fold(n, "EOR"));
        const bnot: Assembly = ["LDX U"];
        for (let i = 0; i < n; i++) {
            bnot.push("LDA (X)", "EOR #$FF", "STA (X)");
            if (i + 1 < n) bnot.push("INC X");
        }
        def(`WBNOT${n}`, [], bnot);
    }

    // Comparisons: one shared core per width/sign
    // returns 0/1/2 (less/equal/greater) in RT_WCNT+1
    // and discards the left operand; each operator is a
    // small stub mapping the code to its Bool.
    for (const n of [2, 4, 8]) {
        for (const sign of ["S", "U"]) {
            const tag = `RT_WCMP${n}${sign}`;
            const lines: Assembly = [
                ...popBytes("RT_WR", n), "LDX U",
                `LD YH,#RT_WR>>8`, "LD YL,#RT_WR&255",
                ...(8 - n > 0 ? [`LDA #$0${8 - n}`, "ADR Y"] : []),
            ];
            // Left bytes MSB first sit at stack offsets
            // n-2, n-1, n-4, n-3, ... (word-reversed).
            const msbOffsets: number[] = [];
            for (let w = n / 2 - 1; w >= 0; w--) {
                msbOffsets.push(w * 2, w * 2 + 1);
            }
            let at = 0;
            for (let i = 0; i < n; i++) {
                while (at < msbOffsets[i]) { lines.push("INC X"); at++; }
                while (at > msbOffsets[i]) { lines.push("DEC X"); at--; }
                if (i === 0 && sign === "S") {
                    lines.push("LDA (Y)", "EOR #$80", "STA RT_WCNT+1",
                        "LDA (X)", "EOR #$80", "CPA RT_WCNT+1");
                } else {
                    lines.push("LDA (X)", "CPA (Y)");
                }
                lines.push(`BNC ${tag}_less`, `BNZ ${tag}_greater`);
                if (i + 1 < n) lines.push("INC Y");
            }
            lines.push("LDA #$01", `BRA ${tag}_write`,
                `${tag}_less:`, "LDA #$00", `BRA ${tag}_write`,
                `${tag}_greater:`, "LDA #$02",
                `${tag}_write:`, "STA RT_WCNT+1",
                ...Array.from({ length: n }, () => "INC U"));
            def(`WCMP${n}${sign}`, [], lines);
            for (const [name, less, equal, greater] of [
                ["WLT", 1, 0, 0], ["WLE", 1, 1, 0], ["WEQ", 0, 1, 0],
                ["WGT", 0, 0, 1], ["WGE", 0, 1, 1],
            ] as const) {
                const stag = `RT_${name}${n}${sign}`;
                def(`${name}${n}${sign}`, [`WCMP${n}${sign}`], [
                    `SJP RT_WCMP${n}${sign}`,
                    "LDA RT_WCNT+1", "BZ " + stag + "_less",
                    "CPA #$01", "BZ " + stag + "_equal",
                    `LDA #$0${greater}`, `BRA ${stag}_write`,
                    `${stag}_less:`, `LDA #$0${less}`,
                    `BRA ${stag}_write`,
                    `${stag}_equal:`, `LDA #$0${equal}`,
                    `${stag}_write:`, "STA RT_WCNT+1",
                    "DEC U", "LDA RT_WCNT+1", "STA (U)",
                    "DEC U", "LDA #$00", "STA (U)",
                ]);
            }
        }
    }

    // Multiply: shift-add over n*8 bits, wrap modulo
    // 2^(8n) by construction.
    for (const n of [2, 4, 8]) {
        const tag = `RT_WMUL${n}`;
        const addRes: Assembly = ["REC"];
        for (let i = 7; i >= 8 - n; i--) {
            addRes.push(`LDA RT_WRES+${i}`, `ADC RT_WL+${i}`,
                `STA RT_WRES+${i}`);
        }
        const shlL: Assembly = ["REC"];
        for (let i = 7; i >= 8 - n; i--) {
            shlL.push(`LDA RT_WL+${i}`, `ADC RT_WL+${i}`,
                `STA RT_WL+${i}`);
        }
        const shrR: Assembly = ["REC"];
        for (let i = 8 - n; i < 8; i++) {
            shrR.push(`LDA RT_WR+${i}`, "ROR", `STA RT_WR+${i}`);
        }
        def(`WMUL${n}`, [], [
            ...popBytes("RT_WR", n), ...popBytes("RT_WL", n),
            ...zeroBytes("RT_WRES"),
            `LDA #$${(n * 8).toString(16).toUpperCase()}`, "STA RT_WCNT+1",
            `${tag}_loop:`,
            "LDA RT_WR+7", "AND #$01", `BZ ${tag}_skip`,
            ...addRes,
            `${tag}_skip:`, ...shlL, ...shrR,
            "ADM RT_WCNT+1,#$FF", `BNZ ${tag}_loop`,
            ...pushBytes("RT_WRES", n),
        ]);
    }

    // Divide/modulo: restoring division over n*8 bits.
    for (const n of [2, 4, 8]) {
        for (const sign of ["S", "U"]) {
            for (const which of ["WDIVMOD"]) {
                const tag = `RT_${which}${n}${sign}`;
                const lines: Assembly = [
                    ...popBytes("RT_WR", n), ...popBytes("RT_WL", n),
                ];
                // Original dividend saved for div-by-zero
                // remainder and signed remainder sign.
                for (let i = 0; i < n; i++) {
                    lines.push(`LDA RT_WL+${8 - n + i}`,
                        `STA RT_WCAST+${8 - n + i}`);
                }
                if (sign === "S") {
                    lines.push(
                        "LDA #$00", "STA RT_WSIGN", "STA RT_WSIGN+1",
                        `LDA RT_WL+${8 - n}`, "CPA #$80", `BNC ${tag}_lpos`,
                        "LDA #$01", "STA RT_WSIGN", "STA RT_WSIGN+1",
                        ...negate("RT_WL", n, `${tag}_negl`),
                        `${tag}_lpos:`,
                        `LDA RT_WR+${8 - n}`, "CPA #$80", `BNC ${tag}_rpos`,
                        "LDA RT_WSIGN", "EOR #$01", "STA RT_WSIGN",
                        ...negate("RT_WR", n, `${tag}_negr`),
                        `${tag}_rpos:`);
                }
                // Divisor zero?
                lines.push("LDA #$00");
                for (let i = 8 - n; i < 8; i++) {
                    lines.push(`ORA RT_WR+${i}`);
                }
                lines.push(`BNZ ${tag}_go`,
                    "LDA #$FF",
                    ...Array.from({ length: n },
                        (_, i) => `STA RT_WRES+${8 - n + i}`));
                for (let i = 0; i < n; i++) {
                    lines.push(`LDA RT_WCAST+${8 - n + i}`,
                        `STA RT_WREM+${8 - n + i}`);
                }
                lines.push(`BRA ${tag}_push`, `${tag}_go:`,
                    ...zeroBytes("RT_WRES"), ...zeroBytes("RT_WREM"),
                    `LDA #$${(n * 8).toString(16).toUpperCase()}`,
                    "STA RT_WCNT+1",
                    `${tag}_loop:`);
                // Shift dividend left, carry into remainder.
                lines.push("REC");
                for (let i = 7; i >= 8 - n; i--) {
                    lines.push(`LDA RT_WL+${i}`, `ADC RT_WL+${i}`,
                        `STA RT_WL+${i}`);
                }
                for (let i = 7; i >= 8 - n; i--) {
                    lines.push(`LDA RT_WREM+${i}`, `ADC RT_WREM+${i}`,
                        `STA RT_WREM+${i}`);
                }
                // Quotient <<= 1.
                lines.push("REC");
                for (let i = 7; i >= 8 - n; i--) {
                    lines.push(`LDA RT_WRES+${i}`, `ADC RT_WRES+${i}`,
                        `STA RT_WRES+${i}`);
                }
                // If remainder >= divisor: subtract, set bit.
                for (let i = 8 - n; i < 8; i++) {
                    lines.push(`LDA RT_WREM+${i}`, `CPA RT_WR+${i}`,
                        `BNC ${tag}_skip`, `BNZ ${tag}_sub`);
                }
                lines.push(`${tag}_sub:`, "SEC");
                for (let i = 7; i >= 8 - n; i--) {
                    lines.push(`LDA RT_WREM+${i}`, `SBC RT_WR+${i}`,
                        `STA RT_WREM+${i}`);
                }
                lines.push("LDA RT_WRES+7", "ORA #$01", "STA RT_WRES+7",
                    `${tag}_skip:`,
                    "ADM RT_WCNT+1,#$FF", `BNZ ${tag}_loop`);
                if (sign === "S") {
                    lines.push(
                        "LDA RT_WSIGN", `BZ ${tag}_qpos`,
                        ...negate("RT_WRES", n, `${tag}_negq`),
                        `${tag}_qpos:`,
                        "LDA RT_WSIGN+1", `BZ ${tag}_push`,
                        ...negate("RT_WREM", n, `${tag}_negr2`));
                }
                lines.push(`${tag}_push:`,
                    "LDA RT_WWHICH+1", `BNZ ${tag}_rem`,
                    ...pushBytes("RT_WRES", n), "RTN",
                    `${tag}_rem:`, ...pushBytes("RT_WREM", n));
                // def() appends RTN; the quotient path
                // returns through the explicit RTN above.
                def(`${which}${n}${sign}`, [], lines);
                def(`WDIV${n}${sign}`, [`WDIVMOD${n}${sign}`], [
                    "LDA #$00", "STA RT_WWHICH+1",
                    `JMP RT_WDIVMOD${n}${sign}`,
                ]);
                def(`WMOD${n}${sign}`, [`WDIVMOD${n}${sign}`], [
                    "LDA #$01", "STA RT_WWHICH+1",
                    `JMP RT_WDIVMOD${n}${sign}`,
                ]);
            }
        }
    }

    // Shifts. Count word on top (saturated by caller).
    for (const n of [1, 2, 4, 8]) {
        for (const kind of ["WSHL", "WSHR", "WSAR"]) {
            if (n === 1 && kind === "WSHL") { /* byte shl */ }
            const tag = `RT_${kind}${n}`;
            const width = n * 8;
            const lines: Assembly = [];
            // Pop count into RT_WCNT.
            lines.push("LDA (U)", "STA RT_WCNT", "INC U",
                "LDA (U)", "STA RT_WCNT+1", "INC U");
            if (n === 1) {
                // Value word on stack, operate on low byte.
                lines.push("LDA RT_WCNT", `BNZ ${tag}_zero`,
                    "LDA RT_WCNT+1", "CPA #$08", `BC ${tag}_zero`,
                    "STA RT_WCNT+1",
                    `${tag}_loop:`, "LDA RT_WCNT+1", `BZ ${tag}_done`,
                    "INC U");
                if (kind === "WSHL") {
                    lines.push("LDA (U)", "SHL", "STA (U)");
                } else if (kind === "WSHR") {
                    lines.push("LDA (U)", "SHR", "STA (U)");
                } else {
                    lines.push("LDA (U)", "CPA #$80", "BC " + tag + "_neg",
                        "REC", `BRA ${tag}_shift`,
                        `${tag}_neg:`, "SEC",
                        `${tag}_shift:`, "ROR", "STA (U)");
                }
                lines.push("DEC U", "ADM RT_WCNT+1,#$FF",
                    `BRA ${tag}_loop`,
                    `${tag}_zero:`, "INC U", "LDA #$00", "STA (U)",
                    "DEC U",
                    `${tag}_done:`);
                def(`${kind}${n}`, [], lines);
                continue;
            }
            lines.push("LDA RT_WCNT", `BNZ ${tag}_zero`,
                "LDA RT_WCNT+1", `CPA #$${width.toString(16).toUpperCase()}`,
                `BC ${tag}_zero`, "STA RT_WCNT+1",
                `${tag}_loop:`, "LDA RT_WCNT+1", `BZ ${tag}_done`,
                "LDX U");
            if (kind === "WSHL") {
                let at = 0;
                let first = true;
                for (const offset of lsbOffsets(n)) {
                    while (at < offset) { lines.push("INC X"); at++; }
                    while (at > offset) { lines.push("DEC X"); at--; }
                    lines.push("LDA (X)",
                        first ? "SHL" : "ROL", "STA (X)");
                    first = false;
                }
            } else {
                // Most significant byte at stack offset n-2.
                lines.push(
                    ...Array.from({ length: n - 2 }, () => "INC X"));
                let at = n - 2;
                const msb: number[] = [];
                for (let w = n / 2 - 1; w >= 0; w--) {
                    msb.push(w * 2, w * 2 + 1);
                }
                let first = true;
                for (const offset of msb) {
                    while (at < offset) { lines.push("INC X"); at++; }
                    while (at > offset) { lines.push("DEC X"); at--; }
                    if (first && kind === "WSAR") {
                        // A holds the top byte across the
                        // sign-carry preset.
                        lines.push("LDA (X)", "CPA #$80",
                            `BC ${tag}_neg`, "REC",
                            `BRA ${tag}_shift`,
                            `${tag}_neg:`, "SEC",
                            `${tag}_shift:`, "ROR", "STA (X)");
                    } else {
                        lines.push("LDA (X)",
                            first ? "SHR" : "ROR", "STA (X)");
                    }
                    first = false;
                }
            }
            lines.push("ADM RT_WCNT+1,#$FF", `BRA ${tag}_loop`,
                // Count at/past the width is 0, signed
                // shr included (the simulator rule).
                // Value bytes sit at U..U+n-1.
                `${tag}_zero:`, "LDX U");
            for (let i = 0; i < n; i++) {
                lines.push("LDA #$00", "STA (X)");
                if (i + 1 < n) lines.push("INC X");
            }
            lines.push(`${tag}_done:`);
            def(`${kind}${n}`, [], lines);
        }
    }

    // Constant multiply/divide shared routines
    // (compact mode): only the constants a program
    // actually writes are emitted.
    for (const name of usedConstOps) {
        def(name, [], constOpBody(name));
    }

    // Constant-count shifts, one small shared routine
    // per (kind, width, count) for compact mode; only
    // the counts a program actually writes are emitted.
    for (const n of [1, 2, 4, 8]) {
        for (let count = 1; count < n * 8; count++) {
            def(`CSHL${n}U_${count}`, [], shiftStackBody(
                "shl", n, count, false, `RT_CSHL${n}U_${count}`));
            for (const sign of ["U", "S"] as const) {
                def(`CSHR${n}${sign}_${count}`, [], shiftStackBody(
                    "shr", n, count, sign === "S",
                    `RT_CSHR${n}${sign}_${count}`));
            }
        }
    }

    // Wide load/store/at/change (8-byte elements/fields;
    // 4-byte values ride the pair routines).
    for (const n of [4, 8]) {
        // Wide array block: elements are word-reversed
        // on the stack, plain big-endian in the array.
        // Pop each element through scratch into its
        // slot from the end. Stack: elems..., count, size.
        def(`ARRAY_BLOCK_WIDE${n}`, ["ALLOC_BUMP"], [
            "INC U", "INC U",
            ...popToWide("RT_LEN"),
            // bytes = len * n (n is 4 or 8: shift left)
            "LDA RT_LEN", "STA RT_COUNT",
            "LDA RT_LEN+1", "STA RT_COUNT+1",
            ...Array.from({ length: n === 4 ? 2 : 3 }, () => [
                "REC", "LDA RT_COUNT+1", "ADC RT_COUNT+1",
                "STA RT_COUNT+1",
                "LDA RT_COUNT", "ADC RT_COUNT", "STA RT_COUNT",
            ]).flat(),
            ...pushFromWide("RT_COUNT"), "SJP RT_ALLOC_BUMP",
            ...popToWide("RT_PTR"),
            // dst end = ptr + bytes
            "REC", "LDA RT_PTR+1", "ADC RT_COUNT+1", "STA RT_RGT+1",
            "LDA RT_PTR", "ADC RT_COUNT", "STA RT_RGT",
            "LDA RT_LEN", "STA RT_TMP2", "LDA RT_LEN+1", "STA RT_TMP2+1",
            `RT_ABW${n}_loop:`,
            "LDA RT_TMP2", "ORA RT_TMP2+1", `BZ RT_ABW${n}_done`,
            ...popBytes("RT_WCAST", n),
            "SEC", "LDA RT_RGT+1", `SBC #$0${n}`, "STA RT_RGT+1",
            "LDA RT_RGT", "SBC #$00", "STA RT_RGT",
            "STA YH", "LDA RT_RGT+1", "STA YL",
            ...Array.from({ length: n }, (_, i) => [
                `LDA RT_WCAST+${8 - n + i}`, "STA (Y)+",
            ]).flat(),
            "SEC", "LDA RT_TMP2+1", "SBC #$01", "STA RT_TMP2+1",
            "LDA RT_TMP2", "SBC #$00", "STA RT_TMP2",
            `BRA RT_ABW${n}_loop`,
            `RT_ABW${n}_done:`,
            ...pushFromWide("RT_PTR"), ...pushFromWide("RT_LEN"),
        ]);
    }
    // Compact wide slot moves loop over the four
    // words instead of unrolling them: LOADSLOTWIDE8
    // 61 -> 42 bytes, POPTOWIDE8 91 -> 43 (it stores
    // each stack word pair straight into its slot
    // word, last word first, no scratch round-trip).
    // Speed keeps the unrolled bodies.
    def("LOADSLOTWIDE8", [], compact ? [
        "POP X", "LDA (X)+", "STA RT_PTR", "LDA (X)+", "STA RT_PTR+1",
        "PSH X",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA #$04", "STA RT_COUNT+1",
        "RT_LSW8_loop:",
        "LDA (Y)+", "STA RT_WTMP+1", "LDA (Y)+",
        "DEC U", "STA (U)",
        "DEC U", "LDA RT_WTMP+1", "STA (U)",
        "ADM RT_COUNT+1,#$FF", "BNZ RT_LSW8_loop",
    ] : [
        "POP X", "LDA (X)+", "STA RT_PTR", "LDA (X)+", "STA RT_PTR+1",
        "PSH X",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        ...Array.from({ length: 4 }, () => [
            "LDA (Y)+", "STA RT_WTMP+1", "LDA (Y)+",
            "DEC U", "STA (U)",
            "DEC U", "LDA RT_WTMP+1", "STA (U)",
        ]).flat(),
    ]);
    def("POPTOWIDE8", [], compact ? [
        "POP X", "LDA (X)+", "STA RT_PTR", "LDA (X)+", "STA RT_PTR+1",
        "PSH X",
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        "LDA #$06", "ADR Y",
        "LDA #$04", "STA RT_COUNT+1",
        "RT_PTW8_loop:",
        "LDA (U)", "STA (Y)+", "INC U",
        "LDA (U)", "STA (Y)", "INC U",
        "DEC Y", "DEC Y", "DEC Y",
        "ADM RT_COUNT+1,#$FF", "BNZ RT_PTW8_loop",
    ] : [
        "POP X", "LDA (X)+", "STA RT_PTR", "LDA (X)+", "STA RT_PTR+1",
        "PSH X",
        ...popBytes("RT_WCAST", 8),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        ...Array.from({ length: 8 }, (_, i) => [
            `LDA RT_WCAST+${i}`, "STA (Y)+",
        ]).flat(),
    ]);
    def("LOADWIDE8", [], [
        "LDA (U)", "STA RT_WTMP", "INC U",
        "LDA (U)", "STA RT_WTMP+1", "INC U",
        "LDA (U)", "STA RT_PTR", "INC U",
        "LDA (U)", "STA RT_PTR+1", "INC U",
        "REC", "LDA RT_PTR+1", "ADC RT_WTMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_WTMP", "STA YH",
        ...Array.from({ length: 4 }, () => [
            "LDA (Y)+", "STA RT_WTMP+1", "LDA (Y)+",
            "DEC U", "STA (U)",
            "DEC U", "LDA RT_WTMP+1", "STA (U)",
        ]).flat(),
    ]);
    def("STOREF_WIDE8", [], [
        "LDA (U)", "STA RT_WTMP", "INC U",
        "LDA (U)", "STA RT_WTMP+1", "INC U",
        ...popBytes("RT_WCAST", 8),
        "LDA (U)", "STA RT_PTR", "INC U",
        "LDA (U)", "STA RT_PTR+1", "INC U",
        "REC", "LDA RT_PTR+1", "ADC RT_WTMP+1", "STA YL",
        "LDA RT_PTR", "ADC RT_WTMP", "STA YH",
        ...Array.from({ length: 8 }, (_, i) => [
            `LDA RT_WCAST+${i}`, "STA (Y)+",
        ]).flat(),
        "DEC U", "LDA RT_PTR+1", "STA (U)",
        "DEC U", "LDA RT_PTR", "STA (U)",
    ]);
    def("AT_WIDE8", ["ADD16", "LOADWIDE8"], [
        "INC U", "INC U",
        ...popToWide("RT_WTMP"), "INC U", "INC U",
        ...shiftWord("RT_WTMP", 3),
        ...pushFromWide("RT_WTMP"),
        "SJP RT_ADD16",
        ...pushImmWide(0), "SJP RT_LOADWIDE8",
    ]);
    def("CHANGE_WIDE8", ["ADD16"], [
        "INC U", "INC U",
        ...popBytes("RT_WCAST", 8),
        ...popToWide("RT_WTMP"), ...popToWide("RT_LEN"),
        ...boundsTrap("RT_CHANGE_WIDE8", "RT_WTMP"),
        ...shiftWord("RT_WTMP", 3),
        ...pushFromWide("RT_WTMP"),
        "SJP RT_ADD16",
        ...popToWide("RT_PTR"),
        "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
        ...Array.from({ length: 8 }, (_, i) => [
            `LDA RT_WCAST+${i}`, "STA (Y)+",
        ]).flat(),
    ]);

    // Print / !str for wide and signed values: repeated
    // division by 10 on the byte array, digits reversed
    // in RT_WDIGITS. Signed prints '-' first; the ROM
    // signed formats truncate and are never used.
    for (const n of [2, 4, 8]) {
        for (const sign of ["S", "U"]) {
            const convert = (tag: string): Assembly => {
                const lines: Assembly = [
                    ...popBytes("RT_WL", n),
                    "LDA #$00", "STA RT_WSIGN", "STA RT_WCNT+1",
                ];
                if (sign === "S") {
                    lines.push(`LDA RT_WL+${8 - n}`, "CPA #$80", `BNC ${tag}_pos`,
                        "LDA #$01", "STA RT_WSIGN",
                        ...negate("RT_WL", n, `${tag}_neg`),
                        `${tag}_pos:`);
                }
                lines.push(
                    `${tag}_digit:`,
                    // Divide RT_WL by 10, remainder digit.
                    "LDA #$00", "STA RT_WREM+7",
                    ...Array.from({ length: n }, (_, i) => {
                        const idx = 8 - n + i;
                        return [
                            "LDA RT_WREM+7", "STA RT_WTMP",
                            `LDA RT_WL+${idx}`, "STA RT_WTMP+1",
                            "LDA #$00", "STA RT_WCNT",
                            `${tag}_sub${i}:`,
                            "LDA RT_WTMP", `BNZ ${tag}_subgo${i}`,
                            "LDA RT_WTMP+1", "CPA #$0A",
                            `BNC ${tag}_subdone${i}`,
                            `${tag}_subgo${i}:`,
                            "SEC", "LDA RT_WTMP+1", "SBC #$0A",
                            "STA RT_WTMP+1",
                            "LDA RT_WTMP", "SBC #$00", "STA RT_WTMP",
                            "ADM RT_WCNT,#$01",
                            `BRA ${tag}_sub${i}`,
                            `${tag}_subdone${i}:`,
                            "LDA RT_WCNT", `STA RT_WL+${idx}`,
                            "LDA RT_WTMP+1", "STA RT_WREM+7",
                        ];
                    }).flat(),
                    "LDA RT_WREM+7", "REC", "ADC #$30",
                    "STA RT_WTMP+1",
                    `LD XH,#RT_WDIGITS>>8`, "LD XL,#RT_WDIGITS&255",
                    "LDA RT_WCNT+1", "ADR X",
                    "LDA RT_WTMP+1", "STA (X)",
                    "ADM RT_WCNT+1,#$01",
                    // Any value left?
                    "LDA #$00",
                    ...Array.from({ length: n },
                        (_, i) => `ORA RT_WL+${8 - n + i}`),
                    `BNZ ${tag}_digit`);
                return lines;
            };
            def(`WCONVERT${n}${sign}`, [],
                convert(`RT_WCONVERT${n}${sign}`));
            if (n === 2 && sign === "S") {
                // Signed 16-bit print/!str through the ROM
                // in both modes (base print is ROM):
                // our sign, TWOSCOMP ($DAA8) magnitude,
                // CONV_UREG $40 unsigned ASCII into the
                // $7B60 buffer. Exact for -32768 (magnitude
                // $8000 converts unsigned to 32768). The
                // ROM signed formats truncate, never used.
                const convS = (tag: string): Assembly => [
                    "LDA (U)", "STA YH", "INC U",
                    "LDA (U)", "STA YL", "INC U",
                    "PSH U",
                    "LDA YH", "CPA #$80", `BNC ${tag}_pos`,
                    "LDA #$2D", "STA $7B60",
                    "LDA YH", "STA UH", "LDA YL", "STA UL",
                    "SJP $DAA8",
                    "LD YH,#$7B", "LD YL,#$61",
                    "VEJ $FF10", "DB $40",
                    `BRA ${tag}_len`,
                    `${tag}_pos:`,
                    "LDA YH", "STA UH", "LDA YL", "STA UL",
                    "LD YH,#$7B", "LD YL,#$60",
                    "VEJ $FF10", "DB $40",
                    `${tag}_len:`,
                    "LDA YL", "SEC", "SBC #$60", "STA RT_LEN+1",
                    "LDA #$00", "STA RT_LEN",
                    "POP U",
                ];
                def("PRINT_W2S", ["PRINT_CORE"], [
                    ...convS("RT_PW2S"),
                    // Y ends past the text in the $7B
                    // page: YH is already $7B, rewind YL.
                    "LD YL,#$60",
                    "JMP RT_PRINT_CORE",
                ]);
                def("NUM2STR_W2S", ["ALLOC_BUMP"], [
                    ...convS("RT_NW2S"),
                    "LDA RT_LEN", "STA RT_TMP2",
                    "LDA RT_LEN+1", "STA RT_TMP2+1",
                    ...pushFromWide("RT_TMP2"), "SJP RT_ALLOC_BUMP",
                    ...popToWide("RT_RES"),
                    `LD XH,#$7B`, "LD XL,#$60",
                    "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
                    "LDA RT_TMP2+1", "STA RT_COUNT+1",
                    "RT_NW2S_copy:", "LDA (X)+", "STA (Y)+",
                    "ADM RT_COUNT+1,#$FF", "BNZ RT_NW2S_copy",
                    ...pushFromWide("RT_RES"),
                    ...pushFromWide("RT_TMP2"),
                ]);
                continue;
            }
            const printTag = `RT_PRINT_W${n}${sign}`;
            def(`PRINT_W${n}${sign}`, ["EMIT", `WCONVERT${n}${sign}`], [
                `SJP RT_WCONVERT${n}${sign}`,
                "LDA RT_WSIGN", `BZ ${printTag}_digits`,
                ...pushImmWide(45), "SJP RT_EMIT",
                `${printTag}_digits:`,
                "LDA RT_WCNT+1", "DEA", "STA RT_WCNT+1",
                `${printTag}_emit:`,
                `LD XH,#RT_WDIGITS>>8`, "LD XL,#RT_WDIGITS&255",
                "LDA RT_WCNT+1", "ADR X", "LDA (X)", "STA YL",
                "LDA #$00", "STA YH",
                "DEC U", "LDA YL", "STA (U)",
                "DEC U", "LDA YH", "STA (U)",
                "SJP RT_EMIT",
                "LDA RT_WCNT+1", `BZ ${printTag}_done`,
                "ADM RT_WCNT+1,#$FF", `BRA ${printTag}_emit`,
                `${printTag}_done:`,
            ]);
            const strTag = `RT_NUM2STR_W${n}${sign}`;
            def(`NUM2STR_W${n}${sign}`, ["ALLOC_BUMP", `WCONVERT${n}${sign}`], [
                `SJP RT_WCONVERT${n}${sign}`,
                // length = digits + sign
                "REC", "LDA RT_WCNT+1", "ADC RT_WSIGN", "STA YL",
                "STA RT_WSIGN+1",
                "LDA #$00", "STA YH",
                "DEC U", "LDA YL", "STA (U)",
                "DEC U", "LDA YH", "STA (U)",
                "SJP RT_ALLOC_BUMP",
                "LDA (U)", "STA RT_PTR", "INC U",
                "LDA (U)", "STA RT_PTR+1", "INC U",
                "LDA RT_PTR", "STA YH", "LDA RT_PTR+1", "STA YL",
                "LDA RT_WSIGN", `BZ ${strTag}_digits`,
                "LDA #$2D", "STA (Y)+",
                `${strTag}_digits:`,
                "LDA RT_WCNT+1", "DEA", "STA RT_WCNT+1",
                `${strTag}_copy:`,
                `LD XH,#RT_WDIGITS>>8`, "LD XL,#RT_WDIGITS&255",
                "LDA RT_WCNT+1", "ADR X", "LDA (X)", "STA (Y)+",
                "LDA RT_WCNT+1", `BZ ${strTag}_done`,
                "ADM RT_WCNT+1,#$FF", `BRA ${strTag}_copy`,
                `${strTag}_done:`,
                "DEC U", "LDA RT_PTR+1", "STA (U)",
                "DEC U", "LDA RT_PTR", "STA (U)",
                "LDA RT_WSIGN+1", "STA YL", "LDA #$00", "STA YH",
                "DEC U", "LDA YL", "STA (U)",
                "DEC U", "LDA YH", "STA (U)",
            ]);
        }
    }
}

// popTo/pushFrom/pushImm are runtimeAsm-local helpers;
// wideRuntime needs its own word movers.
function popToWide(label: string): Assembly {
    return ["LDA (U)", `STA ${label}`, "INC U",
        "LDA (U)", `STA ${label}+1`, "INC U"];
}
function pushFromWide(label: string): Assembly {
    return ["DEC U", `LDA ${label}+1`, "STA (U)",
        "DEC U", `LDA ${label}`, "STA (U)"];
}
function pushImmWide(value: number): Assembly {
    return ["DEC U", `LDA #$${value.toString(16).toUpperCase().padStart(2, "0")}`,
        "STA (U)", "DEC U", "LDA #$00", "STA (U)"];
}

// LCD/print runtime. Scratch: RT_COL glyph column,
// RT_ROW glyph row, RT_GLYPH 3 glyph bytes, RT_XPIX
// pixel column, RT_CURSOR the one-byte character
// count. PRINT_STR keeps ptr/len in RT_PTR/RT_LEN,
// which EMIT does not touch.
function lcdRuntime(
    R: Record<string, { deps: string[], lines: Assembly }>,
    def: (name: string, deps: string[], lines: Assembly) => void,
    seeds: Set<string>,
): void {
    def("LCD_CLEAR", [], [
        // ROM LCD_CLR (VEJ $FFF2, one byte): clears both
        // pages, annunciators preserved, X/Y preserved,
        // U destroyed so preserve the data stack.
        "PSH U", "VEJ $FFF2", "POP U",
        // Home both cursors: the ROM pixel column and
        // our character count, so printing after a
        // wrap/newline clear starts at cell zero.
        // Cursor blink off too ($787C): the entry
        // clear runs before any printing, and a wrap
        // clear re-asserts it, so BASIC's blinking
        // cursor cannot redraw over our text after
        // return. Folding it here (the zero load is
        // already paid) drops the entry's own
        // LDA/STA pair: 3 bytes here against 5 there.
        "LDA #$00", "STA RT_CURSOR", "STA $7875",
        "STA $787C",
    ]);
    {
        // ROM CHAR_OUT ($ED4D) with the ROM 5x7 font,
        // both modes: base print. Measured against the
        // old own-3x5 speed print it is smaller and
        // 3-7x faster (hello prin 1: 177 B / 7.5k cycles
        // against 1289 B / 28.3k; string x100: 4.72M
        // against 20.59M), and lowercase is true, as
        // the simulator prints, instead of folded.
        // true lowercase, full 26 cells. Our cursor
        // count keeps the language semantics (newline
        // clears, wrap clears); CURSOR_PTR ($7875) is
        // the ROM's pixel column, kept in step. Codes
        // >= $80 become space (katakana font depends
        // on BASIC state). CHAR_OUT destroys U and
        // returns with interrupts on: preserve U, RIE
        // immediately after.
        // Wrap test before the character load: the
        // clear preserves Y, so the character rides
        // in YL across it and no RT_CH staging cell
        // is paid. A newline at a full line clears
        // twice, invisibly, same end state.
        def("EMIT", ["LCD_CLEAR"], [
            ...POP_Y,
            "LDA RT_CURSOR", "CPA #$1A", "BNC RT_EMIT_go",
            "SJP RT_LCD_CLEAR",
            "RT_EMIT_go:", "LDA YL",
            "CPA #$0A", "BZ RT_EMIT_newline",
            "CPA #$80", "BNC RT_EMIT_out",
            "LDA #$20",
            "RT_EMIT_out:",
            "PSH U", "SJP $ED4D", "RIE", "POP U",
            "ADM RT_CURSOR,#$01",
            "BRA RT_EMIT_done",
            "RT_EMIT_newline:", "SJP RT_LCD_CLEAR",
            "RT_EMIT_done:",
        ]);
    }
    // Opt-in 3x5 accessory (lib/sharp-font3x5.cazz):
    // seeded only by that library word, DCE'd unused.
    // Lowercase folds, codes outside 32..95 are space.
    def("EMIT_OWN", ["LCD_CLEAR"], [
        // As EMIT: wrap test first, character in YL,
        // fold in A, no staging cell.
        ...POP_Y,
        "LDA RT_CURSOR", "CPA #$1A", "BNC RT_EMIT_go",
        "SJP RT_LCD_CLEAR",
        "RT_EMIT_go:", "LDA YL",
        "CPA #$0A", "BZ RT_EMIT_OWN_newline",
        // fold lowercase to uppercase
        "CPA #$61", "BNC RT_EMIT_find",
        "CPA #$7B", "BC RT_EMIT_find",
        "SEC", "SBC #$20",
        "RT_EMIT_find:",
        "CPA #$20", "BNC RT_EMIT_space",
        "CPA #$60", "BC RT_EMIT_space",
        "SEC", "SBC #$20", "STA RT_COUNT+1", "BRA RT_EMIT_found",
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
        "LDA #$00", "STA RT_COL",
        "RT_EMIT_col:",
        "REC", "LDA RT_CURSOR", "ADC RT_CURSOR", "ADC RT_CURSOR",
        "ADC RT_CURSOR", "ADC RT_CURSOR", "ADC RT_CURSOR",
        "ADC #$01", "ADC RT_COL", "STA RT_XPIX",
        "LDA #$00", "STA RT_ROW",
        "RT_EMIT_row:",
        // Glyph byte for this column (compact: the low
        // 5 bits of the packed word), bit for this row.
        ...(compact ? [
            "LDA RT_GLYPH", "STA RT_TMP2+1",
        ] : [
            `LD XH,#RT_GLYPH>>8`, `LD XL,#RT_GLYPH&255`,
            "LDA RT_COL", "ADR X", "LDA (X)", "STA RT_TMP2+1",
        ]),
        `LD XH,#RT_ROWMASK>>8`, `LD XL,#RT_ROWMASK&255`,
        "LDA RT_ROW", "ADR X", "LDA (X)",
        "AND RT_TMP2+1", "BZ RT_EMIT_next",
        // LCD address: local = xpix mod 39, page toggles
        "LDA #$00", "STA RT_TMP",
        "LDA RT_XPIX", "STA RT_TMP+1",
        "RT_EMIT_seg:", "LDA RT_TMP+1", "CPA #$27", "BNC RT_EMIT_addr",
        "SEC", "SBC #$27", "STA RT_TMP+1",
        "LDA RT_TMP", "EOR #$01", "STA RT_TMP",
        "JMP RT_EMIT_seg",
        "RT_EMIT_addr:",
        "REC", "LDA RT_TMP+1", "ADC RT_TMP+1", "STA YL",
        "LDA RT_ROW", "CPA #$03", "BNC RT_EMIT_even",
        "INC YL",
        "RT_EMIT_even:",
        "LD YH,#$70",
        "LDA RT_TMP", "BZ RT_EMIT_page0",
        "INC YH",
        "RT_EMIT_page0:",
        `LD XH,#RT_BITMASK>>8`, `LD XL,#RT_BITMASK&255`,
        "LDA RT_ROW", "STA RT_TMP+1",
        "LDA RT_XPIX", "CPA #$4E", "BNC RT_EMIT_bit",
        "REC", "LDA RT_TMP+1", "ADC #$05", "STA RT_TMP+1",
        "RT_EMIT_bit:", "LDA RT_TMP+1", "ADR X",
        "LDA (X)", "ORA (Y)", "STA (Y)",
        "RT_EMIT_next:",
        "LDA RT_ROW", "INA", "STA RT_ROW",
        "CPA #$05", "BNC RT_EMIT_row",
        ...(compact ? [
            // packed glyph >>= 5 for the next column
            "LDA #$05", "STA RT_ROW",
            "RT_EMIT_shift:", "REC",
            "LDA RT_GLYPH+1", "ROR", "STA RT_GLYPH+1",
            "LDA RT_GLYPH", "ROR", "STA RT_GLYPH",
            "LDA RT_ROW", "DEA", "STA RT_ROW",
            "BNZ RT_EMIT_shift",
        ] : []),
        "LDA RT_COL", "INA", "STA RT_COL",
        "CPA #$03", "BNC RT_EMIT_col",
        "LDA RT_CURSOR", "INA", "STA RT_CURSOR",
        // Keep the ROM pixel cursor in step so base
        // ROM print can follow 3x5 print on one line.
        "REC", "ADC RT_CURSOR", "ADC RT_CURSOR",
        "ADC RT_CURSOR", "ADC RT_CURSOR",
        "ADC RT_CURSOR", "STA $7875",
        "BRA RT_EMIT_OWN_done",
        "RT_EMIT_OWN_newline:", "SJP RT_LCD_CLEAR",
        "RT_EMIT_OWN_done:",
    ]);
    {
        // Self-contained string print through the ROM
        // CHAR_OUT: no EMIT call per character, so a
        // program that only prints strings/numbers pays
        // no EMIT routine at all. The text pointer lives
        // in Y (CHAR_OUT and LCD_CLR preserve Y), length
        // in RT_LEN. Newline clears, wrap clears, codes
        // >= $80 become space, exactly as EMIT.
        //
        // PRINT_STR is only the pair-popping prologue and
        // falls through into PRINT_CORE, defined next so
        // the two stay adjacent in the emitted runtime.
        // PRINT_NUM enters the core directly with the
        // ROM conversion buffer in Y, so a program that
        // prints only numbers pays no string prologue
        // and builds no string pair.
        R["PRINT_STR"] = { deps: ["PRINT_CORE"], lines: [
            "RT_PRINT_STR:", ...popTo("RT_LEN"), ...POP_Y,
        ] };
        def("PRINT_CORE", ["LCD_CLEAR"], [
            "RT_PS_loop:",
            "LDA RT_LEN", "ORA RT_LEN+1", "BZ RT_PS_done",
            // Wrap test before the character load, as
            // EMIT: LCD_CLR preserves Y, so no RT_CH
            // staging; a newline at a full line clears
            // twice, invisibly.
            "LDA RT_CURSOR", "CPA #$1A", "BNC RT_PS_load",
            "SJP RT_LCD_CLEAR",
            "RT_PS_load:", "LDA (Y)+",
            // Length -= 1 in memory: ADM leaves A (the
            // character) alone and sets carry exactly
            // when the low byte did not borrow.
            "ADM RT_LEN+1,#$FF", "BC RT_PS_counted",
            "ADM RT_LEN,#$FF",
            "RT_PS_counted:",
            "CPA #$0A", "BZ RT_PS_newline",
            "CPA #$80", "BNC RT_PS_out",
            "LDA #$20",
            "RT_PS_out:",
            "PSH U", "SJP $ED4D", "RIE", "POP U",
            "ADM RT_CURSOR,#$01",
            "JMP RT_PS_loop",
            "RT_PS_newline:", "SJP RT_LCD_CLEAR",
            "BRA RT_PS_loop",
            "RT_PS_done:",
        ]);
    }
    {
        // ROM CONV_UREG (VEJ $FF10, format byte $40
        // inline: unsigned ASCII) into the BASIC out
        // buffer at $7B60, then straight into the print
        // core with Y at the digits: no string pair is
        // built and no PRINT_STR prologue is paid. No
        // allocation, no division code of ours. CONV
        // destroys U/X/A and AR-X scratch; Y ends past
        // the text, so length is YL-$60.
        // When no string/bool/error/signed print seeds
        // the shared core, a number-only program gets a
        // digit loop instead of the generic string core:
        // digits need no newline/high-code clamp and the
        // length is one byte (<= 5). Wrap semantics are
        // identical: clear when the cursor reaches 26
        // before the next digit. Measured hello prin 1
        // composition before: PRINT_CORE 66 B +
        // PRINT_NUM 37 B of the 177 B compact image.
        const coreShared = ["PRINT_STR", "PRINT_BOOL",
            "ERROR", "PRINT_W2S"].some(n => seeds.has(n));
        if (coreShared) {
            R["PRINT_NUM"] = { deps: ["PRINT_CORE"], lines: [
                "RT_PRINT_NUM:",
                ...POP_Y,
                "PSH U",
                "LDA YH", "STA UH", "LDA YL", "STA UL",
                "LD YH,#$7B", "LD YL,#$60",
                "VEJ $FF10", "DB $40",
                "LDA YL", "SEC", "SBC #$60", "STA RT_LEN+1",
                "LDA #$00", "STA RT_LEN",
                "POP U",
                "LD YL,#$60", // YH still $7B, see above
                "JMP RT_PRINT_CORE",
            ] };
        } else {
            def("PRINT_NUM", ["LCD_CLEAR"], [
                ...POP_Y,
                "PSH U",
                "LDA YH", "STA UH", "LDA YL", "STA UL",
                "LD YH,#$7B", "LD YL,#$60",
                "VEJ $FF10", "DB $40",
                "LDA YL", "SEC", "SBC #$60", "STA RT_PNCNT",
                "POP U",
                "LD YL,#$60", // YH still $7B, see above
                "RT_PN_loop:",
                "LDA RT_PNCNT", "BZ RT_PN_done",
                "LDA RT_CURSOR", "CPA #$1A", "BNC RT_PN_out",
                "SJP RT_LCD_CLEAR",
                "RT_PN_out:", "LDA (Y)+",
                "ADM RT_PNCNT,#$FF",
                "PSH U", "SJP $ED4D", "RIE", "POP U",
                "ADM RT_CURSOR,#$01",
                "BRA RT_PN_loop",
                "RT_PN_done:",
            ]);
        }
    }
    def("PRINT_BOOL", ["PRINT_STR"], [
        ...popTo("RT_TMP"),
        "LDA RT_TMP", "ORA RT_TMP+1", "BZ RT_PB_false",
        ...pushLabel("RT_TRUE"), ...pushImm(4),
        "SJP RT_PRINT_STR", "RTN",
        "RT_PB_false:",
        ...pushLabel("RT_FALSE"), ...pushImm(5),
        "SJP RT_PRINT_STR",
    ]);
    {
        // Number !str through ROM CONV_UREG $40 into
        // the $7B60 buffer, then an exact-size heap
        // string copied from it: no DIVMOD, no digit
        // reversal of ours.
        def("NUM2STR", ["ALLOC_BUMP"], [
            ...POP_Y, "PSH U",
            "LDA YH", "STA UH", "LDA YL", "STA UL",
            "LD YH,#$7B", "LD YL,#$60",
            "VEJ $FF10", "DB $40",
            "LDA YL", "SEC", "SBC #$60", "STA RT_TMP2+1",
            "LDA #$00", "STA RT_TMP2", "POP U",
            ...pushFrom("RT_TMP2"), "SJP RT_ALLOC_BUMP",
            ...popTo("RT_RES"),
            "LD XH,#$7B", "LD XL,#$60",
            "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
            "LDA RT_TMP2+1", "STA RT_COUNT+1",
            "RT_NS_copy:", "LDA (X)+", "STA (Y)+",
            "ADM RT_COUNT+1,#$FF", "BNZ RT_NS_copy",
            ...pushFrom("RT_RES"), ...pushFrom("RT_TMP2"),
        ]);
    }
    def("BOOL2STR", ["ALLOC_BUMP"], [
        ...popTo("RT_TMP"),
        "LDA RT_TMP", "ORA RT_TMP+1", "BZ RT_BS_false",
        ...pushImm(4), "SJP RT_ALLOC_BUMP", ...popTo("RT_RES"),
        "LDA RT_RES", "STA YH", "LDA RT_RES+1", "STA YL",
        "LDA #$74", "STA (Y)+", "LDA #$72", "STA (Y)+",
        "LDA #$75", "STA (Y)+", "LDA #$65", "STA (Y)",
        ...pushFrom("RT_RES"), ...pushImm(4), "RTN",
        "RT_BS_false:",
        ...pushImm(5), "SJP RT_ALLOC_BUMP", ...popTo("RT_RES"),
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

// Compact outlining: a straight-line sequence the
// program repeats verbatim (slot syncs around nested
// counted loops are the measured case) is emitted
// once as a shared routine, each site a 3-byte SJP.
// Size first, as compact declares: the SJP/RTN pair
// costs cycles at every site, so a sequence is
// outlined only when the byte saving is at least 4
// after paying every call site and the RTN --
// (count-1)*seqBytes - count*3 - 1 >= 4, measured
// on the bench corpus (sieve slot syncs save 6+6,
// crc push-imm 4, scroll/calls nothing qualifies).
// Eligible lines are fallthrough only: no labels,
// branches, data, hardware-stack pushes/pops (the
// outline's own return address would sit under
// them), and no threaded helper call, whose inline
// operand after the SJP would be read from inside
// the outline instead of the call site. SJP/RTN
// preserve A/X/Y/U and flags, so an eligible
// sequence behaves identically outlined.
function outlineSize(line: string): number {
    const m = line.match(/^([A-Z]+)\s*(.*)$/);
    if (m === null) return 3;
    const [, op, operand] = m;
    if (operand === "") return 1;
    if (op === "SJP" || op === "JMP") return 3;
    if (op === "POP" || op === "PSH") return 2;
    if (op === "DW") return 2;
    if (op === "DB") {
        return operand.startsWith("\"")
            ? operand.length - 2
            : operand.split(",").length;
    }
    if (/^(ADM|ANM|ORM|EORM)$/.test(op)) return 4;
    if (/^[XYU][HL],#/.test(operand)) return 2; // LD/CPA rH/rL,#imm
    if (/^(LDX|LDY|LDU)$/.test(op)) return 2;
    if (operand.startsWith("#")) return 2;
    if (/^[A-Z][HL]?$/.test(operand)) return op.length > 3 ? 2 : 1;
    if (operand.startsWith("(")) return 1;
    return 3; // absolute label/address operand
}

function outlineEligible(line: string): boolean {
    if (!/^(LDA|STA|LD|LDX|LDY|INC|DEC|REC|SEC|ADC|SBC|CPA|ORA|AND|EOR|ADM|ANM|ORM|EORM|SJP) /.test(line)
        && !/^(REC|SEC)$/.test(line)) return false;
    // Threaded helpers read their inline operand
    // through the return address: never outline one.
    if (/^SJP RT_(PUSHIMM8I|POPTOI|LOADSLOTI|PUSHADDRI|LOADSLOTWIDE|POPTOWIDE|PRINT_STRI|OUTLINE)/.test(line)) {
        return false;
    }
    return true;
}

function outlineCompact(parts: Assembly[],
    labelStart = 0, minSaving = 4): {
    parts: Assembly[], routines: Assembly, count: number,
} {
    const routines: Assembly = [];
    let current = parts.map(p => [...p]);
    for (let round = 0; round < 16; round++) {
        let best: {
            seq: string[], bytes: number, saving: number,
            sites: { part: number, at: number }[],
        } | null = null;
        for (let n = 3; n <= 8; n++) {
            const seen = new Map<string,
                { part: number, at: number }[]>();
            current.forEach((part, pi) => {
                for (let i = 0; i + n <= part.length; i++) {
                    const seq = part.slice(i, i + n);
                    if (!seq.every(outlineEligible)) continue;
                    const key = seq.join("\n");
                    if (!seen.has(key)) seen.set(key, []);
                    seen.get(key)!.push({ part: pi, at: i });
                }
            });
            for (const [key, positions] of seen) {
                const sites: { part: number, at: number }[] = [];
                const lastAt = new Map<number, number>();
                for (const pos of positions) {
                    if (pos.at >= (lastAt.get(pos.part) ?? -n) + n) {
                        sites.push(pos);
                        lastAt.set(pos.part, pos.at);
                    }
                }
                if (sites.length < 2) continue;
                const seq = key.split("\n");
                const bytes = seq.reduce(
                    (sum, line) => sum + outlineSize(line), 0);
                const saving = (sites.length - 1) * bytes
                    - sites.length * 3 - 1;
                if (saving >= minSaving
                    && (best === null || saving > best.saving)) {
                    best = { seq, bytes, saving, sites };
                }
            }
        }
        if (best === null) break;
        const label = `RT_OUTLINE_${labelStart + round}`;
        routines.push(`${label}:`, ...best.seq, "RTN");
        const byPart = new Map<number, Set<number>>();
        for (const site of best.sites) {
            if (!byPart.has(site.part)) byPart.set(site.part, new Set());
            byPart.get(site.part)!.add(site.at);
        }
        current = current.map((part, pi) => {
            const starts = byPart.get(pi);
            if (starts === undefined) return part;
            const out: Assembly = [];
            for (let i = 0; i < part.length; i++) {
                if (starts.has(i)) {
                    out.push(`SJP ${label}`);
                    i += best!.seq.length - 1;
                } else out.push(part[i]);
            }
            return out;
        });
    }
    return { parts: current, routines,
        count: routines.filter(
            (line) => /^RT_OUTLINE_\d+:$/.test(line)).length };
}

// Peephole over the emitted lines, semantics exact:
// a call immediately followed by RTN is a tail jump
// (threaded helpers excluded -- their inline operand
// follows the SJP, so they never match RTN anyway,
// and the guard keeps that true by construction); a
// jump or branch to the very next label falls
// through instead; a register-half load overwritten
// by the next instruction, a repeated identical
// load, and an adjacent push/pop pair are dead. A
// literal byte stored to a word slot writes the slot
// direct instead of round-tripping the data stack.
// Adjacency is exact: a label or comment between
// lines breaks every pattern, so nothing crosses a
// control-flow join.
const THREADED = /^SJP RT_(PUSHIMM8I|POPTOI|LOADSLOTI|PUSHADDRI|LOADSLOTWIDE|POPTOWIDE)/;
function peepholeAsm(input: Assembly): Assembly {
    let lines = [...input];
    for (let round = 0; round < 8; round++) {
        const out: Assembly = [];
        let changed = false;
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const next = lines[i + 1] ?? "";
            const next2 = lines[i + 2] ?? "";
            const next3 = lines[i + 3] ?? "";
            const next4 = lines[i + 4] ?? "";
            // Consecutive literal-peek slot inits
            // (the scroll edge bytes): each zeroes its
            // slot's high byte with its own LDA #$00.
            // Coalesce to one zero load after the low
            // stores. Sound only when no peek can read
            // a high byte an earlier block zeroed: the
            // peek address must sit outside the program
            // area where slots live (display/ROM/stack
            // addresses qualify), and slots are
            // distinct. A and flags end as before.
            {
                const blocks: { at: string, slot: string }[] = [];
                let j = i;
                while (j + 3 < lines.length) {
                    const load = lines[j].match(
                        /^LDA \$([0-9A-F]{4})$/);
                    const store = lines[j + 1].match(
                        /^STA (slot_\d+)\+1$/);
                    if (load === null || store === null
                        || lines[j + 2] !== "LDA #$00"
                        || lines[j + 3] !== `STA ${store[1]}`) break;
                    const addr = parseInt(load[1], 16);
                    if (addr >= origin && addr < heapLimit) break;
                    if (blocks.some((b) => b.slot === store[1])) break;
                    blocks.push({ at: lines[j], slot: store[1] });
                    j += 4;
                }
                if (blocks.length >= 2) {
                    for (const b of blocks) {
                        out.push(b.at, `STA ${b.slot}+1`);
                    }
                    out.push("LDA #$00");
                    for (const b of blocks) out.push(`STA ${b.slot}`);
                    i = j - 1;
                    changed = true;
                    continue;
                }
            }
            // Call result parked in an xslot while a
            // slot is restored from the data stack,
            // then pushed again: park it on the
            // hardware stack instead (PSH/POP Y),
            // the xslot traffic vanishes.
            {
                const park = line === "SJP RT_POPY"
                    && next === "LDA YH"
                    ? (next2.match(/^STA (xslot_\d+)(\+0)?$/)?.[1])
                    : undefined;
                if (park !== undefined
                    && next3 === "LDA YL"
                    && next4 === `STA ${park}+1`
                    && lines[i + 5] === "SJP RT_POPTOI"
                    && /^DW slot_\d+$/.test(lines[i + 6] ?? "")
                    && (lines[i + 7] === `LDA ${park}`
                        || lines[i + 7] === `LDA ${park}+0`)
                    && lines[i + 8] === "STA YH"
                    && lines[i + 9] === `LDA ${park}+1`
                    && lines[i + 10] === "STA YL"
                    && lines[i + 11] === "SJP RT_PUSHY") {
                    out.push("SJP RT_POPY", "PSH Y",
                        "SJP RT_POPTOI", lines[i + 6],
                        "POP Y", "SJP RT_PUSHY");
                    i += 11;
                    changed = true;
                    continue;
                }
            }
            // A already holds the literal a compact
            // threaded slot store is about to push
            // (only stores since the load, STA leaves A
            // and flags alone): store direct instead,
            // 6 bytes against the threaded 9, and the
            // threaded helpers may DCE away entirely.
            {
                const loadImm = line.match(/^LDA #\$([0-9A-F]{2})$/);
                let j = i + 1;
                while (loadImm !== null && j < lines.length
                    && /^STA \S+$/.test(lines[j])) j++;
                if (loadImm !== null && j > i + 1
                    && lines[j] === "SJP RT_PUSHIMM8I"
                    && lines[j + 1] === `DB $${loadImm[1]}`
                    && lines[j + 2] === "SJP RT_POPTOI") {
                    const dw = (lines[j + 3] ?? "").match(
                        /^DW (slot_\d+)$/);
                    if (dw !== null) {
                        out.push(...lines.slice(i, j),
                            `STA ${dw[1]}+1`,
                            ...(loadImm[1] === "00"
                                ? [`STA ${dw[1]}`]
                                : ["LDA #$00", `STA ${dw[1]}`]));
                        i = j + 3;
                        changed = true;
                        continue;
                    }
                }
            }
            // Literal byte -> word slot, speed form.
            const imm = line.match(/^LDA #\$([0-9A-F]{2})$/);
            const slot = next2.match(/^LD YH,#(slot_\d+)>>8$/);
            if (imm && next === "SJP RT_PUSHIMM8" && slot
                && next3 === `LD YL,#${slot[1]}&255`
                && next4 === "SJP RT_STORESLOT") {
                out.push(line, `STA ${slot[1]}+1`,
                    "LDA #$00", `STA ${slot[1]}`);
                i += 4;
                changed = true;
                continue;
            }
            // The compact threaded form of the same
            // store is 9 bytes against the direct
            // form's 10, so a nonzero literal stays
            // threaded -- but zero is 8 direct (one
            // LDA #$00 writes both bytes, and the
            // repeated-immediate rule below coalesces
            // a run of zero inits), and the mixed
            // forms de-threading can leave behind are
            // 10-11 against the direct 8-10. Those
            // go direct; helpers may then DCE away.
            {
                const direct = (value: string, at: string) => [
                    `LDA #$${value}`, `STA ${at}+1`,
                    ...(value === "00"
                        ? [`STA ${at}`]
                        : ["LDA #$00", `STA ${at}`]),
                ];
                const dw = (text: string) =>
                    text.match(/^DW (slot_\d+|xslot_\d+)$/);
                const threaded = line === "SJP RT_PUSHIMM8I"
                    ? next.match(/^DB \$([0-9A-F]{2})$/)
                    : null;
                if (threaded && next2 === "SJP RT_POPTOI"
                    && threaded[1] === "00" && dw(next3)) {
                    out.push(...direct("00", dw(next3)![1]));
                    i += 3;
                    changed = true;
                    continue;
                }
                if (imm && next === "SJP RT_PUSHIMM8"
                    && next2 === "SJP RT_POPTOI" && dw(next3)) {
                    out.push(...direct(imm[1], dw(next3)![1]));
                    i += 3;
                    changed = true;
                    continue;
                }
                const slotY = next2.match(
                    /^LD YH,#(slot_\d+|xslot_\d+)>>8$/);
                if (threaded && slotY
                    && next3 === `LD YL,#${slotY[1]}&255`
                    && next4 === "SJP RT_STORESLOT") {
                    out.push(...direct(threaded[1], slotY[1]));
                    i += 4;
                    changed = true;
                    continue;
                }
            }
            const call = line.match(/^SJP (\S+)$/);
            if (call && next === "RTN" && !THREADED.test(line)) {
                out.push(`JMP ${call[1]}`);
                i += 1;
                changed = true;
                continue;
            }
            const jump = line.match(/^(?:JMP|B[A-Z]+) (\S+)$/);
            if (jump) {
                // Fall through over a run of labels to
                // the target label: labels emit nothing,
                // so the jump lands where control already
                // is (the down-count completion JMP over
                // its own end label to done).
                let j = i + 1;
                while (j < lines.length
                    && /^[A-Za-z_][A-Za-z0-9_]*:$/
                        .test(lines[j])) {
                    if (lines[j] === `${jump[1]}:`) break;
                    j++;
                }
                if (lines[j] === `${jump[1]}:`) {
                    changed = true;
                    continue;
                }
            }
            const half = line.match(/^LD ([XYU][HL]),/);
            if (half && next.startsWith(`LD ${half[1]},`)) {
                changed = true;
                continue;
            }
            if ((line.startsWith("LDA ") || half !== null)
                && line === next) {
                changed = true;
                continue;
            }
            // Same immediate loaded again after stores:
            // STA leaves A and flags alone, however
            // many stores intervene (coalesced slot
            // zeroing ends in a run of them).
            if (/^LDA #\$[0-9A-F]{2}$/.test(line)) {
                let j = i + 1;
                while (j < lines.length
                    && /^STA \S+$/.test(lines[j])) j++;
                if (j > i + 1 && lines[j] === line
                    && /^STA \S+$/.test(lines[j + 1] ?? "")) {
                    out.push(...lines.slice(i, j),
                        lines[j + 1]);
                    i = j + 1;
                    changed = true;
                    continue;
                }
            }
            const psh = line.match(/^PSH ([XYUA])$/);
            if (psh && next === `POP ${psh[1]}`) {
                i += 1;
                changed = true;
                continue;
            }
            out.push(line);
        }
        lines = out;
        if (!changed) break;
    }
    return lines;
}

// Compact threaded helpers are a trade, not a rule:
// each site saves 1 byte (PUSHIMM8I: SJP+DB against
// LDA#+SJP) or 2 (the DW helpers against LD YH/YL+SJP),
// but the helper body itself costs bytes the speed
// form does not pay. On a small program the body is
// never amortised and compact came out larger than
// speed (hello 241 against 223, prin-num 176 against
// 164, measured 2027-01-01). So after the runtime
// exists, count every site in body, functions,
// outlines and runtime, measure the emitted body
// (the peephole may already have dropped its tail
// jump into a fallthrough), and de-thread a helper
// whose sites do not repay its body: sites take the
// speed form, the body leaves. A tie de-threads too:
// same bytes, fewer cycles. The speed counterparts
// are already in the image as the threaded helpers'
// fallthrough/dependency (PUSHY, LOADSLOT, POPTO);
// only PUSHIMM8 needs its 3-byte body swapped in,
// and STORESLOT is a free label on POPTO. Semantics
// are identical by construction: both forms push or
// store the same word, X/Y/A end the same way the
// speed backend leaves them.
function deThreadCompact(parts: Assembly[]): Assembly[] {
    // Exact sizes of the lines a threaded body holds.
    const sizeOf = (line: string): number => {
        if (/^(POP|PSH) /.test(line)) return 2;
        if (/^(JMP|SJP) /.test(line)) return 3;
        if (/^LD [XYU][HL],#/.test(line)) return 2;
        return 1; // LDA (X)+, STA YH/YL, RTN
    };
    interface Helper {
        name: string;
        saving: number; // bytes saved per threaded site
        rewrite: (operand: string) => Assembly;
        replacement: Assembly; // body lines left behind
    }
    const dwForm = (target: string) =>
        (operand: string): Assembly => [
            `LD YH,#${operand}>>8`,
            `LD YL,#${operand}&255`,
            `SJP ${target}`,
        ];
    const helpers: Helper[] = [
        {
            name: "PUSHIMM8I", saving: 1,
            rewrite: (operand) => [
                `LDA #${operand}`, "SJP RT_PUSHIMM8",
            ],
            replacement: [
                "RT_PUSHIMM8:", "STA YL", "LD YH,#$00",
            ],
        },
        {
            name: "LOADSLOTI", saving: 2,
            rewrite: dwForm("RT_LOADSLOT"),
            replacement: [],
        },
        {
            name: "POPTOI", saving: 2,
            rewrite: dwForm("RT_STORESLOT"),
            replacement: ["RT_STORESLOT:"],
        },
        {
            name: "PUSHADDRI", saving: 2,
            rewrite: dwForm("RT_PUSHY"),
            replacement: [],
        },
    ];
    let current = parts.map(p => [...p]);
    for (const helper of helpers) {
        const call = `SJP RT_${helper.name}`;
        const sites = current.reduce((sum, part) =>
            sum + part.filter(line => line === call).length, 0);
        if (sites === 0) continue;
        // Measure the emitted body in the runtime part:
        // label to the next label. PUSHIMM8I's extra is
        // its body past PUSHIMM8's 3 bytes; the DW
        // helpers' speed form pays no body at all.
        let bodyBytes = 0;
        for (const part of current) {
            const at = part.indexOf(`RT_${helper.name}:`);
            if (at < 0) continue;
            for (let i = at + 1; i < part.length
                && !/^[A-Za-z_][A-Za-z0-9_]*:$/.test(part[i]); i++) {
                bodyBytes += sizeOf(part[i]);
            }
        }
        if (bodyBytes === 0) continue; // no body, no trade
        // A speed body already in the image (naked asm
        // naming it) needs no replacement and makes
        // the whole threaded body the saving.
        const replacement = helper.replacement.length > 0
            && current.some(part =>
                part.includes(helper.replacement[0]))
            ? [] : helper.replacement;
        const extra = helper.name === "PUSHIMM8I"
            && replacement.length > 0
            ? bodyBytes - 3 : bodyBytes;
        if (sites * helper.saving > extra) continue;
        current = current.map(part => {
            const out: Assembly = [];
            for (let i = 0; i < part.length; i++) {
                if (part[i] === call) {
                    const operand = (part[i + 1] ?? "")
                        .replace(/^(?:DB|DW) /, "");
                    out.push(...helper.rewrite(operand));
                    i++; // skip the inline operand
                } else if (part[i] === `RT_${helper.name}:`) {
                    out.push(...replacement);
                    while (i + 1 < part.length
                        && !/^[A-Za-z_][A-Za-z0-9_]*:$/
                            .test(part[i + 1])) i++;
                } else {
                    out.push(part[i]);
                }
            }
            return out;
        });
    }
    return current;
}

// Compact single-site inlining: a runtime routine,
// outlined routine or function reached from exactly one SJP/JMP site pays
// the call (3 bytes) plus its RTN for nothing --
// the body at the site is the same code, 3-4 bytes
// smaller and faster. This is the general form of
// the const-op residue (a CMUL/CSHL shared routine
// for a constant written once made compact larger
// than speed: prin-num +3, shift +8, measured
// 2027-01-01), and it applies to every generated
// routine, PRINT_NUM and POPY included. Iterate:
// inlining one routine can leave its callee with a
// single site too.
//
// Exactness guards, each measured against the
// emitted shape: no fallthrough entry (the previous
// line is a label alias or a body that does not end
// in RTN/JMP/HLT) and no fallthrough exit; no other
// reference to the routine label or to a label
// inside it; no branch out of the body (its range
// would move); no inline operand after the site
// (threaded helpers and RT_TRAP read the return
// address, which inlining removes); no POP/PSH X,
// LDX S or LDS in the body (return-address and
// hardware-stack traffic, RT_STACK_GUARD included);
// no data DB/DS except an inline operand right
// after VEJ/SJP. An internal RTN at an SJP site
// becomes a BRA to the continuation (expandBranches
// widens it if the body is long); at a JMP tail
// site RTNs stay RTNs. Only a strict byte win
// inlines. The entry's own SJP RT_LCD_CLEAR is not
// in these parts, so the caller counts it in
// extraSites.
function inlineSingleSiteCompact(
    parts: Assembly[], extraSites: Map<string, number>,
): Assembly[] {
    const labelRe = /^[A-Za-z_][A-Za-z0-9_]*:$/;
    // Candidate heads per part: user/library
    // functions, outlined routines, runtime routines.
    const headOf = (pi: number, line: string): string | null => {
        if (pi === 1) {
            return line.match(/^(fn_\d+):/)?.[1] ?? null;
        }
        if (pi === 2) {
            return line.match(/^(RT_OUTLINE_\d+):$/)?.[1] ?? null;
        }
        const m = line.match(/^(RT_[A-Z0-9_]+):$/);
        return m !== null && runtimeHeads.has(m[1]) ? m[1] : null;
    };
    let current = parts.map(p => [...p]);
    for (let round = 0; round < 256; round++) {
        let done = false;
        for (const candPart of [3, 1, 2]) {
            const partLines = current[candPart];
            for (let at = 0; at < partLines.length && !done; at++) {
                const label = headOf(candPart, partLines[at]);
                if (label === null || label === "RT_STACK_GUARD") {
                    continue;
                }
                let end = at + 1;
                while (end < partLines.length
                    && headOf(candPart, partLines[end]) === null) {
                    end++;
                }
                const body = partLines.slice(at + 1, end);
                if (body.length === 0) continue;
                const last = body[body.length - 1];
                if (last !== "RTN" && last !== "HLT"
                    && !last.startsWith("JMP ")) continue;
                // Fallthrough/alias entry? The first
                // routine after the body is protected by
                // the entry's SIE/RTN between them.
                let prev: string | undefined;
                let prevIsBody = false;
                if (at > 0) prev = partLines[at - 1];
                else {
                    for (let pi = candPart - 1; pi >= 0; pi--) {
                        if (current[pi].length > 0) {
                            prev = current[pi][current[pi].length - 1];
                            prevIsBody = pi === 0;
                            break;
                        }
                    }
                }
                if (prev !== undefined && !prevIsBody
                    && (labelRe.test(prev)
                        || (prev !== "RTN" && prev !== "HLT"
                            && !prev.startsWith("JMP ")))) {
                    continue;
                }
                // Sites and stray references. A recursive
                // function's self-call is a second site,
                // so recursion never inlines.
                const sites: { part: number, at: number,
                    jmp: boolean }[] = [];
                let stray = false;
                const innerLabels = body
                    .filter(l => labelRe.test(l))
                    .map(l => l.slice(0, -1));
                current.forEach((part, pi) => {
                    part.forEach((line, li) => {
                        if (pi === candPart && li >= at && li < end) {
                            return;
                        }
                        const siteMatch = line.match(
                            new RegExp(
                                `^(SJP|JMP) ${label}(?: ;.*)?$`));
                        if (siteMatch !== null) {
                            sites.push({ part: pi, at: li,
                                jmp: siteMatch[1] === "JMP" });
                            return;
                        }
                        const code = line.split(";")[0];
                        if (new RegExp(`\\b${label}\\b`).test(code)) {
                            stray = true;
                        }
                        for (const inner of innerLabels) {
                            if (new RegExp(`\\b${inner}\\b`)
                                .test(code)) stray = true;
                        }
                    });
                });
                if (stray || sites.length !== 1
                    || (extraSites.get(label) ?? 0) !== 0) continue;
                const site = sites[0];
                const after = current[site.part][site.at + 1] ?? "";
                if (/^(DB|DW) /.test(after)) continue;
                // Body guards.
                let bad = false;
                body.forEach((line, li) => {
                    // A self-call inside the span is a
                    // second site the scan above cannot
                    // see: recursion never inlines.
                    if (new RegExp(
                        `^(?:SJP|JMP) ${label}(?: ;.*)?$`)
                        .test(line)) bad = true;
                    if (/^(POP|PSH) X$/.test(line)
                        || line === "LDX S" || line === "LDS X"
                        || line.startsWith("LDS ")) bad = true;
                    if (/^(DB|DW|DS) /.test(line)
                        && !/^(VEJ|SJP) /.test(body[li - 1] ?? "")) {
                        bad = true;
                    }
                    const branch = line.match(
                        /^(?:BZ|BNZ|BC|BNC|BH|BNH|BV|BNV|BRA) (\S+)$/);
                    if (branch !== null
                        && !innerLabels.includes(branch[1])) {
                        bad = true;
                    }
                    // A JMP out of the body is a tail
                    // call: inlinable only in tail
                    // position (nothing but RTN/labels
                    // after it), where the transform
                    // below turns it into a plain call.
                    // Anywhere else its target's RTN
                    // would land on the wrong
                    // continuation.
                    const jmpOut = line.match(/^JMP (\S+)$/);
                    if (jmpOut !== null
                        && !innerLabels.includes(jmpOut[1])
                        && !body.slice(li + 1).every(
                            rest => rest === "RTN"
                                || labelRe.test(rest))) {
                        bad = true;
                    }
                });
                if (bad) continue;
                const internalRtn = body.slice(0, -1)
                    .filter(l => l === "RTN").length;
                const saving = site.jmp ? 3
                    : 3 + (last === "RTN" ? 1 : 0) - internalRtn;
                if (saving <= 0) continue;
                const endLabel = `inline_end_${round}`;
                // A tail-position JMP (final, or before
                // the closing RTN) is the routine's
                // tail call:
                // at an SJP site it becomes a plain call,
                // so the target's RTN lands on the
                // continuation instead of past it.
                const inlined = site.jmp ? body
                    : body.map((line, li) =>
                        line === "RTN" && li < body.length - 1
                            ? `BRA ${endLabel}`
                            : line.startsWith("JMP ")
                                && !innerLabels.includes(
                                    line.slice(4))
                                && body.slice(li + 1).every(
                                    rest => rest === "RTN"
                                        || labelRe.test(rest))
                                ? `SJP ${line.slice(4)}` : line)
                        .filter((line, li) =>
                            !(li === body.length - 1
                                && line === "RTN"));
                if (!site.jmp && internalRtn > 0) {
                    inlined.push(`${endLabel}:`);
                }
                current = current.map((part, pi) => {
                    const out: Assembly = [];
                    part.forEach((line, li) => {
                        if (pi === site.part && li === site.at) {
                            out.push(...inlined);
                        } else if (pi === candPart
                            && li >= at && li < end) {
                            // body leaves its part
                        } else out.push(line);
                    });
                    return out;
                });
                done = true;
            }
            if (done) break;
        }
        if (!done) break;
    }
    return current;
}

// Runtime spans split at every RT_ label, not only
// routine heads: the STORESLOT alias label is not a
// head (de-threading inserts it where POPTOI stood),
// and splitting only at heads swept the POPTO body
// it falls through into, leaving the alias pointing
// at LCD_CLEAR. Internal labels split too; a live
// routine's branches and fallthrough keep its pieces
// live, a dead routine's pieces stay dead.
interface RuntimeSpan { head: string, at: number, end: number }
function runtimeSpans(runtime: Assembly): RuntimeSpan[] {
    const spans: RuntimeSpan[] = [];
    runtime.forEach((line, i) => {
        const m = line.match(/^(RT_[A-Z0-9_]+):$/);
        if (m !== null) {
            spans.push({ head: m[1], at: i, end: runtime.length });
        }
    });
    spans.forEach((span, i) => {
        if (i + 1 < spans.length) span.end = spans[i + 1].at;
    });
    return spans;
}

// Live runtime spans: referenced from a non-runtime
// part, referenced from a live span, the fallthrough
// successor of a live span (PUSHIMM8 into PUSHY,
// PRINT_STR into PRINT_CORE, the STORESLOT alias
// into POPTO), or named by the caller (the entry's
// LCD_CLEAR). References are code text only,
// comments stripped.
function liveRuntimeHeads(parts: Assembly[],
    extraLive: Set<string>): Set<string> {
    const runtime = parts[3];
    const spans = runtimeSpans(runtime);
    const refsOf = (lines: Assembly): Set<string> => {
        const refs = new Set<string>();
        for (const line of lines) {
            const code = line.split(";")[0];
            for (const m of code.matchAll(/\bRT_[A-Z][A-Z0-9_]*\b/g)) {
                refs.add(m[0]);
            }
        }
        return refs;
    };
    const live = new Set<string>();
    for (const head of extraLive) {
        if (spans.some(span => span.head === head)) live.add(head);
    }
    for (const ref of refsOf([...parts[0], ...parts[1], ...parts[2]])) {
        live.add(ref);
    }
    // Fallthrough into the first routine only when
    // the part emitted right before the runtime does
    // not end in a return: that is the outlines, else
    // the functions, else the body's SIE/RTN, which
    // the final assembly adds after the body part.
    const before = [...parts[1], ...parts[2]]
        .filter(line => line.split(";")[0].trim() !== "");
    const lastBefore = before[before.length - 1] ?? "RTN";
    if (spans.length > 0 && lastBefore !== "RTN"
        && lastBefore !== "HLT" && !lastBefore.startsWith("JMP ")) {
        live.add(spans[0].head);
    }
    let grew = true;
    while (grew) {
        grew = false;
        spans.forEach((span, i) => {
            if (!live.has(span.head)) return;
            const body = runtime.slice(span.at + 1, span.end);
            for (const ref of refsOf(body)) {
                if (!live.has(ref)) { live.add(ref); grew = true; }
            }
            const code = body.filter(
                line => !/^[A-Za-z_][A-Za-z0-9_]*:$/.test(line)
                    && line.split(";")[0].trim() !== "");
            const last = code[code.length - 1];
            const fallsThrough = last === undefined
                || (last !== "RTN" && last !== "HLT"
                    && !last.startsWith("JMP "));
            if (fallsThrough && i + 1 < spans.length
                && !live.has(spans[i + 1].head)) {
                live.add(spans[i + 1].head);
                grew = true;
            }
        });
    }
    return live;
}

// Compact literal print: prin of a string literal
// builds the pair on the data stack (address push,
// length push, PRINT_STR call: 12-15 bytes a site
// depending on which threaded helpers survived
// de-threading) for a text whose address and length
// are known here. Two measured forms replace it:
// threaded, SJP RT_PRINT_STRI / DW text / DB length,
// 6 bytes a site plus a helper that reads the pair
// through the return address; and direct, LD YH/YL
// plus LDA #length plus SJP RT_PRINT_CORE_B, 9 bytes
// a site plus a 5-byte core entry. Direct wins the
// few-site programs (prin "A" paid the whole helper
// for one site), threaded wins from four sites up;
// the exact totals decide. It is a trade like the
// other threaded helpers, so sites are counted and
// measured first and the transform runs only on a
// strict byte win, crediting every runtime span it
// orphans (the sweep below then removes them).
// PRINT_BOOL's TRUE/FALSE sites ride along. A tail
// site the peephole already turned into
// JMP RT_PRINT_STR becomes call plus RTN. Length
// past 255 stays stack-form: DB holds a byte.
//
// When every PRINT_STR reference is a literal site
// being transformed, the generic core's remaining
// entrants are all byte-length and known-clean
// (literal sites, PRINT_NUM digits, PRINT_W2S
// sign+digits, PRINT_BOOL): the 16-bit length test
// and borrow decrement are boilerplate no entrant
// can reach, and when no literal text contains a
// newline or a code >= $80 the newline/high-code
// checks are too (CHAR_OUT draws code 10 as a space
// glyph and codes >= $80 as katakana depending on
// KATAFLAGS, so a dirty literal keeps both checks;
// the wrap test stays in every variant because
// CHAR_OUT wraps CURSOR_PTR to zero without clearing
// and RT_CURSOR is what distinguishes a full line
// from an empty one). The core then counts one byte
// in RT_PNCNT, entrants drop their RT_LEN zeroing,
// and the RT_LEN cell DCEs when nothing else names
// it. A variable string keeps the generic core
// untouched: its length and content are unknown.
function threadLiteralPrintCompact(parts: Assembly[]): Assembly[] {
    interface Site {
        part: number; at: number; len: number;
        label: string; length: number; tail: boolean;
        bytes: number;
    }
    const sites: Site[] = [];
    const labelRe = "(str_\\d+|RT_TRUE|RT_FALSE)";
    parts.forEach((part, pi) => {
        for (let i = 0; i < part.length; i++) {
            let label: string | null = null;
            let j = i;
            let m = part[j].match(
                new RegExp(`^LD YH,#${labelRe}>>8$`));
            if (m !== null && part[j + 1] === `LD YL,#${m[1]}&255`
                && part[j + 2] === "SJP RT_PUSHY") {
                label = m[1];
                j += 3;
            } else if (part[j] === "SJP RT_PUSHADDRI"
                && (m = (part[j + 1] ?? "").match(
                    new RegExp(`^DW ${labelRe}$`))) !== null) {
                label = m[1];
                j += 2;
            }
            if (label === null) continue;
            let length: number | null = null;
            const imm = (part[j] ?? "").match(/^LDA #\$([0-9A-F]{2})$/);
            if (imm !== null && part[j + 1] === "SJP RT_PUSHIMM8") {
                length = parseInt(imm[1], 16);
                j += 2;
            } else if (part[j] === "SJP RT_PUSHIMM8I") {
                const db = (part[j + 1] ?? "").match(
                    /^DB \$([0-9A-F]{2})$/);
                if (db !== null) {
                    length = parseInt(db[1], 16);
                    j += 2;
                }
            }
            if (length === null) continue;
            const tail = part[j] === "JMP RT_PRINT_STR";
            if (!tail && part[j] !== "SJP RT_PRINT_STR") continue;
            const siteBytes = part.slice(i, j + 1)
                .reduce((sum, line) => sum + outlineSize(line), 0);
            sites.push({
                part: pi, at: i, len: j + 1 - i, label,
                length, tail, bytes: siteBytes,
            });
            i = j;
        }
    });
    if (sites.length === 0) return parts;
    // Byte core only when transforming every
    // PRINT_STR reference orphans the generic
    // prologue: the remaining core entrants are then
    // byte-length by construction. Clean only when
    // no literal text needs the newline/high checks.
    const printStrRefs = parts.flat()
        .filter(line => /^(SJP|JMP) RT_PRINT_STR$/.test(line)).length;
    const byteCore = printStrRefs === sites.length
        && parts[3].includes("RT_PRINT_CORE:");
    const textOf = (label: string): string =>
        label === "RT_TRUE" ? "TRUE"
        : label === "RT_FALSE" ? "FALSE"
        : strings.find(s => s.label === label)?.text ?? "\n";
    const cleanCore = byteCore && sites.every(site =>
        [...textOf(site.label)].every(c => {
            const code = c.charCodeAt(0) & 0xff;
            return code !== 0x0a && code < 0x80;
        }));
    const helper: Assembly = [
        "RT_PRINT_STRI:",
        "POP X", "LDA (X)+", "STA YH",
        "LDA (X)+", "STA YL",
        "LDA (X)+",
        ...(byteCore ? ["STA RT_PNCNT"]
            : ["STA RT_LEN+1", "LDA #$00", "STA RT_LEN"]),
        "PSH X", "JMP RT_PRINT_CORE",
    ];
    const helperBytes = helper.slice(1)
        .reduce((sum, line) => sum + outlineSize(line), 0);
    // The direct entry sits inside the core span,
    // past a BRA: PRINT_STR falls through into
    // RT_PRINT_CORE with its length already in
    // RT_LEN, and must not re-enter through the
    // length store (a variable string printed
    // nothing when it did).
    const entry: Assembly = [
        "BRA RT_PS_loop",
        "RT_PRINT_CORE_B:",
        ...(byteCore ? ["STA RT_PNCNT"]
            : ["STA RT_LEN+1", "LDA #$00", "STA RT_LEN"]),
    ];
    const entryBytes = entry
        .reduce((sum, line) => sum + outlineSize(line), 0);
    const tails = sites.filter(site => site.tail).length;
    const threadedTotal = 6 * sites.length + tails + helperBytes;
    const directTotal = 9 * sites.length + tails + entryBytes;
    const direct = directTotal <= threadedTotal;
    const fixedBytes = direct ? entryBytes : helperBytes;
    const byPart = new Map<number, Map<number, Site>>();
    for (const site of sites) {
        if (!byPart.has(site.part)) byPart.set(site.part, new Map());
        byPart.get(site.part)!.set(site.at, site);
    }
    const out = parts.map((part, pi) => {
        const starts = byPart.get(pi);
        if (starts === undefined) return [...part];
        const lines: Assembly = [];
        for (let i = 0; i < part.length; i++) {
            const site = starts.get(i);
            if (site === undefined) {
                lines.push(part[i]);
                continue;
            }
            if (direct) {
                lines.push(`LD YH,#${site.label}>>8`,
                    `LD YL,#${site.label}&255`,
                    `LDA #$${site.length.toString(16)
                        .toUpperCase().padStart(2, "0")}`,
                    "SJP RT_PRINT_CORE_B");
            } else {
                lines.push("SJP RT_PRINT_STRI", `DW ${site.label}`,
                    `DB $${site.length.toString(16).toUpperCase()
                        .padStart(2, "0")}`);
            }
            if (site.tail) lines.push("RTN");
            i += site.len - 1;
        }
        return lines;
    });
    let coreDelta = 0;
    if (byteCore) {
        // Replace the generic core span with the byte
        // variant; entrants that zeroed RT_LEN now
        // store the count byte straight to RT_PNCNT.
        const runtime = out[3];
        const coreAt = runtime.indexOf("RT_PRINT_CORE:");
        let coreEnd = coreAt + 1;
        while (coreEnd < runtime.length
            && !/^RT_(?!PS_)[A-Z0-9_]+:$/.test(runtime[coreEnd])) {
            coreEnd++;
        }
        const oldCoreBytes = runtime.slice(coreAt + 1, coreEnd)
            .reduce((sum, line) => sum + outlineSize(line), 0);
        const newCore: Assembly = [
            "RT_PS_loop:",
            "LDA RT_PNCNT", "BZ RT_PS_done",
            "LDA RT_CURSOR", "CPA #$1A", "BNC RT_PS_load",
            "SJP RT_LCD_CLEAR",
            "RT_PS_load:", "LDA (Y)+", "ADM RT_PNCNT,#$FF",
            ...(cleanCore ? [] : [
                "CPA #$0A", "BZ RT_PS_newline",
                "CPA #$80", "BNC RT_PS_out",
                "LDA #$20", "RT_PS_out:",
            ]),
            "PSH U", "SJP $ED4D", "RIE", "POP U",
            "ADM RT_CURSOR,#$01", "BRA RT_PS_loop",
            ...(cleanCore ? [] : [
                "RT_PS_newline:", "SJP RT_LCD_CLEAR",
                "BRA RT_PS_loop",
            ]),
            "RT_PS_done:", "RTN",
        ];
        coreDelta = oldCoreBytes - newCore
            .reduce((sum, line) => sum + outlineSize(line), 0);
        runtime.splice(coreAt + 1, coreEnd - coreAt - 1, ...newCore);
        for (const head of ["RT_PRINT_NUM:", "RT_PRINT_W2S:"]) {
            const at = runtime.indexOf(head);
            if (at < 0) continue;
            for (let i = at + 1; i + 2 < runtime.length
                && !/^RT_(?!P[NS]_)[A-Z0-9_]+:$/.test(runtime[i]);
                i++) {
                if (runtime[i] === "STA RT_LEN+1"
                    && runtime[i + 1] === "LDA #$00"
                    && runtime[i + 2] === "STA RT_LEN") {
                    runtime.splice(i, 3, "STA RT_PNCNT");
                    coreDelta += 5;
                    break;
                }
            }
        }
    }
    if (direct) {
        const at = out[3].indexOf("RT_PRINT_CORE:");
        out[3].splice(at + 1, 0, ...entry);
    } else {
        const at = out[3].indexOf("RT_PRINT_STR:");
        if (at >= 0) out[3].splice(at, 0, ...helper);
        else out[3].push(...helper);
    }
    // Exact trade: site savings plus every runtime
    // span the transform orphans (the PRINT_STR
    // prologue, and PUSHY/POPY/PUSHIMM8 bodies whose
    // last caller was a literal site), measured with
    // the sweep's own liveness before and after, plus
    // the byte-core shrink and the RT_LEN cell when
    // nothing names it any more.
    const entryLive = new Set<string>();
    if (["EMIT", "EMIT_OWN", "PRINT_NUM",
        "PRINT_STR", "PRINT_CORE"]
        .some(n => usedRuntime.has(n))) {
        entryLive.add("RT_LCD_CLEAR");
    }
    const liveBefore = liveRuntimeHeads(parts, entryLive);
    const liveAfter = liveRuntimeHeads(out, entryLive);
    let credit = 0;
    for (const span of runtimeSpans(parts[3])) {
        if (liveBefore.has(span.head)
            && !liveAfter.has(span.head)) {
            credit += parts[3].slice(span.at + 1, span.end)
                .reduce((sum, line) => sum + outlineSize(line), 0);
        }
    }
    if (byteCore && !/\bRT_LEN\b/.test(out.flat().join("\n"))) {
        credit += 2;
    }
    const newSiteBytes = (direct ? 9 : 6);
    const win = sites.reduce((sum, site) =>
        sum + site.bytes - newSiteBytes
        - (site.tail ? 1 : 0), 0)
        + credit + coreDelta - fixedBytes;
    if (win <= 0) return parts;
    return out;
}

// Dead runtime sweep: de-threading, the peephole and
// single-site inlining can each remove a routine's
// last caller after the runtime closure was computed
// (a literal slot store goes direct and POPTOI's
// POPTO body stays behind, 10 dead bytes in a
// prin-variable program). A runtime routine is live
// when a non-runtime part references it, a live
// routine references it, it is the fallthrough
// successor of a live routine (PUSHIMM8 into PUSHY,
// PRINT_STR into PRINT_CORE, the STORESLOT alias
// into POPTO), or the entry calls it (LCD_CLEAR).
// References are code text only, comments stripped;
// scratch cells are not routine heads and their DS
// already DCEs by reference below.
function sweepDeadRuntime(parts: Assembly[],
    extraLive: Set<string>): Assembly[] {
    const runtime = parts[3];
    const spans = runtimeSpans(runtime);
    if (spans.length === 0) return parts;
    const live = liveRuntimeHeads(parts, extraLive);
    if (spans.every(span => live.has(span.head))) return parts;
    const kept: Assembly = runtime.slice(0, spans[0].at);
    for (const span of spans) {
        if (live.has(span.head)) {
            kept.push(...runtime.slice(span.at, span.end));
        }
    }
    return [parts[0], parts[1], parts[2], kept];
}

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
    usedConstOps = new Set();
    usedArrayNewSizes = new Set();
    functionStack = [];
    loopJumpFrames = [];
    origin = options.origin;
    heapLimit = options.origin + options.ramBytes;
    compact = options.compact;
    arrayBlockCount = 0;
    registerVar = null;
    knownArrayLen = new Map();
    unsafeArrayDefs = new Set();
    pokeUnsafe = false;
    statementDepth = 0;
    romRevision = sharpRomRevision(options.romRevision);

    markReachable(prog);
    // Length-proof safety scan (see knownArrayLen):
    // a reassignment of the array anywhere, a
    // computed-address poke, or a set_arrow could
    // rewrite the length slot behind the proof.
    // Literal-address pokes (LCD, ROM state) cannot
    // reach a user slot below the heap limit.
    {
        const scan = (t: Token) => {
            if (t.simBody) return;
            if (t.type === "set_word") {
                const def = getWordDefinition(t.context, t.txt);
                if (def?.type === "value") {
                    unsafeArrayDefs.add(
                        def as VarDefinitionValue);
                }
            }
            if (t.type === "set_arrow") pokeUnsafe = true;
            if (t.type === "poke") {
                const addr = t.childs[0] !== undefined
                    ? unwrapGroup(t.childs[0]) : undefined;
                if (addr === undefined || addr.type !== "literal"
                    || addr.out === "string"
                    || addr.out === "bool") {
                    pokeUnsafe = true;
                } else {
                    const v = Number(
                        parseLiteralBigInt(addr.txt) & 0xffffn);
                    if (v >= origin && v < heapLimit) {
                        pokeUnsafe = true;
                    }
                }
            }
            for (const child of t.childs) scan(child);
        };
        scan(prog);
        for (const signature of reachable) {
            const body = signature.token.childs[0];
            if (body !== undefined) scan(body);
        }
    }
    let body = peepholeAsm(compileBlock(prog));
    knownArrayLen = new Map();
    let functions: Assembly = [];
    for (const signature of reachable) {
        functions.push(...compileFunction(signature));
    }
    functions = peepholeAsm(functions);
    let outlined: Assembly = [];
    let outlineCount = 0;
    if (compact) {
        const result = outlineCompact([body, functions]);
        [body, functions] = result.parts;
        outlined = peepholeAsm(result.routines);
        outlineCount = result.count;
    }
    // Library naked asm may call generic runtime
    // routines by their RT_ label (RT_ALLOC, RT_TRAP),
    // and the PUSH_Y/POP_Y expansions do not mark
    // themselves: scan the emitted body and functions
    // so those routines are pulled in. The scan also
    // reseeds usedRuntime from the peepholed lines, so
    // a routine whose last call site the peephole
    // removed (a literal slot store, say) is DCE'd
    // instead of emitted dead. Unknown RT_ names
    // (user labels, scratch cells) are ignored by the
    // closure.
    usedRuntime = new Set();
    for (const line of [...body, ...functions, ...outlined]) {
        for (const m of line.matchAll(/\bRT_([A-Z][A-Z0-9_]*)\b/g)) {
            usedRuntime.add(m[1]);
        }
    }
    // Runtime after functions: usedRuntime is complete now.
    let runtime = peepholeAsm(runtimeAsm());
    if (compact) {
        // De-thread helpers whose sites do not repay
        // their body (see deThreadCompact), then let
        // the peephole see the speed forms it knows
        // (a literal slot store goes direct) and drop
        // a PUSHIMM8 body that lost its last site.
        [body, functions, outlined, runtime] =
            deThreadCompact(
                [body, functions, outlined, runtime]
                    .map(part => peepholeAsm(part)))
                .map(part => peepholeAsm(part));
        if (![...body, ...functions, ...outlined, ...runtime]
            .some(line => line === "SJP RT_PUSHIMM8")) {
            const at = runtime.indexOf("RT_PUSHIMM8:");
            if (at >= 0) {
                let end = at + 1;
                while (end < runtime.length
                    && !/^[A-Za-z_][A-Za-z0-9_]*:$/
                        .test(runtime[end])) end++;
                runtime = [
                    ...runtime.slice(0, at),
                    ...runtime.slice(end),
                ];
            }
        }
        // Threaded literal prin sites when they repay
        // the helper (see threadLiteralPrintCompact).
        [body, functions, outlined, runtime] =
            threadLiteralPrintCompact(
                [body, functions, outlined, runtime]);
        // Inline single-site runtime routines (see
        // inlineSingleSiteCompact), then outline: a
        // sequence the inlining repeats can still be
        // shared by the outlining pass below. The
        // entry's SJP RT_LCD_CLEAR is generated after
        // this pipeline, so count it as a site.
        const entrySites = new Map<string, number>();
        if (["EMIT", "EMIT_OWN", "PRINT_NUM",
            "PRINT_STR", "PRINT_CORE"]
            .some(n => usedRuntime.has(n))) {
            entrySites.set("RT_LCD_CLEAR", 1);
        }
        [body, functions, outlined, runtime] =
            inlineSingleSiteCompact(
                [body, functions, outlined, runtime],
                entrySites).map(part => peepholeAsm(part));
        // Second outlining pass over body, functions
        // and the runtime itself: the runtime repeats
        // its own straight-line shapes (scratch moves,
        // stack push/pop word forms) across routines,
        // and compact is size-first. Eligible lines
        // are fallthrough-only with no label, branch
        // or hardware-stack traffic, so a sequence
        // inside a runtime routine -- threaded
        // helpers included, their inline operand is
        // read through X, which SJP preserves --
        // behaves identically outlined. The first
        // pass ran before the runtime existed so a
        // routine whose last caller outlining removed
        // still DCEs through the rescan above. The
        // runtime pass demands a larger saving (16
        // bytes): a runtime sequence can be hot (the
        // calls bench paid +2.6% cycles for 12 bytes
        // at the body threshold), while the measured
        // runtime wins are 80-120 bytes.
        const result = outlineCompact(
            [body, functions, runtime], outlineCount, 16);
        [body, functions, runtime] = result.parts;
        outlined = [...outlined,
            ...peepholeAsm(result.routines)];
        // Outlining can leave a runtime routine with
        // one site (its other site rode an outline):
        // inline those too.
        [body, functions, outlined, runtime] =
            inlineSingleSiteCompact(
                [body, functions, outlined, runtime],
                entrySites).map(part => peepholeAsm(part));
    }
    // Whatever the transforms above orphaned leaves
    // (see sweepDeadRuntime); the entry's LCD clear
    // is generated below, so name it live here.
    {
        const entryLive = new Set<string>();
        if (["EMIT", "EMIT_OWN", "PRINT_NUM",
            "PRINT_STR", "PRINT_CORE"]
            .some(n => usedRuntime.has(n))) {
            entryLive.add("RT_LCD_CLEAR");
        }
        [body, functions, outlined, runtime] =
            sweepDeadRuntime(
                [body, functions, outlined, runtime], entryLive);
        // The sweep is the last transform that splices
        // the runtime: removing an orphaned span can
        // leave a jump to the very next label behind
        // it (PRINT_STRI's tail JMP RT_PRINT_CORE once
        // the PRINT_STR prologue between them is swept,
        // 3 dead bytes in every threaded literal prin).
        // One peephole over the spliced runtime drops
        // those; the other parts did not move.
        runtime = peepholeAsm(runtime);
    }

    // A resident second cursor saves U only because
    // U is normally the data stack. Every resident
    // U line is marked; when marked lines are the
    // program's only stack or U traffic at all, U is
    // a free register: the save/restore pair leaves
    // and the entry stack relocation below DCEs
    // with it. Unmarked U traffic is data-stack
    // traffic and keeps the full entry.
    let residentUFree = false;
    {
        const all = [...body, ...functions, ...outlined, ...runtime];
        const other = all.filter((line) =>
            !line.endsWith("; resident cursor U"))
            .join("\n");
        const otherStacks =
            /\b(SJP|PSH|POP|RTN|VEJ|VNC|VC|VNH|VH|VNZ|VZ|VV)\b/
                .test(other)
            || /\(U\)|\b(UH|UL)\b|\b(INC|DEC) U\b|\bLDU\b|\bLDX U\b/
                .test(other);
        if (!otherStacks) {
            residentUFree = true;
            const strip = (lines: Assembly) => lines
                .filter((line) =>
                    !/^(PSH|POP) U ; resident cursor U$/
                        .test(line))
                .map((line) => line.replace(
                    / ; resident cursor U$/, ""));
            body = strip(body);
            functions = strip(functions);
            outlined = strip(outlined);
            runtime = strip(runtime);
        }
    }

    const prints = usedRuntime.has("EMIT")
        || usedRuntime.has("EMIT_OWN")
        || usedRuntime.has("PRINT_NUM")
        || usedRuntime.has("PRINT_STR") || usedRuntime.has("PRINT_CORE");
    // Startup DCE: heap/cursor state is initialised
    // only when the emitted code actually references
    // it. A program that never allocates pays neither
    // the heap init nor the RT_HEAP cell (the scratch
    // DCE below keys off references, and the entry
    // itself must not be the only referrer); the
    // cursor is zeroed by LCD_CLEAR when printing.
    const emittedCode = [...body, ...functions, ...outlined, ...runtime].join("\n");
    const usesHeap = /\bRT_HEAP\b/.test(emittedCode);
    const usesCursor = /\bRT_CURSOR\b/.test(emittedCode);
    // Stack startup DCE: relocating the hardware
    // stack and initialising the data stack is paid
    // only when the emitted code actually calls,
    // pushes/pops, vector-calls the ROM, returns
    // from an internal routine, or touches U. A
    // straight-line register program (the resident
    // scroll) runs on the caller's stack untouched
    // and RTNs straight back: no return-address
    // shuffle, no LDS, no U load. Inline asm names
    // U in its marker comment and naked bodies are
    // reached through SJP, so both keep the full
    // entry by construction. Printing calls
    // RT_LCD_CLEAR from the entry itself.
    //
    // Hardware-stack-only programs (beep, angle mode:
    // ROM calls and PSH/POP U preservation, no data
    // stack traffic, no runtime) also run on the
    // caller's stack: the ROM routines nest there as
    // they do from BASIC, U is preserved by the
    // wrappers, and the entry's 11-byte relocation
    // plus data-stack load leaves. The static call
    // depth must be small and acyclic -- a recursive
    // program names RT_STACK_GUARD and data-stack
    // traffic, so it keeps the relocated stack and
    // its guard by construction.
    //
    // Literal-print programs join them: after the
    // compact literal transform the only runtime is
    // LCD_CLEAR plus the print core (and its threaded
    // helper), whose U traffic is PSH/POP preservation
    // around ROM calls that destroy U, never data
    // stack traffic. prin "A" paid the 11-byte entry
    // relocation for a data stack nothing touched.
    // The allowance is narrow by construction: print
    // runtime spans only, no data-stack pattern in
    // any part, no inline asm, and no ROM call
    // outside the print runtime (a naked wrapper's U
    // contract is not ours to assume); the depth
    // graph below then counts runtime frames too.
    let hwOnlyEntry = false;
    {
        const code = [...body, ...functions, ...outlined]
            .map(line => line.split(";")[0]);
        const allCode = [...code,
            ...runtime.map(line => line.split(";")[0])];
        const printSpansOnly = prints
            && runtimeSpans(runtime).every(span =>
                /^RT_(LCD_CLEAR|PRINT_CORE|PRINT_CORE_B|PRINT_STRI|PS_[A-Z]+)$/
                    .test(span.head));
        const dataTraffic = (runtimeSpans(runtime).length > 0
                && !printSpansOnly)
            || allCode.some(line =>
                line !== "PSH U" && line !== "POP U"
                && /\(U\)|\b(UH|UL)\b|\b(INC|DEC) U\b|\bLDU\b|\bLD[XY] U\b/
                    .test(line))
            || code.some(line =>
                /\bRT_/.test(line)
                && !/^(SJP|JMP) RT_(PRINT_CORE_B|PRINT_STRI|LCD_CLEAR)$/
                    .test(line))
            || (prints && (emittedCode.includes("; inline asm")
                || code.some(line =>
                    /^(SJP|JMP) \$|^VEJ \$/.test(line))));
        if (!dataTraffic) {
            // Call graph over body, fn_ and runtime
            // spans; SJP adds a frame, a tail JMP
            // reuses it, a ROM call is a leaf frame.
            const spans = new Map<string, string[]>();
            spans.set("", body.map(l => l.split(";")[0]));
            let current: string[] | null = null;
            for (const line of [...functions, ...outlined,
                ...runtime]) {
                const m = line.match(
                    /^([A-Za-z_][A-Za-z0-9_]*):/);
                if (m !== null) {
                    current = [];
                    spans.set(m[1], current);
                } else if (current !== null) {
                    current.push(line.split(";")[0]);
                }
            }
            const depth = new Map<string, number>();
            const visiting = new Set<string>();
            let cyclic = false;
            const visit = (name: string): number => {
                if (depth.has(name)) return depth.get(name)!;
                if (visiting.has(name)) { cyclic = true; return 0; }
                visiting.add(name);
                let best = 0;
                for (const line of spans.get(name) ?? []) {
                    const call = line.match(
                        /^(SJP|JMP) ([A-Za-z_][A-Za-z0-9_]*|\$[0-9A-F]+)$/);
                    const vej = /^VEJ \$/.test(line);
                    if (call !== null && call[2].startsWith("$")) {
                        best = Math.max(best, 1);
                    } else if (call !== null
                        && spans.has(call[2])) {
                        best = Math.max(best,
                            (call[1] === "SJP" ? 1 : 0)
                            + visit(call[2]));
                    } else if (vej) {
                        best = Math.max(best, 1);
                    }
                }
                visiting.delete(name);
                depth.set(name, best);
                return best;
            };
            // The entry's own LCD_CLEAR frame counts
            // when printing: entry -> clear -> ROM.
            hwOnlyEntry = !cyclic
                && Math.max(visit(""), prints ? 2 : 0) <= 4;
        }
    }
    const usesStacks = !residentUFree && !hwOnlyEntry && (prints
        || /\b(SJP|PSH|POP|RTN|VEJ|VNC|VC|VNH|VH|VNZ|VZ|VV)\b/
            .test(emittedCode)
        || /\(U\)|\b(UH|UL)\b|\b(INC|DEC) U\b|\bLDU\b|\bLDX U\b/
            .test(emittedCode));
    const lines: Assembly = [
        `; Cazzillo Sharp PC-1500 (LH5801), origin $${
            origin.toString(16).toUpperCase()}, RAM budget ${
            options.ramBytes} bytes`,
        `ORG $${origin.toString(16).toUpperCase()}`,
        "SHARP_ENTRY:",
        "RIE ; ROM timer handler would clobber the data stack",
        ...(usesStacks ? [
            "POP X ; caller return address",
            "LDS #$40BE ; hardware stack below the origin",
            "PSH X",
            "LD UH,#$40",
            "LD UL,#$FE ; data stack top, below the origin",
        ] : []),
        ...(usesHeap ? [
            "LDA #SHARP_HEAP>>8", "STA RT_HEAP",
            "LDA #SHARP_HEAP&255", "STA RT_HEAP+1",
        ] : []),
        ...(usesCursor && !prints
            ? ["LDA #$00", "STA RT_CURSOR"] : []),
        // KATAFLAGS needs no init: EMIT clamps codes
        // to < $80, and LCD_CLEAR homes CURSOR_PTR
        // and switches the cursor blink off.
        ...(prints ? ["SJP RT_LCD_CLEAR"] : []),
        ...body,
        "SIE",
        "RTN",
        ...functions,
        ...outlined,
        ...runtime,
    ];
    for (const s of strings) {
        lines.push(`${s.label}:`,
            // Empty string: one placeholder byte, length
            // zero means it is never read.
            s.text.length === 0 ? "DB 0"
            : "DB " + [...s.text].map(c =>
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
    // Slot DCE, like extra slots and scratch below:
    // a variable the emitted code never references
    // (a resident counter, a dead store the peephole
    // dropped) pays no DS bytes.
    const codeForSlots = lines.join("\n");
    for (const [label, size] of slotSizes) {
        if (new RegExp(`\\b${label}\\b`).test(codeForSlots)) {
            lines.push(`${label}: DS ${size}`);
        }
    }
    // Extra-slot DCE: a cursor cell a resident loop
    // initialises straight into its register is
    // never read or written, so its DS leaves the
    // image like unreferenced scratch below.
    const codeBeforeSlots = lines.join("\n");
    for (const slot of extraSlots) {
        if (new RegExp(`\\b${slot.label}\\b`)
            .test(codeBeforeSlots)) {
            lines.push(`${slot.label}: DS ${slot.size}`);
        }
    }
    // Scratch DCE: emit only cells the emitted code
    // actually references. Compact programs that never
    // divide or draw their own glyphs pay no bytes for
    // RT_DIVIDEND/RT_GLYPH/RT_DIGITS and friends.
    const scratchCells: [string, number][] = [
        ...RT_SCRATCH.map((name): [string, number] => [name, 2]),
        ["RT_POPDEST", 2], ["RT_LOADTMP", 2],
        ["RT_DIVIDEND", 2], ["RT_DIGCOUNT", 2],
        ["RT_CH", 2], ["RT_COL", 1], ["RT_ROW", 1],
        ["RT_PNCNT", 1], ["RT_CURSOR", 1],
        ["RT_GLYPH", 3], ["RT_XPIX", 1], ["RT_DIGITS", 6],
        ["RT_WL", 8], ["RT_WR", 8], ["RT_WRES", 8],
        ["RT_WREM", 8], ["RT_WCAST", 8], ["RT_WCNT", 2],
        ["RT_WSIGN", 2], ["RT_WDIGITS", 20], ["RT_WTMP", 2],
        ["RT_WWHICH", 2],
    ];
    const emitted = lines.join("\n");
    for (const [name, size] of scratchCells) {
        if (new RegExp(`\\b${name}\\b`).test(emitted)) {
            lines.push(`${name}: DS ${size}`);
        }
    }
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
    for (let round = 0; round < 32; round++) {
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
                /^(BZ|BNZ|BC|BNC|BH|BNH|BV|BNV|BRA)\s+(\S+)$/);
            const addr = addrByLine.get(i + 1);
            const target = m ? result.symbols.get(m[2]) : undefined;
            if (m === null || addr === undefined || target === undefined
                || Math.abs(target - (addr + 2)) <= 255) {
                out.push(line);
                return;
            }
            if (m[1] === "BRA") {
                expanded++;
                out.push(`JMP ${m[2]}`);
            } else {
                const skip = `br_skip_${round}_${expanded++}`;
                out.push(`${inverse[m[1]]} ${skip}`, `JMP ${m[2]}`,
                    `${skip}:`);
            }
        });
        if (expanded === 0) return current;
        current = out;
    }
    return current;
}
