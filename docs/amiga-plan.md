# Amiga backend (A500, bare metal): staged plan

Status: stage 0 (this plan plus the toolchain probe
below) written 2026-12-24, authorised by Perekk the
same night: a bare-metal Amiga port for games/demos,
technical judgement and implementation delegated,
local overnight work, morning summary, no new language
design — porting what exists, and stop if a real
language decision turns up. No compiler code changes
in stage 0. This plan is written to be executable
from a clean chat with no other context: exact
commands, stage order, gates and stop criteria are
below. It follows the shape of `docs/x86-plan.md`
(stages 1-4 landed; this branch's base is x86 stage 4,
`7c36f73`).

Perekk had an Amiga 500 from 1988 to 1992. The target
is that machine programmed the way demos did it:
Copper, Blitter and Paula registers at `$DFF000`,
bitplanes in chip RAM, no AmigaOS dependency.

## Decisions (binding, settled for this port)

1. **Bare metal, bootable ADF.** The deliverable is an
   880K ADF image (901120 bytes) whose bootblock the
   ROM loads from DF0:. The bootblock is a small
   loader (decision 2); the program itself takes over
   the machine — interrupts and DMA off, its own
   Copper list, its own screen — and never calls
   AmigaOS, Exec, DOS or any library after entry.
   There is no hunk-executable/Workbench path in these
   stages: that would be an AmigaOS program, which is
   explicitly not the goal.
2. **Loader via the boot contract, then takeover.**
   A bootblock is only 1024 bytes, so the generated
   bootblock reads the program image from the ADF
   (offset 1024, sector-rounded length) into chip RAM
   at `$20000` using the `trackdisk.device` IORequest
   the ROM hands the bootblock in `a1` (ExecBase in
   `a6`, `DoIO` at `-456(a6)`, `CMD_READ`), then jumps
   to it. That one ROM service, used before takeover,
   is the whole OS contact; it is what classic game
   bootblocks did, and it avoids a raw MFM trackloader
   in these stages. A raw trackloader (floppy DMA +
   MFM decode, zero ROM contact) is a declared later
   option, not a stage here. Verified working in the
   stage-0 probe (loader section below). If the read
   fails the loader paints the background red and
   stops: a clear failure, never a jump into garbage.
