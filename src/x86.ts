// x86-64 backend, stage 1 of docs/x86-plan.md: skeleton
// emitter dispatch table, target "linux", first program
// runs. GNU as in Intel syntax plus GNU ld, pure static
// executable, no libc: our own _start, direct syscalls,
// string arena on mmap. FreeBSD becomes a variant of this
// same backend in stage 4; until then the freebsd target
// does not select this table (see isX86Target in ast.ts).
//
// Register convention declared for this stage (the frame
// and call convention proper arrive with stage 2):
//
//   - A scalar value (Byte, Bool, Number, Long) travels
//     in rax, always masked to its type width: Byte/Bool
//     below 256, Long below 2^32, Number the full 64-bit
//     word. Consumers never need to re-mask.
//   - A string value travels as a pair: rax = address,
//     rdx = length. Stage 1 string literals live in
//     .rodata; arena strings are stage 3.
//   - A binary operator spills its left operand with one
//     push rax between the two children and pops it in
//     its emit, the right operand arriving in rax. That
//     is expression evaluation in registers with a
//     hardware-stack spill, not the old push/pop data
//     stack: no value is stack-resident across a
//     statement, and statement results are simply left
//     in rax and overwritten.
//   - Runtime routines (__cazz_*) clobber the caller-saved
//     registers and consume their argument; syscall
//     clobbers rcx and r11, accounted for in each routine.
//
// Coverage is incremental and refusal is explicit: every
// instruction outside the stage-1 set (straight-line
// literals, arithmetic on Byte/Number/Long, casts between
// them, print/prin of those types and of string literals,
// emit) fails with a compile error naming the instruction
// and the stage that brings it. Nothing compiles to
// silently wrong code. Imports only ./ast.ts, like the
// other backends; the facade selects this table by target
// family and never the other way round.

import {
    S, exit, getLongFromLiteral, getReturnTypeOfAWord, humanReadableType,
    logError, numberMask, parseLiteralBigInt, printDescriptorFor, printModeOf,
} from "./ast.ts";
import type {
    Assembly, Target, Token, TokenType, ValueType,
} from "./ast.ts";

// Same shape as the classic backend's Emitter (the facade
// dispatch drives both tables through prelude, child
// prelude/epilogue and emit), declared here so this module
// imports only ast.ts.
export type X86Emitter = {
    prelude?: (token: Token, target: Target) => Assembly;
    childPrelude?: (token: Token, index: number, target: Target) => Assembly | undefined;
    childEpilogue?: (token: Token, index: number, target: Target) => Assembly;
    emit: (token: Token, target: Target) => Assembly;
};

// Linux syscall numbers, verified against the system
// headers in the stage-0 probe (docs/x86-plan.md).
const SYS_WRITE = 1;
const SYS_MMAP = 9;
const SYS_EXIT = 60;

// String arena: one anonymous mmap, bump allocation from
// stage 3 on. 16 MiB of address space; untouched pages
// are never resident.
const ARENA_SIZE = 16 * 1024 * 1024;

// Which runtime routines the program being compiled uses,
// so a program that never prints carries no print code.
// Reset by the prog prelude, which the facade runs before
// any child; read by the prog emit, after every child.
const usedRuntime = new Set<"print" | "lf" | "emit">();

function unsupported(token: Token, stage: string): never {
    logError(token.loc,
        `'${token.sourceTxt}' (${token.type}) is not yet supported on x86: ${stage} (docs/x86-plan.md)`);
    exit();
}

// An instruction outside the stage-1 set. The child
// prelude returns undefined for every child, so the
// facade generates no code for the subtree and the error
// names this instruction, not something inside it: a
// variable definition is refused as a definition, not as
// the block that holds its initializer.
function notYet(stage: string): X86Emitter {
    return {
        childPrelude: () => undefined,
        emit: (token) => unsupported(token, stage),
    };
}

const STAGE2 = "variables, frames and functions arrive in stage 2";
const STAGE3 = "control flow, arrays, structs and strings arrive in stage 3";

// Mask rax to the width of a result type, restoring the
// register invariant after an operation that can exceed
// it. Number is the full word and needs nothing.
function maskResultAsm(type: ValueType): Assembly {
    if (type === "byte" || type === "bool") return ["\tand eax, 255"];
    if (type === "long") return ["\tmov eax, eax\t; mask Long result to 32 bit"];
    return [];
}

