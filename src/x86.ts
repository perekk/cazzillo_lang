// x86-64 backend, stages 1-4 of docs/x86-plan.md:
// emitter dispatch table, targets "linux" and "freebsd"
// (one backend, two operating-system variants; stage 4
// made freebsd select this table instead of the old dead
// push/pop path in backend6502.ts). GNU as in Intel
// syntax plus GNU ld, pure static executable, no libc:
// our own _start, direct syscalls, string arena on mmap.
// What differs between the variants is declared in the
// stage-4 section below the naked contract: syscall
// numbers, the error convention shim, mmap flags, the
// FreeBSD ELF brand note and the _start entry state.
//
// Register and frame convention declared for stage 2:
//
//   - A scalar value (Byte, Bool, Number, Long, addr,
//     and the stage-1 SByte/SNumber/SLong/2Long/S2Long)
//     travels in rax, always masked to its type width:
//     Byte/Bool/SByte below 256, Long/SLong below 2^32,
//     Number/SNumber/2Long/S2Long the full 64-bit word
//     (2Long/S2Long native qword arithmetic, idiv for
//     signed division). A pair value (String, and the
//     array/rom-array pairs stage 3 operates on) travels
//     as rax = address, rdx = length. Consumers never
//     need to re-mask.
//   - A binary operator spills its left operand with one
//     push rax between the two children and pops it in
//     its emit, the right operand arriving in rax. That
//     is expression evaluation in registers with a
//     hardware-stack spill, not the old push/pop data
//     stack: no value is stack-resident across a
//     statement. The compiler tracks the spill depth at
//     every point, so call sites can keep rsp 16-byte
//     aligned before the call instruction whatever
//     expression they sit inside.
//   - Frames: push rbp; mov rbp, rsp; sub rsp, size
//     (a multiple of 16, so rsp is 16-aligned at every
//     statement boundary). [rbp-8] is the static link,
//     the frame pointer of the lexically enclosing
//     function (the program frame at top level, whose
//     static link points to itself). Parameters and
//     locals live at [rbp-offset], one 8-byte slot per
//     scalar, 16 bytes per pair (address at [rbp-offset],
//     length at [rbp-offset-8]). Block locals are slots
//     of the enclosing function frame, allocated once per
//     context; re-entering a block re-runs its
//     initializers into the same slots. Global variables
//     live in .bss, zero-initialised. Every activation
//     has its own frame, so calls are reentrant and
//     nested functions capture outer locals and
//     parameters by walking the static-link chain: a
//     captured variable is the enclosing activation's
//     slot, shared and assignable, exactly the language
//     semantics settled 2026-12-22 (implicit capture,
//     shadowing allowed).
//   - Calls follow System V at the boundary: argument
//     qwords (a pair is two: address, then length) go in
//     rdi, rsi, rdx, rcx, r8, r9 in order; further
//     qwords go on the stack, the first at [rsp] at the
//     call, the next at [rsp+8], and so on, with rsp
//     16-aligned before the call (so rsp % 16 == 8 at
//     callee entry, the SysV invariant). Arguments are
//     evaluated left to right and staged on the stack
//     before any register is loaded, so a nested call in
//     an argument cannot clobber an earlier one. The
//     result returns in rax (pair: rax/rdx). One
//     addition to SysV, declared: r10 carries the static
//     link of the defining scope. Caller-saved registers
//     are clobbered by a call; rbp and the frame slots
//     are the only survivors, which is all the expression
//     convention above relies on.
//   - Direct self-recursion is not in the language today:
//     a function name is registered after its body is
//     parsed, so naming it inside the body is an unknown
//     word on every target (only a naked sim body can
//     call itself). Nothing here precludes it: frames
//     are per-activation and a recursive naked body runs
//     today. Adding self-reference would be a parser /
//     language decision, not a backend one, and is not
//     smuggled into this stage.
//
// Naked and inline asm contract (the plan's stage 2/3
// open question, settled here as the minimal contract
// coherent with the convention above; no new language
// surface, the existing forms ported):
//
//   - A naked definition ('name :[ naked 'n Number
//     asm Number [ ... ] ]) emits its body verbatim
//     under the definition name as label, once, only
//     when generated code calls it (the same liveness
//     rule as the 6502 backend). Parameters arrive in
//     the SysV registers above (pair = two registers),
//     extra qwords on the stack at [rsp+8], [rsp+16],
//     ... at entry (the return address is at [rsp]),
//     r10 is the static link, rsp % 16 == 8 at entry.
//     The result goes in rax (pair: rax/rdx); the caller
//     masks a scalar result to its declared width. No
//     prologue, frame or generated return: the body owns
//     its convention and must end with its own ret (or
//     jmp), optionally followed by data directives.
//     Callee-saved registers (rbx, rbp, r12-r15) must be
//     preserved, as in SysV. Parameter names are
//     signature only, not addressable in the body, and
//     !var/&var interpolation is refused, as on 6502.
//   - Inline asm (asm [...] / asm Type [...], including
//     the asm-macro form where the call arguments are
//     the asm inputs) is inserted verbatim at the point
//     of use. Inputs arrive in the SysV registers (extra
//     qwords at [rsp], [rsp+8], ...), rsp is 16-aligned
//     at entry, the result is taken from rax (pair:
//     rax/rdx) and masked to the declared type. The
//     body must balance the stack and preserve
//     callee-saved registers. '@' in an asm line is
//     replaced by a per-token unique number by the
//     facade label numbering, so local labels can be
//     written label_@ as on the 6502 targets; in a naked
//     body '@' is replaced per body. ';' starts a
//     comment, as everywhere in the generated assembly.
//
// Stage 3 representation, declared: aggregate layout
// is packed, as on the C64 (Perekk 2026-12-31). A
// Byte, SByte or Bool array element or struct field
// occupies one byte, Long/SLong four, other scalars
// and struct
// references (a struct value is the address of its
// arena record) a qword, a pair (string, word, array:
// address then length) 16 bytes, with no padding, so
// a Number field can sit at an odd offset. Variables,
// parameters and returns keep qword slots: only
// aggregate memory is packed. Print descriptors read
// the same storage sizes, so at/change/foreach/arrow/
// print all agree on offsets. A rom-array table is
// packed bytes in .rodata and change refuses it by
// type, as everywhere. Strings themselves are packed
// bytes. Array, record and string
// storage comes from the mmap heap: best-fit free list,
// coalescing, freed at function exit except the returned
// block, which moves to the caller scope (globals and
// values stored into globals/heap escape to the global
// scope and are never freed, except a sole-owner slot
// or field -- whole-program proof in analyzeSoleOwners
// -- whose reassignment releases the old block). The
// heap is a list of
// segments mapped from the operating system on demand
// (no segment at startup; growth and return policy at
// the HEAP_* constants below). Payloads are zero-filled,
// so sized arrays and omitted record fields read as
// zero, and an allocation the operating system cannot
// satisfy is a clear runtime trap (message on stderr,
// exit 1), never silent corruption. str_join
// always copies into a fresh arena string. The one
// character string of a string at/foreach element is a
// fresh arena copy, so poking it cannot reach the
// original. change checks its index against the length
// before evaluating the value, as the simulator does,
// and traps clearly out of range; at does not check,
// also as the simulator. poke/peek take a real 64-bit
// process address and read/write one byte there --
// arena, stack, .bss and syscall buffers are the
// intended targets, and an address below 64 KiB (the
// C64/VCS hardware space, never mapped here) traps
// clearly instead of segfaulting; any other unmapped
// address faults, as in C. error prints its message
// and source position and exits 1. profile/time live
// in lib/linux.cazz / lib/freebsd.cazz on
// clock_gettime(CLOCK_MONOTONIC).
//
// Stage 4 operating-system variant, declared. The
// emitter table, frames and calling convention above are
// shared; the variant is data plus three shims:
//
//   - Syscall numbers: the table beside SYS_* below.
//     Linux numbers were verified against the system
//     headers in the stage-0 probe; FreeBSD numbers
//     against the FreeBSD sys/syscall.h table generated
//     from sys/kern/syscalls.master (exit 1, read 3,
//     write 4, open 5, close 6, ioctl 54,
//     clock_gettime 232, nanosleep 240, mmap 477, munmap 73,
//     openat 499). lib/linux.cazz and lib/freebsd.cazz
//     carry the same numbers as SYS_* constants.
//   - Error convention: Linux returns -errno in rax;
//     FreeBSD sets the carry flag and returns errno
//     positive in rax. The runtime and the lib syscall
//     words normalise FreeBSD to the Linux shape
//     (carry -> neg rax), so generated code and user
//     programs see -errno in the unsigned Number sense
//     on both. The mmap failure check is js on Linux
//     and jc on FreeBSD; the write loop stops on carry
//     (FreeBSD) or a non-positive return (both).
//   - mmap flags: PROT_READ|PROT_WRITE is 3 on both;
//     MAP_PRIVATE|MAP_ANONYMOUS is 0x22 on Linux and
//     MAP_PRIVATE|MAP_ANON is 0x1002 on FreeBSD
//     (sys/mman.h values differ; do not copy one to
//     the other).
//   - FreeBSD brand note: the prelude emits a
//     .note.tag section in the shape of FreeBSD's own
//     lib/csu/common/crtbrand.S -- namesz 8 ("FreeBSD"
//     with its NUL), descsz 4, type 1
//     (NT_FREEBSD_ABI_TAG), vendor "FreeBSD", descriptor
//     the __FreeBSD_version floor this code needs
//     (1000000, FreeBSD 10: openat is the newest syscall
//     in the table). Whether a given kernel accepts the
//     cross-linked generic ELF is for the native test on
//     a FreeBSD machine to confirm; brandelf is the
//     declared fallback there.
//   - _start entry: Linux puts argc/argv/envp on the
//     stack at rsp, 16-aligned. FreeBSD amd64 enters
//     with rdi pointing at the argc/argv/envp vector,
//     rsi the cleanup function, and rsp offset 8 from
//     16-alignment; ps_strings sits above the argument
//     strings. The vector layout itself is the same
//     (argc, argv pointers, NULL, envp pointers, NULL);
//     only where its address arrives differs. The
//     prelude stores that address in __cazz_os_vector
//     before anything can clobber it (rsp on Linux,
//     rdi on FreeBSD), so lib/os.cazz can expose
//     args/env identically on both systems through the
//     os-vector word of the OS libraries. The prelude
//     then pushes rbp and aligns rsp itself, so the
//     entry alignment difference cannot leak into
//     frames or call sites.
//
// Coverage is incremental and refusal is explicit:
// variables, functions, naked/inline asm, scalar
// control flow, arrays, structs, string operations,
// foreach/forval, poke/peek and composite print are
// covered; compile-time-only forms (word blocks,
// gensym, any) refuse by name. Nothing compiles to
// silently wrong code. Imports only ./ast.ts, like
// the other backends; the facade selects this table by
// target family and never the other way round.

import {
    S, exit, foreachBinderDef, getLongFromLiteral, getReturnTypeOfAWord,
    getWordDefinition, humanReadableType, isArrayLikeType, isMacroSignature, logError,
    isSignedType, loopBodyHasAnyJump, loopBodyHasJump, nakedDefinitionOf, numberMask, parseLiteralBigInt,
    printDescriptorFor, printModeOf, promoteNumeric, representationType,
    romArrayBytes,
} from "./ast.ts";
import type {
    Assembly, Context, FunctionSignature, Target, Token, TokenType,
    ValueType, VarDefinitionValue,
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

// The operating-system variant being compiled. Set by
// the prog prelude, which the facade runs before any
// child; every emitter and runtime routine of that
// program reads it. Compilations are sequential per
// process (the compile pool is one program per worker),
// and the prelude resets it each time, so no variant
// can leak into the next program.
let osTarget: "linux" | "freebsd" = "linux";

// Syscall numbers per variant. Linux: verified against
// the system headers in the stage-0 probe. FreeBSD:
// verified against sys/syscall.h as generated from
// sys/kern/syscalls.master (see the stage-4 section in
// the header). Only the three the runtime itself uses
// live here; the full tables are the SYS_* constants in
// lib/linux.cazz and lib/freebsd.cazz.
const SYS_NUMBERS = {
    linux: { write: 1, mmap: 9, munmap: 11, exit: 60 },
    freebsd: { write: 4, mmap: 477, munmap: 73, exit: 1 },
} as const;

function sysNumber(name: "write" | "mmap" | "munmap" | "exit"): number {
    return SYS_NUMBERS[osTarget][name];
}

// MAP_PRIVATE|MAP_ANONYMOUS (Linux) / MAP_PRIVATE|MAP_ANON
// (FreeBSD): same request, different flag values.
function mmapFlags(): string {
    return osTarget === "freebsd" ? "0x1002" : "0x22";
}

// Heap segments: anonymous mmap segments requested from
// the operating system only when an allocation cannot be
// served from the free list. No segment exists at
// startup. The first segment is HEAP_SEGMENT_INITIAL;
// each growth segment is the current total capacity
// clamped to [HEAP_SEGMENT_INITIAL, HEAP_SEGMENT_MAX],
// so capacity doubles until the segment cap, then grows
// in HEAP_SEGMENT_MAX steps. A request larger than the
// growth segment gets a dedicated segment of exactly
// its size (page-rounded), returned whole when it
// empties. If mmap refuses the desired size the request
// is retried halving down to the exact need; only then
// does allocation trap. Empty segments are returned
// with munmap at scope exit only when the retained
// empty space exceeds max(HEAP_SEGMENT_INITIAL, half
// the peak capacity): smallest first, the largest empty
// segment stays as cache for the next peak. Best-fit
// free list with address-ordered coalescing (never
// across a segment boundary) and scope release at
// function exit (returned block moves to the caller
// scope, globals never freed). Parameters are empirical
// and tunable in one place.
const HEAP_SEGMENT_INITIAL = 1024 * 1024;
const HEAP_SEGMENT_MAX = 16 * 1024 * 1024;
const HEAP_SEGMENT_HEADER = 64; // descriptor at segment base
const HEAP_ALIGN = 16;
const HEAP_HEADER = 32; // size, link, owner scope, segment
const HEAP_MIN_BLOCK = 32;
const HEAP_SPLIT_MIN = 32; // smallest remainder worth splitting
let programAllocates = false;

// System V argument registers, in order.
const ARG_REGS = ["rdi", "rsi", "rdx", "rcx", "r8", "r9"];

// Which runtime routines the program being compiled uses,
// so a program that never prints carries no print code.
// Reset by the prog prelude, which the facade runs before
// any child; read by the prog emit, after every child.
const usedRuntime = new Set<
    "print" | "print_signed" | "lf" | "emit" | "alloc" | "join"
    | "num2str" | "snum2str" | "bool2str">();

// rom-array tables collected during emission, emitted
// as qword rows in .rodata by the prog emit. Reset by
// the prog prelude.
const romTables: { label: string, bytes: number[] }[] = [];

function unsupported(token: Token, stage: string): never {
    logError(token.loc,
        `'${token.sourceTxt}' (${token.type}) is not yet supported on x86: ${stage} (docs/x86-plan.md)`);
    exit();
}

// An instruction outside the covered set. The child
// prelude returns undefined for every child, so the
// facade generates no code for the subtree and the error
// names this instruction, not something inside it.
function notYet(stage: string): X86Emitter {
    return {
        childPrelude: () => undefined,
        emit: (token) => unsupported(token, stage),
    };
}

const COMPILE_TIME_ONLY =
    "a compile-time form with no runtime representation";

// A pair value travels as address+length in rax/rdx and
// occupies two qwords everywhere (registers, stack,
// slots). String is the stage-2 pair; array and
// rom-array pairs travel the same way mechanically, so
// a parameter or variable of those types is not refused
// at the boundary -- the operations on them are stage 3.
function isPairType(type: ValueType): boolean {
    return type === "string"
        || (type instanceof Array
            && (type[0] === "array" || type[0] === "romarray" || type[0] === "word"));
}

function qwordCount(type: ValueType): number {
    return isPairType(type) ? 2 : 1;
}

// Mask rax to the width of a result type, restoring the
// register invariant after an operation that can exceed
// it. Number and addr are the full word and need nothing.
// Stage 1 signed/64 types keep the same invariant: the
// raw bits masked to the type width in the qword (SByte
// below 256, SLong below 2^32, SNumber/2Long/S2Long the
// full qword); signed interpretation sign-extends at the
// use site (comparison, division, arithmetic shift,
// printing, widening conversion).
function maskResultAsm(type: ValueType): Assembly {
    if (type === "byte" || type === "bool") return ["\tand eax, 255"];
    if (type === "sbyte") return ["\tand eax, 255\t; mask SByte result to 8 bit"];
    if (type === "long") return ["\tmov eax, eax\t; mask Long result to 32 bit"];
    if (type === "slong") return ["\tmov eax, eax\t; mask SLong result to 32 bit"];
    return [];
}

// The stage-1 types this backend gained: signed variants
// and the 64-bit pair. Binary operators involving one of
// them take the plain spill path (no simple right
// operand), so the conversion below always has both
// operands in registers; existing unsigned code keeps
// its exact instruction sequences (golden corpus).
function isNewIntType(type: ValueType | undefined): boolean {
    return type === "sbyte" || type === "snumber" || type === "slong"
        || type === "2long" || type === "s2long";
}

function widthX86(type: ValueType): number {
    if (type === "byte" || type === "sbyte" || type === "bool") return 8;
    if (type === "long" || type === "slong") return 32;
    return 64;
}

const REG32: Record<string, string> = {
    rax: "eax", rcx: "ecx", rbx: "ebx",
    r12: "r12d", r13: "r13d", r14: "r14d", r15: "r15d",
};
const REG8: Record<string, string> = {
    rax: "al", rcx: "cl", rbx: "bl",
    r12: "r12b", r13: "r13b", r14: "r14b", r15: "r15b",
};

// Convert the raw masked value in reg from one integer
// type to another: sign-extend a narrower signed source,
// zero-extension is already the invariant for unsigned,
// truncate a wider source, equal width reinterprets.
function convertAsm(reg: string, from: ValueType, to: ValueType): Assembly {
    const fromWidth = widthX86(from), toWidth = widthX86(to);
    if (fromWidth < toWidth && isSignedType(from)) {
        return fromWidth === 8
            ? [`\tmovsx ${reg}, ${REG8[reg]}\t; sign-extend ${humanReadableType(from)}`]
            : [`\tmovsxd ${reg}, ${REG32[reg]}\t; sign-extend ${humanReadableType(from)}`];
    }
    if (fromWidth > toWidth) {
        return toWidth === 8
            ? [`\tand ${REG32[reg]}, 255\t; truncate to ${humanReadableType(to)}`]
            : [`\tmov ${REG32[reg]}, ${REG32[reg]}\t; truncate to ${humanReadableType(to)}`];
    }
    return [];
}

// Sign-extend reg from a signed type's width to the full
// qword, for signed comparison/division/shift/printing.
function signExtendAsm(reg: string, type: ValueType): Assembly {
    if (!isSignedType(type)) return [];
    const width = widthX86(type);
    if (width === 8) return [`\tmovsx ${reg}, ${REG8[reg]}`];
    if (width === 32) return [`\tmovsxd ${reg}, ${REG32[reg]}`];
    return [];
}

// Whether printing this type can reach a signed kind
// (9/10/11/13), through arrays and struct fields: the
// signed print dispatch is emitted only then, so a
// program printing only the old types keeps its exact
// runtime (golden corpus).
function printNeedsSigned(context: Context, type: ValueType): boolean {
    const seen = new Set<string>();
    const walk = (t: ValueType): boolean => {
        if (isSignedType(t)) return true;
        if (isArrayLikeType(t)) return walk(t[1]);
        if (t instanceof Array && t[0] === "usertype") {
            if (seen.has(t[1])) return false;
            seen.add(t[1]);
            const def = getWordDefinition(context, t[1]);
            if (def?.type !== "struct") return false;
            return def.elements.some(element =>
                walk(element.def.out ?? element.type));
        }
        return false;
    };
    return walk(type);
}

// ---------------------------------------------------------------------------
// Frame layouts
//
// One layout pass over the whole program, run from the
// prog prelude before any code is emitted: every function
// context gets a frame (parameter slots first, then the
// locals of the function and of every block inside it),
// globals get .bss labels, signatures get code labels.
// Emission then only reads the layouts, so a call site
// never needs to know whether the definition was emitted
// yet.
// ---------------------------------------------------------------------------

type Slot = {
    // Distance below rbp of the slot's first qword; a
    // pair's length qword is 8 bytes further down.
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

// Per-foreach scan state (cursor, end, index qwords in
// the owning frame), assigned by the layout walk. Frame
// slots, not the simulator's hidden variables, so a
// recursive call re-entering the same foreach gets its
// own scan and a return inside the body leaves the
// stack balanced.
const foreachSlots = new Map<Token,
    { cursor: number, end: number, index: number }>();
const frameByContext = new Map<Context, FrameInfo>();
const globalLabels = new Map<VarDefinitionValue, string>();

// Stage 5 hot-variable promotion, zp philosophy: the
// most-referenced scalar globals live in callee-saved
// registers (rbx, r12-r15) for the whole program,
// instead of .bss slots. Safe because generated code
// otherwise never touches those registers, the runtime
// saves/restores every one it uses, and the naked/inline
// asm contract already requires preserving them -- so a
// promoted global survives calls, runtime routines and
// asm bodies, and a function writing it writes the
// register, which is the global. A global whose address
// is taken (!addr) is never promoted: its slot stays
// the storage. Chosen in prepareLayouts by reference
// count; zeroed in the prog prelude, matching .bss.
const PROMOTED_REGS = ["rbx", "r12", "r13", "r14", "r15"];
const promotedRegs = new Map<VarDefinitionValue, string>();
const signatureLabels = new Map<FunctionSignature, string>();

// Sole-owner heap slots (see analyzeSoleOwners): a
// variable or struct field the whole program proves is
// the only reference to its block, so reassignment can
// release the old block instead of leaking it into the
// global scope forever.
const soleOwnerDefs = new Set<VarDefinitionValue>();
const soleOwnerFields = new Map<object, Set<string>>();
// Sole-owner array elements: container definitions whose
// every element slot is the only reference to its block,
// and the change sites that may release the old element.
const soleOwnerElemDefs = new Set<VarDefinitionValue>();
const soleOwnerElemChanges = new Set<Token>();
const soleOwnerZeroOffsets = new Map<FrameInfo, number[]>();
// Validated move stores: store token -> source slot to
// zero after the store, transferring sole ownership.
const moveSourceByStore = new Map<Token, VarDefinitionValue>();
let functionCounter = 0;
let globalCounter = 0;

// The frame stack during emission: the program frame at
// the bottom, one entry per function body being emitted.
// The facade compiles depth-first, so prelude/emit push
// and pop in exact nesting order. savedDepth is the
// expression spill depth of the enclosing body, restored
// when the definition point is passed.
const frameStack: { frame: FrameInfo, savedDepth: number }[] = [];
let spillDepth = 0;

function currentFrame(): FrameInfo {
    return frameStack[frameStack.length - 1].frame;
}

function newFrame(context: Context, parentFrame: FrameInfo | undefined): FrameInfo {
    const frame: FrameInfo = {
        context,
        parentFrame,
        slots: new Map(),
        nextOffset: 16, // [rbp-8] is the static link
        size: 16,
    };
    frameByContext.set(context, frame);
    return frame;
}

function assignSlot(frame: FrameInfo, def: VarDefinitionValue): Slot {
    let slot = frame.slots.get(def);
    if (slot === undefined) {
        slot = { offset: frame.nextOffset, type: def.out };
        frame.nextOffset += 8 * qwordCount(def.out);
        frame.slots.set(def, slot);
    }
    return slot;
}

// Register every value definition of one context in the
// frame that owns it. Called once per context, when the
// layout walk first meets it; definitions are allocated
// whether or not their initializer has been reached, so
// slot offsets never depend on statement order.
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
    spillDepth = 0;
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

        // A struct declaration's fields are not variables;
        // the declaration itself is refused at compile time
        // (stage 3), its subtree claims no slots.
        if (token.type === "struct") return;

        if (token.type === "lit_word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function") {
                // Macros and asm macros expand at the call
                // site; a naked body is emitted verbatim
                // with the runtime. None has a frame here.
                if (isMacroSignature(token.functionSignature)
                    || (token.functionSignature === undefined
                        && def.signatures.every(sig => isMacroSignature(sig)))) return;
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

                    // Parameter declarations are the first
                    // ins.length children, in reverse source
                    // order; slots follow signature order.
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

            // A value definition: its context's variables
            // belong to the current frame, its initializer
            // is walked in the same frame.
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
                end: frame.nextOffset + 8,
                index: frame.nextOffset + 16,
            });
            frame.nextOffset += 24;
        }

        if (token.context !== undefined
            && owningFrameContext(token.context) === frame.context) {
            registerContextVars(token.context, frame);
        }
        for (const child of token.childs) walk(child, frame);
    };

    for (const child of prog.childs) walk(child, progFrame);
    analyzeSoleOwners(prog);

    promotedRegs.clear();
    {
        const refs = new Map<VarDefinitionValue, number>();
        const addrTaken = new Set<string>();
        const countWalk = (token: Token): void => {
            if (token.type === "addr") {
                const child = unwrapSingle(token.childs[0]);
                if (child.type === "word") addrTaken.add(child.txt);
            }
            const refToken = token.type === "word" || token.type === "set_word"
                ? token
                : (token.type === "inc" || token.type === "dec")
                    ? token.childs[0] : undefined;
            if (refToken !== undefined && refToken.childs.length === 0) {
                const def = getWordDefinition(refToken.context, refToken.txt);
                if (def?.type === "value" && globalLabels.has(def)) {
                    refs.set(def, (refs.get(def) ?? 0) + 1);
                }
            }
            for (const child of token.childs) countWalk(child);
        };
        for (const child of prog.childs) countWalk(child);

        const candidates = [...globalLabels.keys()]
            .filter(def => !isPairType(def.out)
                && !(def.out instanceof Array && def.out[0] === "usertype")
                && !addrTaken.has(def.token.txt)
                && (refs.get(def) ?? 0) > 0)
            .sort((a, b) => (refs.get(b) ?? 0) - (refs.get(a) ?? 0));
        candidates.slice(0, PROMOTED_REGS.length).forEach((def, index) => {
            promotedRegs.set(def, PROMOTED_REGS[index]);
        });
    }

    for (const frame of frameByContext.values()) {
        if (programAllocates && frame !== progFrame) {
            frame.heapScopeOffset = frame.nextOffset + 8;
            frame.nextOffset += 16;
        }
        frame.size = Math.max(16,
            Math.ceil((frame.nextOffset - 8) / 16) * 16);
    }
}

// Steps of static-link walking from the current frame to
// the frame that owns a definition, or undefined when
// that frame is not a lexical ancestor (which scope
// rules should already have prevented).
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

// The memory operand of a variable's slot (part 0 is
// the first qword, part 1 a pair's length), with any
// setup lines it needs. Stage 5 measured codegen: a
// global is a direct RIP-relative operand and a slot of
// the current frame a direct [rbp-offset] operand, so
// the common load/store is one instruction; only a
// captured variable walks the static-link chain into
// rcx (the one scratch register slot access uses; it
// never holds a value across a statement). A global
// pair is address at the label, length 8 bytes above
// it; a frame pair is address at [rbp-offset], length
// 8 bytes below it.
function slotOperand(
    token: Token, def: VarDefinitionValue, part: 0 | 1,
): { lines: Assembly, operand: string } {
    const globalLabel = globalLabels.get(def);
    if (globalLabel !== undefined) {
        const disp = part === 0 ? "" : " + 8";
        return { lines: [], operand: `QWORD PTR [rip + ${globalLabel}${disp}]` };
    }

    const ownerContext = owningFrameContext(def.token.context ?? token.context!);
    const ownerFrame = frameByContext.get(ownerContext);
    const slot = ownerFrame?.slots.get(def);
    if (ownerFrame === undefined || slot === undefined) {
        logError(token.loc,
            `cannot find the frame slot of '${token.txt}' on x86, compiler error`);
        exit();
    }

    const steps = frameStepsTo(ownerFrame);
    if (steps === undefined) {
        logError(token.loc,
            `'${token.txt}' is not in a lexically enclosing frame on x86, compiler error`);
        exit();
    }

    const offset = slot.offset + part * 8;
    if (steps === 0) {
        return { lines: [], operand: `QWORD PTR [rbp - ${offset}]` };
    }

    const lines: Assembly = ["\tmov rcx, rbp"];
    for (let i = 0; i < steps; i++) {
        lines.push("\tmov rcx, QWORD PTR [rcx - 8]\t; static link");
    }
    return { lines, operand: `QWORD PTR [rcx - ${offset}]` };
}

// A heap value stored somewhere that outlives the
// current activation (global, array element, record
// field) escapes to the global scope: never freed,
// the safe conservative choice for this stage.
function heapEscapeAsm(type: ValueType, reg = "rax"): Assembly {
    if (!programAllocates) return [];
    if (!isPairType(type)
        && !(type instanceof Array && type[0] === "usertype")) return [];
    usedRuntime.add("alloc");
    return [
        `\tmov rdi, ${reg}\t; heap escape to global scope`,
        ...runtimeCallAsm("__cazz_heap_escape"),
    ];
}

// Release the block a sole-owner slot held before this
// store (new value in rax): the runtime validates the
// old payload really is a heap block and unlinks it
// from its owner scope before freeing, so a static
// string, a rom-array, null or the new value itself
// (self-assignment) release nothing. Preserves rax,
// rcx and rdx.
function heapReleaseOldAsm(operand: string, newReg = "rax"): Assembly {
    if (!programAllocates) return [];
    usedRuntime.add("alloc");
    const label = `.Lrelease_${branchCounter++}`;
    return [
        `\tmov rdi, ${operand}\t; sole-owner old block`,
        `\tcmp rdi, ${newReg}`,
        `\tje ${label}\t; self-assignment keeps it`,
        ...runtimeCallAsm("__cazz_heap_release"),
        `${label}:`,
    ];
}

function isHeapValueType(type: ValueType | undefined): boolean {
    return type === "string"
        || (type instanceof Array
            && (type[0] === "array" || type[0] === "usertype"));
}

