# Examples, by class

The folder is the class declaration. Tests compile and run an
example only on the targets its class allows; there is no
longer a full examples-by-modes matrix.

- `core/` — the language itself: semantics, macros, types,
  structures. Applies to every target that can execute and
  verify it (simulator, C64, VIC-20, x86-64 Linux/FreeBSD,
  Amiga). Not executed on the VCS, which has no `print` and
  only a Byte/Number/Bool subset, and not on Sharp, whose
  LCD examples live in `sharp/`.
- `c64/`, `vic20/`, `vcs/`, `amiga/`, `sharp/`, `x86/` —
  platform-specific examples: platform libraries, hardware,
  target asm, backend shapes (the C64 zp register backend
  lives here). Tested only on their own target.

Classification is by what an example includes and uses, not
by its name: several `*_C64_*` macro and semantics examples
are portable and live in `core/`, keeping their numbers.
Numbers are stable across folders; a number may appear in
two folders only where it already did (`98_*`).

Mixed cases (an example valid on some targets but not
others within its class) wait for the file-header metadata
with declared targets; until then the folder is the whole
declaration and doubtful examples stay in the narrower
class.
