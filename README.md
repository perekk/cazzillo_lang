# Cazzillo Lang

Cazzillo is an experimental programming language and compiler, inspired by
REBOL's words and blocks and by Forth's extensible, machine-close vocabulary.

The same words compile to very different machines:

- **Commodore 64 and VIC-20** (6502): [dasm](https://dasm-assembler.github.io/)
  assembly, then a `.prg` file. The VIC-20 target takes a RAM expansion
  layout, `--vic20-ram=unexpanded|3k|8k|16k|32k` (default `16k`).
- **Atari VCS (2600)**: a 4 KB ROM for a machine with 128 bytes of RAM.
- **x86-64 Linux and FreeBSD**: GNU `as` + `ld`, a static binary with no
  libc, System V calling convention.
- **Sharp PC-1500** (LH5801 pocket computer): a flat binary for the
  base machine's 1792 contiguous user bytes, assembled by the
  compiler's internal LH5801 assembler. The system ROM revision is
  always declared (`--sharp-rom=A03`); `--compact` optimises for
  space, reusing verified ROM routines for display, keyboard and
  numeric conversion.
- **Amiga A500**, two ways: a bare-metal bootable ADF that owns the
  machine from the bootblock, no AmigaOS involved, or with `--amiga-dos`
  a relocatable HUNK executable that runs as an ordinary Shell command.

Alongside the targets there is a built-in simulator, which is the
reference definition of the language semantics, and
[Cazzillo Studio](https://perekk.github.io/cazzillo_lang/), the compiler
running in the browser with emulators for trying programs on the spot.

> **Status:** this is a personal research project. The language, its syntax
> and its semantics are still evolving, and the examples double as both a
> tour of the language and a regression corpus for the compiler. Expect rough
> edges.

## Why another language?

Cazzillo explores a simple question: how far can a language built out of
*words* go when it is statically typed and compiled all the way down to
the machine — from the 128 bytes of RAM of an Atari VCS, through the
6502 and the 68000, to x86-64 registers? The vocabulary stays the same;
what changes is how much machine there is underneath it, and the compiler
is expected to use all of it rather than paper over it.

A few of the ideas being explored:

- **Words, lit-words and blocks**, in the REBOL tradition: `'name` introduces
  or refers to a word, `[...]` is a block, `:[...]` defines a function or
  macro.
- **Parsing by arity, position and priority.** Every word knows how many
  arguments it takes, whether it is prefix, infix or postfix, and how tightly
  it binds. User-defined words can declare all three.
- **Static types**: `Byte`, `Number` and `Long` with their signed twins
  `SByte`, `SNumber`, `SLong`, fixed 64-bit `2Long`/`S2Long`, `Bool`,
  `String`, arrays, addresses, word types and user-defined structs,
  checked at compile time. Type unions (no pipes: `'Integer [Byte Number
  Long ...]`) let one definition accept several types, and operators can
  be overloaded by user code.
- **Polymorphic definitions**: the same word can be defined several times
  with different signatures, and the compiler picks the matching one.
- **Hygienic macros as ordinary definitions** that return a block of
  words, so new syntax (loops, constants, string interpolation, ...) can
  be built in Cazzillo itself, in the standard library. Captured operands
  are typed, and temporaries introduced by a macro template are renamed
  per expansion, so they cannot capture or collide with the caller's
  names.
- **Typed inline assembly** as an escape hatch, with declared input and
  output types, for the moments when only the machine underneath will do.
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
| 130 | `/` struct field path (attached, `s/nome`) | infix |
| 120 | `at` array element | infix |
| 100 | `!` not, `!<` `!n` `!l` `!sb` `!sn` `!sl` `!2l` `!s2l` `!str` `!word` `!bool` `!addr` casts, `#` length | postfix |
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
`or` first, `[2 + 3] * 4` is 20 where `2 + 3 * 4` is 14. When an
ungrouped call used as an operand swallows an arithmetic expression
into its last argument — `1024 + 40 * rnd 25 + rnd 40` reads as
`1024 + 40 * rnd [25 + rnd 40]` — the compiler warns once at the call
site, showing both readings; brackets silence it in either direction
(`[rnd 25] + [rnd 40]`, or `rnd [25 + rnd 40]` when the capture was
meant).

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

A parameter can also capture code: `'x Word Number` captures exactly
one word of type Number — or a literal obtained by compile-time
folding, so a constant expression that folds to one literal counts as
that word, as `[10]` is `10` — while an expression with runtime parts
is captured by `'x array Word Number` or `Syntax Number`, and
`'arr array Word any` captures a quoted block of expressions of any
type (`any` is only this capture wildcard, not a runtime type). Word
and array Word parameters are only for macros: a macro returns a
quoted block (`'[ ... ]`), spliced at the call site.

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
body is emitted once, a call is a plain `JSR` (on the 6502 targets; the
other backends emit their own call), and a naked body is emitted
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
error (see `examples/c64/151_C64_macro_naked.cazz`).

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

The zero-page register backend is the only C64 backend (`--zp-registers` is kept for compatibility; `--classic` was removed on the C64 once the zp audit reached zero fallback on the examples, and is a clear error there — it remains the VIC-20 escape hatch). In it, small user functions are inlined at the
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
forced, for debugging and honest benchmarks. The VIC-20 classic
backend and the simulator accept the directives and ignore them, so the same source
compiles everywhere with the same output (see
`examples/c64/160_C64_zp_inline.cazz`). A function that is not inlined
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
the classic stack path individually: removing the C64 classic
whole-program mode did not remove that machinery. What remains is
the per-statement fallback dispatch, the classic entry copy of a
function whose classic entry is still reachable (above), the
naked runtime helpers with their data-stack ABI
(`STACKACCESS`/`PUSH16`/`POP16`), and the classic data-stack page
itself (`$C000`–`$C0FF` on the C64, the layout stack page on the
VIC-20, whose whole-program `--classic` escape also remains).
`--zp-fallback-report` prints those emitted fallback sites aggregated by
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
modulo 2^32. A literal is a `Number` by default, and it adapts to
another integer type only where that type is already declared by
somebody else: the other operand of an arithmetic or comparison
operator, an assignment target (variable, field, array element), a
parameter, a return path or `either` branch, an array literal whose
element type is declared, `poke`/`emit`. So `b < 201`, `b * 2` and
`change arr i 99` need no cast when `b` and `arr` are `Byte`, while
`b < 300`, `b * 300` and `b > -1` are range errors, never promotion
or truncation — widen explicitly (`b !n < 300`) when that is meant.
A bare literal still declares a `Number` (`'z 40`), an index and a
shift count declare no single type and stay `Number`, and a literal
fitting two overloads with no exact `Number` signature is ambiguous
and refused until a cast chooses. For a `Long` with nobody declaring
it, the postfix `!l` cast is the way: `70000` alone is an error on
the C64 (past the `Number` range), `70000 !l` is a `Long`, and
`-1 !l` is 4294967295. `!l` also accepts `Byte`, `Number`,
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

Every unsigned integer type has a signed twin — `SByte`, `SNumber`,
`SLong` — and there is a fixed 64-bit pair, `2Long` and `S2Long`, on
every target, the 6502 included. The casts are `!sb`, `!sn`, `!sl`,
`!2l` and `!s2l`. Promotion widens to the wider rank and signed wins: a
narrower unsigned operand zero-extends, a narrower signed operand
sign-extends, an unsigned operand of the same rank reinterprets.
Signed division truncates toward zero, the remainder takes the
dividend's sign, `shr` is arithmetic for signed types, and division by
zero keeps the RISC-V rule (quotient -1 signed, remainder the dividend).
Example `186_C64_signed_2long.cazz` exercises the whole family,
including the minima and the wrap at both ends.

A type union names a set of types a parameter accepts. There are no
pipes: a union is declared with a fake assignment, or written inline in
a signature, and the parameter's type in that one definition's
signature is the set itself: a call matches by membership, a macro
instantiates with the concrete types it is given, and a function
specialises only for the combinations actually called. Two signatures
that could match the same call collide and are refused at definition
time. Unions can be parameterised — `array Integer` is an array of any
integer type — and they work in macro capture signatures too, where the
captured type is known at the call site. The core library declares
`Integer`, every integer type:

```cazzillo
'Integer [Byte SByte Number SNumber Long SLong 2Long S2Long]

'show :[ 'n Integer   print n ]
show -5 !sb
show 70000 !l
show -9 !s2l

'fact :[ 'n [Byte Number]   print n ]
fact 7 !<
fact 700
```

prints `-5`, `70000`, `-9`, `7`, `700`. A lowercase union name is a
warning, not an error. When the body would not typecheck uniformly for
every member, or the return type cannot be determined, the compiler
diagnoses the exact point where the type becomes undetermined rather
than guessing. See `examples/core/187_type_unions.cazz`.

Operators are words, so user code can overload them: defining
`'+ :[ infix priority 80 'a Decimal 'b Decimal ...]` adds that signature
to the operator's dictionary, next to the built-in ones. Mixed operands
go through a declared conversion rule — an `Integer` converts to
`Decimal` — instead of an explosion of pairwise definitions, and
conversions never chain silently. That is how `lib/decimal.cazz` is
built: a `Decimal` is a library struct over an `S2Long` scaled by 10^6
(six fractional digits), with the `!d` cast, commercial rounding (half
away from zero) on multiplication and division, and `as-string` for
formatting. It is ordinary Cazzillo, not compiler magic:

```cazzillo
include "lib/decimal.cazz"

print 3 !d / 2 !d
print 1 !d + 2
print 10 !d / 3 !d
```

prints `1.500000`, `3.000000`, `3.333333`. A `Decimal` can be a struct
field or an array element and prints like any other value; see
`examples/core/188_decimal.cazz`.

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
others. Fields may be any scalar type (`Byte` through `S2Long`, `Bool`,
`String`), an array type or another struct; a field type must be defined
before the struct that uses it, so recursive struct types are not
supported, and a duplicate field name is an error. Creation takes
the fields in any order and zero-fills the missing ones. Field
access is `pt1/x` and `pt1/x: 3`: the attached slash is a path
divider and the component after it is the literal field name as
written, never a variable or a string, while division keeps its
spaces (`a / b`). Through a nested struct the path chains,
`bag/inner/x: 3`; through an array element the bracket form
writes `[pts at i]/x: 3`. There is no structural equality:
comparing two structs with `=` is a compile error. Example
`177_C64_struct_dense.cazz` exercises all of this in one file.
In the zp backend a `new` record whose field initializers are
register-supported constructs in registers too — field calls
included — with the classic heap layout; one unsupported field
keeps the whole construction on the classic path. Arrays of
structs read, write and iterate in registers too (`pts at i`,
`change pts i new Point [...]`, `foreach pts 'i' 'p' [...]`,
`[pts at i]/x: 3`), including field writes of every size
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

Macros are hygienic. The showcase is `clamp`, from
`examples/core/103_C64_macro_clamp.cazz`: the three operands arrive
unevaluated (`array Word Number` capture) and are typechecked in the
caller's context, so a non-`Number` operand is a signature error at the
call site. The template binds each operand once to a plain temporary —
`tmp`, `a`, `b` — so every operand is evaluated exactly once even though
the value is compared twice:

```cazzillo
include "lib/core.cazz"

'clamp :['v array Word Number 'lo array Word Number 'hi array Word Number
  '[ [ 'tmp {v} 'a {lo} 'b {hi}
       either tmp < a [a] [either tmp > b [b] [tmp]] ] ]
]

print clamp 5 10 20
print clamp 15 10 20
print clamp 25 10 20

'count 0
'bump :[count: count + 1 count]
print clamp bump 10 20
print count

'tmp 999
print clamp tmp + 1 0 50
print tmp

print clamp [clamp 5 0 3] 1 2
```

prints `10`, `15`, `20`, then `10` and `1` (the operand ran once), then
`50` and `999`, then `2`. The `999` is the hygiene: binders introduced
by a macro template are renamed per expansion (phase-2 hygiene), so the
template's `tmp` is not the caller's `tmp` — even when the captured
operand itself names the caller's `tmp`, as `tmp + 1` does above — and
nested expansions get distinct temporaries. Binders the caller passes
explicitly, like the `'i'` and `'v'` of `foreach`, stay the caller's, as
they should; for names a macro needs to generate explicitly there is
`gensym`, whose generated names start with `__`. The splices `{v}`,
`{lo}`, `{hi}` are structural: a captured expression keeps its subtree
boundary, no defensive brackets needed. `examples/core/101_C64_macro_hygiene.cazz`
is the full tour: template functions, loop binders, shadowing, a macro
generating a macro.

See the [`examples/`](examples/) directory for much more: N-Queens, Game of
Life on the C64, arrays of structs, polymorphic macros, scrolling, keyboard
input, and a fair amount of glorious nonsense.

## Getting started

The fastest way to try Cazzillo is
[Cazzillo Studio](https://perekk.github.io/cazzillo_lang/) in the
browser: the compiler, the examples and emulators, nothing to install.

Locally, the compiler is TypeScript run with [Deno](https://deno.com/):
`cazz.ts` at the repository root is the entry point and facade, and the
implementation lives in `src/` (see the layout below). Clone the
repository and run everything from its root, so that
`include "lib/std.cazz"` and friends resolve. The command shape is
`cazz.ts <target> <action> <file.cazz>`, with target one of `c64`,
`vcs`, `vic20`, `linux`, `freebsd`, `amiga`, `sim`, `simdebug` and
action `compile` or `run` where the target has one.

### Editor

Syntax highlighting for VS Code and OSS Code is a small extension:
download [cazzillo.vsix](https://perekk.github.io/cazzillo_lang/cazzillo.vsix)
and install it with **Extensions: Install from VSIX...**, or from a
terminal with `code --install-extension cazzillo.vsix`. The grammar
is generated from the compiler vocabulary; sources and details are in
[`editors/vscode/`](editors/vscode/README.md).

### Simulate (no hardware or emulator needed)

```sh
deno run --allow-all cazz.ts sim examples/core/18_func.cazz
```

Use `simdebug` instead of `sim` to trace execution word by word. The
simulator is the reference definition of the semantics: what it prints
is what every target is checked against.

Compiling a program that starts with library includes reuses a
`.caxx` snapshot of the parsed library prefix -- grouped
definitions, expansion-scope template, alias registry and
hygiene counters -- stored under `.caxx/` in the working
directory, so only the program itself is parsed and compiled.
The snapshot is invalidated by the hash of every library
source in the include closure, the target and Number width,
and the compiler sources themselves; a stale or corrupt
snapshot is rebuilt, never trusted. `--no-caxx` (or
`CAZZ_CAXX=0`) disables the cache, `CAZZ_CAXX_DIR` moves the
directory, and `CAZZ_CAXX_DEBUG=1` reports hit/build/fallback
on stderr. Output is identical with and without the cache.

Compilation progress streams on stderr, never stdout: on a
terminal a live line shows the current phase and, while a
file's macros expand, the file with its growing counter
(`file c64.cazz 123 macro expanded`), replaced by a
permanent line when the file finishes (`file c64.cazz 345
macro expanded in 10.34 sec`). `--progress` asks for the
per-file lines explicitly -- the sober form for pipes and
logs, where the live line never appears; `--quiet` and
`--verbose` turn the automatic terminal line off. A file
served from the `.caxx` cache expands nothing in that
compilation and prints no line. Cazzillo Studio's console
shows the same live counter and per-file lines.

### Commodore 64

You will need [dasm](https://dasm-assembler.github.io/) to assemble the
generated code, and [VICE](https://vice-emu.sourceforge.io/) (`x64`) to run
the result:

```sh
# compile only: produces examples/c64/30_C64_life.asm / .prg / .sym
deno run --allow-all cazz.ts c64 compile examples/c64/30_C64_life.cazz

# compile and launch in VICE
deno run --allow-all cazz.ts c64 run examples/c64/30_C64_life.cazz
```

The zero-page register backend is the only C64 backend;
`--classic` is a clear error there (it remains the VIC-20
escape hatch, below).

### VIC-20

Same toolchain as the C64 (dasm, and VICE's `xvic` to run), plus the RAM
expansion layout the program is built for:
`--vic20-ram=unexpanded|3k|8k|16k|32k`, default `16k`. Origin, screen,
colour memory, slots and stack move coherently with the layout, and a
program too big for the chosen layout is a clear compile-time error, not
a corrupt `.prg`. The demo wants the 3k layout:

```sh
deno run --allow-all cazz.ts vic20 compile examples/vic20/184_VIC20_demo.cazz --vic20-ram=3k
deno run --allow-all cazz.ts vic20 run examples/vic20/184_VIC20_demo.cazz --vic20-ram=3k
```

`lib/vic20.cazz` names the VIC-I registers and the charset/screen
helpers the demo uses.

The VIC-20 keeps the `--classic` whole-program escape hatch
(classic stack code generation instead of zp registers); only
the C64 lost it.

### Atari VCS (2600)

The VCS target shares the C64 6502 code generation (the zp-register
backend is always on) with a 128-byte RAM map at `$80-$FF`, a 4 KB ROM
at `$F000-$FFFF` and a declared subset: `Byte`/`Number`/`Bool` scalars,
functions, `if`/`while`/`either`, `poke`/`peek`, naked asm,
compile-time macros and `rom-array` byte tables read with
`at`/`foreach`/`forval`. `Long`, heap arrays, structs, runtime
strings and `print` are compile-time errors there, not silent
corruption.
`lib/vcs.cazz` names the TIA/RIOT registers and provides declarative
sprite/playfield macros and a band kernel; the demos are a banner,
Pong, Snake, Plasma and Breakout (examples 178-182):

```sh
# compile only: produces examples/vcs/178_VCS_hello.asm / .bin / .sym
deno run --allow-all cazz.ts vcs compile examples/vcs/178_VCS_hello.cazz

# compile and launch in Stella
deno run --allow-all cazz.ts vcs run examples/vcs/178_VCS_hello.cazz
```

### Sharp PC-1500

The LH5801 backend (`src/lh5801.ts`) emits readable assembly and a
flat `.bin` at `$4100`, assembled internally; a program past the
honest 1792-byte budget (contiguous RAM to `$47FF`) is a clear
compile-time refusal. A Sharp binary is always built for one
declared system ROM revision, compact or not, so `--sharp-rom=REV`
is mandatory (known: `A03`). Base print is the ROM CHAR_OUT
5x7 font in both modes — measured smaller and several times
faster than drawing our own glyphs, with true lowercase —
and ROM routines whose contracts are verified per revision
in `src/sharprom.ts` (font and clear, numeric conversion,
keyboard wait/scan, beeper) are called in both modes. The
small 3x5 font is the explicit opt-in accessory
`lib/sharp-font3x5.cazz` (`emit-3x5`/`prin-3x5`), DCE'd to
zero bytes when unused. With `--compact` the whole program,
libraries included, optimises for space, paying speed where
the trade is real; compact also specialises the common
shapes (countdown foreach state with unused-binder DCE,
single small array block stored through X, bump allocation,
scratch DCE, in-place binary/unary/comparison ops). A
number-only program gets a digit loop instead of the generic
string print core. Measured by `tests/check_sharp.ts` and
`tests/sharp_print_rom_probe.ts`: `prin 1` is 131 bytes
speed and 135 compact (empty program 16), `prin "A"` is
163 speed and 182 compact.
Heap allocation is guarded against the RAM budget and recursive
calls against stack overflow; either trap stops with a visible
`ERR HEAP` / `ERR STACK` on the LCD instead of corrupting memory
(the guard cost is in the measures above; programs that neither
allocate nor recurse pay nothing). The full scalar family works
with the same semantics as the other targets — `Long`, `SByte`,
`SNumber`, `SLong`, `2Long` and `S2Long` — paid only when used. `Decimal` is
not offered on Sharp (exact S2Long does not fit the budget;
the fractional type is Real, the ROM BCD float through
`lib/sharp-real.cazz`).
No system
ROM is distributed: the Studio emulator asks for the dump of your
own machine and keeps it in your browser's IndexedDB.

```sh
deno run --allow-all cazz.ts sharp compile examples/sharp/190_sharp_pc1500.cazz --sharp-rom=A03
deno run --allow-all cazz.ts sharp compile examples/sharp/190_sharp_pc1500.cazz --sharp-rom=A03 --compact
```

### Linux and FreeBSD x86-64

One shared backend (`src/x86.ts`) for both: GNU `as` and `ld` assemble
and link a static binary with no libc, System V calling convention,
`[rbp-offset]` frames. You need binutils (`as`, `ld`) on the host; the
FreeBSD variant differs in syscall numbers, the ELF brand note and the
carry-flag error convention, and is cross-assembled and cross-linked
the same way.

```sh
deno run --allow-all cazz.ts linux compile examples/core/18_func.cazz
deno run --allow-all cazz.ts linux run examples/core/18_func.cazz
deno run --allow-all cazz.ts freebsd compile examples/x86/24_freebsd_gol.cazz
deno run --allow-all cazz.ts linux compile examples/x86/24_freebsd_gol.cazz
```

Portable x86 programs write `include "lib/{target}.cazz"` once and
the compiler picks the Linux or FreeBSD twin library, so the same
source (the Game of Life above, the X11/retro/native demos
219-223) compiles for both with no include to change; the graphics
libraries `lib/x11.cazz`, `lib/lores.cazz`, `lib/native.cazz` and
`lib/lores-sound.cazz` are one identical text for both systems.
Running the FreeBSD form is the native test on a FreeBSD machine
(`bench/os-lib/AZUCENA.md`); here it is cross-compiled and the ELF
brand inspected, never claimed as run.

Forms outside the covered set — 6502 naked/inline asm, hardware
`poke`/`peek` below 64 KiB, indirect calls — are refused with a clear
"not yet supported on x86" diagnostic rather than miscompiled.

### Amiga

Two shapes from one 68000 backend (`src/m68k.ts`). By default, a
bare-metal A500 program: bootblock, machine takeover, no AmigaOS, a
bootable `.adf` written beside the source. `lib/amiga.cazz` provides a
copperlist macro and sprite/Blitter/Paula/joystick words; the raster
demo is example 183:

```sh
deno run --allow-all cazz.ts amiga compile examples/amiga/183_AMIGA_raster.cazz
```

With `--amiga-dos` the same compiler emits a relocatable HUNK executable
instead: an ordinary AmigaDOS Shell command, arguments and return code
included (`lib/amiga-dos.cazz`, example 185). The `run` action boots it
in FS-UAE with the AROS ROM, wrapped in a DOS ADF whose startup-sequence
runs it:

```sh
deno run --allow-all cazz.ts amiga compile examples/amiga/185_AMIGA_dos_hello.cazz --amiga-dos
deno run --allow-all cazz.ts amiga run examples/amiga/185_AMIGA_dos_hello.cazz --amiga-dos
```

Assembling needs `vasmm68k_mot`; running needs FS-UAE. No Kickstart ROM
is required anywhere: the checks boot the built-in AROS ROM.

## How the compiler works

The compiler is about 46,000 lines of TypeScript (`cazz.ts` plus
`src/*.ts`, 46,458 lines by `wc -l` at the time of writing), split so
that parsing and AST creation are separate from per-platform code
generation. In outline:

1. **Tokenize** the source, tracking file, row and column for diagnostics.
   Type unions are expanded here, reading the type constructors from the
   vocabulary itself, so the union grammar cannot drift from the real
   one.
2. **Group** tokens into blocks and contexts, then group each sequence by
   expected arity, word position (prefix/infix/postfix) and priority. This
   is where user-defined syntax takes shape.
3. **Type-check** the resulting tree, resolving polymorphic signatures,
   operator overloads and expanding macros hygienically.
4. **Generate code** per target. The vocabulary (`src/vocabulary.ts`)
   defines each instruction's signature and simulator semantics, with no
   code generation in it; each backend owns a dispatch table from
   instruction to emitter — the classic 6502 backend
   (`src/backend6502.ts`), the zero-page register backend
   (`src/zp6502.ts`, also serving the VIC-20 and the VCS), the shared
   x86-64 Linux/FreeBSD backend (`src/x86.ts`) and the 68000 Amiga
   backend (`src/m68k.ts`).
5. **Optimize** the emitted assembly with a small peephole pass (for example,
   cancelling adjacent push/pop pairs on the C64).

The simulator (`src/sim.ts`) shares the same vocabulary, so a program can
be run and debugged without an emulator before being compiled for real
hardware; it is the reference definition of the semantics, and the
per-target checks compare native output against it.

Verification is part of the repository, not an afterthought: a suite of
224 end-to-end C64 cases (compile, assemble with dasm, run headless in
VICE, assert on screen and RAM, benchmarks with cycle assertions
included), per-target checks (`tests/check_x86.ts` 74 native cases,
`check_vcs.ts`, `check_vic20.ts`, `check_amiga.ts` 60 cases booted in
FS-UAE), and a golden corpus of generated assembly that guards compiler
refactors.

## Repository layout

| Path | What is in it |
| --- | --- |
| `cazz.ts` | Facade (1,036 lines): pipeline orchestration, CLI `main()`, the `compileCazzillo()` embedding API and re-exports. Nothing imports it; Studio and the tests import `compileCazzillo` from here. |
| `src/ast.ts` | Shared types (`Token`, `ValueType`, `Context`), numeric semantics, diagnostics and the shared compiler state (2,538 lines). Imports nothing from the compiler. |
| `src/vocabulary.ts` | Instruction definitions: position, priority, arity, `ins`/`out` typing and simulator semantics, no code generation (3,290 lines). |
| `src/parser.ts` | Tokenizer, union expansion, grouping, macro expansion and hygiene, type checking, `optimize()` and dead-code elimination (5,546 lines). |
| `src/sim.ts` | Simulator runtime: environment, heap, string table and the `sim()` driver (1,425 lines). |
| `src/backend6502.ts` | Classic 6502 backend: dispatch table from instruction to emitter, runtime prelude/epilogue, naked bodies, peephole, VCS subset check (5,563 lines). |
| `src/zp6502.ts` | Zero-page register backend and its analyses: range analysis, LICM, inlining, allocation (18,010 lines). Serves C64, VIC-20 and VCS. |
| `src/x86.ts` | Shared x86-64 Linux/FreeBSD backend: GNU `as`/`ld`, static, no libc, SysV (4,563 lines). |
| `src/m68k.ts` | Amiga 68000 backend: bare-metal ADF and AmigaDOS HUNK command (5,920 lines). |
| `examples/` | 196 example programs, numbered in roughly the order the language grew, from first sums to per-target demos. |
| `lib/` | Libraries written in Cazzillo: `core`, `std`, `runtime`, `c64`, `vic20`, `vcs`, `linux`, `freebsd`, `amiga`, `amiga-dos`, `decimal`, `ansi` (all `.cazz`). |
| `studio/` | Cazzillo Studio, the web IDE; bundles the compiler from the `cazz.ts` facade. |
| `editors/vscode/` | VS Code syntax-highlighting extension; grammar generated from the vocabulary, packaged as a `.vsix` next to the Studio site. |
| `tests/` | The 224-case suite, per-target checks and the golden corpus that guards compiler refactors. |
| `docs/` | Design and refactor documents, including `docs/refactor-plan.md`. |
| `test.cazz`, `foo.cazz` | Scratch programs used while developing the compiler. |
| `amiga/`, `cc65/`, `nasm/`, `wasm/`, `scrap_c/` | Experiments and reference material for other targets and toolchains. |

A good reading order for the examples is roughly their numeric order:
`01`–`07` for the basics, `18`–`21` for functions, `25`–`29` for structs
and arrays, `33` for a complete N-Queens solver, `54` and `57`–`64` for
macros and polymorphism, `101` and `103` for macro hygiene, `176` for
`Long`, `178`–`182` for the VCS demos, `183` for the Amiga raster demo,
`184` for the VIC-20, `185` for an AmigaDOS command, `186` for the signed
and 64-bit integers, `187` for type unions and `188` for Decimal — and
the `C64` examples whenever you want to see the machine underneath.

## Known limitations

- Mutual recursion does not exist: there are no forward declarations,
  so a function cannot call one defined later. Direct recursion,
  including void and nested recursive functions, works (examples
  `189` and `192`). A direct self call in tail position -- the last
  token of the last block on its path, the last expression of an
  `either`/`cond`/`if` branch in tail position, or the expression of
  a `return` -- is guaranteed to reuse the activation, so it can be
  used as a loop with constant stack (examples `194`, `195`, `196`
  and `197`). That guarantee covers the simulator, x86, the 6502
  targets (C64 zero-page, VIC-20 through the
  same backend, run not yet verified there), Amiga (bare-metal and
  DOS) and the Sharp PC-1500 (compact and non-compact); the VCS
  refuses recursive functions. A call inside a
  child token (`n * [fact n - 1]`) is not tail and grows the stack,
  as it must.
- Functions are not first-class values. Callbacks are expressed the
  REBOL way, as macros receiving blocks, with explicitly named binders.
- On Amiga and x86 the heap is best-fit with coalescing: blocks
  allocated inside a function are freed when it returns, a returned
  block moves to the caller, globals are never freed (example `193`).
  On x86 (Linux and FreeBSD) and in AmigaDOS mode the heap is a list
  of segments requested from the operating system on demand, none at
  startup (example `198`): the first segment is 1 MiB on x86 and
  16 KiB on AmigaDOS, each growth segment is the current capacity
  clamped to at most 16 MiB / 256 KiB respectively, so capacity
  doubles until the cap; a single request larger than the growth
  segment gets a dedicated exact-size segment. A refused request
  retries halving down to the exact need before trapping with an
  out-of-memory message. Empty segments are returned to the system
  at scope exit only when the retained empty space exceeds the
  larger of the initial segment and half the peak capacity,
  smallest first, keeping the largest as cache for the next peak;
  dedicated segments return as soon as they empty. Amiga bare-metal
  keeps its fixed arena above the image, ceiling `$70000`. On the
  C64 there is no `malloc`/`free`: allocation is a bump pointer,
  sized for programs that fit the machine.
- Generated code never modifies itself; it must be able to run from
  ROM. There are no optimisation flags to gate that behind.
- On the 6502 zero-page backend, a statement the register path
  cannot compile falls back to the classic stack path whole, while
  neighbouring statements still use registers
  (`--zp-fallback-report` lists the sites; the examples audit at
  zero fallback). The output is identical zp and simulator; it is
  a speed matter, not a correctness one.
- The VCS target is NTSC only, and its subset is deliberately narrow
  (see above): what does not fit 128 bytes of RAM is a compile-time
  error with a name, not silent corruption.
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
  `examples/core/98_the_problem.cazz`).
- Diagnostics are uneven: the common errors name the word, the expected
  type and the place, but not every failure is that polite yet.

## License

No license has been specified yet. If you want to use or build on this code,
please ask the author first.
