# Cazzillo Studio -- spike log

Date: 2026-12-20. Built on `zp-registers` at `05812b8`, rebased onto
`187c6fc` (metadata step 3) before pushing; suite re-run green after
the rebase (74/74, same `libGLEW` stub workaround as below). A GitHub
Pages workflow (`.github/workflows/studio-pages.yml`) rebuilds and
publishes the studio on every push to `zp-registers` touching the
compiler, libraries, examples or studio, gated by `studio/smoke.mjs`.

Goal: prove the three technical risks of an in-browser Cazzillo studio
on a static page -- (1) compiler in a Web Worker, (2) dasm in the
browser producing the same `.prg` as the native CLI, (3) VICE x64sc
(EmulatorJS) loading and reloading the generated `.prg`. UI is
deliberately minimal: textarea, Run button, console, asm view,
emulator iframe. CodeMirror 6, the IndexedDB file manager, examples /
demo menus and the GitHub Actions deployment are later phases.

## How to try it

```
cd studio
npm install
npm run build     # bundles ../cazz.ts, snapshots lib/*.cazz into dist/
npm run serve     # http://127.0.0.1:8137/
```

The page opens with the plasma demo (`examples/c64/66_C64_demo.cazz`).
Press Run: compile (fresh worker) -> dasm -> `.prg` Blob URL ->
emulator iframe. Edit the source and Run again: the iframe restarts
with the new program, the page does not refresh. The header shows the
compiler branch/commit the page was built from.

## 1. Compiler in a Web Worker -- works

`cazz.ts` gained a small embedding API instead of a browser shim:

- `compileCazzillo({ files, entry, target, zpRegisters, onLog })`
  runs the same pipeline as `cazz.ts c64 compile` over an in-memory
  virtual filesystem (`/main.cazz`, `/lib/core.cazz`, ...); `include`
  directives resolve against that map.
- Errors are data: `logError` collects `{filename, row, col, message,
  warning}` diagnostics and `exit()` throws `CazzilloCompileError`
  carrying them, instead of printing and killing the process. Exact
  positions work, including macro errors: `byte-array` on
  `'[1 300 4]` reports `/main.cazz:2:21`, the column of the `300`.
- Mutable global state is reset at the start of every call; the
  studio still spawns a fresh worker per Run (isolation from
  compile-time macro execution, hard timeout via `terminate()`).
- The engine's debug `console.log` tracing (2,468 lines for the
  plasma compile) is captured during host compilations and forwarded
  to `onLog`; the studio counts and suppresses it.
- CLI behaviour is unchanged: `main()` only runs when the module is
  executed directly under Deno (`import.meta.main`), and the test
  suite is green (see below). One deliberate micro-change:
  `typeof` in asm mode now goes through `exit()` like every other
  fatal error instead of a bare `Deno.exit()` (exit code 1, and a
  proper diagnostic in host mode).

Measured (plasma, `--zp-registers`): ~2.0-2.5 s per compile, of which
the macro simulator tracing is a visible share. Acceptable for a
Run button; worth profiling before the MVP if it annoys.

## 2. dasm in the browser -- works, after a compiler fix

Choice: the npm `dasm` package (Emscripten build of dasm 2.20.11,
GPL-2.0) instead of compiling dasm 2.20.14.1 ourselves with
Emscripten. Rationale: no Emscripten toolchain in the test env, the
package is a drop-in `dasm(asmText) -> bytes`, and -- after the fix
below -- its output is byte-identical to native dasm on everything
tested. Compiling our own pinned dasm to WASM stays an option if the
old version ever diverges again.

The catch, and the real find of this spike: at first the browser dasm
failed on every program with hundreds of `Label mismatch` /
`Branch out of range` errors (and the npm wrapper still reported
`success: true` -- its result flag is not trustworthy; the studio
scans the output for errors instead). Root cause: the compiler
emitted the zero-page EQU definitions (`HEAPTOP = $7A`, ...) in the
runtime block at the *end* of the program, after thousands of
instructions referencing them. An assembler meeting `STA HEAPTOP`
before the definition cannot know the operand is zero-page, sizes it
as absolute in pass 1 and zero-page later, and every following label
shifts. Native dasm 2.20.14 iterates back to convergence; 2.20.11
does not. This is almost certainly also what produced the
`NO_CARRY_*` label mismatches seen with
`examples/c64/entities_in_progress.cazz` on another machine.

