// Amiga backend (A500, bare metal), stages 1-3 of
// docs/amiga-plan.md: emitter dispatch table, target
// "amiga", Motorola syntax for vasmm68k_mot -Fbin
// -m68000. The deliverable is a bootable 880K ADF: a
// trackdisk bootblock loader (wrapAmigaAdf below, the
// one ROM service used, before takeover) reads the
// program image to $20000 and jumps to it; the program
// then owns the machine -- interrupts and DMA off, its
// own Copper list and text screen, no AmigaOS call
// after entry. Machine: PAL OCS 68000, 512K chip RAM,
// everything in chip RAM. Number is 32 bit (the
// register width), so Number and Long coincide in size
// while staying distinct types; Byte/Bool are 8 bit,
// masked on production. The simulator predicts the
// C64 (16-bit Number), so width-dependent outputs
// differ by design and the harness declares them.
//
// Register, frame and naked conventions (the contract
// of record, from the plan; stage 1 implements the
// straight-line subset, stage 2 the frames and calls):
//
//   - A scalar value (Byte, Bool, Number, Long, addr,
//     and the stage-1 signed SByte/SNumber/SLong)
//     travels in d0, always masked to its type width
//     (SByte raw 8 bit, the rest 32 bit here). A pair
//     value (String, array/rom-array) travels as
//     d0 = address, d1 = length; a 64-bit integer
//     (2Long/S2Long) is also a pair, d0 = low longword,
//     d1 = high longword, stored low-first in memory
//     (the simulator's heap order). Consumers never
//     need to re-mask.
//   - A binary operator spills its left operand with
//     one move.l d0,-(sp) between the two children and
//     pops it in its emit, the right operand arriving
//     in d0/d1. Expression evaluation in registers
//     with a hardware-stack spill, as on x86; no value
//     is stack-resident across a statement.
//   - Frames: link a5,#-size / unlk a5 / rts. -4(a5)
//     is the static link (frame pointer of the
//     lexically enclosing function; the program
//     frame's static link points to itself).
//     Parameters and locals live at a5-relative
//     offsets, one 4-byte slot per scalar, 8 bytes
//     per pair (address/low longword at the lower
//     address, length/high longword above it). Block
//     locals are slots of the enclosing function frame, allocated once per
//     context; re-entering a block re-runs its
//     initializers into the same slots. Globals live
//     in the image BSS, zeroed by startup. Every
//     activation has its own frame, so calls are
//     reentrant and nested functions capture outer
//     locals and parameters by walking the static
//     link chain. All slots are 4-byte aligned, so
//     every generated word/long access is even (the
//     68000 address-errors on odd word accesses).
//   - Calls: argument longwords (a pair is two:
//     address/low, then length/high) go in d0,d1,d2,d3 in
//     order; further longwords go on the stack, first
//     at (sp) at the jsr. Arguments are evaluated
//     left to right and staged on the stack before
//     any register is loaded, so a nested call in an
//     argument cannot clobber an earlier one. Result
//     returns in d0 (pair d0/d1). a4 carries the
//     static link of the defining scope, which the
//     callee stores at -4(a5). Caller-saved: d0-d3,
//     a0-a1. Callee-saved: d4-d7, a2-a3, a5 (frame),
//     a6 (below). a7/sp is the stack, descending from
//     $7FFFC. Generated calls are written JSR in
//     upper case: vasm is case-insensitive, and the
//     facade's naked-liveness scan (scanCalledLabels,
//     shared with the 6502 backend) recognises JSR.
//   - a6 is reserved as the custom-chip base $DFF000,
//     set by startup and preserved by all generated
//     code, so chipset access is move.w
//     #value,$180(a6)-shaped everywhere. This
//     deliberately breaks the AmigaOS convention
//     (a6 = ExecBase): there is no Exec here after
//     the loader.
//   - Naked / inline asm contract (the existing
//     surface, ported; no new language design): a
//     naked definition emits its body verbatim under
//     the definition name as label, once, only when
//     generated code calls it. Parameters arrive in
//     d0-d3 (pair = two registers), extra longwords
//     on the stack at 4(sp), 8(sp), ... at entry
//     (return address at (sp)), a4 is the static
//     link, a6 is $DFF000, a5 is the caller's frame.
//     Result in d0 (pair d0/d1); the caller masks a
//     scalar result to its declared width. No
//     prologue, frame or generated return: the body
//     must end with its own rts (or jmp), optionally
//     followed by data directives. Callee-saved
//     registers (d4-d7, a2-a3, a5, a6) must be
//     preserved. Parameter names are signature only,
//     not addressable in the body, and !var/&var
//     interpolation is refused, as on 6502 and x86.
//     Inline asm (asm [...] / asm Type [...],
//     including the asm-macro form) is inserted
//     verbatim at the point of use with the same
//     register contract (extra longwords at (sp),
//     4(sp), ...), must balance the stack and
//     preserve callee-saved registers. Asm lines are
//     indented by the emitter unless they carry a
//     label or leading space, because vasm reads a
//     mnemonic in column 0 as a label. '@' in an asm
//     line is replaced by a per-token unique number
//     by the facade label numbering, so local labels
//     can be written label_@; in a naked body '@' is
//     replaced per body. ';' starts a comment.
//   - 68000 arithmetic gaps are runtime helpers,
//     emitted only when used: 32x32->low-32 multiply
//     (mulu is 16x16->32) and unsigned 32/32 divide
//     and modulo (divu is 32/16 and overflows), with
//     the defined division-by-zero rule (quotient
//     $FFFFFFFF, remainder the dividend).
//
// Memory map (fixed, declared):
//   $00000-$003FF  exception vectors, left alone
//   $10000-$127FF  runtime text screen bitplane
//                  (320x256, 1 plane, 40x32 chars)
//   $12800-        runtime Copper list
//   $20000-        program image (code, rodata, data,
//                  BSS zeroed by startup), then the
//                  string/array heap, best-fit with
//                  coalescing and scope release, ceiling
//                  $70000 with a clear trap past it
//                  (red background + halt)
//   $7FFFC         stack top, descending
//
// Print is a bitmap text screen owned by the runtime:
// 1-bitplane 320x256 PAL, embedded 8x8 font (ASCII
// 32-126, derived from DejaVu Sans Mono Bold at 8px,
// thresholded; the table is exported as AMIGA_FONT so
// the test harness can glyph-match screenshots
// against the same pixels), cursor, wrapping and
// scrolling. The font, screen setup and print
// machinery are emitted only when a program actually
// prints (the screen itself is initialised lazily on
// the first character, so a demo that sets up its own
// display and never prints pays nothing). The same
// characters are mirrored to the Paula serial port
// (SERPER 372, 9600 baud PAL 8N1) for real hardware;
// serial capture in FS-UAE is not available (stage-0
// probe), so the mirror is never the test oracle.
// Control characters on screen: LF is newline, CR is
// carriage return, anything else outside 32-126 draws
// as a space; the serial mirror sends the raw byte.
// Program end is exit-by-halt: the background turns
// dark green ($020) and the CPU loops, which also
// gives the harness a completion signal. A runtime
// trap paints the background red ($F00) and halts.
//
// Stage 3 representation, declared: every array
// element and struct field occupies whole longwords --
// 4 bytes for a scalar or a struct reference (a struct
// value is the address of its arena record), 8 for a
// pair (string, word, array: address then length).
// That is the print descriptors' element size on this
// target, so at/change/foreach/arrow/print all read
// the same offsets. Byte arrays and rom-arrays are
// therefore longword-per-element here, not packed
// bytes as on the C64: a rom-array table lives in the
// image as longwords and change refuses it by type, as
// everywhere (packed Byte arrays are the declared
// measured optimisation candidate of the plan, not a
// correctness shortcut). Strings themselves are packed
// bytes. Array, record and string storage comes from
// the heap above the image: best-fit free list,
// coalescing, freed at function exit except the returned
// block, which moves to the caller scope (globals and
// values stored into globals/heap escape to the global
// scope and are never freed), zero-filled
// on allocation so sized arrays and omitted record
// fields read as zero, as on x86 and in the simulator;
// allocation past the $70000 ceiling is a clear
// runtime trap (message on the text screen, red
// background, halt), never silent corruption. In
// AmigaDOS mode the heap is instead a list of segments
// requested from Exec on demand (none at startup, the
// first 16 KiB; growth and return policy at the
// HEAP_SEGMENT_* constants), so a DOS command is not
// bounded by a fixed arena. And the
// trap machinery is why allocating pulls the text
// screen runtime in (lazily initialised: a demo that
// sets up its own display and never prints or traps
// still pays only the font bytes). str_join always
// copies into a fresh arena string. The one-character
// string of a string at/foreach element is a fresh
// arena copy, so poking it cannot reach the original.
// change checks its index against the length before
// evaluating the value, as the simulator does, and
// traps clearly out of range; at does not check, also
// as the simulator. poke/peek are one byte at a real
// Amiga address -- chipset registers included, that is
// the point of the target; there is no low-address
// trap, because $DFF000 and friends are the intended
// targets. Word and long access is composed from
// bytes by the program or by lib/amiga.cazz words,
// big-endian (the 68000's order: the byte at a scalar
// slot's !addr is its most significant byte, unlike
// the little-endian C64/x86 slot), and any word/long
// access at an odd address is a 68000 address error,
// so lib words that do word access declare their even
// alignment requirement. error prints its message and
// source position on the text screen, paints the
// background red and halts. profile/time are
// lib/amiga.cazz words on the CIA-A time-of-day clock
// (see that file for the declared resolution).
//
// AmigaDOS command mode (--amiga-dos, S.amigaDos,
// approved 2026-12-24): the same code generation
// emits a relocatable HUNK executable for the Shell
// instead of the bare-metal ADF image. The source
// carries three vasm sections (CODE, DATA, BSS) and
// vasm -Fhunkexe -kick1hunks turns every absolute
// label reference (globals, string literals, rom
// tables, print descriptors) into RELOC32 entries,
// so the command is position-independent wherever
// AmigaOS LoadSeg places it; calls and branches stay
// PC-relative inside CODE. Entry is the CLI contract:
// a0 = argument line, d0 = its length (usually with
// a trailing LF, not NUL-terminated); a Workbench
// launch (pr_CLI = 0) is recognised, its startup
// message waited for and replied to at exit, and the
// argument line is empty. Startup saves the caller's
// d2-d7/a2-a6, zeroes the BSS, opens dos.library and
// allocates a private 64K stack (the Shell stack is often
// 4-8K, too small for print recursion), and sets
// a6 = ExecBase: that is the DOS-mode naked/inline
// contract, replacing the bare-metal a6 = $DFF000.
// Generated code still never touches a6; the runtime
// and lib/amiga-dos.cazz switch a6 to the DOSBase
// global (__cazz_dosbase) for dos.library calls and
// restore ExecBase after. Print/prin/nl/emit are
// buffered in a 1K BSS buffer and reach dos.library
// Write to Output() -- the Shell console, or wherever
// the user redirected it -- in whole lines (flush on
// LF, when the buffer fills, before a dos-read, and
// at exit/trap), never a Write per prin fragment:
// the AROS console redraws and scrolls per Write at
// A500 speed, so fragment writes are modem-slow.
// Output bytes are unchanged; no bitmap screen, no
// font. Program end
// returns the exit code in d0 (RETURN_OK 0 by
// default, lib words set it; RETURN_WARN 5,
// RETURN_ERROR 10, RETURN_FAIL 20); error, bounds
// and out-of-memory traps print their message and exit
// RETURN_FAIL instead of painting the screen red.
// The two modes refuse each other's forms by name:
// bare-metal hardware asm ($DFF/$BFE/$BFD absolute
// access, the screen-ready flag, naked words from
// lib/amiga.cazz) is a compile error in DOS mode,
// and DOS forms (the __cazz_dos* runtime labels,
// naked words from lib/amiga-dos.cazz) are a compile
// error in bare-metal mode. poke/peek stay plain
// memory access in both modes: what a DOS command
// pokes is its own responsibility, as in C.
//
// Coverage is incremental and refusal is explicit:
// stage 1 is straight-line code (literals, arithmetic,
// comparisons, casts, print/prin/nl/emit of scalars
// and strings); stage 2 adds variables, frames,
// functions with lexical capture, scalar control flow,
// logic and bitwise words, naked and inline asm under
// the contract above; stage 3 adds arrays, structs,
// string operations, foreach/forval, composite print,
// poke/peek and error. Direct self-recursion is not in the
// language today (a function name is registered after
// its body is parsed, so naming it inside the body is
// an unknown word on every target); frames are
// per-activation regardless, and a recursive naked
// body runs today. Imports only ./ast.ts, like the
// other backends; the facade selects this table by
// target and never the other way round.

import {
    S, exit, foreachBinderDef, getLongFromLiteral,
    getReturnTypeOfAWord, getWordDefinition,
    humanReadableType, isArrayLikeType, logError,
    isSignedType, nakedDefinitionOf, numberMask, parseLiteralBigInt,
    printDescriptorFor, printModeOf, promoteNumeric, romArrayBytes,
} from "./ast.ts";
import type {
    Assembly, Context, FunctionSignature, Target, Token, TokenType,
    ValueType, VarDefinitionValue,
} from "./ast.ts";

// Same shape as the classic and x86 Emitter (the facade
// dispatch drives every table through prelude, child
// prelude/epilogue and emit), declared here so this
// module imports only ast.ts.
export type M68kEmitter = {
    prelude?: (token: Token, target: Target) => Assembly;
    childPrelude?: (token: Token, index: number, target: Target) => Assembly | undefined;
    childEpilogue?: (token: Token, index: number, target: Target) => Assembly;
    emit: (token: Token, target: Target) => Assembly;
};

// Fixed addresses of the memory map above.
export const AMIGA_LOAD_ADDR = 0x20000;
export const AMIGA_SCREEN_ADDR = 0x10000;
export const AMIGA_COPPER_ADDR = 0x12800;
export const AMIGA_ARENA_CEILING = 0x70000;
export const AMIGA_SCREEN_COLS = 40;
export const AMIGA_SCREEN_ROWS = 32;

// The 8x8 font, ASCII 32-126, one byte per row, most
// significant bit leftmost. Exported as data so the
// harness glyph-matches screenshots against exactly
// these pixels (docs/amiga-plan.md, tests section).
export const AMIGA_FONT: number[][] = [
    [0, 0, 0, 0, 0, 0, 0, 0], // 32
    [16, 16, 16, 16, 0, 16, 0, 0], // 33
    [40, 40, 0, 0, 0, 0, 0, 0], // 34
    [0, 24, 124, 40, 120, 48, 0, 0], // 35
    [16, 56, 48, 56, 24, 56, 16, 0], // 36
    [96, 80, 120, 56, 20, 8, 0, 0], // 37
    [56, 32, 48, 84, 72, 60, 0, 0], // 38
    [16, 16, 0, 0, 0, 0, 0, 0], // 39
    [16, 16, 48, 16, 16, 16, 0, 0], // 40
    [16, 16, 16, 16, 16, 32, 0, 0], // 41
    [16, 56, 56, 16, 0, 0, 0, 0], // 42
    [0, 16, 16, 124, 16, 16, 0, 0], // 43
    [0, 0, 0, 0, 0, 16, 16, 48], // 44
    [0, 0, 0, 56, 0, 0, 0, 0], // 45
    [0, 0, 0, 0, 0, 16, 0, 0], // 46
    [8, 8, 16, 16, 0, 32, 32, 0], // 47
    [56, 40, 56, 104, 40, 56, 0, 0], // 48
    [48, 16, 16, 16, 16, 56, 0, 0], // 49
    [56, 8, 8, 16, 32, 120, 0, 0], // 50
    [56, 8, 24, 8, 8, 120, 0, 0], // 51
    [24, 24, 40, 40, 120, 8, 0, 0], // 52
    [56, 32, 56, 8, 8, 56, 0, 0], // 53
    [56, 32, 56, 40, 40, 56, 0, 0], // 54
    [56, 8, 24, 16, 16, 32, 0, 0], // 55
    [56, 40, 56, 40, 40, 56, 0, 0], // 56
    [56, 104, 104, 56, 8, 48, 0, 0], // 57
    [0, 0, 16, 0, 0, 16, 0, 0], // 58
    [0, 0, 16, 0, 0, 16, 16, 16], // 59
    [0, 8, 48, 48, 8, 0, 0, 0], // 60
    [0, 0, 120, 0, 120, 0, 0, 0], // 61
    [0, 96, 24, 24, 96, 0, 0, 0], // 62
    [56, 8, 24, 16, 16, 16, 0, 0], // 63
    [0, 56, 104, 92, 84, 92, 32, 56], // 64
    [16, 56, 56, 40, 120, 76, 0, 0], // 65
    [120, 104, 104, 120, 104, 120, 0, 0], // 66
    [24, 32, 32, 32, 32, 24, 0, 0], // 67
    [56, 40, 40, 40, 40, 56, 0, 0], // 68
    [56, 32, 32, 56, 32, 56, 0, 0], // 69
    [56, 32, 32, 56, 32, 32, 0, 0], // 70
    [56, 32, 96, 104, 40, 56, 0, 0], // 71
    [40, 40, 40, 56, 40, 40, 0, 0], // 72
    [56, 16, 16, 16, 16, 56, 0, 0], // 73
    [56, 8, 8, 8, 8, 120, 0, 0], // 74
    [104, 120, 112, 112, 104, 108, 0, 0], // 75
    [32, 32, 32, 32, 32, 60, 0, 0], // 76
    [108, 108, 124, 124, 76, 76, 0, 0], // 77
    [104, 104, 120, 120, 104, 104, 0, 0], // 78
    [56, 40, 104, 104, 40, 56, 0, 0], // 79
    [56, 40, 40, 56, 32, 32, 0, 0], // 80
    [56, 40, 104, 104, 40, 56, 8, 0], // 81
    [120, 104, 104, 120, 104, 108, 0, 0], // 82
    [56, 32, 48, 24, 8, 56, 0, 0], // 83
    [120, 16, 16, 16, 16, 16, 0, 0], // 84
    [104, 104, 104, 104, 104, 56, 0, 0], // 85
    [108, 40, 40, 40, 56, 48, 0, 0], // 86
    [68, 68, 84, 120, 40, 40, 0, 0], // 87
    [104, 56, 16, 48, 56, 104, 0, 0], // 88
    [108, 40, 56, 16, 16, 16, 0, 0], // 89
    [60, 8, 16, 48, 32, 124, 0, 0], // 90
    [16, 16, 16, 16, 16, 24, 0, 0], // 91
    [32, 32, 32, 16, 16, 8, 8, 0], // 92
    [16, 16, 16, 16, 16, 48, 0, 0], // 93
    [48, 40, 0, 0, 0, 0, 0, 0], // 94
    [0, 0, 0, 0, 0, 0, 0, 124], // 95
    [32, 0, 0, 0, 0, 0, 0, 0], // 96
    [0, 0, 56, 56, 104, 56, 0, 0], // 97
    [32, 32, 56, 40, 40, 56, 0, 0], // 98
    [0, 0, 56, 32, 32, 56, 0, 0], // 99
    [8, 8, 56, 104, 104, 56, 0, 0], // 100
    [0, 0, 56, 120, 96, 56, 0, 0], // 101
    [16, 16, 56, 16, 16, 16, 0, 0], // 102
    [0, 0, 56, 104, 104, 56, 8, 56], // 103
    [32, 32, 56, 40, 40, 40, 0, 0], // 104
    [0, 0, 48, 16, 16, 60, 0, 0], // 105
    [0, 0, 48, 16, 16, 16, 16, 48], // 106
    [32, 32, 40, 48, 56, 40, 0, 0], // 107
    [48, 48, 48, 48, 16, 24, 0, 0], // 108
    [0, 0, 120, 92, 84, 84, 0, 0], // 109
    [0, 0, 56, 40, 40, 40, 0, 0], // 110
    [0, 0, 56, 104, 104, 56, 0, 0], // 111
    [0, 0, 56, 40, 40, 56, 32, 32], // 112
    [0, 0, 56, 104, 104, 56, 8, 8], // 113
    [0, 0, 60, 48, 32, 32, 0, 0], // 114
    [0, 0, 56, 48, 24, 56, 0, 0], // 115
    [0, 16, 120, 16, 16, 24, 0, 0], // 116
    [0, 0, 40, 40, 40, 56, 0, 0], // 117
    [0, 0, 104, 40, 56, 48, 0, 0], // 118
    [0, 0, 68, 84, 120, 40, 0, 0], // 119
    [0, 0, 40, 48, 48, 40, 0, 0], // 120
    [0, 0, 104, 40, 56, 16, 16, 96], // 121
    [0, 0, 56, 16, 32, 56, 0, 0], // 122
    [16, 16, 48, 16, 16, 24, 0, 0], // 123
    [16, 16, 16, 16, 16, 16, 16, 0], // 124
    [16, 16, 24, 16, 16, 48, 0, 0], // 125
    [0, 0, 0, 120, 0, 0, 0, 0], // 126
];

// Which runtime routines the program being compiled
// uses, so a program that never prints carries no
// print code. Reset by the prog prelude, which the
// facade runs before any child; read by the prog
// emit, after every child.
const usedRuntime = new Set<
    "print" | "print_signed32" | "print_int64" | "lf" | "emit"
    | "mul" | "smul32" | "mul64" | "divmod" | "divmod64" | "sdivmod32"
    | "sdivmod64" | "alloc" | "join" | "num2str" | "num2str64"
    | "snum2str64" | "bool2str" | "trap">();

// rom-array tables collected during emission, emitted
// as longword rows in the image by the prog emit.
// Reset by the prog prelude.
const romTables: { label: string, bytes: number[] }[] = [];

// AmigaDOS command mode (see the header): the same
// emitters, a different startup, print sink, trap
// exit and section layout.
function dosMode(): boolean {
    return S.amigaDos;
}

// Whether the text runtime (putc/write: the bitmap
// screen bare-metal, dos.library Write in DOS mode)
// is needed: printing, or a trap that must show its
// message (allocation, bounds, error).
function screenNeeded(): boolean {
    return usedRuntime.has("print") || usedRuntime.has("lf")
        || usedRuntime.has("emit") || usedRuntime.has("alloc")
        || usedRuntime.has("join") || usedRuntime.has("num2str")
        || usedRuntime.has("num2str64") || usedRuntime.has("snum2str64")
        || usedRuntime.has("bool2str") || usedRuntime.has("trap");
}

function unsupported(token: Token, stage: string): never {
    logError(token.loc,
        `'${token.sourceTxt}' (${token.type}) is not yet supported on amiga: ${stage} (docs/amiga-plan.md)`);
    exit();
}

// An instruction outside the covered set. The child
// prelude returns undefined for every child, so the
// facade generates no code for the subtree and the
// error names this instruction, not something in it.
function notYet(stage: string): M68kEmitter {
    return {
        childPrelude: () => undefined,
        emit: (token) => unsupported(token, stage),
    };
}

const COMPILE_TIME_ONLY =
    "a compile-time form with no runtime representation";

// A pair value travels in d0/d1: address+length for a
// string/array/word, low+high longword for the stage-1
// 64-bit integers 2Long/S2Long (memory layout [lo][hi],
// the simulator's pair order). Every pair mechanism --
// slots, call staging, array elements, struct fields,
// foreach binders -- therefore carries a 2Long as it
// carries a string pair; only the operations interpret
// the two longwords.
function isPairType(type: ValueType): boolean {
    return type === "string" || type === "2long" || type === "s2long"
        || (type instanceof Array
            && (type[0] === "array" || type[0] === "romarray" || type[0] === "word"));
}

function isPair64Type(type: ValueType | undefined): boolean {
    return type === "2long" || type === "s2long";
}

// The stage-1 types: signed variants (SByte raw masked
// to 8 bit in d0, SNumber/SLong the full 32-bit
// register, signed interpretation at the use site) and
// the 64-bit pair. A binary operator involving one
// takes the conversion path below; existing unsigned
// code keeps its exact instruction sequences (golden).
function isNewIntType(type: ValueType | undefined): boolean {
    return type === "sbyte" || type === "snumber" || type === "slong"
        || isPair64Type(type);
}

function widthM68k(type: ValueType): number {
    if (type === "byte" || type === "sbyte" || type === "bool") return 8;
    if (isPair64Type(type)) return 64;
    return 32;
}

// Mask d0 to the width of a result type, restoring
// the register invariant after an operation that can
// exceed it. Number, Long, SNumber, SLong and addr are
// the full 32-bit register and need nothing; a pair64
// result is already both longwords.
function maskResultAsm(type: ValueType): Assembly {
    if (type === "byte" || type === "bool") {
        return ["\tandi.l #$ff,d0\t; mask Byte/Bool result"];
    }
    if (type === "sbyte") {
        return ["\tandi.l #$ff,d0\t; mask SByte result"];
    }
    return [];
}

// Sign-extend an SByte in reg to the full longword
// (68000 ext.w then ext.l; extb.l is 68020).
function extSByteAsm(reg: string): Assembly {
    return [`\text.w ${reg}\t; sign-extend SByte`, `\text.l ${reg}`];
}

// Convert a scalar operand in reg to a scalar result
// type: sign-extend SByte into a 32-bit result, mask a
// 32-bit (or pair64 low) source into an 8-bit result.
// A pair64 source arrives with its low longword in reg.
function convertScalarAsm(reg: string, from: ValueType, to: ValueType): Assembly {
    if (from === "sbyte" && widthM68k(to) === 32) return extSByteAsm(reg);
    if (widthM68k(from) > 8 && widthM68k(to) === 8) {
        return [`\tandi.l #$ff,${reg}\t; truncate to ${humanReadableType(to)}`];
    }
    return [];
}

// Convert an operand to a pair64 result in lo/hi: a
// pair64 source is already there, a signed scalar
// sign-extends (hi is 0 or -1 by the sign), an unsigned
// scalar zero-extends.
function convertPairAsm(
    lo: string, hi: string, from: ValueType,
): Assembly {
    if (isPair64Type(from)) return [];
    const lines: Assembly = [];
    if (from === "sbyte") lines.push(...extSByteAsm(lo));
    if (isSignedType(from)) {
        lines.push(
            `\tmoveq #0,${hi}\t; sign extension high longword`,
            `\ttst.l ${lo}`,
            `\tsmi ${hi}\t; $ff if negative`,
            `\text.w ${hi}`,
            `\text.l ${hi}`,
        );
    } else {
        lines.push(`\tmoveq #0,${hi}\t; zero extension high longword`);
    }
    return lines;
}

// Whether printing this type can reach a signed-32 kind
// (9/10/11) or a 64-bit kind (12/13), through arrays
// and struct fields: those print dispatches and helpers
// are emitted only then, so a program printing only the
// old types keeps its exact runtime (golden corpus).
function printNeedsInt(
    context: Context, type: ValueType,
): { signed32: boolean, int64: boolean } {
    const found = { signed32: false, int64: false };
    const seen = new Set<string>();
    const walk = (t: ValueType): void => {
        if (t === "sbyte" || t === "snumber" || t === "slong") {
            found.signed32 = true;
        }
        if (isPair64Type(t)) found.int64 = true;
        if (isArrayLikeType(t)) walk(t[1]);
        if (t instanceof Array && t[0] === "usertype" && !seen.has(t[1])) {
            seen.add(t[1]);
            const def = getWordDefinition(context, t[1]);
            if (def?.type === "struct") {
                for (const element of def.elements) {
                    walk(element.def.out ?? element.type);
                }
            }
        }
    };
    walk(type);
    return found;
}

// Spill the left operand of a binary operator: one
// longword, or both of a pair64 (hi on top).
function spillLeftAsm(token: Token): Assembly {
    return isPair64Type(getReturnTypeOfAWord(token.childs[0]))
        ? ["\tmove.l d0,-(sp)\t; spill left operand (low)",
            "\tmove.l d1,-(sp)\t; spill left operand (high)"]
        : ["\tmove.l d0,-(sp)\t; spill left operand"];
}

function binaryChildEpilogue(token: Token, childIndex: number): Assembly {
    return childIndex === 0 ? spillLeftAsm(token) : [];
}

// Retrieve both operands of a binary operator over a
// stage-1 type: right (arrived in d0/d1) moves to
// d2/d3, left pops into d0/d1. Scalar operands occupy
// d0 and d2; pair64 operands d0/d1 and d2/d3.
function retrieveOperandsAsm(token: Token): Assembly {
    const leftType = getReturnTypeOfAWord(token.childs[0]);
    const rightType = getReturnTypeOfAWord(token.childs[1]);
    const lines: Assembly = [`\tmove.l d0,d2\t; right operand`];
    if (isPair64Type(rightType)) lines.push("\tmove.l d1,d3");
    if (isPair64Type(leftType)) {
        lines.push("\tmove.l (sp)+,d1\t; left operand (high)",
            "\tmove.l (sp)+,d0\t; left operand (low)");
    } else {
        lines.push("\tmove.l (sp)+,d0\t; left operand");
    }
    return lines;
}

function hasNewOperand(token: Token): boolean {
    return isNewIntType(getReturnTypeOfAWord(token.childs[0]))
        || isNewIntType(getReturnTypeOfAWord(token.childs[1]));
}


// ---------------------------------------------------------------------------
// Frame layouts
//
// One layout pass over the whole program, run from the
// prog prelude before any code is emitted: every
// function context gets a frame (parameter slots
// first, then the locals of the function and of every
// block inside it), globals get BSS labels, signatures
// get code labels. Emission then only reads the
// layouts, so a call site never needs to know whether
// the definition was emitted yet. Slot offsets are
// distances below a5: -4(a5) is the static link, the
// first slot's top longword is at -8(a5); a scalar
// slot is that longword, a pair slot is address at
// -(offset+4)(a5) and length at -offset(a5), address
// at the lower address as declared.
// ---------------------------------------------------------------------------