// A value no other slot can already reference: a fresh
// allocation, a static table/literal (release ignores
// non-heap payloads), or either of those. A call, an
// element/field read or another variable may alias a
// block somebody else still holds, so they never prove
// sole ownership. Self-assignment is the one word read
// allowed: the release guard keeps the block.
function isFreshValueExpr(token: Token, selfDef?: VarDefinitionValue): boolean {
    const expr = unwrapSingle(token);
    switch (expr.type) {
        case "array":
            // Sized form (size + element type) or literal
            // form (one array_block of elements): both are
            // a fresh allocation no other slot references.
            return expr.childs.length >= 2
                || expr.childs.some(child => child.type === "array_block");
        case "array_block":
        case "rom_array":
        case "new":
        case "str_join":
            return true;
        case "literal":
            return expr.out === "string";
        case "either":
            return expr.childs.length === 3
                && isFreshValueExpr(expr.childs[1], selfDef)
                && isFreshValueExpr(expr.childs[2], selfDef);
        case "cast_string":
        case "cast_word": {
            const from = getReturnTypeOfAWord(expr.childs[0]);
            return from !== "string"
                && !(from instanceof Array && from[0] === "word");
        }
        case "cast_derived":
            return isFreshValueExpr(expr.childs[0], selfDef);
        case "at":
            // A string element is a fresh one-char copy;
            // an array element aliases the stored value.
            return getReturnTypeOfAWord(expr.childs[0]) === "string";
        case "word":
            return selfDef !== undefined && expr.childs.length === 0
                && getWordDefinition(expr.context, expr.txt) === selfDef;
        default:
            return false;
    }
}

// The struct definition a usertype names, or undefined
// for a derived/non-struct type (sole-owner fields are
// tracked per struct definition, never by name alone).
function structDefOf(token: Token, type: ValueType | undefined): object | undefined {
    if (type === undefined || typeof type === "string"
        || type[0] !== "usertype") return undefined;
    const def = getWordDefinition(token.context, type[1]);
    return def?.type === "struct" ? def : undefined;
}

function isSoleOwnerField(
    token: Token, structType: ValueType | undefined, fieldName: string,
): boolean {
    const def = structDefOf(token, structType);
    return def !== undefined
        && soleOwnerFields.get(def)?.has(fieldName) === true;
}

// Whole-program sole-owner proof for heap variable
// slots and struct fields. A slot qualifies when every
// write stores a fresh/static value (isFreshValueExpr)
// and no read copies the value out: reads may only
// reach through it (at/change/length/foreach, arrow on
// a record), join it into a fresh string, compare it
// or print it. Passing it to a call, returning it,
// storing it into another slot/element/field, taking
// its address or casting it all disqualify, as does
// any user inline/naked asm (it could name the slot
// label directly; library asm is trusted runtime).
// Parameters and foreach binders start as aliases, so
// their declaration write never proves freshness.
// The proof is deliberately narrow: it reclaims the
// reassignment leak (queue/buffer replaced in a loop)
// without a collector, and anything it cannot prove
// keeps today's never-freed escape.
function analyzeSoleOwners(prog: Token): void {
    soleOwnerDefs.clear();
    soleOwnerFields.clear();
    soleOwnerElemDefs.clear();
    soleOwnerElemChanges.clear();
    soleOwnerZeroOffsets.clear();
    moveSourceByStore.clear();
    if (!programAllocates) return;

    type MoveSite = {
        store: Token,
        rhs: Token,
        source: VarDefinitionValue,
        destDef?: VarDefinitionValue,
        structDef?: object,
        fieldName?: string,
        destElemDef?: VarDefinitionValue,
        valid: boolean,
    };
    type DefInfo = {
        writes: number,
        writeBad: boolean,
        defToken?: Token,
        readBad: boolean,
        reads: { token: Token, retaining: boolean, parent?: Token, index: number }[],
        writeTokens: Token[],
    };
    type FieldInfo = {
        writes: number,
        writeBad: boolean,
        readBad: boolean,
        moves: MoveSite[],
        writeTokens: Token[],
        readTokens: { token: Token, parent?: Token, index: number, selfAssign: boolean }[],
    };
    type ElemInfo = {
        writes: number,
        writeBad: boolean,
        containerBad: boolean,
        foreachBad: boolean,
        moves: MoveSite[],
        changeTokens: Token[],
        reads: { token: Token, parent?: Token, index: number }[],
    };
    const elemInfoMap = new Map<VarDefinitionValue, ElemInfo>();
    const elemOf = (def: VarDefinitionValue): ElemInfo => {
        let info = elemInfoMap.get(def);
        if (info === undefined) {
            info = { writes: 0, writeBad: false, containerBad: false,
                foreachBad: false, moves: [], changeTokens: [], reads: [] };
            elemInfoMap.set(def, info);
        }
        return info;
    };
    // Interprocedural summaries, filled after the walk:
    // per signature, which parameters retain their value
    // (store/return/pass onward retaining) and which may
    // write an untracked alias into an element.
    const paramDefsOf = new Map<object, (VarDefinitionValue | undefined)[]>();
    const paramRetains = new Map<object, boolean[]>();
    const paramElemWriteBad = new Map<object, boolean[]>();
    const callSites: { token: Token }[] = [];
    const defInfo = new Map<VarDefinitionValue, DefInfo>();
    const fieldInfoMap = new Map<object, Map<string, FieldInfo>>();
    const moveSites: MoveSite[] = [];
    const parentOf = new WeakMap<Token, Token>();
    let userAsm = false;
    let tailCallSeen = false;

    const infoOf = (def: VarDefinitionValue): DefInfo => {
        let info = defInfo.get(def);
        if (info === undefined) {
            info = { writes: 0, writeBad: false, readBad: false, reads: [], writeTokens: [] };
            defInfo.set(def, info);
        }
        return info;
    };
    const fieldOf = (structDef: object, fieldName: string): FieldInfo => {
        let fields = fieldInfoMap.get(structDef);
        if (fields === undefined) {
            fields = new Map();
            fieldInfoMap.set(structDef, fields);
        }
        let info = fields.get(fieldName);
        if (info === undefined) {
            info = { writes: 0, writeBad: false, readBad: false, moves: [], writeTokens: [], readTokens: [] };
            fields.set(fieldName, info);
        }
        return info;
    };
    // A store whose right side is a plain heap variable
    // is a potential move: ownership transfers if the
    // source proves sole and this is its only retaining
    // read (validated after the walk).
    const noteMove = (
        store: Token, rhs: Token,
        destDef?: VarDefinitionValue,
        structDef?: object, fieldName?: string,
        destElemDef?: VarDefinitionValue,
    ): MoveSite | undefined => {
        const expr = unwrapSingle(rhs);
        if (expr.type !== "word" || expr.childs.length !== 0) return undefined;
        const source = getWordDefinition(expr.context, expr.txt);
        if (source?.type !== "value" || !isHeapValueType(source.out)
            || source === destDef) return undefined;
        const site: MoveSite = {
            store, rhs: expr, source, destDef, structDef, fieldName, destElemDef,
            valid: false,
        };
        moveSites.push(site);
        return site;
    };

    // A read that does not retain the value: the parent
    // (groups climbed) only reaches through it.
    const readRetains = (parent: Token | undefined, index: number): boolean => {
        let node = parent;
        let childIndex = index;
        while (node !== undefined
            && ((node.type === "group" || node.type === "block")
                && node.childs.length === 1)) {
            childIndex = node.parent?.childs.indexOf(node) ?? -1;
            node = node.parent;
        }
        if (node === undefined) return true;
        // A statement value nobody keeps: a non-last
        // block child, a loop/if body, a top-level
        // statement. A last block child flows to the
        // block's own parent, so climb once more.
        if (node.type === "block") {
            if (childIndex < node.childs.length - 1) return false;
            return readRetains(node.parent,
                node.parent?.childs.indexOf(node) ?? -1);
        }
        if (node.type === "prog") return false;
        if (node.type === "while" && childIndex === 1) return false;
        if (node.type === "if" && childIndex >= 1) return false;
        if (["at", "change", "lenght", "foreach", "arrow", "set_arrow"]
            .includes(node.type)) return childIndex !== 0;
        if (node.type === "str_join" || node.type === "__prin") return false;
        if (COMPARISON_TYPES.has(node.type)) return false;
        return true;
    };

    // A fresh container whose element slots are known:
    // a sized array (payloads are zero-filled), an array
    // literal whose heap elements are all fresh/static,
    // or either of those. Anything else may hold an
    // alias in an element slot, so releasing the old
    // element on change would be unsound.
    const isKnownElemContainer = (token: Token): boolean => {
        const expr = unwrapSingle(token);
        if (expr.type === "array") {
            const block = expr.childs.find(child => child.type === "array_block");
            if (block === undefined) return expr.childs.length >= 2;
            return block.childs.every(child => isFreshValueExpr(child));
        }
        if (expr.type === "array_block") {
            return expr.childs.every(child => isFreshValueExpr(child));
        }
        if (expr.type === "either") {
            return expr.childs.length === 3
                && isKnownElemContainer(expr.childs[1])
                && isKnownElemContainer(expr.childs[2]);
        }
        if (expr.type === "cast_derived") {
            return isKnownElemContainer(expr.childs[0]);
        }
        return false;
    };
    const heapElemContainerDef = (token: Token): VarDefinitionValue | undefined => {
        const expr = unwrapSingle(token);
        if (expr.type !== "word" || expr.childs.length !== 0) return undefined;
        const def = getWordDefinition(expr.context, expr.txt);
        if (def?.type !== "value" || !(def.out instanceof Array)
            || def.out[0] !== "array" || !isHeapValueType(def.out[1])) {
            return undefined;
        }
        return def;
    };

    const walk = (token: Token, parent: Token | undefined, index: number): void => {
        if (token.simBody) return;
        if (parent !== undefined) parentOf.set(token, parent);
        if (token.tailCall) tailCallSeen = true;
        if (token.type === "struct") return;
        if (token.type === "asm") {
            const file = token.loc.filename.replaceAll("\\", "/");
            if (!file.includes("/lib/") && !file.startsWith("lib/")) {
                userAsm = true;
            }
            return;
        }
        if (token.type === "lit_word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && token.functionSignature !== undefined
                && !isMacroSignature(token.functionSignature) && !def.naked) {
                const signature = token.functionSignature;
                const body = token.childs[0];
                if (body?.type === "ref_block" && body.context !== undefined
                    && !paramDefsOf.has(signature)) {
                    const decls = body.childs.slice(0, signature.ins.length);
                    const names = decls.map(decl => decl.txt).reverse();
                    paramDefsOf.set(signature, names.map(name => {
                        const paramDef = body.context!.varsDefinition[name];
                        return paramDef?.type === "value" ? paramDef : undefined;
                    }));
                }
            }
            if (def?.type === "function"
                && (isMacroSignature(token.functionSignature)
                    || (token.functionSignature === undefined
                        && def.signatures.every(sig => isMacroSignature(sig)))
                    || def.naked)) return;
            if (parent?.type === "record" && parent.parent?.txt === "new") {
                const structDef = structDefOf(token, parent.parent.out);
                if (structDef !== undefined && token.childs.length > 0) {
                    const info = fieldOf(structDef, token.txt);
                    info.writes++;
                    info.writeTokens.push(token);
                    const move = noteMove(token, token.childs[0],
                        undefined, structDef, token.txt);
                    if (move !== undefined) info.moves.push(move);
                    else if (!isFreshValueExpr(token.childs[0])) {
                        info.writeBad = true;
                    }
                }
            } else if (def?.type === "value" && isHeapValueType(def.out)) {
                const info = infoOf(def);
                info.writes++;
                info.writeTokens.push(token);
                if (info.defToken === undefined) info.defToken = token;
                if (token.childs.length === 0) {
                    info.writeBad = true;
                } else {
                    const move = noteMove(token, token.childs[0], def);
                    if (move === undefined
                        && !isFreshValueExpr(token.childs[0], def)) {
                        info.writeBad = true;
                    }
                    if (def.out instanceof Array && def.out[0] === "array"
                        && isHeapValueType(def.out[1])
                        && move === undefined
                        && !isKnownElemContainer(token.childs[0])) {
                        elemOf(def).containerBad = true;
                    }
                }
            }
        } else if (token.type === "set_word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "value" && isHeapValueType(def.out)) {
                const info = infoOf(def);
                info.writes++;
                info.writeTokens.push(token);
                if (token.childs.length === 0) {
                    info.writeBad = true;
                } else {
                    const move = noteMove(token, token.childs[0], def);
                    if (move === undefined
                        && !isFreshValueExpr(token.childs[0], def)) {
                        info.writeBad = true;
                    }
                    if (def.out instanceof Array && def.out[0] === "array"
                        && isHeapValueType(def.out[1])
                        && move === undefined
                        && !isKnownElemContainer(token.childs[0])) {
                        elemOf(def).containerBad = true;
                    }
                }
            }
        } else if (token.type === "set_arrow" && token.childs.length >= 3) {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const structDef = structDefOf(token, structType);
            if (structDef !== undefined) {
                const fieldName = token.childs[1].txt;
                const info = fieldOf(structDef, fieldName);
                info.writes++;
                info.writeTokens.push(token);
                const rhs = unwrapSingle(token.childs[2]);
                const selfField = rhs.type === "arrow"
                    && rhs.childs[1]?.txt === fieldName
                    && structDefOf(rhs, getReturnTypeOfAWord(rhs.childs[0]))
                        === structDef;
                if (!selfField) {
                    const move = noteMove(token, token.childs[2],
                        undefined, structDef, fieldName);
                    if (move !== undefined) info.moves.push(move);
                    else if (!isFreshValueExpr(token.childs[2])) {
                        info.writeBad = true;
                    }
                }
            }
        } else if (token.type === "word" && token.childs.length === 0) {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "value" && isHeapValueType(def.out)) {
                const selfAssign = (parent?.type === "set_word"
                    || parent?.type === "lit_word")
                    && getWordDefinition(parent.context, parent.txt) === def;
                const retaining = !selfAssign && readRetains(parent, index);
                const info = infoOf(def);
                info.reads.push({ token, retaining, parent, index });
                if (retaining) info.readBad = true;
            }
        } else if (token.type === "arrow" && token.childs.length >= 2) {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const structDef = structDefOf(token, structType);
            const fieldName = token.childs[1].txt;
            if (structDef !== undefined) {
                const fieldType = fieldInfo(token, structType, fieldName).type;
                if (isHeapValueType(fieldType)) {
                    fieldOf(structDef, fieldName).readTokens.push({ token, parent, index, selfAssign: false });
                    const selfAssign = parent?.type === "set_arrow"
                        && parent.childs[1]?.txt === fieldName
                        && structDefOf(parent,
                            getReturnTypeOfAWord(parent.childs[0])) === structDef;
                    const reads = fieldOf(structDef, fieldName).readTokens;
                    reads[reads.length - 1].selfAssign = selfAssign;
                    if (!selfAssign && readRetains(parent, index)) {
                        fieldOf(structDef, fieldName).readBad = true;
                    }
                }
            }
        }
        if (token.type === "word" && token.functionSignature !== undefined) {
            callSites.push({ token });
        }
        if (token.type === "change" && token.childs.length === 3) {
            const container = heapElemContainerDef(token.childs[0]);
            if (container !== undefined) {
                const info = elemOf(container);
                info.writes++;
                info.changeTokens.push(token);
                const rhs = unwrapSingle(token.childs[2]);
                const selfElem = rhs.type === "at"
                    && heapElemContainerDef(rhs.childs[0]) === container;
                if (!selfElem) {
                    const move = noteMove(token, token.childs[2],
                        undefined, undefined, undefined, container);
                    if (move !== undefined) info.moves.push(move);
                    else if (!isFreshValueExpr(token.childs[2])) {
                        info.writeBad = true;
                    }
                }
            }
        }
        if (token.type === "at" && token.childs.length >= 2) {
            const container = heapElemContainerDef(token.childs[0]);
            if (container !== undefined) {
                elemOf(container).reads.push({ token, parent, index });
            }
        }
        if (token.type === "foreach" && token.childs.length >= 1) {
            const container = heapElemContainerDef(token.childs[0]);
            if (container !== undefined) elemOf(container).foreachBad = true;
        }
        token.childs.forEach((child, childIndex) => walk(child, token, childIndex));
    };
    prog.childs.forEach((child, index) => walk(child, prog, index));
    if (userAsm) return;

    // Interprocedural summaries (fixpoint): a parameter
    // retains when any read of it retains, where passing
    // it onward retains only if the callee parameter
    // retains. Naked/macro/unknown callees retain, as
    // does a function whose value escapes (indirect call
    // could pass anything anywhere). A parameter may
    // write an untracked alias into an element when its
    // body changes an element to a non-fresh value or
    // passes it to such a parameter.
    const escapedFunctions = new Set<object>();
    const scanEscaped = (token: Token): void => {
        if (token.type === "word" && token.childs.length === 0
            && token.functionSignature === undefined) {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function") escapedFunctions.add(def);
        }
        token.childs.forEach(scanEscaped);
    };
    prog.childs.forEach(scanEscaped);
    for (const [signature, params] of paramDefsOf) {
        paramRetains.set(signature, params.map(() => false));
        paramElemWriteBad.set(signature, params.map(() => false));
    }
    const callArgRetains = (call: Token, argIndex: number): boolean => {
        const signature = call.functionSignature;
        const def = getWordDefinition(call.context, call.txt);
        if (signature === undefined || def?.type !== "function"
            || def.naked || isMacroSignature(signature)
            || escapedFunctions.has(def)) return true;
        return paramRetains.get(signature)?.[argIndex] ?? true;
    };
    const callArgElemWriteBad = (call: Token, argIndex: number): boolean => {
        const signature = call.functionSignature;
        const def = getWordDefinition(call.context, call.txt);
        if (signature === undefined || def?.type !== "function"
            || def.naked || isMacroSignature(signature)
            || escapedFunctions.has(def)) return true;
        return paramElemWriteBad.get(signature)?.[argIndex] ?? true;
    };
    const readRetainsSummary = (
        parent: Token | undefined, index: number,
    ): boolean => {
        let node = parent;
        let childIndex = index;
        while (node !== undefined
            && ((node.type === "group" || node.type === "block")
                && node.childs.length === 1)) {
            childIndex = node.parent?.childs.indexOf(node) ?? -1;
            node = node.parent;
        }
        if (node?.type === "word" && node.functionSignature !== undefined) {
            return callArgRetains(node, childIndex);
        }
        return readRetains(parent, index);
    };
    const passEdges = new Map<VarDefinitionValue,
        { call: Token, argIndex: number }[]>();
    for (const { token: call } of callSites) {
        call.childs.forEach((arg, argIndex) => {
            const expr = unwrapSingle(arg);
            if (expr.type !== "word" || expr.childs.length !== 0) return;
            const def = getWordDefinition(expr.context, expr.txt);
            if (def?.type !== "value") return;
            const edges = passEdges.get(def) ?? [];
            edges.push({ call, argIndex });
            passEdges.set(def, edges);
        });
    }
    let summaryChanged = true;
    while (summaryChanged) {
        summaryChanged = false;
        for (const [signature, params] of paramDefsOf) {
            params.forEach((paramDef, i) => {
                if (paramDef === undefined) return;
                const retains = paramRetains.get(signature)!;
                if (!retains[i]) {
                    const info = defInfo.get(paramDef);
                    if (info?.reads.some(read => read.retaining
                        && readRetainsSummary(read.parent, read.index))) {
                        retains[i] = true;
                        summaryChanged = true;
                    }
                }
                const elemBad = paramElemWriteBad.get(signature)!;
                if (!elemBad[i]) {
                    const elem = elemInfoMap.get(paramDef);
                    const directBad = elem !== undefined
                        && (elem.writeBad || elem.moves.length > 0);
                    const passBad = (passEdges.get(paramDef) ?? [])
                        .some(edge => callArgElemWriteBad(
                            edge.call, edge.argIndex));
                    if (directBad || passBad) {
                        elemBad[i] = true;
                        summaryChanged = true;
                    }
                }
            });
        }
    }
    // Recompute retaining with summaries: a read passed
    // to a non-retaining parameter no longer disqualifies.
    for (const info of defInfo.values()) {
        for (const read of info.reads) {
            read.retaining = read.retaining
                && readRetainsSummary(read.parent, read.index);
        }
        info.readBad = info.reads.some(read => read.retaining);
    }
    for (const fields of fieldInfoMap.values()) {
        for (const info of fields.values()) {
            info.readBad = info.readTokens.some(read => !read.selfAssign
                && readRetainsSummary(read.parent, read.index));
        }
    }
    for (const { token: call } of callSites) {
        call.childs.forEach((arg, argIndex) => {
            const expr = unwrapSingle(arg);
            if (expr.type !== "word" || expr.childs.length !== 0) return;
            const def = getWordDefinition(expr.context, expr.txt);
            if (def?.type === "value" && callArgElemWriteBad(call, argIndex)) {
                const elem = elemInfoMap.get(def);
                if (elem !== undefined) elem.containerBad = true;
            }
        });
    }

    // Expression hazards: a reassignment must not run
    // while an outer expression holds a pointer into
    // the old block (foreach cursor, spilled change/at
    // base, join operand). A write lexically inside
    // such an expression disqualifies, and so does a
    // call in a sibling subexpression when some write
    // lives in a function the call could reach.
    const hazardAncestors = new Set([
        "at", "change", "foreach", "arrow", "set_arrow",
        "str_join", "__prin",
    ]);
    const writeInHazard = (token: Token): boolean => {
        let node = parentOf.get(token);
        while (node !== undefined) {
            if (hazardAncestors.has(node.type)
                || COMPARISON_TYPES.has(node.type)) return true;
            node = parentOf.get(node);
        }
        return false;
    };
    const writeInFunction = (tokens: Token[]): boolean =>
        tokens.some(token => {
            let node = parentOf.get(token);
            while (node !== undefined) {
                if (node.type === "ref_block") return true;
                node = parentOf.get(node);
            }
            return false;
        });
    const subtreeHasCall = (token: Token): boolean =>
        (token.type === "word" && token.functionSignature !== undefined)
        || token.childs.some(subtreeHasCall);
    const readCallHazard = (read: Token): boolean => {
        let node = parentOf.get(read);
        while (node !== undefined && (node.type === "group"
            || (node.type === "block" && node.childs.length === 1))) {
            node = parentOf.get(node);
        }
        if (node === undefined) return false;
        if (!hazardAncestors.has(node.type)
            && !COMPARISON_TYPES.has(node.type)) return false;
        return subtreeHasCall(node);
    };
    for (const info of defInfo.values()) {
        if (info.writeTokens.some(writeInHazard)) info.writeBad = true;
        if (writeInFunction(info.writeTokens)
            && info.reads.some(read => readCallHazard(read.token))) {
            info.readBad = true;
        }
    }
    for (const [container, info] of elemInfoMap) {
        if (info.changeTokens.some(writeInHazard)) info.writeBad = true;
        const containerWrites = defInfo.get(container)?.writeTokens ?? [];
        if ((writeInFunction(info.changeTokens)
                || writeInFunction(containerWrites))
            && info.reads.some(read => readCallHazard(read.token))) {
            info.writeBad = true;
        }
    }
    for (const fields of fieldInfoMap.values()) {
        for (const info of fields.values()) {
            if (info.writeTokens.some(writeInHazard)) info.writeBad = true;
            if (writeInFunction(info.writeTokens)
                && info.readTokens.some(read => readCallHazard(read.token))) {
                info.readBad = true;
            }
        }
    }

    // The statement a token sits in: climb to the child
    // of the nearest block/prog/function body.
    const statementOf = (token: Token):
        { block: Token, index: number } | undefined => {
        let node = token;
        let parent = parentOf.get(node);
        while (parent !== undefined
            && parent.type !== "block" && parent.type !== "prog"
            && parent.type !== "ref_block") {
            node = parent;
            parent = parentOf.get(node);
        }
        if (parent === undefined) return undefined;
        return { block: parent, index: parent.childs.indexOf(node) };
    };

    // Validate moves: the source is a local defined
    // fresh exactly once, in the same statement block
    // before the move, every read of it sits between
    // the definition and the move, and the move is its
    // only retaining read. Then zeroing the source slot
    // after the store transfers sole ownership and no
    // later read can observe the zero.
    for (const site of moveSites) {
        const source = infoOf(site.source);
        const defStatement = source.defToken === undefined
            ? undefined : statementOf(source.defToken);
        const moveStatement = statementOf(site.store);
        const retaining = source.reads.filter(read => read.retaining);
        site.valid = !source.writeBad
            && source.writes === 1
            && !globalLabels.has(site.source)
            && retaining.length === 1
            && retaining[0].token === site.rhs
            && moveSites.filter(other => other.source === site.source).length === 1
            && defStatement !== undefined && moveStatement !== undefined
            && defStatement.block === moveStatement.block
            && defStatement.index < moveStatement.index
            && source.reads.every(read => {
                const statement = statementOf(read.token);
                return statement !== undefined
                    && statement.block === defStatement.block
                    && statement.index >= defStatement.index
                    && statement.index <= moveStatement.index;
            });
        if (site.valid) {
            source.readBad = false;
            moveSourceByStore.set(site.store, site.source);
        }
    }
    const moveWriteOk = (moves: MoveSite[]): boolean =>
        moves.every(site => site.valid);

    for (const [def, info] of defInfo) {
        if (info.writes === 0 || info.writeBad || info.readBad) continue;
        if (!moveWriteOk(moveSites.filter(site => site.destDef === def))) {
            continue;
        }
        // Tail-recursion scope recycle frees a local
        // block behind its slot's back; the stale slot
        // could then release a reused block. Globals
        // and fields live in the global scope, which
        // recycle never touches, so only locals yield.
        if (tailCallSeen && !globalLabels.has(def)) continue;
        soleOwnerDefs.add(def);
        if (globalLabels.has(def)) continue;
        // A frame slot starts as stack garbage, so the
        // first definition store would release whatever
        // the slot happened to hold: zero sole-owner
        // slots in the owning frame's prologue.
        for (const frame of frameByContext.values()) {
            const slot = frame.slots.get(def);
            if (slot === undefined) continue;
            const offsets = soleOwnerZeroOffsets.get(frame) ?? [];
            offsets.push(slot.offset);
            if (isPairType(def.out)) offsets.push(slot.offset + 8);
            soleOwnerZeroOffsets.set(frame, offsets);
            break;
        }
    }
    for (const [structDef, fields] of fieldInfoMap) {
        const sole = new Set<string>();
        for (const [fieldName, info] of fields) {
            if (info.writes > 0 && !info.writeBad && !info.readBad
                && moveWriteOk(info.moves)) {
                sole.add(fieldName);
            }
        }
        if (sole.size > 0) soleOwnerFields.set(structDef, sole);
    }
    // Sole-owner elements: the container itself is sole,
    // every container write held known elements, every
    // change stores fresh or a validated move, and no
    // element read retains (reach-through and passing to
    // a non-retaining parameter are fine; foreach binder
    // copies disqualify for now).
    for (const [container, info] of elemInfoMap) {
        if (!soleOwnerDefs.has(container) || info.writes === 0
            || info.writeBad || info.containerBad || info.foreachBad
            || !moveWriteOk(info.moves)) continue;
        const readBad = info.reads.some(read => {
            const selfChange = read.parent?.type === "change"
                && read.index === 2
                && heapElemContainerDef(read.parent.childs[0]) === container;
            return !selfChange
                && readRetainsSummary(read.parent, read.index);
        });
        if (readBad) continue;
        soleOwnerElemDefs.add(container);
        for (const change of info.changeTokens) {
            soleOwnerElemChanges.add(change);
        }
    }
    // A move only zeroes its source when the destination
    // really is sole-owner; otherwise the store is an
    // ordinary aliasing copy and must keep the source.
    for (const site of moveSites) {
        if (!site.valid) continue;
        const destSole = site.destDef !== undefined
            ? soleOwnerDefs.has(site.destDef)
            : site.destElemDef !== undefined
            ? soleOwnerElemDefs.has(site.destElemDef)
            : site.structDef !== undefined && site.fieldName !== undefined
                && soleOwnerFields.get(site.structDef)?.has(site.fieldName) === true;
        if (!destSole) {
            // The copy aliases, so the source is not sole
            // either: its redefinition must not release
            // the block the destination still holds.
            moveSourceByStore.delete(site.store);
            soleOwnerDefs.delete(site.source);
        }
    }
}

// After a validated move store, zero the source slot:
// ownership transferred, the source must not release
// (or read) the block again.
function moveZeroSourceAsm(store: Token): Assembly {
    const source = moveSourceByStore.get(store);
    if (source === undefined) return [];
    const first = slotOperand(store, source, 0);
    const lines = [...first.lines,
        `\tmov ${first.operand}, 0\t; moved-from slot emptied`];
    if (isPairType(source.out)) {
        const second = slotOperand(store, source, 1);
        lines.push(...second.lines, `\tmov ${second.operand}, 0`);
    }
    return lines;
}

function loadVarAsm(token: Token, def: VarDefinitionValue): Assembly {
    const promoted = promotedRegs.get(def);
    if (promoted !== undefined) {
        return [`\tmov rax, ${promoted}\t; promoted global '${token.txt}'`];
    }
    const first = slotOperand(token, def, 0);
    const lines = [...first.lines, `\tmov rax, ${first.operand}`];
    if (isPairType(def.out)) {
        const second = slotOperand(token, def, 1);
        lines.push(...second.lines, `\tmov rdx, ${second.operand}`);
    }
    return lines;
}

function storeVarAsm(token: Token, def: VarDefinitionValue): Assembly {
    const escape = globalLabels.has(def) && currentFrame() !== progFrame
        ? heapEscapeAsm(def.out) : [];
    const promoted = promotedRegs.get(def);
    if (promoted !== undefined) {
        return [`\tmov ${promoted}, rax\t; promoted global '${token.txt}'`];
    }
    const first = slotOperand(token, def, 0);
    const release = soleOwnerDefs.has(def)
        && (token.type === "set_word" || token.type === "lit_word")
        ? heapReleaseOldAsm(first.operand) : [];
    const lines = [...escape, ...first.lines, ...release,
        `\tmov ${first.operand}, rax`];
    if (isPairType(def.out)) {
        const second = slotOperand(token, def, 1);
        lines.push(...second.lines, `\tmov ${second.operand}, rdx`);
    }
    lines.push(...moveZeroSourceAsm(token));
    return lines;
}