Fix in the compiler: the EQU block (`ZP_EQU_DEFINITIONS`) is now
emitted in the prelude, right after `processor 6502`, before first
use. The generated `.prg` is unchanged (verified byte-identical
against the pre-fix native output on 6 examples), the assembly is
now single-pass-stable on any dasm version, and browser dasm output
matches native dasm byte for byte on all 7 programs tested:
08, 13, 35, 45, 52, 66 and `entities_in_progress`, all with
`--zp-registers`.

Wrapper quirks to remember: `quick: true` is required (its list-file
parser crashes on our assembly), and its Emscripten glue `require()`s
Node builtins behind runtime checks, stubbed at bundle time
(`src/node-stub.js`).

Measured: ~15-55 ms per assemble after a ~300 ms first call.

## 3. Emulator (VICE x64sc via EmulatorJS) -- published, init crash fixed

Update 2026-12-20 evening: the studio was published to GitHub Pages
(workflow added by Perekk, deploy from `zp-registers` at `3045df7`)
and the page loaded -- but sat mute on "loading compiler info...",
editor and console empty, Run inert. Root cause: `main.js`
statically imported the npm `dasm` package, whose dependency
`path@0.12.7` reads `process.platform` at module top level,
expecting a webpack-style injected `process` global that esbuild
does not provide. The bundle crashed at import time with
`process is not defined`, before `init()` could run. The CI smoke
gate missed it because it only executed the compiler worker under
Node, where `process` exists.

Fix: dasm is now loaded lazily on the first Run (init/editor stay
alive whatever dasm does, load failures land in the page console,
uncaught errors are surfaced there too), and `build.mjs` prepends a
minimal `process` shim to the main bundle so the polyfills and the
Emscripten glue work in the browser. `smoke.mjs` gained a second
layer that loads `dist/main.js` in a vm context with no Node
globals and stubbed DOM/fetch/Worker, verifies init completes, and
simulates a Run click end to end (compile -> assemble -> prg Blob
-> emulator iframe src, prg md5 identical to the Node layer and to
the native CLI). The new gate fails on the pre-fix bundle with the
exact published symptom and passes after the fix. Whether the
plasma is now *seen* running in the iframe still needs a real
browser check after the deploy.

`emulator.html` loads EmulatorJS 4.2.3 (pinned) from the project's
CDN with `EJS_core = "vice_x64sc"`, `EJS_startOnLoaded = true`, and
the `.prg` as a same-origin Blob URL passed in the query string. A
second Run resets the iframe `src` with a fresh Blob URL, restarting
the machine without refreshing the studio page. Keyboard focus is
the iframe's business (click the screen); the textarea lives in the
parent document, so the two cannot fight over keys. Audio unlock is
the usual browser rule: EmulatorJS starts after the Run click, and
clicking the emulator screen gives it focus and sound.

Honest verification status: the full pipeline was verified end to
end *except* the final canvas. The bundled compiler worker (the
exact `dist/compiler-worker.js` the page loads) was executed under
Node with a `self` shim, fed the studio's `vfs.json` and the plasma
source, and its asm assembled with the same dasm package: `.prg`
md5 identical to the native CLI output. The EmulatorJS CDN assets
were checked reachable and sized (below). But no real browser was
available in the build environment (the bundled Chromium is locked
to the host app, and downloading another was not approved), so
nobody has *seen* the plasma running in the iframe yet, and the
second-Run reload, keyboard and audio behaviour are implemented and
reasoned about, not observed. First task when trying this locally:
open the page, Run twice with an edit in between.

## 4. MVP: CodeMirror editor, curated menus, downloads

Built on top of the published spike (`203b3ee`) after the live page
was verified end to end in a real browser (plasma compiles in
~0.4 s, runs in VICE x64sc, second Run reloads in place).

- **Editor**: CodeMirror 6 (exact-pinned `@codemirror/*` packages)
  in a separate `dist/editor.js` chunk, dynamically imported by
  `main.js`. If the chunk fails to load or mount, the page keeps the
  plain textarea fallback and reports the failure in its console --
  init, menus and Run never depend on the fancy editor, the same
  lesson as the lazy dasm load. The Cazzillo language mode is a
  small `StreamLanguage` over the stable lexical layer: `;` and
  `//` comments, strings, decimal/`0x`/`0b`/`$hex` numbers,
  lit-words (highlighted as definitions when a `:[` ref-block
  follows), set-words, quoted word literals, `{name}` macro
  splices, known vocabulary and type names. It does not pretend to
  be a second parser: Cazzillo parsing depends on definitions in
  scope. Line numbers, bracket matching, history, dark theme and
  Ctrl/Cmd+Enter to Run are wired; the textarea fallback honours
  the same shortcut.
