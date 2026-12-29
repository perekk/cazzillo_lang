# End-to-end tests (C64 target)

These tests compile a `.cazz` program, assemble it, run the `.prg` in
the VICE C64 emulator (`x64sc`) headless, dump the whole 64K of RAM
and check what ended up on the screen — and, when a case asks for
it, raw bytes at given addresses.

## Running

From the repository root:

```sh
deno run --allow-all tests/run_tests.ts
```

With no argument this runs the default suite: every case except
the benchmark cases (see below), which compile and run twice and
assert on emulated time. The final line reports how many
benchmark cases were skipped.

Pass a substring to run only matching cases:

```sh
deno run --allow-all tests/run_tests.ts 70-zp
```

A substring that matches benchmark cases runs them, so
`deno run --allow-all tests/run_tests.ts bench` runs only the
benchmarks. Pass `all` to run every case, benchmarks included:

```sh
deno run --allow-all tests/run_tests.ts all
```

Cases run in parallel, each in its own temp directory with its
own timeout, and results are reported in the original case order.
The worker count defaults to `min(8, available cores)`; override
it with `--jobs=N` or the `CAZZ_TEST_JOBS` environment variable
(`--jobs=1` reproduces the old sequential run). Compilation
happens in-process: each job slot owns a Deno worker
(`tests/compile_worker.ts`) that imports the compiler once and
compiles one case at a time through `compileCazzillo()`, whose
global state resets per call, so isolation matches the old
subprocess-per-case runner without a Deno startup per case; a
hung compile is stopped by terminating and respawning its
worker. Set `CAZZ_TEST_COMPILE=cli` to compile through the old
`deno run cazz.ts` subprocess per case instead. dasm and VICE
stay external subprocesses either way. Benchmark cases
run in the same pool: the times they assert on are emulated jiffy
time, deterministic under host CPU contention. The final lines
report total wall time and the five slowest cases.

Exit code is 0 when every selected case passes, 1 on any failure,
2 when the setup is incomplete. Set `CAZZ_TEST_KEEP_TMP=1` to keep
the per-case temp directories (`.asm`, `.prg`, `.sym`, `memory.bin`)
for debugging.

## Prerequisites

- **deno** — runs the compiler and this harness.
- **dasm** — the compiler shells out to it to assemble. Override its
  path with the `DASM` environment variable.
- **VICE** (`x64sc`) — runs the program. Override its path with the
  `X64SC` environment variable.
- **C64 ROM images** — VICE needs the KERNAL, BASIC and chargen
  ROMs. Distribution packages often ship without them (the Debian /
  Ubuntu `vice` package does, for licensing reasons). The official
  VICE release tarball contains them under `data/C64/`; copy
  `kernal-901227-03.bin`, `basic-901226-01.bin` and
  `chargen-901225-01.bin` into VICE's C64 system directory
  (e.g. `/usr/share/vice/C64/`), or point `CAZZ_VICE_DIRECTORY` at a
  directory containing them and the harness will pass it to VICE.
- **A display, or xvfb** — the Gtk3 build of VICE wants a display
  even in console mode. On a headless Linux box install `xvfb`; if
  `DISPLAY` is unset and `xvfb-run` is in PATH, the harness wraps
  `x64sc` with it automatically.

On Ubuntu, for example: `sudo apt install vice dasm xvfb`, then add
the ROM images as above.

## How a case runs

1. The source is copied to a temp directory and compiled in a
   compile worker (zp registers, the only C64 backend since
   the classic whole-program mode was removed); the asm is written to the temp directory and assembled
   with dasm there, so build artifacts never land in the
   repository. Includes resolve in the worker's virtual
   filesystem (`lib/*.cazz` read once by the runner). With
   `CAZZ_TEST_COMPILE=cli` the source is instead compiled by the
   `cazz.ts c64 compile` subprocess with the repository root as
   working directory, so `include "lib/..."` resolves as usual.
2. The address of `END_PRG` — the idle loop the runtime jumps to
   when the program is done — is read from the dasm symbol file.
3. `x64sc` starts headless in warp mode, injects the `.prg` into
   RAM (`-autostartprgmode 1`, so no drive ROM is needed), and stops
   at a breakpoint on `END_PRG`. A cycle limit (`limitCycles`,
   default 100M) and a wall-clock timeout (`timeoutSeconds`,
   default 60) bound programs that never finish.
