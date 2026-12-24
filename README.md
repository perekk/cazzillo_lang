# Cazzillo Lang

Cazzillo is an experimental programming language and compiler, inspired by
REBOL's words and blocks and by Forth's extensible, machine-close vocabulary.

It is mainly aimed at the Commodore 64: Cazzillo source is compiled to
[dasm](https://dasm-assembler.github.io/) assembly and then to a `.prg` file.
The compiler also has a built-in simulator, an x86-64 FreeBSD target and an
Atari VCS (2600) target producing 4 KB ROMs.

> **Status:** this is a personal research project. The language, its syntax
> and its semantics are still evolving, and the examples double as both a
> tour of the language and a regression corpus for the compiler. Expect rough
> edges.

## Why another language?

Cazzillo explores a simple question: how far can a language built out of
*words* go when it is statically typed and compiled all the way down to a
6502?

A few of the ideas being explored:

- **Words, lit-words and blocks**, in the REBOL tradition: `'name` introduces
  or refers to a word, `[...]` is a block, `:[...]` defines a function or
  macro.
- **Parsing by arity, position and priority.** Every word knows how many
  arguments it takes, whether it is prefix, infix or postfix, and how tightly
  it binds. User-defined words can declare all three.
- **Static types**: `Number`, `Byte`, `Long`, `Bool`, `String`, arrays, addresses,
  word types and user-defined structs, checked at compile time.
- **Polymorphic definitions**: the same word can be defined several times
  with different signatures, and the compiler picks the matching one.
- **Macros as ordinary definitions** that return a block of words, so new
  syntax (loops, constants, string interpolation, ...) can be built in
  Cazzillo itself, in the standard library.
- **Typed inline assembly** as an escape hatch, with declared input and
  output types, for the moments when only the 6502 will do.
- **Lexical contexts**: blocks introduce scopes, and words can be local or
  global, on the stack or at a fixed address.

## A taste of the language

Variables and expressions:

```cazzillo
'a "CAZZ"
'b 209
'c 211 + b
'd 2 = 2

print a
print b
print c
print d
```

Conditionals are expressions, REBOL-style:

```cazzillo
if 1 < 2 [print "smaller"]

print either 2 < 3 [69] [420]
```

### Operator priorities

Higher priority binds tighter. `and` is the multiplication of logic and
`or` is its addition: comparisons bind tighter than `and`, and `and`
binds tighter than `or`, exactly as `*` binds tighter than `+`. So the
common validation form needs no brackets:

```cazzillo
if bh < 1 or bh > 192 [error 'vcs' "band height must be 1..192"]
; reads as:  if [bh < 1] or [bh > 192] [...]
if a < b and c < d or e < f [ ... ]
; reads as:  if [[a < b] and [c < d]] or [e < f] [...]
if 1 + 2 < 4 and 2 * 3 > 5 [ ... ]
; arithmetic first, then comparisons, then and
```

| Priority | Words | Position |
|---:|---|---|
| 150 | `[ ... ]` grouping / blocks | — |
| 130 | `->` struct field | infix |
| 120 | `at` array element | infix |
| 100 | `!` not, `!<` `!n` `!l` `!str` `!word` `!bool` `!addr` casts, `#` length | postfix |
| 100 | `bnot` | prefix |
| 90 | `*` `/` `%`, `.` string concatenation | infix |
| 80 | `+` `-` | infix |
| 80 | `inc` `dec` | prefix |
| 76 | `shl` `shr` | infix |
| 75 | `band` | infix |
| 74 | `bxor` | infix |
| 73 | `bor` | infix |
| 70 | `<` `<=` `=` `>` `>=` | infix |
| 60 | `and` | infix |
| 50 | `or` | infix |
| 15 | `array` `rom-array` | prefix |
| 10 | `print` `prin` `either` `while` `foreach` `poke` `peek` `change` `new` `error`, and user-defined words by default | prefix |
| 8 | `if` | prefix |
| 5 | `struct` `include` `return` | prefix |

Brackets are still needed in two places. A function call used as an
operand must be grouped, because a call captures its arguments first:
write `if [g 2] < 4 [...]`, not `if g 2 < 4 [...]`. And brackets force
the grouping priority would not choose: `[a or b] and c` evaluates the
`or` first, `[2 + 3] * 4` is 20 where `2 + 3 * 4` is 14.

Assignment and declaration capture the whole expression on the right,
so `'bad bh < 1 or bh > 192` declares a Bool, and a Bool function
parameter likewise captures the whole `and`/`or` expression passed to
it. Comparisons do not chain: `1 < 2 < 3` is a type error (Bool
compared with Number), never a silent range test — write
`1 < x and x < 3`.

Functions are words defined with a block; parameters are lit-words followed
by their type:

```cazzillo
'const3 :[2 + 3 * 4]

'log :[
    print const3
    prin "LOG "
    print "FUNGE!"
]

log
```

A parameter can also capture code: `'x Word Number` captures one
expression of type Number, `'arr array Word any` a quoted block of
expressions of any type (`any` is only this capture wildcard, not a
runtime type). Word and array Word parameters are only for macros:
a macro returns a quoted block (`'[ ... ]`), spliced at the call site.

A word can even be declared postfix:

```cazzillo
'fatt :[postfix 'n Number
    'acc 1
    while n > 1 [
        acc: acc * n
        n: n - 1
    ]
    acc
]

print 4 fatt
```

A definition can also be a naked asm function, with the `naked` directive
next to the other definition directives. The name is the emitted label, the
body is emitted once, a call is a plain `JSR`, and a naked body is emitted
only when the generated code calls its label — the whole C64 runtime
(print, stack and arithmetic routines, heap helpers, in
`lib/runtime.cazz`) is built this way, so a program carries exactly the
routines it uses: one that never prints carries no print bytes, one that
never divides carries no division. Input parameters use the classic
declaration syntax; the result type is written after the `asm` word
(`asm Number [...]`), absent meaning void. No prologue
or parameter copies are generated: arguments arrive on the data stack and
the body owns its convention. `naked` composes with `infix`, `postfix` and
`priority`, so a naked function can be an operator (its name still has to
be a valid assembler label).

```cazzillo
'double_it :[ naked 'n Number asm Number [
    "JSR POP16"
    "ASL STACKACCESS"
    "ROL STACKACCESS+1"
    "JSR PUSH16"
    "RTS"
]]

print double_it 21
```

A naked definition may also carry a `sim` clause, a pure Cazzillo body
the simulator executes in place of the assembler, so a program using
naked functions can still run in the simulator. Besides parameters and
directives the definition contains uniquely the `asm` word and
optionally the `sim` word, in either order; `sim` must precede a quoted
block. The sim body is analysed and typechecked at registration, in the
definition context, and its type must agree with the type after `asm`.
Code generation ignores it entirely: it emits nothing, roots nothing and
allocates no slot. A naked function without a sim body cannot be called
in the simulator. A macro may generate a whole naked definition, sim
clause included — the generated name is a binder the caller passes
explicitly, as with any macro-generated definition — but a `naked` or
`sim` fragment among the first-level children of a macro body is an
error (see `examples/151_C64_macro_naked.cazz`).

```cazzillo
'avg2 :[ naked infix priority 70 'a Byte 'b Byte
    sim '[ [a + b] / 2 ]
    asm Byte [ "JSR ADD16" "JSR POP16" "LSR" "STA STACKACCESS"
               "LDA #0" "STA STACKACCESS+1" "JSR PUSH16" "RTS" ] ]
```

The same signature written as a macro — the asm body inside a quoted
block — is an asm macro: the code is inserted at every call instead of
living in one place. Apart from the quoted body and the missing `naked`
directive the two forms are identical: classic input parameters, checked
at the call site, result type after the `asm` word, `infix`/`postfix`/
`priority` directives for position. No comment inside an asm body has
meaning for the compiler: the old `; ins:`, `; out:` and `; infix` /
`; postfix` signature comments are errors pointing at the syntax.
Anonymous inline asm (`asm [...]`, or `asm Byte [...]` with a result)
has no typed inputs; for typed inputs define an asm macro, and let
inline asm work on variables through `!name` / `&name` or a stack
convention documented in the code.

```cazzillo
'poke :[ 'addr Number 'val Byte
    '[ asm [
        "JSR POP16"
        "LDY STACKACCESS"
        "JSR POP16"
        "TYA"
        "LDY #0"
        "STA (STACKACCESS),Y"
    ]]
]
```

The zero-page register backend is the C64 default (`--zp-registers` is kept for compatibility; `--classic` selects the classic stack escape hatch). In it, small user functions are inlined at the
call site: the body is emitted in place of the `JSR`, arguments are
evaluated exactly as for a call (once, in order), and a function inlined
at every site loses its standalone body. The automatic heuristic inlines
bodies up to 20 AST tokens at hot sites (in a loop, or in a hot caller,
at most 8 hot sites) and tiny bodies up to 8 tokens at cold sites called
from at most 2 places. Two directives bypass the heuristic in both
directions, next to the other definition directives: `inline` forces
inlining, `noinline` prevents it; they compose with
`infix`/`postfix`/`priority`. Recursive functions, naked functions, asm
macros (already inserted at every call) and functions referenced as
values are never inlined, and forcing `inline` on one of them is an
error. `--no-inline` switches inlining off entirely, automatic and
forced, for debugging and honest benchmarks. The classic backend and
the simulator accept the directives and ignore them, so the same source
compiles everywhere with the same output (see
`examples/160_C64_zp_inline.cazz`). A function that is not inlined
keeps a register entry point next to the classic one; when every call
site provably compiles through the register path and the function
address is never taken, the classic copy is dead and only the register
body is emitted, which is where most of the code-size saving on
function-heavy programs comes from. A call from a position the
register path cannot prove (for example the final expression of a
caller that still emits its classic copy) keeps both entries.

Hot variables and function parameter slots live in a zero-page pool in
the default zp backend; candidates that do not fit keep fixed
absolute slots. The default pool is 31 bytes: the $94-$9F main interval
plus parameter tape/RS232 intervals ($AB-$B1, $B2-$B6,
$BD-$BF, $F7-$FA) that parameter slots claim first; reserve bytes no
parameter slot claimed are then offered to still-unplaced hot
candidates, so no pool byte sits idle while a hot variable stays
absolute. Occupying it breaks datasette and RS232 I/O,
which Cazzillo does not use; the jiffy clock, keyboard/screen-editor
state and the $FB-$FE user space stay untouched. The pool is configurable with repeatable
`--zp-pool=START-END` and `--zp-pool-param=START-END` flags (inclusive
addresses, `$hex`, `0xhex` or decimal): declared intervals are the
complete pool, parameter intervals are tried first for parameter slots
and other candidates may overflow into them, and intervals overlapping
the processor port, the runtime scratch/temporaries or the jiffy
clock/pointer cache are errors. Declaring an interval over BASIC or
KERNAL workspace is allowed and is the program's responsibility: it is
how a program coexists with other zero-page code, or claims tape/serial
areas it does not use.

Statements the zp backend cannot compile in registers fall back to
the classic stack path individually. `--zp-fallback-report` prints those emitted fallback sites aggregated by
category and source file/line — record construction, array-of-struct
access, composite/string print, pair/early return, impure conditions
and unsupported/register-pressure forms — so completing the zp
passage is measured instead of guessed. The report is read-only and
off by default; hosts get the same text from the `zpFallbackReport`
option/result of `compileCazzillo()`.

Logical `and`/`or` short-circuit: the right operand evaluates only
when the left does not decide the result, in conditions and as a
plain Bool expression alike, on every target.

Bitwise operators are words, distinct from the logical `and`/`or`/`!`:
`band`, `bor` and `bxor` are infix, `bnot` is prefix, and `shl`/`shr`
shift by the count on the right. Byte op Byte is a Byte wrapping modulo
256, Number op Number is a Number at the target width, and a mixed
Byte/Number pair widens the Byte and yields a Number; a shift keeps the
left operand type, `bnot` keeps the operand type, and a shift count at
or past the width yields 0, defined in the simulator, in macro folding
and at runtime alike. Priorities: `*`/`/`/`%` 90, `+`/`-` 80,
`shl`/`shr` 76, `band` 75, `bxor` 74, `bor` 73, comparisons 70, `and`
60, `or` 50, so `1 + 2 shl 3` is `(1 + 2) shl 3` and
`crc band 255 = 52` groups as `(crc band 255) = 52`.

```cazzillo
'crc 65535
crc: crc bxor 65
crc: [crc shr 1] bxor 40961
print crc band 255
```

For a single bit of a `Byte`, core macros name the bit directly:
`bit0?` .. `bit7?` test it, and `set-bit0` .. `set-bit7`,
`clear-bit0` .. `clear-bit7` and `toggle-bit0` .. `toggle-bit7`
update a `Byte` variable in place, like `inc`/`dec`. They expand to
the hand-written `band`/`bor`/`bxor` with a literal mask, so they
cost no extra instruction. They are `Byte` only on purpose: on a
`Number` or `Long` the signature error names the `Byte` parameter,
because which byte is meant would be hidden; write the explicit
mask there, or cast with `!<` for the low byte.

`Long` is a fixed unsigned 32-bit integer on every target, wrapping
modulo 2^32; there are no signed types. A literal is always a `Number`
by default — a `Long` literal needs the postfix `!l` cast, with no
adaptation from context and no promotion based on the value: `70000`
alone is an error on the C64 (past the `Number` range), `70000 !l` is a
`Long`, and `-1 !l` is 4294967295. `!l` also accepts `Byte`, `Number`,
`Long` and `Bool` values. Mixing a `Byte` or `Number` with a `Long`
widens the smaller operand and yields a `Long` — including division and
modulo, whose result is a `Long` when either operand is — while
`Byte + Byte` stays a `Byte`, `Number + Number` a `Number` and
`Byte * Byte` a `Number`. Comparisons, division, modulo and printing
are unsigned 32-bit for `Long`; division by zero is defined RISC-V
style at the result width everywhere (simulator, macro folding and
runtime alike): the quotient is all ones (4294967295 for `Long`) and
the remainder is the dividend. A shift count may be a `Byte`, `Number`
or `Long`; a count of 32 or more yields 0 for a `Long`, count 0 is the
identity, and the result keeps the left operand's type. `bnot` inverts
all 32 bits and `not`/`!` computes `1 - x` modulo 2^32. `Long` works
in parameters, returns, arrays, structs and local/global variables
(`'x 0 !l`, `'v Long` as a parameter or field); an array index stays a
`Byte` or `Number` — a `Long` index is an error. On the C64, `time`
returns the KERNAL jiffy clock (all three bytes, `$A0`–`$A2`) as a
`Long` tick count and `profile` returns `Long` milliseconds, so
neither wraps at 65536 ticks / 4096 ticks any more; assigning either
to a variable declares a `Long`, and storing one into a `Number`
variable is a type error rather than a silent wrap (truncate
explicitly with `!n`).

```cazzillo
'x 70000 !l
print x + 1
print -1 !l
print [1 !l] shl 31
```

Structs are defined and instantiated with named components, in any order:

```cazzillo
struct Point [
  'label String
  'x Number
  'y Number
]

'pt1 new Point [
  'label "POINT 1"
  'x 1
  'y 2
]

print pt1
```

A struct value is the address of its heap record, so assignment,
parameters, returns and nested or array fields all share the
record: writing a field through one alias is visible through the
others. Fields may be `Byte`, `Bool`, `Number`, `Long`, `String`,
an array type or another struct; a field type must be defined
before the struct that uses it, so recursive struct types are not
supported, and a duplicate field name is an error. Creation takes
the fields in any order and zero-fills the missing ones. Field
access is `pt1 -> x` and `pt1 -> x: 3`; through a nested struct or
an array element the bracket form writes: `[bag -> inner] -> x: 3`,
`[pts at i] -> x: 3`. There is no structural equality:
comparing two structs with `=` is a compile error. Example
`177_C64_struct_dense.cazz` exercises all of this in one file.
In the zp backend a `new` record whose field initializers are
register-supported constructs in registers too — field calls
included — with the classic heap layout; one unsupported field
keeps the whole construction on the classic path. Arrays of
structs read, write and iterate in registers too (`pts at i`,
`change pts i new Point [...]`, `foreach pts 'i' 'p' [...]`,
`[pts at i] -> x: 3`), including field writes of every size
class and field offsets past 255.
A struct must declare at least one field: an empty struct is a
compile error. Array elements are not initialized at creation, for
every element type: an element that was never written holds
whatever the arena held, with no guaranteed value, so writing
before reading is the programmer's responsibility. The opt-in
`zero-array` word in `lib/core.cazz` clears an array explicitly when
defined elements are wanted (`zero-array flags`), for `Byte`, `Bool`,
`Number`, `Long` and `String` elements; nested arrays are zeroed
row by row, and a struct element is cleared by assigning a fresh
`new` record, which zero-fills its missing fields.

A `rom-array` is a read-only byte table that lives in the program
image instead of the arena: `'colori rom-array Byte [14 46 72 98]`
declares the table, and it is read with the ordinary array forms —
`colori at idx`, `colori #`, `foreach colori 'i' 'v' [...]`,
`forval colori 'v' '[...]`, whole-table `print colori`. The type is
distinct from `array`, so `change colori 0 9 !<` is a compile error
even through an alias, a parameter (`'tab rom-array Byte`) or a
struct field. Values are numeric literals in `0..255` (decimal, hex,
binary, an optional `!<` cast); the table costs no RAM beyond the
pair slot, and the declaration is a root: a kernel may read the
emitted `colori_table` label from asm with no Cazzillo word
referencing the variable. On the VCS this is how tables exist at
all — sine waves, colours, melodies — since heap arrays do not fit
the 128-byte RAM.

Printing is a family of four core macros (from `lib/core.cazz`,
included by `lib/std.cazz` and `lib/c64.cazz`; without the include,
`print` and `prin` are ordinary free words). Scalars and arrays of
scalars read the same in every mode but the final newline; structs
and arrays of structs discriminate the modes, recursively, with
nested fields indented two spaces per level. For a `Point` with
fields `x` and `y`, and an array `pts` of two of them:

| word | struct | array of structs | newline |
|---|---|---|---|
| `prin` | `[X 1 Y 2]` | `[[X 1 Y 2] [X 3 Y 4]]` | no |
| `prin-values` | `[1 2]` | `[[1 2] [3 4]]` | no |
| `print` | `X: 1` / `Y: 2`, one field per line | the same blocks, blank-line separated | yes |
| `print-values` | `1` / `2`, one value per line | the same blocks, blank-line separated | yes |

Field labels print uppercase on every target: lowercase codes are
graphics, not letters, in the C64 PETSCII uppercase charset, and one
spelling keeps simulator and target output identical. Strings print
raw and `Bool` as `Y`/`N`, as the scalar print always did. A
composite print carries a static type descriptor for exactly the
types it prints and one shared recursive interpreter; a program
that prints only scalars carries neither. In the zp backend
composite and string prints evaluate the value in registers and
enter the interpreter past its classic stack pops.

And macros let the language grow new syntax. This defines a postfix `++`
word, in Cazzillo itself:

```cazzillo
'++ :[postfix '[ + 1] ]

print 2 ++
```

See the [`examples/`](examples/) directory for much more: N-Queens, Game of
Life on the C64, arrays of structs, polymorphic macros, scrolling, keyboard
input, and a fair amount of glorious nonsense.

## Getting started

The compiler is TypeScript run with [Deno](https://deno.com/): `cazz.ts`
at the repository root is the entry point and facade, and the
implementation lives in `src/` (see the layout below). Clone the
repository and run everything from its root, so that
`include "lib/std.cazz"` and friends resolve.

### Editor

Syntax highlighting for VS Code and OSS Code is a small extension:
download [cazzillo.vsix](https://perekk.github.io/cazzillo_lang/cazzillo.vsix)
and install it with **Extensions: Install from VSIX...**, or from a
terminal with `code --install-extension cazzillo.vsix`. The grammar
is generated from the compiler vocabulary; sources and details are in
[`editors/vscode/`](editors/vscode/README.md).

### Simulate (no hardware or emulator needed)

```sh
deno run --allow-all cazz.ts sim examples/18_func.cazz
```

Use `simdebug` instead of `sim` to trace execution word by word.

### Commodore 64

You will need [dasm](https://dasm-assembler.github.io/) to assemble the
generated code, and [VICE](https://vice-emu.sourceforge.io/) (`x64`) to run
the result:

```sh
# compile only: produces examples/30_C64_life.asm / .prg / .sym
deno run --allow-all cazz.ts c64 compile examples/30_C64_life.cazz

# compile and launch in VICE
deno run --allow-all cazz.ts c64 run examples/30_C64_life.cazz
```

### Atari VCS (2600)

The VCS target shares the C64 6502 code generation (the zp-register
backend is always on) with a 128-byte RAM map at `$80-$FF`, a 4 KB ROM
at `$F000-$FFFF` and a declared subset: `Byte`/`Number`/`Bool` scalars,
functions, `if`/`while`/`either`, `poke`/`peek`, naked asm,
compile-time macros and `rom-array` byte tables read with
`at`/`foreach`/`forval`. `Long`, heap arrays, structs, runtime
strings and `print` are compile-time errors there, not silent
corruption.
`lib/vcs.cazz` names the TIA/RIOT registers and provides `banner`, a
compile-time macro that renders a string into an asymmetric-playfield
NTSC frame kernel:

```sh
# compile only: produces examples/178_VCS_hello.asm / .bin / .sym
deno run --allow-all cazz.ts vcs compile examples/178_VCS_hello.cazz

# compile and launch in Stella
deno run --allow-all cazz.ts vcs run examples/178_VCS_hello.cazz
```

### FreeBSD x86-64

You will need `nasm` and `ld` with the `elf_amd64_fbsd` emulation:

```sh
deno run --allow-all cazz.ts freebsd compile examples/24_freebsd_gol.cazz
deno run --allow-all cazz.ts freebsd run examples/24_freebsd_gol.cazz
```

## How the compiler works

The compiler is about 37,000 lines of TypeScript (`cazz.ts` plus
`src/*.ts`, 36,966 lines by `wc -l` at the time of writing), split so
that parsing and AST creation are separate from per-platform code
generation. In outline:

1. **Tokenize** the source, tracking file, row and column for diagnostics.
2. **Group** tokens into blocks and contexts, then group each sequence by
   expected arity, word position (prefix/infix/postfix) and priority. This
   is where user-defined syntax takes shape.
3. **Type-check** the resulting tree, resolving polymorphic signatures and
   expanding macros.
4. **Generate code** per target. The vocabulary (`src/vocabulary.ts`)
   defines each instruction's signature and simulator semantics, with no
   code generation in it; each backend owns a dispatch table from
   instruction to emitter — the classic 6502 backend
   (`src/backend6502.ts`, which also carries the currently dead FreeBSD
   branches) and the zero-page register backend (`src/zp6502.ts`).
5. **Optimize** the emitted assembly with a small peephole pass (for example,
   cancelling adjacent push/pop pairs on the C64).

The simulator (`src/sim.ts`) shares the same vocabulary, so a program can
be run and debugged without an emulator before being compiled for real
hardware.

## Repository layout

| Path | What is in it |
| --- | --- |
| `cazz.ts` | Facade (855 lines): pipeline orchestration, CLI `main()`, the `compileCazzillo()` embedding API and re-exports. Nothing imports it; Studio and the tests import `compileCazzillo` from here. |
| `src/ast.ts` | Shared types (`Token`, `ValueType`, `Context`), numeric semantics, diagnostics and the shared compiler state (2,363 lines). Imports nothing from the compiler. |
| `src/vocabulary.ts` | Instruction definitions: position, priority, arity, `ins`/`out` typing and simulator semantics, no code generation (3,282 lines). |
| `src/parser.ts` | Tokenizer, grouping, macro expansion, type checking, `optimize()` and dead-code elimination (5,103 lines). |
| `src/sim.ts` | Simulator runtime: environment, heap, string table and the `sim()` driver (1,307 lines). |
| `src/backend6502.ts` | Classic 6502 backend: dispatch table from instruction to emitter, runtime prelude/epilogue, naked bodies, peephole, VCS subset check (6,130 lines). |
| `src/zp6502.ts` | Zero-page register backend and its analyses: range analysis, LICM, inlining, allocation (17,926 lines). |
| `examples/` | Numbered example programs, from first sums to C64 demos. |
| `lib/` | Libraries written in Cazzillo: `std.cazz`, `c64.cazz`, `freebsd.cazz`, `ansi.cazz`. |
| `studio/` | Cazzillo Studio, the web IDE; bundles the compiler from the `cazz.ts` facade. |
| `editors/vscode/` | VS Code syntax-highlighting extension; grammar generated from the vocabulary, packaged as a `.vsix` next to the Studio site. |
| `tests/` | Test suite, VCS checks and the golden corpus that guards compiler refactors. |
| `docs/` | Design and refactor documents, including `docs/refactor-plan.md`. |
| `test.cazz`, `foo.cazz` | Scratch programs used while developing the compiler. |
| `amiga/`, `cc65/`, `nasm/`, `wasm/`, `scrap_c/` | Experiments and reference material for other targets and toolchains. |

A good reading order for the examples is roughly their numeric order:
`01`–`07` for the basics, `18`–`21` for functions, `25`–`29` for structs
and arrays, `33` for a complete N-Queens solver, `54` and `57`–`64` for
macros and polymorphism, and the `C64` examples whenever you want to see
the machine underneath.

## Known limitations

- On the C64, a program banks the BASIC ROM out at startup (the LORAM
  bit of the processor port at `$01` is cleared, KERNAL and I/O stay
  mapped), so `$A000`–`$BFFF` is RAM for generated code, the runtime,
  variables and the heap; the BASIC ROM is not visible to the program.
  The classic data stack lives in its own page at `$C000`–`$C0FF` and
  absolute variable slots at `$C100`–`$CFFF`, RAM the KERNAL IRQ never
  touches; the static layout and heap allocations must stay below
  `$C000` — assembly fails with a diagnostic past it, heap growth past
  it is not checked at runtime — and a program with more variables and
  functions than fit the slot area fails to compile with a diagnostic
  instead of overwriting the I/O area at `$D000`. Variable slots,
  spill slots and static array regions are BSS: they occupy RAM after
  the loaded image but no bytes in the `.prg` file, and their contents
  at load are undefined — every declaration or assignment writes them
  before any read (sized static arrays zero-fill and literal ones
  copy their init image at assignment), like the arena heap.
- The language is not yet specified independently of the compiler; when in
  doubt, the examples and the compiler sources (`cazz.ts` and `src/`) are
  the reference.
- Parsing depends on the definitions in scope, so forward references and
  some macro/overload combinations are still tricky (see
  `examples/98_the_problem.cazz`).
- Diagnostics exist but are uneven, and there is no automated test suite
  or CI yet; the examples are checked by running them.
- The FreeBSD target is FreeBSD-specific (syscalls and linker emulation);
  there is no Linux target at the moment.
- `Long` has no zero-page lowering yet: in the `--zp-registers`
  backend, statements involving a `Long` fall back to the classic
  stack path while neighbouring statements still use registers. On
  FreeBSD, `Long` expressions and printing work, but variables keep
  the target's pre-existing fixed-slot limitation and `!str`/`!word`
  of a `Long` is a compile-time error.

## License

No license has been specified yet. If you want to use or build on this code,
please ask the author first.