- **Diagnostics gutter**: structured diagnostics for `/main.cazz`
  become CodeMirror lint markers (error/warning, hover message) at
  the reported row/col; diagnostics pointing into `lib/` stay in
  the console with their full position. Markers clear on each Run
  and on loading another program.
- **Curated menus**: `studio/catalog.mjs` lists 12 demos (plasma,
  pure-Cazzillo plasma, one-liner maze, bouncing ball, boxes, box,
  scrolls, hi-res, peek/poke, asm screen fill, keyboard, screen
  bytes) and 36 examples (a reading tour from first sums through
  structs, N-Queens, macros, foreach/forval, macro hygiene and
  the clamp typed-capture showcase). `build.mjs` embeds their sources into
  `dist/examples.json` and fails on duplicate ids or missing files.
  Each entry declares its `--zp-registers` flag, applied on load
  and still user-changeable. Loading asks before discarding
  unsaved edits and never auto-runs, demos included.
  Excluded: simulator/FreeBSD/ANSI programs, zp/macro regression
  fixtures (most of 67-102), benchmarks, scratch/work-in-progress
  files, and programs that do not currently compile+assemble in
  either mode -- notably Life 30/41 and Caves 52, plus 28, 40, 58
  and 60. Fixing those is compiler / example work, not studio
  work; they can join the menu when they compile again, and the
  smoke gate would reject them today.
  Update: Caves 52 was an example-side pattern -- its
  `for_each_tile` macro introduced implicit `x`/`y`/`loc` binders
  the body had to guess, and referenced its `left`/`top`/...
  parameters bare instead of splicing them. Naming the binders
  explicitly at the call site (`'x' 'y' 'loc'`, like loop/foreach)
  and splicing `{left}` etc. makes it compile+assemble in both
  modes; it is now a demo in the menu (13 demos). Life 30/41
  turned out to be a compiler bug, not an example pattern:
  assignment to a function parameter (`index: index - 41`)
  followed by a comparison macro referencing that parameter
  reports `unknown word 'index'` at the assignment, since the
  comparisons-as-macros change (9311e77), not since definition-
  site resolution. Life stays out of the menu pending a compiler
  fix decision; a local-variable rewrite compiles in both modes
  but would only mask the bug.
  Update 2: the compiler fix landed. Root cause was in doMacro:
  the set-word counted as a definition when building the macro
  expansion program, so the parameter's default declaration was
  suppressed and the assignment carried into the expansion
  referenced an undeclared name. A set-word assigns, it does not
  define; excluding it from the defined-names set restores the
  declaration. Life 30/41 compile+assemble unmodified in both
  modes (30 zp prg byte-identical to the pre-breakage build),
  the original Caves pattern still fails definition-site
  resolution, and example 104 is the permanent regression case
  (=, <, either and a user capture macro after a parameter
  assignment, in the test suite both modes). Life 30 and its
  inline-asm variant 41 are demos in the menu (15 demos).
  A full local scan compiled+assembled all 106 example files then present in
  both modes (fresh subprocess each): 95/106 ok with zp, 97/106
  without; every catalog entry is in the ok set for its flag
  (103 clamp, added afterwards, is covered by the smoke gate).
- **Downloads**: `.prg` and generated `.asm`, named after the
  loaded program (`plasma.prg`, `n-queens.asm`, ...). The asm
  download appears as soon as compilation succeeds, even if dasm
  then fails.
- **Licence footer** on the page: dasm GPL-2.0 with source link,
  EmulatorJS GPL-3.0 / VICE GPL-2.0 from their CDN, C64 ROMs
  Cloanto's and served by that CDN, not hosted here.
