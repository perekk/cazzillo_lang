# Splitting the cazz.ts monolith: staged refactor plan

Status: plan approved 2026-12-23. Stage 0 (the golden corpus)
landed with this document. No stage after 0 has started.
This plan is written to be executable from a clean chat with no
other context: exact commands, stage order and stop criteria
are below.

## Why

`cazz.ts` is 36,742 lines at the base of this plan
(`zp-registers`, tree identical to remote `3252171`). The
README still describes it as roughly 12,000 lines. The size is
not the real problem; the coupling is. One file contains the
tokenizer, grouping, macro expansion, type checking, AST
optimisations, the simulator, the classic 6502 backend, the
zero-page register backend (almost half the file), the dead
FreeBSD branches, the CLI and the embedding API used by
Cazzillo Studio. Every compiler step touches the same file, so
parallel work conflicts, and adding a new backend (x86-64
Linux/FreeBSD, see the last section) would mean editing
instruction definitions that also define parsing and typing.

The goal is a small number of files with one dependency
direction: parsing and AST creation separated from per-platform
code generation, so a backend can be added, read and tested
without opening the parser, and vice versa.

Non-goals: no semantic change, no language change, no
performance change, no rewrite. Every stage moves code
verbatim and proves the output did not change. If a stage
seems to need a semantic fix, stop and make that fix its own
approved step first.

## Current map (measured at the base)

| Lines | Region |
| --- | --- |
| 1-641 | Constants, zp pool configuration, zp backend state, fallback report, log level |
| 642-5563 | Core types (`Token`, `ValueType`, `Context`), numeric semantics, and helpers interleaved across targets: classic/FreeBSD/sim word access, print descriptors, bitwise and inc/dec instruction factories |
| 5564-11744 | `createVocabulary()`: about 6,180 lines; each instruction carries parse metadata, `ins`/`out` typing, simulator semantics and `generateAsm` for every target |
| 11745-17225 | Host interface and diagnostics, tokenizer, macro expansion, grouping, type checking, `optimize()`, dead-code elimination, naked-body emission, literal compilation |
| 17226-34458 | Zero-page register backend: about 17,232 lines, expression/statement lowering, range analysis, LICM, inlining, allocation inputs |
| 34459-35774 | `compile()` dispatch, asm peephole, fixed-address assignment, allocation analysis and hot-variable allocation |
| 35775-36261 | Simulator runtime helpers and `sim()` |
| 36262-36742 | Shell execution, VCS subset check, CLI `main()`, `resetCompilerState()`, `compileCazzillo()` embedding API |

## Real couplings (why naive slicing fails)

- **The vocabulary is four jobs in one object.** `Instruction`
  bundles position/priority/arity (parsing), `ins`/`out`
  (typing), `sim` (semantics) and `generateAsm` /
  `generatePreludeAsm` / child hooks (every backend). There
  are 96 `generateAsm` occurrences in the file. Splitting by
  line ranges without splitting this type creates circular
  imports everywhere.
- **Parsing executes the simulator.** Macro expansion runs
  compile-time code through `sim()`, so the parser depends on
  the vocabulary and the simulator, and instruction `sim`
  bodies depend on simulator helpers. Parse -> AST -> backend
  is not a clean pipeline; it is parse+expand+typecheck with
  simulation inside.
- **Mutable global state.** About 90 top-level `let` variables
  (zp plans, label counters, macro expansion state, host
  virtual filesystem, diagnostics) are reset by
  `resetCompilerState()` before each compilation.
  `compileCazzillo()` is therefore not reentrant in one
  isolate; the test harnesses compile in worker pools for
  exactly this reason.
- **`Token` is annotated by every phase.** The AST node type
  carries fields stamped by grouping (`context`,
  `functionSignature`), optimisation (`deadInit`,
  `deadStore`), zp analysis (`zpRangeHi`), macro expansion
  (`metadata`, `expansionLevelBlock`) and code generation
  (`functionIndex`). The type stays shared; do not try to
  split it per phase in this refactor.
- **`compile()` and the zp backend call each other.**
  `compile()` tries zp statement forms first and falls back to
  the classic dispatch; zp code calls `compile()` recursively
  for fallback subtrees and inlined bodies.
- **Target knowledge leaks into shared code.** Numeric width
  (16-bit Number on C64/VCS/simulator, 64-bit on FreeBSD),
  value sizes, print descriptors and naked-body roots are
  target-aware outside the backends. The 69
  `target === "freebsd"` branches are dead in practice: the
  FreeBSD target does not compile any program with variables
  since fixed-address storage landed (see the x86 section).
- **External importers.** `studio/src/compiler-worker.js` and
  the tests import `compileCazzillo` from `../cazz.ts`;
  esbuild bundles the compiler into the Studio worker. The
  facade must keep that import path working.

## Target structure