type Slot = {
    offset: number,
    type: ValueType,
};

type FrameInfo = {
    context: Context,
    // The lexically enclosing function's frame, reached
    // through the static link; undefined for the program.
    parentFrame: FrameInfo | undefined,
    slots: Map<VarDefinitionValue, Slot>,
    nextOffset: number,
    size: number,
    // Function frames only.
    name?: string,
    signature?: FunctionSignature,
    label?: string,
    bodyLabel?: string,
    endLabel?: string,
    afterLabel?: string,
    paramDecls?: Set<Token>,
    heapScopeOffset?: number,
};

let progFrame: FrameInfo;
const frameByContext = new Map<Context, FrameInfo>();
const globalLabels = new Map<VarDefinitionValue, string>();
const signatureLabels = new Map<FunctionSignature, string>();
let functionCounter = 0;
let globalCounter = 0;
// Heap stage parameters, empirical and tunable: 8-byte
// alignment, 16-byte header (size, link, owner,
// segment in DOS mode, unused pad bare-metal), smallest
// block/remainder worth splitting 16 bytes. AmigaDOS
// heap segments: none at startup, the first segment is
// HEAP_SEGMENT_INITIAL (16 KiB; on a 512 KiB machine
// even 64 KiB up front would be an eighth of RAM);
// each growth segment is the current total capacity
// clamped to [INITIAL, MAX], so segments run 16, 16,
// 32, 64, 128, 256 KiB and the capacity doubles until
// the cap. A request larger than the growth segment
// gets a dedicated exact-size segment, returned whole
// when it empties. AllocMem refusal retries halving
// down to the exact need; only then does allocation
// trap. Empty segments return with FreeMem at scope
// exit only when the retained empty space exceeds
// max(INITIAL, half the peak capacity): smallest
// first, the largest empty segment stays as cache.
// Bare-metal keeps the fixed arena above the image
// with its $70000 ceiling, unchanged.
const HEAP_ALIGN = 8;
const HEAP_HEADER = 16;
const HEAP_SPLIT_MIN = 16;
const HEAP_SEGMENT_INITIAL = 16 * 1024;
const HEAP_SEGMENT_MAX = 256 * 1024;
const HEAP_SEGMENT_HEADER = 32; // descriptor at segment base
let programAllocates = false;

// The frame stack during emission: the program frame
// at the bottom, one entry per function body being
// emitted. The facade compiles depth-first, so
// prelude/emit push and pop in exact nesting order.
const frameStack: FrameInfo[] = [];

// Per-foreach scan state (cursor, end, index longwords
// in the enclosing function frame, at these distances
// below a5), allocated by the layout walk so a
// recursive call re-entering the same foreach gets its
// own scan in its own activation.
const foreachSlots = new Map<Token,
    { cursor: number, end: number, index: number }>();

function currentFrame(): FrameInfo {
    return frameStack[frameStack.length - 1];
}

function longwordCount(type: ValueType): number {
    return isPairType(type) ? 2 : 1;
}

function newFrame(
    context: Context, parentFrame: FrameInfo | undefined,
): FrameInfo {
    const frame: FrameInfo = {
        context,
        parentFrame,
        slots: new Map(),
        nextOffset: 8, // -4(a5) is the static link
        size: 4,
    };
    frameByContext.set(context, frame);
    return frame;
}

function assignSlot(frame: FrameInfo, def: VarDefinitionValue): Slot {
    let slot = frame.slots.get(def);
    if (slot === undefined) {
        slot = { offset: frame.nextOffset, type: def.out };
        frame.nextOffset += 4 * longwordCount(def.out);
        frame.slots.set(def, slot);
    }
    return slot;
}

// Register every value definition of one context in
// the frame that owns it. Called once per context,
// when the layout walk first meets it; definitions are
// allocated whether or not their initializer has been
// reached, so slot offsets never depend on statement
// order.
const registeredContexts = new Set<Context>();

function registerContextVars(context: Context, frame: FrameInfo): void {
    if (registeredContexts.has(context)) return;
    registeredContexts.add(context);

    for (const def of Object.values(context.varsDefinition)) {
        if (def.type !== "value" || def.simOnly) continue;
        if (def.global && frame === progFrame) {
            if (!globalLabels.has(def)) {
                globalLabels.set(def, `__cazz_var${globalCounter++}`);
            }
        } else if (!frame.slots.has(def)) {
            assignSlot(frame, def);
        }
    }
}

// The frame context that owns a context: the nearest
// enclosing function body context, or the program root.
function owningFrameContext(context: Context): Context {
    let current: Context | undefined = context;
    while (current !== undefined) {
        if (current.element?.type === "ref_block") return current;
        if (current.parent === undefined) return current;
        current = current.parent;
    }
    return context;
}

function prepareLayouts(prog: Token): void {
    frameByContext.clear();
    globalLabels.clear();
    signatureLabels.clear();
    registeredContexts.clear();
    foreachSlots.clear();
    frameStack.length = 0;
    functionCounter = 0;
    globalCounter = 0;

    progFrame = newFrame(prog.context!, undefined);
    registerContextVars(prog.context!, progFrame);
    programAllocates = false;
    const allocScan = (token: Token): void => {
        if (["array", "array_block", "record", "str_join",
            "cast_string", "cast_word", "at", "foreach"].includes(token.type)) {
            programAllocates = true;
        }
        for (const child of token.childs) allocScan(child);
    };
    for (const child of prog.childs) allocScan(child);

    const walk = (token: Token, frame: FrameInfo): void => {
        if (token.simBody) return;

        // A struct declaration's fields are not
        // variables; the declaration emits no code and
        // its subtree claims no slots.
        if (token.type === "struct") return;

        if (token.type === "lit_word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function") {
                // Macros and asm macros expand at the
                // call site; a naked body is emitted
                // verbatim with the runtime. None has a
                // frame here.
                if (def.isMacro || token.functionSignature?.asmMacro) return;
                if (def.naked) {
                    if (token.functionSignature !== undefined) {
                        signatureLabels.set(token.functionSignature, token.txt);
                    }
                    return;
                }

                const signature = token.functionSignature;
                const body = token.childs[0];
                if (signature === undefined || body?.type !== "ref_block"
                    || body.context === undefined) {
                    return;
                }
                if (!signatureLabels.has(signature)) {
                    signatureLabels.set(signature, `__cazz_fn${functionCounter++}`);
                }

                let fnFrame = frameByContext.get(body.context);
                if (fnFrame === undefined) {
                    fnFrame = newFrame(body.context, frame);
                    fnFrame.name = token.txt;
                    fnFrame.signature = signature;
                    fnFrame.label = signatureLabels.get(signature);
                    fnFrame.bodyLabel = `${fnFrame.label}_body`;
                    fnFrame.endLabel = `${fnFrame.label}_end`;
                    fnFrame.afterLabel = `${fnFrame.label}_after`;

                    // Parameter declarations are the
                    // first ins.length children, in
                    // reverse source order; slots follow
                    // signature order.
                    const decls = body.childs.slice(0, signature.ins.length);
                    fnFrame.paramDecls = new Set(decls);
                    const names = decls.map(decl => decl.txt).reverse();
                    names.forEach((name, index) => {
                        const paramDef = body.context!.varsDefinition[name];
                        if (paramDef?.type === "value" && !fnFrame!.slots.has(paramDef)) {
                            const slot = assignSlot(fnFrame!, paramDef);
                            slot.type = signature.ins[index];
                        }
                    });
                    registerContextVars(body.context, fnFrame);
                }
                for (const child of body.childs) walk(child, fnFrame);
                return;
            }

            // A value definition: its context's
            // variables belong to the current frame, its
            // initializer is walked in the same frame.
            if (token.context !== undefined
                && owningFrameContext(token.context) === frame.context) {
                registerContextVars(token.context, frame);
            }
            for (const child of token.childs) walk(child, frame);
            return;
        }

        if (token.type === "foreach" && !foreachSlots.has(token)) {
            foreachSlots.set(token, {
                cursor: frame.nextOffset,
                end: frame.nextOffset + 4,
                index: frame.nextOffset + 8,
            });
            frame.nextOffset += 12;
        }

        if (token.context !== undefined
            && owningFrameContext(token.context) === frame.context) {
            registerContextVars(token.context, frame);
        }
        for (const child of token.childs) walk(child, frame);
    };

    for (const child of prog.childs) walk(child, progFrame);

    for (const frame of frameByContext.values()) {
        if (programAllocates && frame !== progFrame) {
            frame.heapScopeOffset = frame.nextOffset + 4;
            frame.nextOffset += 8;
        }
        frame.size = Math.max(4, frame.nextOffset - 4);
    }
}

// Steps of static-link walking from the current frame
// to the frame that owns a definition, or undefined
// when that frame is not a lexical ancestor (which
// scope rules should already have prevented).
function frameStepsTo(target: FrameInfo): number | undefined {
    let steps = 0;
    let frame: FrameInfo | undefined = currentFrame();
    while (frame !== undefined) {
        if (frame === target) return steps;
        frame = frame.parentFrame;
        steps++;
    }
    return undefined;
}

// Load the base address of a variable's slot into a0
// (the one scratch register slot access uses; it never
// holds a value across a statement). Returns the
// displacements of the value longword and, for a
// pair, the length longword from a0.
function slotBaseAsm(
    token: Token, def: VarDefinitionValue,
): { lines: Assembly, disp: number, lenDisp: number } {
    const globalLabel = globalLabels.get(def);
    if (globalLabel !== undefined) {
        // A global pair is address at the label, length
        // 4 bytes above it; a frame pair is address at
        // -(offset+4)(a5), length at -offset(a5).
        return { lines: [`\tlea ${globalLabel},a0`], disp: 0, lenDisp: 4 };
    }

    const ownerContext = owningFrameContext(def.token.context ?? token.context!);
    const ownerFrame = frameByContext.get(ownerContext);
    const slot = ownerFrame?.slots.get(def);
    if (ownerFrame === undefined || slot === undefined) {
        logError(token.loc,
            `cannot find the frame slot of '${token.txt}' on amiga, compiler error`);
        exit();
    }

    const steps = frameStepsTo(ownerFrame);
    if (steps === undefined) {
        logError(token.loc,
            `'${token.txt}' is not in a lexically enclosing frame on amiga, compiler error`);
        exit();
    }

    const lines: Assembly = ["\tmovea.l a5,a0"];
    for (let i = 0; i < steps; i++) {
        lines.push("\tmovea.l -4(a0),a0\t; static link");
    }
    const disp = isPairType(def.out) ? -(slot.offset + 4) : -slot.offset;
    return { lines, disp, lenDisp: disp + 4 };
}

function heapEscapeAsm(type: ValueType, reg = "d0"): Assembly {
    if (!programAllocates) return [];
    if (!isPairType(type)
        && !(type instanceof Array && type[0] === "usertype")) return [];
    usedRuntime.add("alloc");
    return [
        `\tmove.l ${reg},-(sp)\t; heap escape to global scope`,
        "\tjsr __cazz_heap_escape",
        "\tlea 4(sp),sp",
    ];
}

function loadVarAsm(token: Token, def: VarDefinitionValue): Assembly {
    const { lines, disp, lenDisp } = slotBaseAsm(token, def);
    lines.push(`\tmove.l ${disp}(a0),d0`);
    if (isPairType(def.out)) {
        lines.push(`\tmove.l ${lenDisp}(a0),d1`);
    }
    return lines;
}

function storeVarAsm(token: Token, def: VarDefinitionValue): Assembly {
    const escape = globalLabels.has(def) && currentFrame() !== progFrame
        ? heapEscapeAsm(def.out) : [];
    const { lines, disp, lenDisp } = slotBaseAsm(token, def);
    lines.unshift(...escape);
    lines.push(`\tmove.l d0,${disp}(a0)`);
    if (isPairType(def.out)) {
        lines.push(`\tmove.l d1,${lenDisp}(a0)`);
    }
    return lines;
}

// ---------------------------------------------------------------------------
// Call argument placement
//
// Arguments are evaluated left to right, each result
// staged on the stack (a pair stages address, then
// length, so the staged longwords read in reverse
// from the stack top). Placement loads the first four
// longwords into d0-d3 and copies any further
// longwords to an outgoing area below the staged
// ones, first extra at (sp) at the jsr; the staged
// area above it is dead until the cleanup after the
// call removes both. The same placement serves inline
// asm, whose extra longwords sit at (sp), 4(sp), ...
// at the body. Returns the byte count to remove from
// sp after the call or body.
// ---------------------------------------------------------------------------

const ARG_REGS = ["d0", "d1", "d2", "d3"];

function placementAsm(longwords: number): { lines: Assembly, cleanup: number } {
    const lines: Assembly = [];
    const inRegs = Math.min(longwords, ARG_REGS.length);

    if (longwords > ARG_REGS.length) {
        const extra = longwords - ARG_REGS.length;
        lines.push(`\tlea ${-extra * 4}(sp),sp\t; outgoing stack arguments`);
        for (let i = ARG_REGS.length; i < longwords; i++) {
            const source = extra * 4 + (longwords - 1 - i) * 4;
            const dest = (i - ARG_REGS.length) * 4;
            lines.push(`\tmove.l ${source}(sp),d0`);
            lines.push(`\tmove.l d0,${dest}(sp)`);
        }
        for (let i = 0; i < inRegs; i++) {
            const source = extra * 4 + (longwords - 1 - i) * 4;
            lines.push(`\tmove.l ${source}(sp),${ARG_REGS[i]}`);
        }
        return { lines, cleanup: (longwords + extra) * 4 };
    }

    for (let i = 0; i < inRegs; i++) {
        lines.push(`\tmove.l ${(longwords - 1 - i) * 4}(sp),${ARG_REGS[i]}`);
    }
    if (longwords > 0) {
        lines.push(`\tlea ${longwords * 4}(sp),sp\t; staged arguments consumed`);
    }
    return { lines, cleanup: 0 };
}

// ---------------------------------------------------------------------------
// Arithmetic and comparisons
// ---------------------------------------------------------------------------

// plus/minus: left operand spilled, right in d0. A
// stage-1 operand converts both sides to the result
// type first: a pair64 result adds/subtracts low then
// high with the carry (addx/subx), a scalar result
// sign-extends an SByte operand into 32 bit.
function addSubEmitter(op: "add" | "sub"): M68kEmitter {
    return {
        childEpilogue: binaryChildEpilogue,

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            if (!hasNewOperand(token)) {
                const lines: Assembly = op === "add"
                    ? ["\tmove.l (sp)+,d1", "\tadd.l d1,d0"]
                    : ["\tmove.l (sp)+,d1", "\tsub.l d0,d1", "\tmove.l d1,d0"];
                lines.push(...maskResultAsm(resultType));
                return lines;
            }
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const lines = retrieveOperandsAsm(token);
            if (isPair64Type(resultType)) {
                lines.push(
                    ...convertPairAsm("d0", "d1", leftType),
                    ...convertPairAsm("d2", "d3", rightType),
                    `\t${op}.l d2,d0`,
                    `\t${op}x.l d3,d1\t; high longword with carry`,
                );
            } else {
                lines.push(
                    ...convertScalarAsm("d0", leftType, resultType),
                    ...convertScalarAsm("d2", rightType, resultType),
                    `\t${op}.l d2,d0`,
                    ...maskResultAsm(resultType),
                );
            }
            return lines;
        },
    };
}

// Multiply through the 32x32 runtime helper (the
// 68000 mulu is 16x16->32). Commutative, so the
// spilled left operand goes straight into d1. A
// pair64 result goes through the 64-bit helper; a
// scalar stage-1 result sign-extends SByte operands
// first (SByte*SByte is SNumber, the low 32 bits of
// the signed product).
function multEmitter(): M68kEmitter {
    return {
        childEpilogue: binaryChildEpilogue,

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            if (!hasNewOperand(token)) {
                usedRuntime.add("mul");
                return [
                    "\tmove.l (sp)+,d1",
                    "\tjsr __cazz_mul32",
                    ...maskResultAsm(resultType),
                ];
            }
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const lines = retrieveOperandsAsm(token);
            if (isPair64Type(resultType)) {
                usedRuntime.add("mul64");
                lines.push(
                    ...convertPairAsm("d0", "d1", leftType),
                    ...convertPairAsm("d2", "d3", rightType),
                    "\tjsr __cazz_mul64",
                );
            } else {
                // Signed scalar product: negative operands
                // carry $FFFF high halves, whose partial
                // products overflow 16 bit before the
                // <<16 truncation, so this path uses the
                // explicitly truncating helper below.
                usedRuntime.add("smul32");
                lines.push(
                    ...convertScalarAsm("d0", leftType, resultType),
                    ...convertScalarAsm("d2", rightType, resultType),
                    "\tmove.l d2,d1",
                    "\tjsr __cazz_smul32",
                    ...maskResultAsm(resultType),
                );
            }
            return lines;
        },
    };
}

// Division and modulo through the runtime helpers,
// with the defined division-by-zero rule inside them
// (quotient all ones, remainder the dividend, at the
// result width). Number and Long are both 32 bit here,
// so the unsigned path needs no operand truncation
// (the declared width coincidence of plan decision 4).
// A signed scalar result sign-extends both operands to
// 32 bit and divides truncated toward zero through
// __cazz_sdivmod32 (an SByte quotient masks back to 8
// bit, so -128 / -1 wraps); a pair64 result converts
// both operands to the pair and uses the 64-bit
// helpers, signed for S2Long.
function divModEmitter(isMod: boolean): M68kEmitter {
    return {
        childEpilogue: binaryChildEpilogue,

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            if (!hasNewOperand(token)) {
                usedRuntime.add("divmod");
                return [
                    "\tmove.l d0,d1\t; divisor",
                    "\tmove.l (sp)+,d0\t; dividend",
                    "\tjsr __cazz_udivmod32",
                    ...(isMod ? ["\tmove.l d1,d0\t; remainder"] : []),
                    ...maskResultAsm(resultType),
                ];
            }
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const lines = retrieveOperandsAsm(token);
            if (isPair64Type(resultType)) {
                const signed = isSignedType(resultType);
                usedRuntime.add(signed ? "sdivmod64" : "divmod64");
                lines.push(
                    ...convertPairAsm("d0", "d1", leftType),
                    ...convertPairAsm("d2", "d3", rightType),
                    `\tjsr __cazz_${signed ? "s" : "u"}divmod64`,
                );
                if (isMod) {
                    lines.push("\tmove.l d2,d0\t; remainder (low)",
                        "\tmove.l d3,d1\t; remainder (high)");
                }
            } else {
                // A scalar result with a stage-1 operand
                // is always signed (promotion: signed
                // wins), so the signed helper serves all.
                usedRuntime.add("sdivmod32");
                // Convert to the result type first (a
                // Byte operand of an SByte division
                // reinterprets at 8 bit), then
                // sign-extend the result width to 32.
                lines.push(
                    ...convertScalarAsm("d0", leftType, resultType),
                    ...convertScalarAsm("d2", rightType, resultType),
                    ...(resultType === "sbyte"
                        ? [...extSByteAsm("d0"), ...extSByteAsm("d2")] : []),
                    "\tmove.l d2,d1\t; divisor",
                    "\tjsr __cazz_sdivmod32",
                    ...(isMod ? ["\tmove.l d1,d0\t; remainder"] : []),
                    ...maskResultAsm(resultType),
                );
            }
            return lines;
        },
    };
}

// Comparisons: cmp.l d0,d1 computes left - right, so
// the unsigned branches read directly. With a stage-1
// operand both sides convert to the promoted type
// (signed wins at equal rank): a scalar promotion
// sign-extends to 32 bit and branches signed, a pair64
// promotion compares the high longwords (signed for
// S2Long, unsigned for 2Long) and then the low
// longwords unsigned.
function comparisonEmitter(branch: string): M68kEmitter {
    const signedBranch: Record<string, string> = {
        blo: "blt", bls: "ble", beq: "beq", bhi: "bgt", bhs: "bge",
    };
    return {
        childEpilogue: binaryChildEpilogue,

        emit: (token) => {
            if (!hasNewOperand(token)) {
                return [
                    "\tmove.l (sp)+,d1",
                    "\tcmp.l d0,d1",
                    `\t${branch} __cazz_cmp_true_@`,
                    "\tmoveq #0,d0",
                    "\tbra __cazz_cmp_end_@",
                    "__cazz_cmp_true_@:",
                    "\tmoveq #1,d0",
                    "__cazz_cmp_end_@:",
                ];
            }
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const promoted = promoteNumeric(leftType, rightType);
            const lines = retrieveOperandsAsm(token);
            if (isPair64Type(promoted)) {
                lines.push(
                    ...convertPairAsm("d0", "d1", leftType),
                    ...convertPairAsm("d2", "d3", rightType),
                );
                if (branch === "beq") {
                    lines.push(
                        "\tcmp.l d2,d0",
                        "\tbne __cazz_cmp_false_@",
                        "\tcmp.l d3,d1",
                        "\tbeq __cazz_cmp_true_@",
                        "__cazz_cmp_false_@:",
                        "\tmoveq #0,d0",
                        "\tbra __cazz_cmp_end_@",
                        "__cazz_cmp_true_@:",
                        "\tmoveq #1,d0",
                        "__cazz_cmp_end_@:",
                    );
                } else {
                    const hiLess = isSignedType(promoted) ? "blt" : "blo";
                    const hiGreater = isSignedType(promoted) ? "bgt" : "bhi";
                    // branch is the unsigned low-longword
                    // test; the high test decides first
                    // unless the highs are equal. lt/lteq
                    // are true when hi is less, gt/gteq
                    // when hi is greater.
                    const trueOnLess = branch === "blo" || branch === "bls";
                    lines.push(
                        "\tcmp.l d3,d1\t; high longwords",
                        `\t${trueOnLess ? hiLess : hiGreater} __cazz_cmp_true_@`,
                        `\t${trueOnLess ? hiGreater : hiLess} __cazz_cmp_false_@`,
                        "\tcmp.l d2,d0\t; low longwords, unsigned",
                        `\t${branch} __cazz_cmp_true_@`,
                        "__cazz_cmp_false_@:",
                        "\tmoveq #0,d0",
                        "\tbra __cazz_cmp_end_@",
                        "__cazz_cmp_true_@:",
                        "\tmoveq #1,d0",
                        "__cazz_cmp_end_@:",
                    );
                }
            } else {
                // Convert to the promoted type first (a
                // Byte operand of an SByte comparison
                // reinterprets at 8 bit), then
                // sign-extend the promoted width to 32.
                lines.push(
                    ...convertScalarAsm("d0", leftType, promoted),
                    ...convertScalarAsm("d2", rightType, promoted),
                    ...(promoted === "sbyte"
                        ? [...extSByteAsm("d0"), ...extSByteAsm("d2")] : []),
                    "\tcmp.l d2,d0",
                    `\t${signedBranch[branch]} __cazz_cmp_true_@`,
                    "\tmoveq #0,d0",
                    "\tbra __cazz_cmp_end_@",
                    "__cazz_cmp_true_@:",
                    "\tmoveq #1,d0",
                    "__cazz_cmp_end_@:",
                );
            }
            return lines;
        },
    };
}


// Bitwise band/bor/bxor: left operand spilled, right
// in d0, mask to the result width (Byte op Byte stays
// Byte, mixed widens, as everywhere). A stage-1
// operand converts to the result type first (an SByte
// sign-extends into a 32-bit or pair64 result, as the
// simulator's conversion does).
function bitwiseEmitter(op: "and" | "or" | "eor"): M68kEmitter {
    return {
        childEpilogue: binaryChildEpilogue,

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            if (!hasNewOperand(token)) {
                return [
                    "\tmove.l (sp)+,d1",
                    `\t${op}.l d1,d0`,
                    ...maskResultAsm(resultType),
                ];
            }
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const lines = retrieveOperandsAsm(token);
            if (isPair64Type(resultType)) {
                lines.push(
                    ...convertPairAsm("d0", "d1", leftType),
                    ...convertPairAsm("d2", "d3", rightType),
                    `\t${op}.l d2,d0`,
                    `\t${op}.l d3,d1`,
                );
            } else {
                lines.push(
                    ...convertScalarAsm("d0", leftType, resultType),
                    ...convertScalarAsm("d2", rightType, resultType),
                    `\t${op}.l d2,d0`,
                    ...maskResultAsm(resultType),
                );
            }
            return lines;
        },
    };
}

// Shifts keep the left type; a count at or past the
// result width yields 0, the language rule. The
// hardware count is modulo 64, so the guard is what
// keeps that from leaking through. A signed shr is
// arithmetic (asr; a pair64 shifts through the carry
// in a loop, as does shl and the unsigned shr). A
// negative count reads as its raw masked value, at
// least 128, so the unsigned guard already yields 0;
// a pair64 count with a nonzero high longword is past
// every width too.
function shiftEmitter(op: "lsl" | "lsr"): M68kEmitter {
    return {
        childEpilogue: binaryChildEpilogue,

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            if (!hasNewOperand(token)) {
                const width = resultType === "byte" ? 8 : 32;
                return [
                    "\tmove.l d0,d2\t; shift count",
                    "\tmove.l (sp)+,d0\t; value",
                    `\tcmpi.l #${width},d2`,
                    "\tbhs __cazz_shift_zero_@",
                    `\t${op}.l d2,d0`,
                    "\tbra __cazz_shift_end_@",
                    "__cazz_shift_zero_@:",
                    "\tmoveq #0,d0\t; shift at or past the width is 0",
                    "__cazz_shift_end_@:",
                    ...maskResultAsm(resultType),
                ];
            }
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const countType = getReturnTypeOfAWord(token.childs[1]);
            const width = widthM68k(resultType);
            const spillBytes = isPair64Type(leftType) ? 8 : 4;
            const lines: Assembly = [
                "\tmove.l d0,d2\t; shift count (low)",
                ...(isPair64Type(countType)
                    ? ["\ttst.l d1\t; count high longword",
                        "\tbne __cazz_shift_zero_@"]
                    : []),
                `\tcmpi.l #${width},d2`,
                "\tbhs __cazz_shift_zero_@",
                ...(isPair64Type(leftType)
                    ? ["\tmove.l (sp)+,d1\t; value (high)",
                        "\tmove.l (sp)+,d0\t; value (low)"]
                    : ["\tmove.l (sp)+,d0\t; value"]),
            ];
            if (isPair64Type(resultType)) {
                const step = op === "lsl"
                    ? ["\tadd.l d0,d0", "\taddx.l d1,d1"]
                    : isSignedType(resultType)
                        ? ["\tasr.l #1,d1", "\troxr.l #1,d0"]
                        : ["\tlsr.l #1,d1", "\troxr.l #1,d0"];
                lines.push(
                    "\tbra.s __cazz_shift_check_@",
                    "__cazz_shift_loop_@:",
                    ...step,
                    "__cazz_shift_check_@:",
                    "\tdbra d2,__cazz_shift_loop_@",
                );
            } else if (op === "lsr" && isSignedType(resultType)) {
                lines.push(
                    ...convertScalarAsm("d0", leftType, "slong"),
                    "\tasr.l d2,d0\t; arithmetic shift",
                );
            } else {
                lines.push(`\t${op}.l d2,d0`);
            }
            lines.push(
                "\tbra __cazz_shift_end_@",
                "__cazz_shift_zero_@:",
                `\tlea ${spillBytes}(sp),sp\t; drop the spilled value`,
                "\tmoveq #0,d0\t; shift at or past the width is 0",
                ...(isPair64Type(resultType) ? ["\tmoveq #0,d1"] : []),
                "__cazz_shift_end_@:",
                ...maskResultAsm(resultType),
            );
            return lines;
        },
    };
}

// ---------------------------------------------------------------------------
// Program prelude, runtime, epilogue
// ---------------------------------------------------------------------------

// Program prelude: takeover. Interrupts and DMA off,
// stack at the top of chip RAM, a6 = custom chips,
// BSS zeroed, arena pointer at the image end. The
// text screen is not set up here: it initialises
// lazily on the first printed character.
function progPreludeAsm(token: Token, _target: Target): Assembly {
    usedRuntime.clear();
    romTables.length = 0;
    prepareLayouts(token);
    frameStack.push(progFrame);
    if (dosMode()) return dosProgPreludeAsm();

    return [
        "; Cazzillo Amiga A500 bare metal (docs/amiga-plan.md)",
        "\torg $20000\t; program image, loaded by the bootblock",
        "__cazz_start:",
        "\tlea $dff000,a6\t; custom-chip base, reserved",
        "\tmove.w #$7fff,$09a(a6)\t; INTENA: all interrupts off",
        "\tmove.w #$7fff,$09c(a6)\t; INTREQ: clear requests",
        "\tmove.w #$7fff,$096(a6)\t; DMACON: all DMA off",
        "\tlea $7fffc,sp\t; stack: top of 512K chip RAM",
        "",
        "\t; CIA-A time-of-day clock: the bare-metal",
        "\t; time source of lib/amiga.cazz. 50 Hz PAL",
        "\t; tick (CRA TODIN), zeroed here so the epoch",
        "\t; is program start; writing TODHI stops it,",
        "\t; writing TODLO starts it again.",
        "\tor.b #$80,$bfee01\t; CRA: TODIN = 50 Hz",
        "\tclr.b $bfea01\t; TODHI",
        "\tclr.b $bfe901\t; TODMID",
        "\tclr.b $bfe801\t; TODLO: clock runs",
        "",
        "\t; zero the BSS (globals and runtime state)",
        "\tlea __cazz_bss_start,a0",
        "\tlea __cazz_bss_end,a1",
        "\tbra.s __cazz_bss_check",
        "__cazz_bss_loop:",
        "\tclr.l (a0)+",
        "__cazz_bss_check:",
        "\tcmpa.l a1,a0",
        "\tblo.s __cazz_bss_loop",
        "",
        "\t; arena: bump allocation from the image end,",
        "\t; ceiling $70000, clear trap past it",
        "\tlea __cazz_image_end,a0",
        "\tmove.l a0,__cazz_arena_base",
        "\tmove.l a0,__cazz_arena_top",
        "\tlea __cazz_heap_global_scope,a0",
        "\tmove.l a0,__cazz_heap_scope",
        "",
        `\tlink a5,#-${progFrame.size}\t; program frame`,
        "\tmove.l a5,-4(a5)\t; static link: itself",
        "",
        "\t; user program",
    ];
}