- **Smoke gate extended to four layers**: (1) compiler pipeline,
  (2) page init/menus/Run without Node globals, with the editor
  chunk deliberately failing to prove the textarea fallback,
  including menu confirm guard and asm+prg download Blobs,
  (3) every catalog entry compiled in a fresh vm worker context
  and assembled with browser dasm under its declared flag, in
  four parallel child processes, (4) CodeMirror mounts in jsdom
  with line numbers and lint gutter markers. Local run on this
  throttled machine: catalog layer 139.9 s, whole smoke 2m38s;
  a GitHub runner should be faster, but the gate is deliberately
  thorough rather than quick. jsdom has no layout engine, so
  layer 4 proves DOM/API wiring, not visual rendering; the visual
  check still belongs to a real browser after deploy.
- Plasma `.prg` re-verified byte-identical to the native CLI +
  native dasm output (12,594 bytes, md5
  `227d36062d46421184351603064807e6`). `cazz.ts`, `lib/` and
  `examples/` are untouched by the MVP, so the compiler suite was
  not re-run.

## 5. Run feedback: log levels, progress, program loading

The Run pipeline felt slow in every phase, mostly because the
console said nothing while it worked: compilation ~0.4 s and dasm
~50 ms in a real browser, then seconds of silent emulator reload.
Three changes, all user-visible text in English, "program" never
"game" in our own strings:

- **Compiler log levels** (`quiet` / `normal` / `verbose` in
  `cazz.ts`). Tracing sites (AST dumps, macro-expansion lines,
  address-assignment chatter, simulator step tracing) check the
  level *before* formatting, so suppressed output is not even
  built. The CLI defaults to `verbose` (unchanged behaviour) with
  `--quiet` / `--verbose` flags; `compileCazzillo()` defaults to
  `normal`; the studio compiles at `quiet`. Measured on the
  plasma demo in this throttled VM (median of 9, Deno): verbose
  2,416 ms with 2,468 debug lines generated, normal 2,294 ms,
  quiet 2,318 ms, both with 0 debug lines -- roughly a 5% compile
  gain here; the real win is output a user can read. Simulator
  program output is preserved at every level.
- **Honest progress**: `compileCazzillo({ onProgress })` reports
  the real pipeline phases (tokenizing, parsing, checking,
  generating, optimizing) with real counters -- entry-file tokens,
  macro expansions so far while parsing (no total exists in
  advance), AST nodes compiled out of a pre-counted total while
  generating. The worker throttles forwarding to phase changes
  plus at most one update per 100 ms; the page console keeps one
  live status line updated in place, then a permanent result line
  per phase with its milliseconds: compiled, assembled, loading
  program, program running (with load time and total from Run).
- **Program loading**: EmulatorJS documents no API to swap the
  loaded program in a running instance (its restart restarts the
  same program; internal APIs are explicitly discouraged), so
  each Run still reloads the emulator iframe. Mitigations: the
  documented `EJS_onGameStart` callback is forwarded to the page
  so the loading phase ends when the program actually runs, an
  overlay says "Loading program..." over the iframe while
  EmulatorJS decompresses (covering its "Decompress Game Data"
  wording), `EJS_cacheConfig` is enabled explicitly so the core
  is cached after decompression, the CDN is preconnected, and a
  20 s watchdog explains itself instead of hanging if the start
  callback never arrives.

Smoke gate extended accordingly: progress stream phases/counters
asserted in layer 1, phase lines + overlay + simulated emulator
start + compile-error negative (diagnostic shown, no hanging
status line) in layer 2.

## 6. Fast program loading + resizable layout

Measured live @ `52265b8`, plasma, same session: Run 1 loaded in
1,956 ms (2,594 total), Run 2 in 1,813 ms (2,468), Run 3 in
1,822 ms (2,417). Compilation and assembly together are ~0.5 s;
the iframe reload + EmulatorJS/VICE restart is ~75% of every Run,
warm cache included.

**Fast path** (`emulator.html`, `window.__cazzillo.loadProgram`):
keep the EmulatorJS instance alive, overwrite the program file in
the core's Emscripten filesystem (`"/" + EJS_emulator.fileName`,
here `/cazzillo program` from `EJS_gameName`), and restart the
core via `gameManager.restart()`. This relies on pinned-version
internals, not a documented API: VICE's `retro_reset()` triggers
`emu_reset(0)` -- power cycle, then `autostart_autodetect()` on
the same path, re-reading whatever bytes are in the filesystem --
and the core option `vice_autostart=warp` (set via
`EJS_defaultOptions`) makes that load run at warp speed. Because
the mechanism is undocumented, `loadProgram` verifies the result
before claiming success: it polls save-state snapshots for slices
of the new `.prg` in C64 RAM (4 s deadline) and only then reports
`verified`. The page logs `program running (loaded in X ms, ...
fast restart)` on a verified load; an unverified load, an
exception or a timeout logs the reason in English and falls back
to the classic iframe reload, watchdog included. Expected live:
loaded well under 300 ms from the second Run on (restart + warp
autostart + one snapshot poll), total Run ~0.6-0.8 s; the parent
chat verifies with three consecutive Runs after deploy, including
demo changes (plasma -> boxes -> life) to prove no stale program.