// The four arithmetic operators that share one shape:
// left operand spilled, right in rax, combine, mask.
// Division and modulo have their own emitter below
// (defined division by zero, operand truncation).
function arithmeticEmitter(op: "add" | "sub" | "imul"): X86Emitter {
    return {
        childEpilogue: (_token, childIndex) =>
            childIndex === 0 ? ["\tpush rax\t; spill left operand"] : [],

        emit: (token) => [
            "\tmov rcx, rax",
            "\tpop rax",
            `\t${op} rax, rcx`,
            ...maskResultAsm(getReturnTypeOfAWord(token)),
        ],
    };
}

// Unsigned division and modulo. Division by zero is the
// defined RISC-V rule at the result width (quotient all
// ones, remainder the dividend), matching the simulator.
// A Long result truncates a mixed Number operand modulo
// 2^32 before dividing, the declared widening rule; for
// plus/minus/mult the result mask alone is equivalent,
// for division it is not.
function divModEmitter(isMod: boolean): X86Emitter {
    return {
        childEpilogue: (_token, childIndex) =>
            childIndex === 0 ? ["\tpush rax\t; spill left operand"] : [],

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            const truncate = resultType === "long"
                ? ["\tmov eax, eax\t; truncate operands to Long",
                    "\tmov ecx, ecx"]
                : [];
            return [
                "\tmov rcx, rax",
                "\tpop rax",
                ...truncate,
                "\ttest rcx, rcx",
                "\tje .Ldiv_zero_@",
                "\txor edx, edx",
                "\tdiv rcx",
                ...(isMod ? ["\tmov rax, rdx\t; remainder"] : []),
                "\tjmp .Ldiv_end_@",
                ".Ldiv_zero_@:",
                ...(isMod
                    ? ["\t; modulo by zero: remainder is the dividend, already in rax"]
                    : ["\tmov rax, -1\t; division by zero: quotient all ones"]),
                ".Ldiv_end_@:",
                ...maskResultAsm(resultType),
            ];
        },
    };
}

// Program prelude: entry point, frame pointer and stack
// alignment declared now so stage 2 frames land on a
// known layout, then the arena mmap. _start receives
// argc/argv/envp on the stack; stage 1 ignores them
// beyond aligning rsp, as the plan declares.
function progPreludeAsm(): Assembly {
    usedRuntime.clear();
    return [
        "; Cazzillo x86-64, Linux, static, no libc (stage 1)",
        "\t.intel_syntax noprefix",
        "\t.text",
        "\t.globl _start",
        "_start:",
        "\tpush rbp",
        "\tmov rbp, rsp",
        "\tand rsp, -16",
        "",
        "\t; string arena: mmap(NULL, size, PROT_READ|PROT_WRITE,",
        "\t; MAP_PRIVATE|MAP_ANONYMOUS, -1, 0)",
        "\txor edi, edi",
        `\tmov esi, ${ARENA_SIZE}`,
        "\tmov edx, 3",
        "\tmov r10d, 0x22",
        "\tmov r8, -1",
        "\txor r9d, r9d",
        `\tmov eax, ${SYS_MMAP}`,
        "\tsyscall",
        "\ttest rax, rax",
        "\tjs __cazz_fail\t; mmap error is -errno",
        "\tmov QWORD PTR [rip + __cazz_arena_base], rax",
        "\tmov QWORD PTR [rip + __cazz_arena_top], rax",
        "",
        "\t; user program",
    ];
}