// AmigaDOS startup (see the header for the contract):
// save the caller's registers, zero the BSS, take the
// CLI argument line (or the Workbench message), open
// dos.library, allocate the private stack, a6 =
// ExecBase, program frame. Heap segments are requested
// lazily by __cazz_alloc, none here. Every failure is
// a clear exit RETURN_FAIL, with a message when
// dos.library is there to print it.
function dosProgPreludeAsm(): Assembly {
    return [
        "; Cazzillo AmigaDOS command: HUNK executable,",
        "; position-independent (RELOC32), Shell entry",
        "; a0 = argument line, d0 = length. Assemble:",
        "; vasm -Fhunkexe -kick1hunks -nosym -m68000",
        "\tsection __cazz_code,CODE",
        "__cazz_start:",
        "\tmovem.l d2-d7/a2-a6,-(sp)\t; caller's registers",
        "\tmove.l d0,d7\t; argument line length",
        "\tmovea.l a0,a4\t; argument line",
        "",
        "\t; zero the BSS (globals and runtime state);",
        "\t; LoadSeg zeroes it too, this keeps a resident",
        "\t; re-run honest",
        "\tlea __cazz_bss_start,a0",
        "\tlea __cazz_bss_end,a1",
        "\tbra.s __cazz_dos_bss_check",
        "__cazz_dos_bss_loop:",
        "\tclr.l (a0)+",
        "__cazz_dos_bss_check:",
        "\tcmpa.l a1,a0",
        "\tblo.s __cazz_dos_bss_loop",
        "",
        "\tmove.l sp,__cazz_dos_sp\t; exit restores this sp",
        "\tmove.l d7,__cazz_argline_len",
        "\tmove.l a4,__cazz_argline",
        "\tmovea.l $4.w,a6\t; ExecBase",
        "\tmove.l a6,__cazz_execbase",
        "",
        "\t; Workbench launch? pr_CLI (172) is 0 there:",
        "\t; wait for the startup message, reply at exit,",
        "\t; argument line empty",
        "\tsuba.l a1,a1",
        "\tjsr -294(a6)\t; FindTask(NULL)",
        "\tmovea.l d0,a4\t; our Process",
        "\ttst.l 172(a4)\t; pr_CLI",
        "\tbne.s __cazz_dos_cli",
        "\tlea 92(a4),a0\t; pr_MsgPort",
        "\tjsr -384(a6)\t; WaitPort",
        "\tlea 92(a4),a0",
        "\tjsr -372(a6)\t; GetMsg",
        "\tmove.l d0,__cazz_wbmsg",
        "\tclr.l __cazz_argline_len",
        "\tlea __cazz_dos_empty,a0",
        "\tmove.l a0,__cazz_argline",
        "__cazz_dos_cli:",
        "",
        "\tlea __cazz_dos_name,a1",
        "\tmoveq #0,d0\t; any version: 1.x calls only",
        "\tjsr -552(a6)\t; OpenLibrary",
        "\tmove.l d0,__cazz_dosbase",
        "\ttst.l d0",
        "\tbeq __cazz_dos_no_dos",
        "",
        "\t; heap segments are requested lazily by",
        "\t; __cazz_alloc; only the global scope is set up",
        "\tlea __cazz_heap_global_scope,a0",
        "\tmove.l a0,__cazz_heap_scope",
        "",
        "\t; private 64K stack: the Shell stack is often",
        "\t; 4-8K, too small for print recursion; if the",
        "\t; allocation fails the Shell stack is used",
        "\tmove.l #65536,d0",
        "\tmoveq #1,d1\t; MEMF_PUBLIC",
        "\tjsr -198(a6)\t; AllocMem",
        "\ttst.l d0",
        "\tbeq.s __cazz_dos_stack_done",
        "\tmove.l d0,__cazz_stack_base",
        "\tmove.l #65536,__cazz_stack_size",
        "\tmovea.l d0,a0",
        "\tlea 65536(a0),sp\t; stack top",
        "__cazz_dos_stack_done:",
        "",
        "\tmovea.l __cazz_execbase,a6\t; a6 = ExecBase here",
        `\tlink a5,#-${progFrame.size}\t; program frame`,
        "\tmove.l a5,-4(a5)\t; static link: itself",
        "",
        "\t; user program",
    ];
}

// Runtime routines, emitted only when used. All of
// them preserve the callee-saved registers (d4-d7,
// a2-a3, a5, a6) and clobber only d0-d3/a0-a1, the
// caller-saved set of the convention.
function runtimeAsm(): Assembly {
    const lines: Assembly = [];

    if (dosMode()) {
        lines.push(...dosRuntimeAsm());
    }

    if (usedRuntime.has("mul")) {
        lines.push(
            "",
            "\t; __cazz_mul32: d0 * d1 -> d0, low 32 bits.",
            "\t; mulu is 16x16->32, so the product is built",
            "\t; from the three partial products that reach",
            "\t; the low longword.",
            "__cazz_mul32:",
            "\tmove.l d1,d2",
            "\tmulu.w d0,d2\t; a_lo * b_lo",
            "\tmove.l d0,d3",
            "\tswap d3",
            "\tmulu.w d1,d3\t; a_hi * b_lo",
            "\tswap d3\t; << 16, truncated to 32 bit",
            "\tadd.l d3,d2",
            "\tmove.l d1,d3",
            "\tswap d3",
            "\tmulu.w d0,d3\t; b_hi * a_lo",
            "\tswap d3",
            "\tadd.l d3,d2",
            "\tmove.l d2,d0",
            "\trts",
        );
    }

    if (usedRuntime.has("smul32")) {
        lines.push(
            "",
            "\t; __cazz_smul32: d0 * d1 -> d0, low 32 bits",
            "\t; of the signed product (the same bits as",
            "\t; unsigned). The cross partials are shifted",
            "\t; left 16 with the bits that fall off the",
            "\t; top explicitly discarded: swap alone would",
            "\t; fold them into the low word, which a",
            "\t; negative operand's $FFFF high half reaches.",
            "__cazz_smul32:",
            "\tmove.l d1,d2",
            "\tmulu.w d0,d2\t; a_lo * b_lo",
            "\tmove.l d0,d3",
            "\tswap d3",
            "\tmulu.w d1,d3\t; a_hi * b_lo",
            "\tswap d3\t; << 16",
            "\tandi.l #$ffff0000,d3\t; truncated to 32 bit",
            "\tadd.l d3,d2",
            "\tmove.l d1,d3",
            "\tswap d3",
            "\tmulu.w d0,d3\t; b_hi * a_lo",
            "\tswap d3",
            "\tandi.l #$ffff0000,d3",
            "\tadd.l d3,d2",
            "\tmove.l d2,d0",
            "\trts",
        );
    }

    if (usedRuntime.has("divmod") || usedRuntime.has("sdivmod32")
        || usedRuntime.has("print") || usedRuntime.has("num2str")) {
        lines.push(
            "",
            "\t; __cazz_udivmod32: d0 / d1 -> d0 quotient,",
            "\t; d1 remainder, unsigned 32/32 (divu is",
            "\t; 32/16 and overflows). Division by zero is",
            "\t; the defined rule: quotient $FFFFFFFF,",
            "\t; remainder the dividend.",
            "__cazz_udivmod32:",
            "\ttst.l d1",
            "\tbne.s __cazz_div_go",
            "\tmove.l d0,d1\t; remainder is the dividend",
            "\tmoveq #-1,d0\t; quotient all ones",
            "\trts",
            "__cazz_div_go:",
            "\tmoveq #0,d2\t; remainder",
            "\tmoveq #31,d3\t; bit counter",
            "__cazz_div_loop:",
            "\tadd.l d0,d0\t; shift dividend, carry is next bit",
            "\taddx.l d2,d2\t; shift remainder with that bit",
            "\tcmp.l d1,d2",
            "\tblo.s __cazz_div_skip",
            "\tsub.l d1,d2",
            "\taddq.l #1,d0\t; quotient bit",
            "__cazz_div_skip:",
            "\tdbra d3,__cazz_div_loop",
            "\tmove.l d2,d1",
            "\trts",
        );
    }

    if (usedRuntime.has("mul64")) {
        lines.push(
            "",
            "\t; __cazz_mul64: d0/d1 * d2/d3 -> d0/d1,",
            "\t; low 64 bits (lo/hi pairs). Shift-and-add",
            "\t; over the multiplier: correct first, the",
            "\t; measured optimisation candidate if 64-bit",
            "\t; multiply ever proves hot here.",
            "__cazz_mul64:",
            "\tmovem.l d4-d7,-(sp)",
            "\tmove.l d0,d6\t; multiplicand low",
            "\tmove.l d1,d7\t; multiplicand high",
            "\tmoveq #0,d4\t; result low",
            "\tmoveq #0,d5\t; result high",
            "\tmoveq #63,d0\t; bit counter",
            "__cazz_mul64_loop:",
            "\tbtst #0,d2",
            "\tbeq.s __cazz_mul64_skip",
            "\tadd.l d6,d4",
            "\taddx.l d7,d5",
            "__cazz_mul64_skip:",
            "\tlsl.l #1,d6",
            "\troxl.l #1,d7\t; multiplicand <<= 1",
            "\tlsr.l #1,d3",
            "\troxr.l #1,d2\t; multiplier >>= 1",
            "\tdbra d0,__cazz_mul64_loop",
            "\tmove.l d4,d0",
            "\tmove.l d5,d1",
            "\tmovem.l (sp)+,d4-d7",
            "\trts",
        );
    }

    if (usedRuntime.has("divmod64") || usedRuntime.has("sdivmod64")
        || usedRuntime.has("print_int64")
        || usedRuntime.has("num2str64")
        || usedRuntime.has("snum2str64")) {
        lines.push(
            "",
            "\t; __cazz_udivmod64: d0/d1 / d2/d3 ->",
            "\t; d0/d1 quotient, d2/d3 remainder, unsigned",
            "\t; 64/64 (lo/hi pairs). Division by zero is",
            "\t; the defined rule: quotient all ones,",
            "\t; remainder the dividend.",
            "__cazz_udivmod64:",
            "\ttst.l d2",
            "\tbne.s __cazz_div64_go",
            "\ttst.l d3",
            "\tbne.s __cazz_div64_go",
            "\tmove.l d0,d2\t; remainder is the dividend",
            "\tmove.l d1,d3",
            "\tmoveq #-1,d0\t; quotient all ones",
            "\tmove.l d0,d1",
            "\trts",
            "__cazz_div64_go:",
            "\tmovem.l d4-d6,-(sp)",
            "\tmoveq #0,d4\t; remainder low",
            "\tmoveq #0,d5\t; remainder high",
            "\tmoveq #63,d6\t; bit counter",
            "__cazz_div64_loop:",
            "\tadd.l d0,d0\t; shift quotient/dividend,",
            "\taddx.l d1,d1\t; carry is the next bit,",
            "\taddx.l d4,d4\t; into the remainder",
            "\taddx.l d5,d5",
            "\tcmp.l d3,d5\t; remainder >= divisor?",
            "\tbhi.s __cazz_div64_sub",
            "\tblo.s __cazz_div64_skip",
            "\tcmp.l d2,d4",
            "\tblo.s __cazz_div64_skip",
            "__cazz_div64_sub:",
            "\tsub.l d2,d4",
            "\tsubx.l d3,d5",
            "\taddq.l #1,d0\t; quotient bit",
            "__cazz_div64_skip:",
            "\tdbra d6,__cazz_div64_loop",
            "\tmove.l d4,d2\t; remainder low",
            "\tmove.l d5,d3\t; remainder high",
            "\tmovem.l (sp)+,d4-d6",
            "\trts",
        );
    }

    if (usedRuntime.has("sdivmod32")) {
        lines.push(
            "",
            "\t; __cazz_sdivmod32: d0 / d1 -> d0 quotient,",
            "\t; d1 remainder, signed 32/32 truncated",
            "\t; toward zero (remainder takes the",
            "\t; dividend's sign), over the unsigned",
            "\t; helper on magnitudes. Division by zero:",
            "\t; quotient -1, remainder the dividend.",
            "\t; INT32_MIN / -1 wraps to itself.",
            "__cazz_sdivmod32:",
            "\ttst.l d1",
            "\tbne.s __cazz_sdiv32_go",
            "\tmove.l d0,d1\t; remainder is the dividend",
            "\tmoveq #-1,d0\t; quotient all ones",
            "\trts",
            "__cazz_sdiv32_go:",
            "\tmovem.l d4-d5,-(sp)",
            "\tmoveq #0,d4\t; quotient sign",
            "\tmoveq #0,d5\t; remainder sign",
            "\ttst.l d0",
            "\tbpl.s __cazz_sdiv32_dvd",
            "\tneg.l d0\t; magnitude (INT32_MIN wraps to itself)",
            "\tmoveq #1,d4",
            "\tmoveq #1,d5",
            "__cazz_sdiv32_dvd:",
            "\ttst.l d1",
            "\tbpl.s __cazz_sdiv32_dvs",
            "\tneg.l d1",
            "\tbchg #0,d4\t; quotient sign flips",
            "__cazz_sdiv32_dvs:",
            "\tjsr __cazz_udivmod32",
            "\ttst.l d4",
            "\tbeq.s __cazz_sdiv32_quot",
            "\tneg.l d0",
            "__cazz_sdiv32_quot:",
            "\ttst.l d5",
            "\tbeq.s __cazz_sdiv32_rem",
            "\tneg.l d1",
            "__cazz_sdiv32_rem:",
            "\tmovem.l (sp)+,d4-d5",
            "\trts",
        );
    }

    if (usedRuntime.has("sdivmod64")) {
        lines.push(
            "",
            "\t; __cazz_sdivmod64: d0/d1 / d2/d3 ->",
            "\t; d0/d1 quotient, d2/d3 remainder, signed",
            "\t; 64/64 truncated toward zero, over the",
            "\t; unsigned helper on magnitudes. Division",
            "\t; by zero: quotient all ones, remainder",
            "\t; the dividend. INT64_MIN / -1 wraps.",
            "__cazz_sdivmod64:",
            "\ttst.l d2",
            "\tbne.s __cazz_sdiv64_go",
            "\ttst.l d3",
            "\tbne.s __cazz_sdiv64_go",
            "\tmove.l d0,d2\t; remainder is the dividend",
            "\tmove.l d1,d3",
            "\tmoveq #-1,d0\t; quotient all ones",
            "\tmove.l d0,d1",
            "\trts",
            "__cazz_sdiv64_go:",
            "\tmovem.l d4-d5,-(sp)",
            "\tmoveq #0,d4\t; quotient sign",
            "\tmoveq #0,d5\t; remainder sign",
            "\ttst.l d1\t; dividend sign is the high longword",
            "\tbpl.s __cazz_sdiv64_dvd",
            "\tneg.l d0\t; negate the pair: magnitude",
            "\tnegx.l d1",
            "\tmoveq #1,d4",
            "\tmoveq #1,d5",
            "__cazz_sdiv64_dvd:",
            "\ttst.l d3",
            "\tbpl.s __cazz_sdiv64_dvs",
            "\tneg.l d2",
            "\tnegx.l d3",
            "\tbchg #0,d4\t; quotient sign flips",
            "__cazz_sdiv64_dvs:",
            "\tjsr __cazz_udivmod64",
            "\ttst.l d4",
            "\tbeq.s __cazz_sdiv64_quot",
            "\tneg.l d0",
            "\tnegx.l d1",
            "__cazz_sdiv64_quot:",
            "\ttst.l d5",
            "\tbeq.s __cazz_sdiv64_rem",
            "\tneg.l d2",
            "\tnegx.l d3",
            "__cazz_sdiv64_rem:",
            "\tmovem.l (sp)+,d4-d5",
            "\trts",
        );
    }

    // In DOS mode the allocator is always there: the
    // dos.library name copy (__cazz_dos_cstr) builds
    // on it whether the program allocates or not.
    if (dosMode() || usedRuntime.has("alloc") || usedRuntime.has("join")
        || usedRuntime.has("num2str") || usedRuntime.has("num2str64")
        || usedRuntime.has("snum2str64")
        || usedRuntime.has("bool2str")) {
        lines.push(
            "",
            ...(dosMode() ? [
                "\t; Heap segments: best-fit free list,",
                "\t; address-ordered coalescing within a",
                "\t; segment, scope release. Segment",
                "\t; descriptor at the segment base: +0",
                "\t; next, +4 size, +8 live bytes, +12",
                "\t; flags (1 = dedicated), usable from",
                "\t; +32 as one free block. Block: +0",
                "\t; size, +4 link, +8 owner, +12 segment,",
                "\t; payload at +16, 8-aligned.",
            ] : [
                "\t; Heap stage: best-fit free list, address-",
                "\t; ordered coalescing, scope release. Block:",
                "\t; +0 size, +4 link, +8 owner, +12 pad,",
                "\t; payload at +16, 8-aligned.",
            ]),
            "\t; __cazz_alloc: d0 = bytes, d0 = payload,",
            "\t; zero-filled, in the current scope.",
            "\t; Preserves d1 and d3.",
            "__cazz_alloc:",
            dosMode()
                ? "\tmovem.l d4-d7/a2-a4,-(sp)"
                : "\tmovem.l d4-d6/a2-a3,-(sp)",
            "\taddq.l #7,d0",
            "\tbcs __cazz_arena_fail",
            "\tandi.l #-8,d0",
            "\tcmpi.l #8,d0",
            "\tbhs.s __cazz_alloc_size_ok",
            "\tmoveq #8,d0",
            "__cazz_alloc_size_ok:",
            "\taddi.l #16,d0\t; header",
            "\tbcs __cazz_arena_fail",
            "\tmove.l d0,d4\t; total size",
            ...(dosMode() ? ["__cazz_alloc_scan_init:"] : []),
            "\tsuba.l a2,a2\t; best block",
            "\tsuba.l a3,a3\t; best previous",
            "\tmoveq #-1,d5\t; best size",
            "\tmovea.l __cazz_heap_free,a0\t; current",
            "\tsuba.l a1,a1\t; previous",
            "__cazz_alloc_scan:",
            "\tmove.l a0,d0",
            "\tbeq.s __cazz_alloc_chosen",
            "\tmove.l (a0),d6\t; block size",
            "\tcmp.l d4,d6",
            "\tblo.s __cazz_alloc_next",
            "\tcmp.l d5,d6",
            "\tbhs.s __cazz_alloc_next",
            "\tmove.l d6,d5",
            "\tmovea.l a0,a2",
            "\tmovea.l a1,a3",
            "\tcmp.l d4,d6",
            "\tbeq.s __cazz_alloc_chosen",
            "__cazz_alloc_next:",
            "\tmovea.l a0,a1",
            "\tmovea.l 4(a0),a0",
            "\tbra.s __cazz_alloc_scan",
            "__cazz_alloc_chosen:",
            "\tmove.l a2,d0",
            dosMode()
                ? "\tbeq __cazz_alloc_grow"
                : "\tbeq.s __cazz_alloc_bump",
            "\tmove.l (a2),d6",
            "\tsub.l d4,d6\t; remainder",
            "\tcmpi.l #16,d6",
            "\tblo.s __cazz_alloc_consume",
            "\tlea (a2,d4.l),a0\t; remainder block",
            "\tmove.l d6,(a0)",
            "\tmove.l 4(a2),4(a0)",
            "\tclr.l 8(a0)",
            ...(dosMode()
                ? ["\tmove.l 12(a2),12(a0)\t; same segment"]
                : []),
            "\tmove.l a3,d0",
            "\tbeq.s __cazz_alloc_split_head",
            "\tmove.l a0,4(a3)",
            "\tbra.s __cazz_alloc_split_done",
            "__cazz_alloc_split_head:",
            "\tmove.l a0,__cazz_heap_free",
            "__cazz_alloc_split_done:",
            "\tmove.l d4,(a2)",
            ...(dosMode() ? [
                "\tmovea.l 12(a2),a1",
                "\tadd.l d4,8(a1)\t; segment live bytes",
                "\tbra __cazz_alloc_have",
            ] : ["\tbra.s __cazz_alloc_have"]),
            "__cazz_alloc_consume:",
            "\tmove.l a3,d0",
            "\tbeq.s __cazz_alloc_consume_head",
            "\tmove.l 4(a2),4(a3)",
            dosMode()
                ? "\tbra.s __cazz_alloc_consume_done"
                : "\tbra.s __cazz_alloc_have",
            "__cazz_alloc_consume_head:",
            "\tmove.l 4(a2),__cazz_heap_free",
            ...(dosMode() ? [
                "__cazz_alloc_consume_done:",
                "\tmovea.l 12(a2),a1",
                "\tmove.l (a2),d6\t; whole block is live",
                "\tadd.l d6,8(a1)",
                "\tbra __cazz_alloc_have",
            ] : ["\tbra.s __cazz_alloc_have"]),
            ...(dosMode() ? [
            "__cazz_alloc_grow:",
            "\t; No free block fits: request a segment from",
            "\t; Exec. d5 = exact need, d6 = size tried,",
            "\t; d7 = dedicated flag.",
            "\tmove.l d4,d5",
            `\taddi.l #${HEAP_SEGMENT_HEADER},d5\t; block + segment descriptor`,
            "\tbcs __cazz_arena_fail",
            "\tmove.l __cazz_heap_capacity,d6",
            `\tcmpi.l #${HEAP_SEGMENT_INITIAL},d6`,
            "\tbhs __cazz_alloc_grow_cap_ok",
            `\tmove.l #${HEAP_SEGMENT_INITIAL},d6`,
            "__cazz_alloc_grow_cap_ok:",
            `\tcmpi.l #${HEAP_SEGMENT_MAX},d6`,
            "\tbls __cazz_alloc_grow_size_ok",
            `\tmove.l #${HEAP_SEGMENT_MAX},d6`,
            "__cazz_alloc_grow_size_ok:",
            "\tmoveq #0,d7",
            "\tcmp.l d5,d6",
            "\tbhs __cazz_alloc_grow_try",
            "\tmove.l d5,d6\t; dedicated exact-size segment",
            "\tmoveq #1,d7",
            "__cazz_alloc_grow_try:",
            "\tmove.l d6,d0",
            "\tmove.l d1,-(sp)\t; alloc preserves d1",
            "\tmoveq #1,d1\t; MEMF_PUBLIC",
            "\tmove.l a6,-(sp)\t; caller may hold DOSBase",
            "\tmovea.l $4.w,a6\t; ExecBase",
            "\tjsr -198(a6)\t; AllocMem",
            "\tmovea.l (sp)+,a6",
            "\tmove.l (sp)+,d1",
            "\ttst.l d0",
            "\tbne __cazz_alloc_grow_got",
            "\tcmp.l d5,d6",
            "\tbeq __cazz_arena_fail\t; exact need refused",
            "\tlsr.l #1,d6\t; retry halving toward the need",
            "\tcmp.l d5,d6",
            "\tbhs __cazz_alloc_grow_try",
            "\tmove.l d5,d6",
            "\tbra __cazz_alloc_grow_try",
            "__cazz_alloc_grow_got:",
            "\tmovea.l d0,a4\t; segment base",
            "\tmove.l __cazz_heap_segments,(a4)",
            "\tmove.l d6,4(a4)\t; segment size",
            "\tclr.l 8(a4)\t; live bytes",
            "\tmove.l d7,12(a4)\t; flags",
            "\tmove.l a4,__cazz_heap_segments",
            "\tadd.l d6,__cazz_heap_capacity",
            "\tmove.l __cazz_heap_capacity,d0",
            "\tcmp.l __cazz_heap_peak,d0",
            "\tbls __cazz_alloc_grow_peak_ok",
            "\tmove.l d0,__cazz_heap_peak",
            "__cazz_alloc_grow_peak_ok:",
            `\tlea ${HEAP_SEGMENT_HEADER}(a4),a0\t; usable space as one free block`,
            `\tsubi.l #${HEAP_SEGMENT_HEADER},d6`,
            "\tmove.l d6,(a0)\t; free block size",
            "\tclr.l 8(a0)\t; no owner",
            "\tmove.l a4,12(a0)\t; segment",
            "\tmove.l d1,-(sp)\t; alloc preserves d1",
            "\tjsr __cazz_heap_insert_free",
            "\tmove.l (sp)+,d1",
            "\tbra __cazz_alloc_scan_init",
            ] : [
                "__cazz_alloc_bump:",
                "\tmovea.l __cazz_arena_top,a2",
                "\tlea (a2,d4.l),a0",
                "\tcmpa.l #$70000,a0",
                "\tbhi __cazz_arena_fail",
                "\tmove.l a0,__cazz_arena_top",
                "\tmove.l d4,(a2)",
            ]),
            "__cazz_alloc_have:",
            "\tmovea.l __cazz_heap_scope,a0",
            "\tmove.l a0,8(a2)\t; owner scope",
            "\tmove.l 4(a0),4(a2)",
            "\tmove.l a2,4(a0)",
            "\tmove.l (a2),d6",
            "\tsubi.l #16,d6",
            "\tlsr.l #2,d6\t; longwords to zero",
            "\tlea 16(a2),a0",
            "\tbra.s __cazz_alloc_zero_check",
            "__cazz_alloc_zero:",
            "\tclr.l (a0)+",
            "\tsubq.l #1,d6",
            "__cazz_alloc_zero_check:",
            "\ttst.l d6",
            "\tbne.s __cazz_alloc_zero",
            "\tlea 16(a2),a0",
            "\tmove.l a0,d0",
            dosMode()
                ? "\tmovem.l (sp)+,d4-d7/a2-a4"
                : "\tmovem.l (sp)+,d4-d6/a2-a3",
            "\trts",
            "",
            "\t; Free block a0: address-ordered insert,",
            "\t; coalesce both neighbours.",
            "__cazz_heap_free_block:",
            "\tclr.l 8(a0)\t; no owner",
            ...(dosMode() ? [
                "\tmovea.l 12(a0),a1\t; segment",
                "\tmove.l a1,d0",
                "\tbeq.s __cazz_heap_insert_free",
                "\tmove.l (a0),d0",
                "\tsub.l d0,8(a1)\t; segment live bytes",
                "\t; Insert free block a0 without charging",
                "\t; the segment (growth path).",
                "__cazz_heap_insert_free:",
            ] : []),
            "\tsuba.l a1,a1\t; previous",
            "\tmovea.l __cazz_heap_free,a1",
            "\tmove.l a0,d2\t; block, kept in d2",
            "\tsuba.l a1,a1",
            "\tmovea.l __cazz_heap_free,a1\t; current in a1",
            "\tmoveq #0,d0\t; previous address or 0",
            "__cazz_free_scan:",
            "\tmove.l a1,d1",
            "\tbeq.s __cazz_free_insert",
            "\tcmpa.l d2,a1",
            "\tbhs.s __cazz_free_insert",
            "\tmove.l a1,d0",
            "\tmovea.l 4(a1),a1",
            "\tbra.s __cazz_free_scan",
            "__cazz_free_insert:",
            "\tmovea.l d2,a0",
            "\tmove.l a1,4(a0)",
            "\tmove.l a1,d1",
            "\tbeq.s __cazz_free_prev",
            ...(dosMode() ? [
                "\tmove.l 12(a0),d1",
                "\tcmp.l 12(a1),d1",
                "\tbne.s __cazz_free_prev\t; not same segment",
            ] : []),
            "\tmove.l a0,d1",
            "\tadd.l (a0),d1",
            "\tcmp.l a1,d1",
            "\tbne.s __cazz_free_prev",
            "\tmove.l (a1),d1\t; merge next",
            "\tadd.l d1,(a0)",
            "\tmove.l 4(a1),4(a0)",
            "__cazz_free_prev:",
            "\ttst.l d0",
            "\tbeq.s __cazz_free_head",
            "\tmovea.l d0,a1\t; previous",
            ...(dosMode() ? [
                "\tmove.l 12(a0),d1",
                "\tcmp.l 12(a1),d1",
                "\tbne.s __cazz_free_link_prev",
            ] : []),
            "\tmove.l a1,d1",
            "\tadd.l (a1),d1",
            "\tcmp.l a0,d1",
            "\tbne.s __cazz_free_link_prev",
            "\tmove.l (a0),d1\t; merge into previous",
            "\tadd.l d1,(a1)",
            "\tmove.l 4(a0),4(a1)",
            "\trts",
            "__cazz_free_link_prev:",
            "\tmove.l a0,4(a1)",
            "\trts",
            "__cazz_free_head:",
            "\tmove.l a0,__cazz_heap_free",
            "\trts",
            ...(dosMode() ? [
            "",
            "\t; __cazz_heap_trim (DOS): return empty",
            "\t; segments to Exec with hysteresis. Dedicated",
            "\t; segments return as soon as they empty;",
            "\t; ordinary empty segments return smallest",
            "\t; first only while the retained empty space",
            "\t; exceeds max(initial segment, half the peak",
            "\t; capacity), keeping the largest empty segment",
            "\t; as cache. Called at scope exit and tail",
            "\t; recycle. Preserves d4-d7/a2-a4 and a6.",
            "__cazz_heap_trim:",
            "\tmovem.l d4-d7/a2-a4,-(sp)",
            "__cazz_heap_trim_loop:",
            "\tmovea.l __cazz_heap_segments,a2",
            "__cazz_heap_trim_ded_scan:",
            "\tmove.l a2,d0",
            "\tbeq __cazz_heap_trim_quota",
            "\ttst.l 8(a2)\t; live bytes",
            "\tbne __cazz_heap_trim_ded_next",
            "\tbtst #0,15(a2)\t; dedicated flag",
            "\tbne __cazz_heap_trim_ded_found",
            "__cazz_heap_trim_ded_next:",
            "\tmovea.l (a2),a2",
            "\tbra __cazz_heap_trim_ded_scan",
            "__cazz_heap_trim_ded_found:",
            "\tbsr __cazz_heap_trim_return",
            "\tbra __cazz_heap_trim_loop",
            "__cazz_heap_trim_quota:",
            "\tmoveq #0,d4\t; empty bytes retained",
            "\tmoveq #0,d5\t; empty segment count",
            "\tmovea.l __cazz_heap_segments,a0",
            "__cazz_heap_trim_count_scan:",
            "\tmove.l a0,d0",
            "\tbeq __cazz_heap_trim_count_done",
            "\ttst.l 8(a0)",
            "\tbne __cazz_heap_trim_count_next",
            "\tadd.l 4(a0),d4",
            "\taddq.l #1,d5",
            "__cazz_heap_trim_count_next:",
            "\tmovea.l (a0),a0",
            "\tbra __cazz_heap_trim_count_scan",
            "__cazz_heap_trim_count_done:",
            "\tmove.l __cazz_heap_peak,d6",
            "\tlsr.l #1,d6\t; quota: half the peak capacity",
            `\tcmpi.l #${HEAP_SEGMENT_INITIAL},d6`,
            "\tbhs __cazz_heap_trim_quota_ok",
            `\tmove.l #${HEAP_SEGMENT_INITIAL},d6`,
            "__cazz_heap_trim_quota_ok:",
            "\tcmp.l d6,d4",
            "\tbls __cazz_heap_trim_done",
            "\tcmpi.l #1,d5",
            "\tbls __cazz_heap_trim_done\t; keep largest as cache",
            "\tsuba.l a2,a2\t; smallest empty segment",
            "\tmoveq #-1,d7\t; its size",
            "\tmovea.l __cazz_heap_segments,a0",
            "__cazz_heap_trim_small_scan:",
            "\tmove.l a0,d0",
            "\tbeq __cazz_heap_trim_small_done",
            "\ttst.l 8(a0)",
            "\tbne __cazz_heap_trim_small_next",
            "\tcmp.l 4(a0),d7",
            "\tbls __cazz_heap_trim_small_next",
            "\tmove.l 4(a0),d7",
            "\tmovea.l a0,a2",
            "__cazz_heap_trim_small_next:",
            "\tmovea.l (a0),a0",
            "\tbra __cazz_heap_trim_small_scan",
            "__cazz_heap_trim_small_done:",
            "\tbsr __cazz_heap_trim_return",
            "\tbra __cazz_heap_trim_loop",
            "__cazz_heap_trim_done:",
            "\tmovem.l (sp)+,d4-d7/a2-a4",
            "\trts",
            "\t; Return segment a2: unlink its free block",
            "\t; and the segment, FreeMem it whole. The free",
            "\t; block of an empty segment is the whole",
            "\t; usable space, coalesced back together.",
            "__cazz_heap_trim_return:",
            "\tsuba.l a1,a1\t; previous free block",
            "\tmovea.l __cazz_heap_free,a0",
            "__cazz_heap_trim_free_scan:",
            "\tmove.l a0,d0",
            "\tbeq __cazz_heap_trim_seg_unlink",
            "\tmove.l a2,d0",
            "\tcmp.l 12(a0),d0",
            "\tbeq __cazz_heap_trim_free_found",
            "\tmovea.l a0,a1",
            "\tmovea.l 4(a0),a0",
            "\tbra __cazz_heap_trim_free_scan",
            "__cazz_heap_trim_free_found:",
            "\tmove.l a1,d0",
            "\tbeq __cazz_heap_trim_free_head",
            "\tmove.l 4(a0),4(a1)",
            "\tbra __cazz_heap_trim_seg_unlink",
            "__cazz_heap_trim_free_head:",
            "\tmove.l 4(a0),__cazz_heap_free",
            "__cazz_heap_trim_seg_unlink:",
            "\tsuba.l a1,a1\t; previous segment",
            "\tmovea.l __cazz_heap_segments,a0",
            "__cazz_heap_trim_seg_scan:",
            "\tcmpa.l a2,a0",
            "\tbeq __cazz_heap_trim_seg_found",
            "\tmovea.l a0,a1",
            "\tmovea.l (a0),a0",
            "\tbra __cazz_heap_trim_seg_scan",
            "__cazz_heap_trim_seg_found:",
            "\tmove.l a1,d0",
            "\tbeq __cazz_heap_trim_seg_head",
            "\tmove.l (a2),(a1)",
            "\tbra __cazz_heap_trim_freemem",
            "__cazz_heap_trim_seg_head:",
            "\tmove.l (a2),__cazz_heap_segments",
            "__cazz_heap_trim_freemem:",
            "\tmove.l 4(a2),d0\t; segment size",
            "\tsub.l d0,__cazz_heap_capacity",
            "\tmovea.l a2,a1",
            "\tmove.l a6,-(sp)\t; caller may hold DOSBase",
            "\tmovea.l $4.w,a6\t; ExecBase",
            "\tjsr -210(a6)\t; FreeMem",
            "\tmovea.l (sp)+,a6",
            "\trts",
            ] : []),
            "",
            "\t; Scope enter: a4 = record in frame.",
            "\t; Clobbers a0 only, arguments survive.",
            "__cazz_heap_scope_enter:",
            "\tmovea.l __cazz_heap_scope,a0",
            "\tmove.l a0,(a4)\t; previous scope",
            "\tclr.l 4(a4)\t; allocation list",
            "\tmove.l a4,__cazz_heap_scope",
            "\trts",
            "",
            "\t; Scope exit: 4(sp) record, 8(sp) returned",
            "\t; payload or 0. Returned moves to caller,",
            "\t; every other block is freed.",
            "__cazz_heap_scope_exit:",
            "\tmovem.l d4-d5/a2,-(sp)",
            "\tmovea.l 16(sp),a2\t; record (saved 12 + ret 4)",
            "\tmove.l 20(sp),d5\t; returned payload",
            "\tmove.l (a2),__cazz_heap_scope",
            "\tmovea.l 4(a2),a2\t; allocation list",
            "\tmove.l a2,d4",
            "__cazz_scope_exit_loop:",
            "\ttst.l d4",
            "\tbeq.s __cazz_scope_exit_done",
            "\tmovea.l d4,a2",
            "\tmove.l 4(a2),d4\t; next, saved first",
            "\tlea 16(a2),a0",
            "\tcmp.l d5,a0",
            "\tbne.s __cazz_scope_exit_free",
            "\tmovea.l 16(sp),a0\t; record",
            "\tmovea.l (a0),a0\t; caller scope",
            "\tmove.l a0,8(a2)",
            "\tmove.l 4(a0),4(a2)",
            "\tmove.l a2,4(a0)",
            "\tmoveq #0,d5\t; transfer once only",
            "\tbra.s __cazz_scope_exit_loop",
            "__cazz_scope_exit_free:",
            "\tmovea.l a2,a0",
            "\tjsr __cazz_heap_free_block",
            "\tbra.s __cazz_scope_exit_loop",
            "__cazz_scope_exit_done:",
            ...(dosMode() ? ["\tjsr __cazz_heap_trim"] : []),
            "\tmovem.l (sp)+,d4-d5/a2",
            "\trts",
            "",
            "\t; Scope recycle (tail recursion): a0 =",
            "\t; record, a1 = array of argument payloads",
            "\t; to keep, d0 = count. The scope stays",
            "\t; current and is reused by the next",
            "\t; iteration: argument blocks stay in it,",
            "\t; every other block is freed.",
            "__cazz_heap_scope_recycle:",
            "\tmovem.l d4-d7/a2-a4,-(sp)",
            "\tmovea.l a0,a2\t; scope record",
            "\tmovea.l a1,a3\t; keep array",
            "\tmove.l d0,d4\t; keep count",
            "\tmovea.l 4(a2),a4\t; block list",
            "\tmoveq #0,d5\t; previous kept block",
            "__cazz_scope_recycle_loop:",
            "\tmove.l a4,d0",
            "\tbeq.s __cazz_scope_recycle_done",
            "\tmove.l 4(a4),-(sp)\t; next, saved first",
            "\tlea 16(a4),a0",
            "\tmove.l a0,d6\t; payload",
            "\tmoveq #0,d7\t; keep index",
            "__cazz_scope_recycle_scan:",
            "\tcmp.l d4,d7",
            "\tbhs.s __cazz_scope_recycle_free",
            "\tmove.l d7,d0",
            "\tlsl.l #2,d0",
            "\tmove.l (a3,d0.l),d0",
            "\tcmp.l d6,d0",
            "\tbeq.s __cazz_scope_recycle_keep",
            "\taddq.l #1,d7",
            "\tbra.s __cazz_scope_recycle_scan",
            "__cazz_scope_recycle_keep:",
            "\ttst.l d5",
            "\tbne.s __cazz_scope_recycle_link",
            "\tmove.l a4,4(a2)\t; first kept is head",
            "\tbra.s __cazz_scope_recycle_kept",
            "__cazz_scope_recycle_link:",
            "\tmovea.l d5,a0",
            "\tmove.l a4,4(a0)",
            "__cazz_scope_recycle_kept:",
            "\tmove.l a4,d5",
            "\tbra.s __cazz_scope_recycle_next",
            "__cazz_scope_recycle_free:",
            "\tmovea.l a4,a0",
            "\tjsr __cazz_heap_free_block",
            "__cazz_scope_recycle_next:",
            "\tmovea.l (sp)+,a4",
            "\tbra.s __cazz_scope_recycle_loop",
            "__cazz_scope_recycle_done:",
            "\ttst.l d5",
            "\tbne.s __cazz_scope_recycle_tail",
            "\tclr.l 4(a2)",
            "\tbra.s __cazz_scope_recycle_ret",
            "__cazz_scope_recycle_tail:",
            "\tmovea.l d5,a0",
            "\tclr.l 4(a0)",
            "__cazz_scope_recycle_ret:",
            ...(dosMode() ? ["\tjsr __cazz_heap_trim"] : []),
            "\tmovem.l (sp)+,d4-d7/a2-a4",
            "\trts",
            "",
            "\t; Escape: 4(sp) payload outliving this",
            "\t; activation moves to global scope.",
            "\t; Non-heap pointers ignored, regs preserved.",
            "__cazz_heap_escape:",
            "\tmovem.l d0-d3/a0-a1,-(sp)",
            "\tmove.l 28(sp),d0\t; payload (saved 24 + ret 4)",
            ...(dosMode() ? [
                "\tcmpi.l #16,d0",
                "\tblo __cazz_escape_done\t; null or low",
                "\tmove.l d0,d1",
                "\tandi.l #7,d1",
                "\tbne __cazz_escape_done\t; 8-aligned payloads",
                "\tsubi.l #16,d0\t; block",
                "\tmovea.l __cazz_heap_segments,a1",
                "__cazz_escape_seg_scan:",
                "\tmove.l a1,d1",
                "\tbeq __cazz_escape_done\t; no segment owns it",
                `\tlea ${HEAP_SEGMENT_HEADER}(a1),a0`,
                "\tcmp.l a0,d0",
                "\tblo __cazz_escape_seg_next",
                "\tmove.l a1,d1",
                "\tadd.l 4(a1),d1\t; segment end",
                "\tmove.l 28(sp),d2\t; payload",
                "\tcmp.l d1,d2",
                "\tbhs __cazz_escape_seg_next",
                "\tmovea.l d0,a0",
                "\tmove.l 12(a0),d1\t; block segment",
                "\tcmp.l a1,d1",
                "\tbne __cazz_escape_done\t; inside, not a block",
                "\tbra __cazz_escape_found",
                "__cazz_escape_seg_next:",
                "\tmovea.l (a1),a1",
                "\tbra __cazz_escape_seg_scan",
                "__cazz_escape_found:",
            ] : [
                "\tsubi.l #16,d0\t; block",
                "\tcmp.l __cazz_arena_base,d0",
                "\tblo.s __cazz_escape_done",
                "\tmove.l 28(sp),d1",
                "\tcmp.l __cazz_arena_top,d1",
                "\tbhs.s __cazz_escape_done",
            ]),
            "\tmovea.l d0,a0\t; block",
            "\tmovea.l 8(a0),a1\t; owner",
            "\tmove.l a1,d1",
            "\tbeq.s __cazz_escape_done",
            "\tlea __cazz_heap_global_scope,a1",
            "\tcmpa.l a1,a0",
            "\tbeq.s __cazz_escape_done",
            "\tmovea.l 8(a0),a1\t; owner again",
            "\tlea __cazz_heap_global_scope,a0",
            "\tcmpa.l a0,a1",
            "\tbeq.s __cazz_escape_done",
            "\tmove.l d0,d2\t; block address",
            "\tmoveq #0,d3\t; previous",
            "\tmovea.l 4(a1),a0\t; current",
            "__cazz_escape_scan:",
            "\tmove.l a0,d1",
            "\tbeq.s __cazz_escape_done",
            "\tcmp.l d2,a0",
            "\tbeq.s __cazz_escape_unlink",
            "\tmove.l a0,d3",
            "\tmovea.l 4(a0),a0",
            "\tbra.s __cazz_escape_scan",
            "__cazz_escape_unlink:",
            "\ttst.l d3",
            "\tbeq.s __cazz_escape_head",
            "\tmovea.l d3,a0",
            "\tmovea.l d2,a0",
            "\tmove.l 4(a0),d1",
            "\tmovea.l d3,a0",
            "\tmove.l d1,4(a0)",
            "\tbra.s __cazz_escape_insert",
            "__cazz_escape_head:",
            "\tmovea.l d2,a0",
            "\tmove.l 4(a0),4(a1)",
            "__cazz_escape_insert:",
            "\tmovea.l d2,a0",
            "\tlea __cazz_heap_global_scope,a1",
            "\tmove.l a1,8(a0)",
            "\tmove.l 4(a1),4(a0)",
            "\tmove.l a0,4(a1)",
            "__cazz_escape_done:",
            "\tmovem.l (sp)+,d0-d3/a0-a1",
            "\trts",
            "",
            "\t; __cazz_memcpy: a0 = destination, a1 =",
            "\t; source, d0 = length; returns a0,",
            "\t; preserves a2.",
            "__cazz_memcpy:",
            "\tmoveq #0,d2",
            "\tbra.s __cazz_memcpy_check",
            "__cazz_memcpy_loop:",
            "\tmove.b (a1,d2.l),(a0,d2.l)",
            "\taddq.l #1,d2",
            "__cazz_memcpy_check:",
            "\tcmp.l d0,d2",
            "\tblo.s __cazz_memcpy_loop",
            "\trts",
        );
    }

    if (usedRuntime.has("join")) {
        lines.push(
            "",
            "\t; __cazz_str_join: d0/d1 and d2/d3 are the",
            "\t; two string pairs; returns a fresh arena",
            "\t; string in d0/d1. Always copies.",
            "__cazz_str_join:",
            "\tmovem.l d4-d7/a2,-(sp)",
            "\tmove.l d0,d4",
            "\tmove.l d1,d5",
            "\tmove.l d2,d6",
            "\tmove.l d3,d7",
            "\tmove.l d5,d0",
            "\tadd.l d7,d0",
            "\tbcs __cazz_arena_fail",
            "\tjsr __cazz_alloc",
            "\tmovea.l d0,a2\t; destination",
            "\tmovea.l a2,a0",
            "\tmovea.l d4,a1",
            "\tmove.l d5,d0",
            "\tjsr __cazz_memcpy",
            "\tlea (a2,d5.l),a0",
            "\tmovea.l d6,a1",
            "\tmove.l d7,d0",
            "\tjsr __cazz_memcpy",
            "\tmove.l a2,d0",
            "\tmove.l d5,d1",
            "\tadd.l d7,d1",
            "\tmovem.l (sp)+,d4-d7/a2",
            "\trts",
        );
    }

    if (usedRuntime.has("num2str")) {
        lines.push(
            "",
            "\t; __cazz_num_to_str: d0 = unsigned value,",
            "\t; returns its decimal string in d0/d1,",
            "\t; copied into the arena.",
            "__cazz_num_to_str:",
            "\tmovem.l d4/a2,-(sp)",
            "\tlea -16(sp),sp\t; digit buffer",
            "\tlea 16(sp),a2\t; buffer end, digits go backwards",
            "\tmove.l d0,d4",
            "__cazz_num2str_digit:",
            "\tmove.l d4,d0",
            "\tmoveq #10,d1",
            "\tjsr __cazz_udivmod32",
            "\tmove.l d0,d4\t; quotient",
            "\taddi.l #48,d1\t; remainder + '0'",
            "\tmove.b d1,-(a2)",
            "\ttst.l d4",
            "\tbne.s __cazz_num2str_digit",
            "\tlea 16(sp),a0",
            "\tsuba.l a2,a0\t; length",
            "\tmove.l a0,d4",
            "\tmove.l a0,d0",
            "\tjsr __cazz_alloc",
            "\tmovea.l d0,a0",
            "\tmovea.l a2,a1",
            "\tmove.l d4,d0",
            "\tjsr __cazz_memcpy",
            "\tmove.l a0,d0",
            "\tmove.l d4,d1",
            "\tlea 16(sp),sp",
            "\tmovem.l (sp)+,d4/a2",
            "\trts",
        );
    }

    if (usedRuntime.has("num2str64") || usedRuntime.has("snum2str64")) {
        const signedEntry: Assembly = usedRuntime.has("snum2str64") ? [
            "",
            "\t; __cazz_snum_to_str64: d0/d1 = signed",
            "\t; 64-bit value, returns its decimal string",
            "\t; in d0/d1, copied into the arena.",
            "__cazz_snum_to_str64:",
            "\tmovem.l d4-d6/a2,-(sp)",
            "\tlea -24(sp),sp\t; digit buffer",
            "\tlea 24(sp),a2\t; buffer end, digits go backwards",
            "\tmove.l d0,d4",
            "\tmove.l d1,d5",
            "\tmoveq #0,d6\t; negative flag",
            "\ttst.l d5",
            "\tbpl.s __cazz_snum64_digits",
            "\tneg.l d4\t; magnitude (INT64_MIN wraps to itself)",
            "\tnegx.l d5",
            "\tmoveq #1,d6",
            "\tbra.s __cazz_snum64_digits",
        ] : [];
        const unsignedEntry: Assembly = usedRuntime.has("num2str64") ? [
            "",
            "\t; __cazz_num_to_str64: d0/d1 = unsigned",
            "\t; 64-bit value, returns its decimal string",
            "\t; in d0/d1, copied into the arena.",
            "__cazz_num_to_str64:",
            "\tmovem.l d4-d6/a2,-(sp)",
            "\tlea -24(sp),sp\t; digit buffer",
            "\tlea 24(sp),a2\t; buffer end, digits go backwards",
            "\tmove.l d0,d4",
            "\tmove.l d1,d5",
            "\tmoveq #0,d6\t; negative flag",
        ] : [];
        lines.push(
            ...signedEntry,
            ...unsignedEntry,
            "__cazz_snum64_digits:",
            "\tmove.l d4,d0",
            "\tmove.l d5,d1",
            "\tmoveq #10,d2",
            "\tmoveq #0,d3",
            "\tjsr __cazz_udivmod64",
            "\tmove.l d0,d4\t; quotient low",
            "\tmove.l d1,d5\t; quotient high",
            "\taddi.l #48,d2\t; remainder + '0'",
            "\tmove.b d2,-(a2)",
            "\ttst.l d4",
            "\tbne.s __cazz_snum64_digits",
            "\ttst.l d5",
            "\tbne.s __cazz_snum64_digits",
            "\ttst.l d6",
            "\tbeq.s __cazz_snum64_copy",
            "\tmove.b #45,-(a2)\t; '-'",
            "__cazz_snum64_copy:",
            "\tlea 24(sp),a0",
            "\tsuba.l a2,a0\t; length",
            "\tmove.l a0,d4",
            "\tmove.l a0,d0",
            "\tjsr __cazz_alloc",
            "\tmovea.l d0,a0",
            "\tmovea.l a2,a1",
            "\tmove.l d4,d0",
            "\tjsr __cazz_memcpy",
            "\tmove.l a0,d0",
            "\tmove.l d4,d1",
            "\tlea 24(sp),sp",
            "\tmovem.l (sp)+,d4-d6/a2",
            "\trts",
        );
    }

    if (usedRuntime.has("bool2str")) {
        lines.push(
            "",
            "\t; __cazz_bool_to_str: d0 = bool, returns the",
            "\t; one-character string Y or N in d0/d1.",
            "__cazz_bool_to_str:",
            "\tmove.l d0,-(sp)",
            "\tmoveq #1,d0",
            "\tjsr __cazz_alloc",
            "\tmovea.l d0,a0",
            "\tmove.b #78,(a0)\t; 'N'",
            "\ttst.l (sp)+",
            "\tbeq.s __cazz_bool2str_done",
            "\tmove.b #89,(a0)\t; 'Y'",
            "__cazz_bool2str_done:",
            "\tmoveq #1,d1",
            "\trts",
        );
    }

    if (dosMode() || usedRuntime.has("alloc") || usedRuntime.has("join")
        || usedRuntime.has("num2str") || usedRuntime.has("num2str64")
        || usedRuntime.has("snum2str64") || usedRuntime.has("bool2str")
        || usedRuntime.has("trap")) {
        lines.push(
            "",
            ...(dosMode() ? [
                "\t; Failure traps: message on the DOS console,",
                "\t; exit RETURN_FAIL. Never silent corruption.",
            ] : [
                "\t; Failure traps: message on the text screen",
                "\t; (initialising it if a display takeover or",
                "\t; no print left it down), red background,",
                "\t; halt. Never silent corruption.",
            ]),
            "__cazz_arena_fail:",
            `\tlea __cazz_arena_msg,a0`,
            `\tmove.l #${(dosMode()
                ? "CAZZILLO: OUT OF MEMORY"
                : "CAZZILLO: ARENA EXHAUSTED").length},d0`,
            "\tbra.s __cazz_trap",
            "__cazz_bounds_fail:",
            "\tlea __cazz_bounds_msg,a0",
            `\tmove.l #${"CAZZILLO: CHANGE INDEX OUT OF RANGE".length},d0`,
            "__cazz_trap:",
            "\tjsr __cazz_write",
            "\tjsr __cazz_print_lf",
            ...(dosMode() ? [
                "__cazz_error_halt:",
                "\tmoveq #20,d0\t; RETURN_FAIL",
                "\tjmp __cazz_exit",
            ] : [
                "__cazz_error_halt:",
                "\tmove.w #$0f00,$1280a\t; runtime Copper COLOR00",
                "\tmove.w #$0f00,$180(a6)\t; COLOR00 red",
                "__cazz_trap_halt:",
                "\tbra.s __cazz_trap_halt",
            ]),
        );
    }

    // The DOS text sink is always emitted: startup
    // failures and traps print through it even when
    // the program itself never prints.
    if (dosMode()) {
        lines.push(...dosTextRuntimeAsm());
    } else if (screenNeeded()) {
        lines.push(...printRuntimeAsm());
    }

    return lines;
}


