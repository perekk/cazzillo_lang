# x86-64 backend (Linux first, FreeBSD variant): staged plan

Status: stage 0 (this plan plus the toolchain probe below)
written 2026-12-23, approved by Perekk the same evening.
No compiler code changes in stage 0. This plan is written to
be executable from a clean chat with no other context: exact
commands, stage order, gates and stop criteria are below.
It is the follow-up the refactor plan
(`docs/refactor-plan.md`, stages 0-7 landed 2026-12-23)
explicitly left open.

## Decisions (binding, settled with Perekk 2026-12-23)

1. **One backend, `src/x86.ts`, shared Linux/FreeBSD.**
   Linux first, because it is testable end to end in the
   development environment; FreeBSD is a later variant
   (syscall table, entry/linking details), not a second
   backend.
2. **GNU `as`, Intel syntax (`.intel_syntax noprefix`),
   GNU `ld`.** No nasm: it is absent here, and generated
   code does not need its human-facing conveniences.
3. **Pure static executable, no libc.** Our own `_start`,
   direct syscalls, minimal runtime of our own (string
   arena on `mmap`). The binary must run on any x86-64
   Linux with no interpreter and no library versions to
   match — the syscall ABI is the only contract.
4. **Architecture:** frame stack slots `[rbp-offset]` for
   locals and parameters, expression evaluation in
   registers (never the old push/pop data stack), System V
   style register parameters and returns at least at the
   boundary, and an emitter dispatch table
   `Record<TokenType, Emitter>` like `src/backend6502.ts`.
   Coverage is incremental: unsupported forms fail with a
   clear compile-time error, never with silently wrong code.
5. **Not** a clone of the zero-page backend, and **not** a
   revival of the dead push/pop machine. The zp philosophy
   (hot-variable promotion) returns later, as measured
   optimisation, not as the load-bearing structure.