// Runtime routines, emitted only when used. All of them
// write to stdout with the write syscall and ignore
// output errors (a closed stdout ends the program by
// SIGPIPE before that matters; declared stage-1 limit).
function runtimeAsm(): Assembly {
    const lines: Assembly = [];

    if (usedRuntime.size === 0) return lines;

    lines.push(
        "",
        "\t; __cazz_write: rsi = address, rdx = length.",
        "\t; Loops over partial writes. Clobbers rax, rdi,",
        "\t; rsi, rdx, rcx, r11, r8, r9.",
        "__cazz_write:",
        "\tmov r8, rsi",
        "\tmov r9, rdx",
        ".Lwrite_loop:",
        "\ttest r9, r9",
        "\tje .Lwrite_done",
        "\tmov rsi, r8",
        "\tmov rdx, r9",
        "\tmov edi, 1",
        `\tmov eax, ${SYS_WRITE}`,
        "\tsyscall",
        "\ttest rax, rax",
        "\tjle .Lwrite_done",
        "\tadd r8, rax",
        "\tsub r9, rax",
        "\tjmp .Lwrite_loop",
        ".Lwrite_done:",
        "\tret",
    );

    if (usedRuntime.has("print")) {
        lines.push(
            "",
            "\t; __cazz_print_uint: rax = unsigned value,",
            "\t; printed in decimal, no newline. Digits are",
            "\t; built backwards on the stack (20 at most).",
            "__cazz_print_uint:",
            "\tsub rsp, 40",
            "\tlea rsi, [rsp + 40]",
            "\tmov ecx, 10",
            ".Luint_digit:",
            "\txor edx, edx",
            "\tdiv rcx",
            "\tadd dl, 48\t; '0'",
            "\tdec rsi",
            "\tmov BYTE PTR [rsi], dl",
            "\ttest rax, rax",
            "\tjne .Luint_digit",
            "\tlea rdx, [rsp + 40]",
            "\tsub rdx, rsi",
            "\tcall __cazz_write",
            "\tadd rsp, 40",
            "\tret",
            "",
            "\t; __cazz_print_value: rdi = static print",
            "\t; descriptor (kind byte, see printKindOf in",
            "\t; ast.ts), rsi = value or string address,",
            "\t; rdx = string length. Scalar kinds only in",
            "\t; stage 1; array/struct descriptors are refused",
            "\t; at compile time and trap here if ever reached.",
            "__cazz_print_value:",
            "\tmovzx eax, BYTE PTR [rdi]",
            "\tcmp eax, 1\t; bool",
            "\tje .Lpv_bool",
            "\tcmp eax, 4\t; string",
            "\tje __cazz_write",
            "\tcmp eax, 8\t; word, printed as its string",
            "\tje __cazz_write",
            "\tcmp eax, 7\t; addr, printed as a number",
            "\tje .Lpv_uint",
            "\tcmp eax, 3",
            "\tja .Lpv_bad\t; 5 array, 6 struct: stage 3",
            ".Lpv_uint:\t; 0 byte, 2 number, 3 long, 7 addr",
            "\tmov rax, rsi",
            "\tjmp __cazz_print_uint",
            ".Lpv_bool:",
            "\ttest rsi, rsi",
            "\tlea rsi, [rip + __cazz_no]",
            "\tje .Lpv_bool_write",
            "\tlea rsi, [rip + __cazz_yes]",
            ".Lpv_bool_write:",
            "\tmov edx, 1",
            "\tjmp __cazz_write",
            ".Lpv_bad:",
            "\tmov edi, 70",
            `\tmov eax, ${SYS_EXIT}`,
            "\tsyscall",
        );
    }

    if (usedRuntime.has("lf")) {
        lines.push(
            "",
            "__cazz_print_lf:",
            "\tlea rsi, [rip + __cazz_lf]",
            "\tmov edx, 1",
            "\tjmp __cazz_write",
        );
    }

    if (usedRuntime.has("emit")) {
        lines.push(
            "",
            "\t; __cazz_emit: write the low byte of rax.",
            "__cazz_emit:",
            "\tpush rax",
            "\tmov rsi, rsp",
            "\tmov edx, 1",
            "\tcall __cazz_write",
            "\tpop rax",
            "\tret",
        );
    }

    return lines;
}

// String literals registered during compilation, as byte
// rows in .rodata. Bytes are the character codes masked
// to 8 bit, exactly the image the 6502 table emits, and
// the length the literal loaded is the character count.
function stringTableAsm(): Assembly {
    const lines: Assembly = [];
    S.stringTable.forEach((str, index) => {
        lines.push(`__cazz_str${index}:`);
        if (str.length === 0) {
            lines.push("\t.byte 0\t; empty string, length 0");
            return;
        }
        const bytes = [...str].map(c => c.charCodeAt(0) & 255);
        for (let i = 0; i < bytes.length; i += 32) {
            lines.push(`\t.byte ${bytes.slice(i, i + 32).join(",")}`);
        }
    });
    return lines;
}

// Program epilogue: exit 0, the runtime routines the
// program used, read-only data (print descriptors in GAS
// form, string literals) and the arena globals in .bss,
// each aligned to its size (stage-0 probe lesson).
function progEmitAsm(): Assembly {
    return [
        "",
        "\t; exit 0",
        "\txor edi, edi",
        `\tmov eax, ${SYS_EXIT}`,
        "\tsyscall",
        "",
        "__cazz_fail:",
        "\tmov edi, 1",
        `\tmov eax, ${SYS_EXIT}`,
        "\tsyscall",
        ...runtimeAsm(),
        "",
        "\t.section .rodata",
        "__cazz_lf:",
        "\t.byte 10",
        "__cazz_yes:",
        "\t.ascii \"Y\"",
        "__cazz_no:",
        "\t.ascii \"N\"",
        ...stringTableAsm(),
        ...S.printDescriptors.flatMap(d => d.lines),
        "",
        "\t.section .bss",
        "\t.balign 8",
        "__cazz_arena_base:",
        "\t.skip 8",
        "\t.balign 8",
        "__cazz_arena_top:",
        "\t.skip 8",
    ];
}