// AmigaDOS runtime helpers, always emitted in DOS
// mode: the exit path every ending goes through
// (program end, dos-exit, traps, startup failures)
// and the C-string copy the dos.library file words
// of lib/amiga-dos.cazz build their names with.
function dosRuntimeAsm(): Assembly {
    return [
        "",
        "\t; __cazz_exit: d0 = return code (RETURN_OK 0,",
        "\t; WARN 5, ERROR 10, FAIL 20). Terminal: restores",
        "\t; the Shell stack, frees heap segments and",
        "\t; stack, closes",
        "\t; dos.library, replies the Workbench message,",
        "\t; restores the caller's registers, returns d0.",
        "__cazz_exit:",
        "\tmove.l d0,__cazz_exit_code",
        "\tjsr __cazz_dos_flush\t; buffered print out first",
        "\tmovea.l __cazz_dos_sp,sp\t; the Shell stack",
        "\tmovea.l $4.w,a6\t; ExecBase",
        "\tmovea.l __cazz_heap_segments,a2",
        "__cazz_exit_seg_loop:",
        "\tmove.l a2,d0",
        "\tbeq.s __cazz_exit_no_segments",
        "\tmovea.l (a2),a3\t; next segment",
        "\tmove.l 4(a2),d0\t; segment size",
        "\tmovea.l a2,a1",
        "\tjsr -210(a6)\t; FreeMem",
        "\tmovea.l a3,a2",
        "\tbra.s __cazz_exit_seg_loop",
        "__cazz_exit_no_segments:",
        "\tmovea.l __cazz_stack_base,a1",
        "\tcmpa.l #0,a1",
        "\tbeq.s __cazz_exit_no_stack",
        "\tmove.l __cazz_stack_size,d0",
        "\tjsr -210(a6)\t; FreeMem",
        "__cazz_exit_no_stack:",
        "\tmovea.l __cazz_dosbase,a1",
        "\tcmpa.l #0,a1",
        "\tbeq.s __cazz_exit_no_dos",
        "\tjsr -414(a6)\t; CloseLibrary",
        "__cazz_exit_no_dos:",
        "\tmovea.l __cazz_wbmsg,a1",
        "\tcmpa.l #0,a1",
        "\tbeq.s __cazz_exit_no_wb",
        "\tjsr -378(a6)\t; ReplyMsg",
        "__cazz_exit_no_wb:",
        "\tmovem.l (sp)+,d2-d7/a2-a6\t; caller's registers",
        "\tmove.l __cazz_exit_code,d0",
        "\trts",
        "",
        "\t; Startup failure lands here (dos.library",
        "\t; missing): RETURN_FAIL.",
        "__cazz_dos_no_dos:",
        "\tmoveq #20,d0\t; RETURN_FAIL",
        "\tjmp __cazz_exit",
        "",
        "\t; __cazz_dos_cstr: a0 = address, d0 = length;",
        "\t; returns a heap copy NUL-terminated in d0,",
        "\t; the shape dos.library names want. Preserves",
        "\t; d1, d3-d7, a2-a3, a5, a6.",
        "__cazz_dos_cstr:",
        "\tmovem.l d4/a2,-(sp)",
        "\tmovea.l a0,a2",
        "\tmove.l d0,d4",
        "\taddq.l #1,d0\t; room for the NUL",
        "\tjsr __cazz_alloc",
        "\tmovea.l d0,a0\t; destination",
        "\tmovea.l a2,a1\t; source",
        "\tmove.l d4,d0\t; length",
        "\tjsr __cazz_memcpy",
        "\tclr.b (a0,d4.l)\t; the NUL",
        "\tmove.l a0,d0",
        "\tmovem.l (sp)+,d4/a2",
        "\trts",
    ];
}

