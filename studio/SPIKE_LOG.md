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

The page opens with the plasma demo (`examples/66_C64_demo.cazz`).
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
`examples/entities_in_progress.cazz` on another machine.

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

## Sizes (minified, before gzip)

| asset | bytes | gzip |
|---|---|---|
| `dist/main.js` (UI + dasm asm.js) | 465,197 | ~96 KB |
| `dist/compiler-worker.js` (cazz.ts) | 217,281 | ~51 KB |
| `dist/vfs.json` (lib/*.cazz + demo) | 21,019 | -- |
| EmulatorJS `emulator.min.js` (CDN) | 426,343 | -- |
| VICE x64sc core data (CDN) | 1,523,457 | -- |

The emulator core dominates first load (~1.5 MB from the CDN, then
browser-cached). Everything of ours is ~150 KB gzipped.

## Licenses and what may be committed

- **Our code** (`studio/`, `cazz.ts` changes): same terms as the
  repository. `node_modules/` and `dist/` are gitignored; the build
  regenerates everything from `../cazz.ts`, `../lib`, `../examples`.
- **npm `dasm`** (dasm 2.20.11, Emscripten build): GPL-2.0, like dasm
  itself. It is a build-time dependency fetched by `npm install`,
  not committed; the deployed bundle contains it, so the published
  page should carry the usual GPL notice / source offer for it.
- **esbuild**: MIT, build-time only.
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
3. MVP: CodeMirror 6 with a Cazzillo language mode, diagnostics in
   the gutter (the data is already there), examples/demo menus from
   a curated manifest generated at build time, download `.prg`/`.asm`.
4. IndexedDB projects (multi-file, autosave, import/export zip).
5. GitHub Actions Pages deploy: done in basic form (build + smoke
   compiling the demo in the worker bundle and assembling with
   browser dasm, deploy only if green, branch + commit stamped on
   the page). Still to add: curated-examples smoke comparing `.prg`
   hashes with native dasm.