4. At the breakpoint the VICE monitor dumps all of RAM
   (`bsave ... $0000 $ffff`) and quits. The harness decodes the
   screen from screen RAM at `$0400` (C64 screen codes) and compares
   it with `expectScreen`; `expectMemory` entries compare raw bytes
   at an address. Failures print expected vs. got.

Note the screen check assumes the default screen at `$0400` and
text printed from the top-left after a clear, which is what the
runtime does. Programs that relocate the screen or draw graphics
need `expectMemory` checks instead (or in addition).

## Adding a case

Append an entry to `cases.json`:

```json
{
  "name": "my-case",
  "source": "examples/c64/NN_something.cazz",
  "zpRegisters": true,
  "expectScreen": ["first line", "second line"],
  "expectMemory": [{ "addressHex": "0084", "bytes": [3, 0] }]
}
```

`zpRegisters` and `expectMemory` are optional (`zpRegisters`
is historical: C64 cases always compile zp now). `expectScreen` lists
the non-empty screen lines from the top, trailing spaces trimmed.
An `allocReport` case instead compiles with `--alloc-report` on
zp registers (which also activates
hot-variable allocation into the R8-R13 zero-page pool) and checks
that the printed report contains the listed substrings; it does not
run the emulator.

## Benchmark case

The `bench-*` cases are excluded from the
default suite (run them with the `bench` or `all` filter): each
source (`tests/bench_loop.cazz`, nested loops with comparisons,
assignments and `inc`, `tests/bench_array.cazz`, nested loops
with `change`/`at` on fixed-address arrays, and
`tests/bench_divmod.cazz`, nested loops updating indexes with
`% 64` and `/ 2`) is compiled and run once on zp registers
(the zp-vs-classic comparison retired with the C64 classic
whole-program mode). The program
prints its result, then the elapsed time measured by `profile`,
which reads the KERNAL jiffy clock (1/60 s granularity, reported
in ms). Warp mode makes the host run as fast as it can, but it
does not change how many emulated cycles the program executes, so
jiffy time is deterministic *emulated* time: runs are
directly comparable across compiler changes, and repeated runs
give the same numbers. The suite checks the correct result and
reports the time; it never asserts an exact
millisecond value, because the jiffy granularity is coarse
(about 16 ms) and the absolute number is emulated time, not a
promise about any particular real machine. The iteration count
is chosen so the run takes many jiffies, keeping the number
meaningful without slowing the suite down.

## Limits

- Screen and memory checks verify behaviour. Timing is covered
  only by the benchmark cases above, in emulated jiffy time; the
  numbers examples 67/68 print under the harness are likewise
  emulated time, useful for comparing code paths, while absolute
  hardware timing still belongs on a real machine or a normally
  clocked emulator.
- Emulator fidelity is VICE's: excellent for CPU and screen RAM,
  which is all these tests look at, but it is still an emulator.
- The breakpoint relies on the runtime's `END_PRG` idle loop. A
  program that never returns to it (infinite loop by design) hits
  the cycle limit and fails with "no memory dump produced".

## Golden corpus

`tests/golden_corpus.ts` is a characterization snapshot of the
compiler's observable output, separate from the behavioural
suite above. Examples live by class under `examples/`
(core, c64, vic20, vcs, amiga, sharp, x86) and the folder is
the declaration: core examples compile on every executable
target (C64 zp, VIC-20, linux, freebsd, Amiga,
AmigaDOS), platform examples only on their own target, Sharp
examples are covered by check_sharp instead. It compiles
through
`compileCazzillo()` in the shared compile pool, runs flag
variants (no-inline, restricted zp pool, alloc report, zp
fallback report) on a representative subset, pins exact
diagnostics for small inline error probes, and runs a curated
list of examples in the standalone simulator. Each entry in
`tests/golden_corpus.json` records the outcome (ok, error or
timeout), the asm length and SHA-256, and the normalized
diagnostics or simulator output. Errors are data: a broken
example must keep failing in exactly the same way.

Check the current compiler against the snapshot:

```sh
deno run --allow-all tests/golden_corpus.ts
```

Exit code is 0 when the corpus is identical, 1 with a per-entry
diff summary when anything changed. `--jobs=N` (or
`CAZZ_TEST_JOBS`) sets the worker count.

Regenerate the snapshot only after an approved semantic change:

```sh
deno run --allow-all tests/golden_corpus.ts --update
```