// The DOS text sink: the same __cazz_write /
// __cazz_putc / __cazz_print_lf / __cazz_emit labels
// the print runtime and traps call bare-metal, over
// dos.library Write to Output() instead of the
// bitmap screen -- but buffered (2026-12-24, the
// 12_muldiv modem): fragments accumulate in a 1K
// BSS buffer and one Write carries a whole line.
// Flush points: a chunk containing LF (so nl, print
// and any newline inside a string), a full buffer, a
// chunk of 1K or more (flushed, then written direct,
// partial writes looped), __cazz_dos_flush called by
// lib/amiga-dos.cazz before dos-read and by
// __cazz_exit for every ending (program end,
// dos-exit, traps). Output bytes are identical to
// the unbuffered sink; only the Write count changes.
// Output() is asked at flush time, so Shell
// redirection is honoured. With no dos.library
// (startup failure) writes are dropped, never a
// crash. Preserves d4-d7, a2-a3, a5 and a6
// (ExecBase); clobbers d0-d3, a0-a1.
function dosTextRuntimeAsm(): Assembly {
    return [
        "",
        "\t; __cazz_dos_flush: buffered print bytes to",
        "\t; Output() in one Write (looped over partial",
        "\t; writes); a no-op when the buffer is empty",
        "\t; or dos.library is not open.",
        "__cazz_dos_flush:",
        "\tmovem.l d4-d5/a2/a6,-(sp)",
        "\tmove.l __cazz_dos_outlen,d4",
        "\tbeq.s __cazz_dos_flush_done",
        "\tclr.l __cazz_dos_outlen",
        "\tlea __cazz_dos_outbuf,a2",
        "\tmovea.l __cazz_dosbase,a6",
        "\tcmpa.l #0,a6",
        "\tbeq.s __cazz_dos_flush_done",
        "\tjsr -60(a6)\t; Output",
        "\ttst.l d0",
        "\tbeq.s __cazz_dos_flush_done",
        "\tmove.l d0,d5\t; file handle",
        "__cazz_dos_flush_loop:",
        "\ttst.l d4",
        "\tbeq.s __cazz_dos_flush_done",
        "\tmove.l d5,d1",
        "\tmove.l a2,d2\t; buffer",
        "\tmove.l d4,d3\t; length",
        "\tjsr -48(a6)\t; Write",
        "\ttst.l d0",
        "\tble.s __cazz_dos_flush_done\t; error: drop the rest",
        "\tadda.l d0,a2",
        "\tsub.l d0,d4",
        "\tbra.s __cazz_dos_flush_loop",
        "__cazz_dos_flush_done:",
        "\tmovem.l (sp)+,d4-d5/a2/a6",
        "\trts",
        "",
        "\t; __cazz_write: a0 = address, d0 = length,",
        "\t; appended to the print buffer (see above).",
        "__cazz_write:",
        "\tmovem.l d4-d5/a2/a6,-(sp)",
        "\tmovea.l a0,a2",
        "\tmove.l d0,d4",
        "\ttst.l d4",
        "\tbeq __cazz_write_done",
        "\tcmpi.l #1024,d4",
        "\tbhs __cazz_write_large\t; 1K or more: direct",
        "\tmove.l #1024,d0",
        "\tsub.l __cazz_dos_outlen,d0\t; free space",
        "\tcmp.l d4,d0",
        "\tbhs.s __cazz_write_copy\t; it fits",
        "\tjsr __cazz_dos_flush\t; full: out with the line",
        "__cazz_write_copy:",
        "\tlea __cazz_dos_outbuf,a0",
        "\tadda.l __cazz_dos_outlen,a0",
        "\tmovea.l a2,a1",
        "\tmove.l d4,d5",
        "__cazz_write_copy_loop:",
        "\ttst.l d5",
        "\tbeq.s __cazz_write_copied",
        "\tmove.b (a1)+,(a0)+",
        "\tsubq.l #1,d5",
        "\tbra.s __cazz_write_copy_loop",
        "__cazz_write_copied:",
        "\tadd.l d4,__cazz_dos_outlen",
        "\t; a newline in the chunk ends the line: flush",
        "\tmovea.l a2,a1",
        "\tmove.l d4,d5",
        "__cazz_write_scan:",
        "\ttst.l d5",
        "\tbeq.s __cazz_write_done",
        "\tcmpi.b #10,(a1)+",
        "\tbeq.s __cazz_write_flush",
        "\tsubq.l #1,d5",
        "\tbra.s __cazz_write_scan",
        "__cazz_write_flush:",
        "\tjsr __cazz_dos_flush",
        "\tbra.s __cazz_write_done",
        "__cazz_write_large:",
        "\tjsr __cazz_dos_flush\t; order: buffer first",
        "\tmovea.l __cazz_dosbase,a6",
        "\tcmpa.l #0,a6",
        "\tbeq.s __cazz_write_done",
        "\tjsr -60(a6)\t; Output",
        "\ttst.l d0",
        "\tbeq.s __cazz_write_done",
        "\tmove.l d0,d5\t; file handle",
        "__cazz_write_large_loop:",
        "\ttst.l d4",
        "\tbeq.s __cazz_write_done",
        "\tmove.l d5,d1",
        "\tmove.l a2,d2",
        "\tmove.l d4,d3",
        "\tjsr -48(a6)\t; Write",
        "\ttst.l d0",
        "\tble.s __cazz_write_done",
        "\tadda.l d0,a2",
        "\tsub.l d0,d4",
        "\tbra.s __cazz_write_large_loop",
        "__cazz_write_done:",
        "\tmovem.l (sp)+,d4-d5/a2/a6",
        "\trts",
        "",
        "\t; __cazz_putc: d0 = character byte, into the",
        "\t; print buffer through __cazz_write (an LF",
        "\t; byte flushes the line).",
        "__cazz_putc:",
        "\tsubq.l #4,sp",
        "\tmove.b d0,(sp)",
        "\tlea (sp),a0",
        "\tmoveq #1,d0",
        "\tjsr __cazz_write",
        "\tlea 4(sp),sp",
        "\trts",
        "",
        "\t; __cazz_print_lf / __cazz_emit: newline, and",
        "\t; the low byte of d0, through __cazz_putc.",
        "__cazz_print_lf:",
        "\tmoveq #10,d0",
        "\tbra __cazz_putc",
        "__cazz_emit:",
        "\tbra __cazz_putc",
    ];
}

// The text-screen runtime: lazy screen setup, one
// character out (screen plus serial mirror), string
// write, and the descriptor-driven print of a value
// (printValueRuntimeAsm below, recursive for arrays
// and structs over the vasm descriptors of ast.ts).
function printRuntimeAsm(): Assembly {
    return [
        "",
        "\t; __cazz_screen_init: 1-bitplane 320x256 PAL",
        "\t; text screen at $10000, Copper list at",
        "\t; $12800, white on black, serial mirror at",
        "\t; 9600 baud. Clobbers d0/a0 only.",
        "__cazz_screen_init:",
        "\tlea $10000,a0\t; clear the bitplane",
        "\tmove.w #2559,d0\t; 10240 bytes / 4 - 1",
        "__cazz_screen_clear:",
        "\tclr.l (a0)+",
        "\tdbra d0,__cazz_screen_clear",
        "\tlea $12800,a0\t; Copper list",
        "\tmove.w #$00e0,(a0)+\t; BPL1PTH",
        "\tmove.w #$0001,(a0)+\t; $10000 high word",
        "\tmove.w #$00e2,(a0)+\t; BPL1PTL",
        "\tmove.w #$0000,(a0)+\t; $10000 low word",
        "\tmove.w #$0180,(a0)+\t; COLOR00",
        "\tmove.w #$0000,(a0)+\t; black background",
        "\tmove.w #$0182,(a0)+\t; COLOR01",
        "\tmove.w #$0fff,(a0)+\t; white text",
        "\tmove.w #$ffff,(a0)+\t; Copper end",
        "\tmove.w #$fffe,(a0)+",
        "\tmove.w #$2c81,$08e(a6)\t; DIWSTRT",
        "\tmove.w #$2cc1,$090(a6)\t; DIWSTOP: 256 lines from $2c",
        "\tmove.w #$0038,$092(a6)\t; DDFSTRT",
        "\tmove.w #$00d0,$094(a6)\t; DDFSTOP",
        "\tmove.w #$1200,$100(a6)\t; BPLCON0: 1 plane, colour",
        "\tclr.w $102(a6)\t; BPLCON1",
        "\tclr.w $108(a6)\t; BPL1MOD",
        "\tmove.w #$0000,$180(a6)\t; COLOR00 black",
        "\tmove.w #$0fff,$182(a6)\t; COLOR01 white",
        "\tmove.l #$12800,$080(a6)\t; COP1LCH",
        "\tclr.w $088(a6)\t; COPJMP1: restart Copper",
        "\tmove.w #$8380,$096(a6)\t; DMACON: DMAEN+BPLEN+COPEN",
        "\tmove.w #372,$032(a6)\t; SERPER: 9600 baud PAL",
        "\tclr.l __cazz_cursor_x",
        "\tclr.l __cazz_cursor_y",
        "\tmove.l #1,__cazz_screen_ready",
        "\trts",
        "",
        "\t; __cazz_putc: d0 = character byte. Draws it",
        "\t; at the cursor (40x32, wrap and scroll) and",
        "\t; mirrors the raw byte to the serial port.",
        "\t; LF newline, CR carriage return, other",
        "\t; control bytes draw as a space.",
        "__cazz_putc:",
        "\tmove.l d0,d3",
        "\tandi.l #$ff,d3",
        "\ttst.l __cazz_screen_ready",
        "\tbne.s __cazz_putc_ready",
        "\tjsr __cazz_screen_init",
        "__cazz_putc_ready:",
        "__cazz_putc_serwait:",
        "\tbtst #13,$018(a6)\t; SERDATR: transmit buffer empty",
        "\tbeq.s __cazz_putc_serwait",
        "\tmove.l d3,d0",
        "\tori.l #$0100,d0\t; stop bit",
        "\tmove.w d0,$030(a6)\t; SERDAT",
        "\tcmpi.l #10,d3",
        "\tbeq __cazz_putc_newline",
        "\tcmpi.l #13,d3",
        "\tbeq __cazz_putc_cr",
        "\tcmpi.l #32,d3",
        "\tblo.s __cazz_putc_space",
        "\tcmpi.l #126,d3",
        "\tbls.s __cazz_putc_draw",
        "__cazz_putc_space:",
        "\tmoveq #32,d3",
        "__cazz_putc_draw:",
        "\tmove.l d3,d0",
        "\tsubi.l #32,d0",
        "\tlsl.l #3,d0\t; 8 bytes per glyph",
        "\tlea __cazz_font,a1",
        "\tadda.l d0,a1\t; glyph rows",
        "\tmove.l __cazz_cursor_y,d0",
        "\tmulu.w #320,d0\t; 8 pixel rows of 40 bytes",
        "\tadd.l __cazz_cursor_x,d0",
        "\tlea $10000,a0",
        "\tadda.l d0,a0\t; destination byte",
        "\tmoveq #7,d1",
        "__cazz_putc_row:",
        "\tmove.b (a1)+,(a0)",
        "\tlea 40(a0),a0",
        "\tdbra d1,__cazz_putc_row",
        "\taddq.l #1,__cazz_cursor_x",
        "\tcmpi.l #40,__cazz_cursor_x",
        "\tblo.s __cazz_putc_done",
        "__cazz_putc_newline:",
        "\tclr.l __cazz_cursor_x",
        "\taddq.l #1,__cazz_cursor_y",
        "\tcmpi.l #32,__cazz_cursor_y",
        "\tblo.s __cazz_putc_done",
        "\t; scroll up one text row (320 bytes)",
        "\tlea $10140,a0",
        "\tlea $10000,a1",
        "\tmove.w #2479,d0\t; 9920 bytes / 4 - 1",
        "__cazz_putc_scroll:",
        "\tmove.l (a0)+,(a1)+",
        "\tdbra d0,__cazz_putc_scroll",
        "\tmove.w #79,d0\t; last row: 320 / 4 - 1",
        "__cazz_putc_clearlast:",
        "\tclr.l (a1)+",
        "\tdbra d0,__cazz_putc_clearlast",
        "\tmove.l #31,__cazz_cursor_y",
        "__cazz_putc_done:",
        "\trts",
        "__cazz_putc_cr:",
        "\tclr.l __cazz_cursor_x",
        "\trts",
        "",
        "\t; __cazz_write: a0 = address, d0 = length.",
        "__cazz_write:",
        "\tmovem.l d4/a2,-(sp)",
        "\tmovea.l a0,a2",
        "\tmove.l d0,d4",
        "\tbra.s __cazz_write_check",
        "__cazz_write_loop:",
        "\tmoveq #0,d0",
        "\tmove.b (a2)+,d0",
        "\tjsr __cazz_putc",
        "\tsubq.l #1,d4",
        "__cazz_write_check:",
        "\ttst.l d4",
        "\tbne.s __cazz_write_loop",
        "\tmovem.l (sp)+,d4/a2",
        "\trts",
        "",
        "\t; __cazz_print_lf / __cazz_emit: newline, and",
        "\t; the low byte of d0, through __cazz_putc.",
        "__cazz_print_lf:",
        "\tmoveq #10,d0",
        "\tbra __cazz_putc",
        "__cazz_emit:",
        "\tbra __cazz_putc",
    ];
}

// The recursive descriptor print routine, separate
// because it needs the unsigned-decimal conversion
// too. Descriptor layout on Amiga (ast.ts): array is
// kind/elemSize/flags/pad bytes then the element
// descriptor longword at +4; struct is kind plus pad,
// field count longword at +4, then 16-byte field
// entries at +8 (label, label length, byte offset,
// field descriptor). The formatting is
// simFormatPrintValue in sim.ts, the shared semantics:
// a struct is [X 1 Y 2] compact and labelled field
// lines vertical, an array of structs is [[X 1]
// [X 3]] compact and blank-line separated blocks
// vertical, nested fields indent two spaces per
// level, labels uppercase. Callee-saved registers hold
// the descriptor (a2), value (d4), length (d5), mode
// (d6) and indent (d7) across the recursion; loop
// state lives in the stack frame.
function printValueRuntimeAsm(): Assembly {
    const writeConst = (label: string, length: number): Assembly => [
        `\tlea ${label},a0`,
        `\tmoveq #${length},d0`,
        "\tjsr __cazz_write",
    ];

    // Load the value at slot a3 and print it with
    // descriptor a0, the caller's mode d6 and indent
    // d7 plus the delta in d2. Tail-jumps into
    // __cazz_print_value, which preserves d4-d7/a2-a3.
    const callSlot: Assembly = [
        "",
        "\t; __cazz_pv_call_slot: a0 = descriptor,",
        "\t; a3 = value slot, d2 = indent delta,",
        "\t; d6 = mode, d7 = indent.",
        "__cazz_pv_call_slot:",
        "\tmove.l (a3),d0",
        "\tmoveq #0,d1",
        "\tmove.l d2,d3\t; indent delta",
        "\tmoveq #0,d2",
        "\tmove.b (a0),d2\t; descriptor kind",
        "\tcmpi.l #4,d2\t; string: pair, length follows",
        "\tbeq.s __cazz_pv_slot_len",
        "\tcmpi.l #5,d2\t; array",
        "\tbeq.s __cazz_pv_slot_len",
        ...(usedRuntime.has("print_int64") ? [
            "\tcmpi.l #12,d2\t; 2long: high longword follows",
            "\tbeq.s __cazz_pv_slot_len",
            "\tcmpi.l #13,d2\t; s2long",
            "\tbeq.s __cazz_pv_slot_len",
        ] : []),
        "\tcmpi.l #8,d2\t; word",
        "\tbne.s __cazz_pv_slot_call",
        "__cazz_pv_slot_len:",
        "\tmove.l 4(a3),d1",
        "__cazz_pv_slot_call:",
        "\tmove.l d6,d2\t; mode",
        "\tadd.l d7,d3\t; indent",
        "\tjmp __cazz_print_value",
    ];

    // Print the struct field whose entry is at 4(sp)
    // of the print frame: a zero record address is the
    // zero-filled missing field of a record, printed
    // as zero fields instead of dereferencing address
    // 0. Used by both struct forms; the labels differ
    // per form, so the caller passes its suffix.
    const structFieldValue = (suffix: string): Assembly => [
        `\ttst.l d4`,
        `\tbne.s __cazz_pv_struct_${suffix}_load`,
        "\tmovea.l 4(sp),a3\t; field entry",
        "\tmovea.l 12(a3),a0\t; field descriptor",
        "\tmoveq #0,d0",
        "\tmoveq #0,d1",
        "\tmove.l d6,d2",
        "\tmove.l d7,d3",
        "\taddq.l #1,d3",
        "\tjsr __cazz_print_value",
        `\tbra.s __cazz_pv_struct_${suffix}_next`,
        `__cazz_pv_struct_${suffix}_load:`,
        "\tmovea.l 4(sp),a3\t; field entry",
        "\tmove.l 8(a3),d0\t; field offset",
        "\tmovea.l 12(a3),a0\t; field descriptor",
        "\tmovea.l d4,a3\t; record address",
        "\tadda.l d0,a3\t; field slot",
        "\tmoveq #1,d2\t; indent delta",
        "\tjsr __cazz_pv_call_slot",
        `__cazz_pv_struct_${suffix}_next:`,
    ];

    return [
        "",
        "\t; __cazz_print_uint: d0 = unsigned value,",
        "\t; printed in decimal, no newline.",
        "__cazz_print_uint:",
        "\tmovem.l d4/a2,-(sp)",
        "\tlea -16(sp),sp\t; digit buffer",
        "\tlea 16(sp),a2\t; buffer end, digits go backwards",
        "\tmove.l d0,d4",
        "__cazz_uint_digit:",
        "\tmove.l d4,d0",
        "\tmoveq #10,d1",
        "\tjsr __cazz_udivmod32",
        "\tmove.l d0,d4\t; quotient",
        "\taddi.l #48,d1\t; remainder + '0'",
        "\tmove.b d1,-(a2)",
        "\ttst.l d4",
        "\tbne.s __cazz_uint_digit",
        "\tlea 16(sp),a0",
        "\tsuba.l a2,a0\t; length",
        "\tmove.l a0,d0",
        "\tmovea.l a2,a0\t; first digit",
        "\tjsr __cazz_write",
        "\tlea 16(sp),sp",
        "\tmovem.l (sp)+,d4/a2",
        "\trts",
        ...(usedRuntime.has("print_signed32") ? [
            "",
            "\t; __cazz_print_sint32: d0 = signed value,",
            "\t; printed in decimal, no newline.",
            "__cazz_print_sint32:",
            "\ttst.l d0",
            "\tbpl __cazz_print_uint",
            "\tmove.l d0,-(sp)",
            "\tmoveq #45,d0\t; '-'",
            "\tjsr __cazz_putc",
            "\tmove.l (sp)+,d0",
            "\tneg.l d0\t; magnitude (INT32_MIN wraps to itself)",
            "\tjmp __cazz_print_uint",
        ] : []),
        ...(usedRuntime.has("print_int64") ? [
            "",
            "\t; __cazz_print_uint64: d0/d1 = unsigned",
            "\t; 64-bit value (lo/hi), printed in decimal,",
            "\t; no newline, through the 64-bit divider.",
            "__cazz_print_uint64:",
            "\tmovem.l d4-d5/a2,-(sp)",
            "\tlea -24(sp),sp\t; digit buffer",
            "\tlea 24(sp),a2\t; buffer end, digits go backwards",
            "\tmove.l d0,d4",
            "\tmove.l d1,d5",
            "__cazz_uint64_digit:",
            "\tmove.l d4,d0",
            "\tmove.l d5,d1",
            "\tmoveq #10,d2",
            "\tmoveq #0,d3",
            "\tjsr __cazz_udivmod64",
            "\tmove.l d0,d4\t; quotient low",
            "\tmove.l d1,d5\t; quotient high",
            "\taddi.l #48,d2\t; remainder + '0'",
            "\tmove.b d2,-(a2)",
            "\ttst.l d4",
            "\tbne.s __cazz_uint64_digit",
            "\ttst.l d5",
            "\tbne.s __cazz_uint64_digit",
            "\tlea 24(sp),a0",
            "\tsuba.l a2,a0\t; length",
            "\tmove.l a0,d0",
            "\tmovea.l a2,a0\t; first digit",
            "\tjsr __cazz_write",
            "\tlea 24(sp),sp",
            "\tmovem.l (sp)+,d4-d5/a2",
            "\trts",
        ] : []),
        ...callSlot,
        "",
        "\t; __cazz_print_value: a0 = static descriptor",
        "\t; (kind byte, see printKindOf in ast.ts),",
        "\t; d0 = value or address, d1 = pair length,",
        "\t; d2 = mode (0/1 compact prin with or without",
        "\t; struct labels, 2/3 vertical print),",
        "\t; d3 = indent level.",
        "__cazz_print_value:",
        "\tmovem.l d4-d7/a2-a3,-(sp)",
        "\tlea -12(sp),sp\t; locals: index, entry, cursor",
        "\tmovea.l a0,a2",
        "\tmove.l d0,d4",
        "\tmove.l d1,d5",
        "\tmove.l d2,d6",
        "\tmove.l d3,d7",
        "\tmoveq #0,d0",
        "\tmove.b (a2),d0\t; descriptor kind",
        "\tcmpi.l #1,d0\t; bool",
        "\tbeq __cazz_pv_bool",
        "\tcmpi.l #4,d0\t; string",
        "\tbeq __cazz_pv_pair",
        "\tcmpi.l #8,d0\t; word, printed as its string",
        "\tbeq __cazz_pv_pair",
        "\tcmpi.l #5,d0\t; array",
        "\tbeq __cazz_pv_array",
        "\tcmpi.l #6,d0\t; struct",
        "\tbeq __cazz_pv_struct",
        ...(usedRuntime.has("print_signed32") ? [
            "\tcmpi.l #9,d0\t; sbyte",
            "\tbeq __cazz_pv_sbyte",
            "\tcmpi.l #10,d0\t; snumber",
            "\tbeq __cazz_pv_sint32",
            "\tcmpi.l #11,d0\t; slong",
            "\tbeq __cazz_pv_sint32",
        ] : []),
        ...(usedRuntime.has("print_int64") ? [
            "\tcmpi.l #12,d0\t; 2long",
            "\tbeq __cazz_pv_uint64",
            "\tcmpi.l #13,d0\t; s2long",
            "\tbeq __cazz_pv_sint64",
        ] : []),
        "\t; byte, number, long, addr: unsigned decimal",
        "\tmove.l d4,d0",
        "\tjsr __cazz_print_uint",
        "\tbra __cazz_pv_done",
        "__cazz_pv_bool:",
        "\tmoveq #78,d0\t; 'N'",
        "\ttst.l d4",
        "\tbeq.s __cazz_pv_putc",
        "\tmoveq #89,d0\t; 'Y'",
        "__cazz_pv_putc:",
        "\tjsr __cazz_putc",
        "\tbra __cazz_pv_done",
        "__cazz_pv_pair:",
        "\tmovea.l d4,a0",
        "\tmove.l d5,d0",
        "\tjsr __cazz_write",
        "\tbra __cazz_pv_done",
        ...(usedRuntime.has("print_signed32") ? [
            "__cazz_pv_sbyte:",
            "\tmove.l d4,d0",
            "\text.w d0\t; sign-extend SByte",
            "\text.l d0",
            "\tjsr __cazz_print_sint32",
            "\tbra __cazz_pv_done",
            "__cazz_pv_sint32:",
            "\tmove.l d4,d0\t; SNumber/SLong, already 32 bit",
            "\tjsr __cazz_print_sint32",
            "\tbra __cazz_pv_done",
        ] : []),
        ...(usedRuntime.has("print_int64") ? [
            "__cazz_pv_sint64:",
            "\ttst.l d5\t; sign is the high longword",
            "\tbpl.s __cazz_pv_uint64",
            "\tmoveq #45,d0\t; '-'",
            "\tjsr __cazz_putc",
            "\tneg.l d4\t; magnitude (INT64_MIN wraps to itself)",
            "\tnegx.l d5",
            "__cazz_pv_uint64:",
            "\tmove.l d4,d0",
            "\tmove.l d5,d1",
            "\tjsr __cazz_print_uint64",
            "\tbra __cazz_pv_done",
        ] : []),

        // Array: bracket form unless vertical with a
        // composite element, which joins the items
        // with a newline (blank line between structs).
        "__cazz_pv_array:",
        "\tcmpi.l #2,d6",
        "\tblo __cazz_pv_array_bracket",
        "\tbtst #0,2(a2)\t; element composite?",
        "\tbeq __cazz_pv_array_bracket",
        "\tclr.l (sp)\t; index",
        "\tmove.l d4,8(sp)\t; cursor",
        "__cazz_pv_array_v_loop:",
        "\tmove.l (sp),d0",
        "\tcmp.l d5,d0",
        "\tbhs __cazz_pv_done",
        "\ttst.l d0",
        "\tbeq.s __cazz_pv_array_v_item",
        "\tbtst #1,2(a2)\t; element is a struct?",
        "\tbeq.s __cazz_pv_array_v_nl",
        ...writeConst("__cazz_lflf", 2),
        "\tbra.s __cazz_pv_array_v_item",
        "__cazz_pv_array_v_nl:",
        ...writeConst("__cazz_lf", 1),
        "__cazz_pv_array_v_item:",
        "\tmovea.l 4(a2),a0\t; element descriptor",
        "\tmovea.l 8(sp),a3\t; element slot",
        "\tmoveq #0,d2\t; indent delta",
        "\tjsr __cazz_pv_call_slot",
        "\tmoveq #0,d0",
        "\tmove.b 1(a2),d0\t; element size",
        "\tadd.l d0,8(sp)",
        "\taddq.l #1,(sp)",
        "\tbra __cazz_pv_array_v_loop",

        "__cazz_pv_array_bracket:",
        ...writeConst("__cazz_lbracket", 1),
        "\tclr.l (sp)",
        "\tmove.l d4,8(sp)",
        "__cazz_pv_array_b_loop:",
        "\tmove.l (sp),d0",
        "\tcmp.l d5,d0",
        "\tbhs.s __cazz_pv_array_b_done",
        "\ttst.l d0",
        "\tbeq.s __cazz_pv_array_b_item",
        ...writeConst("__cazz_space", 1),
        "__cazz_pv_array_b_item:",
        "\tmovea.l 4(a2),a0",
        "\tmovea.l 8(sp),a3",
        "\tmoveq #0,d2",
        "\tjsr __cazz_pv_call_slot",
        "\tmoveq #0,d0",
        "\tmove.b 1(a2),d0",
        "\tadd.l d0,8(sp)",
        "\taddq.l #1,(sp)",
        "\tbra __cazz_pv_array_b_loop",
        "__cazz_pv_array_b_done:",
        ...writeConst("__cazz_rbracket", 1),
        "\tbra __cazz_pv_done",

        // Struct: compact bracket form, or vertical
        // field lines with the indent pad.
        "__cazz_pv_struct:",
        "\tcmpi.l #2,d6",
        "\tbhs __cazz_pv_struct_vertical",
        ...writeConst("__cazz_lbracket", 1),
        "\tclr.l (sp)\t; field index",
        "__cazz_pv_struct_c_loop:",
        "\tmove.l (sp),d0",
        "\tcmp.l 4(a2),d0\t; field count",
        "\tbhs.s __cazz_pv_struct_c_done",
        "\ttst.l d0",
        "\tbeq.s __cazz_pv_struct_c_field",
        ...writeConst("__cazz_space", 1),
        "__cazz_pv_struct_c_field:",
        "\tmove.l (sp),d0",
        "\tlsl.l #4,d0\t; 16 bytes per field entry",
        "\tlea 8(a2,d0.l),a3",
        "\tmove.l a3,4(sp)\t; entry",
        "\tbtst #0,d6\t; odd modes drop the labels",
        "\tbne.s __cazz_pv_struct_c_value",
        "\tmovea.l (a3),a0\t; label",
        "\tmove.l 4(a3),d0\t; label length",
        "\tjsr __cazz_write",
        ...writeConst("__cazz_space", 1),
        "__cazz_pv_struct_c_value:",
        ...structFieldValue("c"),
        "\taddq.l #1,(sp)",
        "\tbra __cazz_pv_struct_c_loop",
        "__cazz_pv_struct_c_done:",
        ...writeConst("__cazz_rbracket", 1),
        "\tbra __cazz_pv_done",

        "__cazz_pv_struct_vertical:",
        "\tclr.l (sp)",
        "__cazz_pv_struct_v_loop:",
        "\tmove.l (sp),d0",
        "\tcmp.l 4(a2),d0",
        "\tbhs __cazz_pv_done",
        "\ttst.l d0",
        "\tbeq.s __cazz_pv_struct_v_field",
        ...writeConst("__cazz_lf", 1),
        "__cazz_pv_struct_v_field:",
        "\tmove.l (sp),d0",
        "\tlsl.l #4,d0",
        "\tlea 8(a2,d0.l),a3",
        "\tmove.l a3,4(sp)\t; entry",
        // Composite field? kind 6, or kind 5 with the
        // composite flag on its element.
        "\tmovea.l 12(a3),a0\t; field descriptor",
        "\tmoveq #0,d0",
        "\tmove.b (a0),d0",
        "\tcmpi.l #6,d0",
        "\tbeq.s __cazz_pv_struct_v_composite",
        "\tcmpi.l #5,d0",
        "\tbne.s __cazz_pv_struct_v_scalar",
        "\tbtst #0,2(a0)",
        "\tbeq.s __cazz_pv_struct_v_scalar",
        "__cazz_pv_struct_v_composite:",
        "\tbtst #0,d6",
        "\tbne.s __cazz_pv_struct_v_value",
        "\tjsr __cazz_print_pad",
        "\tmovea.l 4(sp),a3",
        "\tmovea.l (a3),a0\t; label",
        "\tmove.l 4(a3),d0",
        "\tjsr __cazz_write",
        ...writeConst("__cazz_colon_lf", 2),
        "\tbra.s __cazz_pv_struct_v_value",
        "__cazz_pv_struct_v_scalar:",
        "\tjsr __cazz_print_pad",
        "\tbtst #0,d6",
        "\tbne.s __cazz_pv_struct_v_value",
        "\tmovea.l 4(sp),a3",
        "\tmovea.l (a3),a0\t; label",
        "\tmove.l 4(a3),d0",
        "\tjsr __cazz_write",
        ...writeConst("__cazz_colon_space", 2),
        "__cazz_pv_struct_v_value:",
        ...structFieldValue("v"),
        "\taddq.l #1,(sp)",
        "\tbra __cazz_pv_struct_v_loop",

        "__cazz_pv_done:",
        "\tlea 12(sp),sp",
        "\tmovem.l (sp)+,d4-d7/a2-a3",
        "\trts",
        "",
        "\t; __cazz_print_pad: two spaces per indent",
        "\t; level in d7, preserved across the call.",
        "__cazz_print_pad:",
        "\tmove.l d4,-(sp)",
        "\tmove.l d7,d4",
        "\tadd.l d4,d4",
        "__cazz_pad_loop:",
        "\ttst.l d4",
        "\tbeq.s __cazz_pad_done",
        "\tmoveq #32,d0\t; space",
        "\tjsr __cazz_putc",
        "\tsubq.l #1,d4",
        "\tbra.s __cazz_pad_loop",
        "__cazz_pad_done:",
        "\tmove.l (sp)+,d4",
        "\trts",
    ];
}

