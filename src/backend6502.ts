// Classic 6502 backend (C64/VCS, plus the dead FreeBSD
// branches riding along verbatim until the x86 stage):
// the dispatch table from TokenType to Emitter, the
// classic runtime prelude/epilogue (the prog emitter),
// naked-body emission, literal compilation, the asm
// peephole and the VCS subset check. Imports only
// ./ast.ts; the classic dispatch in cazz.ts is reached
// through the compileNode callback registered by the
// facade, never by importing ../cazz.ts. The zp backend
// imports the table from here for its classic-entry
// generation. See docs/refactor-plan.md, stages 4 and 7.

import {
    S, areTypesEqual, assertChildNumber, bitwiseOperandTypes, bitwiseOutType, bnotOperandType,
    exit, getAsmSignature, getAsmVarName, getFunctionIndex, getLongFromLiteral,
    getNumberFromLiteral, getReturnTypeOfAWord, getWordDefinition, getWordOffsetAndLevel,
    humanReadableType, is6502Target, isArrayLikeType, isDefinitionAlias, isRomArrayType, logError,
    nakedDefinitionOf, numberMask, numericOperandTypes, parseLiteralBigInt, printDescriptorFor,
    printModeOf, promoteNumeric, romArrayTableFor, sizeOfContext, sizeOfContextWithMetadata,
    sizeOfValueType, widthForType,
} from "./ast.ts";
import type {
    Assembly, Context, Target, Token, TokenType, ValueType, VarDefinitionValue, Vocabulary,
} from "./ast.ts";

export type Emitter = {
    prelude?: (token: Token, target: Target) => Assembly;
    childPrelude?: (token: Token, index: number, target: Target) => Assembly | undefined;
    childEpilogue?: (token: Token, index: number, target: Target) => Assembly;
    emit: (token: Token, target: Target) => Assembly;
};

// The classic dispatch, registered once by the facade
// (cazz.ts) at module load. Two emitters (set_arrow and
// record) compile a nested subtree through it, exactly
// where they used to call compile() directly; threading
// it as a parameter would churn every emitter signature,
// the same trade the zp backend's registration makes.
// Unregistered use is a programming error.
export type CompileNode = (vocabulary: Vocabulary, ast: Token, target: Target) => Assembly;

let compileNodeImpl: CompileNode | undefined;

export function setCompileNode(fn: CompileNode) {
    compileNodeImpl = fn;
}

function compileNode(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    if (compileNodeImpl === undefined) throw new Error("compileNode not registered");
    return compileNodeImpl(vocabulary, ast, target);
}

const RET_STACK_CAPACITY = 640 * 1024;
const CTX_STACK_CAPACITY = 640 * 1024;
const MEM_CAPACITY = 640 * 1024;
const NO_PEEPHOLE_OPT_DIRECTIVE = ";no-peephole-opt";

export const CTX_PAGE = 3;