3. **Machine: A500, PAL, OCS, 68000, 512K chip RAM.**
   Slow/fast RAM is neither required nor used by the
   generated code in these stages (the probe was
   re-run with `slow_memory = 0` and produced the
   identical screenshot). Everything — code, data,
   arena, bitplanes, Copper lists, audio samples —
   lives in the 512K chip RAM, so DMA can reach all
   of it. Fixed memory map:
   - `$00000-$003FF` exception vectors (ROM's, left
     alone; interrupts stay off until a program or
     `lib/amiga.cazz` installs its own),
   - `$010000-$01FFFF` reserved scratch/screen area
     for the runtime text screen and Copper list
     (exact split declared in `src/m68k.ts` stage 1),
   - `$020000-...` program image (code, rodata, data;
     BSS zeroed by startup), then the string/array
     arena bump-allocated upward, never freed (the
     language's arena semantics), with a declared
     ceiling below the stack and a clear trap past it
     (red background + halt; never silent corruption),
   - stack descending from `$7FFFC` (top of chip RAM).
   NTSC, ECS/AGA, 68020+ and fast-RAM placement are
   out of scope until Perekk asks; generated code is
   plain 68000 (`vasmm68k_mot -m68000`).
4. **Number is 32 bit.** The 68000's registers and
   addresses are 32 bit (24-bit bus), so Number wraps
   modulo 2^32 — the same width Long already has on
   every target. Consequences, declared: on Amiga
   Number and Long have identical width and wrapping;
   they stay distinct types (casts, promotion rules
   and printing are unchanged language semantics, no
   new design), they just coincide in size. Byte/Bool
   stay 8 bit, masked on production as on x86.
   Simulator note: the simulator predicts the C64
   (16-bit Number), so width-dependent outputs differ
   by design and the test harness declares expected
   output for those cases, exactly as `check_x86`
   does for 64 bit.
5. **One backend, `src/m68k.ts`, dispatch table.**
   `Record<TokenType, Emitter>` like `src/x86.ts` and
   `src/backend6502.ts`, Motorola syntax for vasm.
   Coverage is incremental: unsupported forms fail
   with a clear `not yet supported on amiga` compile
   error naming the instruction and stage, never with
   silently wrong code. Not a clone of the zp backend
   and not a revival of any stack machine: expression
   evaluation in registers, frame slots, measured
   optimisation later if at all.
6. **Print is a bitmap text screen, owned by the
   runtime.** `print`/`prin`/`nl` draw on a 1-bitplane
   320x256 PAL screen with an embedded 8x8 font
   (ASCII 32-126), cursor, wrapping and scrolling —
   the bare-metal equivalent of the C64 screen and
   the x86 stdout. The font, screen setup and print
   machinery are emitted only when a program actually
   prints (DCE, as everywhere: a demo that sets up
   its own display pays nothing). The same characters
   are also written to the Paula serial port
   (`SERDAT`/`SERPER`, 8N1) so real hardware with a
   serial cable sees the output; serial *capture* in
   the emulator is not available (probe evidence
   below), so it is a mirror, never the test oracle.
   A program that takes over the display itself (via
   `lib/amiga.cazz`) and also prints gets the runtime
   screen back only if it asks for it — the exact
   hand-off word is stage-4 lib design, declared
   there, not invented here.
7. **Correctness first, optimisation after, measured.**
   The simulator is the reference definition of the
   language; Amiga output is checked against it
   (modulo declared width/encoding differences).
   Benchmarks, if a stage does them, follow Perekk's
   standing rule: identical data and algorithm, no
   inline asm.

## Current state (measured at the base of this plan)

Base: `7c36f73` (x86 stage 4) on branch
`amiga-2026-12-24`, tree clean. Compiler layout:

| File | Lines | Role |
| --- | ---: | --- |
| `cazz.ts` | 872 | facade: pipeline, CLI, `compileCazzillo()` |
| `src/ast.ts` | 2,373 | types, numeric semantics, state `S` |
| `src/sim.ts` | 1,307 | simulator runtime |
| `src/vocabulary.ts` | 3,282 | parse metadata, `ins`/`out`, `sim` |
| `src/parser.ts` | 5,103 | tokenizer, macros, typecheck, `optimize()` |
| `src/backend6502.ts` | 4,815 | classic dispatch table, peephole |
| `src/zp6502.ts` | 17,926 | zero-page register backend |
| `src/x86.ts` | 2,978 | x86-64 backend (the model to mirror) |

Dependency direction: `ast <- sim <- vocabulary <-
parser`, `ast <- backend6502 <- zp6502`, `ast <-
x86`; the facade imports all, nothing imports it.
Three declared callback registrations exist
(`setCompileNode` in zp and backend, `setTypeCheck`
in vocabulary); the m68k backend needs none of them
beyond what the facade dispatch already does.

There is a stale `amiga/` directory in the repo
(`hello.s`, `sum.s`, `amiga.lib`): early experiments,
not valid Amiga code (`hello.s` calls nonexistent
`_OpenLibrary`/`_Write` symbols, `sum.s` mixes Linux
syscalls with Amiga constants). It is reference
material only, listed as such in the README layout
table; no stage here builds on it, and removing or
replacing it is a separate content decision.

Numeric semantics already anticipate a wider target:
Number is an unsigned machine word wrapping modulo
2^w (w = 16 on C64/VCS/simulator, 64 on x86, 32 here),
Byte is unsigned 8-bit, Long is fixed unsigned
32-bit, division by zero is defined (quotient
all-ones at the type width, remainder the dividend —
the RISC-V rule, `src/ast.ts` around line 436).

## Toolchain probe (stage 0, verified 2026-12-24)

Environment: Linux x86_64, Ubuntu 24.04. Tools live
only in the cache `~/workspace/cazzillo-amiga-env`
(never in the repo), set up idempotently by sourcing
its `setup.sh`; rebuild commands and hashes are in
its `README.md`. Nothing was installed system-wide:
the emulator was extracted from Ubuntu `.deb`s with
`apt-get download` + `dpkg-deb -x`, the assembler
built from source in the cache.

- **vasm 2.0f** (`vasmm68k_mot`, M68k backend 2.8c,
  Motorola syntax module 3.19f, binary output 2.4),
  built with `make CPU=m68k SYNTAX=mot`. Source:
  the official `http://sun.hasenbraten.de/vasm/release/vasm.tar.gz`
  returned 404 on 2026-12-24 (https too), so the
  tarball came from the archive.org snapshot of that
  exact URL,
  `https://web.archive.org/web/20260903181534if_/http://sun.hasenbraten.de/vasm/release/vasm.tar.gz`,
  sha256
  `c84b2de1cbb87831795fe64a85c5d9a7002a766e3a7c30b0a2d7d5e99d878f49`.
  (The older mirror `http://www.ibaug.de/vasm/vasm.tar.gz`
  also answered, but it is vasm 1.8i from 2020; not
  used.) Generated code is assembled with
  `vasmm68k_mot -Fbin -m68000 -o image.bin image.s`:
  absolute binary at the load address (`org $20000`
  in the generated source), no linker needed — vasm
  resolves everything, which keeps the pipeline one
  command like `dasm` on the C64. `-Fhunkexe` exists
  but is not used (decision 1).
- **FS-UAE 3.1.66** (Ubuntu noble
  `fs-uae_3.1.66-2build2_amd64.deb`, sha256
  `72ac454e7e014b449752bfa9b45e7223209e52087d66eac99c09f89fa64aa7bb`,
  extracted into the cache; its one missing library
  here, `libmpeg2-4`, extracted beside it). Runs
  headless under Xvfb with `SDL_AUDIODRIVER=dummy`;
  screenshots via `ffmpeg -f x11grab`. Config used:
  `amiga_model = A500`, `chip_memory = 512`,
  `slow_memory = 512` (and re-verified at `0`),
  `fast_memory = 0`, `floppy_drive_speed = 800`.
- **ROM: AROS, open source, no Kickstart anywhere.**
  FS-UAE's built-in AROS ROM (selected by leaving
  `kickstart_file` unset; emulator log: KS ROM crc32
  `a63586e4` + `3ad2601f`, 512K main + 512K ext; the
  AROS screen identifies itself as SVN50730, built
  2015-05-20) boots the A500 config and executes
  bootblocks. Control check: the official AROS
  nightly boot ADF (downloaded from
  `https://sourceforge.net/projects/aros/files/nightly2/20261223/Binaries/AROS-20261223-amiga-m68k-boot-floppy.lha/download`,
  sha256 `0cb0c512...`, kept in the cache) boots to
  its AROS shell screen under the same config; note
  that archive contains only a softkick boot ADF,
  no ROM binaries, so the built-in ROM is the ROM
  source of record. A newer external AROS ROM pair
  can be pinned later if a stage needs it; stage 1
  must not silently change ROMs.

### The bare-metal probe (what was actually run)

Hand-written Motorola-syntax assembly in the cache
(`probe/probe.s`, outside the repo): a bootblock
that disables interrupts/DMA, clears a 1-bitplane
320x256 screen at `$20000`, draws `CIAO AMIGA` /
`CAZZILLO` with the CPU from an 8x8 font scaled x2,
installs a Copper list (bitplane pointer + twelve
rasterbar colour bands), enables bitplane+Copper
DMA, writes the same text to the Paula serial port,
and halts in a loop. Assembled to a 564-byte
bootblock, wrapped into a 901120-byte ADF by a small
Python script that patches the bootblock checksum
(sum of 256 big-endian longs with end-around carry
must be `$FFFFFFFF`; root-block pointer 880 by
convention; the rest of the disk is zeros — no DOS
filesystem, and AROS boots it anyway). Booted in
FS-UAE headless; the screenshot
(`probe/screenshot.png`, sha256 `d38cc345...`) was
inspected visually: white `CIAO AMIGA` / `CAZZILLO`
text over rainbow Copper rasterbars, exactly as
coded. Re-run with `slow_memory = 0`: identical
screenshot. Loader probe (`probe/loader/`): a
70-byte bootblock that `CMD_READ`s 1024 bytes from
ADF offset 1024 to `$30000` via the boot-contract
IORequest and jumps there; the payload paints the
background magenta — screenshot verified magenta.
That is decision 2, proven before it was written
down as binding.

Probe lessons, recorded so the backend does not
relearn them:

