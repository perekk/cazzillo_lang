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

Pass a substring to run only matching cases:

```sh
deno run --allow-all tests/run_tests.ts 70-zp
```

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

1. The source is copied to a temp directory and compiled there with
   `cazz.ts c64 compile` (plus `--zp-registers` when the case asks
   for it), so build artifacts never land in the repository. The
   compiler runs with the repository root as working directory, so
   `include "lib/..."` resolves as usual.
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
  "source": "examples/NN_something.cazz",
  "zpRegisters": true,
  "expectScreen": ["first line", "second line"],
  "expectMemory": [{ "addressHex": "0084", "bytes": [3, 0] }]
}
```

`zpRegisters` and `expectMemory` are optional. `expectScreen` lists
the non-empty screen lines from the top, trailing spaces trimmed.

## Limits

- This verifies behaviour (screen and memory contents), not timing.
  Warp mode runs as fast as the host allows, so the numbers the
  benchmark examples print under the harness are not comparable to
  hardware; keep measuring 67/68 on a real machine or a normally
  clocked emulator until cycle counting is validated here.
- Emulator fidelity is VICE's: excellent for CPU and screen RAM,
  which is all these tests look at, but it is still an emulator.
- The breakpoint relies on the runtime's `END_PRG` idle loop. A
  program that never returns to it (infinite loop by design) hits
  the cycle limit and fails with "no memory dump produced".