// String literals registered during compilation, as
// byte rows in the image: writable, so poke into a
// string literal behaves as on the heap (stage 3).
function stringTableAsm(): Assembly {
    const lines: Assembly = [];
    S.stringTable.forEach((str, index) => {
        lines.push(`__cazz_str${index}:`);
        if (str.length === 0) {
            lines.push("\tdc.b 0\t; empty string, length 0");
            return;
        }
        const bytes = [...str].map(c => c.charCodeAt(0) & 255);
        for (let i = 0; i < bytes.length; i += 32) {
            lines.push(`\tdc.b ${bytes.slice(i, i + 32).join(",")}`);
        }
    });
    return lines;
}

// The font table in the image, only when something
// prints: 95 glyphs of 8 bytes.
function fontAsm(): Assembly {
    const lines: Assembly = ["", "\tcnop 0,4", "__cazz_font:"];
    AMIGA_FONT.forEach((glyph, index) => {
        lines.push(`\tdc.b ${glyph.join(",")}\t; ${index + 32}`);
    });
    return lines;
}


// The lines of an asm body: one string literal, or an
// array block of string literals.
function asmBodyLines(token: Token): string[] {
    const code = token.childs[0];
    return code.type === "array_block"
        ? code.childs.map(child => child.txt)
        : [code.txt];
}

// vasm Motorola syntax reads a mnemonic in column 0
// as a label, so user asm lines are indented by the
// emitter unless they already carry leading space, a
// label, or a comment. The body is otherwise verbatim.
function indentAsmLines(lines: string[]): string[] {
    return lines.map(line => {
        if (line.trim() === "" || /^\s/.test(line)
            || /^[A-Za-z_][A-Za-z0-9_]*:/.test(line)
            || line.trimStart().startsWith(";")) {
            return line;
        }
        return "\t" + line;
    });
}

function checkAsmInterpolation(token: Token, lines: string[], where: string): void {
    // The two Amiga modes refuse each other's asm
    // forms by name (see the header): bare-metal
    // hardware access under AmigaOS would trash the
    // system display, and DOS runtime labels do not
    // exist in the bare-metal image.
    for (const line of lines) {
        const code = line.split(";")[0];
        if (dosMode()) {
            const hardware = code.match(
                /\$0*(?:dff|bfe|bfd)[0-9a-f]*/i)
                ?? code.match(/__cazz_(?:screen_ready|screen_init|font)\b/);
            if (hardware !== null) {
                logError(token.loc,
                    `${where}: '${hardware[0]}' is bare-metal Amiga hardware access, not available in --amiga-dos mode: the command runs under AmigaOS, use lib/amiga-dos.cazz (lib/amiga.cazz is the bare-metal library)`);
                exit();
            }
        } else {
            const dosForm = code.match(
                /__cazz_(?:dos|execbase|argline|exit)\w*|dos\.library/i);
            if (dosForm !== null) {
                logError(token.loc,
                    `${where}: '${dosForm[0]}' is an AmigaDOS form, not available in the bare-metal image: compile with --amiga-dos for a Shell command (lib/amiga-dos.cazz)`);
                exit();
            }
        }
    }

    // 6502 and x86 mnemonics with no m68k namesake: an
    // asm body written for the C64/VCS or for x86 (a
    // lib/c64.cazz or lib/linux.cazz macro) refuses
    // here by name instead of reaching vasm as garbage.
    // Shared mnemonics (jmp, cmp, lea, nop, and the
    // conditional branches beq/bne/bcc/bcs/bmi/bpl/
    // bvc/bvs, which are m68k branches too) are not
    // listed; x86 register names are refused too.
    const foreign = new Set([
        "lda", "ldx", "ldy", "sta", "stx", "sty", "rti", "brk",
        "pha", "pla", "php", "plp", "tax", "tay", "txa", "tya",
        "tsx", "txs", "inx", "iny", "dex", "dey", "adc", "sbc",
        "ora", "asl", "lsr", "rol", "ror", "clc", "sec", "cld",
        "sed", "cli", "sei", "clv", "bit",
        "mov", "push", "pop", "call", "ret", "syscall", "xor",
        "imul", "idiv", "shl", "shr", "test", "je", "jne", "ja",
        "jb", "jae", "jbe", "inc", "dec",
    ]);
    for (const line of lines) {
        if (/[!&][A-Za-z_]/.test(line.split(";")[0])) {
            logError(token.loc,
                `${where}: !var/&var interpolation is not supported on amiga; parameters arrive in registers (see the contract in src/m68k.ts)`);
            exit();
        }
        const code = line.split(";")[0].trim()
            .replace(/^[A-Za-z_][A-Za-z0-9_]*:\s*/, "");
        const mnemonic = code.match(/^[A-Za-z]+/)?.[0].toLowerCase();
        if (mnemonic !== undefined && foreign.has(mnemonic)) {
            logError(token.loc,
                `${where}: '${mnemonic}' is not m68k assembly; the body was written for another target (see the contract in src/m68k.ts)`);
            exit();
        }
        if (/\b(r[abcd]x|r[sd]i|r[bs]p|r1[0-5]|r[89]|e[abcd]x|e[sd]i)\b/
            .test(code)) {
            logError(token.loc,
                `${where}: x86 register in m68k assembly; the body was written for x86 (see the contract in src/m68k.ts)`);
            exit();
        }
    }
}

// Bodies of the live naked definitions, emitted once
// after the runtime. Liveness is the 6502 rule: a body
// is emitted exactly when the generated code calls its
// label (the facade scans it into S.nakedCodegenRoots
// before the prog emit; generated calls are written
// JSR so that scan sees them), or another live naked
// body does, transitively. The body is verbatim under
// the definition name; '@' becomes a per-body unique
// number so local labels cannot collide between
// bodies.
function nakedBodiesAsm(prog: Token): Assembly {
    const definitions: { child: Token, lines: string[] }[] = [];
    for (const child of prog.childs) {
        if (nakedDefinitionOf(child) === undefined) continue;
        const asmToken = child.childs[0].childs.find(c => c.type === "asm")!;
        definitions.push({ child, lines: asmBodyLines(asmToken) });
    }
    if (definitions.length === 0) return [];

    const scanCalls = (lines: string[]): Set<string> => {
        const called = new Set<string>();
        for (const line of lines) {
            const code = line.split(";")[0];
            for (const match of code.matchAll(
                /\b(?:jsr|bsr|jmp|bra)(?:\.[a-z])?\s+([A-Za-z_][A-Za-z0-9_]*)\b/gi)) {
                called.add(match[1]);
            }
        }
        return called;
    };

    const byName = new Map<string, { child: Token, lines: string[] }>();
    const ownerByLabel = new Map<string, string>();
    for (const definition of definitions) {
        if (!byName.has(definition.child.txt)) {
            byName.set(definition.child.txt, definition);
        }
        ownerByLabel.set(definition.child.txt, definition.child.txt);
        for (const line of definition.lines) {
            const label = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*):/);
            if (label !== null && !ownerByLabel.has(label[1])) {
                ownerByLabel.set(label[1], definition.child.txt);
            }
        }
    }

    const live = new Set<string>();
    if (S.nakedCodegenRoots === undefined) {
        for (const { child } of definitions) live.add(child.txt);
    } else {
        const worklist = [...S.nakedCodegenRoots]
            .map(name => ownerByLabel.get(name))
            .filter((name): name is string => name !== undefined);
        while (worklist.length > 0) {
            const name = worklist.pop()!;
            if (live.has(name)) continue;
            live.add(name);
            for (const called of scanCalls(byName.get(name)!.lines)) {
                const owner = ownerByLabel.get(called);
                if (owner !== undefined && !live.has(owner)) worklist.push(owner);
            }
        }
    }

    const ret: Assembly = [];
    let bodyIndex = 0;
    for (const { child, lines } of definitions) {
        if (!live.has(child.txt)) continue;
        if (byName.get(child.txt)!.child !== child) {
            logError(child.loc,
                `naked function '${child.txt}' is defined more than once: the name is the label on amiga, overloads cannot share it`);
            exit();
        }
        const asmToken = child.childs[0].childs.find(c => c.type === "asm")!;
        // The libraries are mode-specific: a live naked
        // word from the other mode's library is refused
        // by name, whichever registers it touches.
        const origin = child.loc.filename;
        if (dosMode() && /(^|\/)lib\/amiga\.cazz$/.test(origin)) {
            logError(child.loc,
                `naked function '${child.txt}' comes from lib/amiga.cazz, the bare-metal library: in --amiga-dos mode use lib/amiga-dos.cazz`);
            exit();
        }
        if (!dosMode() && /(^|\/)lib\/amiga-dos\.cazz$/.test(origin)) {
            logError(child.loc,
                `naked function '${child.txt}' comes from lib/amiga-dos.cazz: compile with --amiga-dos for a Shell command, the bare-metal image has no AmigaOS`);
            exit();
        }
        checkAsmInterpolation(asmToken, lines, `naked function '${child.txt}'`);

        const codeLines = lines.filter(line =>
            line.trim() !== "" && !line.trim().startsWith(";"));
        const isDataLine = (line: string) =>
            /^([A-Za-z_][A-Za-z0-9_]*:\s*)?(dc\.[bwl]|ds\.[bwl]|even|cnop)\b/i
                .test(line.trim());
        let coreEnd = codeLines.length;
        while (coreEnd > 0 && isDataLine(codeLines[coreEnd - 1])) coreEnd--;
        const coreLines = codeLines.slice(0, coreEnd);
        const isReturn = (line: string) =>
            /^(rts|jmp|bra)(\.[a-z])?\b/i.test(line.trim());
        const last = coreLines[coreLines.length - 1] ?? "";
        if (!isReturn(last)) {
            logError(asmToken.loc,
                `naked function '${child.txt}' must end with its own rts: no fall-through into the next routine`);
            exit();
        }

        ret.push("", `; naked function '${child.txt}'`);
        ret.push(`${child.txt}:`);
        ret.push(...indentAsmLines(lines).map(line =>
            line.replaceAll("@", `_naked${bodyIndex}`)));
        bodyIndex++;
    }
    return ret;
}


// AmigaDOS epilogue: return the exit code through
// __cazz_exit, the runtime and naked bodies in CODE,
// then DATA (dos.library name, print constants, trap
// messages, rom tables, print descriptors, string
// literals -- every label reference among them a
// RELOC32) and BSS (globals and runtime state, zeroed
// by startup). No font, no screen, no halt loop.
function dosProgEmitAsm(token: Token): Assembly {
    const globals: Assembly = [];
    for (const [def, label] of globalLabels) {
        globals.push(
            `${label}:\t; global '${def.token.txt}'`,
            `\tds.l ${longwordCount(def.out)}`,
        );
    }
    const bytes = (text: string) =>
        [...text].map(c => c.charCodeAt(0)).join(",");

    return [
        "",
        "\t; program end: the exit code lib/amiga-dos",
        "\t; words set (RETURN_OK 0 by default)",
        "\tunlk a5",
        "\tmove.l __cazz_exit_code,d0",
        "\tjmp __cazz_exit",
        ...runtimeAsm(),
        ...(usedRuntime.has("print") ? printValueRuntimeAsm() : []),
        ...nakedBodiesAsm(token),
        "",
        "\tsection __cazz_data,DATA",
        "\tcnop 0,4",
        "__cazz_dos_name:",
        `\tdc.b ${bytes("dos.library")},0`,
        "__cazz_dos_empty:",
        "\tdc.b 0\t; the empty argument line",
        ...(usedRuntime.has("print") ? [
            "",
            "__cazz_lf:",
            "\tdc.b 10",
            "__cazz_lflf:",
            "\tdc.b 10,10",
            "__cazz_lbracket:",
            "\tdc.b 91\t; [",
            "__cazz_rbracket:",
            "\tdc.b 93\t; ]",
            "__cazz_space:",
            "\tdc.b 32",
            "__cazz_colon_space:",
            "\tdc.b 58,32",
            "__cazz_colon_lf:",
            "\tdc.b 58,10",
        ] : []),
        "",
        "__cazz_arena_msg:",
        `\tdc.b ${bytes("CAZZILLO: OUT OF MEMORY")}`,
        "__cazz_bounds_msg:",
        `\tdc.b ${bytes("CAZZILLO: CHANGE INDEX OUT OF RANGE")}`,
        ...romTables.flatMap(table => [
            "",
            "\tcnop 0,4",
            `${table.label}:\t; rom-array, one longword per element`,
            ...table.bytes.map(byte => `\tdc.l ${byte}`),
        ]),
        "",
        ...S.printDescriptors.flatMap(d => d.lines),
        ...stringTableAsm(),
        "",
        "\tsection __cazz_bss,BSS",
        "\tcnop 0,4",
        "__cazz_bss_start:",
        ...globals,
        "__cazz_heap_segments:",
        "\tds.l 1\t; heap segment list head",
        "__cazz_heap_free:",
        "\tds.l 1",
        "__cazz_heap_scope:",
        "\tds.l 1",
        "__cazz_heap_global_scope:",
        "\tds.l 2",
        "__cazz_heap_capacity:",
        "\tds.l 1\t; total segment bytes",
        "__cazz_heap_peak:",
        "\tds.l 1\t; peak capacity, for the trim quota",
        "__cazz_stack_base:",
        "\tds.l 1",
        "__cazz_stack_size:",
        "\tds.l 1",
        "__cazz_dos_sp:",
        "\tds.l 1",
        "__cazz_execbase:",
        "\tds.l 1",
        "__cazz_dosbase:",
        "\tds.l 1",
        "__cazz_wbmsg:",
        "\tds.l 1",
        "__cazz_argline:",
        "\tds.l 1",
        "__cazz_argline_len:",
        "\tds.l 1",
        "__cazz_exit_code:",
        "\tds.l 1",
        "__cazz_dos_ioerr:",
        "\tds.l 1",
        "__cazz_dos_outlen:",
        "\tds.l 1",
        "__cazz_dos_outbuf:",
        "\tds.b 1024\t; the print buffer (dosTextRuntimeAsm)",
        "__cazz_bss_end:",
        "\tcnop 0,4",
        "__cazz_image_end:",
    ];
}

// Program epilogue: exit-by-halt (dark green
// background), the runtime routines the program used,
// read-only data (font, print descriptors in vasm
// form, string literals) and the BSS (runtime state,
// zeroed by startup; ds.l in the binary image, so the
// loader brings zeros and startup zeroes again --
// declared, the image stays one raw binary).
function progEmitAsm(token: Token): Assembly {
    if (dosMode()) return dosProgEmitAsm(token);
    const globals: Assembly = [];
    for (const [def, label] of globalLabels) {
        globals.push(
            `${label}:\t; global '${def.token.txt}'`,
            `\tds.l ${longwordCount(def.out)}`,
        );
    }

    const prints = screenNeeded();
    const traps = usedRuntime.has("alloc") || usedRuntime.has("join")
        || usedRuntime.has("num2str") || usedRuntime.has("num2str64")
        || usedRuntime.has("snum2str64") || usedRuntime.has("bool2str")
        || usedRuntime.has("trap");
    const bytes = (text: string) =>
        [...text].map(c => c.charCodeAt(0)).join(",");

    return [
        "",
        "\t; exit by halt: dark green background = done.",
        "\t; Patch the runtime Copper list's COLOR00",
        "\t; value (at $1280a) as well as the register:",
        "\t; the Copper rewrites COLOR00 every frame,",
        "\t; and it must keep running or the bitplane",
        "\t; pointer runs away through memory.",
        "\tmove.w #$0020,$1280a",
        "\tmove.w #$0020,$180(a6)\t; COLOR00 dark green",
        "__cazz_halt:",
        "\tbra.s __cazz_halt",
        ...runtimeAsm(),
        ...(usedRuntime.has("print") ? printValueRuntimeAsm() : []),
        ...nakedBodiesAsm(token),
        ...(prints ? fontAsm() : []),
        ...(usedRuntime.has("print") ? [
            "",
            "__cazz_lf:",
            "\tdc.b 10",
            "__cazz_lflf:",
            "\tdc.b 10,10",
            "__cazz_lbracket:",
            "\tdc.b 91\t; [",
            "__cazz_rbracket:",
            "\tdc.b 93\t; ]",
            "__cazz_space:",
            "\tdc.b 32",
            "__cazz_colon_space:",
            "\tdc.b 58,32",
            "__cazz_colon_lf:",
            "\tdc.b 58,10",
        ] : []),
        ...(traps ? [
            "",
            "__cazz_arena_msg:",
            `\tdc.b ${bytes("CAZZILLO: ARENA EXHAUSTED")}`,
            "__cazz_bounds_msg:",
            `\tdc.b ${bytes("CAZZILLO: CHANGE INDEX OUT OF RANGE")}`,
        ] : []),
        ...romTables.flatMap(table => [
            "",
            "\tcnop 0,4",
            `${table.label}:\t; rom-array, one longword per element`,
            ...table.bytes.map(byte => `\tdc.l ${byte}`),
        ]),
        "",
        ...S.printDescriptors.flatMap(d => d.lines),
        ...stringTableAsm(),
        "",
        "\tcnop 0,4",
        "__cazz_bss_start:",
        ...globals,
        "__cazz_arena_top:",
        "\tds.l 1",
        "__cazz_arena_base:",
        "\tds.l 1",
        "__cazz_heap_free:",
        "\tds.l 1",
        "__cazz_heap_scope:",
        "\tds.l 1",
        "__cazz_heap_global_scope:",
        "\tds.l 2",
        ...(prints ? [
            "__cazz_cursor_x:",
            "\tds.l 1",
            "__cazz_cursor_y:",
            "\tds.l 1",
        ] : []),
        // Always present, print or not: lib/amiga.cazz
        // clears it by name when a program takes over
        // the display, so the next print or trap
        // re-initialises the runtime text screen.
        "__cazz_screen_ready:",
        "\tds.l 1",
        "__cazz_bss_end:",
        "\tcnop 0,4",
        "__cazz_image_end:",
    ];
}

// print/prin: the value child has been compiled
// (scalar or struct address in d0, pair in d0/d1); the
// mode child is never compiled as a value. The static
// descriptor for the value type is reused as on the
// other targets, in vasm form, and the recursive
// runtime interprets it (composite values included).
function printEmitter(): M68kEmitter {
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
            const descriptor = printDescriptorFor(token.context!, valueType, target);
            usedRuntime.add("print");
            const needsInt = printNeedsInt(token.context!, valueType);
            if (needsInt.signed32) usedRuntime.add("print_signed32");
            if (needsInt.int64) usedRuntime.add("print_int64");
            const lines: Assembly = [
                `; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                `\tlea ${descriptor},a0`,
                `\tmoveq #${mode},d2\t; print mode`,
                "\tmoveq #0,d3\t; indent level 0",
                "\tjsr __cazz_print_value",
            ];
            if (mode >= 2) {
                usedRuntime.add("lf");
                lines.push("\tjsr __cazz_print_lf");
            }
            return lines;
        },
    };
}

// ---------------------------------------------------------------------------
// Definitions, calls, returns
// ---------------------------------------------------------------------------

// A definition. A value definition stores its
// initializer (already compiled) into its slot or BSS
// global. A function definition emits nothing here:
// the body was emitted by the ref_block child, jumped
// over at the definition point. A parameter
// declaration emits nothing: the prologue copied the
// argument into the slot. Macro and asm-macro
// definitions expand at call sites and emit nothing;
// their bodies are not compiled (child prelude).
function litWordEmitter(): M68kEmitter {
    const isSkippedBody = (token: Token): boolean => {
        const def = getWordDefinition(token.context, token.txt);
        return def?.type === "function"
            && (def.isMacro || def.naked
                || token.functionSignature?.asmMacro === true);
    };
    const isParamDecl = (token: Token): boolean => {
        const frame = frameByContext.get(token.context!);
        return frame?.paramDecls?.has(token) === true;
    };

    return {
        childPrelude: (token) =>
            isSkippedBody(token) || isParamDecl(token) ? undefined : [],

        emit: (token) => {
            const def = getWordDefinition(token.context, token.txt);
            if (def === undefined) {
                logError(token.loc,
                    `cannot find declaration for '${token.txt}', compiler error`);
                exit();
            }
            if (def.type === "function") {
                return [`; definition of '${token.txt}' (body above, jumped over)`];
            }
            if (def.type === "struct" || def.type === "derived") {
                return [`; struct declaration '${token.txt}'`];
            }
            if (isParamDecl(token)) return [];

            // A record field definition: the record
            // address is on top of the stack (the record
            // prelude pushed it), the value in d0/d1.
            if (token.parent?.type === "record") {
                const field = fieldInfo(token,
                    token.parent.parent?.out, token.txt);
                return [
                    "\tmovea.l (sp),a0\t; record being built",
                    ...heapEscapeAsm(field.type),
                    ...storeToSlotAsm(field.type, field.offset),
                ];
            }
            return storeVarAsm(token, def);
        },
    };
}

// A function body: jump over it at the definition
// point, prologue with frame and parameter copies,
// body statements (children, compiled by the facade),
// and an epilogue the early-return jumps also target.
// The body's last value is already in d0 (pair:
// d0/d1).
function refBlockEmitter(): M68kEmitter {
    return {
        prelude: (token) => {
            const frame = frameByContext.get(token.context!);
            if (frame === undefined || frame.signature === undefined) {
                logError(token.loc,
                    `a function body without a definition is not yet supported on amiga (docs/amiga-plan.md)`);
                exit();
            }

            frameStack.push(frame);

            const lines: Assembly = [
                `\tjmp ${frame.afterLabel}\t; jump over the body of '${frame.name}'`,
                `${frame.label}:\t; '${frame.name}' (${frame.signature.ins.map(humanReadableType).join(", ")}) -> ${humanReadableType(frame.signature.out)}`,
                `\tlink a5,#-${frame.size}\t; frame`,
                "\tmove.l a4,-4(a5)\t; static link",
                ...(programAllocates && frame.heapScopeOffset !== undefined ? [
                    `\tlea -${frame.heapScopeOffset}(a5),a4\t; heap scope record`,
                    "\tjsr __cazz_heap_scope_enter",
                ] : []),
            ];
            if (programAllocates) usedRuntime.add("alloc");

            // Copy the arguments into their slots:
            // d0-d3 first, then the stack longwords at
            // 8(a5), 12(a5), ... (saved a5 at 0(a5),
            // return address at 4(a5)). A scalar slot
            // is masked in memory afterwards, so the
            // slot invariant holds whoever the caller
            // was (a naked body may pass an unmasked
            // Byte in d0).
            const decls = token.childs.slice(0, frame.signature.ins.length);
            const names = decls.map(decl => decl.txt).reverse();
            let longword = 0;
            names.forEach((name, index) => {
                const type = frame.signature!.ins[index];
                const paramDef = token.context!.varsDefinition[name];
                const slot = paramDef?.type === "value"
                    ? frame.slots.get(paramDef) : undefined;
                if (slot === undefined) return;
                for (let part = 0; part < longwordCount(type); part++) {
                    const disp = isPairType(type)
                        ? (part === 0 ? -(slot.offset + 4) : -slot.offset)
                        : -slot.offset;
                    if (longword < ARG_REGS.length) {
                        lines.push(
                            `\tmove.l ${ARG_REGS[longword]},${disp}(a5)\t; parameter '${name}'`);
                    } else {
                        const source = 8 + (longword - ARG_REGS.length) * 4;
                        lines.push(`\tmove.l ${source}(a5),d0\t; parameter '${name}'`);
                        lines.push(`\tmove.l d0,${disp}(a5)`);
                    }
                    longword++;
                }
                if (type === "byte" || type === "bool" || type === "sbyte") {
                    lines.push(`\tandi.l #$ff,${-slot.offset}(a5)\t; mask parameter '${name}'`);
                }
            });

            lines.push(`${frame.bodyLabel}:\t; body of '${frame.name}'`);
            return lines;
        },

        emit: (token) => {
            const frame = frameByContext.get(token.context!)!;
            frameStack.pop();
            const heapExit: Assembly = programAllocates
                && frame.heapScopeOffset !== undefined ? [
                    "\tmove.l d0,-(sp)\t; preserve return value",
                    "\tmove.l d1,-(sp)",
                    isPairType(frame.signature!.out)
                        || (frame.signature!.out instanceof Array
                            && frame.signature!.out[0] === "usertype")
                        ? "\tmove.l d0,-(sp)\t; returned block moves to caller"
                        : "\tclr.l -(sp)\t; no returned heap block",
                    `\tlea -${frame.heapScopeOffset}(a5),a0\t; heap scope record`,
                    "\tmove.l a0,-(sp)",
                    "\tjsr __cazz_heap_scope_exit",
                    "\tlea 8(sp),sp",
                    "\tmove.l (sp)+,d1",
                    "\tmove.l (sp)+,d0",
                ] : [];
            return [
                `${frame.endLabel}:`,
                ...heapExit,
                "\tunlk a5",
                "\trts",
                `${frame.afterLabel}:`,
            ];
        },
    };
}

// A word use: a variable load, or a call. Call
// arguments are compiled by the facade and staged by
// the child epilogue; the emit places them, loads the
// static link into a4, calls, and cleans the outgoing
// area up.
function wordEmitter(): M68kEmitter {
    return {
        childEpilogue: (token, childIndex) => {
            const signature = token.functionSignature;
            if (signature === undefined) return [];
            const type = signature.ins[childIndex];
            if (isPairType(type)) {
                return [
                    "\tmove.l d0,-(sp)\t; stage argument (address)",
                    "\tmove.l d1,-(sp)\t; stage argument (length)",
                ];
            }
            return ["\tmove.l d0,-(sp)\t; stage argument"];
        },

        emit: (token) => {
            const def = getWordDefinition(token.context, token.txt);
            if (def === undefined) {
                logError(token.loc,
                    `cannot find declaration for '${token.txt}', compiler error`);
                exit();
            }
            if (def.type === "value") {
                return loadVarAsm(token, def);
            }
            if (def.type === "struct" || def.type === "derived") {
                logError(token.loc,
                    `struct name '${token.txt}' used as a value is not supported on amiga (docs/amiga-plan.md)`);
                exit();
            }

            const signature = token.functionSignature;
            if (signature === undefined) {
                logError(token.loc,
                    `'${token.txt}' used as a value: indirect calls are not yet supported on amiga (docs/amiga-plan.md)`);
                exit();
            }
            if (def.naked && signature.token.context?.parent !== undefined) {
                logError(token.loc,
                    `naked function '${token.txt}' defined inside a function is not yet supported on amiga: naked bodies live at program level (docs/amiga-plan.md)`);
                exit();
            }

            const label = signatureLabels.get(signature);
            if (label === undefined) {
                logError(token.loc,
                    `cannot find the code label of '${token.txt}' on amiga, compiler error`);
                exit();
            }

            const longwords = signature.ins.reduce(
                (sum, type) => sum + longwordCount(type), 0);

            // Tail recursion guarantee, stage 3: a
            // direct self call in tail position is a
            // jump to the body, reusing this
            // activation. Every argument is already
            // evaluated and staged on the stack, so no
            // parameter is rebound before all arguments
            // have read the old values (the swap case).
            // The heap scope is recycled first: blocks
            // passed as arguments stay in the reused
            // scope, every other allocation of this
            // iteration is freed, exactly as the
            // returned block moves to the caller at
            // exit. Then the staged longwords copy
            // into the parameter slots, sp resets to
            // the frame base and control jumps to the
            // body: frame, static link and captures
            // are untouched, so depth is constant.
            const frame = currentFrame();
            if (token.tailCall && frame.signature === signature
                && frame.bodyLabel !== undefined) {
                const lines: Assembly = [
                    `\t; tail call to '${token.txt}': reuse the activation`,
                ];
                if (programAllocates && frame.heapScopeOffset !== undefined) {
                    usedRuntime.add("alloc");
                    const keepLongwords: number[] = [];
                    let li = 0;
                    for (const type of signature.ins) {
                        if (isPairType(type)
                            || (type instanceof Array && type[0] === "usertype")) {
                            keepLongwords.push(li);
                        }
                        li += longwordCount(type);
                    }
                    keepLongwords.forEach((longwordIndex, pushed) => {
                        const offset = (longwords - 1 - longwordIndex + pushed) * 4;
                        lines.push(
                            `\tmove.l ${offset}(sp),d0\t; argument block to keep`,
                            "\tmove.l d0,-(sp)");
                    });
                    lines.push(
                        "\tmovea.l sp,a1\t; argument blocks to keep",
                        `\tmoveq #${keepLongwords.length},d0`,
                        `\tlea -${frame.heapScopeOffset}(a5),a0\t; heap scope record`,
                        "\tjsr __cazz_heap_scope_recycle");
                    if (keepLongwords.length > 0) {
                        lines.push(`\tlea ${keepLongwords.length * 4}(sp),sp`);
                    }
                }
                const decls = signature.token.childs[0].childs
                    .slice(0, signature.ins.length);
                const names = decls.map(decl => decl.txt).reverse();
                let longword = 0;
                names.forEach((name, index) => {
                    const type = signature.ins[index];
                    const paramDef = frame.context.varsDefinition[name];
                    const slot = paramDef?.type === "value"
                        ? frame.slots.get(paramDef) : undefined;
                    for (let part = 0; part < longwordCount(type); part++) {
                        if (slot !== undefined) {
                            const disp = isPairType(type)
                                ? (part === 0 ? -(slot.offset + 4) : -slot.offset)
                                : -slot.offset;
                            lines.push(
                                `\tmove.l ${(longwords - 1 - longword) * 4}(sp),d0\t; parameter '${name}'`,
                                `\tmove.l d0,${disp}(a5)`);
                        }
                        longword++;
                    }
                    if (slot !== undefined
                        && (type === "byte" || type === "bool" || type === "sbyte")) {
                        lines.push(`\tandi.l #$ff,${-slot.offset}(a5)\t; mask parameter '${name}'`);
                    }
                });
                lines.push(
                    `\tlea -${frame.size}(a5),sp\t; reset to the frame base`,
                    `\tjmp ${frame.bodyLabel}\t; tail recursion`);
                return lines;
            }

            const placement = placementAsm(longwords);

            // Static link: the frame of the scope the
            // function was defined in, reached by
            // walking the current frame's chain. The
            // defining frame is the current frame or a
            // lexical ancestor of it, because the
            // definition is in scope at the call site.
            const definingContext = owningFrameContext(
                signature.token.context ?? token.context!);
            const definingFrame = frameByContext.get(definingContext);
            const steps = definingFrame === undefined
                ? undefined : frameStepsTo(definingFrame);
            if (steps === undefined) {
                logError(token.loc,
                    `'${token.txt}' is not defined in a lexically enclosing frame on amiga, compiler error`);
                exit();
            }
            const staticLink: Assembly = ["\tmovea.l a5,a4\t; static link"];
            for (let i = 0; i < steps; i++) {
                staticLink.push("\tmovea.l -4(a4),a4");
            }

            return [
                ...placement.lines,
                ...staticLink,
                `\tJSR ${label}\t; '${token.txt}'`,
                ...(placement.cleanup > 0
                    ? [`\tlea ${placement.cleanup}(sp),sp\t; outgoing arguments`] : []),
                ...maskResultAsm(signature.out),
            ];
        },
    };
}