// print/prin: the value child has been compiled (scalar
// in rax, string pair in rax/rdx); the mode child is
// never compiled as a value. The static descriptor for
// the value type is reused as on the 6502 targets, in
// GAS form, and the runtime interprets its kind byte.
function printEmitter(): X86Emitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 1 ? undefined : [],

        emit: (token, target) => {
            const valueType = getReturnTypeOfAWord(token.childs[0]);
            const mode = printModeOf(token);
            if (valueType === "void" || valueType === "record") {
                logError(token.loc, `printing '${humanReadableType(valueType)}' is not implemented`);
                exit();
            }
            if (valueType instanceof Array
                && valueType[0] !== "word" && valueType[0] !== "addr") {
                logError(token.loc,
                    `print of ${humanReadableType(valueType)} is not yet supported on x86: ${STAGE3} (docs/x86-plan.md)`);
                exit();
            }
            const descriptor = printDescriptorFor(token.context!, valueType, target);
            usedRuntime.add("print");
            const lines: Assembly = [
                `\t; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                "\tmov rsi, rax",
                `\tlea rdi, [rip + ${descriptor}]`,
                "\tcall __cazz_print_value",
            ];
            if (mode >= 2) {
                usedRuntime.add("lf");
                lines.push("\tcall __cazz_print_lf");
            }
            return lines;
        },
    };
}

export const emittersX86: Record<TokenType, X86Emitter> = {
    // Covered in stage 1.
    "literal": {
        // Compiled by compileLiteralX86, selected by the
        // facade exactly as compileLiteral is for 6502.
        emit: () => [],
    },
    "__prin": printEmitter(),
    "emit": {
        emit: () => {
            usedRuntime.add("emit");
            return ["\tcall __cazz_emit"];
        },
    },
    "plus": arithmeticEmitter("add"),
    "minus": arithmeticEmitter("sub"),
    "mult": arithmeticEmitter("imul"),
    "div": divModEmitter(false),
    "mod": divModEmitter(true),
    "cast_byte": {
        emit: () => ["\tand eax, 255\t; !< truncates to Byte"],
    },
    "cast_number": {
        // Byte/Bool/Long already travel zero-extended in
        // rax; at 64-bit Number width !n is the identity.
        emit: () => ["\t; !n is the identity at 64-bit Number width"],
    },
    "cast_long": {
        emit: () => ["\tmov eax, eax\t; !l truncates to Long"],
    },
    "cast_bool": {
        emit: () => [
            "\ttest rax, rax",
            "\tsetne al",
            "\tmovzx rax, al\t; !bool is 0 or 1",
        ],
    },
    "group": {
        // A bracketed expression: the child already left
        // its value in rax (or rax/rdx).
        emit: () => [],
    },
    "block": {
        // A statement block with no definitions of its
        // own (a definition inside is refused at the
        // definition): children ran in order.
        emit: () => [],
    },
    "prog": {
        prelude: () => progPreludeAsm(),
        emit: () => progEmitAsm(),
    },

    // Stage 2: variables, frames, functions, recursion.
    "lit_word": notYet(STAGE2),
    "set_word": notYet(STAGE2),
    "word": notYet(STAGE2),
    "ref_block": notYet(STAGE2),
    "return": notYet(STAGE2),
    "inc": notYet(STAGE2),
    "dec": notYet(STAGE2),
    "addr": notYet(STAGE2),
    "asm": notYet("the naked/inline asm contract on x86 is a stage 2/3 design decision"),
    "naked": notYet("the naked/inline asm contract on x86 is a stage 2/3 design decision"),

    // Stage 3: control flow, arrays, structs, strings,
    // bitwise words, comparisons, poke/peek, profile/time.
    "if": notYet(STAGE3),
    "while": notYet(STAGE3),
    "either": notYet(STAGE3),
    "foreach": notYet(STAGE3),
    "lt": notYet(STAGE3),
    "lteq": notYet(STAGE3),
    "eq": notYet(STAGE3),
    "gt": notYet(STAGE3),
    "gteq": notYet(STAGE3),
    "and": notYet(STAGE3),
    "or": notYet(STAGE3),
    "not": notYet(STAGE3),
    "band": notYet(STAGE3),
    "bor": notYet(STAGE3),
    "bxor": notYet(STAGE3),
    "bnot": notYet(STAGE3),
    "shl": notYet(STAGE3),
    "shr": notYet(STAGE3),
    "poke": notYet(STAGE3),
    "peek": notYet(STAGE3),
    "cast_string": notYet(STAGE3),
    "cast_word": notYet(STAGE3),
    "str_join": notYet(STAGE3),
    "lenght": notYet(STAGE3),
    "array": notYet(STAGE3),
    "array_block": notYet(STAGE3),
    "rom_array": notYet(STAGE3),
    "at": notYet(STAGE3),
    "change": notYet(STAGE3),
    "struct": notYet(STAGE3),
    "new": notYet(STAGE3),
    "record": notYet(STAGE3),
    "arrow": notYet(STAGE3),
    "set_arrow": notYet(STAGE3),
    "error": notYet(STAGE3),

    // Compile-time and declaration forms that never reach
    // code generation in a stage-1 program; refused by
    // name rather than silently dropped if one does.
    "open_brackets": notYet(STAGE3),
    "open_ref_brackets": notYet(STAGE2),
    "open_lit_brackets": notYet(STAGE3),
    "close_brackets": notYet(STAGE3),
    "word_block": notYet(STAGE2),
    "number": notYet(STAGE2),
    "string": notYet(STAGE2),
    "word_type": notYet(STAGE2),
    "byte": notYet(STAGE2),
    "bool": notYet(STAGE2),
    "long": notYet(STAGE2),
    "array_type": notYet(STAGE3),
    "rom_array_type": notYet(STAGE3),
    "include": notYet(STAGE3),
    "gensym": notYet(STAGE3),
    "any": notYet(STAGE2),
    "postfix": notYet(STAGE2),
    "infix": notYet(STAGE2),
    "prefix": notYet(STAGE2),
    "priority": notYet(STAGE2),
    "sim": notYet(STAGE2),
    "inline": notYet(STAGE2),
    "noinline": notYet(STAGE2),
};

// Literals into the register convention: scalar in rax
// masked to its width, string pair in rax/rdx with the
// bytes registered for .rodata. Number immediates go
// through hex so a value past 2^63 assembles as the
// exact 64-bit pattern (negatives are modulo notation).
export function compileLiteralX86(ast: Token, _target: Target): Assembly {
    switch (ast.out) {
        case "number": {
            const value = parseLiteralBigInt(ast.txt) & numberMask();
            return [
                `\t; NUMBER ${ast.txt}`,
                `\tmov rax, 0x${value.toString(16)}`,
            ];
        }
        case "long": {
            const value = getLongFromLiteral(ast.txt);
            return [
                `\t; LONG ${ast.txt} !l`,
                `\tmov eax, 0x${value.toString(16)}`,
            ];
        }
        case "byte": {
            const value = Number(parseLiteralBigInt(ast.txt) & 255n);
            return [
                `\t; BYTE ${ast.txt}`,
                `\tmov eax, ${value}`,
            ];
        }
        case "bool": {
            return [
                `\t; BOOL ${ast.txt}`,
                `\tmov eax, ${ast.txt === "true" ? 1 : 0}`,
            ];
        }
        case "string": {
            const labelIndex = S.stringTable.length;
            S.stringTable.push(ast.txt);
            return [
                `\t; STRING "${ast.txt}"`,
                `\tlea rax, [rip + __cazz_str${labelIndex}]`,
                `\tmov edx, ${ast.txt.length}`,
            ];
        }
        default: {
            if (ast.out instanceof Array && ast.out[0] === "word") {
                const labelIndex = S.stringTable.length;
                S.stringTable.push(ast.txt);
                return [
                    `\t; WORD "${ast.txt}"`,
                    `\tlea rax, [rip + __cazz_str${labelIndex}]`,
                    `\tmov edx, ${ast.txt.length}`,
                ];
            }
            logError(ast.loc,
                `compiling a literal of type '${humanReadableType(ast.out)}' is not yet supported on x86 (docs/x86-plan.md)`);
            exit();
        }
    }
}

// The facade and the other backends write comments with
// ';', the dasm comment character. In GAS x86 syntax ';'
// separates statements and '#' starts a comment, so the
// first ';' of every line (always the comment start:
// generated instructions and data contain none) becomes
// '#'. Applied by the facade to the finished assembly,
// in both the CLI and compileCazzillo() pipelines, so
// what either returns assembles as-is. A trailing
// newline is added for the same reason (GAS warns
// without one).
export function gasComments(asm: Assembly): Assembly {
    const lines = asm.map(line => line.replace(";", "#"));
    if (lines[lines.length - 1] !== "") lines.push("");
    return lines;
}