Update is one loop, not regenerate-then-recheck: each entry is
compiled once, the behavioural checks the corpus carries for it
run from that same compilation (C64 VICE and alloc-report cases
from `tests/cases.json`, simulator entries against their
recorded output), and only when they all pass is that
compilation's asm/result registered as the new golden. A
status transition (ok <-> error/timeout), a changed simulator
result, a removed entry or a failing execution case blocks the
update and leaves `golden_corpus.json` untouched, so a bug is
never registered as the new truth; modes with no behavioural
case (VIC-20, VCS, linux, freebsd, Amiga) are guarded by that
status-transition check, their execution checks staying in the
gate exotic sections and `check_x86`. When the approved change
itself alters a recorded result, a status or the entry set,
declare it with `--allow-result-change` (execution cases must
still pass against `cases.json`). The same loop is the gate's
unified pass: `tests/gate.ts frequent --update` registers from
the gate compilation itself, after probes/x86 pass, with no
second compile-everything pass. `--only=TEXT` restricts both
forms to matching entries and their cases.

Never regenerate to make a refactoring pass. A refactoring that
changes the corpus is wrong until proven otherwise; see
`docs/refactor-plan.md`.

## Probes

The `tests/*_probe.ts` files pin macro/parser behaviour case
by case. Every case resets the compiler, but the library it
includes comes from the `.caxx` snapshot (below) after the
first case, so a probe file no longer pays the full library
parse per case. Run them in a small pool:

```sh
deno run --allow-all tests/run_probes.ts [--jobs=N] [substring...]
```

Default `--jobs=3`: each probe peaks at a few hundred MB
RSS, so raise it only with RAM to spare.

### .caxx library cache

Macro expansion against the library scope is most of a
small program's compile time, so the cache stores the
expanded scope, not a parse: for a program starting with
library includes (the implicit 6502 runtime plus leading
`include` statements), the snapshot holds the grouped
definition tokens of the prefix with their context tree
and definition specs, the expansion-scope template for
the full prefix with its DCE and clone plans, the alias
registry, the derive/union registry state and the
gensym/expansion counters as the prefix leaves them, so
hygiene names continue identically. It is serialized to
`.caxx/` under the working directory (`CAZZ_CAXX_DIR`
moves it) and kept in process between compilations of
one host; the compile pool workers share the disk store.

Every load deserializes a fresh graph -- tokens, contexts
and specs are mutated by grouping, DCE and the simulator,
so the cached copy is never the working copy -- and the
build compilation also continues from a deserialized
copy, so build and hit are the same code path. The
template is prebuilt at snapshot time; its counter
consumption is recorded as a delta and applied at the
first user macro expansion, where the lazy build would
have happened, and a divergent scope (captured-name
default substitution, naked sim body) discards the
cached template and builds for real. Invalidation is by
content: format version, compiler version, a hash of the
compiler sources, target and Number width, and the
sha256 of every dependency source in the include
closure. Anything the snapshot cannot reproduce exactly
-- user code before the includes, a non-definition
prefix statement, a first user token continuing the
library, verbose logging, macro-expansion tracing, a
corrupt file -- falls back to parsing the whole program.
`--no-caxx` / `CAZZ_CAXX=0` disables it;
`CAZZ_CAXX_DEBUG=1` reports hit/build/fallback.

`tests/caxx_probe.ts` proves isolation (a case adding an
overload, assigning a transported definition, creating
an alias and declaring a union leaves nothing for the
next case), asm equivalence with the no-cache compiler
including the divergent scopes and Sharp Real, and
invalidation on a changed library and a corrupt disk
snapshot. Per-case reset stays: it is what makes the
snapshot restore the whole library state, and it costs
nothing next to the parse it replaces.

## Gate levels

`tests/gate.ts` is the unified gate. The frequent level
(target <= 10 minutes) runs the probes, then one unified
pass over the golden matrix: each example/mode compiles
once, the asm is compared with the corpus and, when a
suite case covers that example/mode, executed in VICE
from the same asm; then check_x86. Compilation of every
example class stays in the frequent level via the golden
matrix. (The C64 classic mode, its golden entries and its
suite twins were removed once zp reached zero fallback on
the examples.)
The exotic level (Amiga FS-UAE, Sharp, VCS execution)
runs on request or before an important push:

```sh
deno run --allow-all tests/gate.ts frequent [--jobs=N] [--only=TEXT]
deno run --allow-all tests/gate.ts exotic
```

Section times print on every run.