// Inline asm, including the asm-macro form: the code
// child is never compiled, the input children are
// staged like call arguments and placed in d0-d3, the
// body is verbatim, the result is d0 (pair: d0/d1)
// masked to the declared type.
function asmEmitter(): M68kEmitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 0 ? undefined : [],

        childEpilogue: (token, childIndex) => {
            if (childIndex === 0) return [];
            const type = token.asmIns?.[childIndex - 1] ?? "number";
            if (isPairType(type)) {
                return [
                    "\tmove.l d0,-(sp)\t; stage asm input (address)",
                    "\tmove.l d1,-(sp)\t; stage asm input (length)",
                ];
            }
            return ["\tmove.l d0,-(sp)\t; stage asm input"];
        },

        emit: (token) => {
            if (token.nakedBody) {
                logError(token.loc,
                    `a naked asm body outside its definition is not yet supported on amiga (docs/amiga-plan.md)`);
                exit();
            }
            const lines = asmBodyLines(token);
            checkAsmInterpolation(token, lines, "inline asm");

            const inputs = token.asmIns ?? [];
            const longwords = inputs.reduce(
                (sum, type) => sum + longwordCount(type), 0);
            const placement = placementAsm(longwords);

            return [
                ...placement.lines,
                "; inline asm (inputs in d0-d3, result in d0)",
                ...indentAsmLines(lines),
                ...(placement.cleanup > 0
                    ? [`\tlea ${placement.cleanup}(sp),sp\t; asm inputs`] : []),
                ...maskResultAsm(token.asmOut ?? "void"),
            ];
        },
    };
}

// ---------------------------------------------------------------------------
// Stage 3: arrays, structs, strings, foreach, poke/peek
//
// Element and field layout is declared in the header:
// whole longwords, 4 bytes scalar/struct-reference, 8
// pair. The helpers below are the one place that knows
// it, so at/change/foreach/arrow/record/print agree.
// ---------------------------------------------------------------------------

function elemSize(type: ValueType): number {
    return isPairType(type) ? 8 : 4;
}

// Load the value at offset(a0) into d0 (pair: d0/d1),
// leaving a0 at the slot address, which the addr and
// inc/dec emitters read back for a field/element.
function loadFromSlotAsm(type: ValueType, offset = 0): Assembly {
    const lines: Assembly = [`\tmove.l ${offset}(a0),d0`];
    if (isPairType(type)) {
        lines.push(`\tmove.l ${offset + 4}(a0),d1`);
    }
    if (offset !== 0) lines.push(`\tlea ${offset}(a0),a0`);
    return lines;
}

// Store d0 (pair: d0/d1) at offset(a0), preserving
// all three registers.
function storeToSlotAsm(type: ValueType, offset = 0): Assembly {
    const lines: Assembly = [`\tmove.l d0,${offset}(a0)`];
    if (isPairType(type)) {
        lines.push(`\tmove.l d1,${offset + 4}(a0)`);
    }
    return lines;
}

function allocCallAsm(): Assembly {
    usedRuntime.add("alloc");
    return ["\tjsr __cazz_alloc"];
}

// The field of a struct type by name: byte offset and
// value type, from the declaration. The offset sums
// the declared field sizes, exactly the print
// descriptor's offsets.
function fieldInfo(
    token: Token, structType: ValueType | undefined, fieldName: string,
): { offset: number, type: ValueType } {
    if (structType === undefined || typeof structType === "string"
        || structType[0] !== "usertype") {
        logError(token.loc,
            `'${fieldName}' of a non-struct value on amiga, compiler error`);
        exit();
    }
    const def = getWordDefinition(token.context, structType[1]);
    if (def?.type !== "struct") {
        logError(token.loc,
            `cannot find struct definition '${structType[1]}' on amiga, compiler error`);
        exit();
    }
    let offset = 0;
    for (const element of def.elements) {
        if (element.name === fieldName) {
            return { offset, type: element.def.out ?? element.type };
        }
        offset += elemSize(element.type);
    }
    logError(token.loc,
        `'${fieldName}' is not a field of ${structType[1]} on amiga, compiler error`);
    exit();
}

function structSize(token: Token, structType: ValueType | undefined): number {
    if (structType === undefined || typeof structType === "string"
        || structType[0] !== "usertype") {
        logError(token.loc, `record of a non-struct type on amiga, compiler error`);
        exit();
    }
    const def = getWordDefinition(token.context, structType[1]);
    if (def?.type !== "struct") {
        logError(token.loc,
            `cannot find struct definition '${structType[1]}' on amiga, compiler error`);
        exit();
    }
    return def.elements.reduce(
        (sum, element) => sum + elemSize(element.type), 0);
}

// array [elements]: the array_block stages each
// element on the stack as it evaluates (source order,
// nested allocations first, as in the simulator), then
// the block allocates and stores them back in reverse.
function arrayBlockEmitter(): M68kEmitter {
    const elementType = (token: Token): ValueType => {
        if (token.childs.length === 0) {
            logError(token.loc,
                `an empty array block has no element type on amiga`);
            exit();
        }
        return getReturnTypeOfAWord(token.childs[0]);
    };

    return {
        childEpilogue: (token) => {
            const type = elementType(token);
            if (isPairType(type)) {
                return [
                    "\tmove.l d0,-(sp)\t; stage array element (address)",
                    "\tmove.l d1,-(sp)\t; stage array element (length)",
                ];
            }
            return ["\tmove.l d0,-(sp)\t; stage array element"];
        },

        emit: (token) => {
            const type = elementType(token);
            const count = token.childs.length;
            const size = elemSize(type);
            const lines: Assembly = [
                `\tmove.l #${count * size},d0\t; array of ${count} ${humanReadableType(type)}`,
                ...allocCallAsm(),
                "\tmovea.l d0,a0\t; array base",
            ];
            for (let i = count - 1; i >= 0; i--) {
                if (isPairType(type)) {
                    lines.push(
                        "\tmove.l (sp)+,d1",
                        "\tmove.l (sp)+,d0",
                        ...heapEscapeAsm(type),
                        ...storeToSlotAsm(type, i * size),
                    );
                } else {
                    lines.push(
                        "\tmove.l (sp)+,d0",
                        ...heapEscapeAsm(type),
                        ...storeToSlotAsm(type, i * size),
                    );
                }
            }
            lines.push(
                "\tmove.l a0,d0",
                `\tmove.l #${count},d1\t; array length`,
            );
            return lines;
        },
    };
}

// array n Type: sized allocation, zero-filled by the
// arena. array [elements] delegates to the block.
function arrayEmitter(): M68kEmitter {
    return {
        childPrelude: (token, childIndex) =>
            token.childs.length === 2 && childIndex === 1
                ? undefined : [],

        emit: (token) => {
            if (token.childs.length === 1) return [];
            const type = (token.out as [string, ValueType])[1];
            const size = elemSize(type);
            const shift = size === 8 ? 3 : 2;
            usedRuntime.add("alloc");
            return [
                `\tcmpi.l #${Math.floor((dosMode() ? 0x3fffffff : 0x70000) / size)},d0\t; array length`,
                "\tbhi __cazz_arena_fail",
                "\tmove.l d0,d1\t; length, preserved by alloc",
                `\tlsl.l #${shift},d0\t; bytes`,
                ...allocCallAsm(),
            ];
        },
    };
}

// rom-array Byte [values]: a read-only longword table
// in the image, read through the ordinary pair. The
// value block is data and is never compiled.
function romArrayEmitter(): M68kEmitter {
    return {
        childPrelude: () => undefined,

        emit: (token) => {
            const bytes = romArrayBytes(token);
            const label = `__cazz_rom${romTables.length}`;
            romTables.push({ label, bytes });
            return [
                `\tlea ${label},a0\t; rom-array table`,
                "\tmove.l a0,d0",
                `\tmove.l #${bytes.length},d1`,
            ];
        },
    };
}

// arr at i / string at i. No bounds check, as in the
// simulator. A string element is a fresh one-character
// arena copy. a0 is left at the element slot (or the
// character in the original) for the addr emitter.
function atEmitter(): M68kEmitter {
    return {
        childEpilogue: (_token, childIndex) =>
            childIndex === 0
                ? ["\tmove.l d0,-(sp)\t; spill array/string address"]
                : [],

        emit: (token) => {
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (childType === "string"
                || (childType instanceof Array && childType[0] === "word")) {
                return [
                    "\tmovea.l (sp)+,a0",
                    "\tadda.l d0,a0\t; character address",
                    "\tmoveq #0,d0",
                    "\tmove.b (a0),d0",
                    "\tmove.l a0,-(sp)",
                    "\tmove.l d0,-(sp)",
                    "\tmoveq #1,d0",
                    ...allocCallAsm(),
                    "\tmove.l (sp)+,d1\t; the character",
                    "\tmovea.l d0,a0",
                    "\tmove.b d1,(a0)",
                    "\tmovea.l (sp)+,a0\t; character address in the original",
                    "\tmoveq #1,d1",
                ];
            }
            if (!isArrayLikeType(childType)) {
                logError(token.loc,
                    `'at' of ${humanReadableType(childType)} on amiga, compiler error`);
                exit();
            }
            const type = childType[1];
            const shift = elemSize(type) === 8 ? 3 : 2;
            return [
                "\tmovea.l (sp)+,a0\t; array address",
                `\tlsl.l #${shift},d0\t; index * element size`,
                "\tadda.l d0,a0",
                ...loadFromSlotAsm(type),
            ];
        },
    };
}

// change arr i value: the index is checked against
// the length before the value evaluates (the
// simulator's order), trapping clearly out of range.
function changeEmitter(): M68kEmitter {
    return {
        childEpilogue: (_token, childIndex) =>
            childIndex === 0
                ? [
                    "\tmove.l d0,-(sp)\t; spill array address",
                    "\tmove.l d1,-(sp)\t; spill array length",
                ]
                : [],

        childPrelude: (_token, childIndex) => {
            if (childIndex !== 2) return [];
            usedRuntime.add("trap");
            return [
                "\tcmp.l (sp),d0\t; index against length",
                "\tbhs __cazz_bounds_fail",
                "\tmove.l d0,-(sp)\t; spill index",
            ];
        },

        emit: (token) => {
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (!isArrayLikeType(childType)) {
                logError(token.loc,
                    `'change' of ${humanReadableType(childType)} on amiga, compiler error`);
                exit();
            }
            const type = childType[1];
            const shift = elemSize(type) === 8 ? 3 : 2;
            return [
                "\tmove.l d0,d2\t; value",
                "\tmove.l d1,d3",
                "\tmove.l (sp)+,d0\t; index",
                "\tlea 4(sp),sp\t; length, checked already",
                "\tmovea.l (sp)+,a0\t; array address",
                `\tlsl.l #${shift},d0`,
                "\tadda.l d0,a0",
                ...heapEscapeAsm(type, "d2"),
                "\tmove.l d2,(a0)",
                ...(isPairType(type)
                    ? ["\tmove.l d3,4(a0)"] : []),
            ];
        },
    };
}

// foreach arr 'i' 'v' [body]: the iterable pair is
// snapshotted into frame state slots, the binders are
// copies written before each body run, a change to a
// future element is seen when the scan reaches it, and
// assigning a binder steers nothing. The string form
// binds a fresh one-character copy per element.
function foreachFieldEmitter(): M68kEmitter {
    return {
        emit: (token) => {
            logError(token.loc, `foreach-field is only available in the simulator and at compile time inside macros for now, not on this target yet`);
            exit();
        },
    };
}

function foreachEmitter(): M68kEmitter {
    return {
        childPrelude: (token, childIndex) => {
            if (childIndex === 1 || childIndex === 2) return undefined;
            if (childIndex !== 3) return [];

            const info = token.foreachInfo!;
            const slots = foreachSlots.get(token)!;
            const isString = info.iterableType === "string";
            const size = isString ? 1 : elemSize(info.elementType);
            const shift = size === 8 ? 3 : size === 4 ? 2 : 0;
            const lines: Assembly = [
                `\tmove.l d0,-${slots.cursor}(a5)\t; foreach cursor`,
                ...(shift === 0 ? [] : [`\tlsl.l #${shift},d1`]),
                "\tadd.l d0,d1",
                `\tmove.l d1,-${slots.end}(a5)\t; foreach end`,
                `\tclr.l -${slots.index}(a5)`,
                "__cazz_foreach_start_@:",
                `\tmovea.l -${slots.cursor}(a5),a0`,
                `\tcmpa.l -${slots.end}(a5),a0`,
                "\tblo.s __cazz_foreach_body_@",
                "\tjmp __cazz_foreach_end_@",
                "__cazz_foreach_body_@:",
            ];

            const valueDef = foreachBinderDef(token, info.valueName);
            if (valueDef !== undefined) {
                if (isString) {
                    lines.push(
                        "\tmoveq #0,d0",
                        "\tmove.b (a0),d0",
                        "\tmove.l d0,-(sp)",
                        "\tmoveq #1,d0",
                        ...allocCallAsm(),
                        "\tmove.l (sp)+,d1\t; the character",
                        "\tmovea.l d0,a0",
                        "\tmove.b d1,(a0)",
                        "\tmoveq #1,d1",
                    );
                } else {
                    lines.push(...loadFromSlotAsm(info.elementType));
                }
                lines.push(...storeVarAsm(token, valueDef));
            }

            const indexDef = foreachBinderDef(token, info.indexName);
            if (indexDef !== undefined) {
                lines.push(
                    `\tmove.l -${slots.index}(a5),d0`,
                    ...storeVarAsm(token, indexDef),
                );
            }
            return lines;
        },

        emit: (token) => {
            const info = token.foreachInfo!;
            const slots = foreachSlots.get(token)!;
            const size = info.iterableType === "string"
                ? 1 : elemSize(info.elementType);
            return [
                `\taddi.l #${size},-${slots.cursor}(a5)`,
                `\taddq.l #1,-${slots.index}(a5)`,
                "\tjmp __cazz_foreach_start_@",
                "__cazz_foreach_end_@:",
            ];
        },
    };
}

// struct Name [fields]: a declaration, no code. The
// field block is data for the layout and descriptors.
function structEmitter(): M68kEmitter {
    return {
        childPrelude: () => undefined,
        emit: (token) => [`; struct '${token.childs[0].txt}' declared`],
    };
}

// new Name [fields]: the name child is data, the
// record child builds the value.
function newEmitter(): M68kEmitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 0 ? undefined : [],
        emit: () => [],
    };
}

// A record under new: allocate zero-filled arena
// space and push its address for the field definitions
// to store through (see litWordEmitter); the emit pops
// it back as the struct value. Missing fields stay
// zero.
function recordEmitter(): M68kEmitter {
    return {
        prelude: (token) => {
            const size = structSize(token, token.parent?.out);
            return [
                `\tmove.l #${size},d0\t; record of ${humanReadableType(token.parent?.out)}`,
                ...allocCallAsm(),
                "\tmove.l d0,-(sp)\t; record being built",
            ];
        },

        emit: () => ["\tmove.l (sp)+,d0\t; the record address"],
    };
}

// record -> field: load from the field slot, a0 left
// at the slot for the addr emitter.
function arrowEmitter(): M68kEmitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 1 ? undefined : [],

        emit: (token) => {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const field = fieldInfo(token, structType, token.childs[1].txt);
            return [
                "\tmovea.l d0,a0\t; record address",
                ...loadFromSlotAsm(field.type, field.offset),
            ];
        },
    };
}

// record -> field: value. The record address is
// spilled while the value evaluates.
function setArrowEmitter(): M68kEmitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 1 ? undefined : [],

        childEpilogue: (_token, childIndex) =>
            childIndex === 0
                ? ["\tmove.l d0,-(sp)\t; spill record address"]
                : [],

        emit: (token) => {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const field = fieldInfo(token, structType, token.childs[1].txt);
            return [
                "\tmovea.l (sp)+,a0\t; record address",
                ...heapEscapeAsm(field.type),
                ...storeToSlotAsm(field.type, field.offset),
            ];
        },
    };
}

// poke/peek: one byte at a real Amiga address,
// chipset registers included. No low-address trap:
// the hardware space is the intended target here.
// Word/long access is composed from bytes,
// big-endian, or done by lib/amiga.cazz words with
// their declared even alignment (see the header).
function pokeEmitter(): M68kEmitter {
    return {
        childEpilogue: (_token, childIndex) =>
            childIndex === 0
                ? ["\tmove.l d0,-(sp)\t; spill poke address"]
                : [],

        emit: () => [
            "\tmovea.l (sp)+,a0",
            "\tmove.b d0,(a0)",
        ],
    };
}

function peekEmitter(): M68kEmitter {
    return {
        emit: () => [
            "\tmovea.l d0,a0",
            "\tmoveq #0,d0",
            "\tmove.b (a0),d0",
        ],
    };
}

// !str / !word: identity on a string/word, decimal
// digits for a number, Y/N for a bool, both fresh
// arena strings.
function castStringEmitter(): M68kEmitter {
    return {
        emit: (token) => {
            const type = getReturnTypeOfAWord(token.childs[0]);
            if (type === "string"
                || (type instanceof Array && type[0] === "word")) {
                return ["; already a string pair"];
            }
            if (type === "bool") {
                usedRuntime.add("bool2str");
                return ["\tjsr __cazz_bool_to_str"];
            }
            if (type === "number" || type === "byte"
                || type === "long" || type === "addr") {
                usedRuntime.add("num2str");
                return ["\tjsr __cazz_num_to_str"];
            }
            if (type === "2long") {
                usedRuntime.add("num2str64");
                return ["\tjsr __cazz_num_to_str64"];
            }
            if (isSignedType(type)) {
                usedRuntime.add("snum2str64");
                return [
                    ...convertPairAsm("d0", "d1", type),
                    "\tjsr __cazz_snum_to_str64",
                ];
            }
            logError(token.loc,
                `'${token.txt}' of ${humanReadableType(type)} cannot convert to a string on amiga`);
            exit();
        },
    };
}

// left . right: fresh arena concatenation, always a
// copy (the simulator's in-place extension is an
// optimisation, not semantics a program may rely on
// beyond the resulting pair).
function strJoinEmitter(): M68kEmitter {
    return {
        childEpilogue: (_token, childIndex) =>
            childIndex === 0
                ? [
                    "\tmove.l d0,-(sp)\t; spill left string address",
                    "\tmove.l d1,-(sp)\t; spill left string length",
                ]
                : [],

        emit: () => {
            usedRuntime.add("join");
            return [
                "\tmove.l d1,d3\t; right length",
                "\tmove.l d0,d2\t; right address",
                "\tmove.l (sp)+,d1\t; left length",
                "\tmove.l (sp)+,d0\t; left address",
                "\tjsr __cazz_str_join",
            ];
        },
    };
}

// error "message": print the message and this token's
// source position on the text screen, red background,
// halt. The Word form is compile time only, as on
// every target.
function errorEmitter(): M68kEmitter {
    return {
        childPrelude: (token, childIndex) => {
            if (token.childs.length === 2) {
                logError(token.loc,
                    "error with a Word argument can only be used inside a macro at compile time");
                exit();
            }
            return childIndex === 0 ? [] : undefined;
        },

        emit: (token) => {
            const loc = `${token.loc.filename}:${token.loc.row}:${token.loc.col}`;
            const labelIndex = S.stringTable.length;
            S.stringTable.push(loc);
            usedRuntime.add("trap");
            usedRuntime.add("lf");
            return [
                "\tmovea.l d0,a0\t; error message",
                "\tmove.l d1,d0",
                "\tjsr __cazz_write",
                "\tjsr __cazz_print_lf",
                `\tlea __cazz_str${labelIndex},a0`,
                `\tmove.l #${loc.length},d0`,
                "\tjsr __cazz_write",
                "\tjsr __cazz_print_lf",
                "\tjmp __cazz_error_halt",
            ];
        },
    };
}

// !addr: a pair or struct value already carries its
// data/record address in d0. A scalar variable's
// address is its slot (poking it writes the variable:
// the byte at the slot is the most significant byte of
// the longword, big-endian as declared in the header);
// a scalar field/element address is the slot a0 the
// arrow/at emitter left behind. A scalar expression
// has no address to take.
function addrEmitter(): M68kEmitter {
    const scalarVarDef = (token: Token) => {
        let child = token.childs[0];
        while ((child.type === "group" || child.type === "block")
            && child.childs.length === 1) {
            child = child.childs[0];
        }
        if (child.type !== "word" || child.childs.length !== 0) {
            return undefined;
        }
        const def = getWordDefinition(child.context, child.txt);
        return def?.type === "value"
            && (!isPairType(def.out) || isPair64Type(def.out))
            && !(def.out instanceof Array && def.out[0] === "usertype")
            ? { child, def } : undefined;
    };

    return {
        childPrelude: (token) =>
            scalarVarDef(token) !== undefined ? undefined : [],

        emit: (token) => {
            const scalar = scalarVarDef(token);
            if (scalar !== undefined) {
                const { lines, disp } = slotBaseAsm(scalar.child, scalar.def);
                lines.push(
                    `\tlea ${disp}(a0),a0\t; address of '${scalar.child.txt}'`,
                    "\tmove.l a0,d0",
                );
                return lines;
            }
            const type = getReturnTypeOfAWord(token.childs[0]);
            if ((isPairType(type) && !isPair64Type(type))
                || (type instanceof Array && type[0] === "usertype")) {
                return ["; !addr: the address is already in d0"];
            }
            let inner = token.childs[0];
            while ((inner.type === "group" || inner.type === "block")
                && inner.childs.length === 1) {
                inner = inner.childs[0];
            }
            if (inner.type === "arrow" || inner.type === "at") {
                return ["\tmove.l a0,d0\t; address of the field/element slot"];
            }
            logError(token.loc,
                `!addr of a ${humanReadableType(type)} expression is not supported on amiga: assign it to a variable first (docs/amiga-plan.md)`);
            exit();
        },
    };
}

// inc/dec of a scalar variable, struct field or
// array element: load, step, mask to the width,
// store. The field/element form compiles the child,
// whose arrow/at emitter leaves a0 at the slot.
function incDecEmitter(delta: 1 | -1): M68kEmitter {
    const isSlotChild = (token: Token): boolean => {
        let child = token.childs[0];
        while ((child.type === "group" || child.type === "block")
            && child.childs.length === 1) {
            child = child.childs[0];
        }
        return child.type === "arrow" || child.type === "at";
    };

    return {
        childPrelude: (token) =>
            isSlotChild(token) ? [] : undefined,

        emit: (token) => {
            const child = token.childs[0];
            if (isSlotChild(token)) {
                const type = getReturnTypeOfAWord(child);
                if (isPair64Type(type)) {
                    return [
                        "\tmove.l (a0),d0\t; low longword",
                        "\tmove.l 4(a0),d1\t; high longword",
                        "\tmoveq #0,d2",
                        delta === 1 ? "\taddq.l #1,d0" : "\tsubq.l #1,d0",
                        delta === 1 ? "\taddx.l d2,d1" : "\tsubx.l d2,d1",
                        "\tmove.l d0,(a0)",
                        "\tmove.l d1,4(a0)",
                    ];
                }
                if (isPairType(type)) {
                    logError(token.loc,
                        `'${token.txt}' of a ${humanReadableType(type)} is not supported on amiga`);
                    exit();
                }
                return [
                    "\tmove.l (a0),d0",
                    delta === 1 ? "\taddq.l #1,d0" : "\tsubq.l #1,d0",
                    ...maskResultAsm(type),
                    "\tmove.l d0,(a0)",
                ];
            }
            const def = child.type === "word"
                ? getWordDefinition(child.context, child.txt) : undefined;
            if (def?.type !== "value") {
                logError(token.loc,
                    `'${token.txt}' of '${child.txt}' is not supported on amiga: a variable, struct field or array element is expected`);
                exit();
            }
            const { lines, disp, lenDisp } = slotBaseAsm(child, def);
            if (isPair64Type(def.out)) {
                lines.push(
                    `\tmove.l ${disp}(a0),d0\t; low longword`,
                    `\tmove.l ${lenDisp}(a0),d1\t; high longword`,
                    "\tmoveq #0,d2",
                    delta === 1 ? "\taddq.l #1,d0" : "\tsubq.l #1,d0",
                    delta === 1 ? "\taddx.l d2,d1" : "\tsubx.l d2,d1",
                    `\tmove.l d0,${disp}(a0)`,
                    `\tmove.l d1,${lenDisp}(a0)`,
                );
                return lines;
            }
            lines.push(
                `\tmove.l ${disp}(a0),d0`,
                delta === 1 ? "\taddq.l #1,d0" : "\tsubq.l #1,d0",
                ...maskResultAsm(def.out),
                `\tmove.l d0,${disp}(a0)`,
            );
            return lines;
        },
    };
}