// ---------------------------------------------------------------------------
// Call argument placement
//
// Arguments are evaluated left to right, each result
// pushed (a pair pushes address, then length). Placement
// then loads the first six qwords into the SysV
// registers from their stack slots and copies any
// further qwords to the outgoing stack area, keeping
// rsp 16-aligned at the call. depth0 is the spill depth
// before the argument pushes; the returned cleanup is
// the byte count to add back to rsp after the call (or
// after an inline asm body, which sees the same layout
// with stack qwords at [rsp], [rsp+8], ...).
// ---------------------------------------------------------------------------

function placementAsm(qwords: number, depth0: number): { lines: Assembly, cleanup: number } {
    const lines: Assembly = [];
    const inRegs = Math.min(qwords, ARG_REGS.length);

    for (let i = 0; i < inRegs; i++) {
        lines.push(`\tmov ${ARG_REGS[i]}, QWORD PTR [rsp + ${(qwords - 1 - i) * 8}]`);
    }

    if (qwords > ARG_REGS.length) {
        const onStack = qwords - ARG_REGS.length;
        const pad = depth0 % 2;
        lines.push(`\tsub rsp, ${(onStack + pad) * 8}\t; outgoing stack arguments`);
        for (let i = ARG_REGS.length; i < qwords; i++) {
            const source = (onStack + pad + qwords - 1 - i) * 8;
            const dest = (i - ARG_REGS.length) * 8;
            lines.push(`\tmov rax, QWORD PTR [rsp + ${source}]`);
            lines.push(`\tmov QWORD PTR [rsp ${dest === 0 ? "" : `+ ${dest}`}], rax`);
        }
        return { lines, cleanup: (qwords + onStack + pad) * 8 };
    }

    lines.push(`\tadd rsp, ${qwords * 8}\t; staged arguments consumed`);
    const pad = depth0 % 2;
    if (pad === 1) lines.push("\tsub rsp, 8\t; align rsp for the call");
    return { lines, cleanup: pad * 8 };
}

// A call to a runtime routine from wherever the
// expression spill depth happens to be: pad to the SysV
// alignment, call, unpad.
function runtimeCallAsm(label: string): Assembly {
    if (spillDepth % 2 === 0) return [`\tcall ${label}`];
    return [
        "\tsub rsp, 8\t; align rsp for the call",
        `\tcall ${label}`,
        "\tadd rsp, 8",
    ];
}

// ---------------------------------------------------------------------------
// Arithmetic, comparisons, logic
// ---------------------------------------------------------------------------

// Stage 5 branch fusion: when an if/either/while
// condition is directly a comparison, the comparison
// emits cmp + conditional jump to the control form's
// label instead of materialising 0/1 in rax for a
// test/je pair. The control emitter registers the
// pending branch before the condition child compiles;
// the comparison emitter consumes it. Labels are this
// backend's own counter, because the facade's '@'
// numbering is per compile node and a comparison and
// its control form are different nodes. Reset by the
// prog prelude.
let branchCounter = 0;
const branchLabels = new Map<Token, string>();
const pendingBranches: {
    cond: Token, label: string, jumpWhenTrue: boolean,
}[] = [];

// Loop jump frames for loop-exit / loop-next: the
// innermost loop being emitted owns the labels its
// jumps land on (exit = loop end, next = step marker
// of a counted loop, condition retest of a while, or
// the foreach advance). Pushed while the body emits,
// popped at the loop's emit; emission is depth-first.
type LoopJumpFrame = { exit: string, next: string, step?: string };
const loopJumpFrames: LoopJumpFrame[] = [];

function branchLabel(token: Token, prefix: string): string {
    let label = branchLabels.get(token);
    if (label === undefined) {
        label = `.L${prefix}_${branchCounter++}`;
        branchLabels.set(token, label);
    }
    return label;
}

const COMPARISON_TYPES = new Set(["lt", "lteq", "eq", "gt", "gteq"]);

// Register a fused branch for a control form whose
// condition child is directly a comparison. Returns
// true when fusion applies, so the control emitter
// skips its test/je.
function registerBranch(token: Token, label: string, jumpWhenTrue: boolean): boolean {
    const cond = unwrapSingle(token.childs[0]);
    if (!COMPARISON_TYPES.has(cond.type)) return false;
    pendingBranches.push({ cond, label, jumpWhenTrue });
    return true;
}

// Stage 5 measured codegen: a right operand that is a
// scalar literal or a plain scalar variable needs no
// spill -- the left operand stays in rax and the
// operator takes an immediate or memory operand
// directly. The right child is then not compiled at
// all (child prelude undefined); evaluation order is
// preserved because a variable operand is read by the
// operator instruction itself, after the left operand
// has evaluated, exactly where the load would have run.
// Immediates must fit the sign-extended imm32 encoding.
type SimpleOperand =
    | { kind: "imm", value: bigint }
    | { kind: "mem", lines: Assembly, operand: string };

function unwrapSingle(token: Token): Token {
    let current = token;
    while ((current.type === "group" || current.type === "block")
        && current.childs.length === 1) {
        current = current.childs[0];
    }
    return current;
}

function simpleRightOperand(token: Token): SimpleOperand | undefined {
    // A binary operator over a stage-1 type takes the
    // spill path, where both operands are converted in
    // registers (see isNewIntType).
    if (token.childs.length === 2
        && (isNewIntType(getReturnTypeOfAWord(token.childs[0]))
            || isNewIntType(getReturnTypeOfAWord(token.childs[1])))) {
        return undefined;
    }
    const child = unwrapSingle(token.childs[1]);

    if (child.type === "literal") {
        if (child.out === "bool") {
            return { kind: "imm", value: child.txt === "true" ? 1n : 0n };
        }
        if (child.out !== "number" && child.out !== "long"
            && child.out !== "byte") {
            return undefined;
        }
        let value = parseLiteralBigInt(child.txt);
        if (child.out === "byte") value &= 255n;
        if (child.out === "long") value &= 0xffffffffn;
        const signed = value >= (1n << 63n) ? value - (1n << 64n) : value;
        if (signed < -(1n << 31n) || signed >= (1n << 31n)) return undefined;
        return { kind: "imm", value: signed };
    }

    if (child.type === "word" && child.childs.length === 0) {
        const def = getWordDefinition(child.context, child.txt);
        if (def?.type === "value" && !isPairType(def.out)) {
            const promoted = promotedRegs.get(def);
            if (promoted !== undefined) {
                return { kind: "mem", lines: [], operand: promoted };
            }
            const { lines, operand } = slotOperand(child, def, 0);
            return { kind: "mem", lines, operand };
        }
    }

    return undefined;
}

// The operand text of a simple right operand, with its
// setup lines (a captured variable's static-link walk).
function simpleOperandAsm(simple: SimpleOperand): { lines: Assembly, text: string } {
    if (simple.kind === "imm") return { lines: [], text: `${simple.value}` };
    return { lines: simple.lines, text: simple.operand };
}

// Shared shape of the binary emitters below: spill the
// left operand only when the right one is not simple,
// and skip compiling a simple right child.
function binaryShape(token: Token): {
    simple: SimpleOperand | undefined,
    childPrelude: (token: Token, childIndex: number) => Assembly | undefined,
    childEpilogue: (token: Token, childIndex: number) => Assembly,
} {
    const simple = simpleRightOperand(token);
    return {
        simple,
        childPrelude: (_token, childIndex) =>
            childIndex === 1 && simple !== undefined ? undefined : [],
        childEpilogue: (_token, childIndex) => {
            if (childIndex !== 0 || simple !== undefined) return [];
            spillDepth++;
            return ["\tpush rax\t; spill left operand"];
        },
    };
}

// x: x <commutative op> <pure complex right> on a
// promoted global: the left read and its spill are
// dead, because the register still holds x after the
// pure right side evaluates (pure means no call and no
// assignment, so nothing can rebind x in between; the
// simple-right shape is already fused in set_word).
// The operator then combines rax with the register
// directly and set_word stores rax back. This is the
// accumulator shape of every inner loop (sum: sum +
// a[i] * b[j]) without its push/pop pair.
function promotedAccumulate(token: Token,
    op: "add" | "sub" | "imul" | "and" | "or" | "xor"): string | undefined {
    if (op === "sub") return undefined;
    let parent = token.parent;
    while (parent !== undefined
        && (parent.type === "group" || parent.type === "block")
        && parent.childs.length === 1) {
        parent = parent.parent;
    }
    if (parent?.type !== "set_word" || parent.childs.length !== 1) {
        return undefined;
    }
    const def = getWordDefinition(parent.context, parent.txt);
    if (def?.type !== "value") return undefined;
    const reg = promotedRegs.get(def);
    if (reg === undefined) return undefined;
    const left = unwrapSingle(token.childs[0]);
    if (left.type !== "word" || left.childs.length !== 0
        || getWordDefinition(left.context, left.txt) !== def) {
        return undefined;
    }
    if (isNewIntType(def.out)
        || isNewIntType(getReturnTypeOfAWord(token.childs[1]))
        || getReturnTypeOfAWord(token) !== def.out
        || !isPureExpr(token.childs[1])
        || simpleRightOperand(token) !== undefined) {
        return undefined;
    }
    return reg;
}


// Commutative op with one derived-pointer access and a
// pure other operand: evaluate the pure side into rax,
// load the derived element straight into rcx and combine,
// with no left-operand spill. Both sides pure, so the
// evaluation order swap is unobservable; the pure side
// must not contain div/mod when the pointer lives in
// r8/r9, which division uses.
function derivedCombine(token: Token,
    op: "add" | "sub" | "imul" | "and" | "or" | "xor",
): { plan: DerivedPtrPlan, other: Token } | undefined {
    if (op === "sub" || compileSubtreeX86 === undefined
        || token.childs.length !== 2) return undefined;
    const resultType = getReturnTypeOfAWord(token);
    if (isNewIntType(resultType)
        || getReturnTypeOfAWord(token.childs[0]) !== resultType
        || getReturnTypeOfAWord(token.childs[1]) !== resultType) {
        return undefined;
    }
    for (const [a, b] of [[0, 1], [1, 0]] as const) {
        const access = unwrapSingle(token.childs[a]);
        const plan = derivedAccessPlans.get(access);
        if (plan === undefined) continue;
        const other = token.childs[b];
        if (!isPureExpr(other)) continue;
        const toks: Token[] = [];
        scanLoopTokens(other, toks);
        if ((plan.reg === "r8" || plan.reg === "r9")
            && toks.some(t => t.type === "div" || t.type === "mod")) {
            continue;
        }
        return { plan, other };
    }
    return undefined;
}

// The operators that share one shape: combine, mask.
function arithmeticEmitter(op: "add" | "sub" | "imul" | "and" | "or" | "xor"): X86Emitter {
    return {
        childPrelude: (token, childIndex) =>
            derivedCombine(token, op) !== undefined
                ? undefined
                : childIndex === 0 && promotedAccumulate(token, op) !== undefined
                ? undefined
                : binaryShape(token).childPrelude(token, childIndex),
        childEpilogue: (token, childIndex) =>
            derivedCombine(token, op) !== undefined
                ? []
                : childIndex === 0 && promotedAccumulate(token, op) !== undefined
                ? []
                : binaryShape(token).childEpilogue(token, childIndex),

        emit: (token, target) => {
            const derived = derivedCombine(token, op);
            if (derived !== undefined) {
                const mask = maskResultAsm(getReturnTypeOfAWord(token));
                const load = derived.plan.elem === 1
                    ? `\tmovzx ecx, BYTE PTR [${derived.plan.reg}]\t; derived pointer element`
                    : derived.plan.elem === 4
                    ? `\tmov ecx, DWORD PTR [${derived.plan.reg}]\t; derived pointer element`
                    : `\tmov rcx, QWORD PTR [${derived.plan.reg}]\t; derived pointer element`;
                return [
                    ...compileSubtreeX86!(derived.other, target),
                    load,
                    `\t${op} rax, rcx\t; derived combine, no spill`,
                    ...mask,
                ];
            }
            const accumulateReg = promotedAccumulate(token, op);
            if (accumulateReg !== undefined) {
                const mask = maskResultAsm(getReturnTypeOfAWord(token));
                return [`\t${op} rax, ${accumulateReg}\t; promoted accumulator`, ...mask];
            }
            const simple = simpleRightOperand(token);
            const mask = maskResultAsm(getReturnTypeOfAWord(token));
            if (simple !== undefined) {
                const { lines, text } = simpleOperandAsm(simple);
                const instruction = op === "imul"
                    ? `\timul rax, ${simple.kind === "imm" ? `rax, ${text}` : text}`
                    : `\t${op} rax, ${text}`;
                return [...lines, instruction, ...mask];
            }
            spillDepth--;
            const resultType = getReturnTypeOfAWord(token);
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            // Widening into the result: only a narrower
            // signed operand needs work (sign extension);
            // truncation to the result width is the mask
            // after the operation, for these operators.
            const widen = (reg: string, from: ValueType): Assembly =>
                isSignedType(from) && widthX86(from) < widthX86(resultType)
                    ? convertAsm(reg, from, resultType) : [];
            return [
                "\tmov rcx, rax",
                "\tpop rax",
                ...widen("rax", leftType),
                ...widen("rcx", rightType),
                `\t${op} rax, rcx`,
                ...mask,
            ];
        },
    };
}