const WORD_ADDRESSING_SCHEME: "STACK" | "FIXED" = "FIXED";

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
export const ZP_EQU_DEFINITIONS = [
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
    // The classic data stack lives in its own page at $C000,
    // growing down from $C0FF (SP16 is the X offset). It used
    // to sit in zero page growing down from $FF, straight
    // through $C5-$F6: keyboard/screen-editor state the
    // KERNAL IRQ rewrites every tick ($F5/$F6 keyboard table
    // pointer at only five words deep, $CC-$CF cursor blink,
    // $C5 last key, $A0-$A2 jiffy, $91 STKEY deeper still),
    // so a live stack slot could change under the program
    // depending on IRQ phase -- dense programs hung
    // intermittently printing a string whose length slot the
    // IRQ had overwritten. $C000-$C0FF is RAM the KERNAL
    // never touches; the heap must stay below $C000 (see
    // the HEAPSTART layout guard).
    "STACKBASE = $C000",
    // Zero page map for the register backend:
    // $70-$7F runtime scratch (above), $80-$81 TOS,
    // $82-$83 NOS, $84-$8F and $92-$93 temporaries R0-R6 ($90-$91
    // skipped: $91 is STKEY, written by the KERNAL IRQ every tick),
    // $94-$9F hot pool R8-R13.
    // $A0-$A2 stay untouched: KERNAL jiffy clock. $A3-$AA are the
    // array-base pointer cache ZPC0-ZPC3 (LICM, see
    // zpLoopBaseCachePlan); $AB-$B1, $B2-$B6, $BD-$BF and
    // $F7-$FA are the parameter-only hot-pool intervals
    // (see zpPoolIntervals).
    "TOS = $0080",
    "NOS = $0082",
    "R0 = $84",
    "R1 = $86",
    "R2 = $88",
    "R3 = $8A",
    "R4 = $8C",
    "R5 = $8E",
    "R6 = $92",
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

// VCS zero-page map: every C64 scratch cell at $70-$7F would
// land on a TIA register, so the runtime scratch moves into
// the holes of the register map ($90-$91 AUX, $A0-$B1 around
// the ZPC cache). STACKBASE/CTX_STACKBASE = $0000 makes the
// classic stacks grow down from the top of the 128-byte RAM
// (SP16/CTX_SP16 initialised to $E7 by the prelude, below the
// hardware stack at $E8-$FF).
export const VCS_ZP_EQU_DEFINITIONS = [
    "AUX = $90",
    "SP16 = $A0",
    "CTX_SP16 = $A1",
    "SAVE_X = $A2",
    "SAVE_Y = $AB",
    "LEN = $AC",
    "HEAPADD = $AE",
    "HEAPTOP = $B0",
    "CURX = $B0",
    "CURY = $B1",
    "CURSOR = $AE",
    "STACKACCESS = $0080",
    "STACKBASE = $0000",
    "TOS = $0080",
    "NOS = $0082",
    "R0 = $84", "R1 = $86", "R2 = $88", "R3 = $8A",
    "R4 = $8C", "R5 = $8E", "R6 = $92",
    "R8 = $94", "R9 = $96", "R10 = $98", "R11 = $9A",
    "R12 = $9C", "R13 = $9E",
    "ZPC0 = $A3", "ZPC1 = $A5", "ZPC2 = $A7", "ZPC3 = $A9",
    "CTX_STACKBASE = $0000",
];

export function zpEquDefinitions(): string[] {
    return S.compileTarget === "vcs" ? VCS_ZP_EQU_DEFINITIONS : ZP_EQU_DEFINITIONS;
}

//const CTX_PAGE = 159; // 9F00 - 9FFF last page of basic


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

// The registered tables as data in the program image: BYTE
// rows after the string table on the 6502 targets, db rows
// in .data on FreeBSD. Emitted once per table however many
// times the declaring expression compiles (duplicated
// function bodies share the one table).
function romArrayTablesAsm(target: Target): Assembly {
    const lines: Assembly = [];
    for (const table of S.romArrayTables.values()) {
        lines.push(`; rom-array table, ${table.bytes.length} byte(s), read-only`);
        if (is6502Target(target)) {
            lines.push(`${table.label}:`);
            for (let i = 0; i < table.bytes.length; i += 32) {
                lines.push(`    BYTE ${table.bytes.slice(i, i + 32).join(",")}`);
            }
        } else {
            for (let i = 0; i < table.bytes.length; i += 32) {
                const chunk = table.bytes.slice(i, i + 32).join(",");
                lines.push(i === 0 ? `${table.label} db ${chunk}` : `    db ${chunk}`);
            }
        }
    }
    return lines;
}

function getAsmPushStringLiteral(str: string, target: Target): Assembly {
    const labelIndex = S.stringTable.length;
    S.stringTable.push(str);
    if (is6502Target(target)) {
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

// Add a field offset past the 6502 indirect-index range to the
// record pointer in AUX, so the (AUX),Y accesses that follow can
// use a small Y. Offsets that fit (with room for the +3 of a
// four-byte field) emit nothing and keep the existing code.
function c64AddFarOffsetToAux(offset: number): Assembly {
    if (offset <= 252) return [];
    return [
        "CLC",
        "LDA AUX",
        `ADC #<${offset}`,
        "STA AUX",
        "LDA AUX + 1",
        `ADC #>${offset}`,
        "STA AUX + 1",
    ];
}

function getAsmForSetWordPointedByTOS(varType: ValueType, offset: number, dereference: "YES" | "NO" | "AUXISONSTACK", target: Target): Assembly {
    if (is6502Target(target)) {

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

        if (offset > 252) {
            getAddress = getAddress.concat(c64AddFarOffsetToAux(offset));
            offset = 0;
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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

function getAsmForGetWordPointedByTOS(varType: ValueType, offset: number, target: Target): Assembly {
    if (is6502Target(target)) {
        const effectiveOffset = offset > 252 ? 0 : offset;
        const addFarOffset = c64AddFarOffsetToAux(offset);
        switch (varType) {
            case "bool":
            case "byte":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",
                    ...addFarOffset,
                    `LDY #${effectiveOffset}`,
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

                    ...addFarOffset,
                    `LDY #${effectiveOffset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    "INY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
            case "long":
            case "string":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    ...addFarOffset,
                    `LDY #${effectiveOffset + 3}`,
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
                if (isArrayLikeType(varType)) {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "STA AUX",
                        "LDA STACKACCESS + 1",
                        "STA AUX + 1",

                        ...addFarOffset,
                        `LDY #${effectiveOffset} + 3`,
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

                        ...addFarOffset,
                        `LDY #${effectiveOffset + 3}`,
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

                    ...addFarOffset,
                    `LDY #${effectiveOffset}`,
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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
    if (is6502Target(target)) {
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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
    if (is6502Target(target)) {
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

function getAsmPutWordAddressOnTOS(valueType: ValueType, caller: Token, callee: Token, offset: number, saveStaticContextOnStack: boolean, target: Target): Assembly {
    if (!is6502Target(target)) {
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

function getAsmForGetWordGlobal(token: Token, varType: ValueType, asmVarName: string, isFunction: boolean, target: Target): Assembly {
    if (is6502Target(target)) {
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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
            case "long":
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
                if (isArrayLikeType(varType)) {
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
    if (is6502Target(target)) {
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

function getAsmForGetWordLocalUsingOffsetAndLevel(valueType: ValueType, caller: Token, callee: Token, isFunction: boolean, offset: number, target: Target): Assembly {

    if (!is6502Target(target)) {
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

function getAsmPrintTopOfStack(type: ValueType, newLine: boolean, target: Target): Assembly {

    if (is6502Target(target)) {
        const newLineAsm = newLine ? ["LDA #13", "JSR EMIT"] : [];

        switch (type) {
            case "number":
                return [
                    "JSR POP16",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "long":
                return [
                    "JSR PRINT_LONG",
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
                // Arrays and structs go through the
                // descriptor interpreter (PRINT_VALUE),
                // never here: reaching this is a compiler
                // bug, not a [...] placeholder.
                console.log(`internal: scalar print of '${humanReadableType(type)}'`);
                exit();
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
            case "long":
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
                console.log(`internal: scalar print of '${humanReadableType(type)}'`);
                exit();
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function printDescriptorAsm(): string[] {
    return S.printDescriptors.flatMap(d => d.lines);
}

function getAsmAddressOfLiteral(context: Context, type: ValueType, target: Target) {
    if (is6502Target(target)) {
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
            case "long":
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
                } else if (isArrayLikeType(type)) {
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

    if (is6502Target(target)) {
        if (WORD_ADDRESSING_SCHEME === "FIXED") {
            const address = varDef.address;
            if (varDef.internalType === "addr" || varDef.internalType === "bool" || varDef.internalType === "byte" || varDef.internalType === "number" || varDef.internalType === "long") {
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

function getAsmCtxToHeap(size: Number, target: Target, label: number): Assembly {
    const strLabel = String(label) + "_@";
    if (is6502Target(target)) {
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

// Classic widening of the cell on top of the stack to a
// Long pair: push a zero cell, then swap it under the value
// so the stack holds [hi = 0 below, lo = value TOS].
function widenCellToLongAsm(): Assembly {
    return [
        "; widen byte/number cell to a Long pair (zero hi below)",
        "LDA #0",
        "STA STACKACCESS",
        "STA STACKACCESS + 1",
        "JSR PUSH16",
        "LDX SP16",
        "LDA STACKBASE + 3,X",
        "STA STACKACCESS",
        "LDA STACKBASE + 4,X",
        "STA STACKACCESS + 1",
        "LDA STACKBASE + 1,X",
        "STA STACKBASE + 3,X",
        "LDA STACKBASE + 2,X",
        "STA STACKBASE + 4,X",
        "LDA STACKACCESS",
        "STA STACKBASE + 1,X",
        "LDA STACKACCESS + 1",
        "STA STACKBASE + 2,X",
    ];
}

// Child epilogue widening a Byte/Number operand to Long
// when the operator works at 32 bit. On FreeBSD the operand
// already travels in a qword: a Byte is zero-extended by
// construction and a Number is truncated modulo 2^32, the
// declared mixed Number/Long rule on that target.
function widenOperandToLongEpilogue(token: Token, childIndex: number, target: Target, widen: boolean): Assembly {
    if (!widen) return [];
    const childType = getReturnTypeOfAWord(token.childs[childIndex]);
    if (childType === "long" || childType === "byte" && target === "freebsd") return [];
    if (is6502Target(target)) return widenCellToLongAsm();
    if (target === "freebsd") {
        return childType === "number"
            ? ["pop rax", "mov eax, eax ; truncate Number operand to Long", "push rax"]
            : [];
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

// FreeBSD result mask at the operator width: Byte wraps
// modulo 256, Long keeps the qword invariant value < 2^32,
// Number is the full 64-bit word.
function freeBsdMaskAsm(outType: ValueType): Assembly {
    if (outType === "byte" || outType === "bool") return ["and rax, 0xff"];
    if (outType === "long") return ["mov eax, eax ; mask Long result to 32 bit"];
    return [];
}

// Classic unsigned 32-bit comparison: both operands are
// Long pairs by now (the epilogues widened Byte/Number),
// right pair on top (lo +1/+2, hi +3/+4), left pair below
// (lo +5/+6, hi +7/+8). Compare byte by byte from the most
// significant, leave one bool cell.
function classicLongComparisonAsm(type: TokenType): Assembly {
    const left = [8, 7, 6, 5];
    const right = [4, 3, 2, 1];
    const asm: Assembly = ["LDX SP16", `; unsigned 32-bit ${type}`];
    const compare = (a: number[], b: number[], lessLabel: string, greaterLabel: string) => {
        for (let i = 0; i < 4; i++) {
            asm.push(`LDA STACKBASE + ${a[i]},X`, `CMP STACKBASE + ${b[i]},X`,
                `BCC ${lessLabel}`, `BNE ${greaterLabel}`);
        }
    };
    if (type === "lt") {
        compare(left, right, "cmp_true@", "cmp_false@");
        asm.push("JMP cmp_false@");
    } else if (type === "lteq") {
        compare(left, right, "cmp_true@", "cmp_false@");
        asm.push("JMP cmp_true@");
    } else if (type === "gt") {
        compare(right, left, "cmp_true@", "cmp_false@");
        asm.push("JMP cmp_false@");
    } else if (type === "gteq") {
        compare(left, right, "cmp_false@", "cmp_true@");
        asm.push("JMP cmp_true@");
    } else { // eq
        for (let i = 0; i < 4; i++) {
            asm.push(`LDA STACKBASE + ${left[i]},X`, `CMP STACKBASE + ${right[i]},X`,
                "BNE cmp_false@");
        }
        asm.push("JMP cmp_true@");
    }
    asm.push(
        "cmp_true@:", "LDA #01", "JMP cmp_store@",
        "cmp_false@:", "LDA #00",
        "cmp_store@:",
        "STA STACKACCESS",
        "LDA #00",
        "STA STACKACCESS + 1",
        "LDX SP16",
        "INX", "INX", "INX", "INX", "INX", "INX", "INX", "INX",
        "STX SP16",
        "JSR PUSH16",
    );
    return asm;
}

function bitwiseClassicAsm(token: Token): Assembly {
    const [type1, type2] = bitwiseOperandTypes(token);
    const outType = bitwiseOutType(token);
    if (token.type === "band" || token.type === "bor" || token.type === "bxor") {
        const op = token.type === "band" ? "AND" : token.type === "bor" ? "ORA" : "EOR";
        if (outType === "long") {
            // Both operands widened to pairs: right lo/hi at
            // +1..+4, left lo/hi at +5..+8, result in left.
            const asm: Assembly = ["LDX SP16", `; ${token.txt} 32-bit, result replaces the deeper pair`];
            for (let i = 0; i < 4; i++) {
                asm.push(`LDA STACKBASE + ${5 + i},X`, `${op} STACKBASE + ${1 + i},X`,
                    `STA STACKBASE + ${5 + i},X`);
            }
            asm.push("INX", "INX", "INX", "INX", "STX SP16");
            return asm;
        }
        return [
            "LDX SP16",
            `; ${token.txt} top two stack values, result replaces the deeper one`,
            "LDA STACKBASE + 3,X",
            `${op} STACKBASE + 1,X`,
            "STA STACKBASE + 3,X",
            ...(outType === "number"
                ? ["LDA STACKBASE + 4,X", `${op} STACKBASE + 2,X`, "STA STACKBASE + 4,X"]
                : ["LDA #0", "STA STACKBASE + 4,X"]),
            "INX",
            "INX",
            "STX SP16",
        ];
    }
    // Shifts: count is the stack top (one cell, or a Long
    // pair), value below it (one cell, or a Long pair when
    // the left operand is Long). A count at or past the
    // width (any count byte above the low one set, or the
    // low byte >= width) yields 0 without looping;
    // otherwise Y counts the single-bit shifts down.
    const width = widthForType(outType) === 64 ? 16 : widthForType(outType);
    const countLong = type2 === "long";
    const valueOffset = countLong ? 5 : 3;
    const valueBytes = outType === "long" ? 4 : 2;
    const shiftAsm: Assembly = [];
    if (token.type === "shl") {
        shiftAsm.push(`ASL STACKBASE + ${valueOffset},X`);
        if (outType !== "byte") {
            for (let i = 1; i < valueBytes; i++) shiftAsm.push(`ROL STACKBASE + ${valueOffset + i},X`);
        }
    } else {
        if (outType === "byte") {
            shiftAsm.push(`LSR STACKBASE + ${valueOffset},X`);
        } else {
            shiftAsm.push(`LSR STACKBASE + ${valueOffset + valueBytes - 1},X`);
            for (let i = valueBytes - 2; i >= 0; i--) shiftAsm.push(`ROR STACKBASE + ${valueOffset + i},X`);
        }
    }
    const zeroAsm: Assembly = ["LDA #0"];
    for (let i = 0; i < valueBytes; i++) zeroAsm.push(`STA STACKBASE + ${valueOffset + i},X`);
    const countCheck: Assembly = [];
    for (const byteOffset of countLong ? [2, 3, 4] : [2]) {
        countCheck.push(`LDA STACKBASE + ${byteOffset},X`, "BNE bit_zero_@");
    }
    return [
        "LDX SP16",
        `; ${token.txt} deeper stack value by the count on top, count >= ${width} yields 0`,
        ...countCheck,
        "LDA STACKBASE + 1,X",
        `CMP #${width}`,
        "BCS bit_zero_@",
        "TAY",
        "BEQ bit_done_@",
        "bit_loop_@:",
        ...shiftAsm,
        "DEY",
        "BNE bit_loop_@",
        "JMP bit_done_@",
        "bit_zero_@:",
        ...zeroAsm,
        "bit_done_@:",
        ...(outType === "byte" ? ["LDA #0", `STA STACKBASE + ${valueOffset + 1},X`] : []),
        ...Array(countLong ? 4 : 2).fill("INX"),
        "STX SP16",
    ];
}

function bitwiseFreeBsdAsm(token: Token): Assembly {
    const outType = bitwiseOutType(token);
    const width = widthForType(outType);
    const maskByte = freeBsdMaskAsm(outType);
    if (token.type === "band" || token.type === "bor" || token.type === "bxor") {
        const op = token.type === "band" ? "and" : token.type === "bor" ? "or" : "xor";
        return ["pop rcx", "pop rax", `${op} rax, rcx`, ...maskByte, "push rax"];
    }
    const op = token.type === "shl" ? "shl" : "shr";
    return [
        "pop rcx",
        "pop rax",
        `cmp rcx, ${width}`,
        "jb .bit_shift_@",
        "xor rax, rax",
        "jmp .bit_done_@",
        ".bit_shift_@:",
        `${op} rax, cl`,
        ...maskByte,
        ".bit_done_@:",
        "push rax",
    ];
}

// The single asm token of a naked definition body, validated
// by setFunctionDefinition when the definition was registered.
function nakedAsmToken(definitionToken: Token): Token {
    const refBlock = definitionToken.childs[0];
    return refBlock.childs.find(child => child.type === "asm")!;
}

function getFunctionName(n: number): string {
    return "CALL_" + n;
}

function getAfterFunctionName(n: number): string {
    return "AFTER_" + n;
}

function bitwiseEmitter(): Emitter {
    return {
        childEpilogue: (token, childIndex, target) =>
        widenOperandToLongEpilogue(token, childIndex, target,
            token.type !== "shl" && token.type !== "shr" && bitwiseOutType(token) === "long"),
        emit: (token, target) => {
        if (is6502Target(target)) return bitwiseClassicAsm(token);
        if (target === "freebsd") return bitwiseFreeBsdAsm(token);
        console.log(`target system '${target}' unknown`);
        exit();
    },
    };
}

function incDecEmitter(delta: 1 | -1): Emitter {
    const name = delta > 0 ? "INC" : "DEC";

    // One in-place step on a fixed/global address through
    // size bytes. Inc carries with the INC/BNE chain and
    // touches no register; dec borrows through the
    // accumulator with SEC/SBC, the carry flag carrying the
    // borrow from byte to byte.
    const chain = (base: string, size: number): Assembly => {
        const at = (k: number) => k === 0 ? base : `${base} + ${k}`;
        if (size === 1) return [`${delta > 0 ? "INC" : "DEC"} ${base}`];
        if (delta < 0) {
            const ret: Assembly = ["SEC"];
            for (let k = 0; k < size; k++) {
                ret.push(`LDA ${at(k)}`, `SBC #${k === 0 ? 1 : 0}`, `STA ${at(k)}`);
            }
            return ret;
        }
        const ret: Assembly = [];
        for (let k = 0; k < size - 1; k++) {
            ret.push(`INC ${at(k)}`, "BNE not_carry_@");
        }
        ret.push(`INC ${at(size - 1)}`, "not_carry_@:");
        return ret;
    };

    return {
        childPrelude: () => { return undefined }, // no child generation asm
        emit: (token, target) => {
        assertChildNumber(token, 1);
        const child = token.childs[0]
        const varName = child.txt;
        const varDef = getWordDefinition(token.context, varName);
        if (varDef === undefined) {
            logError(child.loc, `${name} generateAsm cannot find declaration for '${varName}', compiler error`);
            exit();
        }
        if (varDef.type === "function") {
            logError(child.loc, `Cannot ${delta > 0 ? "increment" : "decrement"} a function '${varName}', compiler error`);
            exit();
        }
        if (varDef.type === "struct") {
            logError(child.loc, `Cannot ${delta > 0 ? "increment" : "decrement"} a struct '${varName}', compiler error`);
            exit();
        }

        const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
        if (is6502Target(target)) {
            if (WORD_ADDRESSING_SCHEME === "FIXED") {
                const size = varDef.internalType === "byte" ? 1
                    : varDef.internalType === "long" ? 4 : 2;
                return chain(`${varDef.address}`, size);
            }


            if (varDef.global) {
                const size = varDef.internalType === "byte" ? 1
                    : varDef.internalType === "long" ? 4 : 2;
                return chain(getAsmVarName(child), size);
            }

            // LOCAL CONTEXT
            const ret: Assembly = [];
            ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));

            if (varDef.internalType === "byte") {
                ret.push(...[
                    "JSR POP16",
                    "LDY #0",
                    delta > 0 ? "CLC" : "SEC",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #1" : "SBC #1",
                    "STA (STACKACCESS),Y",
                ]);
            } else if (varDef.internalType === "long") {
                ret.push(...[
                    "JSR POP16",
                    "LDY #0",
                    delta > 0 ? "CLC" : "SEC",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #1" : "SBC #1",
                    "STA (STACKACCESS),Y",
                    "INY",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #0" : "SBC #0",
                    "STA (STACKACCESS),Y",
                    "INY",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #0" : "SBC #0",
                    "STA (STACKACCESS),Y",
                    "INY",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #0" : "SBC #0",
                    "STA (STACKACCESS),Y"
                ]);
            } else {
                ret.push(...[
                    "JSR POP16",
                    "LDY #0",
                    delta > 0 ? "CLC" : "SEC",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #1" : "SBC #1",
                    "STA (STACKACCESS),Y",
                    "INY",
                    "LDA (STACKACCESS),Y",
                    delta > 0 ? "ADC #0" : "SBC #0",
                    "STA (STACKACCESS),Y"
                ]);
            }
            return ret;
        }
        if (target === "freebsd") {
            if (varDef.global) {
                const asmVarName = getAsmVarName(child);
                if (varDef.internalType === "long") return [
                    `mov eax, [${asmVarName}]`,
                    delta > 0 ? "inc eax" : "dec eax",
                    `mov [${asmVarName}], rax`,
                ];
                return [
                    `${delta > 0 ? "add" : "sub"} qword [${asmVarName}], 1`,
                ];
            }

            // LOCAL CONTEXT

            if (offset === undefined) {
                logError(token.loc, `${name} generateAsm can't compute the offset of '${varName}' onto the stack, compiler error`);
                exit();
            }
            if (varDef.internalType === "long") return [
                "mov rax, [ctx_stack_rsp]",
                `add rax, ${offset}`,
                "mov ecx, [rax]",
                delta > 0 ? "inc ecx" : "dec ecx",
                "mov [rax], rcx",
            ];
            return [
                "mov rax, [ctx_stack_rsp]",
                `add rax, ${offset}`,
                `${delta > 0 ? "add" : "sub"} qword [rax], 1`,
            ];

        }
        console.log(`target system '${target}' unknown`);
        exit();
    },
    };
}

export const emitters6502: Record<TokenType, Emitter> = {
    "literal": {
        emit: () => [],
    },
    "__prin": {
        childPrelude: (_token, childIndex, _target) =>
            childIndex === 1 ? undefined : [],
        emit: (token, target) => {
            const valueType = getReturnTypeOfAWord(token.childs[0]);
            const mode = printModeOf(token);
            const newLine = mode >= 2;
            if (valueType === "void" || valueType === "record") {
                logError(token.loc, `printing '${humanReadableType(valueType)}' is not implemented`);
                exit();
            }
            if (typeof valueType === "string" || valueType[0] === "word") {
                return getAsmPrintTopOfStack(valueType, newLine, target);
            }
            if (valueType[0] === "addr") {
                logError(token.loc, `'${token.txt}' is an address, can't print address yet`);
                exit();
            }
            // Array or struct: the value is already on the
            // data stack (address+length pair, or record
            // address). Hand it to the recursive
            // PRINT_VALUE interpreter with a static
            // descriptor for exactly this type; the JSR
            // is what roots the naked interpreter body,
            // so scalar-only programs carry none of it.
            const descriptor = printDescriptorFor(token.context!, valueType, target);
            if (is6502Target(target)) {
                return [
                    `; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                    "LDA #0",
                    "STA PV_INDENT",
                    `LDA #${mode}`,
                    "STA PV_MODE",
                    `LDA #<${descriptor}`,
                    "STA PV_DESC",
                    `LDA #>${descriptor}`,
                    "STA PV_DESC+1",
                    "JSR PRINT_VALUE",
                    ...(newLine ? ["LDA #13", "JSR EMIT"] : []),
                ];
            }
            if (target === "freebsd") {
                return [
                    `; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                    `mov rdi, ${descriptor}`,
                    `mov rsi, ${mode}`,
                    "xor rdx, rdx",
                    "call print_value",
                    ...(newLine ? ["call print_lf"] : []),
                ];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "emit": {
        emit: (_token, target) => {
            if (is6502Target(target)) {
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
    },
    "plus": {
        childPrelude: (token, n, target) => {
            if (is6502Target(target)) {
                // The literal-left immediate form is a
                // 16-bit form: a Long sum generates both
                // operands and widens them to pairs.
                if (n === 0 && token.childs[0].type === "literal"
                    && promoteNumeric(...numericOperandTypes(token, true)) !== "long") {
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
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                promoteNumeric(...numericOperandTypes(token, true)) === "long"),
        emit: (token, target) => {
            console.assert(token.childs.length === 2, "The childs of a plus operand should be 2, compiler error");
            const type1 = getReturnTypeOfAWord(token.childs[0]);
            const type2 = getReturnTypeOfAWord(token.childs[1]);

            if (is6502Target(target)) {
                if (promoteNumeric(type1, type2) === "long") {
                    return ["JSR ADD32"];
                }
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
                    ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                    "push rax",
                ]
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "minus": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                promoteNumeric(...numericOperandTypes(token, true)) === "long"),
        emit: (token, target) => {
            if (is6502Target(target)) {
                if (getReturnTypeOfAWord(token) === "long") {
                    return ["JSR SUB32"];
                }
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
                    ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                    "push rax"
                ];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "mult": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                getReturnTypeOfAWord(token) === "long"),
        emit: (token, target) => {
            if (is6502Target(target)) {
                return getReturnTypeOfAWord(token) === "long" ? ["JSR MUL32"] : ["JSR MUL16"];
            }
            if (target === "freebsd") {
                return [
                    "pop rbx",
                    "pop rax",
                    "mul rbx",
                    ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                    "push rax"
                ];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "div": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                getReturnTypeOfAWord(token) === "long"),
        emit: (token, target) => {
            if (is6502Target(target)) {
                assertChildNumber(token, 2);
                // The power-of-two shift form below is a
                // 16-bit form: a Long quotient divides
                // through DIV32 whatever the divisor is.
                if (getReturnTypeOfAWord(token) === "long") return ["JSR DIV32"];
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
                    ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                    "push rax"
                ]
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "mod": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                getReturnTypeOfAWord(token) === "long"),
        emit: (token, target) => {
            if (is6502Target(target)) {
                return getReturnTypeOfAWord(token) === "long" ? ["JSR MOD32"] : ["JSR MOD16"];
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
                    ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                    "push rax",
                ];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "not": {
        emit: (token, target) => {
            const valueType = getReturnTypeOfAWord(token.childs[0]);
            if (is6502Target(target)) {
                if (valueType === "long") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "EOR #$FF",
                        "STA STACKBASE + 1,X",
                        "LDA STACKBASE + 2,X",
                        "EOR #$FF",
                        "STA STACKBASE + 2,X",
                        "LDA STACKBASE + 3,X",
                        "EOR #$FF",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 4,X",
                        "EOR #$FF",
                        "STA STACKBASE + 4,X",
                        // ~x + 2 is 1 - x modulo 2^32
                        "LDA #0",
                        "STA STACKACCESS",
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        "LDA #2",
                        "STA STACKACCESS",
                        "LDA #0",
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        "JSR ADD32",
                    ]
                } else if (valueType === "number") {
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
                if (valueType === "number" || valueType === "byte" || valueType === "bool" || valueType === "long") {
                    return [
                        "pop rax",
                        "xor rax, 0xFFFFFFFFFFFFFFFF",
                        "inc rax",
                        "inc rax",
                        // ! is 1 - x at the operand width
                        ...freeBsdMaskAsm(valueType),
                        "push rax"
                    ]
                } else {
                    logError(token.loc, `'not' operator is not implemented for ${humanReadableType(valueType)}`);
                    exit();
                }
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "band": bitwiseEmitter(),
    "bor": bitwiseEmitter(),
    "bxor": bitwiseEmitter(),
    "shl": bitwiseEmitter(),
    "shr": bitwiseEmitter(),
    "bnot": {
        emit: (token, target) => {
            const outType = bnotOperandType(token);
            if (is6502Target(target)) {
                return [
                    "LDX SP16",
                    "; bnot stack top at the operand width",
                    "LDA STACKBASE + 1,X",
                    "EOR #$FF",
                    "STA STACKBASE + 1,X",
                    ...(outType === "long"
                        ? ["LDA STACKBASE + 2,X", "EOR #$FF", "STA STACKBASE + 2,X",
                            "LDA STACKBASE + 3,X", "EOR #$FF", "STA STACKBASE + 3,X",
                            "LDA STACKBASE + 4,X", "EOR #$FF", "STA STACKBASE + 4,X"]
                        : outType === "number"
                            ? ["LDA STACKBASE + 2,X", "EOR #$FF", "STA STACKBASE + 2,X"]
                            : ["LDA #0", "STA STACKBASE + 2,X"]),
                ];
            }
            if (target === "freebsd") {
                return [
                    "pop rax",
                    "not rax",
                    ...freeBsdMaskAsm(outType),
                    "push rax",
                ];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "lt": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                numericOperandTypes(token).includes("long")),
        emit: (token, target) => {
            const type1 = getReturnTypeOfAWord(token.childs[0]);
            const type2 = getReturnTypeOfAWord(token.childs[1]);
            if (is6502Target(target)) {
                if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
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
        },
    },
    "lteq": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                numericOperandTypes(token).includes("long")),
        emit: (token, target) => {
            const type1 = getReturnTypeOfAWord(token.childs[0]);
            const type2 = getReturnTypeOfAWord(token.childs[1]);
            if (is6502Target(target)) {
                if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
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
        },
    },
    "eq": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                numericOperandTypes(token).includes("long")),
        childPrelude: (token, n, target) => {
            if (is6502Target(target)) {
                if (n === 0 && token.childs[0].type === "literal"
                    && !numericOperandTypes(token).includes("long")) return undefined
                return [];
            }
            if (target === "freebsd") {
                return [];
            }
            console.log(`target system '${target}' unknown`);
            exit();

        },
        emit: (token, target) => {
            const type1 = getReturnTypeOfAWord(token.childs[0]);
            const isChild1Literal = token.childs[0].type === "literal";
            const type2 = getReturnTypeOfAWord(token.childs[1]);
            if (is6502Target(target)) {
                if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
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

        },
    },
    "gt": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                numericOperandTypes(token).includes("long")),
        emit: (token, target) => {
            if (is6502Target(target)) {
                if (numericOperandTypes(token).includes("long")) return classicLongComparisonAsm(token.type);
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
        },
    },
    "gteq": {
        childEpilogue: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                numericOperandTypes(token).includes("long")),
        emit: (token, target) => {
            const type1 = getReturnTypeOfAWord(token.childs[0]);
            const type2 = getReturnTypeOfAWord(token.childs[1]);
            if (is6502Target(target)) {
                if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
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
        },
    },
    "and": {
        childPrelude: (_ast, n, target) => {
            if (n !== 1) return [];
            if (is6502Target(target)) return [
                "JSR POP16",
                "LDA STACKACCESS",
                "BNE eval_right@",
                "LDA #0",
                "STA STACKACCESS",
                "LDA #00",
                "STA STACKACCESS + 1",
                "JSR PUSH16",
                "JMP end@",
                "eval_right@:",
            ];
            if (target === "freebsd") return [
                "pop rax",
                "cmp rax, 0",
                "jne eval_right@",
                "push 0",
                "jmp end@",
                "eval_right@:",
            ];
            console.log(`target system '${target}' unknown`);
            exit();
        },
        emit: (_token, target) => {
            if (is6502Target(target)) return [
                "JSR POP16",
                "LDA STACKACCESS",
                "BEQ zero@",
                "LDA #1",
                "JMP result@",
                "zero@:",
                "LDA #0",
                "result@:",
                "STA STACKACCESS",
                "LDA #00",
                "STA STACKACCESS + 1",
                "JSR PUSH16",
                "end@:",
            ];
            if (target === "freebsd") return [
                "pop rax",
                "cmp rax, 0",
                "je zero@",
                "push 1",
                "jmp result@",
                "zero@:",
                "push 0",
                "result@:",
                "end@:",
            ];
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "or": {
        childPrelude: (_ast, n, target) => {
            if (n !== 1) return [];
            if (is6502Target(target)) return [
                "JSR POP16",
                "LDA STACKACCESS",
                "BEQ eval_right@",
                "LDA #1",
                "STA STACKACCESS",
                "LDA #00",
                "STA STACKACCESS + 1",
                "JSR PUSH16",
                "JMP end@",
                "eval_right@:",
            ];
            if (target === "freebsd") return [
                "pop rax",
                "cmp rax, 0",
                "je eval_right@",
                "push 1",
                "jmp end@",
                "eval_right@:",
            ];
            console.log(`target system '${target}' unknown`);
            exit();
        },
        emit: (_token, target) => {
            if (is6502Target(target)) return [
                "JSR POP16",
                "LDA STACKACCESS",
                "BEQ zero@",
                "LDA #1",
                "JMP result@",
                "zero@:",
                "LDA #0",
                "result@:",
                "STA STACKACCESS",
                "LDA #00",
                "STA STACKACCESS + 1",
                "JSR PUSH16",
                "end@:",
            ];
            if (target === "freebsd") return [
                "pop rax",
                "cmp rax, 0",
                "je zero@",
                "push 1",
                "jmp result@",
                "zero@:",
                "push 0",
                "result@:",
                "end@:",
            ];
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "if": {
        childPrelude: (_ast, n, target) => {
            if (is6502Target(target)) {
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
        emit: (_token) => [
            "endblock@:"
        ],
    },
    "either": {
        childPrelude: (_ast, n, target) => {
            if (is6502Target(target)) {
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
        emit: (_token) => [
            "endblock@:",
        ],
    },
    "open_brackets": {
        emit: (_token) => [],
    },
    "open_ref_brackets": {
        emit: (_token) => [],
    },
    "open_lit_brackets": {
        emit: (_token) => [],
    },
    "close_brackets": {
        emit: (_token) => [],
    },
    "group": {
        emit: (_token) => [],
    },
    "block": {
        emit: (token, target) => {
            if (token.context === undefined) {
                logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                exit();
            }
            if (WORD_ADDRESSING_SCHEME === "FIXED") return [];

            if (token.context.parent === undefined) return []; // the global context

            let sizeToRelease = sizeOfContextWithMetadata(token.context, target);
            if (sizeToRelease === 0) return ["; no stack memory to release"];
            if (is6502Target(target)) {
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
        prelude: (token, target) => {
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

            if (is6502Target(target)) {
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
    },
    "ref_block": {
        prelude: (token, target) => {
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

            if (is6502Target(target)) {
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
        emit: (token, target) => {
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

            if (is6502Target(target)) {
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
    },
    "array_block": {
        prelude: (token, target) => {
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
            if (is6502Target(target)) {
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
        childPrelude: (ast, childIndex, target) => {
            if (is6502Target(target)) {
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
        childEpilogue: (ast: Token, childIndex: number, target: Target) => {
            const child = ast.childs[childIndex];
            const elementType = getReturnTypeOfAWord(child);
            const size = sizeOfValueType(child.context!, elementType, target, true, 1);
            if (is6502Target(target)) {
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
        emit: () => [],
    },
    "word_block": {
        prelude: (_token, _target) => {
            console.log(`Using array of words is only available in simulation mode`);
            exit();
        },
        childEpilogue: (_token, _childIndex, _target) => {
            console.log(`Using array of words is only available in simulation mode`);
            exit();
        },
        emit: (_token, _target) => {
            console.log(`Using array of words is only available in simulation mode`);
            exit();
        },
    },
    "set_word": {
        emit: (token, target) => {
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
    },
    "lit_word": {
        emit: (token, target) => {
            if (!is6502Target(target)) {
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
    },
    "word": {
        emit: (token, target) => {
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

            // Naked call: the arguments have already been
            // compiled as children (classic data stack),
            // and the call itself is a plain jump to the
            // label. No prologue, no parameter copies, no
            // result handling: the body owns its convention.
            if (varDef.type === "function" && varDef.naked) {
                if (is6502Target(target)) return [`JSR ${varName}`];
                if (target === "freebsd") return [`call ${varName}`];
                console.log(`target system '${target}' unknown`);
                exit();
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
    },
    "while": {
        childPrelude: (_ast, n, target) => {
            if (is6502Target(target)) {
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
        emit: (_token, target) => {
            if (is6502Target(target)) {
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
        },
    },
    "foreach": {
        // Code generation is intercepted in compile() by
        // compileForeach(), which needs to compile the body
        // child itself between the scan test and the advance.
        emit: (token, target) => {
            logError(token.loc, `foreach is not implemented for target '${target}' yet`);
            exit();
        },
    },
    "poke": {
        emit: (_token) => [
            "JSR POP16",
            "LDY STACKACCESS",
            "JSR POP16",
            "TYA",
            "LDY #0",
            "STA (STACKACCESS),Y"
        ],
    },
    "peek": {
        emit: (_token, target) => {
            if (is6502Target(target)) {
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
        },
    },
    "cast_byte": {
        emit: (token, target) => {
            // The byte value is the low byte zero-extended:
            // clear what sits above it, so a following !n
            // or print sees 44 for 300 !<, not 300.
            if (is6502Target(target)) {
                if (getReturnTypeOfAWord(token.childs[0]) === "long") {
                    // Drop the hi cell, keep the low byte
                    // of the lo cell zero-extended.
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA #0",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                }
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
    },
    "cast_number": {
        emit: (token, target) => {
            // Byte/Bool already travel zero-extended in
            // their cell/qword. A Long drops its hi cell
            // on the C64 (truncation to 16 bit); on
            // FreeBSD the qword invariant makes it the
            // identity at 64-bit Number width.
            if (is6502Target(target) && getReturnTypeOfAWord(token.childs[0]) === "long") {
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
            }
            return [];
        },
    },
    "cast_string": {
        emit: (token, target) => {
            assertChildNumber(token, 1);
            const valueType = getReturnTypeOfAWord(token.childs[0]);
            if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return [];
            if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                exit();
            }
            if (is6502Target(target)) {
                if (valueType === "long") {
                    return [
                        "JSR NUM2STR32",
                    ]
                }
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
                if (valueType === "long") {
                    logError(token.loc, `'${token.txt}' of a Long is not implemented on FreeBSD yet`);
                    exit();
                }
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
    },
    "cast_word": {
        emit: (token, target) => {
            assertChildNumber(token, 1);
            const valueType = getReturnTypeOfAWord(token.childs[0]);
            if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return [];
            if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                exit();
            }
            if (is6502Target(target)) {
                if (valueType === "long") {
                    return [
                        "JSR NUM2STR32",
                    ]
                }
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
                if (valueType === "long") {
                    logError(token.loc, `'${token.txt}' of a Long is not implemented on FreeBSD yet`);
                    exit();
                }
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
    },
    "cast_bool": {
        emit: (token, target) => {
            if (is6502Target(target) && getReturnTypeOfAWord(token.childs[0]) === "long") {
                // OR the four bytes into one bool cell.
                return [
                    "LDX SP16",
                    "LDA STACKBASE + 1,X",
                    "ORA STACKBASE + 2,X",
                    "ORA STACKBASE + 3,X",
                    "ORA STACKBASE + 4,X",
                    "BEQ bool_false@",
                    "LDA #01",
                    "JMP bool_store@",
                    "bool_false@:",
                    "LDA #00",
                    "bool_store@:",
                    "STA STACKBASE + 3,X",
                    "LDA #00",
                    "STA STACKBASE + 4,X",
                    "INX",
                    "INX",
                    "STX SP16",
                ];
            }
            if (target === "freebsd" && getReturnTypeOfAWord(token.childs[0]) === "long") {
                return [
                    "pop rax",
                    "test rax, rax",
                    "setne al",
                    "movzx rax, al",
                    "push rax",
                ];
            }
            return [];
        },
    },
    "cast_long": {
        emit: (token, target) => {
            const type = getReturnTypeOfAWord(token.childs[0]);
            if (type === "long") return [];
            if (is6502Target(target)) return widenCellToLongAsm();
            if (target === "freebsd") {
                // Truncate a 64-bit Number modulo 2^32;
                // Byte/Bool are already zero-extended.
                return ["pop rax", "mov eax, eax", "push rax"];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "number": {
        emit: _token => {
            return []
        },
    },
    "word_type": {
        emit: _token => {
            return []
        },
    },
    "string": {
        emit: () => [],
    },
    "byte": {
        emit: () => [],
    },
    "bool": {
        emit: () => [],
    },
    "long": {
        emit: () => [],
    },
    "addr": {
        childPrelude: (token) => {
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
        emit: (token, target) => {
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
    },
    "str_join": {
        emit: (_token, target) => {
            if (is6502Target(target)) {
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
    },
    "lenght": {
        emit: (_token, target) => {
            if (is6502Target(target)) {
                return ["JSR POP16"];
            }
            if (target === "freebsd") {
                return ["pop rax"];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "prog": {
        emit: (token, target) => {
            if (is6502Target(target)) {
                const lib = [
                    "END_PRG:",
                    "JMP END_PRG",
                    // The runtime routines themselves are
                    // naked definitions in lib/runtime.cazz,
                    // prepended to every C64 program and
                    // emitted only when the generated code
                    // calls them (see nakedBodiesAsm). What
                    // stays fixed here is the idle loop the
                    // program ends in and the per-program
                    // zero-page spill slots the zp codegen
                    // allocated. Zero-page EQU definitions
                    // live in the prelude
                    // (ZP_EQU_DEFINITIONS), before first use.
                ];

                const literalStrings = S.stringTable.map((str, index) => {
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
                if (target !== "vcs" && token.context !== undefined) {
                    for (let i = 0; i < Object.entries(token.context.varsDefinition).length; i++) {
                        const [name, varDef] = Object.entries(token.context.varsDefinition)[i];
                        if (isDefinitionAlias(token.context, name)) continue;
                        if (varDef.simOnly) continue;
                        if (varDef.type === "function") {
                            // A naked function has no address
                            // slot: its name is the label.
                            if (varDef.naked) continue;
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
                if (S.zpRegistersEnabled) {
                    for (const entry of S.zpStaticArrays) {
                        if (entry.rom) continue;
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

                const heap = target === "vcs" ? [
                    // No heap on the VCS: BSS spill/static
                    // storage lives at $D2-$DD, the classic
                    // data stack grows down from $E7, the
                    // hardware stack owns $E8-$FF.
                    "BSSEND:",
                    "IF BSSEND > $DE",
                    "ECHO \"Cazzillo VCS: BSS spill/static storage exceeds $D2-$DD (128-byte RAM); reduce variables or static data\"",
                    "ERR",
                    "ENDIF",
                    "HEAPSTART:",
                ] : [
                    "HEAPSTART:",
                    // The static layout (code, runtime,
                    // strings, variables, static arrays)
                    // must end by $C000: the classic data
                    // stack page sits at $C000-$C0FF (see
                    // STACKBASE), and past $D000 lie the
                    // I/O area and the KERNAL ROM, which
                    // stay mapped. The heap starts here
                    // and must likewise stay below $C000;
                    // that runtime bound is not checked.
                    "IF HEAPSTART > $C000",
                    "ECHO \"Cazzillo: static layout reaches the $C000 data-stack page; reduce code or static data\"",
                    "ERR",
                    "ENDIF",
                ]

                // Live naked bodies (the runtime routines
                // from lib/runtime.cazz and any user naked
                // definition) sit after END_PRG; unreached
                // ones emit nothing at all (see
                // nakedBodiesAsm).
                // BSS: spill slots, variable slots and
                // static array regions are uninitialized
                // storage (every one is written by its
                // declaration/assignment before any read;
                // sized static arrays zero-fill and
                // literal ones copy their init image at
                // assignment), so they live in a dasm
                // uninitialized segment and cost no bytes
                // in the .prg image. The heap starts
                // after them, layout and the $C000 guard
                // unchanged; BSS contents at load are
                // undefined RAM, like the arena.
                const bss = [
                    "BSSSTART:",
                    "SEG.U BSS",
                    target === "vcs" ? "ORG $D2" : "ORG BSSSTART",
                    ...S.zpSpillSlotDefinitions,
                    ...vars,
                    ...staticData,
                    ...heap,
                    "SEG CODE",
                ];
                const vectors = target === "vcs" ? [
                    "IF BSSSTART > $FFFA",
                    "ECHO \"Cazzillo VCS: code and data exceed the 4 KB ROM ($F000-$FFF9)\"",
                    "ERR",
                    "ENDIF",
                    "ORG $FFFA",
                    "WORD RESET",
                    "WORD RESET",
                    "WORD RESET",
                ] : [];
                return lib.concat(nakedBodiesAsm(token, target))
                    .concat(literalStrings).concat(romArrayTablesAsm(target))
                    .concat(staticInit)
                    .concat(printDescriptorAsm())
                    .concat(bss).concat(vectors);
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
                // Recursive print interpreter, emitted
                // only when a composite print registered
                // a descriptor. print_value is the entry
                // the print site calls with the value on
                // the stack (record address, or length
                // below address for an array pair), rdi
                // descriptor, rsi mode, rdx indent; it
                // pops the value into rcx/r8 and tail
                // jumps to print_value_rec, which is the
                // recursive core with that register
                // convention. Descriptor layout matches
                // printDescriptorFor: kind byte, array
                // elemSize/flags bytes then dq elemDesc
                // at +3, struct dq count at +1 then
                // 32-byte field entries at +9 (label,
                // labelLen, offset, fieldDesc).
                const printValueAsm = S.printDescriptors.length === 0 ? [] : [
                    "print_value:",
                    "pop r11",
                    "cmp byte [rdi], 5",
                    "jne .single",
                    "pop rcx",
                    "pop r8",
                    "jmp .go",
                    ".single:",
                    "pop rcx",
                    "xor r8, r8",
                    ".go:",
                    "push r11",
                    "jmp print_value_rec",
                    "print_value_rec:",
                    "push rbx",
                    "push r12",
                    "push r13",
                    "push r14",
                    "push r15",
                    "sub rsp, 48",
                    "mov rbx, rdi",
                    "mov r12, rsi",
                    "mov r13, rdx",
                    "mov r14, rcx",
                    "mov r15, r8",
                    "movzx rax, byte [rbx]",
                    "cmp rax, 5",
                    "je .array",
                    "cmp rax, 6",
                    "je .struct",
                    "cmp rax, 1",
                    "je .bool",
                    "cmp rax, 4",
                    "je .string",
                    "cmp rax, 8",
                    "je .string",
                    "mov rax, r14",
                    "call print_uint",
                    "jmp .ret",
                    ".bool:",
                    "mov rcx, 'N'",
                    "cmp r14, 0",
                    "je .bool_emit",
                    "mov rcx, 'Y'",
                    ".bool_emit:",
                    "call emit",
                    "jmp .ret",
                    ".string:",
                    "mov rsi, r14",
                    "mov rdx, r15",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    "jmp .ret",
                    ".array:",
                    "mov qword [rsp], 0",
                    "mov qword [rsp+8], 1",
                    "mov qword [rsp+16], 0",
                    "cmp r12, 2",
                    "jb .array_open",
                    "test byte [rbx+2], 1",
                    "jz .array_open",
                    "mov qword [rsp+16], 1",
                    "jmp .array_loop",
                    ".array_open:",
                    "mov rcx, '['",
                    "call emit",
                    ".array_loop:",
                    "mov rax, [rsp]",
                    "cmp rax, r15",
                    "jae .array_done",
                    "cmp qword [rsp+8], 0",
                    "jne .array_no_sep",
                    "cmp qword [rsp+16], 0",
                    "je .array_space",
                    "mov rcx, 10",
                    "call emit",
                    "test byte [rbx+2], 2",
                    "jz .array_no_sep",
                    "mov rcx, 10",
                    "call emit",
                    "jmp .array_no_sep",
                    ".array_space:",
                    "mov rcx, ' '",
                    "call emit",
                    ".array_no_sep:",
                    "mov qword [rsp+8], 0",
                    "movzx rax, byte [rbx+1]",
                    "imul rax, [rsp]",
                    "add rax, r14",
                    "mov rdi, [rbx+3]",
                    "call .load_slot",
                    "mov rsi, r12",
                    "mov rdx, r13",
                    "call print_value_rec",
                    "inc qword [rsp]",
                    "jmp .array_loop",
                    ".array_done:",
                    "cmp qword [rsp+16], 0",
                    "jne .ret",
                    "mov rcx, ']'",
                    "call emit",
                    "jmp .ret",
                    ".struct:",
                    "mov qword [rsp], 0",
                    "mov qword [rsp+8], 1",
                    "mov qword [rsp+16], 0",
                    "cmp r12, 2",
                    "jb .struct_open",
                    "mov qword [rsp+16], 1",
                    "jmp .struct_loop",
                    ".struct_open:",
                    "mov rcx, '['",
                    "call emit",
                    ".struct_loop:",
                    "mov rax, [rsp]",
                    "cmp rax, [rbx+1]",
                    "jae .struct_done",
                    "cmp qword [rsp+8], 0",
                    "jne .struct_no_sep",
                    "cmp qword [rsp+16], 0",
                    "je .struct_space",
                    "mov rcx, 10",
                    "call emit",
                    "jmp .struct_no_sep",
                    ".struct_space:",
                    "mov rcx, ' '",
                    "call emit",
                    ".struct_no_sep:",
                    "mov qword [rsp+8], 0",
                    "mov rax, [rsp]",
                    "shl rax, 5",
                    "lea rax, [rbx+rax+9]",
                    "mov [rsp+24], rax",
                    "mov rax, [rax+24]",
                    "mov [rsp+32], rax",
                    "mov qword [rsp+40], 0",
                    "movzx rax, byte [rax]",
                    "cmp rax, 6",
                    "je .struct_composite",
                    "cmp rax, 5",
                    "jne .struct_format",
                    "mov rax, [rsp+32]",
                    "test byte [rax+2], 1",
                    "jz .struct_format",
                    ".struct_composite:",
                    "mov qword [rsp+40], 1",
                    ".struct_format:",
                    "cmp qword [rsp+16], 0",
                    "je .struct_compact",
                    "cmp qword [rsp+40], 0",
                    "jne .struct_vert_composite",
                    "call .emit_indent",
                    "test r12, 1",
                    "jnz .struct_value",
                    "call .print_label",
                    "mov rcx, ':'",
                    "call emit",
                    "mov rcx, ' '",
                    "call emit",
                    "jmp .struct_value",
                    ".struct_vert_composite:",
                    "test r12, 1",
                    "jnz .struct_value",
                    "call .emit_indent",
                    "call .print_label",
                    "mov rcx, ':'",
                    "call emit",
                    "mov rcx, 10",
                    "call emit",
                    "jmp .struct_value",
                    ".struct_compact:",
                    "test r12, 1",
                    "jnz .struct_value",
                    "call .print_label",
                    "mov rcx, ' '",
                    "call emit",
                    ".struct_value:",
                    "mov rax, [rsp+24]",
                    "mov rax, [rax+16]",
                    "add rax, r14",
                    "mov rdi, [rsp+32]",
                    "call .load_slot",
                    "mov rsi, r12",
                    "mov rdx, r13",
                    "cmp qword [rsp+16], 0",
                    "je .struct_recurse",
                    "inc rdx",
                    ".struct_recurse:",
                    "call print_value_rec",
                    "inc qword [rsp]",
                    "jmp .struct_loop",
                    ".struct_done:",
                    "cmp qword [rsp+16], 0",
                    "jne .ret",
                    "mov rcx, ']'",
                    "call emit",
                    ".ret:",
                    "add rsp, 48",
                    "pop r15",
                    "pop r14",
                    "pop r13",
                    "pop r12",
                    "pop rbx",
                    "ret",
                    ".emit_indent:",
                    "mov rax, r13",
                    "test rax, rax",
                    "jz .indent_done",
                    ".indent_loop:",
                    "mov rcx, ' '",
                    "call emit",
                    "mov rcx, ' '",
                    "call emit",
                    "dec rax",
                    "jnz .indent_loop",
                    ".indent_done:",
                    "ret",
                    ".print_label:",
                    "mov rax, [rsp+32]",
                    "mov rsi, [rax]",
                    "mov rdx, [rax+8]",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    "ret",
                    ".load_slot:",
                    "movzx r9, byte [rdi]",
                    "cmp r9, 1",
                    "jbe .load_byte",
                    "cmp r9, 4",
                    "je .load_pair",
                    "cmp r9, 5",
                    "je .load_pair",
                    "cmp r9, 8",
                    "je .load_pair",
                    "mov rcx, [rax]",
                    "xor r8, r8",
                    "ret",
                    ".load_byte:",
                    "movzx rcx, byte [rax]",
                    "xor r8, r8",
                    "ret",
                    ".load_pair:",
                    "mov rcx, [rax]",
                    "mov r8, [rax+8]",
                    "ret",
                ];
                const literalStrings = ["section .data"]
                    .concat(
                        S.stringTable.map((str, index) => {
                            const bytes = [];
                            for (let i = 0; i < str.length; i++) {
                                bytes.push(String(str[i].charCodeAt(0) & 255));
                            }
                            const strBytes = bytes.join(",");
                            return `str${index} db ${strBytes}`;
                        })
                    );
                // hello	db	'Hello, World!', 0Ah
                // Print descriptors for composite types
                // actually printed; empty when none are.
                literalStrings.push(...romArrayTablesAsm(target));
                literalStrings.push(...printDescriptorAsm());

                const vars = ["section .bss"];
                if (token.context !== undefined) {
                    for (let i = 0; i < Object.entries(token.context.varsDefinition).length; i++) {
                        const [name, varDef] = Object.entries(token.context.varsDefinition)[i];
                        if (isDefinitionAlias(token.context, name)) continue;
                        if (varDef.simOnly) continue;
                        if (varDef.type === "function") {
                            if (varDef.naked) continue;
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
                return lib.concat(printValueAsm)
                    .concat(nakedBodiesAsm(token, target))
                    .concat(literalStrings).concat(vars);
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
        prelude: (_ast, target) => {
            if (target === "vcs") return [
                "processor 6502 ; VCS 6507",
                ...zpEquDefinitions(),
                "SEG CODE",
                "ORG $F000 ; 4 KB ROM",
                "RESET:",
                "SEI",
                "CLD",
                "LDX #$FF",
                "TXS",
                // Clear TIA registers and the 128-byte RAM.
                "LDA #0",
                "LDX #$FF",
                "VCS_CLEAR:",
                "STA $00,X",
                "DEX",
                "BNE VCS_CLEAR",
                "STA $00",
                // Classic/context stacks below the hardware
                // stack: SP16/CTX_SP16 = $E7 (STACKBASE = 0).
                "LDX #$E7",
                "STX SP16",
                "STX CTX_SP16",
                "LDA #$D2",
                "STA HEAPTOP",
                "LDA #0",
                "STA HEAPTOP+1",
            ];
            if (is6502Target(target)) return [
                "processor 6502 ; TEH BEAST",
                ...zpEquDefinitions(),
                "SEG CODE",
                "ORG $0801 ; BASIC STARTS HERE",
                "HEX 0C 08 0A 00 9E 20 32 30 36 34 00 00 00",
                "ORG $0810 ; MY PROGRAM STARTS HERE",
                // Bank the BASIC ROM out before anything
                // else: generated code, the runtime after
                // END_PRG, variables and the heap may all
                // live at $A000-$BFFF, and with LORAM set
                // the CPU would fetch and read the ROM
                // there instead of the loaded RAM (a
                // program that size then never reaches
                // END_PRG, and heap data above $A000
                // reads back as ROM bytes). Clearing only
                // LORAM keeps the KERNAL and I/O mapped,
                // so the jiffy clock, keyboard and screen
                // editor keep working. This must precede
                // the first JSR into the runtime, which
                // may itself sit above $A000.
                "; BANK OUT BASIC ROM ($A000-$BFFF = RAM)",
                "LDA $01",
                "AND #$FE",
                "STA $01",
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
    },
    "inc": incDecEmitter(1),
    "dec": incDecEmitter(-1),
    "struct": {
        childPrelude: (_token, _n) => {
            // childs does not generate asm
            return undefined;
        },
        emit: () => {
            return [];
        },
    },
    "arrow": {
        childPrelude: (_token, n) => {
            if (n === 1) return undefined;
            return [];
        },
        emit: (token, target) => {
            const structChild = token.childs[0];
            if (structChild.out === undefined) {
                logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                exit();
            }
            if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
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
            if (is6502Target(target)) {
                return [
                    "LDX SP16",
                    "CLC",
                    "LDA STACKBASE + 1,X",
                    `ADC #<${offset}`,
                    "STA STACKBASE + 1,X",
                    "LDA STACKBASE + 2,X",
                    `ADC #>${offset}`,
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
    },
    "set_arrow": {
        childPrelude: (token, n, target) => {
            if (n === 0) {
                // A plain struct variable is loaded by
                // generateAsm itself, after the value. Any
                // other struct expression ([bag -> inner],
                // [pts at i], a call) is evaluated here on
                // FreeBSD, where the store expects the
                // address below the value; on the C64 it is
                // evaluated in generateAsm, on top of it.
                const structChild = token.childs[0];
                const varDef = structChild.type === "word" && structChild.childs.length === 0
                    ? getWordDefinition(structChild.context, structChild.txt)
                    : undefined;
                if (target === "freebsd" && varDef?.type !== "value") return [];
                return undefined;
            }
            if (n === 1) return undefined; //set word
            if (n === 2) return [];
        },
        emit: (token, target) => {
            const structChild = token.childs[0];
            if (structChild.out === undefined) {
                logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                exit();
            }
            if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                exit();
            }
            const varDef = structChild.type === "word" && structChild.childs.length === 0
                ? getWordDefinition(structChild.context, structChild.txt)
                : undefined;
            if (varDef?.type === "struct") {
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

            if (varDef?.type !== "value") {
                // Struct expression, not a plain variable:
                // [bag -> inner] -> x:, [pts at i] -> x:, a
                // call returning a struct. The value is
                // already on the stack; on the C64 evaluate
                // the expression now so its record address
                // lands on top of the value, the order the
                // pointed store pops. On FreeBSD the prelude
                // already evaluated it below the value.
                const evaluateStruct = is6502Target(target)
                    ? compileNode(S.vocabulary, structChild, target)
                    : [];
                return evaluateStruct.concat(
                    getAsmForSetWordPointedByTOS(type.internalType, offset, "NO", target));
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
    },
    "new": {
        emit: () => [],
        childPrelude: (_ast, n) => {
            if (n === 0) return undefined
            return [];
        },
    },
    "record": {
        prelude: (token, target) => {
            if (token.context === undefined) {
                logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                exit();
            }
            const context = token.context;
            const ret: Assembly = [];
            const structSize = sizeOfValueType(token.context!, token!.parent!.out!, target, true);
            if (is6502Target(target)) {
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
        childPrelude: () => undefined,
        emit: (token, target) => {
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

                    const code = compileNode(S.vocabulary, componentElement, target);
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


            if (is6502Target(target)) {
                return ret.concat([
                    `; this is a record, release one byte on the stack`,
                    "INC CTX_SP16"
                ]);
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "array": {
        childPrelude: (_token, n) => {
            if (n === 1) return undefined;
            return [];
        },
        emit: (token, target) => {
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
                if (is6502Target(target)) {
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
                        `LDA #<${structSize}`,
                        "STA STACKACCESS",
                        `LDA #>${structSize}`,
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
    },
    "array_type": {
        emit: _token => {
            return [
                "; DO NOTHING"
            ]
        },
    },
    "rom_array": {
        childPrelude: () => undefined,
        emit: (token, target) => {
            const table = romArrayTableFor(token);
            if (is6502Target(target)) {
                return [
                    `; rom-array ${table.label}: push length, then table address`,
                    `LDA #<${table.bytes.length}`,
                    "STA STACKACCESS",
                    `LDA #>${table.bytes.length}`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    `LDA #<${table.label}`,
                    "STA STACKACCESS",
                    `LDA #>${table.label}`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                ];
            }
            if (target === "freebsd") {
                return [
                    `; rom-array ${table.label}: push length, then table address`,
                    `push ${table.bytes.length}`,
                    `mov rax, ${table.label}`,
                    "push rax",
                ];
            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    },
    "rom_array_type": {
        emit: () => ["; DO NOTHING"],
    },
    "change": {
        childPrelude: (token, n, target) => {
            if (n === 2) {
                assertChildNumber(token, 3);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (isRomArrayType(arrayType)) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' is a ROM array and cannot be changed`);
                    exit();
                }
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                const sizeOfElement = sizeOfValueType(token.context!, arrayType[1], target, true, 1);
                if (is6502Target(target)) {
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
        emit: (token, target) => {
            assertChildNumber(token, 3);
            const arrayType = getReturnTypeOfAWord(token.childs[0]);
            if (isRomArrayType(arrayType)) {
                logError(token.childs[0].loc, `'${token.childs[0].txt}' is a ROM array and cannot be changed`);
                exit();
            }
            if (typeof arrayType === "string" || arrayType[0] !== "array") {
                logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                exit();
            }
            return ["; HERE WE NEED AUX!"].concat(getAsmForSetWordPointedByTOS(arrayType[1], 0, "AUXISONSTACK", target));
        },
    },
    "at": {
        emit: (token, target) => {
            assertChildNumber(token, 2);
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (!(childType === "string" || isArrayLikeType(childType) || (childType instanceof Array && childType[0] === "word"))) {
                logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string or word, it's a ${humanReadableType(childType)}`);
                exit();
            }

            if (isArrayLikeType(childType)) {
                const sizeOfElement = sizeOfValueType(token.context!, childType[1], target, true, 1);
                if (is6502Target(target)) {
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
                if (is6502Target(target)) {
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


        },
    },
    "include": {
        childPrelude: () => [],
        emit: () => [],
    },
    "return": {
        childPrelude: () => [],
        emit: (token, target) => {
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
            if (is6502Target(target)) {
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
    },
    "asm": {
        childPrelude: (ast: Token, childIndex: number) => {
            const codeTokenIndex = 0;
            if (childIndex === codeTokenIndex) return undefined;
            return [];
        },
        emit: (token, target) => {
            const codeTokenIndex = 0;
            if (token.childs[codeTokenIndex].type === "array_block" || token.asmIns !== undefined) {
                const { ins, out } = getAsmSignature(token.childs[codeTokenIndex], token);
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
                if (is6502Target(target)) {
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
    },
    "error": {
        emit: (token, target) => {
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
            if (is6502Target(target)) {
                ret.push("error_halt@:", "JMP error_halt@");
            } else if (target === "freebsd") {
                ret.push("mov rax, 1", "mov rdi, 1", "syscall");
            } else {
                console.log(`target system '${target}' unknown`);
                exit();
            }
            return ret;
        },
    },
    "gensym": {
        emit: (token) => {
            logError(token.loc, "gensym can only be used inside a macro at compile time");
            exit();
        },
    },
    "any": {
        emit: _token => {
            return []
        },
    },
    "postfix": {
        emit: _token => {
            return []
        },
    },
    "infix": {
        emit: _token => {
            return []
        },
    },
    "prefix": {
        emit: _token => {
            return []
        },
    },
    "priority": {
        emit: _token => {
            return []
        },
    },
    "naked": {
        emit: _token => {
            return []
        },
    },
    "inline": {
        emit: _token => {
            return []
        },
    },
    "noinline": {
        emit: _token => {
            return []
        },
    },
    "sim": {
        emit: _token => {
            return []
        },
    },
};

// Labels called from a block of generated asm: JSR/JMP name
// (call name on FreeBSD), comment part after ';' excluded, so
// a mention in a comment roots nothing. A bare name is not a
// call and counts for nothing.
export function scanCalledLabels(asm: Assembly): Set<string> {
    const called = new Set<string>();
    for (const line of asm) {
        const code = line.split(";")[0];
        for (const match of code.matchAll(/\b(?:JSR|JMP|call|CALL)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
            called.add(match[1]);
        }
    }
    return called;
}

// Bodies of the live naked definitions, emitted once with
// the runtime after END_PRG (C64) or at the end of .text
// (FreeBSD), in definition order. Liveness is one rule for
// runtime and user naked definitions alike: a body is
// emitted exactly when the generated code (prelude/init plus
// user code, scanned by compile() into nakedCodegenRoots)
// calls its label, or another live naked body does,
// transitively. The unused-code elimination never removes a
// naked definition; an unreached body simply emits nothing
// (and is not validated, as when the DCE removed it). A
// Cazzillo call to a naked function emits JSR name in the
// generated code, so it roots the body; a dead user function
// is removed before code generation, so it roots nothing.
// The body lines are emitted verbatim under the definition
// name as label; !var/&var interpolation is not supported
// inside a naked body yet (the body addresses zero-page
// equates and labels directly, like the runtime routines
// do).
function nakedBodiesAsm(prog: Token, target: Target): Assembly {
    const definitions: { child: Token, lines: string[] }[] = [];
    for (const child of prog.childs) {
        if (nakedDefinitionOf(child) === undefined) continue;
        const asmToken = nakedAsmToken(child);
        const codeToken = asmToken.childs[0];
        const lines = codeToken.type === "array_block"
            ? codeToken.childs.map(t => t.txt)
            : [codeToken.txt];
        definitions.push({ child, lines });
    }
    // Reachability closure from the generated-code roots.
    // Roots undefined means a caller outside compile(prog):
    // emit every body rather than risk a dangling JSR.
    const live = new Set<string>();
    if (S.nakedCodegenRoots === undefined) {
        for (const { child } of definitions) live.add(child.txt);
    } else {
        const byName = new Map(definitions.map(d => [d.child.txt, d]));
        // A call to a label defined inside a naked body
        // (PRINT_STRING_REG, PV_ARRAY_REG: register entries
        // past the classic stack pops) roots that body too.
        const ownerByLabel = new Map<string, string>();
        for (const { child, lines } of definitions) {
            ownerByLabel.set(child.txt, child.txt);
            for (const line of lines) {
                const label = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*):/);
                if (label !== null && !ownerByLabel.has(label[1])) {
                    ownerByLabel.set(label[1], child.txt);
                }
            }
        }
        const worklist = [...S.nakedCodegenRoots]
            .map(name => ownerByLabel.get(name))
            .filter((name): name is string => name !== undefined);
        while (worklist.length > 0) {
            const name = worklist.pop()!;
            if (live.has(name)) continue;
            live.add(name);
            for (const called of scanCalledLabels(byName.get(name)!.lines)) {
                const owner = ownerByLabel.get(called);
                if (owner !== undefined && !live.has(owner)) worklist.push(owner);
            }
        }
    }
    const ret: Assembly = [];
    for (const { child, lines } of definitions) {
        if (!live.has(child.txt)) continue;
        const asmToken = nakedAsmToken(child);
        for (const line of lines) {
            if (/[!&][A-Za-z_]/.test(line.split(";")[0])) {
                logError(asmToken.loc, `naked function '${child.txt}': !var/&var interpolation is not supported inside a naked body yet`);
                exit();
            }
        }
        const codeLines = lines.filter(line => line.trim() !== "" && !line.trim().startsWith(";"));
        // Scratch data the routine owns may travel after the
        // final return, as DS/BYTE lines (with an optional
        // label): the runtime routines carry HEAPSAVE, BCD,
        // ASCIIBCD and AUXMUL that way. An instruction after
        // the return, or data with no return before it, is an
        // error: execution must never fall through into the
        // data or the next routine.
        const isDataLine = (line: string) =>
            /^([A-Za-z_][A-Za-z0-9_]*:?\s+)?(DS|BYTE)\b/.test(line.trim().toUpperCase());
        let coreEnd = codeLines.length;
        while (coreEnd > 0 && isDataLine(codeLines[coreEnd - 1])) coreEnd--;
        const coreLines = codeLines.slice(0, coreEnd);
        const isReturn = (line: string) => is6502Target(target)
            ? /^(RTS|JMP)\b/.test(line.trim().toUpperCase())
            : /^(RET|JMP)\b/.test(line.trim().toUpperCase());
        const last = coreLines[coreLines.length - 1] ?? "";
        if (!isReturn(last)) {
            const returnName = is6502Target(target) ? "RTS" : "ret";
            if (coreEnd < codeLines.length) {
                logError(asmToken.loc, `naked function '${child.txt}' must end with its own ${returnName} before the trailing DS/BYTE data: no fall-through into the data`);
            } else if (coreLines.some(isReturn)) {
                logError(asmToken.loc, `naked function '${child.txt}': only DS/BYTE data may follow the final ${returnName}`);
            } else {
                logError(asmToken.loc, `naked function '${child.txt}' must end with its own ${returnName}: no fall-through into the next routine`);
            }
            exit();
        }
        ret.push(`; naked function '${child.txt}'`);
        ret.push(`${child.txt}:`);
        ret.push(...lines);
    }
    return ret;
}

export function compileLiteral(ast: Token, target: Target): Assembly {
    let ret: Assembly = [];

    if (is6502Target(target)) {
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

        } else if (ast.out === "long") {
            const number = getLongFromLiteral(ast.txt);
            ret.push(`; ${ast.loc.row}:${ast.loc.col} LONG ${ast.txt} !l`);
            // Pair layout: hi cell pushed first (below),
            // lo cell on top.
            ret.push(`LDA #${(number >>> 16) & 255}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #${(number >>> 24) & 255}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);
            ret.push(`LDA #${number & 255}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #${(number >>> 8) & 255}`);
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
            const labelIndex = S.stringTable.length;
            S.stringTable.push(ast.txt);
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
        } else if (ast.out === "long") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} LONG ${ast.txt} !l`);
            // Zero-extended qword, value < 2^32: push only
            // takes a sign-extended imm32, so a high-bit
            // value goes through rax.
            const num = getLongFromLiteral(ast.txt);
            if (num <= 0x7fffffff) {
                ret.push(`push ${num}`);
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
            const labelIndex = S.stringTable.length;
            S.stringTable.push(ast.txt);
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

export function optimizeAsm(asm: Assembly, target: Target) {
    // simple peephole optimization
    let lastInstruction = "";
    let lastInstructionIndex = -1;
    // Registers provably holding zero on the fall-through path,
    // for removing redundant LD? #0. Reset at labels and calls;
    // removal also requires the next instruction not to consume
    // the flags the load would set.
    const knownZero = { A: false, X: false, Y: false };
    // Registers provably holding an immediate on the
    // fall-through path, for removing redundant LD? #n
    // (the unrolled sequential form reloads LDY #k before
    // every access at offset k). Same reset and flag rules
    // as knownZero; IN?/DE? adjust a known value.
    const knownImm: Record<"A" | "X" | "Y", number | undefined> =
        { A: undefined, X: undefined, Y: undefined };
    for (let i = 0; i < asm.length; i++) {
        const instruction = asm[i];
        if (instruction === NO_PEEPHOLE_OPT_DIRECTIVE) lastInstruction = "";
        switch (target) {
            case "c64": case "vcs": {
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
                const immLoad = instruction.match(/^LD([AXY]) #(\d+)(\s*;.*)?$/);
                if (immLoad !== null
                    && knownImm[immLoad[1] as "A" | "X" | "Y"] === parseInt(immLoad[2])) {
                    let next = "";
                    for (let j = i + 1; j < asm.length; j++) {
                        if (asm[j][0] !== ";") { next = asm[j]; break; }
                    }
                    if (!/^(BCC|BCS|BEQ|BNE|BMI|BPL|BVC|BVS|PHP)\b/.test(next)
                        && !/^\S+:$/.test(next)) {
                        asm[i] = "; " + asm[i] + " ; peephole: register already holds this immediate";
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
        if (is6502Target(target) && asm[i][0] !== ";") {
            const line = asm[i];
            const mnemonic = (line.match(/^([A-Z]{3})\b/) ?? [])[1] ?? "";
            if (/^\S+:$/.test(line) || mnemonic === "JSR" || mnemonic === "RTS"
                || mnemonic === "RTI" || mnemonic === "JMP"
                || instruction === NO_PEEPHOLE_OPT_DIRECTIVE) {
                knownZero.A = knownZero.X = knownZero.Y = false;
                knownImm.A = knownImm.X = knownImm.Y = undefined;
            } else if (mnemonic === "TAX") {
                knownZero.X = knownZero.A; knownImm.X = knownImm.A;
            } else if (mnemonic === "TXA") {
                knownZero.A = knownZero.X; knownImm.A = knownImm.X;
            } else if (mnemonic === "TAY") {
                knownZero.Y = knownZero.A; knownImm.Y = knownImm.A;
            } else if (mnemonic === "TYA") {
                knownZero.A = knownZero.Y; knownImm.A = knownImm.Y;
            } else if (mnemonic === "TSX") {
                knownZero.X = false; knownImm.X = undefined;
            } else if (/^LD[AXY]$/.test(mnemonic)) {
                const reg = mnemonic[2] as "A" | "X" | "Y";
                knownZero[reg] = /^LD[AXY] #0(\s*;.*)?$/.test(line);
                const imm = line.match(/^LD[AXY] #(\d+)(\s*;.*)?$/);
                knownImm[reg] = imm !== null ? parseInt(imm[1]) : undefined;
            } else if (mnemonic === "INX" || mnemonic === "DEX") {
                knownZero.X = false;
                if (knownImm.X !== undefined) {
                    knownImm.X = (knownImm.X + (mnemonic === "INX" ? 1 : 255)) & 255;
                }
            } else if (mnemonic === "INY" || mnemonic === "DEY") {
                knownZero.Y = false;
                if (knownImm.Y !== undefined) {
                    knownImm.Y = (knownImm.Y + (mnemonic === "INY" ? 1 : 255)) & 255;
                }
            } else if (["ADC", "SBC", "AND", "ORA", "EOR", "PLA"].includes(mnemonic)
                // Accumulator shift/rotate, with or without the
                // explicit A operand dasm accepts either way; a
                // memory operand leaves A alone.
                || /^(ASL|LSR|ROL|ROR)(\s+A)?(\s*;.*)?$/.test(line)) {
                knownZero.A = false; knownImm.A = undefined;
            }
        }
        lastInstruction = instruction;
        lastInstructionIndex = i;
    }
}

// VCS subset check (moved verbatim from the facade in
// refactor stage 7): the VCS target admits only the
// Byte/Number/Bool subset; anything heap-backed, Long,
// struct or print is refused before address assignment.
export function checkVcsSubset(ast: Token, entryFilename: string): void {
    const banned: Record<string, string> = {
        "__prin": "print/prin", "emit": "emit", "long": "Long",
        "cast_long": "Long", "struct": "struct", "new": "struct construction",
        "record": "struct construction", "array": "arrays", "array_type": "arrays",
        "string": "runtime strings", "str_join": "string join",
        "arrow": "struct fields", "set_arrow": "struct fields",
    };
    const bannedWords: Record<string, string> = {
        "print": "print/prin", "prin": "print/prin",
        "print-values": "print/prin", "prin-values": "print/prin",
        "emit": "emit", "time": "time/profile", "profile": "time/profile",
    };
    const visit = (token: Token, inQuote = false) => {
        const type = token.out ?? token.internalValueType;
        // A word_block is quoted data (a macro capture, or
        // the value block of a rom-array declaration), not
        // a heap array, whatever its array-of-word type.
        const badType = token.type === "word_block" ? undefined
            : type === "long" ? "Long"
            : Array.isArray(type) && type[0] === "array" ? "arrays"
            : Array.isArray(type) && type[0] === "usertype" ? "structs"
            : undefined;
        // foreach is admitted over a rom-array (the table is
        // in ROM, the scan state lives on the hardware stack) and
        // refused over anything heap-backed.
        const foreachBad = token.type === "foreach"
            && !isRomArrayType(token.foreachInfo?.iterableType)
            ? "foreach over heap data" : undefined;
        const what = banned[token.type] ?? bannedWords[token.txt] ?? badType
            ?? foreachBad;
        if (!inQuote && (token.loc.filename === entryFilename
            || token.type === "__prin" || token.type === "emit") && what !== undefined) {
            logError(token.loc, `VCS subset: ${what} is not available on the VCS target (128-byte RAM, no heap, no print); use Byte/Number/Bool, rom-array tables, poke/peek, naked asm and compile-time macros like banner`);
            exit();
        }
        const quoted = inQuote || token.type === "ref_block"
            || token.type === "word_block" || token.type === "array_block";
        for (const child of token.childs) visit(child, quoted);
    };
    visit(ast);
}