```
cazz.ts            facade: CLI main(), compileCazzillo() API,
                   pipeline orchestration, re-exports
src/ast.ts         Token / ValueType / Context / Location,
                   numeric semantics, diagnostics, shared
                   compiler state (CompilerState)
src/vocabulary.ts  instruction definitions: position,
                   priority, arity, ins/out, sim semantics.
                   No generateAsm.
src/parser.ts      tokenizer, grouping, macro expansion,
                   type checking, optimize(), DCE
src/sim.ts         simulator runtime (SimEnvironment, heap,
                   sim() driver)
src/backend6502.ts classic dispatch table
                   Record<TokenType, Emitter>, runtime
                   prelude/epilogue, naked bodies, peephole
src/zp6502.ts      zero-page register backend and its
                   analyses (range, LICM, inlining, CSE)
src/x86.ts         future x86-64 Linux/FreeBSD backend
                   (not part of this refactor; see below)
```

Dependency direction, one way only:

```
ast  <-  vocabulary  <-  parser
ast  <-  sim         <-  parser (macro expansion)
ast  <-  backend6502 <-  zp6502 (fallback callback)
ast  <-  x86 (future)
cazz.ts (facade) imports all of the above; nothing imports it
```

The conceptual move is one: **`generateAsm` leaves
`Instruction`.** The vocabulary remains the definition of the
language — how a word is written, typed and simulated — and
each backend owns a dispatch table from `TokenType` to its
emitter, including the prelude/child hooks the classic
dispatch needs:

```ts
type Emitter = {
    prelude?: (token: Token, target: Target) => Assembly;
    childPrelude?: (token: Token, index: number, target: Target) => Assembly | undefined;
    childEpilogue?: (token: Token, index: number, target: Target) => Assembly;
    emit: (token: Token, target: Target) => Assembly;
};
```

## Rules for every stage

1. **Mechanical moves only.** Code moves verbatim, by script
   over line ranges where possible, not retyped. The diff of a
   stage shows moved blocks plus import/export lines and
   state-object prefixes. Anything else is a stop signal.
2. **One stage per commit**, each commit green on its own and
   pushable. Stopping after any stage leaves the repository
   better than before; there is no big-bang merge.
3. **No semantic change mixed in.** No fixes, no cleanups, no
   renaming beyond what the move requires. Dead FreeBSD
   branches ride along verbatim until the x86 stage deletes
   them as its own approved change.
4. **Quiet branch.** No parallel stacks touching `cazz.ts`
   while a stage is in flight. Land or park other compiler
   work first; rebase the refactor branch onto the new
   `zp-registers` head before starting a stage, and regenerate
   nothing: the golden corpus must still match, or the rebase
   brought a semantic change that needs its own approval.
5. **The golden corpus is never regenerated to pass.** Only an
   approved semantic change regenerates it, in that change's
   commit, with the diff reviewed entry by entry.

## Verification gate (every stage)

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

The golden check is the equivalence proof: 651 entries at the
base (558 example compilations: 186 examples x C64 zp, C64
classic, VCS; 48 flag variants; 5 inline probes; 40 simulator
runs), each recording outcome, asm length and SHA-256, and
normalized diagnostics or simulator output. Identical corpus
means identical asm, diagnostics and simulator behaviour on
everything the corpus covers. The suite, VCS check and Studio
smoke then prove the assembled and emulated behaviour on top.

Record in the stage log: golden wall time and slowest compile
(compile-time regressions are the one performance axis a pure
move can affect; target performance cannot change when the asm
is byte-identical).

## Stages

### Stage 0 — Golden corpus (done with this plan)

`tests/golden_corpus.ts`, `tests/golden_corpus.json`, the
shared compile pool extracted to `tests/compile_pool.ts`, and
the worker protocol extended with target/flag fields. The
compiler itself is untouched.

Gate: golden generated at the base, then checked identical in
two separate processes; `deno check` clean; one alloc-report
suite case green through the extracted pool. The full suite is
not rerun for this stage because `cazz.ts` did not change.

### Stage 1 — Remove the orphan `cazz.js`

`cazz.js` in the repository root is a stale compiled output
that nothing imports (only the README layout table mentions
it). Verify with a repository-wide search, delete the file,
fix the README line. One trivial commit, golden check only.

### Stage 2 — `src/ast.ts` and the state object

Move the leaf layer: core types, numeric semantics
(`wrapNumber`, `wrapByte`, `wrapLong`, masks), diagnostics
types, and the shared mutable globals into one exported
`CompilerState` object `S` with `resetCompilerState()` beside
it. References become `S.<field>` by mechanical rename script.
No behaviour change; the state object is deliberately not a
class and not threaded as a parameter in this refactor —
that would touch every signature and is a separate decision.

Circular-dependency note: `ast.ts` imports nothing from the
compiler. Everything else imports it. This stage is what makes
the later extractions possible without cycles.

### Stage 3 — Extract `src/zp6502.ts`