// Division and modulo. Division by zero is the defined
// RISC-V rule at the result width (quotient all ones,
// remainder the dividend), matching the simulator. A
// Long result truncates a mixed Number operand modulo
// 2^32 before dividing, the declared widening rule; for
// plus/minus/mult the result mask alone is equivalent,
// for division it is not. A signed result converts both
// operands to the result type, sign-extends them to the
// qword and divides truncated toward zero with idiv
// (remainder takes the dividend's sign); the one
// overflowing quotient, INT64_MIN / -1 at 64-bit signed
// width, wraps to itself instead of trapping, as the
// simulator wraps (narrower signed widths divide in the
// qword and mask, so they cannot trap).
function divModEmitter(isMod: boolean): X86Emitter {
    return {
        childPrelude: (token, childIndex) =>
            binaryShape(token).childPrelude(token, childIndex),
        childEpilogue: (token, childIndex) =>
            binaryShape(token).childEpilogue(token, childIndex),

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            const signed = isSignedType(resultType);
            const truncate = resultType === "long"
                ? ["\tmov eax, eax\t; truncate operands to Long",
                    "\tmov ecx, ecx"]
                : [];
            const simple = simpleRightOperand(token);
            const loadDivisor: Assembly = simple !== undefined
                ? (() => {
                    const { lines, text } = simpleOperandAsm(simple);
                    return [...lines, `\tmov rcx, ${text}\t; divisor`];
                })()
                : ["\tmov rcx, rax", "\tpop rax"];
            if (simple === undefined) spillDepth--;

            if (!signed && !isNewIntType(resultType)) {
                return [
                    ...loadDivisor,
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
            }

            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const convert: Assembly = [
                ...convertAsm("rax", leftType, resultType),
                ...convertAsm("rcx", rightType, resultType),
                ...(signed ? signExtendAsm("rax", resultType) : []),
                ...(signed ? signExtendAsm("rcx", resultType) : []),
            ];
            if (!signed) {
                // 2Long: native unsigned qword division.
                return [
                    ...loadDivisor,
                    ...convert,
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
            }
            const overflowGuard: Assembly = widthX86(resultType) === 64
                ? [
                    "\tcmp rcx, -1",
                    "\tjne .Ldiv_go_@",
                    "\tmov r8, rax",
                    "\tadd r8, r8\t; zero only for 0 and INT64_MIN",
                    "\tjne .Ldiv_go_@",
                    "\txor edx, edx\t; remainder 0, quotient wraps to the dividend",
                    "\tjmp .Ldiv_done_@",
                    ".Ldiv_go_@:",
                ] : [];
            return [
                ...loadDivisor,
                ...convert,
                "\ttest rcx, rcx",
                "\tje .Ldiv_zero_@",
                ...overflowGuard,
                "\tcqo\t; sign-extend dividend into rdx:rax",
                "\tidiv rcx",
                ".Ldiv_done_@:",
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

// Comparisons. A Long operand widens the other to 32
// bit (truncation), the same rule as division;
// Byte/Bool operands already travel masked. When a
// stage-1 type takes part, both operands convert to the
// promoted type (signed wins at equal rank) and a signed
// promotion sign-extends to the qword and compares
// signed; equality is bit equality either way.
function comparisonEmitter(setcc: string, jumpTrue: string, jumpFalse: string): X86Emitter {
    const signedForms: Record<string, [string, string, string]> = {
        lt: ["setl", "jl", "jge"],
        lteq: ["setle", "jle", "jg"],
        eq: ["sete", "je", "jne"],
        gt: ["setg", "jg", "jle"],
        gteq: ["setge", "jge", "jl"],
    };
    return {
        childPrelude: (token, childIndex) =>
            binaryShape(token).childPrelude(token, childIndex),
        childEpilogue: (token, childIndex) =>
            binaryShape(token).childEpilogue(token, childIndex),

        emit: (token) => {
            const leftType = getReturnTypeOfAWord(token.childs[0]);
            const rightType = getReturnTypeOfAWord(token.childs[1]);
            const isLong = leftType === "long" || rightType === "long";
            const simple = simpleRightOperand(token);

            const pendingIndex = pendingBranches.findIndex(
                entry => entry.cond === token);
            const pending = pendingIndex >= 0
                ? pendingBranches.splice(pendingIndex, 1)[0] : undefined;

            if (isNewIntType(leftType) || isNewIntType(rightType)) {
                const promoted = promoteNumeric(leftType, rightType);
                const [sSetcc, sJumpTrue, sJumpFalse] = isSignedType(promoted)
                    ? signedForms[token.type] : [setcc, jumpTrue, jumpFalse];
                const finish = pending !== undefined
                    ? [`\t${pending.jumpWhenTrue ? sJumpTrue : sJumpFalse} ${pending.label}`]
                    : [`\t${sSetcc} al`, "\tmovzx rax, al"];
                spillDepth--;
                return [
                    "\tmov rcx, rax",
                    "\tpop rax",
                    ...convertAsm("rax", leftType, promoted),
                    ...convertAsm("rcx", rightType, promoted),
                    ...signExtendAsm("rax", promoted),
                    ...signExtendAsm("rcx", promoted),
                    "\tcmp rax, rcx",
                    ...finish,
                ];
            }

            const finish = pending !== undefined
                ? [`\t${pending.jumpWhenTrue ? jumpTrue : jumpFalse} ${pending.label}`]
                : [`\t${setcc} al`, "\tmovzx rax, al"];

            if (simple !== undefined && !isLong) {
                const { lines, text } = simpleOperandAsm(simple);
                return [
                    ...lines,
                    `\tcmp rax, ${text}`,
                    ...finish,
                ];
            }

            const truncate = isLong
                ? ["\tmov eax, eax\t; Long comparison truncates to 32 bit",
                    "\tmov ecx, ecx"]
                : [];
            const loadRight: Assembly = simple !== undefined
                ? (() => {
                    const { lines, text } = simpleOperandAsm(simple);
                    return [...lines, `\tmov rcx, ${text}`];
                })()
                : ["\tmov rcx, rax", "\tpop rax"];
            if (simple === undefined) spillDepth--;
            return [
                ...loadRight,
                ...truncate,
                "\tcmp rax, rcx",
                ...finish,
            ];
        },
    };
}

// Shifts: a count at or past the result width yields 0,
// the language rule; the hardware count masking to 6
// bits must not leak through. A signed shr is arithmetic
// (sar after sign extension); a negative count reads as
// its raw masked value, at least 128, so the unsigned
// count guard already yields 0 for it.
function shiftEmitter(op: "shl" | "shr"): X86Emitter {
    return {
        childPrelude: (token, childIndex) =>
            binaryShape(token).childPrelude(token, childIndex),
        childEpilogue: (token, childIndex) =>
            binaryShape(token).childEpilogue(token, childIndex),

        emit: (token) => {
            const resultType = getReturnTypeOfAWord(token);
            const width = widthX86(resultType);
            const mask = maskResultAsm(resultType);
            const simple = simpleRightOperand(token);
            const instruction = op === "shr" && isSignedType(resultType)
                ? "sar" : op;

            if (simple?.kind === "imm") {
                if (simple.value < 0n || simple.value >= BigInt(width)) {
                    return ["\txor eax, eax\t; shift at or past the width is 0", ...mask];
                }
                return [`\t${instruction} rax, ${simple.value}`, ...mask];
            }

            const loadCount: Assembly = simple !== undefined
                ? (() => {
                    const { lines, text } = simpleOperandAsm(simple);
                    return [...lines, `\tmov rcx, ${text}\t; shift count`];
                })()
                : ["\tmov rcx, rax", "\tpop rax"];
            if (simple === undefined) spillDepth--;
            return [
                ...loadCount,
                `\tcmp rcx, ${width}`,
                "\tjae .Lshift_zero_@",
                ...(instruction === "sar"
                    ? signExtendAsm("rax", resultType) : []),
                `\t${instruction} rax, cl`,
                "\tjmp .Lshift_end_@",
                ".Lshift_zero_@:",
                "\txor eax, eax\t; shift at or past the width is 0",
                ".Lshift_end_@:",
                ...mask,
            ];
        },
    };
}

// ---------------------------------------------------------------------------
// Program prelude, runtime, epilogue
// ---------------------------------------------------------------------------

// Program prelude: entry point and program frame.
// Heap segments are mapped lazily on first allocation. _start receives argc/argv/envp (Linux: on the
// stack at rsp; FreeBSD amd64: rdi points at the vector,
// rsi is the cleanup function); the prelude stores the
// vector address in __cazz_os_vector for lib/os.cazz
// (args/env) before pushing rbp. The FreeBSD variant
// first emits the ELF brand note (see the stage-4
// header section).
function progPreludeAsm(token: Token, target: Target): Assembly {
    osTarget = target === "freebsd" ? "freebsd" : "linux";
    usedRuntime.clear();
    romTables.length = 0;
    branchCounter = 0;
    branchLabels.clear();
    pendingBranches.length = 0;
    prepareLayouts(token);
    frameStack.push({ frame: progFrame, savedDepth: 0 });

    const brandNote: Assembly = osTarget === "freebsd" ? [
        "\t; FreeBSD ELF brand note (NT_FREEBSD_ABI_TAG),",
        "\t; shape of lib/csu/common/crtbrand.S",
        "\t.section .note.tag,\"a\",%note",
        "\t.p2align 2",
        "\t.4byte 8\t; namesz: \"FreeBSD\" plus NUL",
        "\t.4byte 4\t; descsz",
        "\t.4byte 1\t; NT_FREEBSD_ABI_TAG",
        "\t.asciz \"FreeBSD\"",
        "\t.p2align 2",
        "\t.4byte 1000000\t; __FreeBSD_version floor: 10.0",
        "",
    ] : [];

    return [
        `; Cazzillo x86-64, ${osTarget === "freebsd" ? "FreeBSD" : "Linux"}, static, no libc (stages 1-${osTarget === "freebsd" ? 4 : 3})`,
        "\t.intel_syntax noprefix",
        ...brandNote,
        "\t.text",
        "\t.globl _start",
        "_start:",
        osTarget === "freebsd"
            ? "\tmov QWORD PTR [rip + __cazz_os_vector], rdi\t; argc/argv/envp vector (FreeBSD: rdi)"
            : "\tmov QWORD PTR [rip + __cazz_os_vector], rsp\t; argc/argv/envp vector (Linux: rsp)",
        "\tpush rbp",
        "\tmov rbp, rsp",
        "\tand rsp, -16",
        `\tsub rsp, ${progFrame.size}\t; program frame`,
        "\tmov QWORD PTR [rbp - 8], rbp\t; static link: itself",
        ...(soleOwnerZeroOffsets.get(progFrame) ?? []).map(offset =>
            `\tmov QWORD PTR [rbp - ${offset}], 0\t; sole-owner slot starts empty`),
        "",
        "\t; heap segments are mapped lazily by",
        "\t; __cazz_alloc; only the global scope is set up",
        "\tlea rax, [rip + __cazz_heap_global_scope]",
        "\tmov QWORD PTR [rip + __cazz_heap_scope], rax",
        "",
        "\t; user program",
    ];
}

// Runtime routines. __cazz_write and the failure traps
// are always emitted; print/emit/alloc/join/num2str
// only when used, so a program that never prints
// carries no print code. All of them follow the same
// convention as user functions: entered with
// rsp % 16 == 8, caller-saved clobbered, rbp and the
// callee-saved registers preserved. Output errors are
// ignored (a closed stdout ends the program by SIGPIPE
// before that matters; declared limit).
function runtimeAsm(): Assembly {
    const lines: Assembly = [
        "",
        "\t; __cazz_write: rsi = address, rdx = length,",
        "\t; to stdout; __cazz_write_err: same to stderr.",
        "\t; Loops over partial writes. Clobbers rax, rdi,",
        "\t; rsi, rdx, rcx, r11, r8, r9, r10.",
        "__cazz_write:",
        "\tmov edi, 1",
        "\tjmp __cazz_write_fd",
        "__cazz_write_err:",
        "\tmov edi, 2",
        "__cazz_write_fd:",
        "\tmov r10d, edi",
        "\tmov r8, rsi",
        "\tmov r9, rdx",
        ".Lwrite_loop:",
        "\ttest r9, r9",
        "\tje .Lwrite_done",
        "\tmov rsi, r8",
        "\tmov rdx, r9",
        "\tmov edi, r10d",
        `\tmov eax, ${sysNumber("write")}`,
        "\tsyscall",
        ...(osTarget === "freebsd"
            ? ["\tjc .Lwrite_done\t; FreeBSD: carry set on error"]
            : []),
        "\ttest rax, rax",
        "\tjle .Lwrite_done",
        "\tadd r8, rax",
        "\tsub r9, rax",
        "\tjmp .Lwrite_loop",
        ".Lwrite_done:",
        "\tret",
        "",
        "\t; Failure traps: message on stderr, exit 1.",
        "__cazz_arena_fail:",
        "\tlea rsi, [rip + __cazz_arena_msg]",
        "\tmov edx, OFFSET __cazz_arena_msg_len",
        "\tjmp __cazz_fail_msg",
        "__cazz_bounds_fail:",
        "\tlea rsi, [rip + __cazz_bounds_msg]",
        "\tmov edx, OFFSET __cazz_bounds_msg_len",
        "\tjmp __cazz_fail_msg",
        "__cazz_lowaddr_fail:",
        "\tlea rsi, [rip + __cazz_lowaddr_msg]",
        "\tmov edx, OFFSET __cazz_lowaddr_msg_len",
        "__cazz_fail_msg:",
        "\tcall __cazz_write_err",
        "\tmov edi, 1",
        `\tmov eax, ${sysNumber("exit")}`,
        "\tsyscall",
    ];

    if (usedRuntime.has("alloc") || usedRuntime.has("join")
        || usedRuntime.has("num2str") || usedRuntime.has("snum2str")
        || usedRuntime.has("bool2str")) {
        lines.push(
            "",
            "\t; Heap segments: best-fit free list, address-",
            "\t; ordered coalescing within a segment, scope",
            "\t; release. Segment descriptor at the segment",
            "\t; base: +0 next segment, +8 size, +16 live",
            "\t; bytes, +24 flags (1 = dedicated exact-size",
            "\t; segment), usable space from +64 as one free",
            "\t; block. Block: +0 total size, +8 link, +16",
            "\t; owner scope, +24 segment, payload at +32,",
            "\t; 16-aligned. __cazz_alloc: rdi = byte count,",
            "\t; rax = payload, zero-filled, registered in",
            "\t; the current scope.",
            "__cazz_alloc:",
            "\tpush rbx",
            "\tpush r12",
            "\tpush r13",
            "\tpush r14",
            "\tpush r15",
            "\tmov rax, rdi",
            "\tadd rax, 15",
            "\tjc __cazz_arena_fail",
            "\tand rax, -16",
            "\tcmp rax, 16",
            "\tjae .Lalloc_size_ok",
            "\tmov eax, 16",
            ".Lalloc_size_ok:",
            "\tadd rax, 32\t; header",
            "\tjc __cazz_arena_fail",
            "\tmov rbx, rax\t; total block size",
            ".Lalloc_scan_init:",
            "\txor r12d, r12d\t; best block",
            "\txor r13d, r13d\t; best previous",
            "\tmov r14, QWORD PTR [rip + __cazz_heap_free]",
            "\txor r15d, r15d\t; previous",
            "\tmov r8, -1\t; best size",
            ".Lalloc_scan:",
            "\ttest r14, r14",
            "\tje .Lalloc_chosen",
            "\tmov rax, QWORD PTR [r14]\t; block size",
            "\tcmp rax, rbx",
            "\tjb .Lalloc_next",
            "\tcmp rax, r8",
            "\tjae .Lalloc_next",
            "\tmov r8, rax",
            "\tmov r12, r14",
            "\tmov r13, r15",
            "\tcmp rax, rbx",
            "\tje .Lalloc_chosen\t; exact fit cannot improve",
            ".Lalloc_next:",
            "\tmov r15, r14",
            "\tmov r14, QWORD PTR [r14 + 8]",
            "\tjmp .Lalloc_scan",
            ".Lalloc_chosen:",
            "\ttest r12, r12",
            "\tjne .Lalloc_have_block",
            "\t; No free block fits: map a new segment.",
            "\t; r14 = exact need page-rounded, r15 = size",
            "\t; tried, r13 = dedicated flag.",
            `\tlea r14, [rbx + ${HEAP_SEGMENT_HEADER}]`,
            "\tadd r14, 4095",
            "\tjc __cazz_arena_fail",
            "\tand r14, -4096",
            "\tmov r15, QWORD PTR [rip + __cazz_heap_capacity]",
            `\tcmp r15, ${HEAP_SEGMENT_INITIAL}`,
            "\tjae .Lgrow_cap_ok",
            `\tmov r15, ${HEAP_SEGMENT_INITIAL}`,
            ".Lgrow_cap_ok:",
            `\tcmp r15, ${HEAP_SEGMENT_MAX}`,
            "\tjbe .Lgrow_size_ok",
            `\tmov r15, ${HEAP_SEGMENT_MAX}`,
            ".Lgrow_size_ok:",
            "\txor r13d, r13d",
            "\tcmp r15, r14",
            "\tjae .Lgrow_try",
            "\tmov r15, r14\t; dedicated exact-size segment",
            "\tmov r13d, 1",
            ".Lgrow_try:",
            "\txor edi, edi\t; mmap(NULL, size, PROT_READ|WRITE,",
            "\tmov rsi, r15\t; MAP_PRIVATE|ANONYMOUS, -1, 0)",
            "\tmov edx, 3",
            osTarget === "freebsd"
                ? `\tmov r10d, ${mmapFlags()}\t; MAP_PRIVATE|MAP_ANON`
                : `\tmov r10d, ${mmapFlags()}`,
            "\tmov r8, -1",
            "\txor r9d, r9d",
            `\tmov eax, ${sysNumber("mmap")}`,
            "\tsyscall",
            ...(osTarget === "freebsd"
                ? ["\tjc .Lgrow_fail\t; FreeBSD: carry set"]
                : ["\ttest rax, rax",
                   "\tjs .Lgrow_fail\t; Linux: -errno"]),
            "\t; rax = segment base: descriptor, then the",
            "\t; usable rest as one free block.",
            "\tmov rcx, QWORD PTR [rip + __cazz_heap_segments]",
            "\tmov QWORD PTR [rax], rcx",
            "\tmov QWORD PTR [rax + 8], r15",
            "\tmov QWORD PTR [rax + 16], 0\t; live bytes",
            "\tmov QWORD PTR [rax + 24], r13\t; flags",
            "\tmov QWORD PTR [rip + __cazz_heap_segments], rax",
            "\tadd QWORD PTR [rip + __cazz_heap_capacity], r15",
            "\tmov rcx, QWORD PTR [rip + __cazz_heap_capacity]",
            "\tcmp rcx, QWORD PTR [rip + __cazz_heap_peak]",
            "\tjbe .Lgrow_peak_ok",
            "\tmov QWORD PTR [rip + __cazz_heap_peak], rcx",
            ".Lgrow_peak_ok:",
            `\tlea rdi, [rax + ${HEAP_SEGMENT_HEADER}]`,
            `\tlea rcx, [r15 - ${HEAP_SEGMENT_HEADER}]`,
            "\tmov QWORD PTR [rdi], rcx\t; free block size",
            "\tmov QWORD PTR [rdi + 16], 0\t; no owner",
            "\tmov QWORD PTR [rdi + 24], rax\t; segment",
            "\tcall __cazz_heap_insert_free",
            "\tjmp .Lalloc_scan_init",
            ".Lgrow_fail:",
            "\tcmp r15, r14",
            "\tje __cazz_arena_fail\t; exact need refused",
            "\tshr r15, 1\t; retry halving toward the need",
            "\tcmp r15, r14",
            "\tjae .Lgrow_try",
            "\tmov r15, r14",
            "\tjmp .Lgrow_try",
            ".Lalloc_have_block:",
            "\tmov rax, QWORD PTR [r12]\t; chosen size",
            "\tmov rcx, rax",
            "\tsub rcx, rbx\t; remainder",
            "\tcmp rcx, 32",
            "\tjb .Lalloc_consume",
            "\tlea rdx, [r12 + rbx]\t; remainder block",
            "\tmov QWORD PTR [rdx], rcx",
            "\tmov rax, QWORD PTR [r12 + 8]",
            "\tmov QWORD PTR [rdx + 8], rax",
            "\tmov QWORD PTR [rdx + 16], 0",
            "\tmov rax, QWORD PTR [r12 + 24]",
            "\tmov QWORD PTR [rdx + 24], rax\t; same segment",
            "\ttest r13, r13",
            "\tje .Lalloc_split_head",
            "\tmov QWORD PTR [r13 + 8], rdx",
            "\tjmp .Lalloc_split_done",
            ".Lalloc_split_head:",
            "\tmov QWORD PTR [rip + __cazz_heap_free], rdx",
            ".Lalloc_split_done:",
            "\tmov QWORD PTR [r12], rbx",
            "\tmov rax, QWORD PTR [r12 + 24]",
            "\tadd QWORD PTR [rax + 16], rbx\t; segment live",
            "\tjmp .Lalloc_have",
            ".Lalloc_consume:",
            "\tmov rax, QWORD PTR [r12 + 8]",
            "\ttest r13, r13",
            "\tje .Lalloc_consume_head",
            "\tmov QWORD PTR [r13 + 8], rax",
            "\tjmp .Lalloc_consume_done",
            ".Lalloc_consume_head:",
            "\tmov QWORD PTR [rip + __cazz_heap_free], rax",
            ".Lalloc_consume_done:",
            "\tmov rax, QWORD PTR [r12]\t; whole block is live",
            "\tmov rcx, QWORD PTR [r12 + 24]",
            "\tadd QWORD PTR [rcx + 16], rax",
            ".Lalloc_have:",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_scope]",
            "\tmov QWORD PTR [r12 + 16], rax\t; owner scope",
            "\tmov rcx, QWORD PTR [rax + 8]",
            "\tmov QWORD PTR [r12 + 8], rcx\t; scope list link",
            "\tmov QWORD PTR [rax + 8], r12",
            "\tlea rdi, [r12 + 32]\t; zero the payload",
            "\tmov rcx, QWORD PTR [r12]",
            "\tsub rcx, 32",
            "\txor eax, eax",
            "\trep stosb",
            "\tlea rax, [r12 + 32]",
            "\tpop r15",
            "\tpop r14",
            "\tpop r13",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
            "",
            "\t; __cazz_heap_free_block: rdi = block. Charge",
            "\t; the segment live counter, then insert.",
            "\t; Preserves callee-saved registers.",
            "__cazz_heap_free_block:",
            "\tmov QWORD PTR [rdi + 16], 0\t; no owner",
            "\tmov rax, QWORD PTR [rdi + 24]\t; segment",
            "\ttest rax, rax",
            "\tje __cazz_heap_insert_free",
            "\tmov rcx, QWORD PTR [rdi]",
            "\tsub QWORD PTR [rax + 16], rcx\t; segment live",
            "\t; __cazz_heap_insert_free: rdi = free block.",
            "\t; Insert address-ordered, coalesce neighbours",
            "\t; of the same segment only. Clobbers rax,",
            "\t; rcx, rdx; preserves callee-saved registers.",
            "__cazz_heap_insert_free:",
            "\txor ecx, ecx\t; previous",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_free]",
            ".Lfree_scan:",
            "\ttest rax, rax",
            "\tje .Lfree_insert",
            "\tcmp rax, rdi",
            "\tjae .Lfree_insert",
            "\tmov rcx, rax",
            "\tmov rax, QWORD PTR [rax + 8]",
            "\tjmp .Lfree_scan",
            ".Lfree_insert:",
            "\tmov QWORD PTR [rdi + 8], rax",
            "\ttest rax, rax",
            "\tje .Lfree_prev",
            "\tmov rdx, QWORD PTR [rdi + 24]",
            "\tcmp rdx, QWORD PTR [rax + 24]",
            "\tjne .Lfree_prev\t; never merge across segments",
            "\tmov rdx, rdi",
            "\tadd rdx, QWORD PTR [rdi]",
            "\tcmp rdx, rax",
            "\tjne .Lfree_prev",
            "\tmov rdx, QWORD PTR [rax]\t; merge next",
            "\tadd QWORD PTR [rdi], rdx",
            "\tmov rdx, QWORD PTR [rax + 8]",
            "\tmov QWORD PTR [rdi + 8], rdx",
            ".Lfree_prev:",
            "\ttest rcx, rcx",
            "\tje .Lfree_head",
            "\tmov rdx, QWORD PTR [rcx + 24]",
            "\tcmp rdx, QWORD PTR [rdi + 24]",
            "\tjne .Lfree_link_prev",
            "\tmov rdx, rcx",
            "\tadd rdx, QWORD PTR [rcx]",
            "\tcmp rdx, rdi",
            "\tjne .Lfree_link_prev",
            "\tmov rdx, QWORD PTR [rdi]\t; merge into previous",
            "\tadd QWORD PTR [rcx], rdx",
            "\tmov rdx, QWORD PTR [rdi + 8]",
            "\tmov QWORD PTR [rcx + 8], rdx",
            "\tret",
            ".Lfree_link_prev:",
            "\tmov QWORD PTR [rcx + 8], rdi",
            "\tret",
            ".Lfree_head:",
            "\tmov QWORD PTR [rip + __cazz_heap_free], rdi",
            "\tret",
            "",
            "\t; __cazz_heap_trim: return empty segments to",
            "\t; the operating system, with hysteresis.",
            "\t; Dedicated segments return as soon as they",
            "\t; empty; ordinary empty segments return",
            "\t; smallest first only while the retained empty",
            "\t; space exceeds max(initial segment, half the",
            "\t; peak capacity), keeping the largest empty",
            "\t; segment as cache. Called at scope exit and",
            "\t; tail-recycle, when blocks free in mass.",
            "\t; Preserves callee-saved registers.",
            "__cazz_heap_trim:",
            "\tpush rbx",
            "\tpush r12",
            "\tpush r13",
            "\tpush r14",
            "\tpush r15",
            ".Ltrim_loop:",
            "\tmov r12, QWORD PTR [rip + __cazz_heap_segments]",
            ".Ltrim_ded_scan:",
            "\ttest r12, r12",
            "\tje .Ltrim_quota",
            "\tcmp QWORD PTR [r12 + 16], 0",
            "\tjne .Ltrim_ded_next",
            "\ttest QWORD PTR [r12 + 24], 1",
            "\tjne .Ltrim_ded_found",
            ".Ltrim_ded_next:",
            "\tmov r12, QWORD PTR [r12]",
            "\tjmp .Ltrim_ded_scan",
            ".Ltrim_ded_found:",
            "\tcall .Ltrim_return",
            "\tjmp .Ltrim_loop",
            ".Ltrim_quota:",
            "\txor r13d, r13d\t; empty bytes retained",
            "\txor r14d, r14d\t; empty segment count",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_segments]",
            ".Ltrim_count_scan:",
            "\ttest rax, rax",
            "\tje .Ltrim_count_done",
            "\tcmp QWORD PTR [rax + 16], 0",
            "\tjne .Ltrim_count_next",
            "\tadd r13, QWORD PTR [rax + 8]",
            "\tinc r14",
            ".Ltrim_count_next:",
            "\tmov rax, QWORD PTR [rax]",
            "\tjmp .Ltrim_count_scan",
            ".Ltrim_count_done:",
            "\tmov rbx, QWORD PTR [rip + __cazz_heap_peak]",
            "\tshr rbx, 1",
            `\tcmp rbx, ${HEAP_SEGMENT_INITIAL}`,
            "\tjae .Ltrim_quota_ok",
            `\tmov rbx, ${HEAP_SEGMENT_INITIAL}`,
            ".Ltrim_quota_ok:",
            "\tcmp r13, rbx",
            "\tjbe .Ltrim_done",
            "\tcmp r14, 1",
            "\tjbe .Ltrim_done\t; keep the largest as cache",
            "\txor r12d, r12d\t; smallest empty segment",
            "\tmov r15, -1\t; its size",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_segments]",
            ".Ltrim_small_scan:",
            "\ttest rax, rax",
            "\tje .Ltrim_small_done",
            "\tcmp QWORD PTR [rax + 16], 0",
            "\tjne .Ltrim_small_next",
            "\tcmp QWORD PTR [rax + 8], r15",
            "\tjae .Ltrim_small_next",
            "\tmov r15, QWORD PTR [rax + 8]",
            "\tmov r12, rax",
            ".Ltrim_small_next:",
            "\tmov rax, QWORD PTR [rax]",
            "\tjmp .Ltrim_small_scan",
            ".Ltrim_small_done:",
            "\tcall .Ltrim_return",
            "\tjmp .Ltrim_loop",
            ".Ltrim_done:",
            "\tpop r15",
            "\tpop r14",
            "\tpop r13",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
            "\t; Return segment r12: unlink its free block",
            "\t; and the segment, munmap it whole. The free",
            "\t; block of an empty segment is the whole",
            "\t; usable space, coalesced back together.",
            ".Ltrim_return:",
            "\txor ecx, ecx\t; previous free block",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_free]",
            ".Ltrim_free_scan:",
            "\ttest rax, rax",
            "\tje .Ltrim_seg_unlink",
            "\tcmp QWORD PTR [rax + 24], r12",
            "\tje .Ltrim_free_found",
            "\tmov rcx, rax",
            "\tmov rax, QWORD PTR [rax + 8]",
            "\tjmp .Ltrim_free_scan",
            ".Ltrim_free_found:",
            "\tmov rdx, QWORD PTR [rax + 8]",
            "\ttest rcx, rcx",
            "\tje .Ltrim_free_head",
            "\tmov QWORD PTR [rcx + 8], rdx",
            "\tjmp .Ltrim_seg_unlink",
            ".Ltrim_free_head:",
            "\tmov QWORD PTR [rip + __cazz_heap_free], rdx",
            ".Ltrim_seg_unlink:",
            "\txor ecx, ecx\t; previous segment",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_segments]",
            ".Ltrim_seg_scan:",
            "\tcmp rax, r12",
            "\tje .Ltrim_seg_found",
            "\tmov rcx, rax",
            "\tmov rax, QWORD PTR [rax]",
            "\tjmp .Ltrim_seg_scan",
            ".Ltrim_seg_found:",
            "\tmov rdx, QWORD PTR [r12]",
            "\ttest rcx, rcx",
            "\tje .Ltrim_seg_head",
            "\tmov QWORD PTR [rcx], rdx",
            "\tjmp .Ltrim_munmap",
            ".Ltrim_seg_head:",
            "\tmov QWORD PTR [rip + __cazz_heap_segments], rdx",
            ".Ltrim_munmap:",
            "\tmov rsi, QWORD PTR [r12 + 8]",
            "\tsub QWORD PTR [rip + __cazz_heap_capacity], rsi",
            "\tmov rdi, r12",
            `\tmov eax, ${sysNumber("munmap")}`,
            "\tsyscall",
            "\tret",
            "",
            "\t; Scope enter: r10 = record in the frame.",
            "\t; Clobbers rax only, argument registers survive.",
            "__cazz_heap_scope_enter:",
            "\tmov rax, QWORD PTR [rip + __cazz_heap_scope]",
            "\tmov QWORD PTR [r10], rax\t; previous scope",
            "\tmov QWORD PTR [r10 + 8], 0\t; allocation list",
            "\tmov QWORD PTR [rip + __cazz_heap_scope], r10",
            "\tret",
            "",
            "\t; Scope exit: rdi = record, rsi = returned",
            "\t; payload or 0. Returned block moves to the",
            "\t; caller scope; every other block is freed.",
            "__cazz_heap_scope_exit:",
            "\tpush rbx",
            "\tpush r12",
            "\tpush r13",
            "\tmov rbx, rdi",
            "\tmov r12, rsi",
            "\tmov rax, QWORD PTR [rbx]",
            "\tmov QWORD PTR [rip + __cazz_heap_scope], rax",
            "\tmov r13, QWORD PTR [rbx + 8]",
            ".Lscope_exit_loop:",
            "\ttest r13, r13",
            "\tje .Lscope_exit_done",
            "\tmov rax, QWORD PTR [r13 + 8]\t; next, saved first",
            "\tpush rax",
            "\tlea rax, [r13 + 32]",
            "\tcmp rax, r12",
            "\tjne .Lscope_exit_free",
            "\tmov rax, QWORD PTR [rbx]\t; caller scope",
            "\tmov QWORD PTR [r13 + 16], rax",
            "\tmov rcx, QWORD PTR [rax + 8]",
            "\tmov QWORD PTR [r13 + 8], rcx",
            "\tmov QWORD PTR [rax + 8], r13",
            "\txor r12d, r12d\t; transfer once only",
            "\tjmp .Lscope_exit_next",
            ".Lscope_exit_free:",
            "\tmov rdi, r13",
            "\tcall __cazz_heap_free_block",
            ".Lscope_exit_next:",
            "\tpop r13",
            "\tjmp .Lscope_exit_loop",
            ".Lscope_exit_done:",
            "\tcall __cazz_heap_trim",
            "\tpop r13",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
            "",
            "\t; Scope recycle (tail recursion): rdi =",
            "\t; record, rsi = array of argument payloads",
            "\t; to keep, rdx = count. The scope stays",
            "\t; current and is reused by the next",
            "\t; iteration: argument blocks stay in it,",
            "\t; every other block is freed. Preserves",
            "\t; callee-saved registers.",
            "__cazz_heap_scope_recycle:",
            "\tpush rbx",
            "\tpush r12",
            "\tpush r13",
            "\tpush r14",
            "\tpush r15",
            "\tmov rbx, rdi\t; scope record",
            "\tmov r12, rsi\t; keep array",
            "\tmov r13, rdx\t; keep count",
            "\tmov r14, QWORD PTR [rbx + 8]\t; block list",
            "\txor r15d, r15d\t; previous kept block",
            ".Lscope_recycle_loop:",
            "\ttest r14, r14",
            "\tje .Lscope_recycle_done",
            "\tmov rax, QWORD PTR [r14 + 8]\t; next, saved first",
            "\tpush rax",
            "\tlea rax, [r14 + 32]\t; payload",
            "\txor ecx, ecx",
            ".Lscope_recycle_scan:",
            "\tcmp rcx, r13",
            "\tjae .Lscope_recycle_free",
            "\tcmp rax, QWORD PTR [r12 + rcx * 8]",
            "\tje .Lscope_recycle_keep",
            "\tinc rcx",
            "\tjmp .Lscope_recycle_scan",
            ".Lscope_recycle_keep:",
            "\ttest r15, r15",
            "\tjne .Lscope_recycle_link",
            "\tmov QWORD PTR [rbx + 8], r14\t; first kept is head",
            "\tjmp .Lscope_recycle_kept",
            ".Lscope_recycle_link:",
            "\tmov QWORD PTR [r15 + 8], r14",
            ".Lscope_recycle_kept:",
            "\tmov r15, r14",
            "\tjmp .Lscope_recycle_next",
            ".Lscope_recycle_free:",
            "\tmov rdi, r14",
            "\tcall __cazz_heap_free_block",
            ".Lscope_recycle_next:",
            "\tpop r14",
            "\tjmp .Lscope_recycle_loop",
            ".Lscope_recycle_done:",
            "\ttest r15, r15",
            "\tjne .Lscope_recycle_tail",
            "\tmov QWORD PTR [rbx + 8], 0",
            "\tjmp .Lscope_recycle_ret",
            ".Lscope_recycle_tail:",
            "\tmov QWORD PTR [r15 + 8], 0",
            ".Lscope_recycle_ret:",
            "\tcall __cazz_heap_trim",
            "\tpop r15",
            "\tpop r14",
            "\tpop r13",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
            "",
            "\t; Escape: rdi = payload that outlives this",
            "\t; activation. Moves its block to the global",
            "\t; scope. Non-heap pointers are ignored.",
            "\t; Preserves rax, rcx, rdx, rsi, rdi, r8-r10.",
            "__cazz_heap_escape:",
            "\tpush rax",
            "\tpush rcx",
            "\tpush rdx",
            "\tpush rsi",
            "\tpush rdi",
            "\tpush r8",
            "\tpush r9",
            "\tpush r10",
            "\tcmp rdi, 32",
            "\tjb .Lescape_done\t; null or low pointer",
            "\ttest rdi, 15",
            "\tjne .Lescape_done\t; payloads are 16-aligned",
            "\tlea rax, [rdi - 32]\t; block",
            "\tmov r8, QWORD PTR [rip + __cazz_heap_segments]",
            ".Lescape_seg_scan:",
            "\ttest r8, r8",
            "\tje .Lescape_done\t; no segment owns it",
            `\tlea rcx, [r8 + ${HEAP_SEGMENT_HEADER}]`,
            "\tcmp rax, rcx",
            "\tjb .Lescape_seg_next",
            "\tmov rcx, r8",
            "\tadd rcx, QWORD PTR [r8 + 8]\t; segment end",
            "\tcmp rdi, rcx",
            "\tjae .Lescape_seg_next",
            "\tcmp QWORD PTR [rax + 24], r8",
            "\tjne .Lescape_done\t; inside, but not a block",
            "\tjmp .Lescape_found",
            ".Lescape_seg_next:",
            "\tmov r8, QWORD PTR [r8]",
            "\tjmp .Lescape_seg_scan",
            ".Lescape_found:",
            "\tmov rcx, QWORD PTR [rax + 16]\t; owner",
            "\ttest rcx, rcx",
            "\tje .Lescape_done",
            "\tlea rdx, [rip + __cazz_heap_global_scope]",
            "\tcmp rcx, rdx",
            "\tje .Lescape_done",
            "\txor esi, esi\t; previous in owner list",
            "\tmov r8, QWORD PTR [rcx + 8]",
            ".Lescape_scan:",
            "\ttest r8, r8",
            "\tje .Lescape_done",
            "\tcmp r8, rax",
            "\tje .Lescape_unlink",
            "\tmov rsi, r8",
            "\tmov r8, QWORD PTR [r8 + 8]",
            "\tjmp .Lescape_scan",
            ".Lescape_unlink:",
            "\tmov r9, QWORD PTR [rax + 8]",
            "\ttest rsi, rsi",
            "\tje .Lescape_head",
            "\tmov QWORD PTR [rsi + 8], r9",
            "\tjmp .Lescape_insert",
            ".Lescape_head:",
            "\tmov QWORD PTR [rcx + 8], r9",
            ".Lescape_insert:",
            "\tmov QWORD PTR [rax + 16], rdx",
            "\tmov r9, QWORD PTR [rdx + 8]",
            "\tmov QWORD PTR [rax + 8], r9",
            "\tmov QWORD PTR [rdx + 8], rax",
            ".Lescape_done:",
            "\tpop r10",
            "\tpop r9",
            "\tpop r8",
            "\tpop rdi",
            "\tpop rsi",
            "\tpop rdx",
            "\tpop rcx",
            "\tpop rax",
            "\tret",
            "",
            "\t; Release: rdi = payload a sole-owner slot",
            "\t; no longer references. Same validation as",
            "\t; escape (a real heap block, owned), then",
            "\t; unlink from the owner scope and free it.",
            "\t; Non-heap, static and already-free payloads",
            "\t; are ignored. Preserves rax, rcx, rdx, rsi,",
            "\t; rdi, r8-r10.",
            "__cazz_heap_release:",
            "\tpush rax",
            "\tpush rcx",
            "\tpush rdx",
            "\tpush rsi",
            "\tpush rdi",
            "\tpush r8",
            "\tpush r9",
            "\tpush r10",
            "\tcmp rdi, 32",
            "\tjb .Lrelease_done\t; null or low pointer",
            "\ttest rdi, 15",
            "\tjne .Lrelease_done\t; payloads are 16-aligned",
            "\tlea rax, [rdi - 32]\t; block",
            "\tmov r8, QWORD PTR [rip + __cazz_heap_segments]",
            ".Lrelease_seg_scan:",
            "\ttest r8, r8",
            "\tje .Lrelease_done\t; no segment owns it",
            `\tlea rcx, [r8 + ${HEAP_SEGMENT_HEADER}]`,
            "\tcmp rax, rcx",
            "\tjb .Lrelease_seg_next",
            "\tmov rcx, r8",
            "\tadd rcx, QWORD PTR [r8 + 8]\t; segment end",
            "\tcmp rdi, rcx",
            "\tjae .Lrelease_seg_next",
            "\tcmp QWORD PTR [rax + 24], r8",
            "\tjne .Lrelease_done\t; inside, but not a block",
            "\tjmp .Lrelease_found",
            ".Lrelease_seg_next:",
            "\tmov r8, QWORD PTR [r8]",
            "\tjmp .Lrelease_seg_scan",
            ".Lrelease_found:",
            "\tmov rcx, QWORD PTR [rax + 16]\t; owner",
            "\ttest rcx, rcx",
            "\tje .Lrelease_done\t; already free",
            "\txor esi, esi\t; previous in owner list",
            "\tmov r8, QWORD PTR [rcx + 8]",
            ".Lrelease_scan:",
            "\ttest r8, r8",
            "\tje .Lrelease_done",
            "\tcmp r8, rax",
            "\tje .Lrelease_unlink",
            "\tmov rsi, r8",
            "\tmov r8, QWORD PTR [r8 + 8]",
            "\tjmp .Lrelease_scan",
            ".Lrelease_unlink:",
            "\tmov r9, QWORD PTR [rax + 8]",
            "\ttest rsi, rsi",
            "\tje .Lrelease_head",
            "\tmov QWORD PTR [rsi + 8], r9",
            "\tjmp .Lrelease_free",
            ".Lrelease_head:",
            "\tmov QWORD PTR [rcx + 8], r9",
            ".Lrelease_free:",
            "\tmov rdi, rax",
            "\tcall __cazz_heap_free_block",
            ".Lrelease_done:",
            "\tpop r10",
            "\tpop r9",
            "\tpop r8",
            "\tpop rdi",
            "\tpop rsi",
            "\tpop rdx",
            "\tpop rcx",
            "\tpop rax",
            "\tret",
            "",
            "\t; __cazz_memcpy: rdi = destination, rsi =",
            "\t; source, rdx = length; returns destination.",
            "__cazz_memcpy:",
            "\tmov rax, rdi",
            "\tmov rcx, rdx",
            "\trep movsb",
            "\tret",
        );
    }

    if (usedRuntime.has("join")) {
        lines.push(
            "",
            "\t; __cazz_str_join: rdi/rsi and rdx/rcx are the",
            "\t; two string pairs; returns a fresh arena",
            "\t; string in rax/rdx. Always copies.",
            "__cazz_str_join:",
            "\tpush rbx",
            "\tpush r12",
            "\tpush r13",
            "\tpush r14",
            "\tpush r15",
            "\tmov rbx, rdi",
            "\tmov r12, rsi",
            "\tmov r13, rdx",
            "\tmov r14, rcx",
            "\tlea rdi, [r12 + r14]",
            "\tcmp rdi, r12",
            "\tjb __cazz_arena_fail",
            "\tcall __cazz_alloc",
            "\tmov r15, rax",
            "\tmov rdi, rax",
            "\tmov rsi, rbx",
            "\tmov rdx, r12",
            "\tcall __cazz_memcpy",
            "\tlea rdi, [r15 + r12]",
            "\tmov rsi, r13",
            "\tmov rdx, r14",
            "\tcall __cazz_memcpy",
            "\tmov rax, r15",
            "\tlea rdx, [r12 + r14]",
            "\tpop r15",
            "\tpop r14",
            "\tpop r13",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
        );
    }

    if (usedRuntime.has("num2str")) {
        lines.push(
            "",
            "\t; __cazz_num_to_str: rax = unsigned value,",
            "\t; returns its decimal string in rax/rdx,",
            "\t; copied into the arena.",
            "__cazz_num_to_str:",
            "\tpush rbx",
            "\tpush r12",
            "\tsub rsp, 40",
            "\tlea r12, [rsp + 40]",
            "\tmov ecx, 10",
            ".Lnum2str_digit:",
            "\txor edx, edx",
            "\tdiv rcx",
            "\tadd dl, 48\t; '0'",
            "\tdec r12",
            "\tmov BYTE PTR [r12], dl",
            "\ttest rax, rax",
            "\tjne .Lnum2str_digit",
            "\tlea rbx, [rsp + 40]",
            "\tsub rbx, r12\t; length",
            "\tmov rdi, rbx",
            "\tcall __cazz_alloc",
            "\tmov rdi, rax",
            "\tmov rsi, r12",
            "\tmov rdx, rbx",
            "\tcall __cazz_memcpy",
            "\tmov rdx, rbx",
            "\tadd rsp, 40",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
        );
    }

    if (usedRuntime.has("snum2str")) {
        lines.push(
            "",
            "\t; __cazz_snum_to_str: rax = signed value,",
            "\t; returns its decimal string in rax/rdx,",
            "\t; copied into the arena. INT64_MIN negates",
            "\t; to itself, the exact unsigned magnitude.",
            "__cazz_snum_to_str:",
            "\tpush rbx",
            "\tpush r12",
            "\tpush r13",
            "\tsub rsp, 40",
            "\tlea r12, [rsp + 40]",
            "\txor r13d, r13d\t; negative flag",
            "\ttest rax, rax",
            "\tjns .Lsnum2str_digits",
            "\tneg rax",
            "\tmov r13d, 1",
            ".Lsnum2str_digits:",
            "\tmov ecx, 10",
            ".Lsnum2str_digit:",
            "\txor edx, edx",
            "\tdiv rcx",
            "\tadd dl, 48\t; '0'",
            "\tdec r12",
            "\tmov BYTE PTR [r12], dl",
            "\ttest rax, rax",
            "\tjne .Lsnum2str_digit",
            "\ttest r13d, r13d",
            "\tje .Lsnum2str_copy",
            "\tdec r12",
            "\tmov BYTE PTR [r12], 45\t; '-'",
            ".Lsnum2str_copy:",
            "\tlea rbx, [rsp + 40]",
            "\tsub rbx, r12\t; length",
            "\tmov rdi, rbx",
            "\tcall __cazz_alloc",
            "\tmov rdi, rax",
            "\tmov rsi, r12",
            "\tmov rdx, rbx",
            "\tcall __cazz_memcpy",
            "\tmov rdx, rbx",
            "\tadd rsp, 40",
            "\tpop r13",
            "\tpop r12",
            "\tpop rbx",
            "\tret",
        );
    }

    if (usedRuntime.has("bool2str")) {
        lines.push(
            "",
            "\t; __cazz_bool_to_str: rax = bool, returns the",
            "\t; one-character string Y or N in rax/rdx.",
            "__cazz_bool_to_str:",
            "\tpush rbx",
            "\tmov ebx, eax",
            "\tmov edi, 1",
            "\tcall __cazz_alloc",
            "\ttest ebx, ebx",
            "\tmov BYTE PTR [rax], 78\t; 'N'",
            "\tje .Lbool2str_done",
            "\tmov BYTE PTR [rax], 89\t; 'Y'",
            ".Lbool2str_done:",
            "\tmov edx, 1",
            "\tpop rbx",
            "\tret",
        );
    }

    if (usedRuntime.has("print")) {
        lines.push(...printRuntimeAsm());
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

// The recursive print runtime. __cazz_print_value:
// rdi = static print descriptor (kind byte, see
// printKindOf in ast.ts), rsi = value or address,
// rdx = pair length, rcx = mode (0/1 compact prin with
// or without struct labels, 2/3 vertical print), r8 =
// indent level. The formatting is simFormatPrintValue
// in sim.ts, the shared semantics: a struct is
// [X 1 Y 2] compact and labelled field lines vertical,
// an array of structs is [[X 1] [X 3]] compact and
// blank-line separated blocks vertical, nested fields
// indent two spaces per level, labels uppercase.
// Descriptor layout on x86 (ast.ts): array is
// .byte 5,elemSize,flags then .quad elemDescriptor
// (flags bit 0: element composite, bit 1: element is
// a struct); struct is .byte 6, .quad fieldCount, then
// per field .quad label, labelLength, byteOffset,
// fieldDescriptor. Callee-saved registers hold the
// descriptor (rbx), value (r12), length (r13), mode
// (r14) and indent (r15) across the recursion; loop
// state lives in the stack frame.
function printRuntimeAsm(): Assembly {
    const writeConst = (label: string, length: number): Assembly => [
        `\tlea rsi, [rip + ${label}]`,
        `\tmov edx, ${length}`,
        "\tcall __cazz_write",
    ];

    // Load the aggregate value at [rcx] into rsi at its
    // storage width, through the shared subroutine
    // below: kinds 0/1/9 (Byte/Bool/SByte) are packed
    // bytes, 3/11 (Long/SLong) packed dwords,
    // everything else a qword (pair length follows at
    // [rcx + 8], read by the caller). Leaves eax
    // holding the kind, rdx zeroed, rcx preserved.
    const loadStoredValue: Assembly = ["\tcall __cazz_print_load"];

    return [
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
        "\t; __cazz_print_load: rdi = descriptor, rcx =",
        "\t; aggregate slot; rsi = value at storage width",
        "\t; (packed byte/dword/qword), eax = kind,",
        "\t; rdx = 0, rcx preserved.",
        "__cazz_print_load:",
        "\tmovzx eax, BYTE PTR [rdi]",
        "\tcmp eax, 0\t; byte",
        "\tje .Lpv_load_byte",
        "\tcmp eax, 1\t; bool",
        "\tje .Lpv_load_byte",
        "\tcmp eax, 9\t; sbyte",
        "\tje .Lpv_load_byte",
        "\tcmp eax, 3\t; long",
        "\tje .Lpv_load_dword",
        "\tcmp eax, 11\t; slong",
        "\tje .Lpv_load_dword",
        "\tmov rsi, QWORD PTR [rcx]",
        "\tjmp .Lpv_load_done",
        ".Lpv_load_byte:",
        "\tmovzx esi, BYTE PTR [rcx]",
        "\tjmp .Lpv_load_done",
        ".Lpv_load_dword:",
        "\tmov esi, DWORD PTR [rcx]",
        ".Lpv_load_done:",
        "\txor edx, edx",
        "\tmovzx eax, BYTE PTR [rdi]",
        "\tret",
        "",
        "__cazz_print_value:",
        "\tpush rbx",
        "\tpush r12",
        "\tpush r13",
        "\tpush r14",
        "\tpush r15",
        "\tsub rsp, 48\t; locals: index, cursor, entry",
        "\tmov rbx, rdi",
        "\tmov r12, rsi",
        "\tmov r13, rdx",
        "\tmov r14, rcx",
        "\tmov r15, r8",
        "\tmovzx eax, BYTE PTR [rbx]",
        "\tcmp eax, 1\t; bool",
        "\tje .Lpv_bool",
        "\tcmp eax, 4\t; string",
        "\tje .Lpv_pair",
        "\tcmp eax, 8\t; word, printed as its string",
        "\tje .Lpv_pair",
        "\tcmp eax, 5\t; array",
        "\tje .Lpv_array",
        "\tcmp eax, 6\t; struct",
        "\tje .Lpv_struct",
        ...(usedRuntime.has("print_signed") ? [
            "\tcmp eax, 9\t; sbyte",
            "\tje .Lpv_sbyte",
            "\tcmp eax, 11\t; slong",
            "\tje .Lpv_slong",
            "\tcmp eax, 10\t; snumber",
            "\tje .Lpv_sint64",
            "\tcmp eax, 13\t; s2long",
            "\tje .Lpv_sint64",
        ] : []),
        "\t; 0 byte, 2 number, 3 long, 7 addr",
        "\tmov rax, r12",
        "\tcall __cazz_print_uint",
        "\tjmp .Lpv_done",
        ".Lpv_pair:",
        "\tmov rsi, r12",
        "\tmov rdx, r13",
        "\tcall __cazz_write",
        "\tjmp .Lpv_done",
        ".Lpv_bool:",
        "\ttest r12, r12",
        "\tlea rsi, [rip + __cazz_no]",
        "\tje .Lpv_bool_write",
        "\tlea rsi, [rip + __cazz_yes]",
        ".Lpv_bool_write:",
        "\tmov edx, 1",
        "\tcall __cazz_write",
        "\tjmp .Lpv_done",
        ...(usedRuntime.has("print_signed") ? [
            ".Lpv_sbyte:",
            "\tmov rax, r12",
            "\tmovsx rax, al\t; sign-extend SByte",
            "\tjmp .Lpv_sint",
            ".Lpv_slong:",
            "\tmov rax, r12",
            "\tmovsxd rax, eax\t; sign-extend SLong",
            "\tjmp .Lpv_sint",
            ".Lpv_sint64:",
            "\tmov rax, r12\t; SNumber/S2Long, already the qword",
            ".Lpv_sint:",
            "\ttest rax, rax",
            "\tjns .Lpv_sint_pos",
            "\tneg rax\t; magnitude (INT64_MIN negates to itself)",
            "\tmov r13, rax\t; length slot is free for a scalar",
            "\tlea rsi, [rip + __cazz_minus]",
            "\tmov edx, 1",
            "\tcall __cazz_write",
            "\tmov rax, r13",
            ".Lpv_sint_pos:",
            "\tcall __cazz_print_uint",
            "\tjmp .Lpv_done",
        ] : []),

        // Array: bracket form unless vertical with a
        // composite element, which joins the items with
        // a newline (blank line between structs).
        ".Lpv_array:",
        "\tcmp r14, 2",
        "\tjb .Lpv_array_bracket",
        "\ttest BYTE PTR [rbx + 2], 1\t; element composite?",
        "\tje .Lpv_array_bracket",
        "\tmov QWORD PTR [rsp], 0\t; index",
        "\tmov QWORD PTR [rsp + 8], r12\t; cursor",
        ".Lpv_array_v_loop:",
        "\tmov rax, QWORD PTR [rsp]",
        "\tcmp rax, r13",
        "\tjae .Lpv_done",
        "\ttest rax, rax",
        "\tje .Lpv_array_v_item",
        "\ttest BYTE PTR [rbx + 2], 2\t; element is a struct?",
        "\tje .Lpv_array_v_nl",
        ...writeConst("__cazz_lflf", 2),
        "\tjmp .Lpv_array_v_item",
        ".Lpv_array_v_nl:",
        ...writeConst("__cazz_lf", 1),
        ".Lpv_array_v_item:",
        "\tmov rdi, QWORD PTR [rbx + 3]\t; element descriptor",
        "\tmov rcx, QWORD PTR [rsp + 8]",
        ...loadStoredValue,
        "\tcmp eax, 4",
        "\tje .Lpv_array_v_len",
        "\tcmp eax, 5",
        "\tje .Lpv_array_v_len",
        "\tcmp eax, 8",
        "\tjne .Lpv_array_v_call",
        ".Lpv_array_v_len:",
        "\tmov rdx, QWORD PTR [rcx + 8]",
        ".Lpv_array_v_call:",
        "\tmov rcx, r14",
        "\tmov r8, r15",
        "\tcall __cazz_print_value",
        "\tmovzx eax, BYTE PTR [rbx + 1]\t; element size",
        "\tadd QWORD PTR [rsp + 8], rax",
        "\tinc QWORD PTR [rsp]",
        "\tjmp .Lpv_array_v_loop",

        ".Lpv_array_bracket:",
        ...writeConst("__cazz_lbracket", 1),
        "\tmov QWORD PTR [rsp], 0",
        "\tmov QWORD PTR [rsp + 8], r12",
        ".Lpv_array_b_loop:",
        "\tmov rax, QWORD PTR [rsp]",
        "\tcmp rax, r13",
        "\tjae .Lpv_array_b_done",
        "\ttest rax, rax",
        "\tje .Lpv_array_b_item",
        ...writeConst("__cazz_space", 1),
        ".Lpv_array_b_item:",
        "\tmov rdi, QWORD PTR [rbx + 3]",
        "\tmov rcx, QWORD PTR [rsp + 8]",
        ...loadStoredValue,
        "\tcmp eax, 4",
        "\tje .Lpv_array_b_len",
        "\tcmp eax, 5",
        "\tje .Lpv_array_b_len",
        "\tcmp eax, 8",
        "\tjne .Lpv_array_b_call",
        ".Lpv_array_b_len:",
        "\tmov rdx, QWORD PTR [rcx + 8]",
        ".Lpv_array_b_call:",
        "\tmov rcx, r14",
        "\tmov r8, r15",
        "\tcall __cazz_print_value",
        "\tmovzx eax, BYTE PTR [rbx + 1]",
        "\tadd QWORD PTR [rsp + 8], rax",
        "\tinc QWORD PTR [rsp]",
        "\tjmp .Lpv_array_b_loop",
        ".Lpv_array_b_done:",
        ...writeConst("__cazz_rbracket", 1),
        "\tjmp .Lpv_done",

        // Struct: compact bracket form, or vertical
        // field lines with the indent pad.
        ".Lpv_struct:",
        "\tcmp r14, 2",
        "\tjae .Lpv_struct_vertical",
        ...writeConst("__cazz_lbracket", 1),
        "\tmov QWORD PTR [rsp], 0\t; field index",
        ".Lpv_struct_c_loop:",
        "\tmov rax, QWORD PTR [rsp]",
        "\tcmp rax, QWORD PTR [rbx + 1]\t; field count",
        "\tjae .Lpv_struct_c_done",
        "\ttest rax, rax",
        "\tje .Lpv_struct_c_field",
        ...writeConst("__cazz_space", 1),
        ".Lpv_struct_c_field:",
        "\tmov rax, QWORD PTR [rsp]",
        "\tshl rax, 5\t; 32 bytes per field entry",
        "\tlea rax, [rbx + rax + 9]",
        "\tmov QWORD PTR [rsp + 16], rax\t; entry",
        "\ttest r14, 1\t; odd modes drop the labels",
        "\tjne .Lpv_struct_c_value",
        "\tmov rsi, QWORD PTR [rax]\t; label",
        "\tmov rdx, QWORD PTR [rax + 8]\t; label length",
        "\tcall __cazz_write",
        ...writeConst("__cazz_space", 1),
        ".Lpv_struct_c_value:",
        "\tmov rax, QWORD PTR [rsp + 16]",
        "\tmov rdi, QWORD PTR [rax + 24]\t; field descriptor",
        // A zero struct address is the zero-filled
        // missing field of a record: print zero fields
        // instead of dereferencing address 0.
        "\ttest r12, r12",
        "\tjne .Lpv_struct_c_load",
        "\txor esi, esi",
        "\txor edx, edx",
        "\tjmp .Lpv_struct_c_call",
        ".Lpv_struct_c_load:",
        "\tmov rcx, QWORD PTR [rax + 16]\t; field offset",
        "\tadd rcx, r12\t; record address",
        ...loadStoredValue,
        "\tcmp eax, 4",
        "\tje .Lpv_struct_c_len",
        "\tcmp eax, 5",
        "\tje .Lpv_struct_c_len",
        "\tcmp eax, 8",
        "\tjne .Lpv_struct_c_call",
        ".Lpv_struct_c_len:",
        "\tmov rdx, QWORD PTR [rcx + 8]",
        ".Lpv_struct_c_call:",
        "\tmov rcx, r14",
        "\tlea r8, [r15 + 1]",
        "\tcall __cazz_print_value",
        "\tinc QWORD PTR [rsp]",
        "\tjmp .Lpv_struct_c_loop",
        ".Lpv_struct_c_done:",
        ...writeConst("__cazz_rbracket", 1),
        "\tjmp .Lpv_done",

        ".Lpv_struct_vertical:",
        "\tmov QWORD PTR [rsp], 0",
        ".Lpv_struct_v_loop:",
        "\tmov rax, QWORD PTR [rsp]",
        "\tcmp rax, QWORD PTR [rbx + 1]",
        "\tjae .Lpv_done",
        "\ttest rax, rax",
        "\tje .Lpv_struct_v_field",
        ...writeConst("__cazz_lf", 1),
        ".Lpv_struct_v_field:",
        "\tmov rax, QWORD PTR [rsp]",
        "\tshl rax, 5",
        "\tlea rax, [rbx + rax + 9]",
        "\tmov QWORD PTR [rsp + 16], rax",
        // Composite field? kind 6, or kind 5 with the
        // composite flag on its element.
        "\tmov rcx, QWORD PTR [rax + 24]",
        "\tmovzx eax, BYTE PTR [rcx]",
        "\tcmp eax, 6",
        "\tje .Lpv_struct_v_composite",
        "\tcmp eax, 5",
        "\tjne .Lpv_struct_v_scalar",
        "\ttest BYTE PTR [rcx + 2], 1",
        "\tje .Lpv_struct_v_scalar",
        ".Lpv_struct_v_composite:",
        "\ttest r14, 1",
        "\tjne .Lpv_struct_v_value",
        "\tcall __cazz_print_pad",
        "\tmov rax, QWORD PTR [rsp + 16]",
        "\tmov rsi, QWORD PTR [rax]",
        "\tmov rdx, QWORD PTR [rax + 8]",
        "\tcall __cazz_write",
        ...writeConst("__cazz_colon_lf", 2),
        "\tjmp .Lpv_struct_v_value",
        ".Lpv_struct_v_scalar:",
        "\tcall __cazz_print_pad",
        "\ttest r14, 1",
        "\tjne .Lpv_struct_v_value",
        "\tmov rax, QWORD PTR [rsp + 16]",
        "\tmov rsi, QWORD PTR [rax]",
        "\tmov rdx, QWORD PTR [rax + 8]",
        "\tcall __cazz_write",
        ...writeConst("__cazz_colon_space", 2),
        ".Lpv_struct_v_value:",
        "\tmov rax, QWORD PTR [rsp + 16]",
        "\tmov rdi, QWORD PTR [rax + 24]",
        // A zero struct address is the zero-filled
        // missing field of a record: print zero fields
        // instead of dereferencing address 0.
        "\ttest r12, r12",
        "\tjne .Lpv_struct_v_load",
        "\txor esi, esi",
        "\txor edx, edx",
        "\tjmp .Lpv_struct_v_call",
        ".Lpv_struct_v_load:",
        "\tmov rcx, QWORD PTR [rax + 16]",
        "\tadd rcx, r12",
        ...loadStoredValue,
        "\tcmp eax, 4",
        "\tje .Lpv_struct_v_len",
        "\tcmp eax, 5",
        "\tje .Lpv_struct_v_len",
        "\tcmp eax, 8",
        "\tjne .Lpv_struct_v_call",
        ".Lpv_struct_v_len:",
        "\tmov rdx, QWORD PTR [rcx + 8]",
        ".Lpv_struct_v_call:",
        "\tmov rcx, r14",
        "\tlea r8, [r15 + 1]",
        "\tcall __cazz_print_value",
        "\tinc QWORD PTR [rsp]",
        "\tjmp .Lpv_struct_v_loop",

        ".Lpv_done:",
        "\tadd rsp, 48",
        "\tpop r15",
        "\tpop r14",
        "\tpop r13",
        "\tpop r12",
        "\tpop rbx",
        "\tret",
        "",
        "\t; __cazz_print_pad: two spaces per indent level",
        "\t; in r15, preserved across the call.",
        "__cazz_print_pad:",
        "\tpush rbx",
        "\tlea rbx, [r15 + r15]",
        ".Lpad_loop:",
        "\ttest rbx, rbx",
        "\tje .Lpad_done",
        "\tlea rsi, [rip + __cazz_space]",
        "\tmov edx, 1",
        "\tcall __cazz_write",
        "\tdec rbx",
        "\tjmp .Lpad_loop",
        ".Lpad_done:",
        "\tpop rbx",
        "\tret",
    ];
}

// String literals registered during compilation, as byte
// rows in .data: writable, so poke into a string works
// as it does on the simulator heap and the C64 image. Bytes are the character codes masked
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

// The lines of an asm body: one string literal, or an
// array block of string literals.
function asmBodyLines(token: Token): string[] {
    const code = token.childs[0];
    return code.type === "array_block"
        ? code.childs.map(child => child.txt)
        : [code.txt];
}

function checkAsmInterpolation(token: Token, lines: string[], where: string): void {
    // 6502 mnemonics with no x86 namesake: an asm body
    // written for the C64/VCS (a lib/c64.cazz macro, a
    // screen fill) refuses here by name instead of
    // reaching GNU as as garbage. Shared mnemonics
    // (jmp, cmp, inc, dec, nop) are not listed.
    const mnemonics6502 = new Set([
        "lda", "ldx", "ldy", "sta", "stx", "sty", "jsr", "rts",
        "rti", "brk", "pha", "pla", "php", "plp", "tax", "tay",
        "txa", "tya", "tsx", "txs", "inx", "iny", "dex", "dey",
        "adc", "sbc", "ora", "eor", "beq", "bne", "bcc", "bcs",
        "bmi", "bpl", "bvc", "bvs", "rol", "ror", "asl", "lsr",
        "bit", "clc", "sec", "cld", "sed", "cli", "sei", "clv",
    ]);
    for (const line of lines) {
        if (/[!&][A-Za-z_]/.test(line.split(";")[0])) {
            logError(token.loc,
                `${where}: !var/&var interpolation is not supported on x86; parameters arrive in registers (see the contract in src/x86.ts)`);
            exit();
        }
        const code = line.split(";")[0].trim()
            .replace(/^[A-Za-z_][A-Za-z0-9_]*:\s*/, "");
        const mnemonic = code.match(/^[A-Za-z]+/)?.[0].toLowerCase();
        if (mnemonic !== undefined && mnemonics6502.has(mnemonic)) {
            logError(token.loc,
                `${where}: 6502 instruction '${mnemonic}' is not x86 assembly; the body was written for a 6502 target (see the contract in src/x86.ts)`);
            exit();
        }
    }
}

// Bodies of the live naked definitions, emitted once
// after the runtime. Liveness is the 6502 rule: a body
// is emitted exactly when the generated code calls its
// label (the facade scans it into S.nakedCodegenRoots
// before the prog emit), or another live naked body
// does, transitively. The body is verbatim under the
// definition name; '@' becomes a per-body unique number
// so local labels cannot collide between bodies.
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
            for (const match of code.matchAll(/\b(?:call|jmp)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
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
                `naked function '${child.txt}' is defined more than once: the name is the label on x86, overloads cannot share it`);
            exit();
        }
        const asmToken = child.childs[0].childs.find(c => c.type === "asm")!;
        checkAsmInterpolation(asmToken, lines, `naked function '${child.txt}'`);

        const codeLines = lines.filter(line =>
            line.trim() !== "" && !line.trim().startsWith(";"));
        const isDataLine = (line: string) =>
            /^([A-Za-z_][A-Za-z0-9_]*:\s*)?\.(byte|quad|skip|ascii|asciz|align|balign)\b/
                .test(line.trim());
        let coreEnd = codeLines.length;
        while (coreEnd > 0 && isDataLine(codeLines[coreEnd - 1])) coreEnd--;
        const coreLines = codeLines.slice(0, coreEnd);
        const isReturn = (line: string) =>
            /^(ret|jmp)\b/.test(line.trim());
        const last = coreLines[coreLines.length - 1] ?? "";
        if (!isReturn(last)) {
            logError(asmToken.loc,
                `naked function '${child.txt}' must end with its own ret: no fall-through into the next routine`);
            exit();
        }

        ret.push("", `\t; naked function '${child.txt}'`);
        ret.push(`${child.txt}:`);
        ret.push(...lines.map(line =>
            line.replaceAll("@", `_naked${bodyIndex}`)));
        bodyIndex++;
    }
    return ret;
}