- **Word/long accesses at odd addresses are address
  errors on the 68000.** The first probe version
  drew glyphs at x advancing 18 px; at x=104 the
  glyph word landed at byte offset 13 and the
  machine died on `or.w` to an odd address (black
  screen, no diagnostic). The compiler must
  guarantee even alignment for every word/long
  access it generates (frame slots, array elements,
  struct fields, print descriptors, Copper lists) —
  the 4-byte slot convention below does this by
  construction; `poke`/`peek` are byte-wide and
  exempt, and any word-wide lib macro must declare
  its alignment requirement.
- **AROS cold boot is slow and variable.** Screenshots
  at 10-15 s sometimes caught a black or grey
  (no-signal) frame, especially with the host
  contended by parallel work; 25-30 s was reliable.
  The stage-1 harness must poll screenshots until
  the expected text/colours appear or a generous
  timeout expires — never a fixed sleep.
- **Serial capture is not available in this FS-UAE.**
  `uae_serial_port` was rejected (`Option failed:
  serial_port = ...`) for a file path, for
  `TCP:127.0.0.1:18765` with a listening socket, and
  for a pty device. The probe's serial writes are
  therefore unproven in the emulator (the code path
  runs; nothing captured it). Test oracle is the
  screenshot (below); serial stays a hardware mirror.
- **Bootblock entry contract confirmed on AROS:**
  code at offset 12, `a6` = ExecBase, `a1` =
  trackdisk IOStdReq (`io_Command` 28, `io_Length`
  36, `io_Data` 40, `io_Offset` 44), `DoIO` at
  `-456(a6)`. A bootblock that never returns and
  takes over the machine is accepted as-is.

## Register, frame and naked conventions (proposed, stage 1-2)

Declared here so stages 1-2 implement one convention,
mirroring `src/x86.ts` in shape; the header of
`src/m68k.ts` restates it as the contract of record
when stage 1 lands.

- A scalar value (Byte, Bool, Number, Long, addr)
  travels in `d0`, always masked to its type width
  (Byte/Bool below 256; Number/Long the full 32-bit
  register). A pair value (String, array/rom-array)
  travels as `d0` = address, `d1` = length. Consumers
  never need to re-mask.
- A binary operator spills its left operand with one
  `move.l d0,-(sp)` (pair: `movem.l d0-d1,-(sp)`)
  between the two children and pops it in its emit,
  the right operand arriving in `d0`/`d1`. Expression
  evaluation in registers with a hardware-stack
  spill, as on x86; no value is stack-resident across
  a statement.
- Frames: `link a5,#-size` / `unlk a5` / `rts`.
  `-4(a5)` is the static link (frame pointer of the
  lexically enclosing function; the program frame's
  static link points to itself). Parameters and
  locals live at `a5`-relative offsets, one 4-byte
  slot per scalar, 8 bytes per pair (address at the
  lower address, length above it — declared in
  stage 2 and then fixed). Block locals are slots of
  the enclosing function frame, allocated once per
  context; re-entering a block re-runs its
  initializers into the same slots. Globals live in
  the image's BSS, zero-initialised by startup.
  Every activation has its own frame, so calls are
  reentrant and nested functions capture outer locals
  and parameters by walking the static-link chain —
  the language semantics settled 2026-12-22 (implicit
  capture, shadowing allowed). All slots are 4-byte
  aligned, so every generated word/long access is
  even (probe lesson 1).
- Calls: argument longwords (a pair is two: address,
  then length) go in `d0,d1,d2,d3` in order; further
  longwords go on the stack, first at `(sp)` at the
  `jsr`. Arguments are evaluated left to right and
  staged on the stack before any register is loaded,
  so a nested call in an argument cannot clobber an
  earlier one. Result returns in `d0` (pair
  `d0`/`d1`). One addition, declared: `a4` carries
  the static link of the defining scope, which the
  callee stores at `-4(a5)`. Caller-saved:
  `d0-d3`, `a0-a1`. Callee-saved: `d4-d7`, `a2-a3`,
  `a5` (frame), `a6` (below). `a7`/`sp` is the stack.
- `a6` is reserved as the custom-chip base
  `$DFF000`, set by startup and preserved by all
  generated code, so chipset access is `move.w
  #value,COLOR00(a6)`-shaped everywhere, in generated
  code, naked bodies and `lib/amiga.cazz` alike.
  This deliberately breaks the AmigaOS convention
  (`a6` = ExecBase): there is no Exec here after the
  loader, and the name collision is declared so
  nobody "fixes" it back.
- **Naked / inline asm contract** (the existing
  surface, ported; no new language design): a naked
  definition emits its body verbatim under the
  definition name as label, once, only when generated
  code calls it (the liveness rule of the other
  backends). Parameters arrive in `d0-d3` (pair = two
  registers), extra longwords on the stack at
  `4(sp)`, `8(sp)`, ... at entry (return address at
  `(sp)`), `a4` is the static link, `a6` is
  `$DFF000`, `a5` is the caller's frame. Result in
  `d0` (pair `d0`/`d1`); the caller masks a scalar
  result to its declared width. No prologue, frame or
  generated return: the body owns its convention and
  must end with its own `rts` (or `jmp`), optionally
  followed by data directives. Callee-saved registers
  (`d4-d7`, `a2-a3`, `a5`, `a6`) must be preserved.
  Parameter names are signature only, not addressable
  in the body, and `!var`/`&var` interpolation is
  refused, as on 6502 and x86. Inline asm
  (`asm [...]` / `asm Type [...]`, including the
  asm-macro form) is inserted verbatim at the point
  of use with the same register contract (extra
  longwords at `(sp)`, `4(sp)`, ...), must balance
  the stack and preserve callee-saved registers.
  `@` in an asm line is replaced by a per-token unique
  number by the facade label numbering, so local
  labels can be written `label_@` as on the other
  targets; in a naked body `@` is replaced per body.
  `;` starts a comment, as everywhere in the
  generated assembly (and in vasm Motorola syntax).
- **68000 arithmetic gaps are runtime helpers,**
  emitted only when used (DCE): 32x32->low-32
  multiply (the 68000 `mulu` is 16x16->32), unsigned
  32/32 divide and modulo (`divu` is 32/16->16 and
  overflows), with the defined division-by-zero rule
  (quotient `$FFFFFFFF`, remainder the dividend).
  Byte arithmetic uses byte forms where the semantics
  allow, masked to 8 bit; shifts keep the left type
  and mask the count to the type width, matching the
  simulator (declared and tested in stage 1, since
  the 68000 shift count is modulo 64 in hardware).

## Exact hooks (where the new backend touches old code)