**Prewarm**: at page open the iframe loads a tiny idle program
(`10 SYS 2064`, `JMP $0810`) and pauses on start -- no audio, no
CPU burn -- so even the first Run takes the fast path once the
core is up (`emulator ready (VICE x64sc preloaded; press Run)`).
A Run pressed before prewarm finishes, or after a failed preload
(20 s watchdog, explained in the console), uses the classic path.

**Resizable layout**: draggable divider between editor and
emulator (pointer + arrow keys, 25-80%), Hide/Show emulator
button collapsing the panel for programming sessions, both
persisted in `localStorage`. Collapsing is CSS only -- the iframe
stays in the DOM with its `src` untouched, so the running program
is preserved (its frame loop may pause while hidden) and resumes
on restore; CodeMirror re-measures via `editor.refresh()`. Run
auto-expands a collapsed panel, since a hidden iframe's paused
frame loop would stall fast-load verification.

Smoke layer 2 extended: prewarm start, fast load with exact `.prg`
bytes and untouched iframe, unverified and throwing fast loads
falling back to the classic reload, layout restore/drag/keyboard/
collapse persistence, Run auto-expanding the panel. Catalog still
51 entries, plasma `.prg` md5 unchanged, `cazz.ts` untouched (no
compiler suite needed).

## 7. Fast load was not fast: diagnosis and fix

Live desktop @ `5595944`: fast restart verified on every Run, no
fallback, plasma/boxes/life sequence correct -- but loaded stayed
1,787-1,895 ms warm, same as the old iframe reload. So the time
was never (only) core decompression: it is VICE autostart itself.
A restart power-cycles and autostarts at real speed: kernal boot,
load and RUN typing are ~90 PAL frames, ~1.8 s of simulated time
the host dutifully waits through.

Why was `vice_autostart=warp` not helping? EmulatorJS 4.2.3
`getCoreSettings()` drops `defaultOptions` entirely when
localStorage exists but holds no saved settings yet (returns ""
instead of the defaults), so on a first visit the warp option
never reached the core. Fix: `EJS_disableLocalStorage = true`
(defaults are then returned verbatim; studio settings do not need
to persist), plus live `setVariable` calls before each restart,
true drive emulation off / virtual device traps on so a .prg
autostart injects through kernal traps, and RetroArch
fast-forward at an unlimited ratio with vsync off wrapped around
the restart, restored afterwards. Verification polls every 16 ms
for early program slices (autostart injects in address order)
with a first-byte candidate scan instead of a naive double loop
over the snapshot. `loadProgram` now returns a timing breakdown
(filesystem write, restart call, first frame, verified, polls,
getState cost, frames to verified); `?debug=1` on the studio URL
logs it per Run. Expected live desktop: loaded well under
300 ms warm; the parent chat re-measures three consecutive Runs.

iOS findings: fast load unverified there, classic fallback
4.4-11.3 s, and the EmulatorJS "Click to resume Emulator" popup
covering the screen. In 4.2.3 that popup's button has no click
handler -- `checkStarted()` only polls the suspended audio
context -- so tapping it could never resume anything.
emulator.html now wires that button to resume the Emscripten
audio contexts and play(), resumes audio from the Run chain, and
re-plays a paused core while verifying, with the verify deadline
raised to 8 s for slow iOS frame loops. Plasma with zp on died
with "Out of memory" in the compiler worker on iPhone while
classic compiled: the compiler heap measured locally is ~16 MB
either way (plasma zp 1,353 ms / heapUsed 16.0 MB, classic
1,532 ms / 14.0 MB, Deno), so the peak is whole-tab memory --
CodeMirror + dasm + a resident prewarmed VICE core + worker.
On iOS the emulator is therefore no longer prewarmed: the core
loads on the first Run, after the compiler worker terminated;
later Runs still take the fast path. A memory failure now also
logs a clear suggestion to turn --zp-registers off. What remains
to prove on the physical iPhone: fast load verified, resume
popup dismissible, plasma zp compiling.