6. **Correctness first, optimisation after, measured.**
   Benchmarks against gcc -O2 on identical input data and
   identical algorithm, no inline asm on either side
   (Perekk's standing benchmark rule).

## Current state (measured at the base of this plan)

Base: `zp-registers` remote head `dce9ae3`, local tree
identical (`cbb64da`), `main` at `6e9e1eb`. Compiler layout
after the refactor, 36,966 lines total:

| File | Lines | Role |
| --- | ---: | --- |
| `cazz.ts` | 855 | facade: pipeline, CLI, `compileCazzillo()` |
| `src/ast.ts` | 2,363 | types, numeric semantics, state `S` |
| `src/sim.ts` | 1,307 | simulator runtime |
| `src/vocabulary.ts` | 3,282 | parse metadata, `ins`/`out`, `sim` |
| `src/parser.ts` | 5,103 | tokenizer, macros, typecheck, `optimize()` |
| `src/backend6502.ts` | 6,130 | classic dispatch table, peephole |
| `src/zp6502.ts` | 17,926 | zero-page register backend |

Dependency direction: `ast <- sim <- vocabulary <- parser`
and `ast <- backend6502 <- zp6502`; the facade imports all,
nothing imports it. Three declared callback registrations
remain (`setCompileNode` in zp and backend, `setTypeCheck`
in vocabulary).

The current `freebsd` target is dead, not merely
unoptimised: any program with variables or function
parameters fails with
`target system 'freebsd' not yet implemented`, because
fixed-address storage was only ever implemented for the
6502. Its remains: 65 lines mentioning `freebsd` in
`src/backend6502.ts` (63 `target === "freebsd"`
comparisons), the width selection
`S.targetNumberWidth = target === "freebsd" ? 64 : 16`
in the facade (two sites), `lib/freebsd.cazz` (syscall
asm macros written for the old data-stack machine, plus
`SYS_ioctl`/`SYS_nanosleep` constants and a `Termios`
struct), `examples/x86/24_freebsd_gol.cazz` and
`examples/x86/editor.cazz`. There are zero FreeBSD cases in
the test suite and no x86 mode in the golden corpus.
Deleting the dead branches is stage 4 of this plan, in
the same approved change that extends the golden corpus.

Numeric semantics already anticipate a 64-bit target:
Number is an unsigned machine word wrapping modulo 2^w
(w = 16 on C64/VCS/simulator, 64 on x86), Byte is
unsigned 8-bit, Long is fixed unsigned 32-bit, division
by zero is defined (quotient all-ones at the type width,
remainder the dividend). The simulator is the reference
definition of the language; x86 output is checked against
it.

## Toolchain probe (stage 0, verified 2026-12-23)

Environment: Linux x86_64, GNU as/ld 2.42 (binutils,
Ubuntu), gcc 13.3.0, clang present, nasm absent.
`ld -V` supported emulations here: `elf_x86_64`,
`elf32_x86_64`, `elf_i386` — no FreeBSD emulation, which
is one reason FreeBSD linking is its own stage.

Probe source (artifacts kept outside the repository):

```asm
    .intel_syntax noprefix
    .text
    .globl _start
_start:
    lea rsi, [rip + msg]
    mov rdx, OFFSET msg_len
    mov rdi, 1
    mov rax, 1
    syscall
    mov BYTE PTR [rip + scratch], 65
    mov rax, QWORD PTR [rip + scratch]
    cmp rax, 65
    je 1f
    mov rdi, 1
    jmp 2f
1:
    xor rdi, rdi
2:
    mov rax, 60
    syscall
    .section .rodata
msg:
    .ascii "Ciao da x86-64\n"
    .set msg_len, . - msg
    .section .bss
    .balign 8
scratch:
    .skip 8
```

Commands and observed results:

```sh
as -o hello.o hello.s && ld -o hello hello.o && ./hello
# prints: Ciao da x86-64        exit code 0
ls -l hello        # 8976 bytes, not stripped
file hello         # ELF 64-bit LSB executable, x86-64,
                   # statically linked, not stripped
ldd hello          # not a dynamic executable
readelf -l hello | grep -c INTERP   # 0
```

Verified assembler forms the backend will generate:
`.intel_syntax noprefix`, `.globl`, `.text`/`.rodata`/
`.bss` sections, RIP-relative `lea` and memory operands,
`BYTE PTR`/`QWORD PTR` size declarations, numeric local
labels (`1:` / `je 1f` / `jmp 2f`), `.set` length
constants, `.balign`, `.skip`.

Two probe lessons, recorded so the backend does not
relearn them:

- **In GAS Intel syntax a bare symbol is a memory
  operand.** `mov rdx, msg_len` assembles to a load from
  absolute address `msg_len`, not an immediate. Symbolic
  immediates need `OFFSET symbol`. The first probe
  segfaulted on exactly this.
- **Align `.bss` objects.** An unaligned 8-byte `.bss`
  symbol landed at the tail of a page and the write to it
  segfaulted; `.balign 8` before the symbol fixed it.
  The backend aligns every `.bss` object to its size.

### Syscall numbers

Linux, verified locally against
`/usr/include/x86_64-linux-gnu/asm/unistd_64.h`:

| Syscall | Linux |
| --- | ---: |
| read | 0 |
| write | 1 |
| close | 3 |
| mmap | 9 |
| brk | 12 |
| exit | 60 |
| clock_gettime | 228 |
| exit_group | 231 |
| openat | 257 |

FreeBSD, from the FreeBSD `sys/syscall.h` table as known;
**not verifiable in this environment** (FreeBSD binaries
cannot run here, and there is no FreeBSD `ld` emulation).
Two constants cross-check against `lib/freebsd.cazz` in
this repository: `SYS_ioctl` 54 and `SYS_nanosleep` 240
both match. Stage 4 must re-verify every number against
FreeBSD headers or sources before shipping.

| Syscall | FreeBSD |
| --- | ---: |
| exit | 1 |
| read | 3 |
| write | 4 |
| open | 5 |
| close | 6 |
| ioctl | 54 |
| clock_gettime | 232 |
| nanosleep | 240 |
| mmap | 477 |
| openat | 499 |

Error-return convention differs and the runtime must
hide it: Linux returns `-errno` in `rax`; FreeBSD sets
the carry flag and returns `errno` in `rax`. On both,
`syscall` clobbers `rcx` and `r11`; arguments go in
`rdi, rsi, rdx, r10, r8, r9` (note `r10`, not `rcx`,
for the fourth).

## Exact hooks (where the new backend touches old code)

The point of the refactor: almost everything is new code
in `src/x86.ts`. The hooks below are the complete list;
anything beyond them is a stop signal (see stop criteria).

- **`src/ast.ts`** — `export type Target` (line 47) gains
  `"linux"`. `"freebsd"` stays until stage 4 redefines it
  as the x86 variant. `is6502Target` (line 1409) already
  gates every zp path; an `isX86Target` sibling belongs
  beside it. Numeric-width helpers already key off the
  target; check each `is6502Target` branch in the string
  table code (around lines 1659-1877): those emit dasm
  syntax (`BYTE ...`) vs the old nasm syntax (`db ...`)
  and need a GAS form for x86, emitted from `x86.ts` or
  generalised — declared in the stage that touches them.
- **`cazz.ts` facade** — `compile()` (line 82) selects
  the emitter table at line 238
  (`const emitter = emitters6502[ast.type]`): choose by
  target family, 6502 table unchanged, x86 table from
  `src/x86.ts`. `compileLiteral` (called line 295, defined
  in `backend6502.ts`) needs an x86 counterpart in
  `x86.ts`, selected the same way. The `while` lowering
  has target branches at lines 207-229, including a dead
  `freebsd` arm: x86 loop lowering belongs in the x86
  emitter table, not in new facade branches.
  `assignAddressToLocalWords` (line 342) assigns
  fixed addresses in 6502 style: x86 targets must not go
  through it; frame offsets are assigned inside `x86.ts`.
  Width selection `target === "freebsd" ? 64 : 16`
  (lines 611 and 773) becomes 64 for both x86 targets.
  The peephole `optimizeAsm` is already gated on
  `is6502Target` (lines 663 and 821): x86 asm must not
  pass through it. CLI target validation in `main()`
  (from line 543) accepts `linux`; the run-after-compile
  branch (lines 670-681) gains an assemble/link/run path
  for x86 (`as` + `ld`, then execute), replacing the dead
  `freebsd` arm. `compileCazzillo()` (line 763) and its
  options interface take the new target through the
  `Target` type; Studio does not expose it until decided
  (open question below).
- **`lib/`** — new `lib/linux.cazz` with syscall words in
  the new calling convention (register arguments, not the
  old data stack). `lib/freebsd.cazz` is rewritten to the
  same convention in stage 4; its current `syscall3`/
  `syscall4` pop/push bodies describe the dead machine
  and must not be copied.
- **`tests/`** — `tests/compile_pool.ts` line 26 repeats
  the target union type and must gain `"linux"`.
  `tests/golden_corpus.ts` modes (lines 322-325:
  `c64-zp`, `c64-classic`, `vcs`) gain x86 modes only in
  stage 4, in the approved semantic change that also
  deletes the dead FreeBSD branches. Native x86 tests
  (compile, assemble, link, run, compare stdout/exit code
  against the simulator) are new test code, added from
  stage 1; they run in seconds and need no emulator.
- **Untouched:** `src/vocabulary.ts`, `src/parser.ts`,
  `src/sim.ts`, `src/backend6502.ts` and `src/zp6502.ts`
  logic. The vocabulary defines how a word is written,
  typed and simulated; it knows nothing about codegen.
  That separation is what this backend exists to exploit.

## Stages

Each stage is green on its own, pushable, and approved by
Perekk separately for implementation, commit and push.
No stage mixes in unrelated fixes or cleanups.

### Stage 0 — This plan and the toolchain probe (done)

`docs/x86-plan.md` only. No compiler code touched.

### Stage 1 — Skeleton `src/x86.ts`, target `linux`, first program runs

Emitter dispatch table with the minimal instruction set
for straight-line code: program prelude (`_start`, arena
`mmap`, exit), literals, arithmetic on Byte/Number/Long,
`print`/`prin` of those types reusing the existing static
descriptors, string literals in `.rodata`. Facade hooks
from the list above (target type, table selection,
literal selection, width, CLI validation and
assemble/link/run). Everything not covered fails with a
clear `not yet supported on x86` compile error naming the
instruction. Native test harness: compile a curated set
of examples, assemble, link, run, compare output with the
simulator. Gate: full gate (below) plus native tests.

### Stage 2 — Variables, frames, functions, recursion

Frame layout `[rbp-offset]`, locals and parameters,
System V register parameters/returns at the boundary
(extra parameters on the stack, declared), nested
functions with lexical capture (the language semantics
settled 2026-12-22: implicit capture, shadowing allowed),
calls and recursion. Stack alignment at call sites
declared and tested. Simulator-output comparison extended
to every example the backend now covers; coverage list
recorded in the stage log, not implied.

### Stage 3 — Language coverage: control flow, arrays, structs, strings

`if`/`while`/`either`, `foreach`/`forval`, arrays
(length-plus-address values, as on the C64), structs and
arrays of structs, string operations on the arena,
bitwise words, `poke`/`peek` semantics on a 64-bit
address space (declared: what they mean off the C64),
`profile`/`time` returning Long from `clock_gettime`.
Goal: every example either compiles and matches the
simulator, or is refused with a clear error and a named
reason. The refusal list is part of the deliverable.

### Stage 4 — FreeBSD variant, dead-branch deletion, golden extension

Syscall table and error-convention shim for FreeBSD,
`lib/freebsd.cazz` rewritten to the register convention,
ELF brand note (`.note.tag`) and linking path declared
(cross-linking here vs building on FreeBSD: decided with
Perekk at the start of the stage; numbers re-verified
against FreeBSD headers first). In the same approved
semantic change: delete the dead FreeBSD branches from
`src/backend6502.ts` and the facade width arms, and add
`linux` (and `freebsd`, compile-only if it cannot run
here) modes to the golden corpus, regenerating it with
the diff reviewed entry by entry. This is the one stage
allowed to regenerate the corpus, because it is the
approved semantic change.

### Stage 5 — Measured optimisation against gcc -O2

Benchmark set first (identical data/algorithm, no inline
asm, checksums compared), then one lever at a time, each
with before/after numbers: hot-variable promotion to
callee-saved registers in the zp philosophy, LICM,
inlining interaction, peephole for x86 if measurement
asks for it. A lever with no measured gain is dropped,
not kept for elegance. Winning every benchmark is not
the goal; general levers that help real programs are.

## Verification gate (every stage that touches hooks)

Toolchain first (local test-environment cache, if present):

```sh
. ~/workspace/cazzillo-test-env/setup.sh
cd ~/workspace/cazzillo-refactor   # or the stage worktree
```

Then, in order:

```sh
deno check cazz.ts tests/golden_corpus.ts
deno run --allow-all tests/golden_corpus.ts --jobs=4
deno run --allow-all tests/run_tests.ts all --jobs=4
deno run --allow-all tests/check_vcs.ts
deno run --allow-all tests/recompile_same_process_probe.ts
cd studio && npm run build && node smoke.mjs && cd ..
```

Plus the native x86 tests of the stage (compile, `as`,
`ld`, run, compare against simulator output and exit
code). The golden corpus is never regenerated to pass;
only stage 4's approved semantic change regenerates it,
in that commit, diff reviewed entry by entry. Record in
the stage log: golden wall time and slowest compile,
suite counts, native-test coverage list, host contention
if wall times are not comparable.

A stage that touches only `src/x86.ts` and `lib/linux.cazz`
(no hooks) may run a reduced gate — `deno check`, native
tests, and the golden check — declared in its log; the
full gate returns the moment a hook moves.

## Stop criteria

- **A hook needs parser or vocabulary changes.** Stop
  before modifying them; report the exact coupling and
  options to Perekk. The boundary is the design.
- **Unsupported form would compile to wrong code.**
  Refuse with a clear error instead; coverage gaps are
  listed, never papered over.
- **Golden corpus changes outside stage 4.** Something
  semantic moved; stop and isolate it as its own
  approved change.
- **FreeBSD facts unverifiable.** Numbers, brand note and
  linking are verified against FreeBSD sources/headers
  or on a FreeBSD machine before stage 4 ships; until
  then they are declared unverified, as in the probe
  section above.
- **Parallel work on the facade/ast hooks.** Same quiet-
  branch rule as the refactor: land or park other compiler
  work touching `cazz.ts`/`src/ast.ts` while a stage is
  in flight.

## Open questions (declared, not decided)

- **`naked` / inline asm on x86:** the `asm [ ... ]`
  surface exists; what register/stack contract naked
  bodies get on x86 is a design decision for stage 2/3,
  with Perekk. Inline asm stays a last resort, never a
  benchmark trick.
- **Arguments and environment:** `_start` receives
  `argc`/`argv`/`envp` on the stack. Whether and how the
  language exposes them is undecided; stage 1 ignores
  them beyond keeping the stack layout declared.
- **`profile`/`time`:** Long nanoseconds from
  `clock_gettime` (CLOCK_MONOTONIC) is the obvious
  mapping; resolution/epoch semantics to confirm.
- **Studio:** exposing an x86 target in Cazzillo Studio
  (assemble in browser? download `.s` only?) is out of
  scope until Perekk decides; the facade hook must not
  break the existing Studio bundle either way.
- **Self-hosting:** a native backend is the prerequisite
  Perekk has named for eventually compiling Cazzillo with
  Cazzillo. Nothing in these stages may assume it, and
  nothing may paint it into a corner (no libc dependence
  is partly for this).
- **README** still carries the stale
  "no automated test suite or CI yet" line, flagged
  2026-12-23, and `docs/refactor-plan.md` carries a
  superseded status line. Both are separate content
  decisions, not part of any stage here.