Move lines 17226-34458 (the zp backend) plus its state fields
and the allocation/range analyses it owns. This is the largest
block and already the most separate; alone it halves
`cazz.ts`.

The `compile()` <-> zp cycle is broken with a callback: the
facade passes a `compileNode(token, target)` function into the
zp entry points that need classic fallback, instead of zp
importing the dispatch. The dispatch keeps trying zp forms
first, exactly as today.

### Stage 4 — `src/backend6502.ts`: dispatch table

Move every `generateAsm` / prelude / child-hook body out of
`createVocabulary()` into a `Record<TokenType, Emitter>` table
in `backend6502.ts`, verbatim, still receiving `target`.
`Instruction` loses those fields; the vocabulary keeps parse
metadata, typing and `sim`. The classic runtime
prelude/epilogue, naked-body emission, `compileLiteral` and
the asm peephole move with it. Dead FreeBSD branches inside the
moved bodies ride along unchanged; deleting them is the x86
stage's job, not this one's.

### Stage 5 — Split `src/vocabulary.ts` and `src/parser.ts`

With code generation gone, `createVocabulary()` (now parse
metadata, `ins`/`out`, `sim`) moves to `vocabulary.ts`. The
tokenizer, grouping, macro expansion, type checking,
`optimize()` and DCE move to `parser.ts`. The parser imports
the vocabulary and the simulator (macro expansion executes
compile-time code); the vocabulary imports neither.

### Stage 6 — Extract `src/sim.ts`

Simulator runtime: `SimEnvironment`, heap and string table,
`sim()` driver and its helpers. Instruction `sim` bodies stay
in `vocabulary.ts` and receive the environment type from
`ast.ts`/`sim.ts`; if a direct cycle appears, the environment
interface lives in `ast.ts` and only the implementation moves.

### Stage 7 — Slim facade

What remains in `cazz.ts` should be the pipeline orchestration
(tokenize -> parse -> optimise -> assign -> allocate ->
compile -> peephole), CLI `main()`, `compileCazzillo()` and
re-exports. Update the README layout and the "roughly 12,000
lines" claim. `deno check`, golden, suite, Studio smoke as
usual; also confirm the Studio bundle still builds from the
facade import path.

## Risks and declared limits

- **Corpus equivalence is not formal equivalence.** The golden
  corpus proves identical output on 186 examples in three
  modes, flag variants, probes and curated simulator runs.
  Paths outside it — the dead FreeBSD target, CLI shell-outs
  to dasm/x64, Studio UI behaviour, host progress callbacks,
  unprobed error paths — are covered only by the suite, the
  VCS check and the Studio smoke, or not at all. New probes
  are cheap; add one whenever a stage touches a path the
  corpus cannot see.
- **Timeouts are recorded, and must stay rare.** Compile
  budget is 60s per compilation, simulator 20s; at the base
  the slowest compile was about 15s under parallel load and
  nothing timed out. A timeout entry appearing in a check is a
  failure to investigate, not a diff to accept.
- **Compile time can regress** through import structure or
  accidental quadratic behaviour in moved code. The golden
  wall time is the canary; target performance cannot regress
  while asm is byte-identical.
- **The state object is a halfway house.** It removes the
  import-cycle problem but keeps global mutable state and the
  non-reentrancy of `compileCazzillo()`. Making the compiler
  reentrant is a later, separate design decision.
- **Parallel work is the main operational risk.** A stage
  diff is mostly moved lines; rebasing it over semantic
  changes to the same regions is where mistakes would hide.
  Rule 4 (quiet branch) exists for this reason.

## After the refactor: the x86-64 backend

The refactor exists to make this step clean, but it is not
part of it and needs its own approval. The FreeBSD target is
currently dead: any program with variables fails with
`target system 'freebsd' not yet implemented`, because
fixed-address storage (`WORD_ADDRESSING_SCHEME = "FIXED"`) was
only ever implemented for the 6502, and the old stack scheme
rotted too. Its branches were kept syntactically current
(64-bit numeric semantics, bitwise, Long, syscall macros,
print descriptors) but never tested end to end; there are zero
FreeBSD cases in the suite.

The agreed direction, undecided in detail: a shared x86-64
backend in `src/x86.ts` for Linux and FreeBSD, differing only
in syscall numbers (`lib/linux.cazz` vs `lib/freebsd.cazz`)
and linker emulation, so it can be tested end to end on Linux
and FreeBSD inherits a live backend. Architecture sketch:
frame stack slots `[rbp-offset]` for locals, System V style
register parameters and returns, register expression
evaluation (never push/pop), then hot-variable promotion to
callee-saved registers in the zp philosophy, measured against
gcc -O2 on identical algorithms. When that stage lands, the
dead FreeBSD branches in `backend6502.ts` are deleted and the
golden corpus gains Linux/FreeBSD modes in the same approved
semantic change.
