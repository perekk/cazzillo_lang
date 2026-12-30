# File library Linux/FreeBSD (Rosa, 2026-12-30)

Design approved by Perekk: syscall abstraction in the
two OS libraries, one portable `lib/file.cazz` above
it, totally identical code for both systems.

## Shape

- `lib/linux.cazz` / `lib/freebsd.cazz`: `syscall5`
  (openat needs four arguments), `SYS_lseek`, open
  flag constants with per-OS values, and the low
  words `os-open/os-read/os-write/os-close/os-seek`,
  same names and signatures, raw kernel result
  (-errno shape on both, FreeBSD carry shim).
  Linux flags O_CREAT 64, O_TRUNC 512, O_APPEND 1024;
  FreeBSD O_CREAT 512, O_TRUNC 1024, O_APPEND 8.
  Syscalls: Linux openat 257, read 0, write 1,
  close 3, lseek 8; FreeBSD openat 499, read 3,
  write 4, close 6, lseek 478. AT_FDCWD -100 both.
- `lib/file.cazz`: `derive File SNumber` descriptor,
  comfortable level `read-file` (String),
  `read-file-bytes` (array Byte; own name because
  overloads resolve on parameters, not result),
  `write-file`/`append-file` (String and array Byte
  overloads), `file-exists?`; fine level
  `open-read/open-write/open-append`, `read-bytes`,
  `write-bytes`, `seek-file`, `file-size`,
  `close-file`, `file-open?`, explicit `file-error`
  (positive errno, 0 after success). Packed transfer
  buffer is a String (array Byte elements are wider
  than a byte on x86). Whole-file read sizes with
  seek: seekable files, not pipes, declared. Created
  mode 0644 before umask. Header permission hook
  (`allow file-read`) declared, enforcement not now.
  Out of step: directories/full stat, stdin, argv,
  sockets.

## Verification

- Linux probe `tests/file_lib_probe.cazz`, run in a
  temporary directory: **31/31 ok**, byte-for-byte
  write/read/append, binary 0 and 255, fine level in
  pieces, seek, size, exists, clean errors for
  missing file and nonexistent directory.
- Example `examples/x86/file.cazz` run on Linux:
  write, append, read back, size, head bytes, seek,
  missing errno 2.
- `tests/check_x86.ts`: **all 83 checks passed**.
- FreeBSD: cross-compiled probe, asm inspected
  (openat 499, read 3, write 4, close 6, lseek 478,
  open-write flags 1537, open-append 521, carry
  shim, static ELF branded FreeBSD 10.0).
  **Not declared verified**: native run on azucena
  pending, package in `AZUCENA.md` with exact fish
  commands and expected output line by line.
- Golden: `--only=linux` 8 differences, of which 7
  pre-existing stale at the Quinto base (verified:
  `31_stack:linux` diff identical with our changes
  stashed) and 1 our new `x86/file.cazz:linux` entry;
  `--only=x86/file` adds the freebsd-mode entry
  (error, the example includes the Linux library,
  same as the editor example the other way). No
  regeneration, integration decides.

## Root-cause note

First probe run failed every read: `file-failed raw !`
binds `!` to `raw`, not to the call, so the condition
was `file-failed [not raw]`. Fixed at the root in the
library text with `[file-failed raw] !` everywhere.
Also observed, general language semantics, not
changed here: assigning a call result to a variable
that is never used eliminates the call, side effects
included (simulator too); the example uses `drop`
where the result is intentionally unused.