Smoke gained layer 2b: the shipped emulator.html script runs
against a stub core that starts paused (the iOS situation) and
must resume it, wrap the restart in unlimited fast-forward,
restore vsync/fast-forward, verify the slice and report timings;
config assertions pin the disableLocalStorage workaround.
Catalog still 51 entries, plasma .prg md5 unchanged, `cazz.ts`
untouched.

## 8. Fast-forward was not enough: direct RAM injection

Live desktop @ `31d09aa`, plasma debug breakdown: Run 1 loaded
2,988 ms (first frame 749, verified 2,987, 154 frames), Run 2
loaded 1,787 ms (first frame 40, verified 1,787, 153 frames),
Run 3 loaded 1,630 ms (first frame 38, verified 1,629, 154
frames). The "Fast-Forward." OSD was still up 30 s after
"program running".

Diagnosis: ~154 frames is the autostart frame count itself
(kernal boot + LOAD/RUN typing delays). Warp does not reduce the
number of frames VICE presents, and RetroArch fast-forward only
raised the host rate to ~86 fps in that browser (154 frames /
1.79 s), so loaded stayed ~1.6-1.8 s warm. And the restore was
broken: `toggle_fastforward(0)` does not switch fast-forward
off -- the pinned export acts on a truthy toggle press -- so
the program was left running in fast-forward with its OSD up.

Fix: skip autostart. The idle boot program now RTSes back to a
BASIC READY prompt; `emulator.html` captures that clean machine
as a VICE snapshot (`gameManager.getState()`, strict module walk
to the `C64MEM` RAM array, READY/keyboard/TXTTAB checks), then
pauses. Each Run patches a copy of the snapshot -- .prg body at
its load address, BASIC pointers for a `$0801` stub, `RUN\r`
(or `SYS<entry>\r` without a stub) in the kernal keyboard
buffer at `$0277`/`$00c6` -- and loads it with
`gameManager.loadState()`. No restart, no fast-forward, normal
speed throughout; verification polls snapshots for the program
bytes at their exact RAM address plus a drained keyboard buffer
and advancing frames. Expected warm loaded: snapshot patch +
loadState + a few frames, well under the 300 ms target; the
parent chat re-measures three consecutive Runs live.

Fallbacks unchanged in spirit, honest in logging: injection
unavailable/unverified (non-VICE snapshot, program covering the
keyboard buffer, loadState missing) -> autostart restart inside
the live instance, now with toggle-press fast-forward restore
(on and off are both presses, `isFastForward` tracked, vsync
and ratio restored) -> classic iframe boot. The classic path
now boots the idle program first and injects the pending
program once the clean snapshot is captured, so a cold first
Run on iOS (still no prewarm, memory) also ends with injection
available afterwards; only if that injection fails does it boot
the program file itself. What remains to prove on the physical
iPhone: injection verified there, resume popup, plasma zp
compiling.

Smoke layer 2b rewritten: fake core with a synthetic VICE
snapshot must capture clean state at idle boot, inject (RAM
bytes, VARTAB, RUN armed, no restart/fast-forward calls), and a
non-VICE snapshot must fall back to autostart with fast-forward
toggled on then off and vsync restored. Layer 2 covers the
idle-boot classic path and its last-resort program boot.
Catalog still 51 entries, plasma .prg md5 unchanged, `cazz.ts`
untouched.

## 9. Injection never fired live: the state is RASTATE-wrapped

Live desktop @ `cb74eeb`: every Run still `method autostart`
(plasma loaded 2,001/1,479/1,593 ms, 154/152/154 frames;
boxes/life 1,319/1,345 ms), Fast-Forward OSD gone, programs
correct. Injection was silently unavailable and the debug line
did not say why.

Root cause: `gameManager.getState()` does not return a bare
VICE snapshot. EmulatorJS 4.2.3 `GameManager.js` copies bytes
out of the Emscripten heap via `save_state_info`, which is
RetroArch's serialized-state container: 8-byte `RASTATE` +
version, blocks of name(4) + size(u32LE) + content padded to
8-byte alignment, core payload in the `MEM ` block, `END `
terminator (RetroArch `tasks/task_save.c`,
`content_write_serialized_state`). The capture walk expected
`VICE Snapshot File\x1a` at offset 0, rejected every real state
as "not a VICE snapshot", and fell back -- the compliant smoke
stub returned a bare .vsf, so the gate stayed green.