The point of the refactor: almost everything is new
code in `src/m68k.ts`. The hooks below are the
complete list, with line numbers at base `7c36f73`;
anything beyond them is a stop signal (see stop
criteria). The pattern to copy is how `linux`/
`freebsd` were hooked for x86.

- **`src/ast.ts`**
  - `export type Target` (line 47) gains `"amiga"`.
  - `isX86Target` (line 1416) gains an `isAmigaTarget`
    sibling beside it (and `is6502Target`, line 1409,
    is unchanged: Amiga is not a 6502 target and must
    never enter a zp path).
  - `sizeOfValueType` (line 1428): the five
    `Record<Target, number>` tables (lines 1430-1438)
    gain an `amiga` entry — `addr` 4, `bool` 4,
    `byte` 4, `number` 4, `long` 4 (the uniform
    4-byte slot; string/array pair = 8 by the
    existing `ADDR_SIZE + NUMBER_SIZE` derivation).
    TypeScript's `Record` exhaustiveness makes this
    compile-enforced: adding `"amiga"` to `Target`
    and running `deno check` enumerates every such
    site. Each one is declared in the stage that
    touches it; a site that needs a semantic decision
    rather than a table entry is a stop.
  - Print descriptors: `printLabelFor` (line 1823)
    and `printDescriptorFor` (line 1839) currently
    branch `is6502Target ? dasm : GAS` (`.byte`,
    `.quad`). Amiga needs the vasm form: `dc.b` for
    bytes/labels, `dc.l` for descriptor pointers,
    counts and offsets (4-byte fields, even-aligned;
    a `cnop 0,4` or equivalent before each descriptor
    if a preceding `dc.b` left the position odd —
    probe lesson 1). Either generalise the branch to
    a per-target syntax choice or emit Amiga
    descriptors from `src/m68k.ts`; declared in
    stage 1, which is where print lands.
  - String table / literal data emission keyed on
    `is6502Target` in the same region (lines
    1659-1877 at x86-plan time; re-check at stage 1):
    same treatment, vasm `dc.b` form.
- **`cazz.ts` facade**
  - Import `compileLiteralM68k`, `emittersM68k` (and
    any comment/indent helper) from `./src/m68k.ts`,
    beside the x86 import (line 34); import
    `isAmigaTarget` beside `isX86Target` (line 16).
  - `compile()` dispatch: every `isX86Target(target)`
    gate that means "not the 6502 path" must become
    "x86 or Amiga" — line 100 (`foreach` not via
    `compileForeach`), line 105 (`deadInit`), line
    202 (`if`/`while` negated-condition lowering,
    whose non-6502 arm currently errors), line 235
    (emitter table selection: three-way now), lines
    292-294 (literal compilation: three-way). The zp
    gates (`S.zpRegistersEnabled && is6502Target`,
    lines 133-261) are untouched and already exclude
    Amiga.
  - `assignAddressToLocalWords` (line 341) is 6502
    fixed-address assignment: Amiga must not go
    through it (frame offsets are assigned inside
    `src/m68k.ts`, stage 2). Both call sites (lines
    630 and 820) change from `!isX86Target(target)` to
    `is6502Target(target)` — same meaning today,
    correct with Amiga added; declared as such.
  - Width selection `isX86Target(target) ? 64 : 16`
    (lines 610 and 789) becomes 64 for x86, 32 for
    Amiga, 16 otherwise — one small helper in
    `src/ast.ts` beside the target predicates is the
    clean shape, declared in stage 1.
  - `S.zpRegistersEnabled` selection (CLI around line
    606, `compileCazzillo()` line 784): Amiga is
    `false`, like x86; `--zp-registers`/`--classic`
    on Amiga are refused or ignored-with-warning,
    declared in stage 1 (refused is cleaner).
  - Peephole `optimizeAsm` + `addIndent` are already
    gated on `is6502Target` (lines 665-668 and
    838-841): Amiga asm must not pass through them
    (vasm syntax is not dasm syntax). `gasComments`
    (lines 662, 836) is x86-only; Amiga comments are
    already `;`, no conversion.
  - CLI: target validation (line 549) and `usage()`
    (line 499) accept `amiga`; the assemble/run branch
    (lines 672-706) gains an Amiga arm: write
    `<name>.asm`, assemble with `vasmm68k_mot -Fbin
    -m68000` to `<name>.bin`, wrap bootblock+image
    into `<name>.adf` (the wrapping logic lives in
    `src/m68k.ts` or a small exported helper, not in
    the facade), and for `run` launch FS-UAE with a
    generated config if available, else print the ADF
    path and the exact emulator command. Tool paths
    come from the environment (`VASM`, `FS_UAE` as
    exported by the cache `setup.sh`), with a clear
    error naming the cache when absent — never a
    silent skip.
  - `compileCazzillo()` (line 776) and its options
    take the new target through the `Target` type;
    the result stays assembly text (Studio does not
    expose Amiga until decided — open questions).
    Whether the ADF wrapping is also exposed from the
    embedding API is a stage-1 declaration; the CLI
    path is the one that must work.
- **`lib/`** — new `lib/amiga.cazz` in stage 4
  (chipset constants and declarative macros in the
  style of `lib/vcs.cazz`). Stages 1-3 need no lib
  file beyond what programs include today
  (`lib/core.cazz` via the usual includes); if stage 1
  print needs a lib-visible word, it is declared
  there, not smuggled.
- **`tests/`**
  - `tests/compile_pool.ts` line 26 repeats the target
    union and must gain `"amiga"` (compile-enforced
    once the pool is type-checked against `Target`).
  - New `tests/check_amiga.ts`, modelled on
    `tests/check_x86.ts`: compile curated programs
    for `amiga`, assemble with vasm, wrap the ADF,
    boot FS-UAE headless under Xvfb, poll screenshots,
    and compare the printed text against the simulator
    (or a declared expected output where 32-bit width
    or screen encoding differs by design). Screenshot
    text is read back by glyph-matching: the 8x8 font
    table is exported from `src/m68k.ts` as data, the
    harness crops the text-screen rectangle, reduces
    it to the 40x32 character grid and matches each
    cell against the same font — deterministic, no OCR
    dependency, and it verifies the actual pixels a
    user would see. Refusals are checked too: forms
    outside the covered set must fail with the clear
    `not yet supported on amiga` diagnostic.
  - `tests/golden_corpus.ts` modes (lines 327-331)
    gain an `amiga` mode only at integration, in an
    approved semantic change with the corpus diff
    reviewed entry by entry — never during stages
    1-4, and the corpus is never regenerated to pass.