// Program epilogue: exit 0, the runtime routines the
// program used, the live naked bodies, read-only data
// (print descriptors in GAS form, string literals) and
// .bss (global variables, arena globals), each object
// aligned to its size (stage-0 probe lesson).
function progEmitAsm(token: Token): Assembly {
    const globals: Assembly = [];
    for (const [def, label] of globalLabels) {
        globals.push(
            "\t.balign 8",
            `${label}:\t; global '${def.token.txt}'`,
            `\t.skip ${8 * qwordCount(def.out)}`,
        );
    }

    return [
        "",
        "\t; exit 0",
        "\txor edi, edi",
        `\tmov eax, ${sysNumber("exit")}`,
        "\tsyscall",
        "",
        "__cazz_fail:",
        "\tmov edi, 1",
        `\tmov eax, ${sysNumber("exit")}`,
        "\tsyscall",
        ...runtimeAsm(),
        ...nakedBodiesAsm(token),
        "",
        "\t.section .rodata",
        "__cazz_lf:",
        "\t.byte 10",
        "__cazz_lflf:",
        "\t.byte 10, 10",
        "__cazz_lbracket:",
        "\t.ascii \"[\"",
        "__cazz_rbracket:",
        "\t.ascii \"]\"",
        "__cazz_space:",
        "\t.ascii \" \"",
        "__cazz_colon_space:",
        "\t.ascii \": \"",
        "__cazz_colon_lf:",
        "\t.byte 58, 10",
        "__cazz_yes:",
        "\t.ascii \"Y\"",
        "__cazz_no:",
        "\t.ascii \"N\"",
        ...(usedRuntime.has("print_signed") ? [
            "__cazz_minus:",
            "\t.ascii \"-\"",
        ] : []),
        "__cazz_arena_msg:",
        "\t.ascii \"cazzillo: out of memory\\n\"",
        "\t.set __cazz_arena_msg_len, . - __cazz_arena_msg",
        "__cazz_bounds_msg:",
        "\t.ascii \"cazzillo: change index out of range\\n\"",
        "\t.set __cazz_bounds_msg_len, . - __cazz_bounds_msg",
        "__cazz_lowaddr_msg:",
        "\t.ascii \"cazzillo: poke/peek below 64 KiB is not mapped on x86\\n\"",
        "\t.set __cazz_lowaddr_msg_len, . - __cazz_lowaddr_msg",
        ...romTables.flatMap(table => [
            `${table.label}:\t; rom-array, one packed byte per element`,
            ...table.bytes.map(byte => `\t.byte ${byte}`),
        ]),
        ...S.printDescriptors.flatMap(d => d.lines),
        "",
        "\t.section .data\t; string literals are writable, as on the heap",
        ...stringTableAsm(),
        "",
        "\t.section .bss",
        ...globals,
        "\t.balign 8",
        "__cazz_os_vector:",
        "\t.skip 8\t; argc/argv/envp vector address, stored by _start",
        "\t.balign 8",
        "__cazz_heap_segments:",
        "\t.skip 8\t; segment list head",
        "\t.balign 8",
        "__cazz_heap_capacity:",
        "\t.skip 8\t; total mapped segment bytes",
        "\t.balign 8",
        "__cazz_heap_peak:",
        "\t.skip 8\t; peak capacity, for the trim quota",
        "\t.balign 8",
        "__cazz_heap_free:",
        "\t.skip 8",
        "\t.balign 8",
        "__cazz_heap_scope:",
        "\t.skip 8",
        "\t.balign 8",
        "__cazz_heap_global_scope:",
        "\t.skip 16\t; prev, allocation list head",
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
            const descriptor = printDescriptorFor(token.context!, valueType, target);
            usedRuntime.add("print");
            if (printNeedsSigned(token.context!, valueType)) {
                usedRuntime.add("print_signed");
            }
            const lines: Assembly = [
                `\t; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                "\tmov rsi, rax",
                `\tlea rdi, [rip + ${descriptor}]`,
                `\tmov ecx, ${mode}\t; print mode`,
                "\txor r8d, r8d\t; indent level 0",
                ...runtimeCallAsm("__cazz_print_value"),
            ];
            if (mode >= 2) {
                usedRuntime.add("lf");
                lines.push(...runtimeCallAsm("__cazz_print_lf"));
            }
            return lines;
        },
    };
}

// ---------------------------------------------------------------------------
// Definitions, calls, returns
// ---------------------------------------------------------------------------

// A definition. A value definition stores its
// initializer (already compiled) into its slot or .bss
// global. A function definition emits nothing here: the
// body was emitted by the ref_block child, jumped over
// at the definition point. A parameter declaration
// emits nothing: the prologue copied the argument into
// the slot. Macro and asm-macro definitions expand at
// call sites and emit nothing; their bodies are not
// compiled (child prelude).
function litWordEmitter(): X86Emitter {
    const isSkippedBody = (token: Token): boolean => {
        const def = getWordDefinition(token.context, token.txt);
        return def?.type === "function"
            && (isMacroSignature(token.functionSignature)
                || (token.functionSignature === undefined
                    && def.signatures.every(sig => isMacroSignature(sig)))
                || def.naked);
    };
    const isParamDecl = (token: Token): boolean => {
        const frame = frameByContext.get(token.context!);
        return frame?.paramDecls?.has(token) === true;
    };

    return {
        childPrelude: (token) =>
            isSkippedBody(token) || isParamDecl(token) ? undefined : [],

        emit: (token) => {
            // A record field definition in a construction:
            // the record address is on top of the stack
            // (the record prelude pushed it), the value in
            // rax/rdx. Field names are not variables, so
            // there is no definition to look up -- resolving
            // one found a phantom slot before Bruno's fix
            // and finds nothing (or an unrelated outer word)
            // after it. The store is decided by position.
            if (token.parent?.type === "record"
                && token.parent.parent?.txt === "new") {
                const field = fieldInfo(token,
                    token.parent.parent?.out, token.txt);
                return [
                    "\tmov rcx, QWORD PTR [rsp]\t; record being built",
                    ...heapEscapeAsm(field.type),
                    ...storeToSlotAsm(field.type, field.offset),
                    ...moveZeroSourceAsm(token),
                ];
            }
            const def = getWordDefinition(token.context, token.txt);
            if (def === undefined) {
                logError(token.loc,
                    `cannot find declaration for '${token.txt}', compiler error`);
                exit();
            }
            if (def.type === "function") {
                return [`\t; definition of '${token.txt}' (body above, jumped over)`];
            }
            if (def.type === "struct" || def.type === "derived") {
                return [`\t; struct declaration '${token.txt}'`];
            }
            if (isParamDecl(token)) return [];
            return storeVarAsm(token, def);
        },
    };
}

// A function body: jump over it at the definition point,
// prologue with frame and parameter copies, body
// statements (children, compiled by the facade), and an
// epilogue the early-return jumps also target. The
// body's last value is already in rax (pair: rax/rdx).
function refBlockEmitter(): X86Emitter {
    return {
        prelude: (token) => {
            const frame = frameByContext.get(token.context!);
            if (frame === undefined || frame.signature === undefined) {
                logError(token.loc,
                    `a function body without a definition is not yet supported on x86 (docs/x86-plan.md)`);
                exit();
            }

            frameStack.push({ frame, savedDepth: spillDepth });
            spillDepth = 0;

            const lines: Assembly = [
                `\tjmp ${frame.afterLabel}\t; jump over the body of '${frame.name}'`,
                `${frame.label}:\t; '${frame.name}' (${frame.signature.ins.map(humanReadableType).join(", ")}) -> ${humanReadableType(frame.signature.out)}`,
                "\tpush rbp",
                "\tmov rbp, rsp",
                `\tsub rsp, ${frame.size}\t; frame`,
                "\tmov QWORD PTR [rbp - 8], r10\t; static link",
                ...(programAllocates && frame.heapScopeOffset !== undefined ? [
                    `\tlea r10, [rbp - ${frame.heapScopeOffset}]\t; heap scope record`,
                    "\tcall __cazz_heap_scope_enter",
                ] : []),
            ];
            if (programAllocates) usedRuntime.add("alloc");

            // Copy the arguments into their slots: SysV
            // registers first, then the stack qwords at
            // [rbp+16], [rbp+24], ... A scalar copy masks
            // to the parameter width, so the slot invariant
            // holds whoever the caller was.
            const decls = token.childs.slice(0, frame.signature.ins.length);
            const names = decls.map(decl => decl.txt).reverse();
            let qword = 0;
            names.forEach((name, index) => {
                const type = frame.signature!.ins[index];
                const paramDef = token.context!.varsDefinition[name];
                const slot = paramDef?.type === "value"
                    ? frame.slots.get(paramDef) : undefined;
                if (slot === undefined) return;
                for (let part = 0; part < qwordCount(type); part++) {
                    const source = qword < ARG_REGS.length
                        ? ARG_REGS[qword]
                        : `QWORD PTR [rbp + ${16 + (qword - ARG_REGS.length) * 8}]`;
                    lines.push(`\tmov rax, ${source}\t; parameter '${name}'`);
                    if (part === 0 && !isPairType(type)) {
                        lines.push(...maskResultAsm(type));
                    }
                    lines.push(`\tmov QWORD PTR [rbp - ${slot.offset + part * 8}], rax`);
                    qword++;
                }
            });

            // Sole-owner slots start empty, so the first
            // definition store releases nothing. (A tail
            // call anywhere disqualifies local sole
            // owners, so no recycle can stale these.)
            for (const offset of soleOwnerZeroOffsets.get(frame) ?? []) {
                lines.push(
                    `\tmov QWORD PTR [rbp - ${offset}], 0\t; sole-owner slot starts empty`);
            }

            // A tail self call jumps here, reusing the
            // frame, the static link and the heap scope:
            // parameters already rebound from the staged
            // arguments, scope already recycled.
            lines.push(`${frame.bodyLabel}:\t; body of '${frame.name}'`);
            return lines;
        },

        emit: (token) => {
            const frame = frameByContext.get(token.context!)!;
            const entry = frameStack.pop()!;
            spillDepth = entry.savedDepth;
            const heapExit: Assembly = programAllocates
                && frame.heapScopeOffset !== undefined ? [
                    "\tpush rax\t; preserve return value",
                    "\tpush rdx",
                    `\tlea rdi, [rbp - ${frame.heapScopeOffset}]\t; heap scope record`,
                    isPairType(frame.signature!.out)
                        || (frame.signature!.out instanceof Array
                            && frame.signature!.out[0] === "usertype")
                        ? "\tmov rsi, rax\t; returned block moves to caller"
                        : "\txor esi, esi\t; no returned heap block",
                    "\tcall __cazz_heap_scope_exit",
                    "\tpop rdx",
                    "\tpop rax",
                ] : [];
            return [
                `${frame.endLabel}:`,
                ...heapExit,
                "\tleave",
                "\tret",
                `${frame.afterLabel}:`,
            ];
        },
    };
}

// A word use: a variable load, or a call. Call arguments
// are compiled by the facade and staged by the child
// epilogue; the emit places them, loads the static link
// into r10, calls, and cleans the outgoing area up.
function wordEmitter(): X86Emitter {
    return {
        childEpilogue: (token, childIndex) => {
            const signature = token.functionSignature;
            if (signature === undefined) return [];
            const type = signature.ins[childIndex];
            if (isPairType(type)) {
                spillDepth += 2;
                return [
                    "\tpush rax\t; stage argument (address)",
                    "\tpush rdx\t; stage argument (length)",
                ];
            }
            spillDepth++;
            return ["\tpush rax\t; stage argument"];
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
                    `struct name '${token.txt}' used as a value is not supported on x86 (docs/x86-plan.md)`);
                exit();
            }

            const signature = token.functionSignature;
            if (signature === undefined) {
                logError(token.loc,
                    `'${token.txt}' used as a value: indirect calls are not yet supported on x86 (docs/x86-plan.md)`);
                exit();
            }
            if (def.naked && signature.token.context?.parent !== undefined) {
                logError(token.loc,
                    `naked function '${token.txt}' defined inside a function is not yet supported on x86: naked bodies live at program level (docs/x86-plan.md)`);
                exit();
            }

            const label = signatureLabels.get(signature);
            if (label === undefined) {
                logError(token.loc,
                    `cannot find the code label of '${token.txt}' on x86, compiler error`);
                exit();
            }

            const qwords = signature.ins.reduce(
                (sum, type) => sum + qwordCount(type), 0);
            const depth0 = spillDepth - qwords;

            // Tail recursion guarantee, stage 1: a direct
            // self call in tail position is a jump to the
            // body, reusing this activation. Every
            // argument is already evaluated and staged on
            // the stack, so no parameter is rebound before
            // all arguments have read the old values (the
            // swap case). The heap scope is recycled
            // first: blocks passed as arguments stay in
            // the reused scope, every other allocation of
            // this iteration is freed, exactly as the
            // returned block moves to the caller at exit.
            // Then the staged qwords copy into the
            // parameter slots, rsp resets to the frame
            // base and control jumps to the body: frame,
            // static link and captures are untouched, so
            // depth is constant.
            const frame = currentFrame();
            if (token.tailCall && frame.signature === signature
                && frame.bodyLabel !== undefined) {
                const lines: Assembly = [
                    `\t; tail call to '${token.txt}': reuse the activation`,
                ];
                if (programAllocates && frame.heapScopeOffset !== undefined) {
                    usedRuntime.add("alloc");
                    const keepQwords: number[] = [];
                    let qi = 0;
                    for (const type of signature.ins) {
                        if (isPairType(type)
                            || (type instanceof Array && type[0] === "usertype")) {
                            keepQwords.push(qi);
                        }
                        qi += qwordCount(type);
                    }
                    keepQwords.forEach((qwordIndex, pushed) => {
                        const offset = (qwords - 1 - qwordIndex + pushed) * 8;
                        lines.push(
                            `\tmov rax, QWORD PTR [rsp + ${offset}]\t; argument block to keep`,
                            "\tpush rax");
                    });
                    lines.push(
                        `\tlea rdi, [rbp - ${frame.heapScopeOffset}]\t; heap scope record`,
                        "\tmov rsi, rsp\t; argument blocks to keep",
                        `\tmov edx, ${keepQwords.length}`);
                    spillDepth = depth0 + qwords + keepQwords.length;
                    lines.push(...runtimeCallAsm("__cazz_heap_scope_recycle"));
                    if (keepQwords.length > 0) {
                        lines.push(`\tadd rsp, ${keepQwords.length * 8}`);
                    }
                }
                const decls = signature.token.childs[0].childs
                    .slice(0, signature.ins.length);
                const names = decls.map(decl => decl.txt).reverse();
                let qword = 0;
                names.forEach((name, index) => {
                    const type = signature.ins[index];
                    const paramDef = frame.context.varsDefinition[name];
                    const slot = paramDef?.type === "value"
                        ? frame.slots.get(paramDef) : undefined;
                    for (let part = 0; part < qwordCount(type); part++) {
                        if (slot !== undefined) {
                            lines.push(
                                `\tmov rax, QWORD PTR [rsp + ${(qwords - 1 - qword) * 8}]\t; parameter '${name}'`);
                            if (part === 0 && !isPairType(type)) {
                                lines.push(...maskResultAsm(type));
                            }
                            lines.push(
                                `\tmov QWORD PTR [rbp - ${slot.offset + part * 8}], rax`);
                        }
                        qword++;
                    }
                });
                lines.push(
                    `\tlea rsp, [rbp - ${frame.size}]\t; reset to the frame base`,
                    `\tjmp ${frame.bodyLabel}\t; tail recursion`);
                spillDepth = depth0;
                return lines;
            }

            const placement = placementAsm(qwords, depth0);

            // Static link: the frame of the scope the
            // function was defined in, reached by walking
            // the current frame's chain. The defining
            // frame is the current frame or a lexical
            // ancestor of it, because the definition is in
            // scope at the call site.
            const definingContext = owningFrameContext(
                signature.token.context ?? token.context!);
            const definingFrame = frameByContext.get(definingContext);
            const steps = definingFrame === undefined
                ? undefined : frameStepsTo(definingFrame);
            if (steps === undefined) {
                logError(token.loc,
                    `'${token.txt}' is not defined in a lexically enclosing frame on x86, compiler error`);
                exit();
            }
            const staticLink: Assembly = ["\tmov r10, rbp\t; static link"];
            for (let i = 0; i < steps; i++) {
                staticLink.push("\tmov r10, QWORD PTR [r10 - 8]");
            }

            spillDepth = depth0;
            return [
                ...placement.lines,
                ...staticLink,
                `\tcall ${label}\t; '${token.txt}'`,
                ...(placement.cleanup > 0
                    ? [`\tadd rsp, ${placement.cleanup}\t; outgoing arguments`] : []),
                ...maskResultAsm(signature.out),
            ];
        },
    };
}

// Inline asm, including the asm-macro form: the code
// child is never compiled, the input children are staged
// like call arguments and placed in the SysV registers,
// the body is verbatim, the result is rax (pair:
// rax/rdx) masked to the declared type.
function asmEmitter(): X86Emitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 0 ? undefined : [],

        childEpilogue: (token, childIndex) => {
            if (childIndex === 0) return [];
            const type = token.asmIns?.[childIndex - 1] ?? "number";
            if (isPairType(type)) {
                spillDepth += 2;
                return [
                    "\tpush rax\t; stage asm input (address)",
                    "\tpush rdx\t; stage asm input (length)",
                ];
            }
            spillDepth++;
            return ["\tpush rax\t; stage asm input"];
        },

        emit: (token) => {
            if (token.nakedBody) {
                logError(token.loc,
                    `a naked asm body outside its definition is not yet supported on x86 (docs/x86-plan.md)`);
                exit();
            }
            const lines = asmBodyLines(token);
            checkAsmInterpolation(token, lines, "inline asm");

            const inputs = token.asmIns ?? [];
            const qwords = inputs.reduce(
                (sum, type) => sum + qwordCount(type), 0);
            const depth0 = spillDepth - qwords;
            const placement = placementAsm(qwords, depth0);
            spillDepth = depth0;

            return [
                ...placement.lines,
                "\t; inline asm (inputs in SysV registers, result in rax)",
                ...lines,
                ...(placement.cleanup > 0
                    ? [`\tadd rsp, ${placement.cleanup}\t; asm inputs`] : []),
                ...maskResultAsm(token.asmOut ?? "void"),
            ];
        },
    };
}

// ---------------------------------------------------------------------------
// Stage 3: arrays, structs, strings, foreach, poke/peek
//
// Element and field layout: packed aggregates, as on
// the C64 (Perekk 2026-12-31). Byte/SByte/Bool occupy
// one byte in arrays and struct fields, Long/SLong
// four, other scalars and struct references a qword,
// pairs 16 bytes, no
// padding: a Number field can sit at an odd offset,
// which x86 tolerates. Variables, parameters and
// returns keep qword slots; only aggregate memory is
// packed. The helpers below are the one place that
// knows it, so at/change/foreach/arrow/record/print
// agree (print through storageSizeOfValueType).
// ---------------------------------------------------------------------------

function isByteStorageType(type: ValueType): boolean {
    const rep = representationType(type);
    return rep === "byte" || rep === "sbyte" || rep === "bool";
}

function isLongStorageType(type: ValueType): boolean {
    const rep = representationType(type);
    return rep === "long" || rep === "slong";
}

function elemSize(type: ValueType): number {
    if (isPairType(type)) return 16;
    if (isByteStorageType(type)) return 1;
    return isLongStorageType(type) ? 4 : 8;
}

// Load the value at [rcx + offset] into rax (pair:
// rax/rdx), leaving rcx at the slot address, which the
// addr emitter reads back for a field/element address.
function loadFromSlotAsm(type: ValueType, offset = 0): Assembly {
    const at = offset === 0 ? "[rcx]" : `[rcx + ${offset}]`;
    // Packed byte storage: movzx restores the register
    // invariant (raw bits below 256, SByte included;
    // signed interpretation sign-extends at use).
    const lines: Assembly = isByteStorageType(type)
        ? [`\tmovzx eax, BYTE PTR ${at}`]
        : isLongStorageType(type)
        ? [`\tmov eax, DWORD PTR ${at}\t; packed Long, zero-extended`]
        : [`\tmov rax, QWORD PTR ${at}`];
    if (isPairType(type)) {
        lines.push(`\tmov rdx, QWORD PTR [rcx + ${offset + 8}]`);
    }
    if (offset !== 0) lines.push(`\tlea rcx, [rcx + ${offset}]`);
    return lines;
}

// Store rax (pair: rax/rdx) at [rcx + offset],
// preserving all three registers.
function storeToSlotAsm(type: ValueType, offset = 0): Assembly {
    const at = offset === 0 ? "[rcx]" : `[rcx + ${offset}]`;
    const lines: Assembly = isByteStorageType(type)
        ? [`\tmov BYTE PTR ${at}, al`]
        : isLongStorageType(type)
        ? [`\tmov DWORD PTR ${at}, eax`]
        : [`\tmov QWORD PTR ${at}, rax`];
    if (isPairType(type)) {
        lines.push(`\tmov QWORD PTR [rcx + ${offset + 8}], rdx`);
    }
    return lines;
}

// Allocate rax * size bytes is the caller's job; this
// is the plain byte-count form: rdi already loaded.
function allocCallAsm(): Assembly {
    usedRuntime.add("alloc");
    return runtimeCallAsm("__cazz_alloc");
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
            `'${fieldName}' of a non-struct value on x86, compiler error`);
        exit();
    }
    const def = getWordDefinition(token.context, structType[1]);
    if (def?.type !== "struct") {
        logError(token.loc,
            `cannot find struct definition '${structType[1]}' on x86, compiler error`);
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
        `'${fieldName}' is not a field of ${structType[1]} on x86, compiler error`);
    exit();
}

function structSize(token: Token, structType: ValueType | undefined): number {
    if (structType === undefined || typeof structType === "string"
        || structType[0] !== "usertype") {
        logError(token.loc, `record of a non-struct type on x86, compiler error`);
        exit();
    }
    const def = getWordDefinition(token.context, structType[1]);
    if (def?.type !== "struct") {
        logError(token.loc,
            `cannot find struct definition '${structType[1]}' on x86, compiler error`);
        exit();
    }
    return def.elements.reduce(
        (sum, element) => sum + elemSize(element.type), 0);
}

// array [elements]: the array_block stages each element
// on the stack as it evaluates (source order, nested
// allocations first, as in the simulator), then the
// block allocates and stores them back in reverse.
function arrayBlockEmitter(): X86Emitter {
    const elementType = (token: Token): ValueType => {
        if (token.childs.length === 0) {
            logError(token.loc,
                `an empty array block has no element type on x86`);
            exit();
        }
        return getReturnTypeOfAWord(token.childs[0]);
    };

    return {
        childEpilogue: (token) => {
            const type = elementType(token);
            if (isPairType(type)) {
                spillDepth += 2;
                return [
                    "\tpush rax\t; stage array element (address)",
                    "\tpush rdx\t; stage array element (length)",
                ];
            }
            spillDepth++;
            return ["\tpush rax\t; stage array element"];
        },

        emit: (token) => {
            const type = elementType(token);
            const count = token.childs.length;
            const size = elemSize(type);
            const lines: Assembly = [
                `\tmov edi, ${count * size}\t; array of ${count} ${humanReadableType(type)}`,
                ...allocCallAsm(),
                "\tmov rcx, rax\t; array base",
            ];
            for (let i = count - 1; i >= 0; i--) {
                if (isPairType(type)) {
                    lines.push(
                        "\tpop rdx",
                        "\tpop rax",
                        ...heapEscapeAsm(type),
                        `\tmov QWORD PTR [rcx + ${i * size}], rax`,
                        `\tmov QWORD PTR [rcx + ${i * size + 8}], rdx`,
                    );
                } else {
                    lines.push(
                        "\tpop rax",
                        ...heapEscapeAsm(type),
                        size === 1
                            ? `\tmov BYTE PTR [rcx + ${i}], al`
                            : size === 4
                            ? `\tmov DWORD PTR [rcx + ${i * size}], eax`
                            : `\tmov QWORD PTR [rcx + ${i * size}], rax`,
                    );
                }
            }
            spillDepth -= count * qwordCount(type);
            lines.push(
                "\tmov rax, rcx",
                `\tmov edx, ${count}\t; array length`,
            );
            return lines;
        },
    };
}

// array n Type: sized allocation, zero-filled by the
// fresh arena. array [elements] delegates to the block.
function arrayEmitter(): X86Emitter {
    return {
        childPrelude: (token, childIndex) =>
            token.childs.length === 2 && childIndex === 1
                ? undefined : [],

        emit: (token) => {
            if (token.childs.length === 1) return [];
            const type = (token.out as [string, ValueType])[1];
            const size = elemSize(type);
            spillDepth++;
            const lines: Assembly = size === 1 ? [
                "\tpush rax\t; array length",
                "\tmov rdi, rax\t; one byte per element",
                ...allocCallAsm(),
                "\tpop rdx\t; array length",
            ] : [
                "\tpush rax\t; array length",
                "\tmov rcx, rax",
                `\tshr rcx, ${64 - Math.log2(size)}\t; byte count must not wrap`,
                "\tjne __cazz_arena_fail",
                `\timul rdi, rax, ${size}`,
                ...allocCallAsm(),
                "\tpop rdx\t; array length",
            ];
            spillDepth--;
            return lines;
        },
    };
}

// rom-array Byte [values]: a read-only packed byte
// table in .rodata, read through the ordinary pair.
// The value block is data and is never compiled.
function romArrayEmitter(): X86Emitter {
    return {
        childPrelude: () => undefined,

        emit: (token) => {
            const bytes = romArrayBytes(token);
            const label = `__cazz_rom${romTables.length}`;
            romTables.push({ label, bytes });
            return [
                `\tlea rax, [rip + ${label}]\t; rom-array table`,
                `\tmov edx, ${bytes.length}`,
            ];
        },
    };
}

// arr at i / string at i. No bounds check, as in the
// simulator. A string element is a fresh one-character
// arena copy. rcx is left at the element slot (or the
// character) for the addr emitter.
// Stage 5 LICM-shaped codegen: when at/change reads a
// plain pair variable and the index (and, for change,
// the value) is a pure expression -- no calls, no
// assignment, no asm, nothing that can rebind the
// variable -- the array base and length are loaded
// directly from the variable's slot at the point of
// use instead of evaluating the pair and spilling it
// across the index. In a loop this is the invariant
// base/length reload reduced to the one load the
// addressing mode needs.
function plainPairVar(token: Token): { child: Token, def: VarDefinitionValue } | undefined {
    const child = unwrapSingle(token);
    if (child.type !== "word" || child.childs.length !== 0) return undefined;
    const def = getWordDefinition(child.context, child.txt);
    return def?.type === "value" && isPairType(def.out)
        ? { child, def } : undefined;
}

const PURE_TYPES = new Set([
    "literal", "group", "block", "plus", "minus", "mult",
    "div", "mod", "lt", "lteq", "eq", "gt", "gteq",
    "and", "or", "not", "band", "bor", "bxor", "bnot",
    "shl", "shr", "cast_byte", "cast_number", "cast_long",
    "cast_sbyte", "cast_snumber", "cast_slong", "cast_2long",
    "cast_s2long", "cast_bool", "at", "arrow", "lenght",
]);

function isPureExpr(token: Token): boolean {
    if (token.type === "word") {
        return token.childs.length === 0
            && getWordDefinition(token.context, token.txt)?.type === "value";
    }
    if (!PURE_TYPES.has(token.type)) return false;
    return token.childs.every(isPureExpr);
}

// Derived-pointer strength reduction for while loops,
// the x86 form of the zp derived induction: an access
// arr at [A + v * B] inside a while whose body steps v
// by inc/dec or v: v + step / v - step, step a literal
// or an invariant variable (the sieve inner loop
// k: k + prime is the shape; A a pure invariant reading
// no variable the
// body assigns, B a literal) becomes a pointer register
// initialised in the preheader to base + (A + v*B)*elem
// and advanced by B*elem*step at each step of v, so the access
// is one lea+load instead of recomputing the invariant
// product, the index sum and the base reload every
// iteration (matmul's a[i*96+k] and b[k*96+j] are the
// shape). Pointer registers are caller-saved registers
// the generated code otherwise leaves alone in this
// loop: r11 always, r10 when the body has no change
// (its index register) and no call (static link), r9
// when it has no change of a pair element, r8 when it
// has no change and no div/mod. Any call, runtime
// allocation, print, poke or inline asm in condition or
// body refuses the transform, as does assigning the
// array variable or the induction variable by anything
// but its one step form. Nested loops allocate registers the
// enclosing plans do not hold. Wrap arithmetic is
// modulo 2^64 throughout, exactly as the plain index
// computation, so the pointer is bit-identical.
type DerivedStep = {
    sign: 1 | -1,
    literal?: number,
    def?: VarDefinitionValue,
    token?: Token,
};
type DerivedPtrPlan = {
    access: Token,
    reg: string,
    stepBytes: number,
    step: DerivedStep,
    invariant: InvariantPart | undefined,
    coeff: number,
    induction: VarDefinitionValue,
    inductionToken: Token,
    pairChild: Token,
    pairDef: VarDefinitionValue,
    elem: number,
};
const derivedAccessPlans = new Map<Token, DerivedPtrPlan>();
const derivedIncPlans = new Map<Token, DerivedPtrPlan[]>();
const derivedActiveRegs: string[] = [];
const derivedWhilePlans = new Map<Token, DerivedPtrPlan[]>();

function derivedAdvanceAsm(stepToken: Token): Assembly {
    const plans = derivedIncPlans.get(stepToken);
    if (plans === undefined) return [];
    const lines: Assembly = [];
    for (const plan of plans) {
        const { sign, literal, def, token } = plan.step;
        if (literal !== undefined) {
            const bytes = plan.stepBytes * literal;
            lines.push(sign > 0
                ? `\tadd ${plan.reg}, ${bytes}\t; derived pointer advance`
                : `\tsub ${plan.reg}, ${bytes}\t; derived pointer advance`);
            continue;
        }
        const scale = plan.stepBytes;
        const promoted = def !== undefined
            ? promotedRegs.get(def) : undefined;
        if (promoted !== undefined && sign > 0 && scale === 1) {
            lines.push(
                `\tadd ${plan.reg}, ${promoted}\t; derived pointer advance by step`);
        } else if (promoted !== undefined && sign < 0 && scale === 1) {
            lines.push(
                `\tsub ${plan.reg}, ${promoted}\t; derived pointer advance by step`);
        } else if (promoted !== undefined && sign > 0
            && [2, 4, 8].includes(scale)) {
            lines.push(
                `\tlea ${plan.reg}, [${plan.reg} + ${promoted} * ${scale}]\t; derived pointer advance by step`);
        } else {
            if (promoted !== undefined) {
                lines.push(`\tmov rcx, ${promoted}\t; derived pointer step`);
            } else {
                const slot = slotOperand(token!, def!, 0);
                lines.push(...slot.lines,
                    `\tmov rcx, ${slot.operand}\t; derived pointer step`);
            }
            if (scale !== 1) lines.push(`\timul rcx, rcx, ${scale}`);
            lines.push(sign > 0
                ? `\tadd ${plan.reg}, rcx\t; derived pointer advance by step`
                : `\tsub ${plan.reg}, rcx\t; derived pointer advance by step`);
        }
    }
    return lines;
}
let compileSubtreeX86: ((token: Token, target: Target) => Assembly) | undefined;

// The facade registers its compile dispatch here so the
// while preheader can compile an invariant subtree once,
// out of its body position. Without it (a harness that
// drives the emitter table alone) no plan is formed.
export function setX86CompileSubtree(
    fn: (token: Token, target: Target) => Assembly,
): void {
    compileSubtreeX86 = fn;
}

function scanLoopTokens(root: Token, out: Token[]): void {
    if (root.simBody || root.type === "ref_block"
        || root.type === "word_block" || root.type === "sim") return;
    out.push(root);
    for (const child of root.childs) scanLoopTokens(child, out);
}

function affineIndex(token: Token, induction: VarDefinitionValue,
    assigned: Set<VarDefinitionValue>,
): { invariant: InvariantPart | undefined, coeff: number } | undefined {
    const node = unwrapSingle(token);
    const isInduction = (t: Token): boolean => {
        const w = unwrapSingle(t);
        return w.type === "word" && w.childs.length === 0
            && getWordDefinition(w.context, w.txt) === induction;
    };
    const invariantOk = (t: Token): boolean => {
        if (!isPureExpr(t)) return false;
        const toks: Token[] = [];
        scanLoopTokens(t, toks);
        return toks.every(x => x.type !== "at" && x.type !== "arrow"
            && x.type !== "div" && x.type !== "mod"
            && !(x.type === "word" && x.childs.length === 0
                && assigned.has(
                    getWordDefinition(x.context, x.txt) as never)));
    };
    if (isInduction(node)) return { invariant: undefined, coeff: 1 };
    if (node.type === "mult" && node.childs.length === 2) {
        for (const [a, b] of [[0, 1], [1, 0]] as const) {
            if (isInduction(node.childs[a])) {
                const lit = unwrapSingle(node.childs[b]);
                if (lit.type === "literal") {
                    const value = x86LiteralValue(lit);
                    if (value !== undefined && value <= 0xffffff) {
                        return { invariant: undefined, coeff: value };
                    }
                }
            }
        }
        return undefined;
    }
    if ((node.type === "plus" || node.type === "minus")
        && node.childs.length === 2) {
        const left = affineIndex(node.childs[0], induction, assigned);
        if (left !== undefined && invariantOk(node.childs[1])) {
            return node.type === "plus"
                ? { invariant: mergeInvariant(left.invariant, node.childs[1], "plus"),
                    coeff: left.coeff }
                : { invariant: mergeInvariant(left.invariant, node.childs[1], "minus"),
                    coeff: left.coeff };
        }
        if (node.type === "plus") {
            const right = affineIndex(node.childs[1], induction, assigned);
            if (right !== undefined && invariantOk(node.childs[0])) {
                return { invariant: mergeInvariant(node.childs[0], right.invariant, "plus"),
                    coeff: right.coeff };
            }
        }
        return undefined;
    }
    return undefined;
}

// Two invariant parts combine by compiling both and
// adding in the preheader; represented as a synthetic
// pair the preheader emitter walks. A single part is
// compiled as written.
type InvariantPart = Token | { plus: [InvariantPart, InvariantPart] }
    | { minus: [InvariantPart, InvariantPart] }
    | { neg: InvariantPart };
function mergeInvariant(a: InvariantPart | undefined,
    b: InvariantPart | undefined, op: "plus" | "minus",
): InvariantPart | undefined {
    if (a === undefined) return op === "plus" ? b : { neg: b! };
    if (b === undefined) return a;
    return op === "plus" ? { plus: [a, b] } : { minus: [a, b] };
}

function derivedPtrPlansForWhile(token: Token): DerivedPtrPlan[] {
    // No derived-pointer registers across a sideways
    // loop jump: the advance/restore points are the
    // structured ones a jump skips.
    if (loopBodyHasAnyJump(token)) return [];
    if (compileSubtreeX86 === undefined || token.childs.length !== 2) {
        return [];
    }
    const condToks: Token[] = [];
    const bodyToks: Token[] = [];
    scanLoopTokens(token.childs[0], condToks);
    scanLoopTokens(token.childs[1], bodyToks);
    const all = [...condToks, ...bodyToks];
    const clobberAll = all.some(t =>
        ["__prin", "emit", "cast_string", "str_join", "array",
            "record", "new", "poke", "asm", "error", "foreach",
            "foreach_field"].includes(t.type)
        || (t.type === "word" && (t.childs.length > 0
            || getWordDefinition(t.context, t.txt)?.type === "function")));
    if (clobberAll) return [];

    const assigned = new Set<VarDefinitionValue>();
    const steps = new Map<VarDefinitionValue,
        { toks: Token[], step: DerivedStep }>();
    const invalidStep = new Set<VarDefinitionValue>();
    const sameStep = (a: DerivedStep, b: DerivedStep): boolean =>
        a.sign === b.sign && a.literal === b.literal && a.def === b.def;
    const addStep = (def: VarDefinitionValue, tok: Token,
        step: DerivedStep) => {
        const existing = steps.get(def);
        if (existing === undefined) {
            steps.set(def, { toks: [tok], step });
        } else if (sameStep(existing.step, step)) {
            existing.toks.push(tok);
        } else {
            invalidStep.add(def);
        }
    };
    const wordDefOf = (t: Token): VarDefinitionValue | undefined => {
        const w = unwrapSingle(t);
        if (w.type !== "word" || w.childs.length !== 0) return undefined;
        const def = getWordDefinition(w.context, w.txt);
        return def?.type === "value" ? def : undefined;
    };
    for (const t of bodyToks) {
        if (t.type === "inc" || t.type === "dec") {
            const def = wordDefOf(t.childs[0]);
            if (def !== undefined) {
                addStep(def, t, {
                    sign: t.type === "inc" ? 1 : -1, literal: 1,
                });
            }
            continue;
        }
        if (t.type !== "set_word" && t.type !== "lit_word") continue;
        const def = getWordDefinition(t.context, t.txt);
        if (def?.type !== "value") continue;
        // v: v + step, v: step + v, v: v - step, with
        // step a literal or a plain variable; any other
        // assignment makes v assigned, not an induction.
        let stepped = false;
        const child = t.childs.length === 1
            ? unwrapSingle(t.childs[0]) : undefined;
        if (t.type === "set_word" && child !== undefined
            && (child.type === "plus" || child.type === "minus")
            && child.childs.length === 2) {
            for (const [vSide, sSide] of [[0, 1], [1, 0]] as const) {
                if (child.type === "minus" && vSide !== 0) continue;
                if (wordDefOf(child.childs[vSide]) !== def) continue;
                const stepTok = unwrapSingle(child.childs[sSide]);
                const literal = x86LiteralValue(stepTok);
                const stepDef = wordDefOf(stepTok);
                if (literal !== undefined && literal <= 0xffffff) {
                    addStep(def, t, {
                        sign: child.type === "plus" ? 1 : -1, literal,
                    });
                    stepped = true;
                } else if (stepDef !== undefined && stepDef !== def
                    && !isPairType(stepDef.out)
                    && !isNewIntType(stepDef.out)) {
                    addStep(def, t, {
                        sign: child.type === "plus" ? 1 : -1,
                        def: stepDef, token: stepTok,
                    });
                    stepped = true;
                }
                break;
            }
        }
        if (!stepped) assigned.add(def);
    }
    for (const def of invalidStep) steps.delete(def);
    if (steps.size === 0) return [];

    const hasChange = all.some(t => t.type === "change");
    const hasDivMod = all.some(t => t.type === "div" || t.type === "mod");
    const freeRegs = ["r11",
        ...(!hasChange ? ["r10"] : []),
        ...(!hasChange ? ["r9"] : []),
        ...(!hasChange && !hasDivMod ? ["r8"] : []),
    ].filter(reg => !derivedActiveRegs.includes(reg));
    // Nested loops: the enclosing plan may hold r11 and a
    // change body excludes r10/r9/r8 above, yet when every
    // change in this loop becomes a derived store none of
    // them is touched by the plain change path (index in
    // r10, value in r8, pair length in r9), so those
    // registers are free for this loop's pointers. The
    // coverage check after plan selection enforces it;
    // r8 still refuses div/mod in the loop.
    const extendedRegs = ["r11", "r10", "r9",
        ...(!hasDivMod ? ["r8"] : []),
    ].filter(reg => !derivedActiveRegs.includes(reg));
    if (extendedRegs.length === 0) return [];

    // The induction variable with the most affine
    // accesses wins; other stepped variables count as
    // assigned for invariance, and a variable step must
    // itself be invariant in this loop.
    let best: DerivedPtrPlan[] = [];
    for (const [induction, { toks: stepToks, step }] of steps) {
        // Only a full-width Number induction: a narrower
        // type wraps in its register while the pointer
        // would keep advancing past the wrap.
        if (assigned.has(induction) || induction.out !== "number") {
            continue;
        }
        const assignedHere = new Set(assigned);
        for (const other of steps.keys()) {
            if (other !== induction) assignedHere.add(other);
        }
        if (step.def !== undefined
            && (assignedHere.has(step.def) || steps.has(step.def))) {
            continue;
        }
        const plans: DerivedPtrPlan[] = [];
        for (const t of bodyToks) {
            // at, or change with proven bounds and a pure
            // value (the trap semantics stay with the
            // plain form wherever the proof is absent).
            const isChange = t.type === "change" && t.childs.length === 3
                && isPureExpr(t.childs[2]) && changeBoundsProven(t);
            if (!((t.type === "at" && t.childs.length === 2) || isChange)) {
                continue;
            }
            const pair = plainPairVar(t.childs[0]);
            if (pair === undefined || assignedHere.has(pair.def)) continue;
            const childType = getReturnTypeOfAWord(t.childs[0]);
            if (!isArrayLikeType(childType)) continue;
            const elem = elemSize(childType[1]);
            if (elem !== 1 && elem !== 4 && elem !== 8) continue;
            if (isPairType(childType[1])) continue;
            const affine = affineIndex(t.childs[1], induction, assignedHere);
            if (affine === undefined || affine.coeff === 0) continue;
            const stepBytes = affine.coeff * elem;
            if (stepBytes > 0x7fffffff) continue;
            plans.push({
                access: t,
                reg: "",
                stepBytes,
                step,
                invariant: affine.invariant,
                coeff: affine.coeff,
                induction,
                inductionToken: stepToks[0].type === "inc"
                    || stepToks[0].type === "dec"
                    ? unwrapSingle(stepToks[0].childs[0]) : stepToks[0],
                pairChild: pair.child,
                pairDef: pair.def,
                elem,
            });
        }
        if (plans.length > best.length) best = plans;
    }
    let chosen = best.slice(0, extendedRegs.length);
    const changeToks = bodyToks.filter(t => t.type === "change");
    const allChangesCovered = changeToks.every(t =>
        chosen.some(plan => plan.access === t));
    if (!allChangesCovered) chosen = best.slice(0, freeRegs.length);
    const regs = allChangesCovered ? extendedRegs : freeRegs;
    chosen.forEach((plan, index) => {
        plan.reg = regs[index];
        derivedAccessPlans.set(plan.access, plan);
    });
    if (chosen.length > 0) {
        const induction = chosen[0].induction;
        for (const stepTok of steps.get(induction)?.toks ?? []) {
            derivedIncPlans.set(stepTok, chosen);
        }
    }
    return chosen;
}

function invariantAsm(part: InvariantPart | undefined,
    target: Target): Assembly {
    if (part === undefined) return ["\txor eax, eax\t; derived pointer invariant 0"];
    if (typeof part === "object" && "plus" in part) {
        return [
            ...invariantAsm(part.plus[0], target),
            "\tpush rax\t; derived pointer invariant part",
            ...invariantAsm(part.plus[1], target),
            "\tpop rcx",
            "\tadd rax, rcx",
        ];
    }
    if (typeof part === "object" && "neg" in part) {
        return [...invariantAsm(part.neg, target), "\tneg rax\t; derived pointer invariant"];
    }
    if (typeof part === "object" && "minus" in part) {
        return [
            ...invariantAsm(part.minus[1], target),
            "\tpush rax\t; derived pointer invariant part",
            ...invariantAsm(part.minus[0], target),
            "\tpop rcx",
            "\tsub rax, rcx",
        ];
    }
    return compileSubtreeX86!(part as Token, target);
}

function derivedPreheaderAsm(plans: DerivedPtrPlan[],
    target: Target): Assembly {
    const lines: Assembly = [];
    for (const plan of plans) {
        lines.push(...invariantAsm(
            plan.invariant, target));
        // rax = invariant; add coeff * induction.
        const promoted = promotedRegs.get(plan.induction);
        if (promoted !== undefined) {
            if (plan.coeff === 1) {
                lines.push(`\tadd rax, ${promoted}\t; derived pointer index`);
            } else if ([2, 4, 8].includes(plan.coeff)) {
                lines.push(
                    `\tlea rax, [rax + ${promoted} * ${plan.coeff}]\t; derived pointer index`);
            } else {
                lines.push(
                    `\tmov rcx, ${promoted}\t; derived pointer induction`,
                    `\timul rcx, rcx, ${plan.coeff}`,
                    "\tadd rax, rcx",
                );
            }
        } else {
            const { lines: slotLines, operand } =
                slotOperand(plan.inductionToken, plan.induction, 0);
            lines.push(...slotLines, `\tmov rcx, ${operand}\t; derived pointer induction`);
            if (plan.coeff !== 1) {
                lines.push(`\timul rcx, rcx, ${plan.coeff}`);
            }
            lines.push("\tadd rax, rcx");
        }
        if (plan.elem === 4) lines.push("\tshl rax, 2\t; derived pointer scale");
        if (plan.elem === 8) lines.push("\tshl rax, 3\t; derived pointer scale");
        const { lines: baseLines, operand } =
            slotOperand(plan.pairChild, plan.pairDef, 0);
        lines.push(
            ...baseLines,
            `\tmov ${plan.reg}, ${operand}\t; derived pointer base`,
            `\tadd ${plan.reg}, rax\t; derived pointer`,
        );
    }
    return lines;
}

function atEmitter(): X86Emitter {
    const direct = (token: Token) => {
        const pair = plainPairVar(token.childs[0]);
        return pair !== undefined && isPureExpr(token.childs[1])
            ? pair : undefined;
    };

    return {
        childPrelude: (token, childIndex) =>
            derivedAccessPlans.has(token) ? undefined
            : childIndex === 0 && direct(token) !== undefined ? undefined : [],

        childEpilogue: (token, childIndex) => {
            if (derivedAccessPlans.has(token)) return [];
            if (childIndex !== 0 || direct(token) !== undefined) return [];
            spillDepth++;
            return ["\tpush rax\t; spill array/string address"];
        },

        emit: (token) => {
            const derived = derivedAccessPlans.get(token);
            if (derived !== undefined) {
                const childType = getReturnTypeOfAWord(token.childs[0]);
                const type = (childType as [string, ValueType])[1];
                return [
                    `\tlea rcx, [${derived.reg}]\t; derived pointer element`,
                    ...loadFromSlotAsm(type),
                ];
            }
            const pair = direct(token);
            if (pair === undefined) spillDepth--;
            const baseLines: Assembly = pair !== undefined
                ? (() => {
                    const { lines, operand } = slotOperand(pair.child, pair.def, 0);
                    return [...lines, `\tmov rcx, ${operand}\t; array/string base`];
                })()
                : ["\tpop rcx\t; array/string address"];
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (childType === "string"
                || (childType instanceof Array && childType[0] === "word")) {
                spillDepth += 2;
                const lines: Assembly = [
                    ...baseLines,
                    "\tlea rcx, [rcx + rax]\t; character address",
                    "\tmovzx eax, BYTE PTR [rcx]",
                    "\tpush rcx",
                    "\tpush rax",
                    "\tmov edi, 1",
                    ...allocCallAsm(),
                    "\tpop rcx\t; the character",
                    "\tmov BYTE PTR [rax], cl",
                    "\tpop rcx\t; character address in the original",
                    "\tmov edx, 1",
                ];
                spillDepth -= 2;
                return lines;
            }
            if (!isArrayLikeType(childType)) {
                logError(token.loc,
                    `'at' of ${humanReadableType(childType)} on x86, compiler error`);
                exit();
            }
            const type = childType[1];
            if (elemSize(type) === 1) {
                return [
                    ...baseLines,
                    "\tlea rcx, [rcx + rax]\t; packed element",
                    ...loadFromSlotAsm(type),
                ];
            }
            if (elemSize(type) === 4 || elemSize(type) === 8) {
                // Scaled-index addressing folds the
                // index scaling into the load; rcx is
                // left at the element slot for the addr
                // emitter.
                return [
                    ...baseLines,
                    `\tlea rcx, [rcx + rax * ${elemSize(type)}]\t; element slot`,
                    ...loadFromSlotAsm(type),
                ];
            }
            return [
                ...baseLines,
                "\tshl rax, 4\t; index * element size",
                "\tadd rcx, rax",
                ...loadFromSlotAsm(type),
            ];
        },
    };
}

// Bounds-check elimination for change, proof only. A
// change site drops its check when three facts are all
// proven at compile time: the array variable has one
// known length for the whole program (every assignment
// to it is the same sized allocation, block, rom table
// or string literal, and its address is never taken),
// the index expression has a sound unsigned upper bound
// (literal, Byte/Bool typing, mod/band by a constant, or
// a read guarded by an enclosing while/if/either
// comparison against a literal), and that bound is below
// the length. Guards are invalidated by assignment,
// inc/dec, any function call (a callee can assign a
// captured variable) and inline asm. This is the x86
// analogue of the zp guard stamps in analyzeZpByteRanges,
// kept literal-bound only: the zp intervals cap Number
// at 16 bits, which is not this backend's width, so they
// are not reused here. Anything unproven keeps the
// check, and the trap semantics are unchanged there.
const boundsProvenChanges = new WeakSet<Token>();
const boundsAnalyzedRoots = new WeakSet<Token>();

function x86ValueDef(token: Token): VarDefinitionValue | undefined {
    if (token.type !== "word" && token.type !== "set_word"
        && token.type !== "lit_word") return undefined;
    const def = getWordDefinition(token.context, token.txt);
    return def?.type === "value" ? def : undefined;
}

function x86LiteralValue(token: Token): number | undefined {
    const child = unwrapSingle(token);
    if (child.type !== "literal") return undefined;
    if (child.out === "bool") return child.txt === "true" ? 1 : 0;
    if (child.out !== "number" && child.out !== "long"
        && child.out !== "byte") return undefined;
    const value = parseLiteralBigInt(child.txt);
    return value >= 0n && value < (1n << 53n) ? Number(value) : undefined;
}

function analyzeX86BoundsProofs(root: Token) {
    if (boundsAnalyzedRoots.has(root)) return;
    boundsAnalyzedRoots.add(root);
    const knownLengths = new Map<Token, number>();
    const unknownLengths = new Set<Token>();
    const scanLengths = (token: Token) => {
        if (token.simBody || token.type === "word_block") return;
        if (token.type === "addr" && token.childs.length === 1) {
            const def = x86ValueDef(unwrapSingle(token.childs[0]));
            if (def !== undefined) {
                unknownLengths.add(def.token);
                knownLengths.delete(def.token);
            }
        }
        if ((token.type === "set_word" || token.type === "lit_word")
            && token.childs.length === 1) {
            const def = x86ValueDef(token);
            if (def !== undefined && isPairType(def.internalType)) {
                const child = unwrapSingle(token.childs[0]);
                let length: number | undefined;
                if (child.type === "rom_array") {
                    length = romArrayBytes(child).length;
                } else if (child.type === "array"
                    && child.childs.length === 1
                    && child.childs[0].type === "array_block") {
                    length = child.childs[0].childs.length;
                } else if (child.type === "array"
                    && child.childs.length === 2) {
                    length = x86LiteralValue(child.childs[0]);
                } else if (child.type === "literal"
                    && child.out === "string") {
                    length = child.txt.length;
                }
                if (length === undefined
                    || (knownLengths.has(def.token)
                        && knownLengths.get(def.token) !== length)) {
                    unknownLengths.add(def.token);
                    knownLengths.delete(def.token);
                } else if (!unknownLengths.has(def.token)) {
                    knownLengths.set(def.token, length);
                }
            }
        }
        for (const child of token.childs) scanLengths(child);
    };
    scanLengths(root);

    const indexHi = (token: Token,
        guards: Map<Token, number>): number | undefined => {
        const child = unwrapSingle(token);
        const literal = x86LiteralValue(child);
        if (literal !== undefined) return literal;
        if (child.type === "word" && child.childs.length === 0) {
            const def = x86ValueDef(child);
            if (def === undefined) return undefined;
            const guarded = guards.get(def.token);
            if (guarded !== undefined) return guarded;
            if (def.internalType === "byte") return 255;
            if (def.internalType === "bool") return 1;
            return undefined;
        }
        if (child.type === "cast_byte" && child.childs.length === 1) {
            return 255;
        }
        if (child.childs.length === 2) {
            const right = x86LiteralValue(child.childs[1]);
            if (child.type === "mod" && right !== undefined && right > 0) {
                return right - 1;
            }
            if (child.type === "band" && right !== undefined) return right;
            const leftHi = indexHi(child.childs[0], guards);
            const rightHi = indexHi(child.childs[1], guards);
            if (leftHi === undefined || rightHi === undefined) {
                return undefined;
            }
            if (child.type === "plus" && leftHi + rightHi < 2 ** 53) {
                return leftHi + rightHi;
            }
            if (child.type === "mult" && leftHi * rightHi < 2 ** 53) {
                return leftHi * rightHi;
            }
            if (child.type === "minus" && right === 0) return leftHi;
        }
        return undefined;
    };

    const guardOf = (cond: Token):
        { def: VarDefinitionValue, hi: number } | undefined => {
        const token = unwrapSingle(cond);
        if (token.childs.length !== 2) return undefined;
        const wordSide = (side: Token) => {
            const inner = unwrapSingle(side);
            if (inner.type !== "word" || inner.childs.length !== 0) {
                return undefined;
            }
            const def = x86ValueDef(inner);
            // Unsigned index types only: a signed variable
            // below the bound can still be negative, and
            // the check being removed is unsigned.
            return def !== undefined
                && (def.internalType === "number"
                    || def.internalType === "long"
                    || def.internalType === "byte"
                    || def.internalType === "bool")
                ? def : undefined;
        };
        if (token.type === "lt" || token.type === "lteq") {
            const def = wordSide(token.childs[0]);
            const bound = x86LiteralValue(token.childs[1]);
            if (def !== undefined && bound !== undefined) {
                return { def, hi: bound - (token.type === "lt" ? 1 : 0) };
            }
        }
        if (token.type === "gt" || token.type === "gteq") {
            const def = wordSide(token.childs[1]);
            const bound = x86LiteralValue(token.childs[0]);
            if (def !== undefined && bound !== undefined) {
                return { def, hi: bound - (token.type === "gt" ? 1 : 0) };
            }
        }
        return undefined;
    };

    type Invalidated = { assigned: Set<Token>, cleared: boolean };
    // Syntactic invalidation scan of a loop body, for the
    // repetition problem: a guard from outside the loop
    // does not hold at a statement early in the body if a
    // later statement in the same body assigns the guarded
    // variable or calls out, because the next iteration
    // reaches the statement after that assignment. The
    // loop condition's own guard is exempt: it is
    // rechecked before every iteration, and sequence
    // stamping still deletes it after an assignment or
    // call between the check and the change.
    const collectInvalidated = (token: Token): Invalidated => {
        const result: Invalidated = { assigned: new Set(), cleared: false };
        const scan = (t: Token) => {
            if (t.simBody || t.type === "word_block"
                || t.type === "ref_block") return;
            const assigned = (t.type === "set_word"
                || t.type === "lit_word")
                ? x86ValueDef(t)
                : (t.type === "inc" || t.type === "dec")
                    && t.childs.length === 1
                    ? x86ValueDef(unwrapSingle(t.childs[0]))
                    : undefined;
            if (assigned !== undefined) result.assigned.add(assigned.token);
            if ((t.type === "word"
                && getWordDefinition(t.context, t.txt)?.type
                    === "function")
                || t.type === "asm") {
                result.cleared = true;
            }
            for (const child of t.childs) scan(child);
        };
        scan(token);
        return result;
    };
    // Stamp returns what the subtree may have invalidated
    // (assigned definitions, or a call/asm clearing every
    // guard), so a guarded body that assigns the guarded
    // variable also invalidates the outer guard after the
    // loop or branch: the body may have run.
    const stamp = (token: Token, guards: Map<Token, number>): Invalidated => {
        const none: Invalidated = { assigned: new Set(), cleared: false };
        if (token.simBody || token.type === "word_block") return none;
        if (token.type === "change" && token.childs.length === 3) {
            const pair = plainPairVar(token.childs[0]);
            const length = pair === undefined
                ? undefined : knownLengths.get(pair.def.token);
            const hi = length === undefined
                ? undefined : indexHi(token.childs[1], guards);
            if (length !== undefined && hi !== undefined && hi < length) {
                boundsProvenChanges.add(token);
            }
        }
        const withGuard = (cond: Token): Map<Token, number> => {
            const found = guardOf(cond);
            if (found === undefined || found.hi < 0) return new Map(guards);
            const inner = new Map(guards);
            const existing = inner.get(found.def.token);
            inner.set(found.def.token,
                existing === undefined
                    ? found.hi : Math.min(existing, found.hi));
            return inner;
        };
        const apply = (invalidated: Invalidated) => {
            if (invalidated.cleared) guards.clear();
            for (const def of invalidated.assigned) guards.delete(def);
        };
        const merge = (a: Invalidated, b: Invalidated): Invalidated => ({
            assigned: new Set([...a.assigned, ...b.assigned]),
            cleared: a.cleared || b.cleared,
        });
        if ((token.type === "while" || token.type === "if")
            && token.childs.length === 2) {
            const condInvalidated = stamp(token.childs[0], guards);
            apply(condInvalidated);
            const bodyGuards = withGuard(token.childs[0]);
            if (token.type === "while") {
                const repeated = collectInvalidated(token.childs[1]);
                const condDef = guardOf(token.childs[0])?.def.token;
                if (repeated.cleared) {
                    for (const def of [...bodyGuards.keys()]) {
                        if (def !== condDef) bodyGuards.delete(def);
                    }
                }
                for (const def of repeated.assigned) {
                    if (def !== condDef) bodyGuards.delete(def);
                }
            }
            const bodyInvalidated = stamp(token.childs[1], bodyGuards);
            apply(bodyInvalidated);
            return merge(condInvalidated, bodyInvalidated);
        }
        if (token.type === "either" && token.childs.length === 3) {
            const condInvalidated = stamp(token.childs[0], guards);
            apply(condInvalidated);
            const thenInvalidated = stamp(
                token.childs[1], withGuard(token.childs[0]));
            const elseInvalidated = stamp(
                token.childs[2], new Map(guards));
            apply(thenInvalidated);
            apply(elseInvalidated);
            return merge(condInvalidated,
                merge(thenInvalidated, elseInvalidated));
        }
        if (token.type === "foreach") {
            const repeated = collectInvalidated(token);
            const bodyGuards = new Map(guards);
            if (repeated.cleared) bodyGuards.clear();
            for (const def of repeated.assigned) bodyGuards.delete(def);
            let invalidated = none;
            for (const child of token.childs) {
                invalidated = merge(invalidated,
                    stamp(child, bodyGuards));
            }
            apply(invalidated);
            return invalidated;
        }
        if (token.type === "ref_block") {
            for (const child of token.childs) stamp(child, new Map());
            return none;
        }
        let invalidated = none;
        for (const child of token.childs) {
            const childInvalidated = stamp(child, guards);
            apply(childInvalidated);
            invalidated = merge(invalidated, childInvalidated);
        }
        const assigned = (token.type === "set_word"
            || token.type === "lit_word")
            ? x86ValueDef(token)
            : (token.type === "inc" || token.type === "dec")
                && token.childs.length === 1
                ? x86ValueDef(unwrapSingle(token.childs[0]))
                : undefined;
        if (assigned !== undefined) {
            guards.delete(assigned.token);
            invalidated.assigned.add(assigned.token);
        }
        const isCall = token.type === "word"
            && getWordDefinition(token.context, token.txt)?.type
                === "function";
        if (isCall || token.type === "asm") {
            guards.clear();
            invalidated.cleared = true;
        }
        return invalidated;
    };
    stamp(root, new Map());
}

function changeBoundsProven(token: Token): boolean {
    let root = token;
    while (root.parent !== undefined) root = root.parent;
    analyzeX86BoundsProofs(root);
    return boundsProvenChanges.has(token);
}

// change arr i value: the index is checked against the
// length before the value evaluates (the simulator's
// order), trapping clearly out of range, unless the
// bounds proof above shows the index inside a known
// length, in which case the check is not emitted.
function changeEmitter(): X86Emitter {
    const direct = (token: Token) => {
        const pair = plainPairVar(token.childs[0]);
        return pair !== undefined && isPureExpr(token.childs[1])
            && isPureExpr(token.childs[2]) ? pair : undefined;
    };

    return {
        childPrelude: (token, childIndex) => {
            if (derivedAccessPlans.has(token)) {
                return childIndex === 2 ? [] : undefined;
            }
            if (childIndex === 0) {
                return direct(token) !== undefined ? undefined : [];
            }
            if (childIndex !== 2) return [];
            spillDepth++;
            if (changeBoundsProven(token)) {
                return ["\tpush rax\t; spill index, bounds proven"];
            }
            const pair = direct(token);
            if (pair !== undefined) {
                const { lines, operand } = slotOperand(pair.child, pair.def, 1);
                return [
                    ...lines,
                    `\tcmp rax, ${operand}\t; index against length`,
                    "\tjae __cazz_bounds_fail",
                    "\tpush rax\t; spill index",
                ];
            }
            return [
                "\tcmp rax, QWORD PTR [rsp]\t; index against length",
                "\tjae __cazz_bounds_fail",
                "\tpush rax\t; spill index",
            ];
        },

        childEpilogue: (token, childIndex) => {
            if (derivedAccessPlans.has(token)) return [];
            if (childIndex !== 0 || direct(token) !== undefined) return [];
            spillDepth += 2;
            return [
                "\tpush rax\t; spill array address",
                "\tpush rdx\t; spill array length",
            ];
        },

        emit: (token) => {
            const childType = getReturnTypeOfAWord(token.childs[0]);
            if (!isArrayLikeType(childType)) {
                logError(token.loc,
                    `'change' of ${humanReadableType(childType)} on x86, compiler error`);
                exit();
            }
            const type = childType[1];
            const derived = derivedAccessPlans.get(token);
            if (derived !== undefined) {
                return [derived.elem === 1
                    ? `\tmov BYTE PTR [${derived.reg}], al\t; derived pointer store`
                    : derived.elem === 4
                    ? `\tmov DWORD PTR [${derived.reg}], eax\t; derived pointer store`
                    : `\tmov QWORD PTR [${derived.reg}], rax\t; derived pointer store`];
            }
            const pair = direct(token);
            if (pair !== undefined) {
                spillDepth -= 1;
                const { lines, operand } = slotOperand(pair.child, pair.def, 0);
                // The index goes in r10, not rcx: slotOperand's
                // static-link walk for a captured pair uses rcx
                // and would clobber the index before the store.
                if (elemSize(type) === 1) {
                    return [
                        "\tmov r8, rax\t; value",
                        "\tpop r10\t; index",
                        ...lines,
                        `\tmov rax, ${operand}\t; array base`,
                        "\tmov BYTE PTR [rax + r10], r8b",
                    ];
                }
                if (elemSize(type) === 4 || elemSize(type) === 8) {
                    return [
                        "\tmov r8, rax\t; value",
                        "\tpop r10\t; index",
                        ...lines,
                        `\tmov rax, ${operand}\t; array base`,
                        ...heapEscapeAsm(type, "r8"),
                        ...(soleOwnerElemChanges.has(token)
                            ? heapReleaseOldAsm("[rax + r10 * 8]", "r8") : []),
                        elemSize(type) === 4
                            ? "\tmov DWORD PTR [rax + r10 * 4], r8d"
                            : "\tmov QWORD PTR [rax + r10 * 8], r8",
                        ...moveZeroSourceAsm(token),
                    ];
                }
                return [
                    "\tmov r8, rax\t; value",
                    "\tmov r9, rdx",
                    "\tpop r10\t; index",
                    ...lines,
                    `\tmov rax, ${operand}\t; array base`,
                    "\tlea rax, [rax + r10 * 8]",
                    "\tlea rax, [rax + r10 * 8]\t; element slot, 16-byte elements",
                    ...heapEscapeAsm(type, "r8"),
                    ...(soleOwnerElemChanges.has(token)
                        ? heapReleaseOldAsm("[rax]", "r8") : []),
                    "\tmov QWORD PTR [rax], r8",
                    "\tmov QWORD PTR [rax + 8], r9",
                    ...moveZeroSourceAsm(token),
                ];
            }
            spillDepth -= 3;
            if (elemSize(type) === 1) {
                return [
                    "\tmov r8, rax\t; value",
                    "\tpop rcx\t; index",
                    "\tpop rdx\t; length, checked already",
                    "\tpop rax\t; array address",
                    "\tmov BYTE PTR [rax + rcx], r8b",
                ];
            }
            if (elemSize(type) === 4 || elemSize(type) === 8) {
                return [
                    "\tmov r8, rax\t; value",
                    "\tpop rcx\t; index",
                    "\tpop rdx\t; length, checked already",
                    "\tpop rax\t; array address",
                    ...heapEscapeAsm(type, "r8"),
                    ...(soleOwnerElemChanges.has(token)
                        ? heapReleaseOldAsm("[rax + rcx * 8]", "r8") : []),
                    elemSize(type) === 4
                        ? "\tmov DWORD PTR [rax + rcx * 4], r8d"
                        : "\tmov QWORD PTR [rax + rcx * 8], r8",
                    ...moveZeroSourceAsm(token),
                ];
            }
            return [
                "\tmov r8, rax\t; value",
                "\tmov r9, rdx",
                "\tpop rcx\t; index",
                "\tpop rdx\t; length, checked already",
                "\tpop rax\t; array address",
                "\tshl rcx, 4",
                "\tadd rcx, rax",
                // Pair elements escape like every other
                // aggregate store (Tommaso, 2026-12-31):
                // this generic path missed it, so a string
                // stored by an impure value expression
                // (env/args building their array) was freed
                // at the allocating scope's exit while the
                // array still pointed at it.
                ...heapEscapeAsm(type, "r8"),
                ...(soleOwnerElemChanges.has(token)
                    ? heapReleaseOldAsm("[rcx]", "r8") : []),
                "\tmov QWORD PTR [rcx], r8",
                "\tmov QWORD PTR [rcx + 8], r9",
                ...moveZeroSourceAsm(token),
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
function foreachFieldEmitter(): X86Emitter {
    return {
        emit: (token) => {
            logError(token.loc, `foreach-field is only available in the simulator and at compile time inside macros for now, not on this target yet`);
            exit();
        },
    };
}

function foreachEmitter(): X86Emitter {
    return {
        childPrelude: (token, childIndex) => {
            if (childIndex === 1 || childIndex === 2) return undefined;
            if (childIndex !== 3) return [];

            const info = token.foreachInfo!;
            const slots = foreachSlots.get(token)!;
            const isString = info.iterableType === "string";
            const size = isString ? 1 : elemSize(info.elementType);
            // Concrete labels + a jump frame only when
            // the body jumps sideways; otherwise the
            // @-numbered form, byte-identical.
            const jumpId = loopBodyHasAnyJump(token)
                ? branchCounter++ : undefined;
            if (jumpId !== undefined) {
                token.loopJumpLabels = {
                    start: `.Lforeach_start_${jumpId}`,
                    end: `.Lforeach_end_${jumpId}`,
                    step: `.Lforeach_next_${jumpId}`,
                };
                loopJumpFrames.push({
                    exit: token.loopJumpLabels.end,
                    next: token.loopJumpLabels.step,
                });
            }
            const startLabel = jumpId !== undefined
                ? token.loopJumpLabels!.start : ".Lforeach_start_@";
            const endLabel = jumpId !== undefined
                ? token.loopJumpLabels!.end : ".Lforeach_end_@";
            const lines: Assembly = [
                `\tmov QWORD PTR [rbp - ${slots.cursor}], rax\t; foreach cursor`,
                ...(size === 1 ? [] : [`\timul rdx, rdx, ${size}`]),
                "\tadd rdx, rax",
                `\tmov QWORD PTR [rbp - ${slots.end}], rdx\t; foreach end`,
                `\tmov QWORD PTR [rbp - ${slots.index}], 0`,
                // Loop-head alignment: see the while emitter.
                "\t.p2align 4",
                `${startLabel}:`,
                `\tmov rcx, QWORD PTR [rbp - ${slots.cursor}]`,
                `\tcmp rcx, QWORD PTR [rbp - ${slots.end}]`,
                `\tjae ${endLabel}`,
            ];

            const valueDef = foreachBinderDef(token, info.valueName);
            if (valueDef !== undefined) {
                if (isString) {
                    spillDepth += 1;
                    lines.push(
                        "\tmovzx eax, BYTE PTR [rcx]",
                        "\tpush rax",
                        "\tmov edi, 1",
                        ...allocCallAsm(),
                        "\tpop rcx\t; the character",
                        "\tmov BYTE PTR [rax], cl",
                        "\tmov edx, 1",
                    );
                    spillDepth -= 1;
                } else {
                    lines.push(...loadFromSlotAsm(info.elementType));
                }
                lines.push(...storeVarAsm(token, valueDef));
            }

            const indexDef = foreachBinderDef(token, info.indexName);
            if (indexDef !== undefined) {
                lines.push(
                    `\tmov rax, QWORD PTR [rbp - ${slots.index}]`,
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
            if (loopBodyHasAnyJump(token)) {
                loopJumpFrames.pop();
                const labels = token.loopJumpLabels!;
                return [
                    ...(loopBodyHasJump(token, "loop_next")
                        ? [`${labels.step}:`] : []),
                    `\tadd QWORD PTR [rbp - ${slots.cursor}], ${size}`,
                    `\tinc QWORD PTR [rbp - ${slots.index}]`,
                    `\tjmp ${labels.start}`,
                    `${labels.end}:`,
                ];
            }
            return [
                `\tadd QWORD PTR [rbp - ${slots.cursor}], ${size}`,
                `\tinc QWORD PTR [rbp - ${slots.index}]`,
                "\tjmp .Lforeach_start_@",
                ".Lforeach_end_@:",
            ];
        },
    };
}

// struct Name [fields]: a declaration, no code. The
// field block is data for the layout and descriptors.
function structEmitter(): X86Emitter {
    return {
        childPrelude: () => undefined,
        emit: (token) => [`\t; struct '${token.childs[0].txt}' declared`],
    };
}

// new Name [fields]: the name child is data, the record
// child builds the value.
function newEmitter(): X86Emitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 0 ? undefined : [],
        emit: () => [],
    };
}

// A record under new: allocate zero-filled arena space
// and push its address for the field definitions to
// store through (see litWordEmitter); the emit pops it
// back as the struct value. Missing fields stay zero.
function recordEmitter(): X86Emitter {
    return {
        prelude: (token) => {
            const size = structSize(token, token.parent?.out);
            const lines: Assembly = [
                `\tmov edi, ${size}\t; record of ${humanReadableType(token.parent?.out)}`,
                ...allocCallAsm(),
                "\tpush rax\t; record being built",
            ];
            spillDepth++;
            return lines;
        },

        emit: () => {
            spillDepth--;
            return ["\tpop rax\t; the record address"];
        },
    };
}

// record -> field: load from the field slot, rcx left
// at the slot for the addr emitter.
function arrowEmitter(): X86Emitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 1 ? undefined : [],

        emit: (token) => {
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const field = fieldInfo(token, structType, token.childs[1].txt);
            return [
                "\tmov rcx, rax\t; record address",
                ...loadFromSlotAsm(field.type, field.offset),
            ];
        },
    };
}

// record -> field: value. The record address is
// spilled while the value evaluates.
function setArrowEmitter(): X86Emitter {
    return {
        childPrelude: (_token, childIndex) =>
            childIndex === 1 ? undefined : [],

        childEpilogue: (_token, childIndex) => {
            if (childIndex !== 0) return [];
            spillDepth++;
            return ["\tpush rax\t; spill record address"];
        },

        emit: (token) => {
            spillDepth--;
            const structType = getReturnTypeOfAWord(token.childs[0]);
            const field = fieldInfo(token, structType, token.childs[1].txt);
            const release = isSoleOwnerField(
                token, structType, token.childs[1].txt)
                ? heapReleaseOldAsm(
                    `QWORD PTR [rcx${field.offset === 0 ? "" : ` + ${field.offset}`}]`)
                : [];
            return [
                "\tpop rcx\t; record address",
                ...heapEscapeAsm(field.type),
                ...release,
                ...storeToSlotAsm(field.type, field.offset),
                ...moveZeroSourceAsm(token),
            ];
        },
    };
}

// poke/peek: one byte at a real 64-bit process
// address, with the declared low-64-KiB trap (the
// C64/VCS hardware space is never mapped here).
function pokeEmitter(): X86Emitter {
    return {
        childEpilogue: (_token, childIndex) => {
            if (childIndex !== 0) return [];
            spillDepth++;
            return ["\tpush rax\t; spill poke address"];
        },

        emit: () => {
            spillDepth--;
            return [
                "\tpop rcx",
                "\tcmp rcx, 65536",
                "\tjb __cazz_lowaddr_fail",
                "\tmov BYTE PTR [rcx], al",
            ];
        },
    };
}

function peekEmitter(): X86Emitter {
    return {
        emit: () => [
            "\tcmp rax, 65536",
            "\tjb __cazz_lowaddr_fail",
            "\tmovzx eax, BYTE PTR [rax]",
        ],
    };
}

// !str / !word: identity on a string/word, decimal
// digits for a number, Y/N for a bool, both fresh
// arena strings.
function castStringEmitter(): X86Emitter {
    return {
        emit: (token) => {
            const type = getReturnTypeOfAWord(token.childs[0]);
            if (type === "string"
                || (type instanceof Array && type[0] === "word")) {
                return ["\t; already a string pair"];
            }
            if (type === "bool") {
                usedRuntime.add("bool2str");
                return runtimeCallAsm("__cazz_bool_to_str");
            }
            if (type === "number" || type === "byte"
                || type === "long" || type === "addr"
                || type === "2long") {
                usedRuntime.add("num2str");
                return runtimeCallAsm("__cazz_num_to_str");
            }
            if (isSignedType(type)) {
                usedRuntime.add("snum2str");
                return [
                    ...signExtendAsm("rax", type),
                    ...runtimeCallAsm("__cazz_snum_to_str"),
                ];
            }
            logError(token.loc,
                `'${token.txt}' of ${humanReadableType(type)} cannot convert to a string on x86`);
            exit();
        },
    };
}

// left . right: fresh arena concatenation, always a
// copy (the simulator's in-place extension is an
// optimisation, not semantics a program may rely on
// beyond the resulting pair).
function strJoinEmitter(): X86Emitter {
    return {
        childEpilogue: (_token, childIndex) => {
            if (childIndex !== 0) return [];
            spillDepth += 2;
            return [
                "\tpush rax\t; spill left string address",
                "\tpush rdx\t; spill left string length",
            ];
        },

        emit: () => {
            spillDepth -= 2;
            usedRuntime.add("join");
            return [
                "\tmov rcx, rdx\t; right length",
                "\tmov rdx, rax\t; right address",
                "\tpop rsi\t; left length",
                "\tpop rdi\t; left address",
                ...runtimeCallAsm("__cazz_str_join"),
            ];
        },
    };
}

// error "message": print the message and this token's
// source position, exit 1. The Word form is compile
// time only, as on every target.
function errorEmitter(): X86Emitter {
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
            usedRuntime.add("lf");
            return [
                "\tmov rsi, rax\t; error message",
                ...runtimeCallAsm("__cazz_write"),
                ...runtimeCallAsm("__cazz_print_lf"),
                `\tlea rsi, [rip + __cazz_str${labelIndex}]`,
                `\tmov edx, ${loc.length}`,
                ...runtimeCallAsm("__cazz_write"),
                ...runtimeCallAsm("__cazz_print_lf"),
                "\tmov edi, 1",
                `\tmov eax, ${sysNumber("exit")}`,
                "\tsyscall",
            ];
        },
    };
}

// !addr: a pair or struct value already carries its
// data/record address in rax. A scalar variable's
// address is its slot (poking it writes the variable,
// as in example 40); a scalar field/element address is
// the slot rcx the arrow/at emitter left behind. A
// scalar expression has no address to take.
function addrEmitter(): X86Emitter {
    const scalarVarDef = (token: Token) => {
        let child = token.childs[0];
        while ((child.type === "group" || child.type === "block") && child.childs.length === 1) {
            child = child.childs[0];
        }
        if (child.type !== "word" || child.childs.length !== 0) {
            return undefined;
        }
        const def = getWordDefinition(child.context, child.txt);
        return def?.type === "value" && !isPairType(def.out)
            && !(def.out instanceof Array && def.out[0] === "usertype")
            ? { child, def } : undefined;
    };

    return {
        childPrelude: (token) =>
            scalarVarDef(token) !== undefined ? undefined : [],

        emit: (token) => {
            const scalar = scalarVarDef(token);
            if (scalar !== undefined) {
                const { lines, operand } = slotOperand(scalar.child, scalar.def, 0);
                lines.push(
                    `\tlea rax, ${operand.replace("QWORD PTR ", "")}\t; address of '${scalar.child.txt}'`);
                return lines;
            }
            const child = token.childs[0];
            const type = getReturnTypeOfAWord(child);
            if (isPairType(type)
                || (type instanceof Array && type[0] === "usertype")) {
                return ["\t; !addr: the address is already in rax"];
            }
            let inner = child;
            while ((inner.type === "group" || inner.type === "block") && inner.childs.length === 1) {
                inner = inner.childs[0];
            }
            if (inner.type === "arrow" || inner.type === "at") {
                return ["\tmov rax, rcx\t; address of the field/element slot"];
            }
            logError(token.loc,
                `!addr of a ${humanReadableType(type)} expression is not supported on x86: assign it to a variable first (docs/x86-plan.md)`);
            exit();
        },
    };
}

// x: x <op> <simple right> where x is a promoted
// global: the fused register operation, or undefined
// when the shape does not apply. The right operand is
// read by the operator instruction itself, after
// nothing else evaluates, so order is preserved.
function promotedSelfOp(token: Token): Assembly | undefined {
    const def = getWordDefinition(token.context, token.txt);
    if (def?.type !== "value") return undefined;
    const reg = promotedRegs.get(def);
    if (reg === undefined) return undefined;

    const child = unwrapSingle(token.childs[0]);
    const ops: Record<string, string> = {
        plus: "add", minus: "sub", mult: "imul",
        band: "and", bor: "or", bxor: "xor",
        shl: "shl", shr: "shr",
    };
    const op = ops[child.type];
    if (op === undefined || child.childs.length !== 2) return undefined;

    const left = unwrapSingle(child.childs[0]);
    if (left.type !== "word" || left.childs.length !== 0
        || getWordDefinition(left.context, left.txt) !== def) {
        return undefined;
    }

    // A stage-1 type needs operand conversion the fused
    // form does not do; the plain path handles it.
    if (isNewIntType(def.out)
        || isNewIntType(getReturnTypeOfAWord(child.childs[1]))) {
        return undefined;
    }
    const simple = simpleRightOperand(child);
    if (simple === undefined) return undefined;
    const { lines, text } = simpleOperandAsm(simple);
    const reg32 = reg === "rbx" ? "ebx" : reg + "d";
    const mask: Assembly = def.out === "byte" || def.out === "bool"
        ? [`\tand ${reg32}, 255`]
        : def.out === "long" ? [`\tmov ${reg32}, ${reg32}`] : [];

    if (op === "shl" || op === "shr") {
        if (simple.kind !== "imm") return undefined;
        const width = def.out === "byte" ? 8 : def.out === "long" ? 32 : 64;
        if (simple.value < 0n || simple.value >= BigInt(width)) {
            return [`\txor ${reg32}, ${reg32}\t; shift at or past the width is 0`];
        }
        return [`\t${op} ${reg}, ${simple.value}\t; promoted self-operation`, ...mask];
    }

    const instruction = op === "imul"
        ? `\timul ${reg}, ${simple.kind === "imm" ? `${reg}, ${text}` : text}`
        : `\t${op} ${reg}, ${text}`;
    return [...lines, instruction + "\t; promoted self-operation", ...mask];
}

// Branchless conditional xor on a promoted global:
//   if cond [x: x bxor K]
//   x: either cond [x bxor K] [x]   (and swapped)
// The taken value is built in rcx before the condition
// is tested, so the loop-carried register depends only
// on the cmov, not on a data-dependent branch the
// predictor cannot learn (the crc16 bit loop is the
// shape: the branch is taken for half the bits at
// random). The condition must be a comparison whose
// left side is a promoted global and whose right side
// is simple with no setup lines, or a promoted Bool;
// anything richer keeps the plain branch form, whose
// semantics this reproduces exactly for the shapes
// accepted. Stage-1 signed/Long comparisons are refused
// (their conversion/truncation is the plain path's).
function branchlessCondXor(condToken: Token, bodyToken: Token,
    whenTrue: boolean, targetDef?: VarDefinitionValue,
): Assembly | undefined {
    const body = unwrapSingle(bodyToken);
    // if form: body assigns x; either form: branch is the
    // xor expression itself and the assignment target is
    // passed in.
    const def = body.type === "set_word" && body.childs.length === 1
        ? getWordDefinition(body.context, body.txt) : targetDef;
    if (def?.type !== "value" || isNewIntType(def.out)) return undefined;
    const reg = promotedRegs.get(def);
    if (reg === undefined) return undefined;
    const xorTok = body.type === "set_word"
        ? unwrapSingle(body.childs[0]) : body;
    if (xorTok.type !== "bxor" || xorTok.childs.length !== 2) {
        return undefined;
    }
    const left = unwrapSingle(xorTok.childs[0]);
    if (left.type !== "word" || left.childs.length !== 0
        || getWordDefinition(left.context, left.txt) !== def) {
        return undefined;
    }
    const simple = simpleRightOperand(xorTok);
    if (simple?.kind !== "imm") return undefined;

    const cond = unwrapSingle(condToken);
    const cmovFor: Record<string, [string, string]> = {
        lt: ["cmovb", "cmovae"], lteq: ["cmovbe", "cmova"],
        eq: ["cmove", "cmovne"], gt: ["cmova", "cmovbe"],
        gteq: ["cmovae", "cmovb"],
    };
    let testLines: Assembly;
    let cmov: string;
    if (COMPARISON_TYPES.has(cond.type) && cond.childs.length === 2) {
        const condLeft = unwrapSingle(cond.childs[0]);
        if (condLeft.type !== "word" || condLeft.childs.length !== 0) {
            return undefined;
        }
        const condDef = getWordDefinition(condLeft.context, condLeft.txt);
        if (condDef?.type !== "value" || isNewIntType(condDef.out)
            || condDef.out === "long"
            || isNewIntType(getReturnTypeOfAWord(cond.childs[1]))
            || getReturnTypeOfAWord(cond.childs[1]) === "long") {
            return undefined;
        }
        const condReg = promotedRegs.get(condDef);
        if (condReg === undefined) return undefined;
        const right = simpleRightOperand(cond);
        if (right === undefined) return undefined;
        const { lines, text } = simpleOperandAsm(right);
        if (lines.length > 0) return undefined;
        testLines = [`\tcmp ${condReg}, ${text}`];
        cmov = cmovFor[cond.type][whenTrue ? 0 : 1];
    } else if (cond.type === "word" && cond.childs.length === 0) {
        const condDef = getWordDefinition(cond.context, cond.txt);
        if (condDef?.type !== "value" || condDef.out !== "bool") {
            return undefined;
        }
        const condReg = promotedRegs.get(condDef);
        if (condReg === undefined) return undefined;
        testLines = [`\ttest ${condReg}, ${condReg}`];
        cmov = whenTrue ? "cmovne" : "cmove";
    } else {
        return undefined;
    }

    const reg32 = reg === "rbx" ? "ebx" : reg + "d";
    const mask: Assembly = def.out === "byte" || def.out === "bool"
        ? [`\tand ${reg32}, 255`]
        : def.out === "long" ? [`\tmov ${reg32}, ${reg32}`] : [];
    return [
        `\tmov rcx, ${reg}\t; branchless conditional xor`,
        `\txor rcx, ${simple.value}`,
        ...testLines,
        `\t${cmov} ${reg}, rcx`,
        ...mask,
    ];
}

// x: either cond [x bxor K] [x], either branch order.
function branchlessEitherXor(token: Token): Assembly | undefined {
    const child = unwrapSingle(token.childs[0]);
    if (child.type !== "either" || child.childs.length !== 3) {
        return undefined;
    }
    const def = getWordDefinition(token.context, token.txt);
    if (def?.type !== "value") return undefined;
    for (const [branch, whenTrue] of [[1, true], [2, false]] as const) {
        const other = unwrapSingle(child.childs[branch === 1 ? 2 : 1]);
        if (other.type === "word" && other.childs.length === 0
            && getWordDefinition(other.context, other.txt) === def) {
            return branchlessCondXor(child.childs[0],
                child.childs[branch], whenTrue, def);
        }
    }
    return undefined;
}

export const emittersX86: Record<TokenType, X86Emitter> = {
    // Covered since stage 1.
    "literal": {
        // Compiled by compileLiteralX86, selected by the
        // facade exactly as compileLiteral is for 6502.
        emit: () => [],
    },
    "__prin": printEmitter(),
    "emit": {
        emit: () => {
            usedRuntime.add("emit");
            return runtimeCallAsm("__cazz_emit");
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
        // A narrower signed source sign-extends.
        emit: (token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            const ext = signExtendAsm("rax", from);
            return ext.length > 0 ? ext
                : ["\t; !n is the identity at 64-bit Number width"];
        },
    },
    "cast_long": {
        emit: (token) => getReturnTypeOfAWord(token.childs[0]) === "sbyte"
            ? ["\tmovsx eax, al\t; !l sign-extends SByte to Long"]
            : ["\tmov eax, eax\t; !l truncates to Long"],
    },
    "cast_sbyte": {
        emit: () => ["\tand eax, 255\t; !sb truncates to SByte"],
    },
    "cast_snumber": {
        emit: (token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            const ext = signExtendAsm("rax", from);
            return ext.length > 0 ? ext
                : ["\t; !sn is the identity at 64-bit SNumber width"];
        },
    },
    "cast_slong": {
        emit: (token) => getReturnTypeOfAWord(token.childs[0]) === "sbyte"
            ? ["\tmovsx eax, al\t; !sl sign-extends SByte to SLong"]
            : ["\tmov eax, eax\t; !sl truncates to SLong"],
    },
    "cast_2long": {
        emit: (token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            const ext = signExtendAsm("rax", from);
            return ext.length > 0 ? ext
                : ["\t; !2l is the identity: the qword already holds it"];
        },
    },
    "cast_s2long": {
        emit: (token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            const ext = signExtendAsm("rax", from);
            return ext.length > 0 ? ext
                : ["\t; !s2l is the identity: the qword already holds it"];
        },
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
        // A statement block: children ran in order, the
        // last value (if any) is in rax (or rax/rdx).
        // Locals are frame slots, initialised at their
        // definition point inside the block.
        emit: () => [],
    },
    "prog": {
        prelude: (token, target) => progPreludeAsm(token, target),
        emit: (token) => progEmitAsm(token),
    },

    // Stage 2: variables, frames, functions, recursion.
    "lit_word": litWordEmitter(),
    "set_word": {
        // Stage 5 peephole: x: x <op> <simple> on a
        // promoted global fuses into one register
        // operation; the child is not compiled at all.
        childPrelude: (token) =>
            promotedSelfOp(token) !== undefined
                || branchlessEitherXor(token) !== undefined
                ? undefined : [],

        emit: (token) => {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type !== "value") {
                logError(token.loc,
                    `cannot assign to '${token.txt}' on x86, compiler error`);
                exit();
            }
            const fused = promotedSelfOp(token)
                ?? branchlessEitherXor(token);
            if (fused !== undefined) {
                return [...fused, ...derivedAdvanceAsm(token)];
            }
            return [...storeVarAsm(token, def),
                ...derivedAdvanceAsm(token)];
        },
    },
    "word": wordEmitter(),
    "ref_block": refBlockEmitter(),
    "return": {
        emit: (token) => {
            const frame = currentFrame();
            if (frame === progFrame || frame.endLabel === undefined) {
                logError(token.loc,
                    `'return' outside a function is not yet supported on x86 (docs/x86-plan.md)`);
                exit();
            }
            return [`\tjmp ${frame.endLabel}\t; early return`];
        },
    },
    "inc": {
        childPrelude: () => undefined,
        emit: (token) => {
            const child = token.childs[0];
            const def = getWordDefinition(child.context, child.txt);
            if (def?.type !== "value") {
                logError(token.loc,
                    `'inc' of '${child.txt}' is not yet supported on x86 (docs/x86-plan.md)`);
                exit();
            }
            const promoted = promotedRegs.get(def);
            if (promoted !== undefined) {
                const mask = def.out === "byte" || def.out === "bool"
                        || def.out === "sbyte"
                    ? [`\tand ${promoted === "rbx" ? "ebx" : promoted + "d"}, 255`]
                    : def.out === "long" || def.out === "slong"
                        ? [`\tmov ${promoted === "rbx" ? "ebx" : promoted + "d"}, ${promoted === "rbx" ? "ebx" : promoted + "d"}`]
                        : [];
                return [`\tinc ${promoted}\t; promoted global`, ...mask,
                    ...derivedAdvanceAsm(token)];
            }
            const { lines, operand } = slotOperand(child, def, 0);
            lines.push(
                `\tmov rax, ${operand}`,
                "\tinc rax",
                ...maskResultAsm(def.out),
                `\tmov ${operand}, rax`,
                ...derivedAdvanceAsm(token),
            );
            return lines;
        },
    },
    "dec": {
        childPrelude: () => undefined,
        emit: (token) => {
            const child = token.childs[0];
            const def = getWordDefinition(child.context, child.txt);
            if (def?.type !== "value") {
                logError(token.loc,
                    `'dec' of '${child.txt}' is not yet supported on x86 (docs/x86-plan.md)`);
                exit();
            }
            const promoted = promotedRegs.get(def);
            if (promoted !== undefined) {
                const mask = def.out === "byte" || def.out === "bool"
                        || def.out === "sbyte"
                    ? [`\tand ${promoted === "rbx" ? "ebx" : promoted + "d"}, 255`]
                    : def.out === "long" || def.out === "slong"
                        ? [`\tmov ${promoted === "rbx" ? "ebx" : promoted + "d"}, ${promoted === "rbx" ? "ebx" : promoted + "d"}`]
                        : [];
                return [`\tdec ${promoted}\t; promoted global`, ...mask,
                    ...derivedAdvanceAsm(token)];
            }
            const { lines, operand } = slotOperand(child, def, 0);
            lines.push(
                `\tmov rax, ${operand}`,
                "\tdec rax",
                ...maskResultAsm(def.out),
                `\tmov ${operand}, rax`,
                ...derivedAdvanceAsm(token),
            );
            return lines;
        },
    },
    "addr": addrEmitter(),
    "lenght": {
        // Length of a pair value: rdx becomes the result.
        emit: () => ["\tmov rax, rdx\t; length of the pair value"],
    },
    "asm": asmEmitter(),
    "naked": {
        // The directive inside a naked definition, which
        // the facade intercepts before dispatch; reaching
        // here means it stood somewhere else.
        emit: (token) => unsupported(token,
            "the naked directive outside a naked definition"),
    },
    "sim": {
        // The sim clause of a naked definition, likewise
        // intercepted with the definition; never emitted.
        childPrelude: () => undefined,
        emit: () => [],
    },
    "inline": { emit: () => ["\t; inline directive (no inlining on x86 yet)"] },
    "noinline": { emit: () => ["\t; noinline directive"] },
    "infix": { emit: () => [] },
    "postfix": { emit: () => [] },
    "prefix": { emit: () => [] },
    "priority": {
        childPrelude: () => undefined,
        emit: () => [],
    },

    // Scalar control flow, comparisons, logic and
    // bitwise words, pulled forward from stage 3 (see
    // the header): the same register shapes as the
    // arithmetic above.
    "if": {
        childPrelude: (token, childIndex) => {
            if (token.childs.length === 2
                && branchlessCondXor(token.childs[0],
                    token.childs[1], true) !== undefined) {
                return undefined;
            }
            const end = branchLabel(token, "if_end");
            if (childIndex === 0) {
                registerBranch(token, end, false);
                return [];
            }
            if (childIndex === 1) {
                const fused = !pendingBranches.some(
                    entry => entry.cond === unwrapSingle(token.childs[0]))
                    && COMPARISON_TYPES.has(unwrapSingle(token.childs[0]).type);
                return fused ? [] : ["\ttest rax, rax", `\tje ${end}`];
            }
            return [];
        },
        emit: (token) => token.childs.length === 2
            ? branchlessCondXor(token.childs[0], token.childs[1], true)
                ?? [`${branchLabel(token, "if_end")}:`]
            : [`${branchLabel(token, "if_end")}:`],
    },
    "either": {
        childPrelude: (token, childIndex) => {
            const label = branchLabel(token, "either");
            if (childIndex === 0) {
                registerBranch(token, `${label}_else`, false);
                return [];
            }
            if (childIndex === 1) {
                const fused = !pendingBranches.some(
                    entry => entry.cond === unwrapSingle(token.childs[0]))
                    && COMPARISON_TYPES.has(unwrapSingle(token.childs[0]).type);
                return fused ? [] : ["\ttest rax, rax", `\tje ${label}_else`];
            }
            if (childIndex === 2) {
                return [`\tjmp ${label}_end`, `${label}_else:`];
            }
            return [];
        },
        emit: (token) => [`${branchLabel(token, "either")}_end:`],
    },
    "while": {
        childPrelude: (token, childIndex, target) => {
            // A loop with a sideways jump gets fresh
            // concrete labels per emission; the jump
            // tokens name them through the frame stack.
            if (loopBodyHasAnyJump(token)) {
                if (childIndex === 0) {
                    const id = branchCounter++;
                    token.loopJumpLabels = {
                        start: `.Lloop_start_${id}`,
                        end: `.Lloop_end_${id}`,
                        step: `.Lloop_step_${id}`,
                    };
                    registerBranch(token, token.loopJumpLabels.end, false);
                    return ["\t.p2align 4",
                        `${token.loopJumpLabels.start}:`];
                }
                const labels = token.loopJumpLabels!;
                loopJumpFrames.push({
                    exit: labels.end,
                    next: token.childs[1].childs.some(
                        child => child.type === "loop_step")
                        ? labels.step : labels.start,
                    step: labels.step,
                });
                const fusedJump = !pendingBranches.some(
                    entry => entry.cond === unwrapSingle(token.childs[0]))
                    && COMPARISON_TYPES.has(unwrapSingle(token.childs[0]).type);
                return fusedJump ? []
                    : ["\ttest rax, rax", `\tje ${labels.end}`];
            }
            const label = branchLabel(token, "while");
            if (childIndex === 0) {
                registerBranch(token, `${label}_end`, false);
                const plans = derivedPtrPlansForWhile(token);
                if (plans.length > 0) {
                    derivedActiveRegs.push(...plans.map(plan => plan.reg));
                    derivedWhilePlans.set(token, plans);
                    return [...derivedPreheaderAsm(plans, target),
                        "\t.p2align 4", `${label}_start:`];
                }
                // Loop-head alignment, as gcc -falign-loops:
                // an unaligned hot loop can lose 20-30% to
                // fetch/decode boundary effects, and which
                // loops land badly shifts with every code
                // change before them (sort/matmul regressed
                // exactly this way when heap init shrank).
                // Aligning every while/foreach head to 16
                // measured net -8% on the x86 bench panel
                // (sort 149.6->119.1 ms, matmul 42.2->36.4,
                // calls flat) at the declared cost of sieve
                // and crc16, whose inner loops were luckily
                // placed before (+16%/+5%): alignment is a
                // lottery per loop, 16 is the standard
                // ticket, padding is at most 15 bytes a loop
                // and never on the hot path.
                return ["\t.p2align 4", `${label}_start:`];
            }
            const fused = !pendingBranches.some(
                entry => entry.cond === unwrapSingle(token.childs[0]))
                && COMPARISON_TYPES.has(unwrapSingle(token.childs[0]).type);
            return fused ? [] : ["\ttest rax, rax", `\tje ${label}_end`];
        },
        emit: (token) => {
            if (loopBodyHasAnyJump(token)) {
                loopJumpFrames.pop();
                const labels = token.loopJumpLabels!;
                return [`\tjmp ${labels.start}`, `${labels.end}:`];
            }
            const label = branchLabel(token, "while");
            const plans = derivedWhilePlans.get(token);
            if (plans !== undefined) {
                derivedWhilePlans.delete(token);
                for (const plan of plans) {
                    derivedAccessPlans.delete(plan.access);
                    const at = derivedActiveRegs.lastIndexOf(plan.reg);
                    if (at >= 0) derivedActiveRegs.splice(at, 1);
                }
                for (const [incTok, incPlans] of derivedIncPlans) {
                    if (incPlans === plans) derivedIncPlans.delete(incTok);
                }
            }
            return [`\tjmp ${label}_start`, `${label}_end:`];
        },
    },
    "loop_exit": {
        emit: (token) => {
            const frame = loopJumpFrames[loopJumpFrames.length - 1];
            if (frame === undefined) {
                logError(token.loc,
                    `'loop-exit' is not inside a loop body in the same function`);
                exit();
            }
            return [`\tjmp ${frame.exit}\t; loop-exit`];
        },
    },
    "loop_next": {
        emit: (token) => {
            const frame = loopJumpFrames[loopJumpFrames.length - 1];
            if (frame === undefined) {
                logError(token.loc,
                    `'loop-next' is not inside a loop body in the same function`);
                exit();
            }
            return [`\tjmp ${frame.next}\t; loop-next`];
        },
    },
    "loop_step": {
        emit: () => {
            const frame = loopJumpFrames[loopJumpFrames.length - 1];
            return frame?.step !== undefined ? [`${frame.step}:`] : [];
        },
    },
    "lt": comparisonEmitter("setb", "jb", "jae"),
    "lteq": comparisonEmitter("setbe", "jbe", "ja"),
    "eq": comparisonEmitter("sete", "je", "jne"),
    "gt": comparisonEmitter("seta", "ja", "jbe"),
    "gteq": comparisonEmitter("setae", "jae", "jb"),
    "and": {
        // Short-circuit: a false left operand is the
        // result, the right operand never evaluates.
        childPrelude: (_token, childIndex) =>
            childIndex === 1
                ? ["\ttest rax, rax", "\tje .Land_end_@"]
                : [],
        emit: () => [".Land_end_@:"],
    },
    "or": {
        childPrelude: (_token, childIndex) =>
            childIndex === 1
                ? ["\ttest rax, rax", "\tjne .Lor_end_@"]
                : [],
        emit: () => [".Lor_end_@:"],
    },
    "not": {
        emit: (token) => {
            const type = getReturnTypeOfAWord(token);
            if (isNewIntType(type)) {
                // ! is 1 - x at the operand width.
                return [
                    "\tneg rax",
                    "\tinc rax\t; ! is 1 - x",
                    ...maskResultAsm(type),
                ];
            }
            return [
                "\ttest rax, rax",
                "\tsete al",
                "\tmovzx rax, al",
            ];
        },
    },
    "band": arithmeticEmitter("and"),
    "bor": arithmeticEmitter("or"),
    "bxor": arithmeticEmitter("xor"),
    "bnot": {
        emit: (token) => [
            "\tnot rax",
            ...maskResultAsm(getReturnTypeOfAWord(token)),
        ],
    },
    "shl": shiftEmitter("shl"),
    "shr": shiftEmitter("shr"),

    // Stage 3: arrays, structs, string operations,
    // foreach, poke/peek, error. profile/time are
    // lib/linux.cazz / lib/freebsd.cazz words on clock_gettime.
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
    "literal_decl": { childPrelude: () => undefined, emit: () => [] },
    "cast_derived": { emit: () => [] },
    "new": newEmitter(),
    "record": recordEmitter(),
    "arrow": arrowEmitter(),
    "set_arrow": setArrowEmitter(),
    "error": errorEmitter(),

    // Declaration forms that reach the table only as
    // data (parameter and field types, includes already
    // expanded): no code, as in the classic table.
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

    // Compile-time forms with no runtime representation:
    // refused by name rather than silently dropped.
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

// Literals into the register convention: scalar in rax
// masked to its width, string pair in rax/rdx with the
// bytes registered for .data (writable, like the heap). Number immediates go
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
        case "sbyte": {
            const value = Number(parseLiteralBigInt(ast.txt) & 255n);
            return [
                `\t; SBYTE ${ast.txt}`,
                `\tmov eax, ${value}`,
            ];
        }
        case "slong": {
            const value = parseLiteralBigInt(ast.txt) & 0xffffffffn;
            return [
                `\t; SLONG ${ast.txt} !sl`,
                `\tmov eax, 0x${value.toString(16)}`,
            ];
        }
        case "snumber":
        case "2long":
        case "s2long": {
            const value = parseLiteralBigInt(ast.txt)
                & ((1n << 64n) - 1n);
            return [
                `\t; ${ast.out.toUpperCase()} ${ast.txt}`,
                `\tmov rax, 0x${value.toString(16)}`,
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