Fix: `snapshotRamInfo()` unwraps RASTATE (block walk to `MEM `,
then the strict VSF module walk inside; bare .vsf still
accepted), and every failure now carries a reason -- unknown
header with first bytes, missing MEM/C64MEM, malformed module,
READY/keyboard/TXTTAB check, loadState/verify outcome -- logged
in the studio console (brief form always, full in `?debug=1`
with the detected state format). Layout cross-checked against
a real native snapshot: x64sc 3.7.1 idle-boot .vsf is 190,925
bytes, MAINCPU 113 at offset 58, C64MEM 65,577, RAM at offset
197 bare / 213 RASTATE-wrapped, READY checks pass. Smoke layer
2b fixture is now that real format (RASTATE + native module
sizes) and asserts the fallback reason is reported. Expected
warm loaded once injection actually fires: patch + loadState +
a few frames, target <300 ms; parent re-measures live.

## 10. Injection unavailable on Firefox: idle boot never advances

Live Firefox (head then `f9d5204`): prewarm reported "direct
RAM injection unavailable: no clean READY state within 10 s
(TXTTAB is $ffff, not $0801)"; demo 68 compiled in 361 ms
(sync pipeline + incremental scope -- Firefox now faster than
Chrome's 984 ms on that demo), assembled 44 ms, then autostart
fallback loaded in 1,535 ms. Chrome @ `3bda9b2` injected at
50-90 ms loaded, so the mechanism itself was fine.

TXTTAB $ffff is power-on RAM: the idle machine never booted.
Prime suspect is the suspended audio context stalling the
RetroArch loop before any user gesture in Firefox, with
`emulator.paused` staying false -- so the capture loop's
resume-only-when-paused never fired. Two bugs of ours made it
permanent: the failed capture promise was cached (no Run ever
retried capture), and the machine was paused after the failed
capture, freezing it pre-READY.

Fix, all in `emulator.html` plus one log line in `main.js`:
capture resumes audio and plays unconditionally while polling;
a demonstrably stalled frame counter aborts capture after
~1 s instead of 10 s, with frame delta / paused / audio state
in the reason; a failed capture is never cached, so the Run
gesture chain retries it (only while the machine is still
idle -- after a program has run, polling for READY would burn
seconds per Run); a failed prewarm capture no longer pauses
the machine, and background retries run every 3 s while idle
(first pointer/key gesture in the frame also re-arms them),
pausing and notifying the page once captured. The autostart
fallback additionally captures the clean READY state
opportunistically as its boot passes through READY, so even
when the first Run must autostart, the second injects.

Smoke layer 2b gains the Firefox scenario: stalled frames,
TXTTAB $ffff snapshot, capture aborts early with the
diagnostic, no pause, first Run autostart + opportunistic
capture, second Run injects with exactly one restart total.
Catalog 51/51, plasma .prg md5 unchanged, `cazz.ts` untouched.
Expected Firefox: first Run autostart ~1.5 s loaded as today
(or injection directly if the gesture resumes the loop in
time), second Run loaded well under 300 ms. To confirm on
Perekk's Firefox; the reason line now carries frame/audio
diagnostics if it still stalls.

## Sizes (minified, before gzip)

| asset | bytes | gzip |
|---|---|---|
| `dist/main.js` (UI + dasm asm.js) | 468,367 | 97,067 |
| `dist/editor.js` (CodeMirror 6 chunk) | 338,598 | 110,340 |
| `dist/compiler-worker.js` (cazz.ts) | 225,150 | 53,171 |
| `dist/examples.json` (48 curated sources) | 49,769 | 14,415 |
| `dist/vfs.json` (lib/*.cazz + demo) | 21,038 | 6,351 |
| EmulatorJS `emulator.min.js` (CDN) | 426,343 | -- |
| VICE x64sc core data (CDN) | 1,523,457 | -- |

Before the MVP, `dist/main.js` was 465,961 bytes (96,140 gzip) and
there was no editor chunk or catalog. The emulator core still
dominates first load (~1.5 MB from the CDN, then browser-cached);
everything of ours is now ~281 KB gzipped, CodeMirror being the
largest single addition.

## Licenses and what may be committed

- **Our code** (`studio/`, `cazz.ts` changes): same terms as the
  repository. `node_modules/` and `dist/` are gitignored; the build
  regenerates everything from `../cazz.ts`, `../lib`, `../examples`.
- **npm `dasm`** (dasm 2.20.11, Emscripten build): GPL-2.0, like dasm
  itself. It is a build-time dependency fetched by `npm install`,
  not committed; the deployed bundle contains it, so the published
  page should carry the usual GPL notice / source offer for it.
- **esbuild**: MIT, build-time only. **CodeMirror 6**: MIT,
  bundled into `dist/editor.js`. **jsdom**: MIT, dev-only, used by
  the smoke gate and not shipped.
- **EmulatorJS**: GPL-3.0. **VICE libretro core**: GPL-2.0. Both are
  currently loaded from the EmulatorJS CDN at runtime -- nothing is
  committed or hosted by us.
- **C64 ROMs**: the libretro VICE core embeds the required system
  ROMs (KERNAL/BASIC/CHARGEN, drive ROMs). Those images are still
  copyrighted (rights claimed by Cloanto); they are *not* covered by
  VICE's GPL. Loading them from the EmulatorJS CDN means EmulatorJS
  is the distributor. Self-hosting the core on GitHub Pages would
  make *us* the redistributor of the ROMs, on top of the GPL source
  obligations for EmulatorJS/RetroArch/VICE. Decision (2026-12-20):
  keep loading EmulatorJS and the core from their CDN -- what matters
  is that the emulator works; hosting core/ROMs stays with
  EmulatorJS. Revisit only if offline use becomes a goal.

## Test suite

Full suite (`tests/run_tests.ts`, headless VICE) green with the
compiler changes: 72/72, both after the host API extraction and
again after the EQU move. (The second run needed a stub
`libGLEW.so.2.2` on `LD_LIBRARY_PATH` because the build machine lost
that system library mid-spike; the stub only satisfies the loader,
GL calls are no-ops in headless monitor mode.)

## Technical debt and residual risks

- dasm is the old 2.20.11 asm.js build, not WASM and not the version
  used locally (2.20.14.1). Byte-identical output today, thanks to
  the EQU fix; a future asm construct could diverge again. The
  smoke test in the deployment pipeline should assemble the curated
  examples with the browser dasm and compare against native. (It
  now also loads the page bundle without Node globals -- see the
  init-crash update in section 3 -- after that hole shipped a dead
  page.)
- Compile time ~2 s for a demo-sized program; debug tracing capture
  is part of it. Profile before adding live-compile-on-type.
- Emulator behaviour unobserved (above). EmulatorJS in an iframe
  also brings its own UI chrome (menus, save states) that the MVP
  may want to trim via `EJS_Buttons` / core options; PAL vs NTSC and
  joystick/keyboard mapping need a look.
- `compileCazzillo` resets known globals; if new mutable state is
  added to the compiler and not to `resetCompilerState()`, repeated
  in-process compilations could contaminate each other. The fresh
  worker per Run makes this a non-issue for the studio, but API
  users in-process should know.
- Include resolution is relative to the virtual root, mirroring the
  CLI's cwd-relative behaviour. Multi-file projects will want
  resolution relative to the including file; that is a compiler
  change to design with the file manager, not a spike concern.

## Recommended next steps (MVP)

1. Try the spike in a real browser; confirm plasma runs, second Run
   reloads, keyboard/audio behave. (EmulatorJS hosting decided: CDN.)
2. ~~Rebase onto current `zp-registers` and re-run the suite.~~ Done
   before the push; Pages deployment added at the same time.
3. ~~MVP: CodeMirror 6 with a Cazzillo language mode, diagnostics in
   the gutter, examples/demo menus from a curated manifest generated
   at build time, download `.prg`/`.asm`.~~ Done, see section 4.
4. IndexedDB projects (multi-file, autosave, import/export zip).
5. GitHub Actions Pages deploy: done in basic form (build + smoke
   compiling the demo in the worker bundle and assembling with
   browser dasm, deploy only if green, branch + commit stamped on
   the page). Still to add: curated-examples smoke comparing `.prg`
   hashes with native dasm.