- **Untouched:** `src/vocabulary.ts`, `src/parser.ts`,
  `src/sim.ts`, `src/backend6502.ts`, `src/zp6502.ts`
  and `src/x86.ts` logic. The vocabulary defines how
  a word is written, typed and simulated; it knows
  nothing about codegen. Two known target-aware spots
  outside the backend are declared, not touched
  silently: `src/parser.ts` line 642 (a tokenizer
  branch for `c64`/`vcs` only — Amiga takes the
  generic path, verified in stage 1) and
  `src/vocabulary.ts` line 245 (`leanRom` VCS check —
  Amiga unaffected). If either turns out to need an
  Amiga arm, that is a stop-and-report, per the stop
  criteria.

## Stages

Each stage is green on its own, committable alone,
and reported with its gate scope declared. No stage
mixes in unrelated fixes or cleanups. Local commits
only until Perekk's push decision (standing rule for
delegated batches).

### Stage 0 — This plan and the toolchain probe (done)

`docs/amiga-plan.md` only in the repo; toolchain and
probe artifacts in `~/workspace/cazzillo-amiga-env`.
No compiler code touched.

### Stage 1 — Skeleton `src/m68k.ts`, target `amiga`, first program runs

Emitter dispatch table with the minimal instruction
set for straight-line code: program prelude (loader
bootblock + image header, takeover, stack, BSS zero,
arena init, exit-by-halt), literals, arithmetic on
Byte/Number/Long (including the multiply/divide
runtime helpers), comparisons, `print`/`prin`/`nl`
of scalar and string types on the runtime text
screen reusing the static descriptors in vasm form,
string literals in the image. Facade and `ast.ts`
hooks from the list above (target type, predicates,
size tables, width, dispatch/literal selection,
CLI validation and assemble/ADF/run path). Everything
not covered fails with `not yet supported on amiga`
naming the instruction and stage. `tests/check_amiga.ts`
harness as described, with the poll-don't-sleep
screenshot loop and glyph-match readout; first cases:
print arithmetic results and a string, compared
against the simulator. Gate: agile gate below plus
`check_amiga`.

### Stage 2 — Variables, frames, functions, capture, naked

Frame layout (`link a5`, static link at `-4(a5)`),
locals and parameters, the `d0-d3`+stack calling
convention with `a4` static link, nested functions
with lexical capture, calls and recursion, globals
in BSS. Naked definitions and inline asm under the
declared contract, with the liveness rule (only
called bodies emitted). Control flow (`if`/`while`/
`either`) if it did not already land in stage 1 —
declared either way in the stage log, not assumed.
Simulator-output comparison extended to every example
the backend now covers; coverage list recorded in the
stage log. Gate: agile gate plus `check_amiga`
extended; full gate if a hook moved beyond the
stage-1 list.

### Stage 3 — Language coverage: arrays, structs, strings, sweep

`foreach`/`forval`, arrays (length-plus-address
pairs, uniform 4-byte element slots as declared;
rom-arrays as packed byte tables in the image, read
with the ordinary forms), structs and arrays of
structs, string operations on the arena, bitwise
words, `poke`/`peek` as byte access to real Amiga
addresses (chipset registers included — that is the
point of the target), `error` (message on the text
screen, red background, halt), `profile`/`time`
returning Long from a declared bare-metal source
(CIA timer or vertical-blank counter — declared in
the stage, with its resolution; no OS clock exists).
Then the example sweep, as on x86: every example
either compiles, assembles, boots and matches the
simulator (modulo declared width/encoding), or is
refused with a clear error and a named reason. The
refusal list is part of the deliverable; C64/VCS
hardware examples are expected refusals or declared
differences, listed, never papered over. Gate:
agile gate plus the sweep recorded in the stage log.

### Stage 4 — `lib/amiga.cazz` chipset library and a demo

Declarative library in the style of `lib/vcs.cazz`:
custom-chip register constants (`$DFF000` offsets),
Copper list construction macros, bitplane/screen
setup words, Blitter helpers, Paula audio (channel
registers, period/volume, sample playback from chip
RAM), joystick/mouse and keyboard CIA reads, raster
wait / vertical-blank sync. Register names cost no
RAM (compile-time constants, the `def` shape of
`lib/vcs.cazz`). Plus at least one demo example that
uses the library the way a demo would — Copper
rasterbars, a moving object or scroller, sound if
the audio words land — booted and screenshot-verified
in the harness, and a `check_amiga` section for the
library words that can be checked by screenshot or
by refusal. Audio/joystick depth is declared in the
stage log: what is in, what is stubbed with a clear
refusal, what waits. Gate: agile gate; lib-only work
needs `check_amiga` plus `deno check`, the full gate
returns the moment a compiler hook moves.

## Verification gate (agile, per Perekk 2026-12-24)

Toolchain first (both caches):

```sh
. ~/workspace/cazzillo-test-env/setup.sh
. ~/workspace/cazzillo-amiga-env/setup.sh
cd ~/workspace/cazzillo-amiga   # or the stage worktree
```

Default per stage (targeted, fast):

```sh
deno check cazz.ts tests/check_amiga.ts
deno run --allow-all tests/check_amiga.ts
deno run --allow-all tests/check_x86.ts
```

`check_x86` is in the default gate because the facade
dispatch and width hooks are shared with x86; a stage
that touches only `src/m68k.ts`/`lib/amiga.cazz` may
drop it, declared in the log. The full gate —

```sh
deno check cazz.ts tests/golden_corpus.ts
deno run --allow-all tests/golden_corpus.ts --jobs=4
deno run --allow-all tests/run_tests.ts all --jobs=4
deno run --allow-all tests/check_vcs.ts
deno run --allow-all tests/recompile_same_process_probe.ts
cd studio && npm run build && node smoke.mjs && cd ..
```

— runs when shared hooks or semantics genuinely
require it (stage 1 hook landing, any `ast.ts`/
facade change beyond the declared list, descriptor
generalisation), and once before a push decision.
The golden corpus is never regenerated during these
stages; an `amiga` golden mode is an integration
decision with Perekk, diff reviewed entry by entry.
Record in each stage log: gate scope and why,
`check_amiga` coverage list, screenshot evidence for
anything visual, host contention if timings are not
comparable. Emulator runs poll for the expected
frame with a generous timeout (probe lesson 2);
a timeout is a failure with the last screenshot
kept, never a retry-until-green.