export const emittersM68k: Record<TokenType, M68kEmitter> = {
    // Stage 1: straight-line code.
    "literal": {
        // Compiled by compileLiteralM68k, selected by
        // the facade exactly as compileLiteral is for
        // the 6502 targets.
        emit: () => [],
    },
    "__prin": printEmitter(),
    "emit": {
        emit: () => {
            usedRuntime.add("emit");
            return ["\tjsr __cazz_emit"];
        },
    },
    "plus": addSubEmitter("add"),
    "minus": addSubEmitter("sub"),
    "mult": multEmitter(),
    "div": divModEmitter(false),
    "mod": divModEmitter(true),
    "lt": comparisonEmitter("blo"),
    "lteq": comparisonEmitter("bls"),
    "eq": comparisonEmitter("beq"),
    "gt": comparisonEmitter("bhi"),
    "gteq": comparisonEmitter("bhs"),
    "cast_byte": {
        emit: () => ["\tandi.l #$ff,d0\t; !< truncates to Byte"],
    },
    "cast_number": {
        // Byte/Bool/Long already travel zero-extended
        // in d0; at 32-bit Number width !n is identity.
        // An SByte source sign-extends, a pair64 source
        // truncates to its low longword.
        emit: (token) => getReturnTypeOfAWord(token.childs[0]) === "sbyte"
            ? extSByteAsm("d0")
            : ["; !n is the identity at 32-bit Number width"],
    },
    "cast_long": {
        emit: (token) => getReturnTypeOfAWord(token.childs[0]) === "sbyte"
            ? extSByteAsm("d0")
            : ["; !l is the identity: Long and Number are both 32 bit here"],
    },
    "cast_sbyte": {
        emit: () => ["\tandi.l #$ff,d0\t; !sb truncates to SByte"],
    },
    "cast_snumber": {
        emit: (token) => getReturnTypeOfAWord(token.childs[0]) === "sbyte"
            ? extSByteAsm("d0")
            : ["; !sn is the identity at 32-bit SNumber width"],
    },
    "cast_slong": {
        emit: (token) => getReturnTypeOfAWord(token.childs[0]) === "sbyte"
            ? extSByteAsm("d0")
            : ["; !sl is the identity: SLong and SNumber are both 32 bit here"],
    },
    "cast_2long": {
        emit: (token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            return isPair64Type(from)
                ? ["; !2l is the identity: the pair already holds it"]
                : convertPairAsm("d0", "d1", from);
        },
    },
    "cast_s2long": {
        emit: (token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            return isPair64Type(from)
                ? ["; !s2l is the identity: the pair already holds it"]
                : convertPairAsm("d0", "d1", from);
        },
    },
        "cast_real": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-add": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-sub": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-mul": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-div": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-pow": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-neg": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-abs": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-sgn": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-int": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-lt": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-eq": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-str": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-sqr": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-sin": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-cos": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-tan": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-asin": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-acos": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-atan": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-ln": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-log": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-exp": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-deg": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real-dms": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "real": {
        emit: (token) => {
            logError(token.loc, "Real is implemented on the Sharp PC-1500 and in the simulator only");
            exit();
        },
    },
    "cast_bool": {
        emit: (token) => [
            ...(isPair64Type(getReturnTypeOfAWord(token.childs[0]))
                ? ["\tor.l d1,d0\t; either longword nonzero"] : []),
            "\ttst.l d0",
            "\tsne d0\t; low byte $ff if nonzero, else 0",
            "\tandi.l #1,d0\t; !bool is 0 or 1",
        ],
    },
    "lenght": {
        // Length of a pair value: d1 becomes the result.
        emit: () => ["\tmove.l d1,d0\t; length of the pair value"],
    },
    "group": {
        // A bracketed expression: the child already
        // left its value in d0 (or d0/d1).
        emit: () => [],
    },
    "block": {
        // A statement block: children ran in order.
        // Block locals are stage 2 frame slots.
        emit: () => [],
    },
    "prog": {
        prelude: (token, target) => progPreludeAsm(token, target),
        emit: (token) => progEmitAsm(token),
    },
    "lit_word": litWordEmitter(),

    // Stage 2: variables, frames, functions, capture,
    // control flow, logic, bitwise, naked, inline asm.
    // Conditional branches are inverted over a jmp so
    // a body past the 68000 word-branch range still
    // assembles.
    "set_word": {
        emit: (token) => {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type !== "value") {
                logError(token.loc,
                    `cannot assign to '${token.txt}' on amiga, compiler error`);
                exit();
            }
            return storeVarAsm(token, def);
        },
    },
    "word": wordEmitter(),
    "ref_block": refBlockEmitter(),
    "return": {
        emit: (token) => {
            const frame = currentFrame();
            if (frame === progFrame || frame.endLabel === undefined) {
                logError(token.loc,
                    `'return' outside a function is not yet supported on amiga (docs/amiga-plan.md)`);
                exit();
            }
            return [`\tjmp ${frame.endLabel}\t; early return`];
        },
    },
    "inc": incDecEmitter(1),
    "dec": incDecEmitter(-1),
    "addr": addrEmitter(),
    "asm": asmEmitter(),
    "naked": {
        // The directive inside a naked definition,
        // which the facade intercepts before dispatch;
        // reaching here means it stood somewhere else.
        emit: (token) => unsupported(token,
            "the naked directive outside a naked definition"),
    },
    "if": {
        childPrelude: (_token, childIndex) =>
            childIndex === 1
                ? ["\ttst.l d0", "\tbne.s __cazz_if_body_@",
                    "\tjmp __cazz_if_end_@", "__cazz_if_body_@:"]
                : [],
        emit: () => ["__cazz_if_end_@:"],
    },
    "either": {
        childPrelude: (_token, childIndex) => {
            if (childIndex === 1) {
                return ["\ttst.l d0", "\tbne.s __cazz_either_then_@",
                    "\tjmp __cazz_either_else_@", "__cazz_either_then_@:"];
            }
            if (childIndex === 2) {
                return ["\tjmp __cazz_either_end_@", "__cazz_either_else_@:"];
            }
            return [];
        },
        emit: () => ["__cazz_either_end_@:"],
    },
    "while": {
        childPrelude: (_token, childIndex) => {
            if (childIndex === 0) return ["__cazz_while_start_@:"];
            return ["\ttst.l d0", "\tbne.s __cazz_while_body_@",
                "\tjmp __cazz_while_end_@", "__cazz_while_body_@:"];
        },
        emit: () => ["\tjmp __cazz_while_start_@", "__cazz_while_end_@:"],
    },
    "and": {
        // Short-circuit: a false left operand is the
        // result, the right operand never evaluates.
        childPrelude: (_token, childIndex) =>
            childIndex === 1
                ? ["\ttst.l d0", "\tbne.s __cazz_and_right_@",
                    "\tjmp __cazz_and_end_@", "__cazz_and_right_@:"]
                : [],
        emit: () => ["__cazz_and_end_@:"],
    },
    "or": {
        childPrelude: (_token, childIndex) =>
            childIndex === 1
                ? ["\ttst.l d0", "\tbeq.s __cazz_or_right_@",
                    "\tjmp __cazz_or_end_@", "__cazz_or_right_@:"]
                : [],
        emit: () => ["__cazz_or_end_@:"],
    },
    "not": {
        emit: (token) => {
            const type = getReturnTypeOfAWord(token);
            if (isPair64Type(type)) {
                // ! is 1 - x at 64 bit.
                return [
                    "\tmoveq #0,d2",
                    "\tneg.l d0",
                    "\tnegx.l d1",
                    "\taddq.l #1,d0\t; ! is 1 - x",
                    "\taddx.l d2,d1",
                ];
            }
            if (isNewIntType(type)) {
                return [
                    "\tneg.l d0",
                    "\taddq.l #1,d0\t; ! is 1 - x",
                    ...maskResultAsm(type),
                ];
            }
            return [
                "\ttst.l d0",
                "\tseq d0\t; low byte $ff if zero, else 0",
                "\tandi.l #1,d0",
            ];
        },
    },
    "band": bitwiseEmitter("and"),
    "bor": bitwiseEmitter("or"),
    "bxor": bitwiseEmitter("eor"),
    "bnot": {
        emit: (token) => {
            const type = getReturnTypeOfAWord(token);
            return [
                "\tnot.l d0",
                ...(isPair64Type(type) ? ["\tnot.l d1"] : []),
                ...maskResultAsm(type),
            ];
        },
    },
    "shl": shiftEmitter("lsl"),
    "shr": shiftEmitter("lsr"),
    "inline": { emit: () => ["; inline directive (no inlining on amiga yet)"] },
    "noinline": { emit: () => ["; noinline directive"] },
    "infix": { emit: () => [] },
    "postfix": { emit: () => [] },
    "prefix": { emit: () => [] },
    "priority": {
        childPrelude: () => undefined,
        emit: () => [],
    },
    "sim": {
        // The sim clause of a naked definition,
        // intercepted with the definition by the
        // facade; never emitted.
        childPrelude: () => undefined,
        emit: () => [],
    },

    // Stage 3: arrays, structs, string operations,
    // foreach, poke/peek, error.
    "foreach": foreachEmitter(),
    "foreach_field": foreachFieldEmitter(),
    "poke": pokeEmitter(),
    "peek": peekEmitter(),
    "cast_string": castStringEmitter(),
    "cast_word": castStringEmitter(),
    "str_join": strJoinEmitter(),
    "array": arrayEmitter(),
    "array_block": arrayBlockEmitter(),
    "rom_array": romArrayEmitter(),
    "at": atEmitter(),
    "change": changeEmitter(),
    "struct": structEmitter(),
    "derive": { emit: () => [] },
    "cast_derived": { emit: () => [] },
    "new": newEmitter(),
    "record": recordEmitter(),
    "arrow": arrowEmitter(),
    "set_arrow": setArrowEmitter(),
    "error": errorEmitter(),

    // Declaration forms that reach the table only as
    // data (parameter and field types, includes
    // already expanded): no code, as in the other
    // tables.
    "number": { emit: () => [] },
    "string": { emit: () => [] },
    "word_type": { emit: () => [] },
    "syntax_type": { emit: () => [] },
    "byte": { emit: () => [] },
    "bool": { emit: () => [] },
    "long": { emit: () => [] },
    "sbyte": { emit: () => [] },
    "snumber": { emit: () => [] },
    "slong": { emit: () => [] },
    "2long": { emit: () => [] },
    "s2long": { emit: () => [] },
    "array_type": { emit: () => [] },
    "rom_array_type": { emit: () => [] },
    "include": {
        childPrelude: () => undefined,
        emit: () => [],
    },

    // Compile-time forms with no runtime
    // representation: refused by name.
    "open_brackets": notYet(COMPILE_TIME_ONLY),
    "open_ref_brackets": notYet(COMPILE_TIME_ONLY),
    "open_lit_brackets": notYet(COMPILE_TIME_ONLY),
    "close_brackets": notYet(COMPILE_TIME_ONLY),
    "word_block": notYet(COMPILE_TIME_ONLY),
    "syntax_block": notYet(COMPILE_TIME_ONLY),
    "cast_syntax": notYet(COMPILE_TIME_ONLY),
    "gensym": notYet(COMPILE_TIME_ONLY),
    "any": notYet(COMPILE_TIME_ONLY),
};

// Literals into the register convention: scalar in
// d0 masked to its width, string pair in d0/d1 with
// the bytes registered for the image. Number and
// Long immediates are the exact 32-bit pattern
// (negatives are modulo notation).
export function compileLiteralM68k(ast: Token, _target: Target): Assembly {
    const hex32 = (value: bigint) =>
        "$" + (value & 0xffffffffn).toString(16).padStart(8, "0");

    switch (ast.out) {
        case "number": {
            const value = parseLiteralBigInt(ast.txt) & numberMask();
            return [
                `; NUMBER ${ast.txt}`,
                `\tmove.l #${hex32(value)},d0`,
            ];
        }
        case "long": {
            const value = getLongFromLiteral(ast.txt);
            return [
                `; LONG ${ast.txt} !l`,
                `\tmove.l #${hex32(BigInt(value))},d0`,
            ];
        }
        case "byte": {
            const value = Number(parseLiteralBigInt(ast.txt) & 255n);
            return [
                `; BYTE ${ast.txt}`,
                `\tmove.l #${value},d0`,
            ];
        }
        case "sbyte": {
            const value = Number(parseLiteralBigInt(ast.txt) & 255n);
            return [
                `; SBYTE ${ast.txt}`,
                `\tmove.l #${value},d0`,
            ];
        }
        case "snumber":
        case "slong": {
            const value = parseLiteralBigInt(ast.txt) & 0xffffffffn;
            return [
                `; ${ast.out.toUpperCase()} ${ast.txt}`,
                `\tmove.l #${hex32(value)},d0`,
            ];
        }
        case "2long":
        case "s2long": {
            const value = parseLiteralBigInt(ast.txt)
                & ((1n << 64n) - 1n);
            return [
                `; ${ast.out.toUpperCase()} ${ast.txt}`,
                `\tmove.l #${hex32(value)},d0\t; low longword`,
                `\tmove.l #${hex32(value >> 32n)},d1\t; high longword`,
            ];
        }
        case "bool": {
            return [
                `; BOOL ${ast.txt}`,
                `\tmoveq #${ast.txt === "true" ? 1 : 0},d0`,
            ];
        }
        case "string": {
            const labelIndex = S.stringTable.length;
            S.stringTable.push(ast.txt);
            return [
                `; STRING length ${ast.txt.length}`,
                `\tmove.l #__cazz_str${labelIndex},d0`,
                `\tmove.l #${ast.txt.length},d1`,
            ];
        }
        default: {
            if (ast.out instanceof Array && ast.out[0] === "word") {
                const labelIndex = S.stringTable.length;
                S.stringTable.push(ast.txt);
                return [
                    `; WORD length ${ast.txt.length}`,
                    `\tmove.l #__cazz_str${labelIndex},d0`,
                    `\tmove.l #${ast.txt.length},d1`,
                ];
            }
            logError(ast.loc,
                `compiling a literal of type '${humanReadableType(ast.out)}' is not yet supported on amiga (docs/amiga-plan.md)`);
            exit();
        }
    }
}

// ---------------------------------------------------------------------------
// ADF wrapping: bootblock loader plus program image
// ---------------------------------------------------------------------------

// The bootblock loader, hand-assembled from the
// stage-0 probe source (docs/amiga-plan.md, loader
// section) and verified booting under AROS: it reads
// the payload from ADF offset 1024 to $20000 through
// the trackdisk IORequest the ROM hands it in a1
// (ExecBase in a6, DoIO at -456(a6), CMD_READ), then
// jumps to it; on read failure it paints the
// background red and stops. The payload length
// immediate sits at byte offset 24 and is patched by
// wrapAmigaAdf, as is the bootblock checksum at
// offset 4.
const BOOTBLOCK_LOADER: number[] = [
    0x44, 0x4f, 0x53, 0x00, // "DOS",0
    0x00, 0x00, 0x00, 0x00, // checksum, patched
    0x00, 0x00, 0x03, 0x70, // root block 880
    0x33, 0x7c, 0x00, 0x02, 0x00, 0x1c, // move.w #2,28(a1) CMD_READ
    0x42, 0x29, 0x00, 0x1e, // clr.b 30(a1) io_Flags
    0x23, 0x7c, 0x11, 0x11, 0x11, 0x11, 0x00, 0x24, // move.l #LEN,36(a1)
    0x23, 0x7c, 0x00, 0x02, 0x00, 0x00, 0x00, 0x28, // move.l #$20000,40(a1)
    0x23, 0x7c, 0x00, 0x00, 0x04, 0x00, 0x00, 0x2c, // move.l #1024,44(a1)
    0x4e, 0xae, 0xfe, 0x38, // jsr -456(a6) DoIO
    0x4a, 0x80, // tst.l d0
    0x66, 0x06, // bne.s fail
    0x4e, 0xf9, 0x00, 0x02, 0x00, 0x00, // jmp $20000
    0x33, 0xfc, 0x0f, 0x00, 0x00, 0xdf, 0xf1, 0x80, // fail: move.w #$0f00,$dff180
    0x60, 0xf6, // bra.s fail
];

// Wrap a raw program image (assembled at $20000)
// into a bootable 880K ADF (901120 bytes): the
// bootblock loader in the first 1024 bytes, the image
// at offset 1024, zeros elsewhere (no DOS filesystem;
// the ROM only needs the bootblock). The loader reads
// the image rounded up to whole 512-byte sectors.
// Bootblock checksum: the sum of the 256 big-endian
// longwords with end-around carry must be $FFFFFFFF.
export function wrapAmigaAdf(image: Uint8Array): Uint8Array {
    const ADF_SIZE = 901120;
    const payloadLength = Math.ceil(image.length / 512) * 512;
    if (1024 + payloadLength > ADF_SIZE) {
        throw new Error(
            `amiga image is ${image.length} bytes: it does not fit an 880K ADF past the bootblock`);
    }
    if (AMIGA_LOAD_ADDR + image.length > AMIGA_ARENA_CEILING) {
        throw new Error(
            `amiga image is ${image.length} bytes: loaded at $20000 it reaches past the arena ceiling $70000`);
    }

    const adf = new Uint8Array(ADF_SIZE);
    adf.set(BOOTBLOCK_LOADER, 0);
    // Patch the payload length immediate (offset 24).
    adf[24] = (payloadLength >>> 24) & 255;
    adf[25] = (payloadLength >>> 16) & 255;
    adf[26] = (payloadLength >>> 8) & 255;
    adf[27] = payloadLength & 255;
    // Bootblock checksum at offset 4.
    let total = 0;
    for (let i = 0; i < 1024; i += 4) {
        const word = (adf[i] << 24) | (adf[i + 1] << 16)
            | (adf[i + 2] << 8) | adf[i + 3];
        total += word >>> 0;
        total = (total % 0x100000000) + Math.floor(total / 0x100000000);
    }
    const checksum = (~total) >>> 0;
    adf[4] = (checksum >>> 24) & 255;
    adf[5] = (checksum >>> 16) & 255;
    adf[6] = (checksum >>> 8) & 255;
    adf[7] = checksum & 255;

    adf.set(image, 1024);
    return adf;
}

// ---------------------------------------------------------------------------
// HUNK executable inspection
// ---------------------------------------------------------------------------

export type AmigaHunk = {
    // "CODE", "DATA" or "BSS".
    type: string,
    // Size in bytes (the header table size).
    size: number,
    // RELOC32 groups: offsets inside this hunk whose
    // longword must gain the load address of the named
    // target hunk.
    relocations: { hunk: number, offsets: number[] }[],
};

// Parse and validate an AmigaOS HUNK executable (the
// -Fhunkexe -kick1hunks output of the DOS mode):
// HUNK_HEADER with its size table, then per hunk a
// CODE/DATA/BSS block, its RELOC32 groups and
// HUNK_END. SYMBOL and DEBUG blocks are skipped by
// their declared sizes; anything else, a truncated
// file or a relocation past its hunk is a clear
// error naming the offset. The CLI runs this on what
// vasm produced, the check harness asserts on it.
export function parseAmigaHunk(data: Uint8Array): AmigaHunk[] {
    const longAt = (offset: number): number => {
        if (offset + 4 > data.length) {
            throw new Error(
                `hunk file truncated at offset ${offset} (${data.length} bytes)`);
        }
        return ((data[offset] << 24) | (data[offset + 1] << 16)
            | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
    };

    let pos = 0;
    const next = (): number => {
        const value = longAt(pos);
        pos += 4;
        return value;
    };

    if (next() !== 0x3f3) {
        throw new Error("not a HUNK executable: no HUNK_HEADER");
    }
    // Resident library names: longword count, then
    // that many longwords, terminated by a zero count
    // in the classic form vasm writes (one zero).
    let nameLongs = next();
    while (nameLongs !== 0) {
        pos += nameLongs * 4;
        nameLongs = next();
    }
    const tableSize = next();
    const firstHunk = next();
    const lastHunk = next();
    if (firstHunk !== 0 || lastHunk !== tableSize - 1 || tableSize === 0) {
        throw new Error(
            `hunk header table ${firstHunk}..${lastHunk} of ${tableSize} is not the whole file`);
    }
    const sizes: number[] = [];
    for (let i = 0; i < tableSize; i++) {
        // The two flag bits (chip/fast) ride on the size.
        sizes.push((next() & 0x3fffffff) * 4);
    }

    const hunks: AmigaHunk[] = [];
    for (let index = 0; index < tableSize; index++) {
        const kind = next();
        const type = kind === 0x3e9 ? "CODE"
            : kind === 0x3ea ? "DATA"
            : kind === 0x3eb ? "BSS"
            : undefined;
        if (type === undefined) {
            throw new Error(
                `hunk ${index}: expected CODE/DATA/BSS at offset ${pos - 4}, found $${kind.toString(16)}`);
        }
        const declared = next() * 4;
        if (declared > sizes[index]) {
            throw new Error(
                `hunk ${index} (${type}) declares ${declared} bytes past its header size ${sizes[index]}`);
        }
        if (type !== "BSS") pos += declared;
        if (pos > data.length) {
            throw new Error(`hunk ${index} (${type}) runs past the file end`);
        }

        const relocations: AmigaHunk["relocations"] = [];
        for (;;) {
            const block = next();
            if (block === 0x3f2) break; // HUNK_END
            if (block === 0x3ec) { // HUNK_RELOC32
                for (;;) {
                    const count = next();
                    if (count === 0) break;
                    const target = next();
                    if (target >= tableSize) {
                        throw new Error(
                            `hunk ${index}: RELOC32 target ${target} is past the ${tableSize} hunks`);
                    }
                    const offsets: number[] = [];
                    for (let i = 0; i < count; i++) {
                        const offset = next();
                        if (offset + 4 > sizes[index]) {
                            throw new Error(
                                `hunk ${index}: RELOC32 offset ${offset} is past its size ${sizes[index]}`);
                        }
                        offsets.push(offset);
                    }
                    relocations.push({ hunk: target, offsets });
                }
            } else if (block === 0x3f0) { // HUNK_SYMBOL
                for (;;) {
                    const nameSize = next();
                    if (nameSize === 0) break;
                    pos += nameSize * 4 + 4;
                }
            } else if (block === 0x3f1) { // HUNK_DEBUG
                pos += next() * 4;
            } else {
                throw new Error(
                    `hunk ${index}: unexpected block $${block.toString(16)} at offset ${pos - 4}`);
            }
        }
        hunks.push({ type, size: sizes[index], relocations });
    }
    if (pos !== data.length) {
        throw new Error(
            `hunk file has ${data.length - pos} trailing bytes after the last hunk`);
    }
    return hunks;
}

// ---------------------------------------------------------------------------
// AmigaDOS bootable ADF (OFS filesystem)
// ---------------------------------------------------------------------------

// Wrap files into a bootable 880K AmigaDOS ADF (OFS,
// DOS\0): the classic bootblock code (FindResident
// dos.library, return its init to the ROM), a root
// block at 880 with its bitmap at 881, directories
// and files by path ("C/cazzhello",
// "S/startup-sequence"), hash-table directory
// entries, OFS data blocks of 488 payload bytes and
// extension blocks past 72 data blocks per header.
// The CLI --amiga-dos run action boots a command this
// way (startup-sequence runs it), the check harness
// captures its output through a host directory hard
// drive. Declared limit, measured under the AROS ROM
// in FS-UAE: the disk boots and reads fine, but
// writing to it from AmigaOS raises AFFS "Read error
// 25 on block 882" (the same write on the official
// AROS boot disk works; the cause in this layout was
// not isolated), so treat the image as read-only and
// write results to RAM: or a hard drive.
export function wrapAmigaDosAdf(
    files: { path: string, data: Uint8Array }[],
    volumeName = "CazzilloDOS",
): Uint8Array {
    const BLOCKS = 1760;
    const ROOT = 880;
    const BITMAP = 881;
    const adf = new Uint8Array(BLOCKS * 512);
    const used = new Set([0, 1, ROOT, BITMAP]);

    const putLong = (block: number, index: number, value: number) => {
        const offset = block * 512 + index * 4;
        adf[offset] = (value >>> 24) & 255;
        adf[offset + 1] = (value >>> 16) & 255;
        adf[offset + 2] = (value >>> 8) & 255;
        adf[offset + 3] = value & 255;
    };
    const getLong = (block: number, index: number): number => {
        const offset = block * 512 + index * 4;
        return ((adf[offset] << 24) | (adf[offset + 1] << 16)
            | (adf[offset + 2] << 8) | adf[offset + 3]) | 0;
    };
    const checksum = (block: number, index: number) => {
        putLong(block, index, 0);
        let sum = 0;
        for (let i = 0; i < 128; i++) {
            sum = (sum + (getLong(block, i) >>> 0)) % 0x100000000;
        }
        putLong(block, index, (-sum) >>> 0);
    };

    let nextBlock = 2;
    const alloc = (): number => {
        while (nextBlock < BLOCKS && used.has(nextBlock)) nextBlock++;
        if (nextBlock >= BLOCKS) {
            throw new Error(
                "amiga DOS ADF is full: the files do not fit an 880K disk");
        }
        used.add(nextBlock);
        return nextBlock++;
    };

    // AmigaDOS name hash: length, then hash*13+upper
    // per character, masked to 11 bits, modulo the 72
    // hash slots of a 512-byte block.
    const hashName = (name: string): number => {
        let hash = name.length;
        for (const ch of name.toUpperCase()) {
            hash = (hash * 13 + ch.charCodeAt(0)) & 0x7ff;
        }
        return hash % 72;
    };

    const checkName = (name: string) => {
        if (name.length === 0 || name.length > 30
            || /[/:]/.test(name)) {
            throw new Error(
                `amiga DOS name '${name}' is not a valid file name (1-30 chars, no / or :)`);
        }
    };

    const setName = (block: number, name: string) => {
        adf[block * 512 + 432] = name.length;
        for (let i = 0; i < name.length; i++) {
            adf[block * 512 + 433 + i] = name.charCodeAt(i) & 255;
        }
    };

    // One fixed date for every entry (days since
    // 1978-01-01, minutes, ticks): deterministic
    // images, no host clock in the disk.
    const setDate = (block: number, index: number) => {
        putLong(block, index, 19000);
        putLong(block, index + 1, 600);
        putLong(block, index + 2, 1000);
    };

    const addEntry = (parent: number, block: number, name: string) => {
        const slot = 6 + hashName(name);
        let current = getLong(parent, slot);
        if (current === 0) {
            putLong(parent, slot, block);
            return;
        }
        while (getLong(current, 124) !== 0) {
            current = getLong(current, 124);
        }
        putLong(current, 124, block); // hash chain
    };

    const header = (
        parent: number, secondaryType: number, name: string,
    ): number => {
        checkName(name);
        const block = alloc();
        putLong(block, 0, 2); // T_HEADER
        putLong(block, 1, block); // own key
        setDate(block, 105);
        setName(block, name);
        putLong(block, 125, parent);
        putLong(block, 127, secondaryType);
        addEntry(parent, block, name);
        return block;
    };

    const directories = new Map<string, number>([["", ROOT]]);
    const ensureDirectory = (path: string): number => {
        const existing = directories.get(path);
        if (existing !== undefined) return existing;
        const slash = path.lastIndexOf("/");
        const parentPath = slash < 0 ? "" : path.slice(0, slash);
        const name = slash < 0 ? path : path.slice(slash + 1);
        const block = header(ensureDirectory(parentPath), 2, name);
        directories.set(path, block);
        return block;
    };

    const makeFile = (path: string, data: Uint8Array) => {
        const slash = path.lastIndexOf("/");
        const parent = ensureDirectory(
            slash < 0 ? "" : path.slice(0, slash));
        const name = slash < 0 ? path : path.slice(slash + 1);
        const head = header(parent, -3, name);
        putLong(head, 81, data.length); // byte size

        const chunks: Uint8Array[] = [];
        for (let i = 0; i < data.length; i += 488) {
            chunks.push(data.slice(i, i + 488));
        }
        // Groups of 72 data blocks: the header carries
        // the first group, extension blocks the rest,
        // pointers in reverse order from slot 77 down.
        const groups: Uint8Array[][] = [];
        for (let i = 0; i < chunks.length; i += 72) {
            groups.push(chunks.slice(i, i + 72));
        }
        if (groups.length === 0) groups.push([]);

        const allData: { block: number, chunk: Uint8Array }[] = [];
        let currentHead = head;
        groups.forEach((group, groupIndex) => {
            if (groupIndex > 0) {
                const extension = alloc();
                putLong(extension, 0, 16); // T_LIST
                putLong(extension, 1, extension);
                putLong(extension, 125, parent);
                putLong(extension, 127, -3);
                putLong(currentHead, 126, extension);
                currentHead = extension;
            }
            putLong(currentHead, 2, group.length); // high seq
            const blocks = group.map(chunk => {
                const block = alloc();
                allData.push({ block, chunk });
                return block;
            });
            if (blocks.length > 0) {
                putLong(currentHead, 4, blocks[0]);
            }
            blocks.forEach((block, i) =>
                putLong(currentHead, 77 - i, block));
        });

        allData.forEach(({ block, chunk }, seq) => {
            putLong(block, 0, 8); // T_DATA
            putLong(block, 1, head);
            putLong(block, 2, seq + 1);
            putLong(block, 3, chunk.length);
            putLong(block, 4,
                seq + 1 < allData.length ? allData[seq + 1].block : 0);
            adf.set(chunk, block * 512 + 24);
        });
    };

    // Bootblock: "DOS\0", checksum, root block 880,
    // then the classic code -- lea dos.library name,
    // FindResident (-96), return rt_Init in a0 with
    // d0 = 0 to the ROM, which starts AmigaDOS.
    const bootCode = [
        0x43, 0xfa, 0x00, 0x18, 0x4e, 0xae, 0xff, 0xa0,
        0x4a, 0x80, 0x67, 0x0a, 0x20, 0x40, 0x20, 0x68,
        0x00, 0x16, 0x70, 0x00, 0x4e, 0x75, 0x70, 0xff,
        0x60, 0xfa,
    ];
    adf.set([0x44, 0x4f, 0x53, 0x00], 0); // "DOS",0 = OFS
    putLong(0, 2, ROOT);
    adf.set(bootCode, 12);
    const dosName = "dos.library";
    for (let i = 0; i < dosName.length; i++) {
        adf[12 + bootCode.length + i] = dosName.charCodeAt(i);
    }

    // Root block: hash table size, bitmap flag and
    // page, volume name, the three root dates.
    checkName(volumeName);
    putLong(ROOT, 0, 2);
    putLong(ROOT, 3, 72);
    putLong(ROOT, 78, -1); // bitmap valid
    putLong(ROOT, 79, BITMAP);
    setDate(ROOT, 105);
    setName(ROOT, volumeName);
    setDate(ROOT, 118);
    setDate(ROOT, 121);
    putLong(ROOT, 127, 1); // ST_ROOT

    for (const file of files) makeFile(file.path, file.data);

    // Bitmap: bit (block-2) set means free, padding
    // bits past the disk set as a formatter leaves
    // them, checksum in the first longword.
    const markFree = (bit: number) => {
        const offset = BITMAP * 512 + 4 + Math.floor(bit / 32) * 4;
        const word = ((adf[offset] << 24) | (adf[offset + 1] << 16)
            | (adf[offset + 2] << 8) | adf[offset + 3]) >>> 0;
        const marked = (word | (1 << (bit % 32))) >>> 0;
        adf[offset] = (marked >>> 24) & 255;
        adf[offset + 1] = (marked >>> 16) & 255;
        adf[offset + 2] = (marked >>> 8) & 255;
        adf[offset + 3] = marked & 255;
    };
    for (let block = 2; block < BLOCKS; block++) {
        if (!used.has(block)) markFree(block - 2);
    }
    for (let bit = BLOCKS - 2; bit < 127 * 32; bit++) {
        markFree(bit);
    }
    checksum(BITMAP, 0);

    // Header, directory, extension and data block
    // checksums (longword 5), root included.
    for (const block of used) {
        if (block === 0 || block === 1 || block === BITMAP) continue;
        checksum(block, 5);
    }

    // Bootblock checksum: the 256 longwords with
    // end-around carry must sum to $FFFFFFFF.
    let total = 0;
    for (let i = 0; i < 1024; i += 4) {
        const word = ((adf[i] << 24) | (adf[i + 1] << 16)
            | (adf[i + 2] << 8) | adf[i + 3]) >>> 0;
        total += word;
        total = (total % 0x100000000) + Math.floor(total / 0x100000000);
    }
    const bootChecksum = (~total) >>> 0;
    adf[4] = (bootChecksum >>> 24) & 255;
    adf[5] = (bootChecksum >>> 16) & 255;
    adf[6] = (bootChecksum >>> 8) & 255;
    adf[7] = bootChecksum & 255;

    return adf;
}