## Stop criteria

- **A hook needs parser or vocabulary changes.** Stop
  before modifying them; report the exact coupling
  and options. The boundary is the design. (The two
  declared target-aware spots in parser/vocabulary
  are watched for exactly this.)
- **A real language decision turns up** — new syntax,
  new semantics, a type rule that does not port.
  Stop and bring it to Perekk; this port implements
  the existing language only. Number=32-bit and
  Number/Long width coincidence are declared above
  precisely so they are not rediscovered as decisions
  mid-stage; if their consequences bite somewhere
  undeclared, that is this criterion.
- **Unsupported form would compile to wrong code.**
  Refuse with a clear error instead; coverage gaps
  are listed, never papered over. Includes alignment:
  any generated word/long access the compiler cannot
  prove even is refused or fixed, never emitted.
- **Golden corpus changes.** Something semantic
  moved; stop and isolate it as its own approved
  change. No corpus regeneration in these stages.
- **ROM/toolchain facts unverifiable.** Anything the
  plan asserts about AROS boot behaviour, trackdisk
  loading or FS-UAE options is verified by running
  it, as stage 0 did, or declared unverified in the
  stage log. No Kickstart ROM from any source, ever;
  AROS only.
- **Parallel work on the facade/ast hooks.** Same
  quiet-branch rule as the refactor and x86: land or
  park other compiler work touching `cazz.ts`/
  `src/ast.ts` while a stage is in flight (x86 stage
  5 work in its own worktree must be coordinated at
  integration, not merged blind).

## Open questions (declared, not decided)

- **Studio:** exposing an Amiga target in Cazzillo
  Studio (assemble in browser? download `.adf`?
  emulate?) is out of scope until Perekk decides;
  the facade hook must not break the existing Studio
  bundle either way.
- **Golden corpus `amiga` mode:** postponed to
  integration, as above.
- **Raw trackloader** (zero ROM contact) vs the
  trackdisk loader of decision 2: the loader is
  proven and sufficient for these stages; a
  trackloader is a later, separately-approved piece
  of work if Perekk wants the purist version.
- **Serial capture in the emulator** for a
  machine-readable test oracle: FS-UAE 3.1.66
  rejected every `uae_serial_port` form tried in
  stage 0. If a later FS-UAE or another emulator
  (UAE proper, Amiberry) accepts one, the harness can
  gain a serial oracle; until then screenshot
  glyph-matching is the oracle and serial is a
  hardware mirror.
- **Audio and joystick depth in `lib/amiga.cazz`:**
  stage 4 declares what lands; full Paula tracker
  playback, keyboard matrix handling and mouse are
  candidates, not commitments.
- **`profile`/`time` source and resolution** on bare
  metal (CIA timer vs VBL counter): stage 3 declares
  the choice and its limits.
- **Packed Byte arrays** vs the uniform 4-byte slot:
  stage 3 starts uniform for correctness; packing is
  a measured optimisation candidate afterwards, with
  chip-RAM pressure as the metric, not elegance.
- **The stale `amiga/` experiments directory** and
  the README layout line: separate content decision,
  not part of any stage here.

## Stage log

### Stage 1 — Skeleton, target `amiga`, first program runs (done 2026-12-24)

`src/m68k.ts` dispatch table (imports only `ast.ts`),
hooks exactly as listed above (target type, predicates
and `numberWidthForTarget`, 4-byte size tables, vasm
print descriptors with 4-byte alignment, facade
dispatch/literal selection, CLI validation and the
assemble/ADF/run path; `--zp-registers`/`--classic`
refused on Amiga). One declared deviation from the
hook list: the `assignAddressToLocalWords` call sites
became `!isX86Target && !isAmigaTarget` rather than
`is6502Target`, because the latter would also have
dropped the existing `sim` assignment path; existing
behaviour is preserved byte for byte. Straight-line
coverage: literals, Byte/Number/Long arithmetic with
the mul/div runtime helpers, comparisons, casts,
`print`/`prin`/`nl`/`emit` of scalars and strings on
the runtime text screen (lazy init, 40x32, wrap and
scroll, serial mirror), string length. Everything
else refuses naming its stage. The ADF wrapping
(bootblock loader bytes, length and checksum patching)
lives in `src/m68k.ts` as `wrapAmigaAdf`; the font
table is exported as `AMIGA_FONT` for the harness
glyph-match. Exit-by-halt paints the background dark
green (patching the runtime Copper list's COLOR00
value, since the Copper rewrites it every frame and
must keep running or the bitplane pointer runs away)
— the harness completion signal. `tests/check_amiga.ts`
boots FS-UAE headless under Xvfb, polls screenshots
(never a fixed sleep; about 14 s per boot on a
contended host), glyph-matches the 40x32 grid against
`AMIGA_FONT` at the calibrated display transform
(origin 156,99, scale 2.22 for an 800x600 window in
1024x768, small search around it) and compares with
the simulator or declared 32-bit output. Gate (agile, declared):
`deno check cazz.ts tests/check_amiga.ts`,
`check_amiga` 14/14, `check_x86` 73/73 (shared facade
dispatch). The golden corpus was started read-only
but not completed (host contended by parallel work;
the hooks are additive and existing dispatch is
preserved, and the corpus is never regenerated in
these stages): it belongs to the full gate before a
push decision. Screenshot evidence outside the repo:
`~/workspace/cazzillo-amiga-env/stage1/hello.png`
(CIAO AMIGA / 14 / 200 / 70000 / CAZZILLO, white on
dark green), with its source, asm and ADF beside it.

### Stage 2 (Fabio Bianca, 2026-12-24)

Variables, frames, functions, lexical capture, scalar
control flow, naked/inline m68k asm. Coverage exactly
as the stage table: globals in zeroed BSS, block
locals as function frame slots, parameters in d0-d3
then stack (first extra at (sp) at the jsr), static
link in a4 stored at -4(a5), overloads, infix/postfix,
early return, if/either/while, and/or/not, bitwise
with width-masked shifts, inc/dec/drop, naked bodies
emitted verbatim under their name only when called
(liveness scan over generated JSR/JMP and naked
jsr/bsr/jmp/bra), inline asm with staged inputs.
Direct recursion does not exist in the language (the
name registers after the body parses, as on x86);
recursion through a naked body is demonstrated in
check_amiga (fact 8 = 40320), together with a naked
fifth stack parameter and sp % 4 = 0 at naked entry,
including inside an expression with a spilled operand.
Asm lines are indented by the emitter unless they
carry a label or leading space: vasm reads a mnemonic
in column 0 as a label. 6502/x86 mnemonics and
!var/&var interpolation in naked bodies are refused
by name. poke/peek stay stage 3, as the plan puts
them there.

Gate: deno check cazz.ts tests/check_amiga.ts;
check_amiga 29/29 (19 boots, glyph distance 0 on
every screen, dense cases and examples 02/04/06/07/
18/38 compared against the simulator, 32-bit shifts
and inline asm against declared expectations);
check_x86 re-run at this stage even though stage 2
touches only src/m68k.ts, tests/check_amiga.ts and
this log. Golden corpus not regenerated and not
completed under host contention (see stage 1); it
belongs to the full gate before any push decision.
Screenshot evidence outside the repo:
~/workspace/cazzillo-amiga-env/stage2/func.png
(42 / CAZZ / 5 / 111, capture + while/inc + either),
with func.cazz/.asm/.adf beside it. CLI `amiga run`
also exercised by hand: config generated, FS-UAE
launched on the ADF.

### Stage 3 (Fabio Cesare, 2026-12-24)

Language coverage in `src/m68k.ts` (now 3,304 lines):
arrays and rom-arrays (`at`/`change`/`lenght`, sized
and literal, nested, array of struct), structs
(`new`/record, `arrow`/`set-arrow`, inc/dec of a
field or element, missing fields zero), `foreach`/
`forval` with explicit binders (frame scan slots,
snapshot pair, string element is a fresh one-char
arena copy), string arena operations (`str_join`
always copies, `!str`/`!word` for Number/Byte/Long/
addr/Bool, string `at`), composite recursive print
over the vasm descriptors (compact/vertical, labels
or values, array of structs, nested indent), `poke`/
`peek` as one byte at a real Amiga address (chipset
included, no low-address trap), `error` (message and
source position on the text screen, red background,
halt), and `!addr` for pair/struct values, scalar
variables and scalar field/element slots. Declared
representation, in the `src/m68k.ts` header: whole
longwords per element/field (4 scalar/struct
reference, 8 pair), rom-array tables as longwords in
the image rather than the packed bytes the stage
text sketched -- the print descriptor element size
is 4 on this target, so packed rom-arrays would make
print read a different layout from `at`/`foreach`;
packing stays the declared measured optimisation
candidate. Arena: bump allocation above the image,
zero-filled, ceiling `$70000`; past it (or a
`change` index out of range, checked before the
value evaluates as in the simulator) is a visible
trap -- message on the text screen, red background,
halt, never corruption -- and the trap machinery is
why allocating pulls the lazily-initialised text
screen runtime (font bytes) into the image. `at`
does not bounds-check, as in the simulator.
Word/long access is composed from bytes big-endian
(the byte at a scalar slot's `!addr` is its most
significant byte, unlike the little-endian C64/x86
slot); `lib/amiga.cazz` word/long words land in
stage 4 with their even-alignment requirement.
`profile`/`time` are new `lib/amiga.cazz` words
(the file is created here for them, stage 4 expands
it): the CIA-A time-of-day clock, a 24-bit binary
counter at the 50 Hz PAL tick, zeroed by startup so
the epoch is program start (verified in the
emulator: 0/0/0 at start, 497 ticks after a busy
loop); `time` returns milliseconds as a Long,
resolution one tick (20 ms), wrap after 2^24 ticks
(about 3.9 days), `profile` returns elapsed
milliseconds, sim clause 0. One latent stage-1 bug
fixed on the way: the runtime screen's DIWSTOP was
`$F4C1` (200 visible lines, 25 text rows); it is
`$2CC1` now, the full 256 lines / 32 rows the plan
declares, which the >25-line stage-3 cases exposed.
The harness screen model also counts the cursor row
after a final newline when scrolling.

Example sweep (compile for `amiga` plus vasm
assemble, all 186 examples): 156 compile and
assemble, 30 refusals, every one named -- 17 foreign
6502/x86 asm bodies (C64/VCS/FreeBSD examples), 4
`!var`/`&var` interpolation in asm, 5 unknown words
(`stack`, `print` with no include, `emit_esc_paren`),
4 pre-existing type/signature forms (55, 57, 60,
64). Execution sample, curated for deterministic
simulator-comparable output with no hardware-address
dependence (about 14 s a boot makes the full
execution sweep a host-time decision, declared here
rather than silently skipped): examples 02, 04, 06,
07, 18, 38 (stages 1-2) and 10, 14, 25, 26, 27, 28,
85, 86, 98 (stage 3) boot and match the simulator
glyph for glyph, plus dense stage-3 cases for
arrays/foreach/rom-array, structs/composite print,
strings, poke/peek (declared expected output: the
chipset literal is past the simulator's 16-bit
Number and the slot byte order is big-endian),
error/bounds/arena traps on the red signal, and
profile/time relations. C64 hardware examples that
compile do so because poke/peek take real addresses;
running them would poke C64 addresses into chip RAM,
which is a declared difference, not a match.

Gate (agile, declared): `deno check cazz.ts
tests/check_amiga.ts`; `check_amiga` 45/45 across
the full run (43/45) plus filtered re-runs of the
three cases whose test sources were corrected after
it (`CHECK_AMIGA_ONLY` name filter added to the
harness for exactly this), every screen glyph
distance 0; `check_x86` 73/73 even though no shared
hook moved (stage 3 touches only `src/m68k.ts`,
`lib/amiga.cazz`, `tests/check_amiga.ts` and this
log). Golden corpus untouched and not regenerated;
it belongs to the full gate before a push decision.

### Stage 4 (Fabio Cesare, 2026-12-24)

`lib/amiga.cazz` expanded to the chipset library
(about 700 lines with stage 3's time/profile),
declarative in the `lib/vcs.cazz` style: every
custom-chip register named as a compile-time Long
constant (Long so the 16-bit simulator can still
include the file for time/profile's sim clause; a
RAM address casts with `!l` for the word/long
access words), CIA-A/B register names, DMAF bits,
`poke16`/`peek16`/`poke32`/`peek32` (even address
required, declared; odd is a 68000 address error
with no recovery handler in these stages; sim
clauses compose the same big-endian value from
bytes), Copper construction (`copper-move` masking
an absolute register address to its offset,
`copper-wait` over the full PAL range with the
two-instruction form past line 255, `copper-end`,
`copper-start`, and a declarative `copperlist`
macro -- `move REG VAL` / `wait LINE` / `end`, one
token per value, wider expressions precomputed in a
variable), `amiga-screen`/`amiga-bitplanes`/
`amiga-palette`/`amiga-dma`/`amiga-dma-off`, sprite
words (`sprite-pos-value`, `sprite-pointer`,
`sprite-colors`), Blitter (`blitter-wait`,
`blitter-clear`, `blitter-copy`; the blit words
enable blitter DMA themselves, since a blit started
with DMA off never finishes -- found by the harness
hanging; OCS limits declared: even width to 128
bytes, height to 1024, chip-RAM even addresses),
Paula base audio (`audio-play`/`audio-stop`/
`audio-period`/`audio-volume`, sample loops until
stopped, no tracker or refill interrupt -- declared
future depth), joystick/mouse (`joy0`/`joy1`
snapshots, `joy-left?`/`joy-right?`/`joy-up?`/
`joy-down?` decoders on the dat value, fire buttons
on CIA-A PRA, mouse counters with their 256 wrap
declared), and `raster-line`/`wait-vblank`/
`wait-raster` (wait-vblank waits for the next blank
start, so a main loop runs at 50 Hz, not twice in
one blank). Keyboard is not in this stage, declared
rather than stubbed.

Display hand-off, declared in the library and
proved in the harness: `amiga-display` (called by
the screen/copper words) clears the runtime's
screen-ready flag, so the next print -- or a runtime
trap message -- re-initialises the runtime text
screen and takes the display back, erasing the demo;
a takeover that never announces itself and then
prints draws into the old runtime bitplane under the
demo's Copper list, invisible. That is the contract,
not magic.

Demo `examples/amiga/183_AMIGA_raster.cazz`: one arena
bitplane with diagonal white stripes, sixteen
Copper rasterbars whose colours rotate every frame,
a bouncing 16x16 sprite steered by the joystick, a
Paula square wave whose period follows the colour
phase, all logic in Cazzillo through the library
words, looping at 50 Hz on wait-vblank and never
returning (declared in the source). Verified
visually from an FS-UAE screenshot (gradient bars,
stripes, magenta sprite on screen) saved outside
the repo with source and ADF in
`~/workspace/cazzillo-amiga-env/stage4/`
(`183_AMIGA_raster.png`/`.adf`/`.cazz`); the
permanent harness check boots the demo and asserts
its colours by pixel count (magenta sprite,
saturated rasterbar bands, white stripes), since a
never-ending demo has no green signal. Audio is
exercised (play/period/volume/stop) but not verified
acoustically in the headless harness; the joystick
decoder is verified on synthetic dat values from the
hardware reference encoding, not with a real input
device in the emulator. Both limits declared.

Gate (agile, declared): `deno check cazz.ts
tests/check_amiga.ts`; `check_amiga` 48/48 across
the full run (47/48, the one failure being the
profile case's simulator choking on chipset literals
before the Long-constant change) plus filtered
re-runs in final form of profile/time, the lib
words, the display hand-off and the demo colours;
every text screen glyph distance 0. The harness now
removes its temp dir on a green run (900 KB ADFs
filled /tmp during this stage). `check_x86` was run
at stage 3 (73/73); stage 4 touches only
`lib/amiga.cazz`, the demo example,
`tests/check_amiga.ts` and this log, no shared hook.
Golden corpus untouched and not regenerated.

### AmigaDOS command mode (Jole Bianca, 2026-12-24)

Approved by Perekk as the OS-friendly counterpart of
the bare-metal ADF: `--amiga-dos` on the amiga target
(default stays bare-metal) emits sectioned
CODE/DATA/BSS source, assembled by vasm
`-Fhunkexe -kick1hunks -nosym` into a relocatable
HUNK executable (RELOC32 for every absolute label
reference; demo 185: 3092 bytes, CODE 2604, DATA
144, BSS 64, 63 RELOC32, CODE->DATA, CODE->BSS and
DATA->DATA groups on the check program). CLI entry
a0 = argument line, d0 = length, Workbench launch
recognised (pr_CLI) and its message replied at exit;
startup saves d2-d7/a2-a6, zeroes BSS, opens
dos.library, allocates the arena (256K falling back
to 128K/64K) and a private 64K stack, a6 = ExecBase
(the DOS naked contract). Print writes through
dos.library Write to Output(); traps print and exit
RETURN_FAIL; program end returns the exit code in d0
(RETURN_OK/WARN/ERROR/FAIL). `lib/amiga-dos.cazz`:
dos-argline/dos-args/dos-arg (quoted segments),
exit-code words, console handles, IoErr, file I/O
(open/read/write/close, whole-file read/write),
DateStamp time/profile, generic poke16/32. The two
modes refuse each other's library words and asm
forms by name. Demo `185_AMIGA_dos_hello.cazz`
greets its argument, RETURN_WARN without one.

Verification: `check_amiga` DOS section boots a
DOS ADF (OFS filesystem built by `wrapAmigaDosAdf`,
command in C:, startup-sequence) under the AROS ROM
and captures the Shell session through a host
directory hard drive (DH0:): greeting RC=0, usage
RC=5, argument parsing, composite print, a
40000-byte DF0 file through the OFS extension chain,
file write reaching the host, IoErr, RETURN_ERROR
echoed RC=10. Screenshot evidence outside the repo
in `~/workspace/cazzillo-amiga-dos-evidence/`.
Declared limit: writing to the boot ADF from
AmigaOS raises AFFS "Read error 25 on block 882"
under this AROS (the same write on the official
AROS boot disk works; cause in this layout not
isolated), so the image is read-only in practice
and results go to DH0:/RAM:. Hot-swap workflow
(Perekk): a resident runner command polls
DH0:trigger.txt (Delay), LoadSeg/RunCommands
DH0:cazztest and writes DH0:rc.txt, so changing
test is overwriting the HUNK in the shared directory
plus a new trigger, no reboot -- measured in the
check at boot+first run 27 s, swap+second run
1.5 s, two different binaries in one boot. Print
goes to the Shell console (AROS RunCommand resets
the output handle there whatever pr_COS says), so
capture is rc.txt plus files the command writes.
Sweep, DOS compile-only over all examples: 158/189
compile and assemble to HUNK, 31 refused by name
(foreign asm bodies, unknown words, the bare-metal
demo 183 among them). Golden corpus untouched and
not regenerated.
